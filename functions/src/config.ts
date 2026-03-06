import { BotConfig, BotName } from "./types";

// ============================================================
// Bot configurations - tuned to minimize losses
// ============================================================

export const BOT_CONFIGS: Record<BotName, BotConfig> = {
  "kraken-scalper": {
    id: "kraken-scalper",
    name: "Kraken Scalper",
    icon: "bolt",
    // Only trade when signal confidence >= 72% to avoid false entries
    minConfidence: 0.72,
    maxPositionUsd: 200,
    // Tight stop-loss for scalping: 0.3%
    stopLossPercent: 0.003,
    // 2:1 reward/risk ratio
    takeProfitPercent: 0.006,
    // Scalping: max 8 minutes hold
    maxHoldMs: 8 * 60 * 1000,
    // Pause after 3 consecutive losses
    maxConsecutiveLosses: 3,
    // Pause 30 minutes
    pauseDurationMs: 30 * 60 * 1000,
    minSpreadPercent: 0,
    tradingPairs: ["XETHZUSD", "XXBTZUSD", "XDGUSD"],
    enabled: true,
  },

  "real-ai-trader": {
    id: "real-ai-trader",
    name: "Real AI Trader",
    icon: "brain",
    // AI trader needs high confidence (75%) before entering
    minConfidence: 0.75,
    maxPositionUsd: 500,
    stopLossPercent: 0.004,
    takeProfitPercent: 0.012,
    // AI positions can hold longer: 20 minutes
    maxHoldMs: 20 * 60 * 1000,
    maxConsecutiveLosses: 2,
    pauseDurationMs: 45 * 60 * 1000,
    minSpreadPercent: 0,
    tradingPairs: ["XXBTZUSD", "XETHZUSD"],
    enabled: true,
  },

  "pro-super-trader": {
    id: "pro-super-trader",
    name: "Pro Super Trader",
    icon: "target",
    minConfidence: 0.70,
    maxPositionUsd: 300,
    stopLossPercent: 0.005,
    takeProfitPercent: 0.015,
    // Swing: up to 45 minutes
    maxHoldMs: 45 * 60 * 1000,
    maxConsecutiveLosses: 3,
    pauseDurationMs: 60 * 60 * 1000,
    minSpreadPercent: 0,
    tradingPairs: ["XETHZUSD", "XDGUSD"],
    enabled: true,
  },

  "arbitrage-bot": {
    id: "arbitrage-bot",
    name: "Arbitrage Bot",
    icon: "shuffle",
    // Arbitrage doesn't need high confidence - spread is the signal
    minConfidence: 0.60,
    maxPositionUsd: 1000,
    stopLossPercent: 0.002,
    takeProfitPercent: 0.004,
    // Arb windows are short: 3 minutes
    maxHoldMs: 3 * 60 * 1000,
    maxConsecutiveLosses: 4,
    pauseDurationMs: 15 * 60 * 1000,
    // Only trade when spread > 0.15%
    minSpreadPercent: 0.0015,
    tradingPairs: ["XXBTZUSD", "XETHZUSD"],
    enabled: true,
  },

  "pump-detector": {
    id: "pump-detector",
    name: "Pump Detector",
    icon: "rocket",
    // Pumps need very strong confirmation
    minConfidence: 0.80,
    maxPositionUsd: 150,
    stopLossPercent: 0.006,
    takeProfitPercent: 0.02,
    maxHoldMs: 15 * 60 * 1000,
    maxConsecutiveLosses: 2,
    pauseDurationMs: 60 * 60 * 1000,
    minSpreadPercent: 0,
    tradingPairs: ["XDGUSD", "XETHZUSD", "XXBTZUSD"],
    enabled: true,
  },

  "dca-accumulator": {
    id: "dca-accumulator",
    name: "DCA Accumulator",
    icon: "coins",
    // DCA doesn't use high-frequency signals
    minConfidence: 0.55,
    maxPositionUsd: 100,
    stopLossPercent: 0.015,
    takeProfitPercent: 0.03,
    // DCA holds longer
    maxHoldMs: 4 * 60 * 60 * 1000,
    maxConsecutiveLosses: 5,
    pauseDurationMs: 2 * 60 * 60 * 1000,
    minSpreadPercent: 0,
    tradingPairs: ["XDGUSD"],
    enabled: true,
  },

  "grid-trader": {
    id: "grid-trader",
    name: "Grid Trader",
    icon: "grid",
    minConfidence: 0.60,
    maxPositionUsd: 200,
    stopLossPercent: 0.008,
    takeProfitPercent: 0.008,
    maxHoldMs: 2 * 60 * 60 * 1000,
    maxConsecutiveLosses: 4,
    pauseDurationMs: 30 * 60 * 1000,
    minSpreadPercent: 0,
    tradingPairs: ["XDGUSD", "XETHZUSD"],
    enabled: true,
  },
};

export const PROFIT_MANAGER_CONFIG = {
  userSharePercent: 70,
  reinvestedPercent: 30,
  autoWithdrawThreshold: 100, // USD
};

export const RISK_MANAGER_CONFIG = {
  dailyLossLimit: 500,        // USD
  circuitBreakerPercent: 0.60, // trigger at 60% of daily limit = $300
};

// Gemini model to use for AI analysis
export const GEMINI_MODEL = "gemini-1.5-flash";

// How many recent trades to include in AI analysis
export const AI_ANALYSIS_TRADE_WINDOW = 50;

// Minimum signal confidence to publish to Intelligence Hub
export const MIN_HUB_CONFIDENCE = 0.65;
