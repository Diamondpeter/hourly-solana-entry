// Volatility-gated cross-asset momentum rotation.
// Rank by blended 24h/72h return per unit realised volatility, hold top 2
// with positive trend, cash otherwise, rebalance every 4 bars, hard stop.
import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE = 4;
const HOLD = 3;
const STOP = -0.08;
const hist = new Map<string, number[]>();
const entryPx = new Map<string, number>();
let nextAt = 24;
let entering: string[] | null = null;

function score(closes: number[]): number | null {
  const n = closes.length;
  if (n < 25 || closes[n - 1] <= 0) return null;
  const r24 = closes[n - 1] / closes[n - 25] - 1;
  const back = Math.min(72, n - 1);
  const rLong = closes[n - 1] / closes[n - 1 - back] - 1;
  let mean = 0; const rets: number[] = [];
  for (let i = Math.max(1, n - 24); i < n; i++) {
    const r = Math.log(closes[i] / closes[i - 1]);
    rets.push(r); mean += r;
  }
  mean /= rets.length;
  let v = 0;
  for (const r of rets) v += (r - mean) ** 2;
  const vol = Math.sqrt(v / rets.length) + 0.002;
  const trend = 0.65 * r24 + 0.35 * rLong;
  if (trend <= 0) return null;
  return trend / vol;
}

function target(state: BarsState): string[] {
  const ranked: { s: string; sc: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const sc = score(hist.get(symbol) ?? []);
    if (sc !== null) ranked.push({ s: symbol, sc });
  }
  ranked.sort((a, b) => b.sc - a.sc || (a.s < b.s ? -1 : 1));
  return ranked.slice(0, HOLD).map((x) => x.s);
}

function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const room = HOLD - state.positions.size;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, Math.max(0, room));
  if (!coming.length) return [];
  // deploy 92% of cash, capped by max weight
  const deploy = (state.cash * 92n) / 100n;
  const even = deploy / BigInt(coming.length);
  const cap = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
  const slice = even < cap ? even : cap;
  if (slice < BigInt(state.hello.fees.min_notional_quote_units)) return [];
  for (const s of coming) entryPx.set(s, Number(state.close(s)));
  return coming.map((symbol) => ({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: 10000 }));
}

await runBars({
  onHello(state) { nextAt = Math.max(24, state.warmupBars); },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const c = state.close(symbol);
      const arr = hist.get(symbol) ?? [];
      if (c !== null) arr.push(Number(c));
      hist.set(symbol, arr);
    }
    // hard stop check every bar
    const stopped: OrderInput[] = [];
    for (const [symbol, p] of state.positions) {
      const c = state.close(symbol); const e = entryPx.get(symbol);
      if (c !== null && e && Number(c) / e - 1 <= STOP) {
        stopped.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: 10000 });
        entryPx.delete(symbol);
      }
    }
    if (stopped.length) return stopped;
    if (entering !== null) { const o = buys(state, entering); entering = null; return o; }
    if (batch.seq < nextAt) return [];
    nextAt = batch.seq + REBALANCE;
    const want = target(state);
    const sells: OrderInput[] = [...state.positions]
      .filter(([s]) => !want.includes(s))
      .map(([symbol, p]) => { entryPx.delete(symbol); return { side: 'sell' as const, symbol, qty: p.qty, max_slippage_bps: 10000 }; });
    if (!sells.length) return buys(state, want);
    entering = want;
    return sells;
  },
});
