import {
  BallEvent,
  ChatMessage,
  LeaderboardEntry,
  Match,
  MatchAnalytics,
  Prediction,
  PredictionBucket,
  User,
} from './types';

const DEFAULT_PROD_API = 'https://krikbuzz-live-9r5a.onrender.com';

const isLocalHost =
  typeof window !== 'undefined' &&
  (window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1');

export const API_BASE = (
  process.env.NEXT_PUBLIC_API_URL ||
  (isLocalHost ? 'http://localhost:4000' : DEFAULT_PROD_API)
).replace(/\/+$/, '');

export const WS_BASE = (
  process.env.NEXT_PUBLIC_WS_URL || API_BASE.replace(/^http/, 'ws')
).replace(/\/+$/, '');

async function apiFetch<T>(
  path: string,
  options: RequestInit = {},
  token?: string | null
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> | undefined),
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`) as Error & {
      status?: number;
      reason?: string;
    };
    err.status = res.status;
    err.reason = data.reason;
    throw err;
  }
  return data as T;
}

export const api = {
  signup: (email: string, password: string, name: string) =>
    apiFetch<{ token: string; user: User }>('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify({ email, password, name }),
    }),

  login: (email: string, password: string) =>
    apiFetch<{ token: string; user: User }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),

  getMatches: () => apiFetch<{ matches: Match[] }>('/api/matches'),

  getMatchDetail: (id: string) =>
    apiFetch<{ match: Match; analytics: MatchAnalytics }>(`/api/matches/${id}`),

  getBallsSince: (id: string, since: number) =>
    apiFetch<{ balls: BallEvent[] }>(`/api/matches/${id}/balls?since=${since}`),

  submitPrediction: (
    id: string,
    innings: number,
    over: number,
    bucket: PredictionBucket,
    token: string
  ) =>
    apiFetch<{ prediction: Prediction }>(
      `/api/matches/${id}/predictions`,
      {
        method: 'POST',
        body: JSON.stringify({ innings, over, bucket }),
      },
      token
    ),

  getMyPredictions: (id: string, token: string) =>
    apiFetch<{ predictions: Prediction[] }>(
      `/api/matches/${id}/predictions/me`,
      {},
      token
    ),

  getLeaderboard: (id: string) =>
    apiFetch<{ leaderboard: LeaderboardEntry[] }>(`/api/matches/${id}/leaderboard`),

  getChat: (id: string) =>
    apiFetch<{ messages: ChatMessage[] }>(`/api/matches/${id}/chat`),

  sendChat: (id: string, text: string, token: string) =>
    apiFetch<{ message: ChatMessage }>(
      `/api/matches/${id}/chat`,
      {
        method: 'POST',
        body: JSON.stringify({ text }),
      },
      token
    ),

  askMatch: (id: string, question: string) =>
    apiFetch<{
      answer: string;
      groundedAt?: { matchNumber: number; seq: number };
    }>(`/api/matches/${id}/ask`, {
      method: 'POST',
      body: JSON.stringify({ question }),
    }),

  simulateBall: (id: string, token: string) =>
    apiFetch<{ ball: BallEvent }>(
      `/api/matches/${id}/simulate`,
      { method: 'POST', body: JSON.stringify({}) },
      token
    ),
};
