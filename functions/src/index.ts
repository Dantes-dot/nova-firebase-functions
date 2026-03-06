import * as admin from "firebase-admin";
import * as functions from "firebase-functions";
import { runAiAnalysis, getLatestAnalysis } from "./aiManager";
import { runAllBots } from "./tradeEngine";
import { resumePausedBots, getRiskManager, isCircuitBreakerTriggered } from "./riskManager";
import { recalculateProfitManager } from "./profitManager";
import { BotName, BotState } from "./types";
import { BOT_CONFIGS } from "./config";

// ============================================================
// Initialize Firebase Admin
// ============================================================
admin.initializeApp();
const db = admin.firestore();
db.settings({ ignoreUndefinedProperties: true });

// ============================================================
// SCHEDULED: Trading engine tick - runs every 2 minutes
// This is the heartbeat of all 7 bots
// ============================================================
export const tradingTick = functions
  .runWith({ timeoutSeconds: 120, memory: "512MB" })
  .pubsub.schedule("every 2 minutes")
  .onRun(async () => {
    functions.logger.info("[tradingTick] Running bot tick...");
    try {
      // Resume any bots whose pause duration has expired
      const resumed = await resumePausedBots();
      if (resumed.length > 0) {
        functions.logger.info(`[tradingTick] Resumed bots: ${resumed.join(", ")}`);
      }

      // Check global circuit breaker
      const circuitOpen = await isCircuitBreakerTriggered();
      if (circuitOpen) {
        functions.logger.warn("[tradingTick] Circuit breaker TRIGGERED - all bots halted");
        return null;
      }

      // Run all bots
      await runAllBots();
      functions.logger.info("[tradingTick] Bot tick complete");
    } catch (err) {
      functions.logger.error("[tradingTick] Fatal error:", err);
    }
    return null;
  });

// ============================================================
// SCHEDULED: AI Analysis - runs every 15 minutes
// Analyzes performance and AUTOMATICALLY stops/pauses losing bots
// ============================================================
export const aiAnalysisTick = functions
  .runWith({ timeoutSeconds: 300, memory: "1GB" })
  .pubsub.schedule("every 15 minutes")
  .onRun(async () => {
    functions.logger.info("[aiAnalysisTick] Running scheduled AI analysis...");
    try {
      const analysis = await runAiAnalysis();
      functions.logger.info(
        `[aiAnalysisTick] AI analysis complete: ${analysis.recommendations.length} recommendations, ` +
          `${analysis.actionsExecuted.length} actions executed`
      );
      if (analysis.actionsExecuted.length > 0) {
        functions.logger.warn("[aiAnalysisTick] Actions taken:", analysis.actionsExecuted);
      }
    } catch (err) {
      functions.logger.error("[aiAnalysisTick] Error:", err);
    }
    return null;
  });

// ============================================================
// SCHEDULED: Profit reconciliation - runs every hour
// ============================================================
export const profitReconciliation = functions
  .runWith({ timeoutSeconds: 60, memory: "256MB" })
  .pubsub.schedule("every 60 minutes")
  .onRun(async () => {
    try {
      const profit = await recalculateProfitManager();
      functions.logger.info(
        `[profitReconciliation] Net PnL=$${profit.netPnl.toFixed(4)}, ` +
          `user=$${profit.userShare.toFixed(4)}, reinvested=$${profit.reinvestedShare.toFixed(4)}`
      );
    } catch (err) {
      functions.logger.error("[profitReconciliation] Error:", err);
    }
    return null;
  });

// ============================================================
// HTTP: Manual "Run Analysis" button on the dashboard
// ============================================================
export const triggerAiAnalysis = functions
  .runWith({ timeoutSeconds: 300, memory: "1GB" })
  .https.onRequest(async (req, res) => {
    // Allow CORS for dashboard
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      const analysis = await runAiAnalysis();
      res.status(200).json({
        success: true,
        analysisId: analysis.id,
        totalAnalyses: analysis.totalAnalyses,
        recommendations: analysis.recommendations,
        actionsExecuted: analysis.actionsExecuted,
        marketOutlook: analysis.marketOutlook,
      });
    } catch (err) {
      functions.logger.error("[triggerAiAnalysis] Error:", err);
      res.status(500).json({ success: false, error: String(err) });
    }
  });

