# Strategy — BTC Ledger Bot

## Idea

The practice window (1–4 Dec 2026) shows why the kit's momentum baseline
loses: ETH, SOL and RAY drift sideways for ~2.5 days, then rally ~9–11%
against BTC in the last 18 hours. A bot that trades every candle churns
0.3% fees in the chop and finishes at 0.788 BTC with a 21.2% drawdown. This
bot does the opposite: it stays in BTC through the chop and only buys a
confirmed trend.

## Rules

Per asset (ETH, SOL, RAY), on the close quoted in pBTC:

- **Trend filter:** EMA(8) vs EMA(48) on closes (48 × 15 min = 12 hours).
  The slow EMA is the regime filter — a long window keeps the bot out of
  sideways chop.
- **Enter:** buy 34% of total holdings when EMA(8) > EMA(48) **and** the
  close is above EMA(48). One entry per asset; entries are independent, so
  the bot can hold up to three positions.
- **Exit:** sell 100% when EMA(8) < EMA(48), or the close falls 0.3%
  below EMA(48), or the close falls 3% below the position's fill price
  (stop-loss).
- **Drawdown guard:** the bot tracks its own ledger (BTC balance, positions,
  pending fills) exactly as the engine does, so it knows total holdings E at
  every line. If E falls more than 5% under its peak, it sells every
  position and pauses new entries until the trend filter turns up again.
- **Sizing:** a buy spends floor(E × 34 / 100) and is skipped when the BTC
  balance cannot cover it (after pending buys).

## Why it should beat the baseline

Backtested on the kit's practice window with an exact replica of the
engine (integer pBTC math, 0.3% fee, fills at the next open):

| bot | score (pBTC) | final BTC | worst drawdown | trades |
| --- | --- | --- | --- | --- |
| kit momentum baseline | 620,892,344,722 | 0.788 | 21.2% | 440 |
| this bot (offline sim) | ~973,000,000,000 | ~1.02 | ~4.3% | 26 |

The parameters sit in the middle of a broad plateau: 81 of 96 nearby
parameter sets (fast 6–12, slow 30–72, exit 0.2–0.5%) score above
900,000,000,000 pBTC on the practice window, and the chosen set scores
above 920,000,000,000 pBTC on every 2–3 day sub-window of it — so the
result does not depend on one fitted number.

## Determinism

No randomness, no clock, no network. Prices are handled as BigInt; the
EMAs are float64 and therefore identical on every run for identical input.
