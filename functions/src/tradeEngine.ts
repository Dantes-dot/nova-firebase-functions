import * as admin from "firebase-admin";
import { v4 as uuidv4 } from "uuid";
import { BotConfig, BotName, BotState, MarketSignal, OpenPosition, Trade, TradeType } from "./types";
import { canBotTrade, pauseBot, recordBotTrade } from "./riskManager";
import {
  checkArbitrageOpportunity,
  detectVolumePump,
  fetchTicker,
  generateSignal,
} from "./marketData";
import { BOT_CONFIGS } from "./config";

const db = () => admin.firestore();

// ============================================================
// Core trading engine - runs logic for each bot type
// ============================================================

async function getBotState(botId: BotName): Promise<BotState | null> {
  const doc = await db().collection("bots").doc(botId).get();
  if (!doc.exists) return null;
  return doc.data() as BotState;
}

async function saveTrade(trade: Trade): Promise<void> {
  await db().collection("trades").doc(trade.id).set(trade);
}

async function updateBotHeartbeat(botId: BotName): Promise<void> {
  await db()
    .collection("bots")
    .doc(botId)
    .update({ lastHeartbeat: Date.now() })
    .catch(() => {
      // ignore - bot doc may not exist yet
    });
}

// ============================================================
// Open a new position
// ============================================================

async function openPosition(
  bot: BotState,
  config: BotConfig,
  symbol: string,
  entryPrice: number,
  signal: MarketSignal
): Promise<void> {
  const quantity = config.maxPositionUsd / entryPrice;
  const stopLoss = entryPrice * (1 - config.stopLossPercent);
  const takeProfit = entryPrice * (1 + config.takeProfitPercent);

  const position: OpenPosition = {
    symbol,
    side: "long",
    entryPrice,
    quantity,
    entryTime: Date.now(),
    stopLoss,
    takeProfit,
    maxHoldMs: config.maxHoldMs,
  };

  await db().collection("bots").doc(bot.id).update({ openPosition: position });

  console.log(
    `[TradeEngine] ${bot.id} OPENED ${symbol} @ $${entryPrice.toFixed(4)} ` +
      `SL=$${stopLoss.toFixed(4)} TP=$${takeProfit.toFixed(4)} ` +
      `confidence=${(signal.confidence * 100).toFixed(1)}%`
  );
}

// ============================================================
// Close an existing position
// ============================================================

async function closePosition(
  bot: BotState,
  config: BotConfig,
  exitPrice: number,
  reason: TradeType,
  signal?: MarketSignal
): Promise<Trade | null> {
  const pos = bot.openPosition;
  if (!pos) return null;

  const pnl = (exitPrice - pos.entryPrice) * pos.quantity;
  const pnlPercent = ((exitPrice - pos.entryPrice) / pos.entryPrice) * 100;
  const holdDurationMs = Date.now() - pos.entryTime;

  const trade: Trade = {
    id: uuidv4(),
    botId: bot.id,
    type: reason,
    symbol: pos.symbol,
    entryPrice: pos.entryPrice,
    exitPrice,
    quantity: pos.quantity,
    pnl,
    pnlPercent,
    timestamp: Date.now(),
    holdDurationMs,
    signal,
  };

  await db().collection("bots").doc(bot.id).update({ openPosition: null });
  await saveTrade(trade);
  await recordBotTrade(bot.id, trade);

  const emoji = pnl >= 0 ? "+" : "";
  console.log(
    `[TradeEngine] ${bot.id} CLOSED ${pos.symbol} @ $${exitPrice.toFixed(4)} ` +
      `PnL: ${emoji}$${pnl.toFixed(4)} (${emoji}${pnlPercent.toFixed(3)}%) ` +
      `held ${(holdDurationMs / 1000).toFixed(0)}s via ${reason}`
  );

  // Check consecutive losses and auto-pause if needed
  const updatedDoc = await db().collection("bots").doc(bot.id).get();
  if (updatedDoc.exists) {
    const updated = updatedDoc.data() as BotState;
    if (updated.consecutiveLosses >= config.maxConsecutiveLosses) {
      await pauseBot(
        bot.id,
        config.pauseDurationMs,
        `${updated.consecutiveLosses} consecutive losses`
      );
    }
  }

  return trade;
}

