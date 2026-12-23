import crypto from 'crypto';
import http from 'http';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createApp } from '../app';
import { MemoryStorage } from '../db/storage';
import { hashPassword } from '../services/auth';
import { getBucketForRuns, scoreBucket } from '../services/predictions';
import { MemoryPubSub } from '../services/pubsub';
import { MatchEngine } from '../services/simulator';
import { MatchWebSocketHub } from '../ws/hub';

describe('Krikbuzz Live Backend Contract & Unit Tests', () => {
  let storage: MemoryStorage;
  let pubsub: MemoryPubSub;
  let server: http.Server;
  let hub: MatchWebSocketHub;
  let engine: MatchEngine;
  let baseUrl: string;
  let wsBaseUrl: string;

  let fanToken: string;
  let fan2Token: string;
  let adminToken: string;

  beforeAll(async () => {
    storage = new MemoryStorage();
    await storage.init();
    pubsub = new MemoryPubSub();
    server = http.createServer();
    hub = new MatchWebSocketHub(server, storage, pubsub);
    engine = new MatchEngine(storage, hub);
    const app = createApp({ storage, pubsub, hub, engine });
    server.on('request', app);

    await storage.createUser({
      id: crypto.randomUUID(),
      email: 'admin@krikbuzz.live',
      name: 'Admin',
      role: 'admin',
      passwordHash: await hashPassword('admin123'),
      createdAt: new Date().toISOString(),
    });
    await engine.ensureDemoMatch();

    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
        wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    engine.stopDemoLoop();
    hub.close();
    await pubsub.close();
    await storage.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('GET /api/health returns { status: "ok" }', async () => {
    const res = await request(baseUrl).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('M1: signup enforces fan role and login returns bearer token', async () => {
    const signupRes = await request(baseUrl).post('/api/auth/signup').send({
      email: 'fan1@example.com',
      password: 'password123',
      name: 'Fan One',
      role: 'admin', // Attempt privilege escalation — must be ignored
    });
    expect(signupRes.status).toBe(201);
    expect(signupRes.body.token).toBeTypeOf('string');
    expect(signupRes.body.user.role).toBe('fan');
    fanToken = signupRes.body.token;

    const signup2 = await request(baseUrl).post('/api/auth/signup').send({
      email: 'fan2@example.com',
      password: 'password123',
      name: 'Fan Two',
    });
    expect(signup2.status).toBe(201);
    fan2Token = signup2.body.token;

    const loginAdmin = await request(baseUrl).post('/api/auth/login').send({
      email: 'admin@krikbuzz.live',
      password: 'admin123',
    });
    expect(loginAdmin.status).toBe(200);
    expect(loginAdmin.body.user.role).toBe('admin');
    adminToken = loginAdmin.body.token;
  });

  it('M1: POST /api/matches/demo/simulate is admin-only', async () => {
    const unauth = await request(baseUrl).post('/api/matches/demo/simulate');
    expect(unauth.status).toBe(401);

    const asFan = await request(baseUrl)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${fanToken}`);
    expect(asFan.status).toBe(403);
  });

  it('M4 unit: prediction bucket & scoring math', () => {
    expect(getBucketForRuns(0)).toBe('0-5');
    expect(getBucketForRuns(5)).toBe('0-5');
    expect(getBucketForRuns(6)).toBe('6-10');
    expect(getBucketForRuns(10)).toBe('6-10');
    expect(getBucketForRuns(11)).toBe('11+');

    expect(scoreBucket('6-10', '6-10')).toBe(10);
    expect(scoreBucket('0-5', '6-10')).toBe(3);
    expect(scoreBucket('11+', '6-10')).toBe(3);
    expect(scoreBucket('0-5', '11+')).toBe(0);
  });

  it('M4: predictions lock on over start, prevent duplicates, and score on over completion', async () => {
    // Predict Over 1 before it starts
    const p1 = await request(baseUrl)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ innings: 1, over: 1, bucket: '6-10' });
    expect(p1.status).toBe(201);

    // Duplicate prediction rejected
    const dup = await request(baseUrl)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ innings: 1, over: 1, bucket: '0-5' });
    expect(dup.status).toBe(409);

    // Fan 2 predicts 11+
    const p2 = await request(baseUrl)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fan2Token}`)
      .send({ innings: 1, over: 1, bucket: '11+' });
    expect(p2.status).toBe(201);

    // Simulate a wide (should NOT advance legalBalls/overs)
    const wideRes = await request(baseUrl)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ batterRuns: 0, extras: 1, extraType: 'wide', batter: 'R. Sharma', bowler: 'M. Starc' });
    expect(wideRes.status).toBe(201);
    expect(wideRes.body.ball.isLegal).toBe(false);
    expect(wideRes.body.ball.score.overs).toBe('0.0');

    // Now Over 1 has started -> Fan 2 trying to predict Over 1 must be locked
    const latePred = await request(baseUrl)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fan2Token}`)
      .send({ innings: 1, over: 1, bucket: '0-5' });
    expect(latePred.status).toBe(409);

    // Bowl 6 legal balls: 1+1+1+1+1+1 = 6 runs + 1 wide = 7 runs total in Over 1 (bucket 6-10)
    for (let i = 0; i < 6; i++) {
      await request(baseUrl)
        .post('/api/matches/demo/simulate')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ batterRuns: i === 0 ? 4 : 1, extras: 0, extraType: null, batter: 'R. Sharma', bowler: 'M. Starc' });
    }
    // Total runs in over 1 = 1 (wide) + 4 + 5*1 = 10 -> bucket '6-10'
    // Allow async scoring microtask to complete
    await new Promise((r) => setTimeout(r, 50));

    const lbRes = await request(baseUrl).get('/api/matches/demo/leaderboard');
    expect(lbRes.status).toBe(200);
    expect(lbRes.body.leaderboard[0].name).toBe('Fan One');
    expect(lbRes.body.leaderboard[0].points).toBe(10); // Exact 6-10
    expect(lbRes.body.leaderboard[1].name).toBe('Fan Two');
    expect(lbRes.body.leaderboard[1].points).toBe(3); // Adjacent 11+
  });

  it('M2 & M3: GET /balls?since=seq and WS reconnect replay + 50-client <1s fan-out', async () => {
    const ballsRes = await request(baseUrl).get('/api/matches/demo/balls?since=4');
    expect(ballsRes.status).toBe(200);
    expect(ballsRes.body.balls.map((b: { seq: number }) => b.seq)).toEqual([5, 6, 7]);

    // Connect 50 clients with since=5: they must get seq 6,7 in order, then live seq 8 within 1s
    const clients: WebSocket[] = [];
    const receivedByClient: number[][] = Array.from({ length: 50 }, () => []);

    await Promise.all(
      Array.from({ length: 50 }, (_, idx) => {
        return new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`${wsBaseUrl}/ws?matchId=demo&since=5`);
          clients.push(ws);
          ws.on('message', (data) => {
            const msg = JSON.parse(data.toString());
            if (msg.type === 'ball') {
              receivedByClient[idx].push(msg.seq);
            }
          });
          ws.on('open', () => resolve());
          ws.on('error', reject);
        });
      })
    );

    // Wait briefly for replay of 6, 7
    await new Promise((r) => setTimeout(r, 100));

    const t0 = Date.now();
    await request(baseUrl)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ batterRuns: 6, extras: 0, extraType: null, batter: 'V. Kohli', bowler: 'P. Cummins' });

    // Wait for all 50 clients to receive seq 8
    await new Promise<void>((resolve, reject) => {
      const check = setInterval(() => {
        const allGot8 = receivedByClient.every((seqs) => seqs.includes(8));
        if (allGot8) {
          clearInterval(check);
          resolve();
        } else if (Date.now() - t0 > 950) {
          clearInterval(check);
          reject(new Error('Fan-out exceeded 1s for 50 clients'));
        }
      }, 10);
    });

    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(1000);
    for (const seqs of receivedByClient) {
      expect(seqs).toEqual([6, 7, 8]);
    }

    for (const ws of clients) ws.close();
  });

  it('M5: chat moderation blocks abuse with 422 and enforces 5 msgs / 10s rate limit (429)', async () => {
    const abusive = await request(baseUrl)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fan2Token}`)
      .send({ text: 'You are a total asshole!' });
    expect(abusive.status).toBe(422);

    // Send 5 valid messages -> all 201
    for (let i = 1; i <= 5; i++) {
      const ok = await request(baseUrl)
        .post('/api/matches/demo/chat')
        .set('Authorization', `Bearer ${fanToken}`)
        .send({ text: `Great shot #${i}!` });
      expect(ok.status).toBe(201);
    }

    // 6th message within 10s -> 429
    const limited = await request(baseUrl)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'Too fast!' });
    expect(limited.status).toBe(429);
  });

  it('M6b: Ask the match answers from stored data and refuses unknown questions', async () => {
    const topScorerRes = await request(baseUrl)
      .post('/api/matches/demo/ask')
      .send({ question: 'Who is the top scorer?' });
    expect(topScorerRes.status).toBe(200);
    expect(topScorerRes.body.answer).toContain('R. Sharma');
    expect(topScorerRes.body.answer).toContain('9 runs');

    const unknownRes = await request(baseUrl)
      .post('/api/matches/demo/ask')
      .send({ question: 'Who won the 2023 World Cup?' });
    expect(unknownRes.status).toBe(200);
    expect(unknownRes.body.answer.toLowerCase()).toMatch(/cannot|not contain|available/);
    expect(unknownRes.body.groundedAt).toBeDefined();
  });

  it('Scoping: innings transition resets analytics and Ask AI to current innings only', async () => {
    // Bowl 10 wickets to end Innings 1 and transition to Innings 2
    for (let i = 0; i < 10; i++) {
      await request(baseUrl)
        .post('/api/matches/demo/simulate')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ batterRuns: 0, extras: 0, extraType: null, isWicket: true, batter: 'R. Sharma', bowler: 'M. Starc' });
    }

    // Now in Innings 2: simulate 1 ball with 4 runs by T. Head
    await request(baseUrl)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ batterRuns: 4, extras: 0, extraType: null, isWicket: false, batter: 'T. Head', bowler: 'J. Bumrah' });

    const detailRes = await request(baseUrl).get('/api/matches/demo');
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.match.innings).toBe(2);
    expect(detailRes.body.match.runs).toBe(4);
    expect(detailRes.body.analytics.topScorer).toEqual({
      name: 'T. Head',
      runs: 4,
      balls: 1,
    });

    const askRes = await request(baseUrl)
      .post('/api/matches/demo/ask')
      .send({ question: 'Who is the top scorer?' });
    expect(askRes.status).toBe(200);
    expect(askRes.body.answer).toContain('T. Head');
    expect(askRes.body.answer).toContain('4 runs');
  });

  it('Cricket rules: No-ball triggers Free Hit and blocks LBW/caught/bowled on next ball', async () => {
    const nb = await request(baseUrl)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ batterRuns: 0, extras: 1, extraType: 'noball', batter: 'T. Head', bowler: 'J. Bumrah' });
    expect(nb.status).toBe(201);

    const fh = await request(baseUrl)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ batterRuns: 0, extras: 0, extraType: null, isWicket: true, wicketType: 'lbw', batter: 'T. Head', bowler: 'J. Bumrah' });
    expect(fh.status).toBe(201);
    expect(fh.body.ball.isFreeHit).toBe(true);
    expect(fh.body.ball.isWicket).toBe(false);
  });
});
