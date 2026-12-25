# Krikbuzz Live — System Architecture

## 1. High-Level Topology

- **Frontend (`frontend/`, Vercel):** Next.js 15 (App Router) + React 19 + Tailwind CSS v4 mobile-first PWA. Connects to REST APIs over HTTPS and a persistent WebSocket endpoint at `/ws?matchId=<id>&since=<seq>`.
- **Backend (`backend/`, Render):** Node.js + Express 5 + TypeScript + native **`ws`** WebSocket hub. Runs the always-live `demo` ball simulator (`DEMO_SIMULATE_INTERVAL_MS=2500`).
- **Persistent Storage (Neon PostgreSQL + Drizzle ORM):** Stores `users`, `matches` (including `inningsStartSeq` and `matchNumber`), `balls` (unique index on `(match_id, seq)`), `predictions` (unique index on `(match_id, user_id, innings, over)`), and `chat_messages`. Falls back to `MemoryStorage` when `DATABASE_URL` is unset.
- **Pub/Sub & Rate Limiting (Render Redis):** `RedisPubSub` fans out match events across multiple backend instances (`match:<id>`) and enforces the 5-messages-per-10-seconds sliding-window chat rate limit via Redis `ZSET`. Falls back to `MemoryPubSub` when `REDIS_URL` is unset.
- **AI Layer (Google Gemini `gemini-2.5-flash`):** Non-blocking ball commentary, chat moderation (`HTTP 422`), 3-highlight innings summaries, and grounded match Q&A.

---

## 2. Reconnect & Gap-Free Replay (`/ws?matchId=<id>&since=<seq>`)

1. Client tracks `lastSeqRef` (highest `seq` received) and reconnects with `?matchId=demo&since=<lastSeq>`.
2. Server **subscribes to the match pub/sub channel *before* querying the database**, setting `replaying = true` and queuing any incoming live balls into `liveBuffer`.
3. Server queries `balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC` and sends every missed ball in order.
4. Server flushes `liveBuffer`, skipping any `seq <= lastSentSeq` (deduplication by monotonic `seq`), then transitions to steady-state live fan-out.

---

## 3. Grounded AI & Non-Blocking Commentary

- **Non-blocking Commentary (`M6a`):** On each delivery, the server persists the ball with a deterministic fallback line and broadcasts `{ type: "ball", ...ball }` immediately (`<10ms`). Gemini commentary runs asynchronously afterward and pushes a `{ type: "commentary", seq, commentary }` update without blocking the `<1s` live feed SLA.
- **Grounded Q&A (`M6b`):** `POST /api/matches/:id/ask` never lets the LLM compute stats. `computeMatchAnalytics()` deterministically aggregates runs, wickets, overs (legal balls only), strike rates, top scorer, and top wicket-taker strictly for `seq > inningsStartSeq`. Only that verified JSON snapshot is passed to Gemini with strict refusal instructions for unrecorded data, and every response includes `groundedAt: { matchNumber, seq }`.
- **Chat Moderation (`M5`):** Runs a fast deterministic profanity/slur filter plus Gemini moderation, returning `HTTP 422` on abuse.

---

## 4. Predictions & Cricket State Machine

- **Legal Balls & Free Hit:** Wides and no-balls do not increment `legalBalls` or overs (`0.1`..`0.5`..`1.0`). A no-ball arms `isFreeHit` for the next delivery, suppressing `caught`/`bowled`/`lbw` dismissals.
- **Over Predictions (`M4`):** Fans predict `"0-5"`, `"6-10"`, or `"11+"` runs for an upcoming over. Predictions lock as soon as any delivery in that `(innings, over)` is bowled, enforce uniqueness per `(match, user, innings, over)`, and auto-score on the 6th legal ball (`10` pts exact, `3` pts adjacent).

---

## 5. Scaling to 100,000 Concurrent Fans

At 100k concurrent fans, the first bottlenecks are:
1. **Single-process WebSocket memory & file descriptors** and synchronous `ws.send()` fan-out loops.
2. **Reconnect-storm DB reads** when thousands of clients reconnect simultaneously with `since=0`.

**Mitigations:**
- Run multiple stateless WebSocket hub instances behind a load balancer connected via **`RedisPubSub`** (already implemented in `backend/src/services/pubsub.ts`).
- Cache the active match's recent ball list in Redis so `since=0` reconnect bursts are served from memory rather than PostgreSQL, paired with a PostgreSQL read replica for analytics queries.
