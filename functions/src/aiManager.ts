import * as admin from "firebase-admin";
import fetch from "node-fetch";
import { HttpsProxyAgent } from "https-proxy-agent";

const PROXY_URL = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy;
const fetchAgent = PROXY_URL ? new HttpsProxyAgent(PROXY_URL) : undefined;
import {
  AiAnalysis,
  AiRecommendation,
  BotName,
  BotPerformanceSummary,
  BotState,
  Trade,
} from "./types";
import { AI_ANALYSIS_TRADE_WINDOW, GEMINI_MODEL } from "./config";
import { pauseBot, stopBot } from "./riskManager";

const db = () => admin.firestore();

// ============================================================
// Gemini AI Manager
// - Auto-runs every 15 minutes via Cloud Scheduler
// - Analyzes bot performance and ACTS on recommendations
// - Stops or pauses underperforming bots automatically
// ============================================================

async function getGeminiApiKey(): Promise<string> {
  const doc = await db().collection("config").doc("secrets").get();
  if (doc.exists) {
    const key = (doc.data() as Record<string, string>).geminiApiKey;
    if (key) return key;
  }
  const envKey = process.env.GEMINI_API_KEY;
  if (envKey) return envKey;
  throw new Error("Gemini API key not found. Set GEMINI_API_KEY env var or config/secrets.geminiApiKey");
}

async function callGemini(prompt: string): Promise<string> {
  const apiKey = await getGeminiApiKey();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${apiKey}`;

  const body = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.3,
      topK: 20,
      topP: 0.85,
      maxOutputTokens: 1024,
    },
    safetySettings: [
      { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
      { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
    ],
  };

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    timeout: 30000,
    agent: fetchAgent,
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Gemini API error ${res.status}: ${text}`);
  }

  const json = (await res.json()) as {
    candidates: Array<{ content: { parts: Array<{ text: string }> } }>;
  };

  return json.candidates[0]?.content?.parts[0]?.text ?? "";
}

// ============================================================
// Build performance summaries for all bots
// ============================================================

async function buildBotSummaries(): Promise<BotPerformanceSummary[]> {
  const botsSnap = await db().collection("bots").get();
  const summaries: BotPerformanceSummary[] = [];

  for (const doc of botsSnap.docs) {
    const bot = doc.data() as BotState;

    // Fetch recent trades for this bot
    const tradesSnap = await db()
      .collection("trades")
      .where("botId", "==", bot.id)
      .orderBy("timestamp", "desc")
      .limit(AI_ANALYSIS_TRADE_WINDOW)
      .get();

    const trades = tradesSnap.docs.map((d) => d.data() as Trade);
    const winningTrades = trades.filter((t) => t.pnl > 0);
    const winRate = trades.length > 0 ? winningTrades.length / trades.length : 0;
    const avgTradeSize =
      trades.length > 0
        ? trades.reduce((a, t) => a + Math.abs(t.pnl), 0) / trades.length
        : 0;

    let assessment: "performing" | "underperforming" | "critical" = "performing";
    if (bot.pnl < -5 || bot.consecutiveLosses >= 3) {
      assessment = "critical";
    } else if (bot.pnl < 0 || winRate < 0.4) {
      assessment = "underperforming";
    }

    summaries.push({
      botId: bot.id as BotName,
      pnl: bot.pnl || 0,
      trades: bot.trades || 0,
      winRate,
      consecutiveLosses: bot.consecutiveLosses || 0,
      avgTradeSize,
      status: bot.status,
      assessment,
    });
  }

  return summaries;
}

// ============================================================
// Ask Gemini to analyze and recommend
// ============================================================

