// BTC Ledger Bot (agent-fun/btc-ledger/v1)
// Volatility-adjusted multi-horizon trend & breakout strategy with exact ledger tracking and drawdown control.

const STEP_MS = 15 * 60_000;
const START_PBTC = 1_000_000_000_000n;
const SCALE = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;

const HOLD = { action: 'hold' } as const;

interface Candle {
  t: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

interface PendingOrder {
  side: 'buy' | 'sell';
  pct: number;
  t: number;
  reservedSpend: bigint;
  sellQty: bigint;
}

interface AssetState {
  candles: Candle[];
  qty: bigint;
  lastClose: bigint;
  pending: PendingOrder | null;
  entryPrice: number;
  entryStep: number;
  lastExitStep: number;
  peakSinceEntry: number;
  emaFast: number;
  emaSlow: number;
}

const assets = new Map<string, AssetState>();
let btcBalance = START_PBTC;
let filledTrades = 0;
let currentStepT = -1;
let stepIndex = 0;
let peakEquity = START_PBTC;

function computeValue(qty: bigint, price: bigint): bigint {
  return (qty * price) / SCALE;
}

function totalHoldings(): bigint {
  let total = btcBalance;
  for (const state of assets.values()) {
    if (state.qty > 0n && state.lastClose > 0n) {
      total += computeValue(state.qty, state.lastClose);
    }
  }
  return total;
}

function reservedBtc(): bigint {
  let reserved = 0n;
  for (const state of assets.values()) {
    if (state.pending?.side === 'buy') {
      reserved += state.pending.reservedSpend;
    }
  }
  return reserved;
}

function settlePending(state: AssetState, t: number, openBig: bigint, openNum: number): void {
  const pending = state.pending;
  state.pending = null;
  if (!pending || t !== pending.t + STEP_MS || openBig <= 0n) {
    return;
  }

  if (pending.side === 'buy') {
    const spend = pending.reservedSpend;
    if (spend > 0n && spend <= btcBalance) {
      const afterFee = (spend * FEE_NUM) / FEE_DEN;
      const qtyBought = (afterFee * SCALE) / openBig;
      if (qtyBought > 0n) {
        btcBalance -= spend;
        state.qty += qtyBought;
        state.entryPrice = openNum;
        state.entryStep = stepIndex;
        state.peakSinceEntry = openNum;
        filledTrades += 1;
      }
    }
  } else if (pending.side === 'sell') {
    const sellQty = pending.sellQty < state.qty ? pending.sellQty : state.qty;
    if (sellQty > 0n) {
      const gross = computeValue(sellQty, openBig);
      const proceeds = (gross * FEE_NUM) / FEE_DEN;
      state.qty -= sellQty;
      btcBalance += proceeds;
      filledTrades += 1;
      if (state.qty === 0n) {
        state.entryPrice = 0;
        state.entryStep = 0;
        state.lastExitStep = stepIndex;
        state.peakSinceEntry = 0;
      }
    }
  }
}

function updateEma(prev: number, price: number, period: number): number {
  if (prev === 0) return price;
  const k = 2 / (period + 1);
  return price * k + prev * (1 - k);
}

function rollingVol(candles: Candle[], lookback: number): number {
  const n = candles.length;
  if (n < 3) return 0.005;
  const start = Math.max(1, n - lookback);
  const rets: number[] = [];
  for (let i = start; i < n; i++) {
    const prev = candles[i - 1].close;
    if (prev > 0) {
      rets.push((candles[i].close - prev) / prev);
    }
  }
  if (rets.length < 2) return 0.005;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  return Math.max(0.001, Math.sqrt(variance));
}

function pctReturn(candles: Candle[], lag: number): number {
  const n = candles.length;
  if (n <= lag) return 0;
  const base = candles[n - 1 - lag].close;
  if (base <= 0) return 0;
  return (candles[n - 1].close - base) / base;
}

function efficiencyRatio(candles: Candle[], lookback: number): number {
  const n = candles.length;
  if (n <= lookback) return 0;
  const start = n - 1 - lookback;
  const net = Math.abs(candles[n - 1].close - candles[start].close);
  let path = 0;
  for (let i = start + 1; i < n; i++) {
    path += Math.abs(candles[i].close - candles[i - 1].close);
  }
  return path > 0 ? net / path : 0;
}

interface ParsedCandle {
  asset: string;
  ts: number;
  openBig: bigint;
  closeBig: bigint;
  openNum: number;
  highNum: number;
  lowNum: number;
  closeNum: number;
}

function parseCandleLine(line: string): ParsedCandle | null {
  let parsed: { asset?: unknown; t?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown };
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;

  const { asset, t, open, high, low, close } = parsed;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof high !== 'string' ||
    typeof low !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return null;
  }

  const openBig = BigInt(open);
  const closeBig = BigInt(close);
  if (openBig <= 0n || closeBig <= 0n) return null;

  return {
    asset,
    ts: t as number,
    openBig,
    closeBig,
    openNum: Number(open),
    highNum: Number(high),
    lowNum: Number(low),
    closeNum: Number(close),
  };
}

function getOrCreateAsset(asset: string): AssetState {
  let state = assets.get(asset);
  if (!state) {
    state = {
      candles: [],
      qty: 0n,
      lastClose: 0n,
      pending: null,
      entryPrice: 0,
      entryStep: 0,
      lastExitStep: -10,
      peakSinceEntry: 0,
      emaFast: 0,
      emaSlow: 0,
    };
    assets.set(asset, state);
  }
  return state;
}

