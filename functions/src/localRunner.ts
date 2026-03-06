/**
 * Local development runner for Money Hunter AI
 *
 * Connects to the Firebase Emulator (Firestore on port 8080)
 * and drives all trading logic in real time without deploying.
 *
 * Usage:
 *   export GEMINI_API_KEY=your-key-here
 *   npm run emulate          (start emulators + this runner)
 *   npm run local            (runner only, emulators already running)
 */

import * as admin from "firebase-admin";
import * as dotenv from "dotenv";
import * as path from "path";
import { runAllBots } from "./tradeEngine";
import { runAiAnalysis } from "./aiManager";
import { resumePausedBots, isCircuitBreakerTriggered } from "./riskManager";
import { recalculateProfitManager } from "./profitManager";
import { BOT_CONFIGS } from "./config";
import { BotName, BotState, ProfitManager, RiskManager } from "./types";

// Load .env.local
dotenv.config({ path: path.resolve(__dirname, "../.env.local") });

// Point Firebase Admin at the local emulator
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "localhost:8080";
process.env.FIREBASE_AUTH_EMULATOR_HOST =
  process.env.FIREBASE_AUTH_EMULATOR_HOST || "localhost:9099";

if (!admin.apps.length) {
  admin.initializeApp({
    projectId: process.env.GCLOUD_PROJECT || "nova-money-hunter-ai",
  });
}

const db = admin.firestore();
db.settings({ ignoreUndefinedProperties: true });

// ============================================================
// Logging helpers
// ============================================================

const COLORS = {
  reset: "\x1b[0m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  magenta: "\x1b[35m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
};

function log(msg: string) {
  const ts = new Date().toLocaleTimeString();
  console.log(`${COLORS.dim}[${ts}]${COLORS.reset} ${msg}`);
}

function header(msg: string) {
  console.log(`\n${COLORS.bold}${COLORS.cyan}${"=".repeat(60)}${COLORS.reset}`);
  console.log(`${COLORS.bold}${COLORS.cyan}  ${msg}${COLORS.reset}`);
  console.log(`${COLORS.bold}${COLORS.cyan}${"=".repeat(60)}${COLORS.reset}\n`);
}

// ============================================================
// Initialize all bots in Firestore if they don't exist
// ============================================================

async function initializeBots(): Promise<void> {
  const botIds = Object.keys(BOT_CONFIGS) as BotName[];
  const batch = db.batch();
  let created = 0;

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
      created++;
    }
  }

  if (created > 0) {
    await batch.commit();
    log(`${COLORS.green}Initialized ${created} bots in Firestore emulator${COLORS.reset}`);
  } else {
    log(`Bots already initialized (${botIds.length} bots found)`);
  }
}

// ============================================================
// Print a live dashboard to the terminal
// ============================================================

