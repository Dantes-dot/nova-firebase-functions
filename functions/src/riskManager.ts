import * as admin from "firebase-admin";
import { BotName, BotState, RiskManager, Trade } from "./types";
import { RISK_MANAGER_CONFIG } from "./config";

const db = () => admin.firestore();

// ============================================================
// Risk Manager - prevents catastrophic losses
// ============================================================

export async function getRiskManager(): Promise<RiskManager> {
  const doc = await db().collection("riskManager").doc("state").get();
  if (!doc.exists) {
    return createDefaultRiskManager();
  }
  const data = doc.data() as RiskManager;

  // Auto-reset daily loss counter if it's a new day
  const now = Date.now();
  const lastReset = data.lastReset || 0;
  const msSinceReset = now - lastReset;
  const msInDay = 24 * 60 * 60 * 1000;
  if (msSinceReset > msInDay) {
    const reset = createDefaultRiskManager();
    await db().collection("riskManager").doc("state").set(reset);
    return reset;
  }
  return data;
}

function createDefaultRiskManager(): RiskManager {
  return {
    dailyLossLimit: RISK_MANAGER_CONFIG.dailyLossLimit,
    dailyLossUsed: 0,
    circuitBreaker: "OK",
    circuitBreakerThreshold: RISK_MANAGER_CONFIG.circuitBreakerPercent,
    lastReset: Date.now(),
  };
}

export async function recordLoss(amount: number): Promise<RiskManager> {
  const risk = await getRiskManager();
  const absAmount = Math.abs(amount);
  const newLossUsed = risk.dailyLossUsed + absAmount;

  const circuitBreakerLimit = risk.dailyLossLimit * RISK_MANAGER_CONFIG.circuitBreakerPercent;
  const circuitBreaker: "OK" | "TRIGGERED" =
    newLossUsed >= circuitBreakerLimit ? "TRIGGERED" : "OK";

  const updated: RiskManager = {
    ...risk,
    dailyLossUsed: newLossUsed,
    circuitBreaker,
  };

  await db().collection("riskManager").doc("state").set(updated);

  if (circuitBreaker === "TRIGGERED" && risk.circuitBreaker === "OK") {
    console.error(
      `[RiskManager] CIRCUIT BREAKER TRIGGERED! Daily loss $${newLossUsed.toFixed(2)} ` +
        `exceeded ${(RISK_MANAGER_CONFIG.circuitBreakerPercent * 100).toFixed(0)}% of $${risk.dailyLossLimit} limit`
    );
    // Emit a Firestore signal so the dashboard reacts immediately
    await db().collection("riskManager").doc("alerts").set({
      circuitBreakerTriggered: true,
      amount: newLossUsed,
      timestamp: Date.now(),
    });
  }
  return updated;
}

export async function isCircuitBreakerTriggered(): Promise<boolean> {
  const risk = await getRiskManager();
  return risk.circuitBreaker === "TRIGGERED";
}

// ============================================================
// Per-bot consecutive-loss tracking
// ============================================================

export async function recordBotTrade(
  botId: BotName,
  trade: Trade
): Promise<{ shouldPause: boolean; reason?: string }> {
  const botRef = db().collection("bots").doc(botId);
  const botDoc = await botRef.get();

  if (!botDoc.exists) {
    return { shouldPause: false };
  }

  const bot = botDoc.data() as BotState;
  const isLoss = trade.pnl < 0;

  const consecutiveLosses = isLoss ? (bot.consecutiveLosses || 0) + 1 : 0;
  const maxDrawdown = Math.min(bot.maxDrawdown || 0, bot.pnl + trade.pnl);

  await botRef.update({
    pnl: (bot.pnl || 0) + trade.pnl,
    trades: (bot.trades || 0) + 1,
    consecutiveLosses,
    maxDrawdown,
    lastTradeTime: Date.now(),
  });

  // Record loss in global risk manager
  if (isLoss) {
    await recordLoss(trade.pnl);
  }

  return { shouldPause: false };
}

export async function getBotConsecutiveLosses(botId: BotName): Promise<number> {
  const doc = await db().collection("bots").doc(botId).get();
  if (!doc.exists) return 0;
  return (doc.data() as BotState).consecutiveLosses || 0;
}

// ============================================================
// Check if a bot is allowed to trade right now
// ============================================================

export async function canBotTrade(botId: BotName): Promise<{ allowed: boolean; reason?: string }> {
  // Global circuit breaker check
  const circuitOpen = await isCircuitBreakerTriggered();
  if (circuitOpen) {
    return { allowed: false, reason: "Global circuit breaker triggered" };
  }

  // Bot-level check
  const doc = await db().collection("bots").doc(botId).get();
  if (!doc.exists) {
    return { allowed: true };
  }

  const bot = doc.data() as BotState;

  if (bot.status !== "RUNNING") {
    return { allowed: false, reason: `Bot is ${bot.status}` };
  }

  if (bot.pausedUntil && Date.now() < bot.pausedUntil) {
    const minutesLeft = Math.ceil((bot.pausedUntil - Date.now()) / 60000);
    return { allowed: false, reason: `Bot paused for ${minutesLeft} more minutes (consecutive losses)` };
  }

  return { allowed: true };
}

// ============================================================
// Pause a bot due to losses
// ============================================================

export async function pauseBot(
  botId: BotName,
  durationMs: number,
  reason: string
): Promise<void> {
  const pausedUntil = Date.now() + durationMs;
  await db().collection("bots").doc(botId).update({
    status: "PAUSED",
    pausedUntil,
    consecutiveLosses: 0, // reset after pause
  });
  console.warn(
    `[RiskManager] Bot ${botId} PAUSED for ${durationMs / 60000} minutes. Reason: ${reason}`
  );
}

// ============================================================
// Stop a bot permanently (until manually restarted)
// ============================================================

export async function stopBot(botId: BotName, reason: string): Promise<void> {
  await db().collection("bots").doc(botId).update({
    status: "STOPPED",
    openPosition: null,
  });
  console.warn(`[RiskManager] Bot ${botId} STOPPED. Reason: ${reason}`);
}

// ============================================================
// Resume a bot after a pause (called by scheduler)
// ============================================================

export async function resumePausedBots(): Promise<string[]> {
  const now = Date.now();
  const snapshot = await db()
    .collection("bots")
    .where("status", "==", "PAUSED")
    .get();

  const resumed: string[] = [];
  const batch = db().batch();

  for (const doc of snapshot.docs) {
    const bot = doc.data() as BotState;
    if (bot.pausedUntil && now >= bot.pausedUntil) {
      batch.update(doc.ref, {
        status: "RUNNING",
        pausedUntil: admin.firestore.FieldValue.delete(),
        consecutiveLosses: 0,
      });
      resumed.push(doc.id);
    }
  }

  if (resumed.length > 0) {
    await batch.commit();
    console.log(`[RiskManager] Resumed bots: ${resumed.join(", ")}`);
  }
  return resumed;
}