async function getGeminiRecommendations(
  summaries: BotPerformanceSummary[]
): Promise<{ recommendations: AiRecommendation[]; marketOutlook: string }> {
  const summaryText = summaries
    .map(
      (s) =>
        `- ${s.botId}: PnL=$${s.pnl.toFixed(4)}, trades=${s.trades}, winRate=${(s.winRate * 100).toFixed(1)}%, ` +
        `consecutiveLosses=${s.consecutiveLosses}, status=${s.status}, assessment=${s.assessment}`
    )
    .join("\n");

  const prompt = `You are the AI risk manager for "Money Hunter AI", an autonomous crypto trading system.
Analyze the following bot performance data and provide specific actionable recommendations.

BOT PERFORMANCE (last ${AI_ANALYSIS_TRADE_WINDOW} trades per bot):
${summaryText}

RULES:
- A bot with consecutiveLosses >= 3 MUST be paused immediately (action: pause)
- A bot with PnL < -$10 AND winRate < 30% MUST be stopped (action: stop)
- A bot with PnL < -$2 or winRate < 40% should reduce position size (action: reduce_size)
- A bot with winRate > 60% and PnL > $1 can increase size (action: increase_size)
- Non-trading bots (0 trades) should be checked for strategy issues (action: adjust_strategy)

Respond ONLY with a valid JSON object in this exact format:
{
  "marketOutlook": "brief market sentiment string",
  "recommendations": [
    {
      "botId": "bot-name",
      "action": "pause|stop|continue|reduce_size|increase_size|adjust_strategy",
      "reason": "clear reason",
      "priority": "low|medium|high|critical",
      "autoExecute": true
    }
  ]
}`;

  try {
    const response = await callGemini(prompt);

    // Extract JSON from response (Gemini sometimes wraps in markdown)
    const jsonMatch = response.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      console.error("[AIManager] Gemini returned non-JSON:", response.slice(0, 200));
      return buildFallbackRecommendations(summaries);
    }

    const parsed = JSON.parse(jsonMatch[0]) as {
      marketOutlook: string;
      recommendations: AiRecommendation[];
    };

    return {
      recommendations: parsed.recommendations || [],
      marketOutlook: parsed.marketOutlook || "Market analysis unavailable",
    };
  } catch (err) {
    console.error("[AIManager] Gemini call failed, using rule-based fallback:", err);
    return buildFallbackRecommendations(summaries);
  }
}

// ============================================================
// Rule-based fallback if Gemini is unavailable
// ============================================================

function buildFallbackRecommendations(
  summaries: BotPerformanceSummary[]
): { recommendations: AiRecommendation[]; marketOutlook: string } {
  const recommendations: AiRecommendation[] = [];

  for (const s of summaries) {
    if (s.consecutiveLosses >= 3) {
      recommendations.push({
        botId: s.botId,
        action: "pause",
        reason: `${s.consecutiveLosses} consecutive losses detected`,
        priority: "critical",
        autoExecute: true,
      });
    } else if (s.pnl < -10 && s.winRate < 0.3) {
      recommendations.push({
        botId: s.botId,
        action: "stop",
        reason: `Critical losses: PnL=$${s.pnl.toFixed(2)}, win rate=${(s.winRate * 100).toFixed(1)}%`,
        priority: "critical",
        autoExecute: true,
      });
    } else if (s.pnl < -2 || (s.trades > 5 && s.winRate < 0.4)) {
      recommendations.push({
        botId: s.botId,
        action: "reduce_size",
        reason: `Underperforming: PnL=$${s.pnl.toFixed(2)}, win rate=${(s.winRate * 100).toFixed(1)}%`,
        priority: "high",
        autoExecute: true,
      });
    } else if (s.winRate > 0.6 && s.pnl > 1) {
      recommendations.push({
        botId: s.botId,
        action: "increase_size",
        reason: `Strong performance: PnL=$${s.pnl.toFixed(2)}, win rate=${(s.winRate * 100).toFixed(1)}%`,
        priority: "low",
        autoExecute: false,
      });
    } else {
      recommendations.push({
        botId: s.botId,
        action: "continue",
        reason: "Performance within acceptable range",
        priority: "low",
        autoExecute: false,
      });
    }
  }

  return {
    recommendations,
    marketOutlook: "Rule-based analysis (Gemini unavailable)",
  };
}

// ============================================================
// Execute AI recommendations automatically
// ============================================================

