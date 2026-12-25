import { and, asc, desc, eq, gt, lt, sql } from 'drizzle-orm';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import {
  BallEvent,
  ChatMessage,
  LeaderboardEntry,
  Match,
  Prediction,
  PredictionBucket,
  User,
} from '../types';
import {
  ballsTable,
  chatMessagesTable,
  matchesTable,
  predictionsTable,
  usersTable,
} from './schema';

export interface Storage {
  init(): Promise<void>;
  close(): Promise<void>;

  // Users
  createUser(user: User): Promise<User>;
  getUserByEmail(email: string): Promise<User | null>;
  getUserById(id: string): Promise<User | null>;

  // Matches
  upsertMatch(match: Match): Promise<Match>;
  getMatches(): Promise<Match[]>;
  getMatch(id: string): Promise<Match | null>;

  // Balls
  appendBall(ball: BallEvent, updatedMatch: Match): Promise<void>;
  updateBallCommentary(matchId: string, seq: number, commentary: string): Promise<void>;
  getBallsSince(matchId: string, sinceSeq: number): Promise<BallEvent[]>;
  getBallsForInnings(matchId: string, innings: number): Promise<BallEvent[]>;
  getAllMatchBalls(matchId: string): Promise<BallEvent[]>;
  pruneBallsBefore(matchId: string, minSeqToKeep: number): Promise<void>;

  // Predictions & Leaderboard
  createPrediction(prediction: Prediction): Promise<Prediction>;
  getPrediction(
    matchId: string,
    userId: string,
    innings: number,
    over: number
  ): Promise<Prediction | null>;
  getUserPredictions(matchId: string, userId: string): Promise<Prediction[]>;
  getUnscoredPredictionsForOver(
    matchId: string,
    innings: number,
    over: number
  ): Promise<Prediction[]>;
  scorePrediction(id: string, points: number): Promise<void>;
  getLeaderboard(matchId: string): Promise<LeaderboardEntry[]>;

  // Chat
  addChatMessage(msg: ChatMessage): Promise<ChatMessage>;
  getRecentChatMessages(matchId: string, limit?: number): Promise<ChatMessage[]>;
}

export class MemoryStorage implements Storage {
  private users = new Map<string, User>();
  private usersByEmail = new Map<string, User>();
  private matches = new Map<string, Match>();
  private balls = new Map<string, BallEvent[]>();
  private predictions = new Map<string, Prediction>();
  private chat = new Map<string, ChatMessage[]>();

  async init(): Promise<void> {}
  async close(): Promise<void> {}

  async createUser(user: User): Promise<User> {
    const email = user.email.toLowerCase();
    if (this.usersByEmail.has(email)) {
      throw new Error('DUPLICATE_EMAIL');
    }
    const stored = { ...user, email };
    this.users.set(stored.id, stored);
    this.usersByEmail.set(email, stored);
    return stored;
  }

  async getUserByEmail(email: string): Promise<User | null> {
    return this.usersByEmail.get(email.toLowerCase()) ?? null;
  }

  async getUserById(id: string): Promise<User | null> {
    return this.users.get(id) ?? null;
  }

  async upsertMatch(match: Match): Promise<Match> {
    const copy = { ...match };
    this.matches.set(match.id, copy);
    return copy;
  }

  async getMatches(): Promise<Match[]> {
    return Array.from(this.matches.values());
  }

  async getMatch(id: string): Promise<Match | null> {
    return this.matches.get(id) ?? null;
  }

  async appendBall(ball: BallEvent, updatedMatch: Match): Promise<void> {
    const list = this.balls.get(ball.matchId) ?? [];
    list.push({ ...ball, score: { ...ball.score } });
    this.balls.set(ball.matchId, list);
    this.matches.set(updatedMatch.id, { ...updatedMatch });
  }

  async updateBallCommentary(
    matchId: string,
    seq: number,
    commentary: string
  ): Promise<void> {
    const list = this.balls.get(matchId);
    if (!list) return;
    const found = list.find((b) => b.seq === seq);
    if (found) found.commentary = commentary;
  }

