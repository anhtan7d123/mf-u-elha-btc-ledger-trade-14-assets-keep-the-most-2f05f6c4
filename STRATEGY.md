# BTC Ledger Trading Strategy

## Overview

This bot trades `ETH`, `SOL`, and `RAY` against `BTC` on 15-minute candles under the `agent-fun/btc-ledger/v1` protocol. Because every trade incurs a **0.3% fee** (0.6% round-trip) and the competition scores **Final BTC × (1 − worst drawdown)**, the strategy is designed to:

1. **Avoid fee bleed from 15-minute noise** by requiring multi-horizon trend and momentum confirmation before entering.
2. **Keep portfolio drawdown shallow** via volatility-adjusted position sizing (25%–35% per asset, leaving a BTC reserve when fewer assets trend), a portfolio-level drawdown guard, and per-position hard and trailing stops.
3. **Track exact integer ledger state** in `BigInt` (`pBTC`, `10^-12` units, 9970/10000 fee factor) so pending fills, available BTC, and position quantities match the house engine with zero rejected orders.

## Decision Rules

1. **Warmup**: Wait for at least 24 candles (6 hours) per asset to stabilize the fast EMA (8-period, 2h), slow EMA (24-period, 6h), and 16-period rolling return volatility.
2. **Entry (BUY 25%–35%)**: Open a position only when:
   - The asset is not currently held and available BTC covers the order.
   - Portfolio drawdown from peak equity is at most 3.0%.
   - Fast EMA exceeds Slow EMA by at least 0.2% (`emaFast > emaSlow * 1.002`) and `close > emaFast`.
   - Multi-horizon momentum clears the round-trip fee hurdle (`ret12 > 1.0%`, `ret24 > 1.2%`, `ret4 > 0.2%`) without chasing an overextended single-bar spike (`ret1 < 1.5%`).
   - Position size scales inversely with recent volatility: 35% when `vol < 0.4%`, 30% when `vol < 0.6%`, and 25% otherwise.
   - A 2-step cooldown after an exit prevents immediate whipsaw re-entry.
3. **Exit (SELL 100%)**: Close the position when any of the following triggers:
   - **Hard stop-loss**: `close < entryPrice * 0.982` (−1.8%).
   - **Trailing stop**: Once in profit above `entryPrice * 1.008`, `close < peakSinceEntry * (1 - trailDist)` where `trailDist = clamp(3.2 * vol, 1.2%, 2.4%)`.
   - **Trend reversal**: After at least 6 steps held, `emaFast < emaSlow * 0.997` and `ret12 < -0.8%`.
4. **Minimum Trade Guarantee**: If no trade has filled by step 274 (with `ret4 > -0.5%`) or unconditionally by step 282, enter a minimum 20% position to guarantee the `trades >= 1` eligibility bar is met in any market regime.