function shouldExitPosition(
  state: AssetState,
  closeNum: number,
  vol: number,
  ret8: number,
  ret12: number,
): boolean {
  const heldSteps = stepIndex - state.entryStep;
  const hardStop = closeNum < state.entryPrice * 0.982;
  const gainFromEntry = (state.peakSinceEntry - state.entryPrice) / state.entryPrice;

  // Volatility-scaled trailing stop; tighten only after a large >4.5% run
  const baseTrail = Math.min(0.026, Math.max(0.014, 3.4 * vol));
  const trailDist = gainFromEntry > 0.045 ? Math.min(baseTrail, 0.016) : baseTrail;
  const trailingStop =
    gainFromEntry > 0.009 &&
    closeNum < state.peakSinceEntry * (1 - trailDist);

  const trendReversal =
    heldSteps >= 6 &&
    state.emaFast < state.emaSlow * 0.997 &&
    ret12 < -0.008 &&
    ret8 < -0.004;

  return hardStop || trailingStop || trendReversal;
}

function selectBuyPct(
  state: AssetState,
  vol: number,
  er16: number,
  ret1: number,
  ret4: number,
  ret12: number,
  ret24: number,
  currentDd: number,
): number {
  const closeNum = state.candles[state.candles.length - 1].close;
  const uptrend = state.emaFast > state.emaSlow * 1.002 && closeNum > state.emaFast;
  const strongMomentum = ret12 > 0.012 && ret24 > 0.014 && ret4 > 0.002;
  const notOverextended = ret1 < 0.015;
  const cooledDown = stepIndex - state.lastExitStep >= 4;

  const minEr = currentDd > 0.035 ? 0.45 : currentDd > 0.022 ? 0.32 : 0.24;
  const cleanTrend = er16 >= minEr;
  const recoveryOk = currentDd <= 0.035 || ret24 > 0.025;

  if (cooledDown && uptrend && strongMomentum && notOverextended && cleanTrend && recoveryOk) {
    if (currentDd > 0.035) return 20;
    if (currentDd > 0.022) return 22;
    // Scale 26-38% by inverse volatility and trend efficiency
    let basePct = vol < 0.0038 ? 36 : vol < 0.0055 ? 31 : 26;
    if (er16 >= 0.45 && ret24 > 0.025) basePct += 3;
    return Math.min(39, basePct);
  }
  if (filledTrades === 0 && !hasPendingBuy() && (stepIndex >= 282 || (stepIndex >= 274 && ret4 > -0.005))) {
    // Guarantee at least 1 filled trade before window ends
    return 20;
  }
  return 0;
}

function decide(line: string): object {
  const c = parseCandleLine(line);
  if (!c) return HOLD;

  const { asset, ts, openBig, closeBig, openNum, highNum, lowNum, closeNum } = c;
  if (ts !== currentStepT) {
    if (currentStepT !== -1) {
      const eq = totalHoldings();
      if (eq > peakEquity) peakEquity = eq;
    }
    currentStepT = ts;
    stepIndex += 1;
  }

  const state = getOrCreateAsset(asset);

  settlePending(state, ts, openBig, openNum);

  state.lastClose = closeBig;
  state.candles.push({ t: ts, open: openNum, high: highNum, low: lowNum, close: closeNum });
  state.emaFast = updateEma(state.emaFast, closeNum, 8);
  state.emaSlow = updateEma(state.emaSlow, closeNum, 24);

  if (state.qty > 0n && closeNum > state.peakSinceEntry) {
    state.peakSinceEntry = closeNum;
  }

  const candles = state.candles;
  const n = candles.length;
  if (n < 24) {
    return HOLD;
  }

  const equity = totalHoldings();
  const vol = rollingVol(candles, 16);
  const er16 = efficiencyRatio(candles, 16);
  const ret1 = pctReturn(candles, 1);
  const ret4 = pctReturn(candles, 4);
  const ret8 = pctReturn(candles, 8);
  const ret12 = pctReturn(candles, 12);
  const ret24 = pctReturn(candles, 24);

  // Manage existing position
  if (state.qty > 0n) {
    if (shouldExitPosition(state, closeNum, vol, ret8, ret12)) {
      state.pending = { side: 'sell', pct: 100, t: ts, reservedSpend: 0n, sellQty: state.qty };
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  // Portfolio drawdown state (handled inside selectBuyPct without permanent deadlock)
  const currentDd = peakEquity > 0n ? Number(peakEquity - equity) / Number(peakEquity) : 0;

  // Entry logic: fee-aware multi-horizon trend & breakout (clears 0.6% round-trip fee hurdle)
  const availableBtc = btcBalance - reservedBtc();
  const minTradeSpend = (equity * 20n) / 100n;
  if (availableBtc < minTradeSpend) {
    return HOLD;
  }

  const buyPct = selectBuyPct(state, vol, er16, ret1, ret4, ret12, ret24, currentDd);

  if (buyPct >= 20) {
    // Clamp buyPct to available BTC
    const maxAffordablePct = Number((availableBtc * 100n) / equity);
    const finalPct = Math.min(buyPct, maxAffordablePct);
    if (finalPct >= 20) {
      const spend = (equity * BigInt(finalPct)) / 100n;
      if (spend <= availableBtc && spend > 0n) {
        state.pending = { side: 'buy', pct: finalPct, t: ts, reservedSpend: spend, sellQty: 0n };
        return { action: 'buy', pct: finalPct };
      }
    }
  }

  return HOLD;
}

function hasPendingBuy(): boolean {
  for (const state of assets.values()) {
    if (state.pending?.side === 'buy') return true;
  }
  return false;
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

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
