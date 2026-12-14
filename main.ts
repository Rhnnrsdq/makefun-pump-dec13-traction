// pump-dec13: a selective momentum paper bot for the six-hour pump.fun replay.
// Deterministic: no clock, no network, no randomness. Lamports stay BigInt; floats are ratios only.
import { runBot, LAMPORTS_PER_SOL, BPS } from './vendor/makefun-bot.ts';
import type { Bot, BotState, Batch, OrderInput, TradeEventRecord, Pubkey } from './vendor/makefun-bot.ts';

const P = {
  windowSlots: 90,
  minReserveSol: 10,
  maxReserveSol: 60,
  maxAgeSlots: 2000,
  minTrades: 60,
  minNetBuySol: 3.0,
  minBuyShare: 0.72,
  minBuys: 12,
  minRise: 0.1,
  maxRise: 0.45,
  baseStakeSol: 0.015,
  extraStakeSol: 0.03,
  floorStakeSol: 0.012,
  maxStakeSol: 0.045,
  cashShare: 0.06,
  buySlipBps: 600,
  sellSlipBps: 3500,
  takeProfit: 0.45,
  trailArm: 0.25,
  trailKeep: 0.5,
  stopLoss: -0.11,
  timeStopSlots: 250,
  timeStopMinGain: 0.04,
  fadeNetSellSol: 0.6,
  fadeReserveDrop: 0.12,
  collapseRatio: 0.7,
  nearCompleteSol: 75,
  cooldownSlots: 450,
  maxOpen: 5,
  maxOrders: 16,
};

const SOL = Number(LAMPORTS_PER_SOL);
const lamports = (sol: number): bigint => BigInt(Math.floor(sol * SOL));
const toSol = (l: bigint): number => Number(l) / SOL;

interface Tick { slot: number; sol: number; buy: boolean; reserve: number; price: number }
interface Track { created: number; firstSeen: number; trades: number; ticks: Tick[] }
interface Held { entrySlot: number; entryReserve: number; peakGain: number }

const tracks = new Map<Pubkey, Track>();
const held = new Map<Pubkey, Held>();
const lastExit = new Map<Pubkey, number>();
let feeBps = 125n;

function track(mint: Pubkey, slot: number): Track {
  let t = tracks.get(mint);
  if (!t) {
    t = { created: -1, firstSeen: slot, trades: 0, ticks: [] };
    tracks.set(mint, t);
  }
  return t;
}

function prune(t: Track, now: number): void {
  const cut = now - P.windowSlots;
  let i = 0;
  while (i < t.ticks.length && t.ticks[i].slot < cut) i++;
  if (i > 0) t.ticks.splice(0, i);
}

function ingest(ev: TradeEventRecord): void {
  const t = track(ev.mint, ev.slot);
  t.trades++;
  const vq = Number(BigInt(ev.virtual_quote_reserves || ev.virtual_sol_reserves));
  const vt = Number(BigInt(ev.virtual_token_reserves));
  const rq = BigInt(ev.real_quote_reserves || ev.real_sol_reserves);
  t.ticks.push({
    slot: ev.slot,
    sol: toSol(BigInt(ev.sol_amount)),
    buy: ev.is_buy,
    reserve: toSol(rq),
    price: vt > 0 ? vq / vt : 0,
  });
}

interface Window { buySol: number; sellSol: number; buys: number; rise: number; firstReserve: number; maxReserve: number; lastReserve: number }

function windowOf(t: Track, now: number): Window | null {
  prune(t, now);
  if (t.ticks.length === 0) return null;
  let buySol = 0, sellSol = 0, buys = 0, maxReserve = 0;
  for (const k of t.ticks) {
    if (k.buy) { buySol += k.sol; buys++; } else sellSol += k.sol;
    if (k.reserve > maxReserve) maxReserve = k.reserve;
  }
  const first = t.ticks[0], last = t.ticks[t.ticks.length - 1];
  const rise = first.price > 0 ? last.price / first.price - 1 : 0;
  return { buySol, sellSol, buys, rise, firstReserve: first.reserve, maxReserve, lastReserve: last.reserve };
}

/** Estimated SOL back from selling `tokens` now, after curve and tx fees. */
function exitValue(state: BotState, mint: Pubkey, tokens: bigint): bigint {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves <= 0n) return 0n;
  const gross = (c.virtual_quote_reserves * tokens) / (c.virtual_token_reserves + tokens);
  const net = gross - (gross * feeBps) / BPS - state.txFeeLamports();
  return net > 0n ? net : 0n;
}

