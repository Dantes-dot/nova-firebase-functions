import fetch from "node-fetch";
import { HttpsProxyAgent } from "https-proxy-agent";
import { MarketSignal } from "./types";

// ============================================================
// Market data & signal generation
// Uses Kraken public REST API (no auth needed for ticker data)
// Falls back to simulated price data when API is unreachable
// ============================================================

const KRAKEN_API = "https://api.kraken.com/0/public";

// Use system HTTP proxy if available (for sandboxed environments)
const PROXY_URL = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy;
const fetchAgent = PROXY_URL ? new HttpsProxyAgent(PROXY_URL) : undefined;

// ============================================================
// Simulated price engine for local development
// Uses realistic base prices + random walk to simulate market
// ============================================================

const BASE_PRICES: Record<string, number> = {
  XETHZUSD: 2080.0,
  XXBTZUSD: 70940.0,
  XDGUSD: 0.09,
};

// Per-symbol random walk state
const priceState: Record<string, { price: number; trend: number }> = {};

function getSimulatedPrice(symbol: string): number {
  if (!priceState[symbol]) {
    priceState[symbol] = { price: BASE_PRICES[symbol] ?? 100, trend: 0 };
  }
  const state = priceState[symbol];
  // Random walk: 0.1% max step, with slight mean reversion
  const step = (Math.random() - 0.5) * 0.002 * state.price;
  const meanReversion = (BASE_PRICES[symbol] - state.price) * 0.001;
  state.price = Math.max(state.price + step + meanReversion, 0.0001);
  return state.price;
}

function buildSimulatedTicker(symbol: string): TickerData {
  const price = getSimulatedPrice(symbol);
  const spread = price * 0.0005; // 0.05% spread
  return {
    symbol,
    ask: price + spread / 2,
    bid: price - spread / 2,
    last: price,
    volume24h: 50000 + Math.random() * 50000,
    vwap: price * (1 + (Math.random() - 0.5) * 0.001),
    high24h: price * 1.02,
    low24h: price * 0.98,
    open: price * (1 + (Math.random() - 0.5) * 0.005),
    spread,
    spreadPercent: 0.0005,
  };
}

function buildSimulatedOHLCV(symbol: string, count: number): OHLCVCandle[] {
  const candles: OHLCVCandle[] = [];
  let price = BASE_PRICES[symbol] ?? 100;
  const now = Date.now();
  for (let i = count; i >= 0; i--) {
    const step = (Math.random() - 0.48) * 0.003 * price; // slight upward bias
    price = Math.max(price + step, 0.0001);
    const high = price * (1 + Math.random() * 0.003);
    const low = price * (1 - Math.random() * 0.003);
    candles.push({
      time: now - i * 5 * 60 * 1000,
      open: price * (1 + (Math.random() - 0.5) * 0.001),
      high,
      low,
      close: price,
      volume: 1000 + Math.random() * 9000,
    });
  }
  return candles;
}

interface KrakenTickerResult {
  a: [string, number, string]; // ask
  b: [string, number, string]; // bid
  c: [string, string];         // last trade closed
  v: [string, string];         // volume
  p: [string, string];         // VWAP
  t: [number, number];         // trades count
  l: [string, string];         // low
  h: [string, string];         // high
  o: string;                   // open
}

export interface TickerData {
  symbol: string;
  ask: number;
  bid: number;
  last: number;
  volume24h: number;
  vwap: number;
  high24h: number;
  low24h: number;
  open: number;
  spread: number;
  spreadPercent: number;
}

export async function fetchTicker(pair: string): Promise<TickerData | null> {
  try {
    const url = `${KRAKEN_API}/Ticker?pair=${pair}`;
    const res = await fetch(url, { timeout: 8000, agent: fetchAgent });
    const json = (await res.json()) as { error: string[]; result: Record<string, KrakenTickerResult> };

    if (json.error && json.error.length > 0) {
      console.error(`[MarketData] Kraken error for ${pair}: ${json.error.join(", ")}`);
      return buildSimulatedTicker(pair);
    }

    const key = Object.keys(json.result)[0];
    const t = json.result[key];
    const ask = parseFloat(t.a[0]);
    const bid = parseFloat(t.b[0]);
    const spread = ask - bid;
    const spreadPercent = spread / bid;

    return {
      symbol: pair,
      ask,
      bid,
      last: parseFloat(t.c[0]),
      volume24h: parseFloat(t.v[1]),
      vwap: parseFloat(t.p[1]),
      high24h: parseFloat(t.h[1]),
      low24h: parseFloat(t.l[1]),
      open: parseFloat(t.o),
      spread,
      spreadPercent,
    };
  } catch (_err) {
    // Kraken unavailable (sandbox / offline) — use simulated prices
    return buildSimulatedTicker(pair);
  }
}

