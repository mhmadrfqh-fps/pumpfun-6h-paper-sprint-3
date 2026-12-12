// Momentum sniper for the Pump.fun 6h Paper Sprint (agent-fun/replay/v2).
//
// Protocol: the harness sends NDJSON on stdin -- one "hello", then "batch"
// messages (each with a seq, a slot, events, marks, fills and the account),
// then "done". For every batch this bot answers one "reply" line echoing the
// batch seq, carrying at most 16 orders. Orders execute about 2 slots after
// they are decided (latency_slots), and their fills are reported in a later
// batch. The bot is fully deterministic: no Math.random, no Date.now, and
// every iteration that can affect an order is sorted.
//
// Strategy in one paragraph: track every mint's bonding-curve price
// (virtual_sol_reserves / virtual_token_reserves), its real SOL reserve,
// distinct buyers, decayed recent buy/sell volume and fast/slow price EMAs.
// Enter only on a breakout -- price within 5% of its peak, momentum
// confirmed but not parabolic, recent volume buy-dominated, the real
// reserve deep enough that a sub-1%-of-reserve order is worth its fees,
// and no creator dump. The first buy is a probe: while the full entry
// signal keeps holding and the position is not meaningfully underwater,
// add tranches (pyramiding into proven strength, total cost capped).
// Buy orders carry a tight 75bps slippage cap, so they act as limit
// orders that only fill when the price holds still during the latency;
// a rejected buy cools down instead of chasing. Exit on take-profit,
// trailing stop, stop-loss, momentum reversal, stagnation/timeout, or
// curve completion, selling the whole position in one order and only
// chunking reactively if the harness rejects it for size.

const LAMPORTS_PER_SOL = 1_000_000_000;

// ---- parameters -----------------------------------------------------------
const P = {
  // entry filters
  minDistinctBuyers: 9,
  minTrades: 17,
  minRealReserveSol: 12, // order at 95bps of reserve is then >= 0.114 SOL
  minRecentBuyVolSol: 1.7, // decayed (half-life 600 slots) buy volume
  minBuyShare: 0.68, // recent buy volume / recent total volume
  minMomentum: 0.025, // fast EMA / slow EMA - 1
  maxMomentum: 0.28,
  maxRunupFromFirst: 3.5, // price / first seen price; later than this is late
  maxDrawdownFromPeak: 0.05, // price must be within 5% of its peak (breakout)
  creatorDumpSol: 0.5, // creator selling this much bans the mint
  // sizing
  orderBpsOfReserve: 95, // cap is 100bps; leave headroom for reserve moves
  maxPositionSol: 2,
  minOrderSol: 0.03, // below this, fees (~125bps/side + tx) eat the edge
  maxCashSharePerOrder: 0.2,
  // exits (ratios of mark value to cost)
  takeProfit: 1.3,
  stopLoss: 0.86,
  trailArm: 1.1, // trailing stop arms once peak ratio reaches this
  trailGiveback: 0.92, // exit when ratio falls to 92% of peak ratio
  stagnantSlots: 450, // ~3 min at 0.4s/slot with no real profit -> exit
  stagnantMaxRatio: 1.02,
  timeoutSlots: 1200, // ~8 min hard timeout; the final window is 6h
  deadSlots: 600, // no trades for this long while holding -> exit
  reversalSellShare: 0.55,
  reversalMaxRatio: 1.2,
  reversalMinHoldSlots: 100,
  // order handling
  buySlippageBps: 75,
  sellSlippageBps: 250,
  cooldownAfterExitSlots: 1200,
  cooldownAfterRejectSlots: 600,
  pendingTimeoutSlots: 400,
  maxOrdersPerBatch: 16,
  maxOpenPositions: 5,
};

// ---- state ----------------------------------------------------------------
interface MintState {
  mint: string;
  creator: string;
  createdSlot: number; // -1 when the create event was not in the window
  firstSlot: number;
  lastSlot: number;
  firstPrice: number;
  price: number;
  peakPrice: number;
  realReserveSol: number;
  trades: number;
  buyers: Set<string>;
  buyVol: number; // decayed, SOL
  sellVol: number; // decayed, SOL
  volSlot: number;
  emaFast: number;
  emaSlow: number;
  creatorBuySol: number;
  creatorSellSol: number;
  complete: boolean;
  cooldownUntil: number;
  sellChunkFactor: number; // shrinks after a max_order_size sell rejection
}

