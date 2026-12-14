// Pump.fun 6H Paper Sprint (Dec 14) — seasoned-dip + young-momentum paper bot.
//
// The replay hands this bot a hello, then one batch per slot; each batch carries that
// slot's curve events and the fills of orders sent earlier, and the bot answers with
// orders. Scoring is net PnL on 10 SOL over a fresh 6-hour window, with a guardrail of
// round trips (>= 0.01 SOL buys) on at least 20 distinct coins and max drawdown 50%.
// Curve fees run about 1.25% a side, so churn is a tax: every entry below has to clear
// roughly 2.6% before it earns anything, and the guardrail is planned with the cheapest
// filler trades that satisfy it instead of being improvised at the end.
//
// Two signal paths, both long-only, at most 5 positions open, every order capped by the
// harness at 1% of a coin's real SOL reserve:
//   dip      — a coin seen trading for 90+ minutes, real reserve 5-60 SOL, now at least
//              35% under its own peak, ticking back up, while buyers still take >= 55%
//              of the last five minutes of volume (at least 1 SOL of it). Survivors bounce often enough to pay the fees; fresh
//              mints are a lottery with negative expectancy after fees, so none are bought.
//   momentum — a 25-90 minute coin that printed two consecutive up-batches with buyers
//              taking >= 70% of five-minute volume, at under half the dip stake because young
//              momentum dies faster than a seasoned dip recovers.
// Exits: take profit +35% (dip) / +25% (momentum), a trailing lock that sells a winner
// which gave back half its peak gain, stops at -18% / -14%, and time exits at 55 / 28
// minutes. A 60-minute cooldown blocks re-buying a coin just exited. A drawdown ladder
// halves new signal stakes past 8% drawdown from the running equity peak and stops
// signal entries past 15% (filler pacing continues: the guardrail is not optional).
//
// Filler: 0.0115 SOL round trips on liquid seasoned coins, paced so 22 distinct round
// trips are done by hour five, always leaving one position slot free for signals.
//
// Fully deterministic: decisions use only event timestamps, slots and reserves from the
// batches — no clock, no randomness, no environment.

import { runBot } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const DIP_STAKE = 0.20 * SOL;
const MOM_STAKE = 0.06 * SOL;
const FILLER_STAKE = 0.0115 * SOL;
const TARGET_TRIPS = 22;
const WINDOW_SEC = 6 * 3600;

const coins = new Map(); // mint -> tracking record
const held = new Map(); // mint -> {kind, entryTs, entryPrice, peakPrice}
const cooledUntil = new Map(); // mint -> ts
const tripsDone = new Set(); // mints with a completed round trip
let startTs = null;
let nowTs = null;
let peakEquity = 10 * SOL;

function priceOf(curve) {
  const vt = Number(curve.virtual_token_reserves);
  if (!(vt > 0)) return 0;
  return Number(curve.virtual_quote_reserves) / vt; // lamports per token unit
}

function record(mint) {
  let c = coins.get(mint);
  if (!c) {
    c = { firstTs: nowTs, peak: 0, lastPrice: 0, prevBatchPrice: 0, upStreak: 0, trades: [] };
    coins.set(mint, c);
  }
  return c;
}

// Buyer share of SOL volume over the trailing five minutes, and that volume itself.
function flow(c) {
  const cutoff = nowTs - 300;
  while (c.trades.length && c.trades[0].ts < cutoff) c.trades.shift();
  let buy = 0;
  let total = 0;
  for (const t of c.trades) {
    total += t.sol;
    if (t.buy) buy += t.sol;
  }
  return { share: total > 0 ? buy / total : 0, total };
}

function equity(state) {
  let eq = Number(state.cash);
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve) eq += Number(pos.token_amount) * priceOf(curve) * 0.97;
  }
  return eq;
}

function pendingMints(state) {
  const s = new Set();
  for (const p of state.pending.values()) s.add(p.order.mint);
  return s;
}