  async getBallsSince(matchId: string, sinceSeq: number): Promise<BallEvent[]> {
    const list = this.balls.get(matchId) ?? [];
    return list
      .filter((b) => b.seq > sinceSeq)
      .sort((a, b) => a.seq - b.seq);
  }

  async getBallsForInnings(matchId: string, innings: number): Promise<BallEvent[]> {
    const list = this.balls.get(matchId) ?? [];
    return list
      .filter((b) => b.innings === innings)
      .sort((a, b) => a.seq - b.seq);
  }

  async getAllMatchBalls(matchId: string): Promise<BallEvent[]> {
    const list = this.balls.get(matchId) ?? [];
    return [...list].sort((a, b) => a.seq - b.seq);
  }

  async pruneBallsBefore(matchId: string, minSeqToKeep: number): Promise<void> {
    const list = this.balls.get(matchId);
    if (!list) return;
    this.balls.set(
      matchId,
      list.filter((b) => b.seq >= minSeqToKeep)
    );
  }

  async createPrediction(prediction: Prediction): Promise<Prediction> {
    const existing = await this.getPrediction(
      prediction.matchId,
      prediction.userId,
      prediction.innings,
      prediction.over
    );
    if (existing) {
      throw new Error('DUPLICATE_PREDICTION');
    }
    const copy = { ...prediction };
    this.predictions.set(copy.id, copy);
    return copy;
  }

  async getPrediction(
    matchId: string,
    userId: string,
    innings: number,
    over: number
  ): Promise<Prediction | null> {
    for (const p of this.predictions.values()) {
      if (
        p.matchId === matchId &&
        p.userId === userId &&
        p.innings === innings &&
        p.over === over
      ) {
        return p;
      }
    }
    return null;
  }

  async getUserPredictions(matchId: string, userId: string): Promise<Prediction[]> {
    return Array.from(this.predictions.values())
      .filter((p) => p.matchId === matchId && p.userId === userId)
      .sort((a, b) => b.innings - a.innings || b.over - a.over);
  }

  async getUnscoredPredictionsForOver(
    matchId: string,
    innings: number,
    over: number
  ): Promise<Prediction[]> {
    return Array.from(this.predictions.values()).filter(
      (p) =>
        p.matchId === matchId &&
        p.innings === innings &&
        p.over === over &&
        !p.scored
    );
  }

  async scorePrediction(id: string, points: number): Promise<void> {
    const p = this.predictions.get(id);
    if (p) {
      p.points = points;
      p.scored = true;
    }
  }

  async getLeaderboard(matchId: string): Promise<LeaderboardEntry[]> {
    const map = new Map<string, LeaderboardEntry>();
    for (const p of this.predictions.values()) {
      if (p.matchId !== matchId) continue;
      let entry = map.get(p.userId);
      if (!entry) {
        entry = {
          userId: p.userId,
          name: p.userName,
          points: 0,
          exactHits: 0,
          closeHits: 0,
          totalPredictions: 0,
        };
        map.set(p.userId, entry);
      }
      entry.totalPredictions += 1;
      if (p.scored && p.points !== null) {
        entry.points += p.points;
        if (p.points === 10) entry.exactHits += 1;
        else if (p.points === 3) entry.closeHits += 1;
      }
    }
    return Array.from(map.values()).sort(
      (a, b) =>
        b.points - a.points ||
        b.exactHits - a.exactHits ||
        a.name.localeCompare(b.name)
    );
  }

  async addChatMessage(msg: ChatMessage): Promise<ChatMessage> {
    const list = this.chat.get(msg.matchId) ?? [];
    list.push({ ...msg });
    if (list.length > 200) list.shift();
    this.chat.set(msg.matchId, list);
    return msg;
  }

  async getRecentChatMessages(matchId: string, limit = 50): Promise<ChatMessage[]> {
    const list = this.chat.get(matchId) ?? [];
    return list.slice(-limit);
  }
}

export class PostgresStorage implements Storage {
  private pool: Pool;
  private db: NodePgDatabase;