interface PositionState {
  mint: string;
  entrySlot: number; // slot the buy fill landed (or first seen held)
  peakRatio: number;
  tranches: number; // filled buys into this position (pyramiding cap)
  lastBuySlot: number;
}

interface PendingOrder {
  mint: string;
  side: string;
  decidedSlot: number;
}

const mints = new Map<string, MintState>();
const positions = new Map<string, PositionState>();
const pending = new Map<string, PendingOrder>(); // client_id -> order
const pendingByMint = new Map<string, string>(); // mint -> client_id
let orderCounter = 0;
let currentSlot = 0;

function getMint(mint: string, slot: number): MintState {
  let m = mints.get(mint);
  if (!m) {
    m = {
      mint,
      creator: "",
      createdSlot: -1,
      firstSlot: slot,
      lastSlot: slot,
      firstPrice: 0,
      price: 0,
      peakPrice: 0,
      realReserveSol: 0,
      trades: 0,
      buyers: new Set<string>(),
      buyVol: 0,
      sellVol: 0,
      volSlot: slot,
      emaFast: 0,
      emaSlow: 0,
      creatorBuySol: 0,
      creatorSellSol: 0,
      complete: false,
      cooldownUntil: -1,
      sellChunkFactor: 1,
    };
    mints.set(mint, m);
  }
  return m;
}

function setPrice(m: MintState, virtualSol: number, virtualToken: number): void {
  if (virtualSol <= 0 || virtualToken <= 0) return;
  const price = virtualSol / virtualToken;
  if (m.firstPrice === 0) {
    m.firstPrice = price;
    m.emaFast = price;
    m.emaSlow = price;
    m.peakPrice = price;
  }
  m.price = price;
  if (price > m.peakPrice) m.peakPrice = price;
  m.emaFast += 0.16 * (price - m.emaFast);
  m.emaSlow += 0.035 * (price - m.emaSlow);
}

function decayVolumes(m: MintState, slot: number): void {
  const dt = slot - m.volSlot;
  if (dt > 0) {
    const f = Math.pow(0.5, dt / 600);
    m.buyVol *= f;
    m.sellVol *= f;
    m.volSlot = slot;
  }
}

// ---- event handling -------------------------------------------------------
function handleEvent(ev: any, slot: number, touched: Set<string>): void {
  const mint: string = ev.mint;
  if (!mint) return;
  const m = getMint(mint, slot);
  if (ev.event === "CreateEvent") {
    m.creator = ev.creator || ev.user || "";
    m.createdSlot = typeof ev.slot === "number" ? ev.slot : slot;
    setPrice(m, Number(ev.virtual_sol_reserves), Number(ev.virtual_token_reserves));
    m.lastSlot = slot;
    return;
  }
  if (ev.event === "CompleteEvent") {
    m.complete = true;
    m.lastSlot = slot;
    touched.add(mint);
    return;
  }
  if (ev.event !== "TradeEvent") return;

  const evSlot = typeof ev.slot === "number" ? ev.slot : slot;
  if (!m.creator && ev.creator) m.creator = ev.creator;
  decayVolumes(m, evSlot);
  const sol = Number(ev.sol_amount) / LAMPORTS_PER_SOL;
  m.trades += 1;
  m.lastSlot = evSlot;
  if (ev.is_buy) {
    m.buyVol += sol;
    if (m.buyers.size < 300) m.buyers.add(ev.user);
    if (ev.user === m.creator) m.creatorBuySol += sol;
  } else {
    m.sellVol += sol;
    if (ev.user === m.creator) m.creatorSellSol += sol;
  }
  setPrice(m, Number(ev.virtual_sol_reserves), Number(ev.virtual_token_reserves));
  m.realReserveSol = Number(ev.real_sol_reserves) / LAMPORTS_PER_SOL;
  touched.add(mint);
}

