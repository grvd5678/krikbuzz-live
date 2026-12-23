# Krikbuzz Live — Real-Time Cricket Match Centre with AI

A mobile-first, real-time cricket match centre built for the **India AI Open (Full Stack Developer — Build)**.

## Architecture

- **Frontend (`frontend/`)**: Next.js 15 (App Router), React 19, TypeScript, Tailwind CSS v4, PWA (`manifest.json` + Service Worker offline scorecard caching), Web Push wicket notifications, and Web Speech API voice Q&A. Designed for **Vercel**.
- **Backend (`backend/`)**: Node.js, Express 5, TypeScript, native **`ws`** WebSocket hub at `/ws?matchId=<id>&since=<seq>`, Drizzle ORM + PostgreSQL, Redis pub/sub & sliding-window rate limiter (with automatic in-memory fallback for zero-config local dev & tests), and Google Gemini (`gemini-2.5-flash`) for non-blocking commentary, chat moderation, innings summaries, and grounded Q&A. Designed for **Render** (persistent WebSocket + always-live `demo` simulator).

## Required API Contract

| Endpoint | Description |
| --- | --- |
| `GET /api/health` | Returns `{ "status": "ok" }` |
| `POST /api/auth/signup` | `{ email, password, name }` → `{ token, user }` (server-enforced `fan` role) |
| `POST /api/auth/login` | `{ email, password }` → `{ token, user }` |
| `GET /api/matches` | Lists matches including always-live `demo` |
| `GET /api/matches/:id/balls?since=<seq>` | Returns `{ "balls": [...] }` for all deliveries after `seq` |
| `WS /ws?matchId=<id>&since=<seq>` | Replays missed balls (`seq > since`) in order, then streams live `{ "type": "ball", "seq": ... }` |
| `POST /api/matches/:id/predictions` | `{ innings, over, bucket }` (`0-5`, `6-10`, `11+`), locks on over start, 1 per fan/over |
| `GET /api/matches/:id/leaderboard` | Live prediction standings (10 pts exact, 3 pts adjacent) |
| `POST /api/matches/:id/chat` | `{ text }` — rate-limited (5 msgs / 10s → `429`), AI moderated (`422` on abuse) |
| `POST /api/matches/:id/ask` | `{ question }` → `{ "answer": "..." }` grounded strictly in stored ball data |
| `POST /api/matches/:id/simulate` | Admin-only (`403` for fans) delivery simulation |

## Local Development

```bash
# 1. Start PostgreSQL & Redis (optional — backend falls back to in-memory if unset)
docker compose up -d

# 2. Backend
cd backend
cp .env.example .env
npm install
npm test
npm run dev

# 3. Frontend
cd ../frontend
cp .env.example .env.local
npm install
npm run dev
```

## Deployment (Vercel + Render)

1. **Backend (Render Web Service)**:
   - Root Directory: `backend`
   - Build Command: `npm install && npm run build`
   - Start Command: `npm start`
   - Env Vars: `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `GEMINI_API_KEY`, `CORS_ORIGIN=https://<your-vercel-domain>`
2. **Frontend (Vercel)**:
   - Root Directory: `frontend`
   - Env Vars: `NEXT_PUBLIC_API_URL=https://<your-render-domain>`, `NEXT_PUBLIC_WS_URL=wss://<your-render-domain>`

## Walkthrough Notes

- **Reconnect & Replay**: On `/ws?matchId=<id>&since=<seq>`, the server subscribes to the match pub/sub channel *before* querying `balls WHERE seq > since` from storage, buffers any live events arriving during the DB query, replays missed balls in `seq` order, and flushes the buffer while deduplicating by `seq`.
- **Grounded AI**: `/api/matches/:id/ask` computes all batting, bowling, and score aggregates deterministically in code (`computeMatchAnalytics`) and passes only those verified facts to Gemini with explicit refusal instructions for unrecorded data.
- **Scaling to 100,000 Fans**: At 100k concurrent fans, single-process WebSocket memory/file descriptors, reconnect-storm DB reads, and single-node fan-out saturate first—solved horizontally using Redis pub/sub (`RedisPubSub`) across multiple backend instances, a Redis/CDN cache for `since=0` replay bursts, and read replicas.
