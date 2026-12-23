import crypto from 'crypto';
import http from 'http';
import dotenv from 'dotenv';
import { createApp } from './app';
import { MemoryStorage, PostgresStorage, Storage } from './db/storage';
import { hashPassword } from './services/auth';
import { MemoryPubSub, PubSub, RedisPubSub } from './services/pubsub';
import { MatchEngine } from './services/simulator';
import { MatchWebSocketHub } from './ws/hub';

dotenv.config();

async function seedAdmin(storage: Storage): Promise<void> {
  const email = (process.env.ADMIN_EMAIL || 'admin@krikbuzz.live').toLowerCase();
  const existing = await storage.getUserByEmail(email);
  if (existing) return;

  const password = process.env.ADMIN_PASSWORD || 'admin123456';
  const name = process.env.ADMIN_NAME || 'Match Admin';
  await storage.createUser({
    id: crypto.randomUUID(),
    email,
    name,
    role: 'admin',
    passwordHash: await hashPassword(password),
    createdAt: new Date().toISOString(),
  });
  console.log(`[seed] Admin user ready: ${email}`);
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT || 4000);
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const redisUrl = process.env.REDIS_URL?.trim();

  const storage: Storage = databaseUrl
    ? new PostgresStorage(databaseUrl)
    : new MemoryStorage();
  await storage.init();
  console.log(`[db] Using ${databaseUrl ? 'PostgreSQL' : 'In-Memory'} storage`);

  const pubsub: PubSub = redisUrl
    ? new RedisPubSub(redisUrl)
    : new MemoryPubSub();
  console.log(`[pubsub] Using ${redisUrl ? 'Redis' : 'In-Memory'} pub/sub`);

  // Create HTTP server first so WebSocket hub attaches to /ws
  const server = http.createServer();
  const hub = new MatchWebSocketHub(server, storage, pubsub);
  const engine = new MatchEngine(storage, hub);
  const app = createApp({ storage, pubsub, hub, engine });

  server.on('request', app);

  await seedAdmin(storage);
  await engine.ensureDemoMatch();

  const intervalMs = Number(process.env.DEMO_SIMULATE_INTERVAL_MS || 2500);
  engine.startDemoLoop(intervalMs);

  server.listen(port, () => {
    console.log(`[server] Krikbuzz Live backend listening on http://localhost:${port}`);
    console.log(`[ws] WebSocket hub ready at ws://localhost:${port}/ws?matchId=demo&since=0`);
  });

  const shutdown = async () => {
    engine.stopDemoLoop();
    hub.close();
    await pubsub.close();
    await storage.close();
    server.close(() => process.exit(0));
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});