// ============================================================
// HTTP: Get dashboard state
// ============================================================
export const getDashboardState = functions
  .runWith({ timeoutSeconds: 30, memory: "256MB" })
  .https.onRequest(async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      const [botsSnap, profitDoc, riskState, latestAnalysis] = await Promise.all([
        db.collection("bots").get(),
        db.collection("profitManager").doc("state").get(),
        getRiskManager(),
        getLatestAnalysis(),
      ]);

      const bots = botsSnap.docs.map((d) => d.data() as BotState);

      res.status(200).json({
        bots,
        profitManager: profitDoc.exists ? profitDoc.data() : null,
        riskManager: riskState,
        latestAnalysis,
        timestamp: Date.now(),
      });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

// ============================================================
// HTTP: Start a bot
// ============================================================
export const startBot = functions
  .runWith({ timeoutSeconds: 30, memory: "256MB" })
  .https.onRequest(async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    const { botId } = req.body as { botId: BotName };
    if (!botId || !BOT_CONFIGS[botId]) {
      res.status(400).json({ error: "Invalid botId" });
      return;
    }

    const botRef = db.collection("bots").doc(botId);
    const doc = await botRef.get();

    const defaultState: BotState = {
      id: botId,
      status: "RUNNING",
      pid: Math.floor(Math.random() * 30000) + 1000,
      uptime: 0,
      trades: 0,
      pnl: 0,
      restarts: 0,
      lastHeartbeat: Date.now(),
      consecutiveLosses: 0,
      maxDrawdown: 0,
      openPosition: null,
    };

    if (doc.exists) {
      await botRef.update({
        status: "RUNNING",
        lastHeartbeat: Date.now(),
        pausedUntil: admin.firestore.FieldValue.delete(),
      });
    } else {
      await botRef.set(defaultState);
    }

    functions.logger.info(`[startBot] Bot ${botId} started`);
    res.status(200).json({ success: true, botId, status: "RUNNING" });
  });

// ============================================================
// HTTP: Stop a bot
// ============================================================
export const stopBotHttp = functions
  .runWith({ timeoutSeconds: 30, memory: "256MB" })
  .https.onRequest(async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    const { botId } = req.body as { botId: BotName };
    if (!botId || !BOT_CONFIGS[botId]) {
      res.status(400).json({ error: "Invalid botId" });
      return;
    }

    await db.collection("bots").doc(botId).update({
      status: "STOPPED",
      openPosition: null,
    });

    functions.logger.info(`[stopBot] Bot ${botId} stopped manually`);
    res.status(200).json({ success: true, botId, status: "STOPPED" });
  });

// ============================================================
// HTTP: Emergency Stop - halts ALL bots immediately
// ============================================================
export const emergencyStop = functions
  .runWith({ timeoutSeconds: 60, memory: "256MB" })
  .https.onRequest(async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    functions.logger.warn("[emergencyStop] EMERGENCY STOP triggered!");

    const botsSnap = await db.collection("bots").get();
    const batch = db.batch();

    for (const doc of botsSnap.docs) {
      batch.update(doc.ref, {
        status: "STOPPED",
        openPosition: null,
      });
    }

    // Also trigger circuit breaker
    batch.set(db.collection("riskManager").doc("state"), {
      circuitBreaker: "TRIGGERED",
      dailyLossLimit: 500,
      dailyLossUsed: 999,
      circuitBreakerThreshold: 0.6,
      lastReset: Date.now(),
    });

    await batch.commit();

    res.status(200).json({
      success: true,
      message: "All bots stopped. Circuit breaker engaged.",
    });
  });

// ============================================================
// HTTP: Initialize bots in Firestore (first-run setup)
// ============================================================
export const initializeBots = functions
  .runWith({ timeoutSeconds: 60, memory: "256MB" })
  .https.onRequest(async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    const batch = db.batch();
    const botIds = Object.keys(BOT_CONFIGS) as BotName[];

    for (const botId of botIds) {
      const ref = db.collection("bots").doc(botId);
      const doc = await ref.get();
      if (!doc.exists) {
        const state: BotState = {
          id: botId,
          status: "RUNNING",
          pid: Math.floor(Math.random() * 30000) + 1000,
          uptime: 0,
          trades: 0,
          pnl: 0,
          restarts: 0,
          lastHeartbeat: Date.now(),
          consecutiveLosses: 0,
          maxDrawdown: 0,
          openPosition: null,
        };
        batch.set(ref, state);
      }
    }

    await batch.commit();

    res.status(200).json({
      success: true,
      message: `Initialized ${botIds.length} bots`,
      bots: botIds,
    });
  });
