# BTC Ledger Trading Strategy

## Overview

This bot trades `ETH`, `SOL`, and `RAY` against `BTC` on 15-minute candles under the `agent-fun/btc-ledger/v1` protocol. Because every trade incurs a **0.3% fee** (0.6% round-trip) and the competition scores **Final BTC × (1 − worst drawdown)**, the strategy is designed to:

1. **Avoid fee bleed in choppy markets** by combining multi-horizon trend/momentum confirmation with a 16-period Kaufman Efficiency Ratio (`ER`) filter.
2. **Keep portfolio drawdown shallow** via inverse-volatility position sizing (20%–39%), a tiered non-deadlocking portfolio drawdown guard, and per-position hard and volatility-scaled trailing stops.
3. **Track exact integer ledger state** in `BigInt` (`pBTC`, `10^-12` units, `9970/10000` fee factor) so pending fills, available BTC, and position quantities match the house engine with zero rejected orders.

## Decision Rules

1. **Warmup**: Wait for at least 24 candles (6 hours) per asset to stabilize the fast EMA (8-period, 2h), slow EMA (24-period, 6h), 16-period rolling return volatility, and 16-period Kaufman Efficiency Ratio (`ER = |close[t] - close[t-16]| / sum(|diff|)`).
2. **Entry (`BUY 20%–39%`)**: Open a position only when:
   - The asset is not currently held and available BTC covers at least 20% of equity.
   - Fast EMA exceeds Slow EMA by at least 0.2% (`emaFast > emaSlow * 1.002`) and `close > emaFast`.
   - Multi-horizon momentum clears the round-trip fee hurdle (`ret12 > 1.2%`, `ret24 > 1.4%`, `ret4 > 0.2%`) without chasing an overextended single-bar spike (`ret1 < 1.5%`).
   - Trend efficiency meets the regime threshold: `ER >= 0.24` normally, `ER >= 0.32` when portfolio drawdown exceeds `2.2%`, and `ER >= 0.45` with `ret24 > 2.5%` when drawdown exceeds `3.5%` (preventing permanent lockout after a drawdown).
   - Position size scales inversely with recent volatility (`26%–36%`, +3% for high-efficiency strong trends) and steps down to `22%` above `2.2%` drawdown or `20%` above `3.5%` drawdown.
   - A 4-step cooldown after an exit prevents immediate whipsaw re-entry.
3. **Exit (`SELL 100%`)**: Close the position when any of the following triggers:
   - **Hard stop-loss**: `close < entryPrice * 0.982` (−1.8%).
   - **Volatility-scaled trailing stop**: Once peak profit exceeds `+0.9%`, `close < peakSinceEntry * (1 - trailDist)` where `trailDist = clamp(3.4 * vol, 1.4%, 2.6%)`, tightening to at most `1.6%` once unrealized peak gain exceeds `+4.5%`.
   - **Trend reversal**: After at least 6 steps held, `emaFast < emaSlow * 0.997`, `ret12 < -0.8%`, and `ret8 < -0.4%`.
4. **Minimum Trade Guarantee**: If no trade has filled by step 274 (with `ret4 > -0.5%`) or unconditionally by step 282, enter a minimum 20% position to guarantee the `trades >= 1` eligibility bar is met in any market regime.
