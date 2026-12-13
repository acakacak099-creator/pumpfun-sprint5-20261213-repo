// Pump.fun 6h paper replay bot: buy proven coins on a correction inside an
// uptrend, scalp out fast, never re-enter the same mint.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

interface Track {
  snaps: { slot: number; price: number; reserve: number }[];
  peak: number;
  buyers: Set<string>;
  flow: { slot: number; buy: number; sell: number }[];
  traded: boolean;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  cost: number;
}

const tracks = new Map<string, Track>();
const held = new Map<string, Held>();
const pendingBuy = new Map<string, { slot: number; price: number; cost: number }>();
const pendingSell = new Set<string>();
let firstSlot = -1;
let distinctTraded = 0;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function reserveSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

function track(mint: string): Track {
  let t = tracks.get(mint);
  if (!t) {
    t = { snaps: [], peak: 0, buyers: new Set(), flow: [], traded: false };
    tracks.set(mint, t);
  }
  return t;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const t = track(e.mint);
    const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
    const reserve = Number(e.real_quote_reserves) / SOL;
    if (price > t.peak) t.peak = price;
    const last = t.snaps[t.snaps.length - 1];
    if (!last || e.slot - last.slot >= 150) {
      t.snaps.push({ slot: e.slot, price, reserve });
      if (t.snaps.length > 90) t.snaps.shift();
    }
    if (e.is_buy) t.buyers.add(e.user);
    const amt = Number(e.quote_amount) / SOL;
    t.flow.push({ slot: e.slot, buy: e.is_buy ? amt : 0, sell: e.is_buy ? 0 : amt });
    while (t.flow.length > 0 && e.slot - t.flow[0].slot > 400) t.flow.shift();
  }
  for (const f of batch.fills) {
    if (f.side === 'buy') {
      const p = pendingBuy.get(f.client_id);
      pendingBuy.delete(f.client_id);
      if (f.status === 'filled' && p) {
        held.set(f.mint, {
          entrySlot: f.slot,
          entryPrice: p.price,
          peakPrice: p.price,
          cost: Number(f.quote_lamports) / SOL,
        });
      }
    } else {
      pendingSell.delete(f.mint);
      if (f.status === 'filled') held.delete(f.mint);
    }
  }
}

function snapAgo(t: Track, slot: number, ago: number) {
  let best: { slot: number; price: number; reserve: number } | null = null;
  for (const s of t.snaps) {
    if (s.slot <= slot - ago) best = s;
    else break;
  }
  return best;
}

function flowRatio(t: Track): number {
  let buy = 0;
  let sell = 0;
  for (const f of t.flow) {
    buy += f.buy;
    sell += f.sell;
  }
  return sell <= 0 ? 9 : buy / sell;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    ingest(batch);
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    const elapsed = slot - firstSlot;

    // Exits first: take profit, stop loss, trailing stop, time stop.
    for (const [mint, h] of held) {
      if (pendingSell.has(mint)) continue;
      const pos = state.positions.get(mint);
      if (!pos) {
        held.delete(mint);
        continue;
      }
      const price = priceOf(state, mint);
      if (price <= 0) continue;
      if (price > h.peakPrice) h.peakPrice = price;
      const pnl = price / h.entryPrice - 1;
      const trail = price / h.peakPrice - 1;
      const curve = state.curves.get(mint);
      const dead = curve !== undefined && curve.complete;
      if (
        !dead &&
        (pnl >= 0.08 ||
          pnl <= -0.13 ||
          (pnl >= 0.05 && trail <= -0.045) ||
          slot - h.entrySlot >= 2000)
      ) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 1500,
        });
        pendingSell.add(mint);
      }
    }

    // Entries: proven coin, uptrend, correction from peak, buyers in control.
    const committed = state.committedPositionCount();
    let slotsFree = state.hello.caps.max_open_positions - committed;
    if (slotsFree > 0 && orders.length < 14) {
      const filler = elapsed > 30000 && distinctTraded < 24;
      const candidates: { mint: string; score: number; ticket: number }[] = [];
      for (const [mint, t] of tracks) {
        if (t.traded || held.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const reserve = reserveSol(state, mint);
        const price = priceOf(state, mint);
        if (price <= 0 || t.peak <= 0) continue;
        const dip = 1 - price / t.peak;
        const old = snapAgo(t, slot, 6000);
        if (!filler) {
          if (reserve < 12 || reserve > 85) continue;
          if (curve.trades < 40 || t.buyers.size < 15) continue;
          if (dip < 0.25 || dip > 0.45) continue;
          if (!old || price < old.price * 1.15) continue;
          if (reserve < old.reserve + 4) continue;
          if (flowRatio(t) < 1.1) continue;
        } else {
          if (reserve < 6 || reserve > 90) continue;
          if (curve.trades < 15 || t.buyers.size < 8) continue;
          if (dip < 0.1 || dip > 0.5) continue;
          if (flowRatio(t) < 0.7) continue;
        }
        const ticket = Math.min(filler ? 0.05 : 0.15, reserve * 0.0095);
        if (ticket < 0.02) continue;
        candidates.push({ mint, score: flowRatio(t) * (1 + dip), ticket });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (slotsFree <= 0 || orders.length >= 14) break;
        const lamports = BigInt(Math.floor(c.ticket * SOL));
        if (lamports > state.maxBuyLamports(c.mint)) continue;
        if (state.freeCashLamports() < lamports + state.txFeeLamports() * 2n) break;
        const t = tracks.get(c.mint);
        if (t) t.traded = true;
        distinctTraded += 1;
        const id = state.clientId();
        pendingBuy.set(id, { slot, price: priceOf(state, c.mint), cost: c.ticket });
        orders.push({
          side: 'buy',
          client_id: id,
          mint: c.mint,
          quote_lamports: lamports,
          max_slippage_bps: 800,
        });
        slotsFree -= 1;
      }
    }
    return orders;
  },
});