function entrySignal(state: BotState, mint: Pubkey, now: number): number {
  const c = state.curves.get(mint);
  const t = tracks.get(mint);
  if (!c || !t || c.complete) return -1;
  const reserve = toSol(c.real_quote_reserves);
  if (reserve < P.minReserveSol || reserve > P.maxReserveSol) return -1;
  const born = c.created_slot ?? (t.created >= 0 ? t.created : t.firstSeen);
  if (now - born > P.maxAgeSlots) return -1;
  if (t.trades < P.minTrades) return -1;
  const w = windowOf(t, now);
  if (!w) return -1;
  const net = w.buySol - w.sellSol;
  const total = w.buySol + w.sellSol;
  const share = total > 0 ? w.buySol / total : 0;
  if (net < P.minNetBuySol || share < P.minBuyShare || w.buys < P.minBuys) return -1;
  if (w.rise < P.minRise || w.rise > P.maxRise) return -1;
  if (w.lastReserve <= w.firstReserve) return -1;
  const a = Math.min(1, (net - P.minNetBuySol) / 2);
  const b = Math.min(1, (share - P.minBuyShare) / 0.3);
  return 0.5 * a + 0.5 * b;
}

function exitReason(state: BotState, mint: Pubkey, now: number): string | null {
  const h = state.positions.get(mint);
  const c = state.curves.get(mint);
  if (!h || !c || h.token_amount <= 0n) return null;
  let info = held.get(mint);
  if (!info) {
    info = { entrySlot: now, entryReserve: toSol(c.real_quote_reserves), peakGain: 0 };
    held.set(mint, info);
  }
  const cost = Number(h.cost_lamports);
  const gain = cost > 0 ? Number(exitValue(state, mint, h.token_amount)) / cost - 1 : 0;
  if (gain > info.peakGain) info.peakGain = gain;
  const reserve = toSol(c.real_quote_reserves);
  if (reserve >= P.nearCompleteSol) return 'near_complete';
  if (gain >= P.takeProfit) return 'take_profit';
  if (gain <= P.stopLoss) return 'stop_loss';
  if (info.peakGain >= P.trailArm && gain <= info.peakGain * P.trailKeep) return 'trail';
  if (reserve < info.entryReserve * P.collapseRatio) return 'collapse';
  const t = tracks.get(mint);
  const w = t ? windowOf(t, now) : null;
  if (w && w.buys + (w.sellSol > 0 ? 1 : 0) > 0) {
    if (w.sellSol - w.buySol >= P.fadeNetSellSol) return 'fade_sells';
    if (w.maxReserve > 0 && reserve < w.maxReserve * (1 - P.fadeReserveDrop)) return 'fade_reserve';
  }
  if (now - info.entrySlot >= P.timeStopSlots && gain < P.timeStopMinGain) return 'time_stop';
  return null;
}

const bot: Bot = {
  onHello(state) {
    const f = state.hello.fees;
    feeBps = BigInt(f.protocol_bps_fallback + f.creator_bps_fallback);
  },

  onBatch(state, batch: Batch) {
    const now = batch.slot;
    const touched = new Set<Pubkey>();
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') track(ev.mint, ev.slot).created = ev.slot;
      else if (ev.event === 'TradeEvent') { ingest(ev); touched.add(ev.mint); }
    }
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled' && !held.has(f.mint)) {
        const c = state.curves.get(f.mint);
        held.set(f.mint, { entrySlot: f.slot, entryReserve: c ? toSol(c.real_quote_reserves) : 0, peakGain: 0 });
      }
    }
    for (const m of [...held.keys()]) if (!state.positions.has(m)) held.delete(m);

    const busy = new Set<Pubkey>();
    for (const p of state.pending.values()) busy.add(p.order.mint);

    const orders: OrderInput[] = [];
    for (const [mint, h] of state.positions) {
      if (orders.length >= P.maxOrders) break;
      if (busy.has(mint) || h.token_amount <= 0n) continue;
      const c = state.curves.get(mint);
      if (!c || c.complete) continue;
      if (exitReason(state, mint, now) === null) continue;
      orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: P.sellSlipBps });
      busy.add(mint);
      lastExit.set(mint, now);
    }

    let open = state.committedPositionCount();
    let free = state.freeCashLamports() - BigInt(orders.length) * state.txFeeLamports();
    const cands: { mint: Pubkey; s: number }[] = [];
    for (const mint of touched) {
      if (busy.has(mint) || state.positions.has(mint)) continue;
      const ex = lastExit.get(mint);
      if (ex !== undefined && now - ex < P.cooldownSlots) continue;
      const s = entrySignal(state, mint, now);
      if (s >= 0) cands.push({ mint, s });
    }
    cands.sort((x, y) => y.s - x.s || (x.mint < y.mint ? -1 : 1));
    for (const { mint, s } of cands) {
      if (open >= P.maxOpen || orders.length >= P.maxOrders) break;
      let stake = lamports(P.baseStakeSol + P.extraStakeSol * s);
      const ceilings = [state.maxBuyLamports(mint), lamports(P.maxStakeSol), (free * BigInt(Math.round(P.cashShare * 10000))) / 10000n];
      for (const cap of ceilings) if (stake > cap) stake = cap;
      if (stake < lamports(P.floorStakeSol)) continue;
      if (free - stake - state.txFeeLamports() <= 0n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: P.buySlipBps });
      busy.add(mint);
      open++;
      free -= stake + state.txFeeLamports();
    }
    return orders;
  },
};

runBot(bot);