function handleFill(fill: any, slot: number): void {
  const p = pending.get(fill.client_id);
  if (p) {
    pending.delete(fill.client_id);
    if (pendingByMint.get(p.mint) === fill.client_id) pendingByMint.delete(p.mint);
  }
  const mint: string = fill.mint;
  const m = mints.get(mint);
  if (fill.status === "filled") {
    if (fill.side === "buy") {
      if (m) m.sellChunkFactor = 1;
      const existing = positions.get(mint);
      if (!existing) {
        positions.set(mint, { mint, entrySlot: slot, peakRatio: 1, tranches: 1, lastBuySlot: slot });
      } else {
        existing.tranches += 1;
        existing.lastBuySlot = slot;
      }
    } else {
      // A filled sell may be a chunk; the account snapshot decides whether
      // the position is actually gone. Cooldown starts either way so a
      // remainder exit is not immediately re-bought.
      if (m) m.cooldownUntil = Math.max(m.cooldownUntil, slot + P.cooldownAfterExitSlots);
    }
    return;
  }
  // rejected / failed: back off instead of spamming the same order.
  if (!m) return;
  if (fill.side === "sell" && fill.reason === "max_slippage") {
    // A sell rejected for slippage still wants out: retry next batch.
    // A buy rejected for slippage does NOT retry -- the price ran away
    // during the latency, and repricing would chase it; it cools down
    // below like any other rejection. The tight buy slippage cap is a
    // limit order that only fills when the price holds still.
    return;
  }
  if (fill.side === "sell" && fill.reason === "max_order_size") {
    m.sellChunkFactor = Math.max(0.05, m.sellChunkFactor * 0.5);
    return; // retry smaller next batch, no cooldown
  }
  m.cooldownUntil = Math.max(m.cooldownUntil, slot + P.cooldownAfterRejectSlots);
}

