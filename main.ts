// BTC Ledger bot: slow EMA regime filter + fast EMA trend entries.
//
// Strategy (see STRATEGY.md): per asset, EMA(8) vs EMA(48) on the close quoted
// in pBTC. Enter (buy 34% of total holdings) only when the fast EMA is above the
// slow EMA and the close is above the slow EMA; exit (sell 100%) when the fast
// EMA falls below the slow EMA, the close falls 0.3% under the slow EMA, or the
// position drops 3% under its fill price. A global drawdown guard sells
// everything and pauses entries while total holdings sit more than 5% under
// their peak. The bot tracks its own ledger (balance, positions, pending fills)
// exactly as the engine does, so every sizing and guard decision uses the same
// total holdings E the replay uses. Fully deterministic: no randomness, no
// clock, no network; all prices are compared as BigInt, EMAs as float64.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON line in per candle, one JSON
// decision line out, in lockstep, until stdin ends. Run: `node main.ts`.

const STEP_MS = 15 * 60_000;
const FAST = 8;
const SLOW = 48;
const BUY_PCT = 34;
const STOP_PCT = 0.03; // sell when close falls 3% under the fill price
const EXIT_EPS = 0.003; // sell when close falls 0.3% under the slow EMA
const DD_GUARD = 0.05; // sell all + pause when holdings fall 5% under peak
const START_PBTC = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const SCALE = 1_000_000_000_000n;
const HOLD = '{"action":"hold"}';

interface AssetState {
  emaFast: number | null;
  emaSlow: number | null;
  seen: number; // candles seen
  entryPrice: bigint | null; // fill price of the open position, pBTC
  pending: { side: 'buy' | 'sell'; spendOrQty: bigint; t: number } | null;
}

const assets = new Map<string, AssetState>();
let balance = START_PBTC;
const positions = new Map<string, bigint>(); // qty in 1e-12 units
const latestClose = new Map<string, bigint>();
let equityPeak = START_PBTC;
let paused = false;

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { emaFast: null, emaSlow: null, seen: 0, entryPrice: null, pending: null };
    assets.set(asset, s);
  }
  return s;
}

function posOf(asset: string): bigint {
  return positions.get(asset) ?? 0n;
}

/** Total holdings E: balance + every position at its latest close, floored per position. */
function totalHoldings(): bigint {
  let e = balance;
  for (const [asset, qty] of positions) {
    const c = latestClose.get(asset);
    if (c !== undefined && qty > 0n) e += (qty * c) / SCALE;
  }
  return e;
}

/**
 * Resolve this asset's pending order: it filled at this candle's open when this
 * is the very next step, and was rejected when the asset skipped a candle.
 */
function resolvePending(s: AssetState, asset: string, t: number, open: bigint): void {
  const p = s.pending;
  if (p === null) return;
  s.pending = null;
  if (t !== p.t + STEP_MS) return; // rejected: no candle at the next step
  if (p.side === 'buy') {
    const qty = ((p.spendOrQty * FEE_NUM) / FEE_DEN) * SCALE / open;
    if (qty > 0n) {
      positions.set(asset, posOf(asset) + qty);
      balance -= p.spendOrQty;
      s.entryPrice = open;
    }
  } else {
    const qty = p.spendOrQty <= posOf(asset) ? p.spendOrQty : posOf(asset);
    if (qty > 0n) {
      balance += ((qty * open) / SCALE) * FEE_NUM / FEE_DEN;
      positions.set(asset, posOf(asset) - qty);
      if (posOf(asset) === 0n) s.entryPrice = null;
    }
  }
}

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const openB = BigInt(open);
  const closeB = BigInt(close);
  const s = stateFor(asset);
  resolvePending(s, asset, t, openB);
  latestClose.set(asset, closeB);

  // EMA update on the close (float64; deterministic for identical input).
  const price = Number(closeB);
  const aFast = 2 / (FAST + 1);
  const aSlow = 2 / (SLOW + 1);
  s.emaFast = s.emaFast === null ? price : aFast * price + (1 - aFast) * s.emaFast;
  s.emaSlow = s.emaSlow === null ? price : aSlow * price + (1 - aSlow) * s.emaSlow;
  s.seen += 1;

  const e = totalHoldings();
  if (e > equityPeak) equityPeak = e;
  if (e * 100n < equityPeak * 95n) paused = true; // >5% under peak

  const held = posOf(asset) > 0n;
  if (s.seen <= SLOW) return HOLD;

  const fast = s.emaFast as number;
  const slow = s.emaSlow as number;
  const up = fast > slow && price > slow;

  if (held) {
    const stopHit =
      s.entryPrice !== null &&
      closeB * 100n < s.entryPrice * 97n;
    if (paused || fast < slow || price < slow * (1 - EXIT_EPS) || stopHit) {
      const qty = posOf(asset);
      if (qty > 0n) {
        s.pending = { side: 'sell', spendOrQty: qty, t };
        return '{"action":"sell","pct":100}';
      }
    }
    return HOLD;
  }

  // Flat: enter only on a confirmed uptrend; unpause once the trend is back.
  if (paused) {
    if (!up) return HOLD;
    paused = false;
  }
  if (!up) return HOLD;
  const spend = (e * BigInt(BUY_PCT)) / 100n;
  let pendingSpend = 0n;
  for (const a of assets.values()) {
    if (a.pending !== null && a.pending.side === 'buy') pendingSpend += a.pending.spendOrQty;
  }
  if (spend <= 0n || spend > balance - pendingSpend) return HOLD;
  s.pending = { side: 'buy', spendOrQty: spend, t };
  return `{"action":"buy","pct":${BUY_PCT}}`;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

async function main(): Promise<void> {
  for await (const line of stdinLines()) {
    process.stdout.write(decide(line) + '\n');
  }
}

main();