async function executeRecommendations(
  recommendations: AiRecommendation[]
): Promise<string[]> {
  const actionsExecuted: string[] = [];

  for (const rec of recommendations) {
    if (!rec.autoExecute) continue;

    switch (rec.action) {
      case "pause": {
        // Pause for 1 hour
        await pauseBot(rec.botId, 60 * 60 * 1000, `AI Manager: ${rec.reason}`);
        actionsExecuted.push(`PAUSED ${rec.botId}: ${rec.reason}`);
        break;
      }
      case "stop": {
        await stopBot(rec.botId, `AI Manager: ${rec.reason}`);
        actionsExecuted.push(`STOPPED ${rec.botId}: ${rec.reason}`);
        break;
      }
      case "reduce_size": {
        // Reduce max position size by 50% in Firestore config override
        await db()
          .collection("botConfigOverrides")
          .doc(rec.botId)
          .set(
            { maxPositionMultiplier: 0.5, updatedAt: Date.now(), reason: rec.reason },
            { merge: true }
          );
        actionsExecuted.push(`REDUCED SIZE ${rec.botId} to 50%: ${rec.reason}`);
        break;
      }
      case "increase_size": {
        await db()
          .collection("botConfigOverrides")
          .doc(rec.botId)
          .set(
            { maxPositionMultiplier: 1.5, updatedAt: Date.now(), reason: rec.reason },
            { merge: true }
          );
        actionsExecuted.push(`INCREASED SIZE ${rec.botId} to 150%: ${rec.reason}`);
        break;
      }
      default:
        break;
    }
  }

  return actionsExecuted;
}

// ============================================================
// Main AI Analysis entry point
// Called by scheduler every 15 minutes AND by manual trigger
// ============================================================

export async function runAiAnalysis(): Promise<AiAnalysis> {
  console.log("[AIManager] Starting AI analysis...");

  // Get count of previous analyses
  const countDoc = await db().collection("aiAnalysis").doc("_meta").get();
  const prevCount = countDoc.exists ? (countDoc.data() as { count: number }).count : 0;
  const analysisCount = prevCount + 1;

  const summaries = await buildBotSummaries();
  const { recommendations, marketOutlook } = await getGeminiRecommendations(summaries);
  const actionsExecuted = await executeRecommendations(recommendations);

  const analysis: AiAnalysis = {
    id: `analysis_${Date.now()}`,
    timestamp: Date.now(),
    model: GEMINI_MODEL,
    botPerformance: summaries,
    recommendations,
    marketOutlook,
    actionsExecuted,
    totalAnalyses: analysisCount,
  };

  // Save to Firestore
  await db().collection("aiAnalysis").doc(analysis.id).set(analysis);
  await db()
    .collection("aiAnalysis")
    .doc("_meta")
    .set({ count: analysisCount, lastAnalysis: analysis.id, lastRunAt: Date.now() });

  // Update the AI Manager dashboard state
  await db()
    .collection("aiManager")
    .doc("state")
    .set(
      {
        connected: true,
        model: GEMINI_MODEL,
        totalAnalyses: analysisCount,
        lastAnalysisAt: Date.now(),
        lastRecommendations: recommendations,
        lastMarketOutlook: marketOutlook,
        actionsExecuted,
      },
      { merge: true }
    );

  console.log(
    `[AIManager] Analysis #${analysisCount} complete. ` +
      `Recommendations: ${recommendations.length}, Actions executed: ${actionsExecuted.length}`
  );
  if (actionsExecuted.length > 0) {
    console.log("[AIManager] Actions:", actionsExecuted.join(" | "));
  }

  return analysis;
}

// ============================================================
// Get the latest AI analysis for the dashboard
// ============================================================

export async function getLatestAnalysis(): Promise<AiAnalysis | null> {
  const snapshot = await db()
    .collection("aiAnalysis")
    .orderBy("timestamp", "desc")
    .limit(1)
    .get();

  if (snapshot.empty) return null;
  return snapshot.docs[0].data() as AiAnalysis;
}