async function printDashboard(): Promise<void> {
  const [botsSnap, profitDoc, riskDoc] = await Promise.all([
    db.collection("bots").get(),
    db.collection("profitManager").doc("state").get(),
    db.collection("riskManager").doc("state").get(),
  ]);

  const profit = profitDoc.exists ? (profitDoc.data() as ProfitManager) : null;
  const risk = riskDoc.exists ? (riskDoc.data() as RiskManager) : null;

  console.clear();
  header("Money Hunter AI  -  Local Dev Mode");

  // Global stats
  if (profit) {
    const netColor = profit.netPnl >= 0 ? COLORS.green : COLORS.red;
    console.log(
      `  Total P&L: ${netColor}$${profit.netPnl.toFixed(4)}${COLORS.reset}   ` +
        `Profits: ${COLORS.green}$${profit.totalProfits.toFixed(4)}${COLORS.reset}   ` +
        `Losses: ${COLORS.red}$${profit.totalLosses.toFixed(4)}${COLORS.reset}`
    );
    console.log(
      `  Your 70%:  ${COLORS.green}$${profit.userShare.toFixed(4)}${COLORS.reset}   ` +
        `Reinvested 30%: ${COLORS.magenta}$${profit.reinvestedShare.toFixed(4)}${COLORS.reset}`
    );
  }

  if (risk) {
    const cbColor = risk.circuitBreaker === "OK" ? COLORS.green : COLORS.red;
    console.log(
      `  Daily Loss: $${risk.dailyLossUsed.toFixed(4)} / $${risk.dailyLossLimit}   ` +
        `Circuit Breaker: ${cbColor}${risk.circuitBreaker}${COLORS.reset}`
    );
  }

  console.log("");

  // Bot table
  const header2 = `  ${"BOT".padEnd(22)} ${"STATUS".padEnd(10)} ${"TRADES".padEnd(8)} ${"P&L".padEnd(12)} ${"CONS.LOSS".padEnd(10)} POSITION`;
  console.log(`${COLORS.bold}${header2}${COLORS.reset}`);
  console.log(`  ${"-".repeat(80)}`);

  for (const doc of botsSnap.docs) {
    const bot = doc.data() as BotState;
    const statusColor =
      bot.status === "RUNNING"
        ? COLORS.green
        : bot.status === "PAUSED"
        ? COLORS.yellow
        : COLORS.red;
    const pnlColor = (bot.pnl || 0) >= 0 ? COLORS.green : COLORS.red;
    const pnl = (bot.pnl || 0).toFixed(4);
    const pnlStr = `$${(bot.pnl || 0) >= 0 ? "+" : ""}${pnl}`;
    const pos = bot.openPosition
      ? `${COLORS.yellow}OPEN ${bot.openPosition.symbol}${COLORS.reset}`
      : "—";

    console.log(
      `  ${bot.id.padEnd(22)} ` +
        `${statusColor}${bot.status.padEnd(10)}${COLORS.reset} ` +
        `${String(bot.trades || 0).padEnd(8)} ` +
        `${pnlColor}${pnlStr.padEnd(12)}${COLORS.reset} ` +
        `${String(bot.consecutiveLosses || 0).padEnd(10)} ` +
        pos
    );
  }

  // Recent AI analysis
  const analysisSnap = await db
    .collection("aiAnalysis")
    .orderBy("timestamp", "desc")
    .limit(1)
    .get();

  if (!analysisSnap.empty) {
    const analysis = analysisSnap.docs[0].data();
    console.log(`\n  ${COLORS.magenta}AI Manager${COLORS.reset} — Analysis #${analysis.totalAnalyses} | ${analysis.marketOutlook}`);
    if (analysis.actionsExecuted && analysis.actionsExecuted.length > 0) {
      console.log(`  ${COLORS.yellow}Actions taken:${COLORS.reset}`);
      (analysis.actionsExecuted as string[]).forEach((a: string) =>
        console.log(`    • ${a}`)
      );
    }
  } else {
    console.log(`\n  ${COLORS.dim}AI Manager — No analysis yet${COLORS.reset}`);
  }

  // Recent trades
  const tradesSnap = await db
    .collection("trades")
    .orderBy("timestamp", "desc")
    .limit(6)
    .get();

  if (!tradesSnap.empty) {
    console.log(`\n  ${COLORS.bold}Recent Trades${COLORS.reset}`);
    for (const tradeDoc of tradesSnap.docs) {
      const t = tradeDoc.data();
      const pnlColor = t.pnl >= 0 ? COLORS.green : COLORS.red;
      const time = new Date(t.timestamp).toLocaleTimeString();
      console.log(
        `  ${COLORS.dim}${time}${COLORS.reset}  ${t.botId.padEnd(22)} ` +
          `${t.type.padEnd(12)} ${t.symbol.padEnd(12)} ` +
          `${pnlColor}${t.pnl >= 0 ? "+" : ""}$${t.pnl.toFixed(4)}${COLORS.reset}`
      );
    }
  }

  console.log(`\n  ${COLORS.dim}Press Ctrl+C to stop  |  Emulator UI: http://localhost:4000${COLORS.reset}\n`);
}

// ============================================================
// Main loop
// ============================================================

