import * as admin from "firebase-admin";
import { ProfitManager, Trade } from "./types";
import { PROFIT_MANAGER_CONFIG } from "./config";

const db = () => admin.firestore();

// ============================================================
// Profit Manager - tracks P&L and distributes profits
// ============================================================

export async function getProfitManager(): Promise<ProfitManager> {
  const doc = await db().collection("profitManager").doc("state").get();
  if (!doc.exists) {
    return createDefaultProfitManager();
  }
  return doc.data() as ProfitManager;
}

function createDefaultProfitManager(): ProfitManager {
  return {
    totalProfits: 0,
    totalLosses: 0,
    netPnl: 0,
    userShare: 0,
    reinvestedShare: 0,
    autoWithdrawThreshold: PROFIT_MANAGER_CONFIG.autoWithdrawThreshold,
    userSharePercent: PROFIT_MANAGER_CONFIG.userSharePercent,
    reinvestedPercent: PROFIT_MANAGER_CONFIG.reinvestedPercent,
    lastUpdated: Date.now(),
  };
}

export async function updateProfitManager(trade: Trade): Promise<ProfitManager> {
  const current = await getProfitManager();

  const newProfits = trade.pnl > 0 ? current.totalProfits + trade.pnl : current.totalProfits;
  const newLosses = trade.pnl < 0 ? current.totalLosses + Math.abs(trade.pnl) : current.totalLosses;
  const netPnl = newProfits - newLosses;

  // Only distribute profits from net positive P&L
  const userShare =
    netPnl > 0
      ? netPnl * (PROFIT_MANAGER_CONFIG.userSharePercent / 100)
      : 0;
  const reinvestedShare =
    netPnl > 0
      ? netPnl * (PROFIT_MANAGER_CONFIG.reinvestedPercent / 100)
      : 0;

  const updated: ProfitManager = {
    ...current,
    totalProfits: newProfits,
    totalLosses: newLosses,
    netPnl,
    userShare,
    reinvestedShare,
    lastUpdated: Date.now(),
  };

  await db().collection("profitManager").doc("state").set(updated);

  // Check auto-withdraw threshold
  if (userShare >= PROFIT_MANAGER_CONFIG.autoWithdrawThreshold) {
    await triggerAutoWithdraw(userShare);
  }

  return updated;
}

async function triggerAutoWithdraw(amount: number): Promise<void> {
  await db().collection("profitManager").doc("withdrawals").set(
    {
      pendingWithdrawal: amount,
      triggeredAt: Date.now(),
      status: "pending",
    },
    { merge: true }
  );
  console.log(
    `[ProfitManager] Auto-withdraw triggered: $${amount.toFixed(2)} (threshold reached)`
  );
}

// ============================================================
// Aggregate P&L across all bots
// ============================================================

export async function recalculateProfitManager(): Promise<ProfitManager> {
  const tradesSnap = await db().collection("trades").get();
  const trades = tradesSnap.docs.map((d) => d.data() as Trade);

  let totalProfits = 0;
  let totalLosses = 0;

  for (const trade of trades) {
    if (trade.pnl > 0) totalProfits += trade.pnl;
    else totalLosses += Math.abs(trade.pnl);
  }

  const netPnl = totalProfits - totalLosses;
  const userShare = netPnl > 0 ? netPnl * (PROFIT_MANAGER_CONFIG.userSharePercent / 100) : 0;
  const reinvestedShare = netPnl > 0 ? netPnl * (PROFIT_MANAGER_CONFIG.reinvestedPercent / 100) : 0;

  const updated: ProfitManager = {
    totalProfits,
    totalLosses,
    netPnl,
    userShare,
    reinvestedShare,
    autoWithdrawThreshold: PROFIT_MANAGER_CONFIG.autoWithdrawThreshold,
    userSharePercent: PROFIT_MANAGER_CONFIG.userSharePercent,
    reinvestedPercent: PROFIT_MANAGER_CONFIG.reinvestedPercent,
    lastUpdated: Date.now(),
  };

  await db().collection("profitManager").doc("state").set(updated);
  return updated;
}
