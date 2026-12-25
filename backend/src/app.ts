import crypto from 'crypto';
import cors from 'cors';
import express, { Express, Request, Response } from 'express';
import helmet from 'helmet';
import { z } from 'zod';
import { Storage } from './db/storage';
import {
  answerMatchQuestion,
  moderateChatMessage,
} from './services/ai';
import { computeMatchAnalytics } from './services/analytics';
import {
  AuthRequest,
  hashPassword,
  requireAdmin,
  requireAuth,
  signToken,
  verifyPassword,
} from './services/auth';
import { PubSub } from './services/pubsub';
import { MatchEngine } from './services/simulator';
import { PublicUser } from './types';
import { MatchWebSocketHub } from './ws/hub';

const signupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  name: z.string().min(1).max(80),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const predictionSchema = z.object({
  innings: z.number().int().min(1).max(2),
  over: z.number().int().min(1).max(50),
  bucket: z.enum(['0-5', '6-10', '11+']),
});

const chatSchema = z.object({
  text: z.string().min(1).max(500),
});

const askSchema = z.object({
  question: z.string().min(1).max(500),
});

const simulateSchema = z
  .object({
    batterRuns: z.number().int().min(0).max(6).optional(),
    extras: z.number().int().min(0).max(5).optional(),
    extraType: z.enum(['wide', 'noball', 'bye', 'legbye']).nullable().optional(),
    isWicket: z.boolean().optional(),
    wicketType: z.string().nullable().optional(),
    batter: z.string().optional(),
    bowler: z.string().optional(),
  })
  .optional();