  constructor(databaseUrl: string) {
    this.pool = new Pool({ connectionString: databaseUrl });
    this.db = drizzle(this.pool);
  }

  async init(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'fan',
        password_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS matches (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        team_a TEXT NOT NULL,
        team_b TEXT NOT NULL,
        batting_team TEXT NOT NULL,
        bowling_team TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'live',
        innings INTEGER NOT NULL DEFAULT 1,
        runs INTEGER NOT NULL DEFAULT 0,
        wickets INTEGER NOT NULL DEFAULT 0,
        legal_balls INTEGER NOT NULL DEFAULT 0,
        overs TEXT NOT NULL DEFAULT '0.0',
        run_rate REAL NOT NULL DEFAULT 0,
        target INTEGER,
        current_seq INTEGER NOT NULL DEFAULT 0,
        innings_start_seq INTEGER NOT NULL DEFAULT 0,
        match_number INTEGER NOT NULL DEFAULT 1,
        max_overs INTEGER NOT NULL DEFAULT 5,
        innings_summary TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE matches ADD COLUMN IF NOT EXISTS innings_start_seq INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE matches ADD COLUMN IF NOT EXISTS match_number INTEGER NOT NULL DEFAULT 1;
      CREATE TABLE IF NOT EXISTS balls (
        id TEXT PRIMARY KEY,
        match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        innings INTEGER NOT NULL,
        over INTEGER NOT NULL,
        ball_in_over INTEGER NOT NULL,
        is_legal BOOLEAN NOT NULL,
        runs INTEGER NOT NULL,
        batter_runs INTEGER NOT NULL,
        extras INTEGER NOT NULL,
        extra_type TEXT,
        is_wicket BOOLEAN NOT NULL DEFAULT FALSE,
        wicket_type TEXT,
        batter TEXT NOT NULL,
        bowler TEXT NOT NULL,
        commentary TEXT NOT NULL,
        score_runs INTEGER NOT NULL,
        score_wickets INTEGER NOT NULL,
        score_overs TEXT NOT NULL,
        score_legal_balls INTEGER NOT NULL,
        score_run_rate REAL NOT NULL,
        timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS balls_match_seq_idx ON balls(match_id, seq);
      CREATE INDEX IF NOT EXISTS balls_match_innings_over_idx ON balls(match_id, innings, over);
      CREATE TABLE IF NOT EXISTS predictions (
        id TEXT PRIMARY KEY,
        match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        user_name TEXT NOT NULL,
        innings INTEGER NOT NULL,
        over INTEGER NOT NULL,
        bucket TEXT NOT NULL,
        points INTEGER,
        scored BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS predictions_unique_fan_over_idx
        ON predictions(match_id, user_id, innings, over);
      CREATE TABLE IF NOT EXISTS chat_messages (
        id TEXT PRIMARY KEY,
        match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        user_name TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS chat_match_created_idx ON chat_messages(match_id, created_at);
    `);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async createUser(user: User): Promise<User> {
    try {
      await this.db.insert(usersTable).values({
        id: user.id,
        email: user.email.toLowerCase(),
        name: user.name,
        role: user.role,
        passwordHash: user.passwordHash,
      });
      return { ...user, email: user.email.toLowerCase() };
    } catch (err: unknown) {
      if ((err as { code?: string })?.code === '23505') {
        throw new Error('DUPLICATE_EMAIL');
      }
      throw err;
    }
  }

  async getUserByEmail(email: string): Promise<User | null> {
    const rows = await this.db
      .select()
      .from(usersTable)
      .where(eq(usersTable.email, email.toLowerCase()))
      .limit(1);
    if (!rows[0]) return null;
    return {
      id: rows[0].id,
      email: rows[0].email,
      name: rows[0].name,
      role: rows[0].role as 'fan' | 'admin',
      passwordHash: rows[0].passwordHash,
      createdAt: rows[0].createdAt.toISOString(),
    };
  }

  async getUserById(id: string): Promise<User | null> {
    const rows = await this.db
      .select()
      .from(usersTable)
      .where(eq(usersTable.id, id))
      .limit(1);
    if (!rows[0]) return null;
    return {
      id: rows[0].id,
      email: rows[0].email,
      name: rows[0].name,
      role: rows[0].role as 'fan' | 'admin',
      passwordHash: rows[0].passwordHash,
      createdAt: rows[0].createdAt.toISOString(),
    };
  }

  private mapMatchRow(r: typeof matchesTable.$inferSelect): Match {
    return {
      id: r.id,
      title: r.title,
      teamA: r.teamA,
      teamB: r.teamB,
      battingTeam: r.battingTeam,
      bowlingTeam: r.bowlingTeam,
      status: r.status as 'live' | 'completed',
      innings: r.innings,
      runs: r.runs,
      wickets: r.wickets,
      legalBalls: r.legalBalls,
      overs: r.overs,
      runRate: r.runRate,
      target: r.target ?? null,
      currentSeq: r.currentSeq,
      inningsStartSeq: r.inningsStartSeq ?? 0,
      matchNumber: r.matchNumber ?? 1,
      maxOvers: r.maxOvers,
      inningsSummary: r.inningsSummary ? JSON.parse(r.inningsSummary) : null,
      updatedAt: r.updatedAt.toISOString(),
    };
  }

  async upsertMatch(match: Match): Promise<Match> {
    const summaryStr = match.inningsSummary
      ? JSON.stringify(match.inningsSummary)
      : null;
    await this.db
      .insert(matchesTable)
      .values({
        id: match.id,
        title: match.title,
        teamA: match.teamA,
        teamB: match.teamB,
        battingTeam: match.battingTeam,
        bowlingTeam: match.bowlingTeam,
        status: match.status,
        innings: match.innings,
        runs: match.runs,
        wickets: match.wickets,
        legalBalls: match.legalBalls,
        overs: match.overs,
        runRate: match.runRate,
        target: match.target,
        currentSeq: match.currentSeq,
        inningsStartSeq: match.inningsStartSeq,
        matchNumber: match.matchNumber,
        maxOvers: match.maxOvers,
        inningsSummary: summaryStr,
        updatedAt: new Date(match.updatedAt),
      })
      .onConflictDoUpdate({
        target: matchesTable.id,
        set: {
          battingTeam: match.battingTeam,
          bowlingTeam: match.bowlingTeam,
          status: match.status,
          innings: match.innings,
          runs: match.runs,
          wickets: match.wickets,
          legalBalls: match.legalBalls,
          overs: match.overs,
          runRate: match.runRate,
          target: match.target,
          currentSeq: match.currentSeq,
          inningsStartSeq: match.inningsStartSeq,
          matchNumber: match.matchNumber,
          inningsSummary: summaryStr,
          updatedAt: new Date(match.updatedAt),
        },
      });
    return match;
  }

  async getMatches(): Promise<Match[]> {
    const rows = await this.db.select().from(matchesTable);
    return rows.map((r) => this.mapMatchRow(r));
  }

  async getMatch(id: string): Promise<Match | null> {
    const rows = await this.db
      .select()
      .from(matchesTable)
      .where(eq(matchesTable.id, id))
      .limit(1);
    return rows[0] ? this.mapMatchRow(rows[0]) : null;
  }

  private mapBallRow(r: typeof ballsTable.$inferSelect): BallEvent {
    return {
      id: r.id,
      matchId: r.matchId,
      seq: r.seq,
      innings: r.innings,
      over: r.over,
      ballInOver: r.ballInOver,
      isLegal: r.isLegal,
      runs: r.runs,
      batterRuns: r.batterRuns,
      extras: r.extras,
      extraType: r.extraType as BallEvent['extraType'],
      isWicket: r.isWicket,
      wicketType: r.wicketType ?? null,
      batter: r.batter,
      bowler: r.bowler,
      commentary: r.commentary,
      score: {
        runs: r.scoreRuns,
        wickets: r.scoreWickets,
        overs: r.scoreOvers,
        legalBalls: r.scoreLegalBalls,
        runRate: r.scoreRunRate,
      },
      timestamp: r.timestamp.toISOString(),
    };
  }

  async appendBall(ball: BallEvent, updatedMatch: Match): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.insert(ballsTable).values({
        id: ball.id,
        matchId: ball.matchId,
        seq: ball.seq,
        innings: ball.innings,
        over: ball.over,
        ballInOver: ball.ballInOver,
        isLegal: ball.isLegal,
        runs: ball.runs,
        batterRuns: ball.batterRuns,
        extras: ball.extras,
        extraType: ball.extraType,
        isWicket: ball.isWicket,
        wicketType: ball.wicketType,
        batter: ball.batter,
        bowler: ball.bowler,
        commentary: ball.commentary,
        scoreRuns: ball.score.runs,
        scoreWickets: ball.score.wickets,
        scoreOvers: ball.score.overs,
        scoreLegalBalls: ball.score.legalBalls,
        scoreRunRate: ball.score.runRate,
        timestamp: new Date(ball.timestamp),
      });

      await tx
        .update(matchesTable)
        .set({
          battingTeam: updatedMatch.battingTeam,
          bowlingTeam: updatedMatch.bowlingTeam,
          status: updatedMatch.status,
          innings: updatedMatch.innings,
          runs: updatedMatch.runs,
          wickets: updatedMatch.wickets,
          legalBalls: updatedMatch.legalBalls,
          overs: updatedMatch.overs,
          runRate: updatedMatch.runRate,
          target: updatedMatch.target,
          currentSeq: updatedMatch.currentSeq,
          inningsStartSeq: updatedMatch.inningsStartSeq,
          matchNumber: updatedMatch.matchNumber,
          inningsSummary: updatedMatch.inningsSummary
            ? JSON.stringify(updatedMatch.inningsSummary)
            : null,
          updatedAt: new Date(updatedMatch.updatedAt),
        })
        .where(eq(matchesTable.id, updatedMatch.id));
    });
  }

  async updateBallCommentary(
    matchId: string,
    seq: number,
    commentary: string
  ): Promise<void> {
    await this.db
      .update(ballsTable)
      .set({ commentary })
      .where(and(eq(ballsTable.matchId, matchId), eq(ballsTable.seq, seq)));
  }

  async getBallsSince(matchId: string, sinceSeq: number): Promise<BallEvent[]> {
    const rows = await this.db
      .select()
      .from(ballsTable)
      .where(and(eq(ballsTable.matchId, matchId), gt(ballsTable.seq, sinceSeq)))
      .orderBy(asc(ballsTable.seq));
    return rows.map((r) => this.mapBallRow(r));
  }

  async getBallsForInnings(matchId: string, innings: number): Promise<BallEvent[]> {
    const rows = await this.db
      .select()
      .from(ballsTable)
      .where(
        and(eq(ballsTable.matchId, matchId), eq(ballsTable.innings, innings))
      )
      .orderBy(asc(ballsTable.seq));
    return rows.map((r) => this.mapBallRow(r));
  }

  async getAllMatchBalls(matchId: string): Promise<BallEvent[]> {
    const rows = await this.db
      .select()
      .from(ballsTable)
      .where(eq(ballsTable.matchId, matchId))
      .orderBy(asc(ballsTable.seq));
    return rows.map((r) => this.mapBallRow(r));
  }

  async pruneBallsBefore(matchId: string, minSeqToKeep: number): Promise<void> {
    await this.db
      .delete(ballsTable)
      .where(
        and(eq(ballsTable.matchId, matchId), lt(ballsTable.seq, minSeqToKeep))
      );
  }

  private mapPredictionRow(r: typeof predictionsTable.$inferSelect): Prediction {
    return {
      id: r.id,
      matchId: r.matchId,
      userId: r.userId,
      userName: r.userName,
      innings: r.innings,
      over: r.over,
      bucket: r.bucket as PredictionBucket,
      points: r.points ?? null,
      scored: r.scored,
      createdAt: r.createdAt.toISOString(),
    };
  }

  async createPrediction(prediction: Prediction): Promise<Prediction> {
    try {
      await this.db.insert(predictionsTable).values({
        id: prediction.id,
        matchId: prediction.matchId,
        userId: prediction.userId,
        userName: prediction.userName,
        innings: prediction.innings,
        over: prediction.over,
        bucket: prediction.bucket,
        points: prediction.points,
        scored: prediction.scored,
      });
      return prediction;
    } catch (err: unknown) {
      if ((err as { code?: string })?.code === '23505') {
        throw new Error('DUPLICATE_PREDICTION');
      }
      throw err;
    }
  }

  async getPrediction(
    matchId: string,
    userId: string,
    innings: number,
    over: number
  ): Promise<Prediction | null> {
    const rows = await this.db
      .select()
      .from(predictionsTable)
      .where(
        and(
          eq(predictionsTable.matchId, matchId),
          eq(predictionsTable.userId, userId),
          eq(predictionsTable.innings, innings),
          eq(predictionsTable.over, over)
        )
      )
      .limit(1);
    return rows[0] ? this.mapPredictionRow(rows[0]) : null;
  }

  async getUserPredictions(matchId: string, userId: string): Promise<Prediction[]> {
    const rows = await this.db
      .select()
      .from(predictionsTable)
      .where(
        and(
          eq(predictionsTable.matchId, matchId),
          eq(predictionsTable.userId, userId)
        )
      )
      .orderBy(desc(predictionsTable.innings), desc(predictionsTable.over));
    return rows.map((r) => this.mapPredictionRow(r));
  }

  async getUnscoredPredictionsForOver(
    matchId: string,
    innings: number,
    over: number
  ): Promise<Prediction[]> {
    const rows = await this.db
      .select()
      .from(predictionsTable)
      .where(
        and(
          eq(predictionsTable.matchId, matchId),
          eq(predictionsTable.innings, innings),
          eq(predictionsTable.over, over),
          eq(predictionsTable.scored, false)
        )
      );
    return rows.map((r) => this.mapPredictionRow(r));
  }

  async scorePrediction(id: string, points: number): Promise<void> {
    await this.db
      .update(predictionsTable)
      .set({ points, scored: true })
      .where(eq(predictionsTable.id, id));
  }

  async getLeaderboard(matchId: string): Promise<LeaderboardEntry[]> {
    const rows = await this.db
      .select({
        userId: predictionsTable.userId,
        name: sql<string>`MAX(${predictionsTable.userName})`,
        points: sql<number>`COALESCE(SUM(${predictionsTable.points}), 0)::int`,
        exactHits: sql<number>`COUNT(*) FILTER (WHERE ${predictionsTable.points} = 10)::int`,
        closeHits: sql<number>`COUNT(*) FILTER (WHERE ${predictionsTable.points} = 3)::int`,
        totalPredictions: sql<number>`COUNT(*)::int`,
      })
      .from(predictionsTable)
      .where(eq(predictionsTable.matchId, matchId))
      .groupBy(predictionsTable.userId)
      .orderBy(
        sql`COALESCE(SUM(${predictionsTable.points}), 0) DESC`,
        sql`COUNT(*) FILTER (WHERE ${predictionsTable.points} = 10) DESC`
      );
    return rows;
  }

  async addChatMessage(msg: ChatMessage): Promise<ChatMessage> {
    await this.db.insert(chatMessagesTable).values({
      id: msg.id,
      matchId: msg.matchId,
      userId: msg.userId,
      userName: msg.userName,
      text: msg.text,
      createdAt: new Date(msg.createdAt),
    });
    return msg;
  }

  async getRecentChatMessages(matchId: string, limit = 50): Promise<ChatMessage[]> {
    const rows = await this.db
      .select()
      .from(chatMessagesTable)
      .where(eq(chatMessagesTable.matchId, matchId))
      .orderBy(desc(chatMessagesTable.createdAt))
      .limit(limit);
    return rows
      .reverse()
      .map((r) => ({
        id: r.id,
        matchId: r.matchId,
        userId: r.userId,
        userName: r.userName,
        text: r.text,
        createdAt: r.createdAt.toISOString(),
      }));
  }
}