// ============================================================
// Manage an existing open position (check SL/TP/time)
// ============================================================

async function manageOpenPosition(
  bot: BotState,
  config: BotConfig
): Promise<"closed" | "held"> {
  const pos = bot.openPosition;
  if (!pos) return "held";

  const ticker = await fetchTicker(pos.symbol);
  if (!ticker) return "held";

  const currentPrice = ticker.last;
  const holdAge = Date.now() - pos.entryTime;

  // Stop Loss hit
  if (currentPrice <= pos.stopLoss) {
    await closePosition(bot, config, currentPrice, "SELL_SL");
    return "closed";
  }

  // Take Profit hit
  if (currentPrice >= pos.takeProfit) {
    await closePosition(bot, config, currentPrice, "SELL_TP");
    return "closed";
  }

  // Max hold time exceeded
  if (holdAge >= pos.maxHoldMs) {
    await closePosition(bot, config, currentPrice, "SELL_TIME");
    return "closed";
  }

  // Trail stop: if unrealized P&L > 0.5%, tighten stop loss to breakeven
  const unrealizedPnlPct = (currentPrice - pos.entryPrice) / pos.entryPrice;
  if (unrealizedPnlPct > 0.005) {
    const newStopLoss = Math.max(pos.stopLoss, pos.entryPrice * 1.001); // trail to +0.1%
    if (newStopLoss > pos.stopLoss) {
      await db()
        .collection("bots")
        .doc(bot.id)
        .update({ "openPosition.stopLoss": newStopLoss });
    }
  }

  return "held";
}

// ============================================================
// Individual bot tick functions
// ============================================================

export async function runKrakenScalper(): Promise<void> {
  const botId: BotName = "kraken-scalper";
  const config = BOT_CONFIGS[botId];
  await updateBotHeartbeat(botId);

  const canTrade = await canBotTrade(botId);
  if (!canTrade.allowed) return;

  const bot = await getBotState(botId);
  if (!bot) return;

  // Manage existing position first
  if (bot.openPosition) {
    await manageOpenPosition(bot, config);
    return; // one position at a time
  }

  // Look for entry signals across all pairs
  for (const symbol of config.tradingPairs) {
    const signal = await generateSignal(symbol, botId);
    if (!signal) continue;

    // Only enter on strong BUY signals with sufficient confidence
    if (signal.direction !== "BUY" || signal.confidence < config.minConfidence) continue;

    // Extra filter: RSI must be below 50 for scalp entries (avoid chasing)
    if (signal.rsi && signal.rsi > 55) {
      console.log(`[${botId}] Skipping ${symbol}: RSI too high (${signal.rsi?.toFixed(1)})`);
      continue;
    }

    const ticker = await fetchTicker(symbol);
    if (!ticker) continue;

    await openPosition(bot, config, symbol, ticker.ask, signal);

    // Write to intelligence hub
    await db().collection("signals").doc(uuidv4()).set({ ...signal, botId });
    break; // one pair per tick
  }
}

