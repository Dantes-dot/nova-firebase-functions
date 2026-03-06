// ============================================================
// Shared types for Money Hunter AI trading system
// ============================================================

export type BotStatus = "RUNNING" | "STOPPED" | "PAUSED" | "ERROR";
export type TradeType = "BUY" | "SELL_SL" | "SELL_TIME" | "SELL_TP" | "SELL_AI";
export type Signal = "BUY" | "SELL" | "HOLD";
export type BotName =
  | "kraken-scalper"
  | "real-ai-trader"
  | "pro-super-trader"
  | "arbitrage-bot"
  | "pump-detector"
  | "dca-accumulator"
  | "grid-trader";

export interface BotState {
  id: BotName;
  status: BotStatus;
  pid: number;
  uptime: number;           // seconds
  trades: number;
  pnl: number;              // USD
  restarts: number;
  lastHeartbeat: number;    // epoch ms
  consecutiveLosses: number;
  maxDrawdown: number;      // max negative pnl session
  pausedUntil?: number;     // epoch ms - pause after too many losses
  lastTradeTime?: number;
  openPosition?: OpenPosition | null;
}

export interface OpenPosition {
  symbol: string;
  side: "long" | "short";
  entryPrice: number;
  quantity: number;
  entryTime: number;
  stopLoss: number;
  takeProfit: number;
  maxHoldMs: number;        // force-close after this many ms
}

export interface Trade {
  id: string;
  botId: BotName;
  type: TradeType;
  symbol: string;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  pnl: number;
  pnlPercent: number;
  timestamp: number;
  holdDurationMs: number;
  signal?: MarketSignal;
}

export interface MarketSignal {
  symbol: string;
  direction: Signal;
  confidence: number;       // 0-1
  source: string;
  rsi?: number;
  macd?: number;
  volume24hChange?: number;
  priceChange1h?: number;
  timestamp: number;
}

export interface AiAnalysis {
  id: string;
  timestamp: number;
  model: string;
  botPerformance: BotPerformanceSummary[];
  recommendations: AiRecommendation[];
  marketOutlook: string;
  actionsExecuted: string[];
  totalAnalyses: number;
}

export interface BotPerformanceSummary {
  botId: BotName;
  pnl: number;
  trades: number;
  winRate: number;
  consecutiveLosses: number;
  avgTradeSize: number;
  status: BotStatus;
  assessment: "performing" | "underperforming" | "critical";
}

export interface AiRecommendation {
  botId: BotName;
  action: "continue" | "pause" | "stop" | "reduce_size" | "increase_size" | "adjust_strategy";
  reason: string;
  priority: "low" | "medium" | "high" | "critical";
  autoExecute: boolean;
}

export interface ProfitManager {
  totalProfits: number;
  totalLosses: number;
  netPnl: number;
  userShare: number;          // 70% of net profit
  reinvestedShare: number;    // 30%
  autoWithdrawThreshold: number;
  userSharePercent: number;   // 70
  reinvestedPercent: number;  // 30
  lastUpdated: number;
}

export interface RiskManager {
  dailyLossLimit: number;     // $500
  dailyLossUsed: number;
  circuitBreaker: "OK" | "TRIGGERED";
  circuitBreakerThreshold: number; // % of daily limit
  lastReset: number;          // epoch ms of last daily reset
}

export interface BotConfig {
  id: BotName;
  name: string;
  icon: string;
  minConfidence: number;        // minimum signal confidence to trade
  maxPositionUsd: number;       // max position size
  stopLossPercent: number;      // e.g. 0.005 = 0.5%
  takeProfitPercent: number;    // e.g. 0.01 = 1%
  maxHoldMs: number;            // force-close after N ms
  maxConsecutiveLosses: number; // pause after this many
  pauseDurationMs: number;      // how long to pause
  minSpreadPercent: number;     // min spread for arbitrage, 0 for others
  tradingPairs: string[];
  enabled: boolean;
}