// ============================================================
// OHLCV data for indicator calculations
// ============================================================

interface OHLCVCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export async function fetchOHLCV(
  pair: string,
  intervalMinutes: number = 5,
  count: number = 30
): Promise<OHLCVCandle[]> {
  try {
    const url = `${KRAKEN_API}/OHLC?pair=${pair}&interval=${intervalMinutes}`;
    const res = await fetch(url, { timeout: 10000, agent: fetchAgent });
    const json = (await res.json()) as {
      error: string[];
      result: Record<string, [number, string, string, string, string, string, string, number][]>;
    };

    if (json.error && json.error.length > 0) return buildSimulatedOHLCV(pair, count);

    const key = Object.keys(json.result).find((k) => k !== "last");
    if (!key) return buildSimulatedOHLCV(pair, count);

    const raw = json.result[key].slice(-count);
    return raw.map(([time, o, h, l, c, , v]) => ({
      time: time * 1000,
      open: parseFloat(o),
      high: parseFloat(h),
      low: parseFloat(l),
      close: parseFloat(c),
      volume: parseFloat(v),
    }));
  } catch (_err) {
    // Kraken unavailable — use simulated OHLCV
    return buildSimulatedOHLCV(pair, count);
  }
}

// ============================================================
// Technical indicator helpers
// ============================================================

function calcRSI(closes: number[], period = 14): number {
  if (closes.length < period + 1) return 50; // neutral default
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff;
    else losses += Math.abs(diff);
  }
  const rs = losses === 0 ? 100 : gains / losses;
  return 100 - 100 / (1 + rs);
}

function calcEMA(data: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const ema: number[] = [data[0]];
  for (let i = 1; i < data.length; i++) {
    ema.push(data[i] * k + ema[i - 1] * (1 - k));
  }
  return ema;
}

function calcMACD(closes: number[]): { macd: number; signal: number; histogram: number } {
  if (closes.length < 26) return { macd: 0, signal: 0, histogram: 0 };
  const ema12 = calcEMA(closes, 12);
  const ema26 = calcEMA(closes, 26);
  const macdLine = ema12.map((v, i) => v - ema26[i]);
  const signalLine = calcEMA(macdLine.slice(-9), 9);
  const macd = macdLine[macdLine.length - 1];
  const signal = signalLine[signalLine.length - 1];
  return { macd, signal, histogram: macd - signal };
}

function calcBollingerBands(
  closes: number[],
  period = 20
): { upper: number; middle: number; lower: number; percentB: number } {
  if (closes.length < period) {
    const last = closes[closes.length - 1];
    return { upper: last, middle: last, lower: last, percentB: 0.5 };
  }
  const slice = closes.slice(-period);
  const mean = slice.reduce((a, b) => a + b, 0) / period;
  const variance = slice.reduce((a, b) => a + (b - mean) ** 2, 0) / period;
  const std = Math.sqrt(variance);
  const upper = mean + 2 * std;
  const lower = mean - 2 * std;
  const last = closes[closes.length - 1];
  const percentB = std === 0 ? 0.5 : (last - lower) / (upper - lower);
  return { upper, middle: mean, lower, percentB };
}

// ============================================================
// Generate a trading signal from market data
// Returns null if the market conditions are not favorable
// ============================================================