// In local dev, ticks run much faster so you can see the bots trade immediately.
// Set LOCAL_FAST_MODE=false to use production-equivalent intervals.
const LOCAL_FAST_MODE = process.env.LOCAL_FAST_MODE !== "false";
const TICK_INTERVAL_MS = LOCAL_FAST_MODE ? 15 * 1000 : 2 * 60 * 1000;          // 15s local / 2min prod
const AI_INTERVAL_MS = LOCAL_FAST_MODE ? 3 * 60 * 1000 : 15 * 60 * 1000;       // 3min local / 15min prod
const DASHBOARD_INTERVAL_MS = LOCAL_FAST_MODE ? 5 * 1000 : 10 * 1000;          // 5s local / 10s prod
const PROFIT_RECONCILE_INTERVAL_MS = LOCAL_FAST_MODE ? 60 * 1000 : 60 * 60 * 1000; // 1min local / 1hr prod

let lastAiRun = 0;
let lastProfitReconcile = 0;

async function tick(): Promise<void> {
  const now = Date.now();

  try {
    // Resume expired pauses
    const resumed = await resumePausedBots();
    if (resumed.length > 0) {
      log(`Resumed bots after pause: ${resumed.join(", ")}`);
    }

    // Global circuit breaker
    const circuitOpen = await isCircuitBreakerTriggered();
    if (circuitOpen) {
      log(`${COLORS.red}Circuit breaker TRIGGERED — bots halted${COLORS.reset}`);
      return;
    }

    // Run all 7 bots
    await runAllBots();

    // AI analysis every 15 minutes
    if (now - lastAiRun >= AI_INTERVAL_MS) {
      log(`${COLORS.magenta}Running scheduled AI analysis...${COLORS.reset}`);
      const analysis = await runAiAnalysis();
      lastAiRun = now;
      log(
        `${COLORS.magenta}AI done: ${analysis.recommendations.length} recs, ` +
          `${analysis.actionsExecuted.length} actions${COLORS.reset}`
      );
    }

    // Hourly profit reconciliation
    if (now - lastProfitReconcile >= PROFIT_RECONCILE_INTERVAL_MS) {
      await recalculateProfitManager();
      lastProfitReconcile = now;
    }
  } catch (err) {
    log(`${COLORS.red}Tick error: ${err}${COLORS.reset}`);
  }
}

async function main(): Promise<void> {
  header("Starting Money Hunter AI Local Runner");

  if (!process.env.GEMINI_API_KEY || process.env.GEMINI_API_KEY === "your-gemini-api-key-here") {
    console.log(
      `${COLORS.yellow}WARNING: GEMINI_API_KEY not set. ` +
        `AI Manager will use rule-based fallback logic.${COLORS.reset}\n` +
        `  Set it in functions/.env.local or export GEMINI_API_KEY=your-key\n`
    );
  }

  if (LOCAL_FAST_MODE) {
    log(`${COLORS.cyan}Fast mode ON: ticks every ${TICK_INTERVAL_MS / 1000}s, AI every ${AI_INTERVAL_MS / 60000}min${COLORS.reset}`);
  }

  log("Connecting to Firestore emulator at localhost:8080...");
  await initializeBots();

  // Run first AI analysis immediately on startup
  log(`${COLORS.magenta}Running initial AI analysis...${COLORS.reset}`);
  try {
    await runAiAnalysis();
    lastAiRun = Date.now();
  } catch (err) {
    log(`${COLORS.yellow}Initial AI analysis skipped: ${err}${COLORS.reset}`);
  }

  // First tick immediately
  log("Running first trading tick...");
  await tick();

  // Schedule recurring ticks
  setInterval(async () => {
    await tick();
  }, TICK_INTERVAL_MS);

  // Dashboard refresh
  setInterval(async () => {
    await printDashboard();
  }, DASHBOARD_INTERVAL_MS);

  // Print initial dashboard
  await printDashboard();

  log(`\n${COLORS.green}Runner started! Ticking every 2 minutes, AI every 15 minutes.${COLORS.reset}`);
  log(`Open the Firebase Emulator UI at: ${COLORS.cyan}http://localhost:4000${COLORS.reset}`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