export function createApp(deps: {
  storage: Storage;
  pubsub: PubSub;
  hub: MatchWebSocketHub;
  engine: MatchEngine;
}): Express {
  const { storage, pubsub, hub, engine } = deps;
  const app = express();

  app.use(helmet());
  app.use(
    cors({
      origin: process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',') : '*',
      credentials: true,
    })
  );
  app.use(express.json({ limit: '256kb' }));

  // Contract: GET /api/health -> { "status": "ok" }
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok' });
  });

  // Contract: POST /api/auth/signup {email, password, name} -> { token, user }
  app.post('/api/auth/signup', async (req: Request, res: Response) => {
    const parsed = signupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid signup payload', details: parsed.error.flatten() });
      return;
    }
    const { email, password, name } = parsed.data;
    const passwordHash = await hashPassword(password);
    const userId = crypto.randomUUID();

    try {
      // Server-enforced role: always 'fan' on public signup
      const created = await storage.createUser({
        id: userId,
        email: email.toLowerCase(),
        name: name.trim(),
        role: 'fan',
        passwordHash,
        createdAt: new Date().toISOString(),
      });
      const publicUser: PublicUser = {
        id: created.id,
        email: created.email,
        name: created.name,
        role: created.role,
      };
      const token = signToken(publicUser);
      res.status(201).json({ token, user: publicUser });
    } catch (err: unknown) {
      if ((err as Error).message === 'DUPLICATE_EMAIL') {
        res.status(409).json({ error: 'Email already registered' });
        return;
      }
      res.status(500).json({ error: 'Failed to create user' });
    }
  });

  // Contract: POST /api/auth/login {email, password} -> { token, user }
  app.post('/api/auth/login', async (req: Request, res: Response) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid login payload' });
      return;
    }
    const { email, password } = parsed.data;
    const user = await storage.getUserByEmail(email.toLowerCase());
    if (!user) {
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }
    const valid = await verifyPassword(password, user.passwordHash);
    if (!valid) {
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }
    const publicUser: PublicUser = {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    };
    const token = signToken(publicUser);
    res.json({ token, user: publicUser });
  });

  // Contract: GET /api/matches
  app.get('/api/matches', async (_req: Request, res: Response) => {
    const matches = await storage.getMatches();
    res.json({ matches });
  });

  // Match detail + computed analytics for scorecard UI
  app.get('/api/matches/:id', async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const match = await storage.getMatch(id);
    if (!match) {
      res.status(404).json({ error: 'Match not found' });
      return;
    }
    const balls = await storage.getBallsSince(id, match.inningsStartSeq ?? 0);
    const analytics = computeMatchAnalytics(match, balls);
    res.json({ match, analytics });
  });

  // Contract: GET /api/matches/:id/balls?since=<seq> -> { "balls": [...] }
  app.get('/api/matches/:id/balls', async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const match = await storage.getMatch(id);
    if (!match) {
      res.status(404).json({ error: 'Match not found' });
      return;
    }
    const sinceRaw = req.query.since;
    const sinceSeq =
      typeof sinceRaw === 'string' && !Number.isNaN(Number(sinceRaw))
        ? Number(sinceRaw)
        : 0;
    const balls = await storage.getBallsSince(id, sinceSeq);
    res.json({ balls });
  });

  // Contract: POST /api/matches/:id/predictions {innings, over, bucket}
  app.post(
    '/api/matches/:id/predictions',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      const id = String(req.params.id);
      const match = await storage.getMatch(id);
      if (!match) {
        res.status(404).json({ error: 'Match not found' });
        return;
      }

      const parsed = predictionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid prediction payload', details: parsed.error.flatten() });
        return;
      }

      const { innings, over, bucket } = parsed.data;
      if (match.status === 'completed' || innings < match.innings || over > match.maxOvers) {
        res.status(400).json({ error: 'Predictions for this over are closed' });
        return;
      }

      // Lock if any ball has already been bowled in (innings, over) of current match loop
      const inningsBalls = (await storage.getBallsSince(id, match.inningsStartSeq ?? 0))
        .filter((b) => b.innings === innings);
      const maxStartedOver = inningsBalls.reduce(
        (max, b) => (b.over > max ? b.over : max),
        0
      );
      if (innings === match.innings && over <= maxStartedOver) {
        res.status(409).json({ error: 'Over has already started; predictions are locked' });
        return;
      }

      try {
        const prediction = await storage.createPrediction({
          id: crypto.randomUUID(),
          matchId: id,
          userId: req.user!.id,
          userName: req.user!.name,
          innings,
          over,
          bucket,
          points: null,
          scored: false,
          createdAt: new Date().toISOString(),
        });
        res.status(201).json({ prediction });
      } catch (err: unknown) {
        if ((err as Error).message === 'DUPLICATE_PREDICTION') {
          res.status(409).json({ error: 'You already predicted this over' });
          return;
        }
        res.status(500).json({ error: 'Failed to save prediction' });
      }
    }
  );

  app.get(
    '/api/matches/:id/predictions/me',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      const id = String(req.params.id);
      const predictions = await storage.getUserPredictions(id, req.user!.id);
      res.json({ predictions });
    }
  );

  // Contract: GET /api/matches/:id/leaderboard
  app.get('/api/matches/:id/leaderboard', async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const match = await storage.getMatch(id);
    if (!match) {
      res.status(404).json({ error: 'Match not found' });
      return;
    }
    const leaderboard = await storage.getLeaderboard(id);
    res.json({ leaderboard });
  });

  app.get('/api/matches/:id/chat', async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const messages = await storage.getRecentChatMessages(id, 50);
    res.json({ messages });
  });

  // Contract: POST /api/matches/:id/chat {text} -> 429 rate limit, 422 moderation block
  app.post(
    '/api/matches/:id/chat',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      const id = String(req.params.id);
      const match = await storage.getMatch(id);
      if (!match) {
        res.status(404).json({ error: 'Match not found' });
        return;
      }

      const parsed = chatSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid chat message' });
        return;
      }

      // Rate limit: 5 messages per 10 seconds per user per match
      const allowedRate = await pubsub.checkRateLimit(
        `chat:${id}:${req.user!.id}`,
        5,
        10_000
      );
      if (!allowedRate) {
        res.status(429).json({ error: 'Rate limit exceeded: max 5 messages per 10 seconds' });
        return;
      }

      // AI moderation
      const mod = await moderateChatMessage(parsed.data.text);
      if (!mod.allowed) {
        res.status(422).json({
          error: 'Message blocked by AI moderation',
          reason: mod.reason || 'Inappropriate content',
        });
        return;
      }

      const message = await storage.addChatMessage({
        id: crypto.randomUUID(),
        matchId: id,
        userId: req.user!.id,
        userName: req.user!.name,
        text: parsed.data.text.trim(),
        createdAt: new Date().toISOString(),
      });

      await hub.broadcast(id, { type: 'chat', matchId: id, message });
      res.status(201).json({ message });
    }
  );

  // Contract: POST /api/matches/:id/ask {question} -> { "answer": "..." }
  app.post('/api/matches/:id/ask', async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const match = await storage.getMatch(id);
    if (!match) {
      res.status(404).json({ error: 'Match not found' });
      return;
    }

    const parsed = askSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid question' });
      return;
    }

    const allBalls = await storage.getBallsSince(id, match.inningsStartSeq ?? 0);
    const analytics = computeMatchAnalytics(match, allBalls);
    const answer = await answerMatchQuestion(parsed.data.question, analytics);
    res.json({
      answer,
      groundedAt: {
        matchNumber: match.matchNumber ?? 1,
        seq: match.currentSeq,
      },
    });
  });

  // Contract: POST /api/matches/:id/simulate (admin only)
  app.post(
    '/api/matches/:id/simulate',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      const id = String(req.params.id);
      const parsed = simulateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid simulation payload' });
        return;
      }

      try {
        const ball = await engine.simulateNextBall(id, parsed.data);
        res.status(201).json({ ball });
      } catch (err: unknown) {
        if ((err as Error).message === 'MATCH_NOT_FOUND') {
          res.status(404).json({ error: 'Match not found' });
          return;
        }
        res.status(500).json({ error: 'Failed to simulate delivery' });
      }
    }
  );

  return app;
}
