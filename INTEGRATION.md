# Nova Agency - Unified App Integration

This Firebase Functions project is integrated with the **Nova Agency Command Center**
(nextjs-boilerplate repo) as the trading bots backend.

## HTTP Endpoints used by the dashboard:

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/getDashboardState` | GET | Fetches all bot states, profit/risk managers, latest AI analysis |
| `/startBot` | POST | Starts an individual bot by `botId` |
| `/stopBotHttp` | POST | Stops an individual bot by `botId` |
| `/emergencyStop` | POST | Emergency stops ALL bots |
| `/triggerAiAnalysis` | POST | Triggers on-demand Gemini AI analysis |
| `/initializeBots` | POST | First-run setup for all 7 bot documents |

## Firestore Collections read by the dashboard:

- `bots` - Real-time bot state (status, P&L, trades, open positions)
- `trades` - Trade history (ordered by timestamp)
- `profitManager` - P&L tracking and 70/30 split state
- `riskManager` - Circuit breaker and daily loss tracking
- `aiAnalysis` - AI recommendation history
- `signals` - Trading signal history

## Dashboard repo: `Dantes-dot/nextjs-boilerplate`
## Branch: `claude/unified-agency-app-4V2fy`