await runBot({
  onBatch(state, batch) {
    const orders = [];
    // Fold this batch's events into per-coin tracking. Event timestamps drive every
    // clock in here; the slot is only a fallback ordering key.
    const touched = new Set();
    for (const ev of batch.events) {
      const ts = ev.timestamp != null ? Number(ev.timestamp) : nowTs;
      if (ts != null && (nowTs == null || ts > nowTs)) nowTs = ts;
      if (startTs == null && nowTs != null) startTs = nowTs;
      if (ev.event === 'TradeEvent') {
        const c = record(ev.mint);
        c.trades.push({ ts: ts ?? nowTs ?? 0, sol: Number(ev.sol_amount), buy: !!ev.is_buy });
        touched.add(ev.mint);
      } else if (ev.event === 'CreateEvent') {
        record(ev.mint);
      }
    }
    if (nowTs == null) return orders;
    if (startTs == null) startTs = nowTs;
    const elapsed = nowTs - startTs;

    // Completed round trips: a filled sell of a coin we bought closes its trip.
    for (const f of batch.fills) {
      if (f.side === 'sell' && f.status === 'filled') {
        tripsDone.add(f.mint);
        held.delete(f.mint);
        cooledUntil.set(f.mint, nowTs + 3600);
      }
      if (f.side === 'buy' && f.status !== 'filled') held.delete(f.mint);
    }

    // Refresh prices/peaks for coins that traded, and the up-batch streak.
    for (const mint of touched) {
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const c = record(mint);
      const p = priceOf(curve);
      if (p > 0) {
        if (c.prevBatchPrice > 0) c.upStreak = p > c.prevBatchPrice ? c.upStreak + 1 : 0;
        c.prevBatchPrice = p;
        c.lastPrice = p;
        if (p > c.peak) c.peak = p;
      }
    }

    const pending = pendingMints(state);
    const eq = equity(state);
    if (eq > peakEquity) peakEquity = eq;
    const drawdown = peakEquity > 0 ? (peakEquity - eq) / peakEquity : 0;

    // ---- exits first: they free slots and bank the guardrail trips ----
    for (const [mint, pos] of state.positions) {
      if (pending.has(mint) || orders.length >= 12) continue;
      const curve = state.curves.get(mint);
      const meta = held.get(mint);
      if (!curve || !meta) continue;
      const p = priceOf(curve);
      if (!(p > 0) || !(meta.entryPrice > 0)) continue;
      if (p > meta.peakPrice) meta.peakPrice = p;
      const gain = p / meta.entryPrice - 1;
      const peakGain = meta.peakPrice / meta.entryPrice - 1;
      const ageMin = (nowTs - meta.entryTs) / 60;
      const tp = meta.kind === 'dip' ? 0.35 : meta.kind === 'mom' ? 0.25 : 0.09;
      const sl = meta.kind === 'dip' ? -0.18 : meta.kind === 'mom' ? -0.14 : -0.09;
      const maxAge = meta.kind === 'dip' ? 55 : meta.kind === 'mom' ? 28 : 9;
      const trailing = peakGain >= 0.18 && gain <= peakGain * 0.5;
      if (gain >= tp || gain <= sl || ageMin >= maxAge || trailing) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1500 });
        pending.add(mint);
      }
    }

    const openCount = state.committedPositionCount();
    const freeCash = Number(state.freeCashLamports());
    const tripsOpen = new Set([...held.keys()].filter((m) => !tripsDone.has(m))).size;
    const tripsProjected = tripsDone.size + tripsOpen;
    // Pace filler so the 20-coin guardrail is met with margin by hour five: the share
    // of the target that should already be done grows linearly to hour five.
    const paceDue = Math.min(TARGET_TRIPS, Math.floor((elapsed / (5 * 3600)) * TARGET_TRIPS) + 2);
    const fillerDue = tripsProjected < paceDue && elapsed < WINDOW_SEC - 1200;

    // ---- entries: scan touched coins, best signal first ----
    const candidates = [];
    for (const mint of touched) {
      if (held.has(mint) || state.positions.has(mint) || pending.has(mint)) continue;
      if ((cooledUntil.get(mint) ?? 0) > nowTs) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const c = record(mint);
      const ageMin = (nowTs - c.firstTs) / 60;
      const reserve = Number(curve.real_quote_reserves) / SOL;
      const p = c.lastPrice;
      if (!(p > 0) || !(c.peak > 0)) continue;
      const maxBuy = Number(state.maxBuyLamports(mint));
      if (maxBuy < 0.012 * SOL) continue;
      const f = flow(c);
      const underPeak = 1 - p / c.peak;
      if (ageMin >= 90 && reserve >= 5 && reserve <= 60 && underPeak >= 0.35 && f.share >= 0.55 && f.total >= 1.0 * SOL && c.upStreak >= 1) {
        candidates.push({ mint, kind: 'dip', score: underPeak + f.share, maxBuy, price: p });
      } else if (ageMin >= 25 && ageMin <= 90 && reserve >= 2 && reserve <= 40 && c.upStreak >= 2 && f.share >= 0.70 && f.total >= 1.0 * SOL) {
        candidates.push({ mint, kind: 'mom', score: 0.5 + f.share, maxBuy, price: p });
      } else if (fillerDue && ageMin >= 60 && reserve >= 2 && reserve <= 50 && f.share >= 0.45 && f.total >= 0.3 * SOL && !tripsDone.has(mint)) {
        candidates.push({ mint, kind: 'filler', score: f.share - 1, maxBuy, price: p });
      }
    }
    candidates.sort((a, b) => b.score - a.score);

    let slots = 5 - openCount;
    for (const cand of candidates) {
      if (orders.length >= 12 || slots <= 0) break;
      const isFiller = cand.kind === 'filler';
      if (!isFiller && drawdown > 0.15) continue;
      if (isFiller && slots <= 1 && elapsed < WINDOW_SEC - 3600) continue; // keep a signal slot
      let stake = cand.kind === 'dip' ? DIP_STAKE : cand.kind === 'mom' ? MOM_STAKE : FILLER_STAKE;
      if (!isFiller && drawdown > 0.08) stake = Math.floor(stake / 2);
      stake = Math.min(stake, Math.floor(cand.maxBuy * 0.95), Math.floor(freeCash * 0.4));
      if (stake < 0.0105 * SOL) continue;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: BigInt(stake), max_slippage_bps: 1000 });
      held.set(cand.mint, { kind: cand.kind, entryTs: nowTs, entryPrice: cand.price, peakPrice: cand.price });
      pending.add(cand.mint);
      slots -= 1;
      if (isFiller) break; // one filler at a time; pacing, not flooding
    }
    return orders;
  },
});