export async function runRealAiTrader(): Promise<void> {
  const botId: BotName = "real-ai-trader";
  const config = BOT_CONFIGS[botId];
  await updateBotHeartbeat(botId);

  const canTrade = await canBotTrade(botId);
  if (!canTrade.allowed) return;

  const bot = await getBotState(botId);
  if (!bot) return;

  if (bot.openPosition) {
    await manageOpenPosition(bot, config);
    return;
  }

  for (const symbol of config.tradingPairs) {
    const signal = await generateSignal(symbol, botId);
    if (!signal) continue;

    // Real AI trader requires high confidence AND MACD confirmation
    if (signal.direction !== "BUY" || signal.confidence < config.minConfidence) continue;
    if (!signal.macd || signal.macd <= 0) {
      console.log(`[${botId}] Skipping ${symbol}: MACD not positive`);
      continue;
    }

    // Avoid trades when price is in 1h downtrend (priceChange1h < -0.5%)
    if (signal.priceChange1h && signal.priceChange1h < -0.5) {
      console.log(`[${botId}] Skipping ${symbol}: 1h downtrend (${signal.priceChange1h?.toFixed(2)}%)`);
      continue;
    }

    const ticker = await fetchTicker(symbol);
    if (!ticker) continue;

    await openPosition(bot, config, symbol, ticker.ask, signal);
    await db().collection("signals").doc(uuidv4()).set({ ...signal, botId });
    break;
  }
}

export async function runProSuperTrader(): Promise<void> {
  const botId: BotName = "pro-super-trader";
  const config = BOT_CONFIGS[botId];
  await updateBotHeartbeat(botId);

  const canTrade = await canBotTrade(botId);
  if (!canTrade.allowed) return;

  const bot = await getBotState(botId);
  if (!bot) return;

  if (bot.openPosition) {
    await manageOpenPosition(bot, config);
    return;
  }

  for (const symbol of config.tradingPairs) {
    const signal = await generateSignal(symbol, botId);
    if (!signal) continue;

    if (signal.direction !== "BUY" || signal.confidence < config.minConfidence) continue;

    // Pro trader: requires volume confirmation (avoid low-volume fakeouts)
    if (signal.volume24hChange && signal.volume24hChange < -20) {
      console.log(`[${botId}] Skipping ${symbol}: volume declining`);
      continue;
    }

    const ticker = await fetchTicker(symbol);
    if (!ticker) continue;

    await openPosition(bot, config, symbol, ticker.ask, signal);
    await db().collection("signals").doc(uuidv4()).set({ ...signal, botId });
    break;
  }
}

export async function runArbitrageBot(): Promise<void> {
  const botId: BotName = "arbitrage-bot";
  const config = BOT_CONFIGS[botId];
  await updateBotHeartbeat(botId);

  const canTrade = await canBotTrade(botId);
  if (!canTrade.allowed) return;

  const bot = await getBotState(botId);
  if (!bot) return;

  if (bot.openPosition) {
    await manageOpenPosition(bot, config);
    return;
  }

  for (const symbol of config.tradingPairs) {
    const arb = await checkArbitrageOpportunity(symbol, config.minSpreadPercent);
    if (!arb.hasOpportunity) continue;

    const ticker = await fetchTicker(symbol);
    if (!ticker) continue;

    // For arbitrage we create a synthetic BUY signal
    const signal: MarketSignal = {
      symbol,
      direction: "BUY",
      confidence: 0.7 + Math.min(0.25, arb.spreadPercent * 50), // higher spread = higher confidence
      source: botId,
      timestamp: Date.now(),
    };

    await openPosition(bot, config, symbol, ticker.ask, signal);
    console.log(
      `[${botId}] Arbitrage entry on ${symbol}: spread=${(arb.spreadPercent * 100).toFixed(3)}%`
    );
    break;
  }
}