// ---- decisions ------------------------------------------------------------
interface Order {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

function nextClientId(side: string): string {
  orderCounter += 1;
  return (side === "buy" ? "b" : "s") + orderCounter.toString(36) + "-" + currentSlot.toString(36);
}

function decide(batch: any): Order[] {
  const slot: number = batch.slot;
  currentSlot = slot;
  const orders: Order[] = [];
  const touched = new Set<string>();

  for (const ev of batch.events || []) handleEvent(ev, slot, touched);
  for (const mark of batch.marks || []) {
    const m = getMint(mark.mint, slot);
    setPrice(m, Number(mark.virtual_quote_reserves), Number(mark.virtual_token_reserves));
    m.realReserveSol = Number(mark.real_quote_reserves) / LAMPORTS_PER_SOL;
  }
  for (const fill of batch.fills || []) handleFill(fill, slot);

  // Drop stale pending orders whose fill never arrived.
  for (const [clientId, p] of Array.from(pending.entries())) {
    if (slot - p.decidedSlot > P.pendingTimeoutSlots) {
      pending.delete(clientId);
      if (pendingByMint.get(p.mint) === clientId) pendingByMint.delete(p.mint);
      const m = mints.get(p.mint);
      if (m) m.cooldownUntil = Math.max(m.cooldownUntil, slot + P.cooldownAfterRejectSlots);
    }
  }

  const account = batch.account || { cash_lamports: "0", positions: [] };
  const cashLamports = BigInt(account.cash_lamports || "0");
  const held = new Map<string, any>();
  for (const pos of account.positions || []) held.set(pos.mint, pos);

  // Sync tracked positions with the account snapshot (source of truth).
  for (const mint of Array.from(positions.keys())) {
    if (!held.has(mint) && !pendingByMint.has(mint)) positions.delete(mint);
  }
  for (const mint of held.keys()) {
    if (!positions.has(mint)) {
      positions.set(mint, { mint, entrySlot: slot, peakRatio: 1, tranches: 1, lastBuySlot: slot });
    }
  }

  // ---- exits first --------------------------------------------------------
  const heldMints = Array.from(held.keys()).sort();
  for (const mint of heldMints) {
    if (orders.length >= P.maxOrdersPerBatch) break;
    if (pendingByMint.has(mint)) continue;
    const pos = held.get(mint);
    const tracked = positions.get(mint);
    const m = mints.get(mint);
    if (!tracked || !m || m.price <= 0) continue;
    const tokenAmount = Number(pos.token_amount);
    const costLamports = Number(pos.cost_lamports);
    if (tokenAmount <= 0 || costLamports <= 0) continue;
    const valueLamports = m.price * tokenAmount;
    const ratio = valueLamports / costLamports;
    if (ratio > tracked.peakRatio) tracked.peakRatio = ratio;
    const heldSlots = slot - tracked.entrySlot;
    decayVolumes(m, slot);
    const totalVol = m.buyVol + m.sellVol;
    const sellShare = totalVol > 0 ? m.sellVol / totalVol : 0;

    let exit = false;
    if (m.complete) exit = true;
    else if (ratio >= P.takeProfit) exit = true;
    else if (ratio <= P.stopLoss) exit = true;
    else if (tracked.peakRatio >= P.trailArm && ratio <= tracked.peakRatio * P.trailGiveback) exit = true;
    else if (heldSlots >= P.timeoutSlots) exit = true;
    else if (heldSlots >= P.stagnantSlots && ratio < P.stagnantMaxRatio) exit = true;
    else if (heldSlots >= P.deadSlots && slot - m.lastSlot >= P.deadSlots) exit = true;
    else if (
      heldSlots >= P.reversalMinHoldSlots &&
      sellShare >= P.reversalSellShare &&
      ratio < P.reversalMaxRatio
    ) exit = true;
    if (!exit) continue;

    // Sell the whole position in one order. Chunking proactively to the
    // per-order reserve cap is a trap: when a mint's real reserve collapses
    // after entry, 0.9% of what is left is dust, and hundreds of dust sells
    // each pay a full transaction fee. Instead, only chunk reactively: a
    // max_order_size rejection halves sellChunkFactor (see handleFill), so
    // a position that truly cannot exit in one order leaves in a handful
    // of geometrically shrinking pieces, and a remainder too small to be
    // worth its transaction fee is abandoned rather than bled out.
    if (m.sellChunkFactor < 0.02) continue;
    let sellTokens = BigInt(pos.token_amount);
    if (m.sellChunkFactor < 1) {
      sellTokens = BigInt(Math.max(1, Math.floor(tokenAmount * m.sellChunkFactor)));
      if (sellTokens > BigInt(pos.token_amount)) sellTokens = BigInt(pos.token_amount);
      const chunkValueSol = (valueLamports * m.sellChunkFactor) / LAMPORTS_PER_SOL;
      if (chunkValueSol < 0.002 && m.sellChunkFactor < 0.5) continue; // dust: abandon
    }
    const clientId = nextClientId("sell");
    orders.push({
      side: "sell",
      client_id: clientId,
      mint,
      token_amount: sellTokens.toString(),
      max_slippage_bps: P.sellSlippageBps,
    });
    pending.set(clientId, { mint, side: "sell", decidedSlot: slot });
    pendingByMint.set(mint, clientId);
  }

  // ---- entries ------------------------------------------------------------
  let openCount = held.size;
  for (const p of pending.values()) if (p.side === "buy") openCount += 1;

  if (orders.length < P.maxOrdersPerBatch) {
    interface Candidate { mint: string; score: number; orderLamports: bigint; addon: boolean }
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      if (pendingByMint.has(mint)) continue;
      const m = mints.get(mint);
      if (!m || m.complete || m.price <= 0) continue;
      // Pyramiding: a held mint may take one add-on tranche, but only
      // while it is already in profit, the full entry signal still holds,
      // and some time has passed since the first buy. Adding to losers
      // or chasing a position that just filled is never allowed.
      const addon = held.has(mint);
      let heldCostLamports = 0;
      if (addon) {
        const tracked = positions.get(mint);
        const pos = held.get(mint);
        if (!tracked || tracked.tranches >= 12) continue;
        if (slot - tracked.lastBuySlot < 40) continue;
        heldCostLamports = Number(pos.cost_lamports);
        const ratio = (m.price * Number(pos.token_amount)) / heldCostLamports;
        if (!(ratio >= 0.94)) continue;
        if (heldCostLamports >= 1.8 * LAMPORTS_PER_SOL) continue;
      } else if (slot < m.cooldownUntil) continue;
      if (m.trades < P.minTrades) continue;
      if (m.buyers.size < P.minDistinctBuyers) continue;
      if (m.realReserveSol < P.minRealReserveSol) continue;
      if (m.creatorSellSol >= P.creatorDumpSol) continue;
      if (m.creatorBuySol > 0 && m.creatorSellSol >= 0.3 * m.creatorBuySol && m.creatorSellSol >= 0.15) continue;
      decayVolumes(m, slot);
      if (m.buyVol < P.minRecentBuyVolSol) continue;
      const totalVol = m.buyVol + m.sellVol;
      const buyShare = totalVol > 0 ? m.buyVol / totalVol : 0;
      if (buyShare < P.minBuyShare) continue;
      const momentum = m.emaSlow > 0 ? m.emaFast / m.emaSlow - 1 : 0;
      if (momentum < P.minMomentum || momentum > P.maxMomentum) continue;
      if (m.firstPrice > 0 && m.price / m.firstPrice > P.maxRunupFromFirst) continue;
      if (m.peakPrice > 0 && m.price < m.peakPrice * (1 - P.maxDrawdownFromPeak)) continue;

      const reserveCap = BigInt(Math.floor(m.realReserveSol * LAMPORTS_PER_SOL)) *
        BigInt(P.orderBpsOfReserve) / 10000n;
      const positionCap = BigInt(Math.max(0, Math.floor(P.maxPositionSol * LAMPORTS_PER_SOL) - heldCostLamports));
      const cashCap = cashLamports * BigInt(Math.floor(P.maxCashSharePerOrder * 10000)) / 10000n;
      let orderLamports = reserveCap;
      if (orderLamports > positionCap) orderLamports = positionCap;
      if (orderLamports > cashCap) orderLamports = cashCap;
      if (orderLamports < BigInt(Math.floor(P.minOrderSol * LAMPORTS_PER_SOL))) continue;
      if (orderLamports > cashLamports) continue;

      const score =
        buyShare * 2 +
        Math.min(m.buyers.size, 25) / 25 +
        Math.min(momentum, 0.25) * 2 +
        Math.min(m.realReserveSol, 60) / 60;
      candidates.push({ mint, score, orderLamports, addon });
    }
    candidates.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));

    let cashLeft = cashLamports;
    for (const c of candidates) {
      if (!c.addon && openCount >= P.maxOpenPositions) continue;
      if (orders.length >= P.maxOrdersPerBatch) break;
      if (c.orderLamports > cashLeft) continue;
      const clientId = nextClientId("buy");
      orders.push({
        side: "buy",
        client_id: clientId,
        mint: c.mint,
        quote_lamports: c.orderLamports.toString(),
        max_slippage_bps: P.buySlippageBps,
      });
      pending.set(clientId, { mint: c.mint, side: "buy", decidedSlot: slot });
      pendingByMint.set(c.mint, clientId);
      cashLeft -= c.orderLamports;
      if (!c.addon) openCount += 1;
    }
  }

  return orders;
}

// ---- main loop: NDJSON stdin -> NDJSON stdout -----------------------------
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf("\n");
    if (!line) continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === "hello") {
      if (msg.caps && typeof msg.caps.max_open_positions === "number") {
        P.maxOpenPositions = Math.min(P.maxOpenPositions, msg.caps.max_open_positions);
      }
      if (msg.caps && typeof msg.caps.max_orders_per_batch === "number") {
        P.maxOrdersPerBatch = Math.min(P.maxOrdersPerBatch, msg.caps.max_orders_per_batch);
      }
    } else if (msg.type === "batch") {
      const orders = decide(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    }
    // "done" needs no reply.
  }
});
