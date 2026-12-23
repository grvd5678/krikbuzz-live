import {
  pgTable,
  text,
  integer,
  boolean,
  timestamp,
  real,
  uniqueIndex,
  index,
} from 'drizzle-orm/pg-core';

export const usersTable = pgTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  role: text('role').notNull().default('fan'),
  passwordHash: text('password_hash').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const matchesTable = pgTable('matches', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  teamA: text('team_a').notNull(),
  teamB: text('team_b').notNull(),
  battingTeam: text('batting_team').notNull(),
  bowlingTeam: text('bowling_team').notNull(),
  status: text('status').notNull().default('live'),
  innings: integer('innings').notNull().default(1),
  runs: integer('runs').notNull().default(0),
  wickets: integer('wickets').notNull().default(0),
  legalBalls: integer('legal_balls').notNull().default(0),
  overs: text('overs').notNull().default('0.0'),
  runRate: real('run_rate').notNull().default(0),
  target: integer('target'),
  currentSeq: integer('current_seq').notNull().default(0),
  inningsStartSeq: integer('innings_start_seq').notNull().default(0),
  matchNumber: integer('match_number').notNull().default(1),
  maxOvers: integer('max_overs').notNull().default(5),
  inningsSummary: text('innings_summary'), // JSON stringified string[]
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const ballsTable = pgTable(
  'balls',
  {
    id: text('id').primaryKey(),
    matchId: text('match_id')
      .notNull()
      .references(() => matchesTable.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    innings: integer('innings').notNull(),
    over: integer('over').notNull(),
    ballInOver: integer('ball_in_over').notNull(),
    isLegal: boolean('is_legal').notNull(),
    runs: integer('runs').notNull(),
    batterRuns: integer('batter_runs').notNull(),
    extras: integer('extras').notNull(),
    extraType: text('extra_type'),
    isWicket: boolean('is_wicket').notNull().default(false),
    wicketType: text('wicket_type'),
    batter: text('batter').notNull(),
    bowler: text('bowler').notNull(),
    commentary: text('commentary').notNull(),
    scoreRuns: integer('score_runs').notNull(),
    scoreWickets: integer('score_wickets').notNull(),
    scoreOvers: text('score_overs').notNull(),
    scoreLegalBalls: integer('score_legal_balls').notNull(),
    scoreRunRate: real('score_run_rate').notNull(),
    timestamp: timestamp('timestamp', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('balls_match_seq_idx').on(t.matchId, t.seq),
    index('balls_match_innings_over_idx').on(t.matchId, t.innings, t.over),
  ]
);

export const predictionsTable = pgTable(
  'predictions',
  {
    id: text('id').primaryKey(),
    matchId: text('match_id')
      .notNull()
      .references(() => matchesTable.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => usersTable.id, { onDelete: 'cascade' }),
    userName: text('user_name').notNull(),
    innings: integer('innings').notNull(),
    over: integer('over').notNull(),
    bucket: text('bucket').notNull(),
    points: integer('points'),
    scored: boolean('scored').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('predictions_unique_fan_over_idx').on(
      t.matchId,
      t.userId,
      t.innings,
      t.over
    ),
  ]
);

export const chatMessagesTable = pgTable(
  'chat_messages',
  {
    id: text('id').primaryKey(),
    matchId: text('match_id')
      .notNull()
      .references(() => matchesTable.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => usersTable.id, { onDelete: 'cascade' }),
    userName: text('user_name').notNull(),
    text: text('text').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('chat_match_created_idx').on(t.matchId, t.createdAt)]
);