export async function runPumpDetector(): Promise<void> {
  const botId: BotName = "pump-detector";
  const config = BOT_CONFIGS[botId];
  await updateBotHeartbeat(botId);

  const canTrade = await canBotTrade(botId);
  if (!canTrade.allowed) return;

  const bot = await getBotState(botId);
  if (!bot) return;

  if (bot.openPosition) {
    await manageOpenPosition(bot, config);
    return;
  }

  for (const symbol of config.tradingPairs) {
    const pump = await detectVolumePump(symbol);
    if (!pump.isPump) continue;

    // Also confirm with RSI - don't buy into overbought pumps
    const signal = await generateSignal(symbol, botId);
    if (signal && signal.rsi && signal.rsi > 75) {
      console.log(`[${botId}] Pump on ${symbol} but RSI too high (${signal.rsi.toFixed(1)}) - skip`);
      continue;
    }

    const confidence = Math.min(0.95, config.minConfidence + (pump.volumeRatio - 3) * 0.05);
    if (confidence < config.minConfidence) continue;

    const ticker = await fetchTicker(symbol);
    if (!ticker) continue;

    const pumpSignal: MarketSignal = {
      symbol,
      direction: "BUY",
      confidence,
      source: botId,
      volume24hChange: (pump.volumeRatio - 1) * 100,
      priceChange1h: pump.priceChange,
      timestamp: Date.now(),
    };

    await openPosition(bot, config, symbol, ticker.ask, pumpSignal);
    await db().collection("signals").doc(uuidv4()).set({ ...pumpSignal, botId });
    break;
  }
}

export async function runDcaAccumulator(): Promise<void> {
  const botId: BotName = "dca-accumulator";
  const config = BOT_CONFIGS[botId];
  await updateBotHeartbeat(botId);

  const canTrade = await canBotTrade(botId);
  if (!canTrade.allowed) return;

  const bot = await getBotState(botId);
  if (!bot) return;

  if (bot.openPosition) {
    await manageOpenPosition(bot, config);
    return;
  }

  // DCA only buys during price dips - wait for RSI < 38
  for (const symbol of config.tradingPairs) {
    const signal = await generateSignal(symbol, botId);
    if (!signal) continue;

    // DCA waits for clear dips (RSI < 38, price down)
    if (!signal.rsi || signal.rsi >= 38) {
      continue;
    }

    if (signal.direction === "BUY" && signal.confidence >= config.minConfidence) {
      const ticker = await fetchTicker(symbol);
      if (!ticker) continue;

      await openPosition(bot, config, symbol, ticker.ask, signal);
      await db().collection("signals").doc(uuidv4()).set({ ...signal, botId });
      break;
    }
  }
}

export async function runGridTrader(): Promise<void> {
  const botId: BotName = "grid-trader";
  const config = BOT_CONFIGS[botId];
  await updateBotHeartbeat(botId);

  const canTrade = await canBotTrade(botId);
  if (!canTrade.allowed) return;

  const bot = await getBotState(botId);
  if (!bot) return;

  if (bot.openPosition) {
    await manageOpenPosition(bot, config);
    return;
  }

  // Grid trader works best in ranging markets (RSI between 40-60)
  for (const symbol of config.tradingPairs) {
    const signal = await generateSignal(symbol, botId);
    if (!signal) continue;

    // Grid works in range - skip strong trends
    if (!signal.rsi) continue;
    const rsi = signal.rsi;

    // Only trade in range-bound conditions
    if (rsi < 35 || rsi > 65) {
      console.log(`[${botId}] Market trending (RSI ${rsi.toFixed(1)}), grid skipping ${symbol}`);
      continue;
    }

    if (signal.direction === "BUY" && signal.confidence >= config.minConfidence) {
      const ticker = await fetchTicker(symbol);
      if (!ticker) continue;

      await openPosition(bot, config, symbol, ticker.ask, signal);
      break;
    }
  }
}

// ============================================================
// Run all bots in a single tick
// ============================================================

export async function runAllBots(): Promise<void> {
  const tickers = [
    runKrakenScalper(),
    runRealAiTrader(),
    runProSuperTrader(),
    runArbitrageBot(),
    runPumpDetector(),
    runDcaAccumulator(),
    runGridTrader(),
  ];

  const results = await Promise.allSettled(tickers);
  results.forEach((r, i) => {
    if (r.status === "rejected") {
      console.error(`[TradeEngine] Bot ${i} tick error:`, r.reason);
    }
  });
}
