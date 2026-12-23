export type UserRole = 'fan' | 'admin';

export type PredictionBucket = '0-5' | '6-10' | '11+';

export type ExtraType = 'wide' | 'noball' | 'bye' | 'legbye' | null;

export interface User {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  passwordHash: string;
  createdAt: string;
}

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
}

export interface ScoreSnapshot {
  runs: number;
  wickets: number;
  overs: string;
  legalBalls: number;
  runRate: number;
}

export interface Match {
  id: string;
  title: string;
  teamA: string;
  teamB: string;
  battingTeam: string;
  bowlingTeam: string;
  status: 'live' | 'completed';
  innings: number;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  target: number | null;
  currentSeq: number;
  inningsStartSeq: number;
  matchNumber: number;
  maxOvers: number;
  inningsSummary: string[] | null;
  updatedAt: string;
}

export interface BallEvent {
  id: string;
  matchId: string;
  seq: number;
  innings: number;
  over: number; // 1-indexed over number
  ballInOver: number; // 1..6 for legal balls, or current ball count
  isLegal: boolean;
  runs: number; // total runs on this delivery (batter + extras)
  batterRuns: number;
  extras: number;
  extraType: ExtraType;
  isWicket: boolean;
  wicketType: string | null;
  isFreeHit?: boolean;
  batter: string;
  bowler: string;
  commentary: string;
  score: ScoreSnapshot;
  timestamp: string;
}

export interface Prediction {
  id: string;
  matchId: string;
  userId: string;
  userName: string;
  innings: number;
  over: number;
  bucket: PredictionBucket;
  points: number | null;
  scored: boolean;
  createdAt: string;
}

export interface LeaderboardEntry {
  userId: string;
  name: string;
  points: number;
  exactHits: number;
  closeHits: number;
  totalPredictions: number;
}

export interface ChatMessage {
  id: string;
  matchId: string;
  userId: string;
  userName: string;
  text: string;
  createdAt: string;
}

export interface MatchAnalytics {
  match: Match;
  batters: Array<{
    name: string;
    runs: number;
    balls: number;
    fours: number;
    sixes: number;
    out: boolean;
    strikeRate: number;
  }>;
  bowlers: Array<{
    name: string;
    legalBalls: number;
    overs: string;
    runsConceded: number;
    wickets: number;
    economy: number;
  }>;
  topScorer: { name: string; runs: number; balls: number } | null;
  topWicketTaker: { name: string; wickets: number; runsConceded: number } | null;
  activeBatters: Array<{ name: string; runs: number; balls: number; onStrike: boolean }>;
  currentBowler: { name: string; overs: string; runsConceded: number; wickets: number } | null;
  extrasTotal: number;
  recentBalls: BallEvent[];
}