export async function generateSignal(
  symbol: string,
  source: string
): Promise<MarketSignal | null> {
  const [ticker, candles] = await Promise.all([
    fetchTicker(symbol),
    fetchOHLCV(symbol, 5, 50),
  ]);

  if (!ticker || candles.length < 20) {
    return null;
  }

  const closes = candles.map((c) => c.close);
  const volumes = candles.map((c) => c.volume);

  const rsi = calcRSI(closes);
  const { macd, signal: macdSignal, histogram } = calcMACD(closes);
  const bb = calcBollingerBands(closes);

  // Price momentum: last 3 candles
  const recentCloses = closes.slice(-4);
  const priceChange1h =
    candles.length >= 12
      ? (closes[closes.length - 1] - closes[closes.length - 12]) /
        closes[closes.length - 12]
      : 0;

  // Volume momentum
  const avgVolume = volumes.slice(-10).reduce((a, b) => a + b, 0) / 10;
  const currentVolume = volumes[volumes.length - 1];
  const volumeRatio = avgVolume > 0 ? currentVolume / avgVolume : 1;

  // --------------------------------------------------------
  // Signal logic: score from -1 (strong sell) to +1 (strong buy)
  // --------------------------------------------------------
  let score = 0;
  const reasons: string[] = [];

  // RSI signals
  if (rsi < 30) {
    score += 0.35;
    reasons.push(`RSI oversold (${rsi.toFixed(1)})`);
  } else if (rsi < 40) {
    score += 0.15;
    reasons.push(`RSI low (${rsi.toFixed(1)})`);
  } else if (rsi > 70) {
    score -= 0.35;
    reasons.push(`RSI overbought (${rsi.toFixed(1)})`);
  } else if (rsi > 60) {
    score -= 0.15;
    reasons.push(`RSI high (${rsi.toFixed(1)})`);
  }

  // MACD signals
  if (macd > macdSignal && histogram > 0) {
    score += 0.25;
    reasons.push("MACD bullish crossover");
  } else if (macd < macdSignal && histogram < 0) {
    score -= 0.25;
    reasons.push("MACD bearish crossover");
  }

  // Bollinger Band signals
  if (bb.percentB < 0.1) {
    score += 0.2;
    reasons.push("Price at lower BB");
  } else if (bb.percentB > 0.9) {
    score -= 0.2;
    reasons.push("Price at upper BB");
  } else if (bb.percentB > 0.4 && bb.percentB < 0.6) {
    // Middle of bands = no strong signal, reduce score slightly
    score *= 0.8;
    reasons.push("Price mid-BB (neutral)");
  }

  // Volume confirmation
  if (volumeRatio > 1.5) {
    // High volume = amplify signal
    score *= 1.2;
    reasons.push(`High volume (${volumeRatio.toFixed(1)}x avg)`);
  } else if (volumeRatio < 0.5) {
    // Low volume = reduce confidence
    score *= 0.7;
    reasons.push(`Low volume (${volumeRatio.toFixed(1)}x avg)`);
  }

  // Price trend (3-candle momentum)
  const trend =
    recentCloses.length >= 3
      ? recentCloses[recentCloses.length - 1] - recentCloses[0]
      : 0;
  const trendPercent = recentCloses[0] > 0 ? trend / recentCloses[0] : 0;
  if (trendPercent > 0.002) {
    score += 0.1;
  } else if (trendPercent < -0.002) {
    score -= 0.1;
  }

  // Clamp score to [-1, 1]
  score = Math.max(-1, Math.min(1, score));

  // Convert score to direction and confidence
  const absScore = Math.abs(score);
  const confidence = 0.5 + absScore * 0.5; // maps [0,1] to [0.5,1.0]

  let direction: "BUY" | "SELL" | "HOLD" = "HOLD";
  if (score > 0.15) direction = "BUY";
  else if (score < -0.15) direction = "SELL";

  return {
    symbol,
    direction,
    confidence,
    source,
    rsi,
    macd,
    volume24hChange: (volumeRatio - 1) * 100,
    priceChange1h: priceChange1h * 100,
    timestamp: Date.now(),
  };
}

// ============================================================
// Spread check for arbitrage bot
// ============================================================

export async function checkArbitrageOpportunity(
  symbol: string,
  minSpreadPercent: number
): Promise<{ hasOpportunity: boolean; spread: number; spreadPercent: number }> {
  const ticker = await fetchTicker(symbol);
  if (!ticker) return { hasOpportunity: false, spread: 0, spreadPercent: 0 };

  const hasOpportunity = ticker.spreadPercent >= minSpreadPercent;
  return {
    hasOpportunity,
    spread: ticker.spread,
    spreadPercent: ticker.spreadPercent,
  };
}

// ============================================================
// Volume pump detection for pump-detector bot
// ============================================================

export async function detectVolumePump(
  symbol: string
): Promise<{ isPump: boolean; volumeRatio: number; priceChange: number }> {
  const candles = await fetchOHLCV(symbol, 1, 20);
  if (candles.length < 10) return { isPump: false, volumeRatio: 0, priceChange: 0 };

  const volumes = candles.map((c) => c.volume);
  const avgVolume = volumes.slice(0, -3).reduce((a, b) => a + b, 0) / (volumes.length - 3);
  const recentVolume = volumes.slice(-3).reduce((a, b) => a + b, 0) / 3;
  const volumeRatio = avgVolume > 0 ? recentVolume / avgVolume : 0;

  const closes = candles.map((c) => c.close);
  const priceChange =
    closes[0] > 0
      ? ((closes[closes.length - 1] - closes[0]) / closes[0]) * 100
      : 0;

  // Pump = volume > 3x average AND price change > 1.5%
  const isPump = volumeRatio > 3 && priceChange > 1.5;

  return { isPump, volumeRatio, priceChange };
}
