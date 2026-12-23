'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Bell,
  BellOff,
  Bot,
  MessageSquare,
  Mic,
  MicOff,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  Trophy,
  User as UserIcon,
  Wifi,
  WifiOff,
  Zap,
} from 'lucide-react';
import { api, WS_BASE } from '@/lib/api';
import {
  BallEvent,
  ChatMessage,
  LeaderboardEntry,
  Match,
  MatchAnalytics,
  Prediction,
  PredictionBucket,
  User,
} from '@/lib/types';

type TabKey = 'feed' | 'predict' | 'chat' | 'ask';

const MATCH_ID = 'demo';

export default function KrikbuzzLivePage() {
  // Auth state
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('login');
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authName, setAuthName] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [authLoading, setAuthLoading] = useState(false);

  // Match & Live WS state
  const [match, setMatch] = useState<Match | null>(null);
  const [analytics, setAnalytics] = useState<MatchAnalytics | null>(null);
  const [balls, setBalls] = useState<BallEvent[]>([]);
  const [wsStatus, setWsStatus] = useState<'connecting' | 'connected' | 'offline'>('connecting');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [inningsHighlights, setInningsHighlights] = useState<{
    innings: number;
    highlights: string[];
  } | null>(null);

  // UI tabs & Bonus states
  const [activeTab, setActiveTab] = useState<TabKey>('feed');
  const [notificationsEnabled, setNotificationsEnabled] = useState(false);
  const [showPreviousMatch, setShowPreviousMatch] = useState(false);

  // Predictions & Leaderboard
  const [myPredictions, setMyPredictions] = useState<Prediction[]>([]);
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [predStatus, setPredStatus] = useState<string | null>(null);
  const [predError, setPredError] = useState<string | null>(null);
  const [predSubmitting, setPredSubmitting] = useState(false);

  // Chat
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState('');
  const [chatError, setChatError] = useState<string | null>(null);
  const [chatSending, setChatSending] = useState(false);

  // Ask AI + Voice
  const [askInput, setAskInput] = useState('');
  const [askHistory, setAskHistory] = useState<
    Array<{ q: string; a: string; matchNumber?: number; seq?: number }>
  >([]);
  const [askLoading, setAskLoading] = useState(false);
  const [isListening, setIsListening] = useState(false);

  const lastSeqRef = useRef<number>(0);
  const wsRef = useRef<WebSocket | null>(null);
  const notificationsRef = useRef(false);

  useEffect(() => {
    notificationsRef.current = notificationsEnabled;
  }, [notificationsEnabled]);

  // Register Service Worker for Offline PWA Scorecard
  useEffect(() => {
    if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
    const savedToken = localStorage.getItem('kb_token');
    const savedUser = localStorage.getItem('kb_user');
    if (savedToken && savedUser) {
      try {
        setToken(savedToken);
        setUser(JSON.parse(savedUser));
      } catch {
        localStorage.removeItem('kb_token');
        localStorage.removeItem('kb_user');
      }
    }
  }, []);

  const refreshDetail = useCallback(async () => {
    try {
      const [detail, lb, chat] = await Promise.all([
        api.getMatchDetail(MATCH_ID),
        api.getLeaderboard(MATCH_ID),
        api.getChat(MATCH_ID),
      ]);
      setMatch(detail.match);
      setAnalytics(detail.analytics);
      if (detail.match.inningsSummary && detail.match.inningsSummary.length > 0) {
        setInningsHighlights({
          innings: detail.match.innings === 2 ? 1 : detail.match.innings,
          highlights: detail.match.inningsSummary,
        });
      }
      setLeaderboard(lb.leaderboard);
      setChatMessages(chat.messages);
      localStorage.setItem('kb_offline_scorecard', JSON.stringify(detail));
      setLoadError(null);
    } catch (err) {
      // Offline PWA fallback from localStorage
      const cached = localStorage.getItem('kb_offline_scorecard');
      if (cached) {
        const parsed = JSON.parse(cached) as { match: Match; analytics: MatchAnalytics };
        setMatch(parsed.match);
        setAnalytics(parsed.analytics);
      } else {
        setLoadError((err as Error).message || 'Failed to load match');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshDetail();
  }, [refreshDetail]);

  useEffect(() => {
    if (!token) {
      setMyPredictions([]);
      return;
    }
    api
      .getMyPredictions(MATCH_ID, token)
      .then((res) => setMyPredictions(res.predictions))
      .catch(() => {});
  }, [token]);

  // Native WebSocket connection with automatic reconnect + since=<lastSeq> replay
  useEffect(() => {
    let cancelled = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const connect = () => {
      if (cancelled) return;
      setWsStatus('connecting');
      const ws = new WebSocket(
        `${WS_BASE}/ws?matchId=${MATCH_ID}&since=${lastSeqRef.current}`
      );
      wsRef.current = ws;

      ws.onopen = () => {
        attempt = 0;
        setWsStatus('connected');
      };

      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          if (msg.type === 'ball') {
            const ball = msg as BallEvent;
            if (ball.seq <= lastSeqRef.current) return;
            lastSeqRef.current = ball.seq;

            setBalls((prev) => {
              const next = [ball, ...prev].slice(0, 60);
              return next;
            });

            setMatch((prev) =>
              prev
                ? {
                    ...prev,
                    innings: ball.innings,
                    runs: ball.score.runs,
                    wickets: ball.score.wickets,
                    overs: ball.score.overs,
                    legalBalls: ball.score.legalBalls,
                    runRate: ball.score.runRate,
                    currentSeq: ball.seq,
                  }
                : prev
            );

            // Refresh batter/bowler analytics periodically or on wicket
            if (ball.isWicket || ball.seq % 3 === 0) {
              void api
                .getMatchDetail(MATCH_ID)
                .then((d) => {
                  setMatch(d.match);
                  setAnalytics(d.analytics);
                  localStorage.setItem('kb_offline_scorecard', JSON.stringify(d));
                })
                .catch(() => {});
            }

            // Bonus: Wicket Push Notification
            if (
              ball.isWicket &&
              notificationsRef.current &&
              typeof Notification !== 'undefined' &&
              Notification.permission === 'granted'
            ) {
              new Notification('WICKET! Krikbuzz Live', {
                body: `${ball.batter} is OUT (${ball.wicketType || 'out'}) off ${ball.bowler}! Score: ${ball.score.runs}/${ball.score.wickets}`,
                icon: '/icon.svg',
              });
            }
          } else if (msg.type === 'commentary') {
            setBalls((prev) =>
              prev.map((b) =>
                b.seq === msg.seq ? { ...b, commentary: msg.commentary } : b
              )
            );
          } else if (msg.type === 'chat') {
            setChatMessages((prev) => {
              const exists = prev.some((m) => m.id === msg.message.id);
              return exists ? prev : [...prev.slice(-49), msg.message];
            });
          } else if (msg.type === 'leaderboard') {
            setLeaderboard(msg.leaderboard);
            if (token) {
              void api
                .getMyPredictions(MATCH_ID, token)
                .then((r) => setMyPredictions(r.predictions))
                .catch(() => {});
            }
          } else if (msg.type === 'innings_summary') {
            setInningsHighlights({
              innings: msg.innings,
              highlights: msg.highlights,
            });
          }
        } catch {
          // ignore malformed event
        }
      };

      ws.onclose = () => {
        if (cancelled) return;
        setWsStatus('offline');
        const delay = Math.min(1000 * Math.pow(1.5, attempt), 8000);
        attempt += 1;
        reconnectTimer = setTimeout(connect, delay);
      };

      ws.onerror = () => {
        ws.close();
      };
    };

    connect();

    return () => {
      cancelled = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
  }, [token]);

  const toggleNotifications = async () => {
    if (typeof Notification === 'undefined') return;
    if (notificationsEnabled) {
      setNotificationsEnabled(false);
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm === 'granted') {
      setNotificationsEnabled(true);
    }
  };

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthLoading(true);
    try {
      const res =
        authMode === 'login'
          ? await api.login(authEmail, authPassword)
          : await api.signup(authEmail, authPassword, authName);
      setToken(res.token);
      setUser(res.user);
      localStorage.setItem('kb_token', res.token);
      localStorage.setItem('kb_user', JSON.stringify(res.user));
      setAuthModalOpen(false);
      setAuthPassword('');
    } catch (err) {
      setAuthError((err as Error).message);
    } finally {
      setAuthLoading(false);
    }
  };

  const handleLogout = () => {
    setToken(null);
    setUser(null);
    localStorage.removeItem('kb_token');
    localStorage.removeItem('kb_user');
  };

  // Next predictable over in current innings
  const nextPredictableOver = useMemo(() => {
    if (!match) return 1;
    const currentOverStarted =
      balls.find((b) => b.innings === match.innings)?.over ??
      (match.legalBalls === 0 ? 0 : Math.floor((match.legalBalls - 1) / 6) + 1);
    const candidate = currentOverStarted + 1;
    return candidate <= match.maxOvers ? candidate : 1;
  }, [match, balls]);

  const handlePredict = async (bucket: PredictionBucket) => {
    if (!token || !match) {
      setAuthModalOpen(true);
      return;
    }
    setPredError(null);
    setPredStatus(null);
    setPredSubmitting(true);
    try {
      const res = await api.submitPrediction(
        MATCH_ID,
        match.innings,
        nextPredictableOver,
        bucket,
        token
      );
      setMyPredictions((prev) => [res.prediction, ...prev]);
      setPredStatus(
        `Locked in ${bucket} runs for Innings ${match.innings}, Over ${nextPredictableOver}!`
      );
    } catch (err) {
      setPredError((err as Error).message);
    } finally {
      setPredSubmitting(false);
    }
  };

  const handleSendChat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token) {
      setAuthModalOpen(true);
      return;
    }
    if (!chatInput.trim()) return;
    setChatError(null);
    setChatSending(true);
    try {
      await api.sendChat(MATCH_ID, chatInput.trim(), token);
      setChatInput('');
    } catch (err) {
      const apiErr = err as Error & { status?: number; reason?: string };
      if (apiErr.status === 422) {
        setChatError(`Blocked by AI Moderation: ${apiErr.reason || apiErr.message}`);
      } else {
        setChatError(apiErr.message);
      }
    } finally {
      setChatSending(false);
    }
  };

  const submitQuestion = async (qText: string) => {
    const trimmed = qText.trim();
    if (!trimmed) return;
    setAskLoading(true);
    try {
      const res = await api.askMatch(MATCH_ID, trimmed);
      setAskHistory((prev) => [
        {
          q: trimmed,
          a: res.answer,
          matchNumber: res.groundedAt?.matchNumber,
          seq: res.groundedAt?.seq,
        },
        ...prev,
      ]);
      setAskInput('');
    } catch (err) {
      setAskHistory((prev) => [
        { q: trimmed, a: `Error: ${(err as Error).message}` },
        ...prev,
      ]);
    } finally {
      setAskLoading(false);
    }
  };

  const handleVoiceAsk = () => {
    const w = window as unknown as {
      SpeechRecognition?: new () => {
        lang: string;
        interimResults: boolean;
        onresult: (e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
        onerror: () => void;
        onend: () => void;
        start: () => void;
      };
      webkitSpeechRecognition?: new () => {
        lang: string;
        interimResults: boolean;
        onresult: (e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
        onerror: () => void;
        onend: () => void;
        start: () => void;
      };
    };
    const SpeechRec = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!SpeechRec) {
      setAskHistory((prev) => [
        { q: 'Voice Input', a: 'Speech recognition is not supported in this browser.' },
        ...prev,
      ]);
      return;
    }
    const rec = new SpeechRec();
    rec.lang = 'en-IN';
    rec.interimResults = false;
    setIsListening(true);
    rec.onresult = (event) => {
      const transcript = event.results[0][0].transcript;
      setAskInput(transcript);
      void submitQuestion(transcript);
    };
    rec.onerror = () => {
      setIsListening(false);
      setAskHistory((prev) => [
        {
          q: 'Voice Input',
          a: 'Microphone permission was denied or speech recognition is unavailable.',
        },
        ...prev,
      ]);
    };
    rec.onend = () => setIsListening(false);
    try {
      rec.start();
    } catch {
      setIsListening(false);
    }
  };

  const currentOverBalls = useMemo(() => {
    if (!match || balls.length === 0) return [];
    const startSeq = match.inningsStartSeq ?? 0;
    const currentInningsBalls = balls.filter(
      (b) => b.innings === match.innings && b.seq > startSeq
    );
    if (currentInningsBalls.length === 0) return [];
    const latestOver = currentInningsBalls[0].over;
    return currentInningsBalls
      .filter((b) => b.over === latestOver)
      .slice()
      .reverse();
  }, [balls, match]);

  const chaseStats = useMemo(() => {
    if (!match || match.innings !== 2 || match.target === null) return null;
    const runsNeeded = Math.max(0, match.target - match.runs);
    const ballsRemaining = Math.max(0, match.maxOvers * 6 - match.legalBalls);
    const rrr =
      ballsRemaining > 0 ? ((runsNeeded * 6) / ballsRemaining).toFixed(2) : '0.00';
    return { runsNeeded, ballsRemaining, rrr };
  }, [match]);

  // Split balls into current match vs previous demo match loop
  const { currentMatchBalls, previousMatchBalls } = useMemo(() => {
    const boundaryIdx = balls.findIndex(
      (b, i) => i > 0 && balls[i - 1].innings === 1 && b.innings === 2
    );
    if (boundaryIdx === -1) {
      return { currentMatchBalls: balls, previousMatchBalls: [] as BallEvent[] };
    }
    return {
      currentMatchBalls: balls.slice(0, boundaryIdx),
      previousMatchBalls: balls.slice(boundaryIdx),
    };
  }, [balls]);

  return (
    <div className="mx-auto flex min-h-screen max-w-5xl flex-col px-3 pb-20 pt-3 sm:px-6 sm:pb-8">
      {/* Top Navbar */}
      <header className="mb-4 flex items-center justify-between gap-2 rounded-2xl border border-slate-800 bg-slate-900/80 px-4 py-3 backdrop-blur">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
            <Activity className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-base font-bold tracking-tight text-white sm:text-lg">
              Krikbuzz <span className="text-emerald-400">Live</span>
            </h1>
            <div className="flex items-center gap-1.5 text-xs">
              {wsStatus === 'connected' ? (
                <span className="inline-flex items-center gap-1 text-emerald-400">
                  <Wifi className="h-3 w-3" /> Live
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-amber-400">
                  <WifiOff className="h-3 w-3" /> {wsStatus === 'connecting' ? 'Syncing...' : 'Reconnecting'}
                </span>
              )}
              <span className="text-slate-600">•</span>
              <span
                title="Monotonic event sequence for gap-free reconnect replay"
                className="cursor-help text-slate-400 underline decoration-slate-700 decoration-dotted underline-offset-2"
              >
                seq #{lastSeqRef.current}
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={toggleNotifications}
            aria-label="Toggle wicket push notifications"
            title="Wicket Push Notifications"
            className={`rounded-xl border px-2.5 py-2 text-xs font-medium transition ${
              notificationsEnabled
                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                : 'border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700'
            }`}
          >
            {notificationsEnabled ? <Bell className="h-4 w-4" /> : <BellOff className="h-4 w-4" />}
          </button>

          {user?.role === 'admin' && token && (
            <button
              type="button"
              onClick={() => void api.simulateBall(MATCH_ID, token)}
              className="inline-flex items-center gap-1 rounded-xl bg-amber-500 px-3 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400"
            >
              <Zap className="h-3.5 w-3.5" /> Sim Ball
            </button>
          )}

          {user ? (
            <div className="flex items-center gap-2">
              <span className="hidden rounded-lg bg-slate-800 px-2.5 py-1.5 text-xs text-slate-200 sm:inline">
                {user.name} ({user.role})
              </span>
              <button
                type="button"
                onClick={handleLogout}
                className="rounded-xl border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                Logout
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setAuthModalOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
            >
              <UserIcon className="h-3.5 w-3.5" /> Sign In
            </button>
          )}
        </div>
      </header>

      {/* Scoreboard Hero */}
      {loading ? (
        <div className="mb-4 animate-pulse rounded-2xl border border-slate-800 bg-slate-900 p-6">
          <div className="h-5 w-48 rounded bg-slate-800" />
          <div className="mt-4 h-10 w-36 rounded bg-slate-800" />
        </div>
      ) : loadError && !match ? (
        <div className="mb-4 flex items-center justify-between rounded-2xl border border-rose-500/40 bg-rose-950/30 p-4 text-sm text-rose-200">
          <span>{loadError}</span>
          <button
            type="button"
            onClick={() => void refreshDetail()}
            className="inline-flex items-center gap-1 rounded-lg bg-rose-500/20 px-3 py-1.5 text-xs font-medium hover:bg-rose-500/30"
          >
            <RefreshCw className="h-3.5 w-3.5" /> Retry
          </button>
        </div>
      ) : match ? (
        <section
          aria-live="polite"
          aria-label="Live Scoreboard"
          className="mb-4 rounded-2xl border border-slate-800 bg-gradient-to-br from-slate-900 via-slate-900 to-emerald-950/30 p-4 shadow-lg sm:p-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-emerald-400">
              {match.title} • Innings {match.innings}
            </span>
            <span className="rounded-full bg-rose-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-rose-400">
              ● LIVE
            </span>
          </div>

          <div className="mt-3 flex flex-wrap items-baseline justify-between gap-4">
            <div>
              <div className="flex items-baseline gap-3">
                <span className="text-xl font-bold text-slate-200">{match.battingTeam}</span>
                <span className="text-4xl font-extrabold tracking-tight text-white">
                  {match.runs}/{match.wickets}
                </span>
                <span className="text-base font-medium text-slate-400">
                  ({match.overs} / {match.maxOvers} ov)
                </span>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-slate-400">
                <span>CRR: <strong className="text-slate-200">{match.runRate.toFixed(2)}</strong></span>
                {chaseStats && (
                  <>
                    <span>
                      RRR: <strong className="text-amber-300">{chaseStats.rrr}</strong>
                    </span>
                    <span>
                      Target: <strong className="text-amber-300">{match.target}</strong> ({chaseStats.runsNeeded} needed off {chaseStats.ballsRemaining} balls)
                    </span>
                  </>
                )}
                {analytics?.activeBatters && analytics.activeBatters.length > 0 ? (
                  <span>
                    Batters:{' '}
                    <strong className="text-slate-200">
                      {analytics.activeBatters
                        .map((ab) => `${ab.name}${ab.onStrike ? '*' : ''} ${ab.runs}(${ab.balls})`)
                        .join(' · ')}
                    </strong>
                  </span>
                ) : (
                  analytics?.topScorer && (
                    <span>
                      Top: <strong className="text-slate-200">{analytics.topScorer.name}</strong>{' '}
                      {analytics.topScorer.runs}({analytics.topScorer.balls})
                    </span>
                  )
                )}
                {analytics?.currentBowler && (
                  <span>
                    Bowler:{' '}
                    <strong className="text-slate-200">
                      {analytics.currentBowler.name}
                    </strong>{' '}
                    ({analytics.currentBowler.wickets}/{analytics.currentBowler.runsConceded},{' '}
                    {analytics.currentBowler.overs} ov)
                  </span>
                )}
              </div>
            </div>

            {/* Current Over Strip */}
            <div className="flex flex-wrap items-center gap-1.5" aria-label="Current over deliveries">
              {currentOverBalls.length > 0 && (
                <span className="mr-1 text-xs font-semibold text-slate-400">
                  Over {currentOverBalls[0].over}:
                </span>
              )}
              {currentOverBalls.map((b) => (
                <span
                  key={b.seq}
                  className={`flex h-8 w-8 items-center justify-center rounded-full text-xs font-bold ${
                    b.isWicket
                      ? 'bg-rose-500 text-white'
                      : b.extraType
                      ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40'
                      : b.batterRuns === 6
                      ? 'bg-purple-500 text-white'
                      : b.batterRuns === 4
                      ? 'bg-emerald-500 text-slate-950'
                      : 'border border-slate-700 bg-slate-800 text-slate-200'
                  }`}
                >
                  {b.isWicket ? 'W' : b.extraType ? `${b.runs}${b.extraType[0].toUpperCase()}` : b.runs}
                </span>
              ))}
            </div>
          </div>

          {/* G2: Innings Summary Highlights */}
          {inningsHighlights && (
            <div className="mt-4 rounded-xl border border-emerald-500/30 bg-emerald-950/30 p-3">
              <div className="mb-1 flex items-center gap-1.5 text-xs font-semibold text-emerald-300">
                <Sparkles className="h-3.5 w-3.5" /> Innings {inningsHighlights.innings} AI Summary
              </div>
              <ul className="space-y-1 text-xs text-slate-200">
                {inningsHighlights.highlights.map((h, i) => (
                  <li key={i}>• {h}</li>
                ))}
              </ul>
            </div>
          )}
        </section>
      ) : null}

      {/* Navigation Tabs */}
      <nav
        role="tablist"
        aria-label="Match sections"
        className="mb-4 grid grid-cols-4 gap-1.5 rounded-2xl border border-slate-800 bg-slate-900 p-1.5"
      >
        {(
          [
            { key: 'feed', label: 'Live Feed', icon: Activity },
            { key: 'predict', label: 'Predict', icon: Trophy },
            { key: 'chat', label: 'Fan Chat', icon: MessageSquare },
            { key: 'ask', label: 'Ask AI', icon: Bot },
          ] as const
        ).map(({ key, label, icon: Icon }) => (
          <button
            key={key}
            role="tab"
            aria-selected={activeTab === key}
            type="button"
            onClick={() => setActiveTab(key)}
            className={`flex items-center justify-center gap-1.5 rounded-xl py-2.5 text-xs font-semibold transition sm:text-sm ${
              activeTab === key
                ? 'bg-emerald-500 text-slate-950 shadow'
                : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
            }`}
          >
            <Icon className="h-4 w-4" />
            <span>{label}</span>
          </button>
        ))}
      </nav>

      {/* Tab Content */}
      <main className="flex-1">
        {activeTab === 'feed' && (
          <div className="space-y-2.5">
            {currentMatchBalls.length === 0 ? (
              <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-8 text-center text-sm text-slate-400">
                Waiting for the next delivery...
              </div>
            ) : (
              (showPreviousMatch ? balls : currentMatchBalls).map((b, idx, list) => {
                const prevBall = list[idx + 1];
                const showInningsDivider =
                  prevBall && b.innings === 2 && prevBall.innings === 1;
                const showNewMatchDivider =
                  prevBall && b.innings === 1 && prevBall.innings === 2;

                return (
                  <React.Fragment key={b.seq}>
                    <article className="flex items-start gap-3 rounded-2xl border border-slate-800 bg-slate-900/70 p-3.5">
                      <div
                        className={`mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-xs font-extrabold ${
                          b.isWicket
                            ? 'bg-rose-500/20 text-rose-400 ring-1 ring-rose-500/40'
                            : b.extraType
                            ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40'
                            : b.batterRuns === 6
                            ? 'bg-purple-500/20 text-purple-300 ring-1 ring-purple-500/40'
                            : b.batterRuns === 4
                            ? 'bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/40'
                            : 'bg-slate-800 text-slate-200 text-sm'
                        }`}
                      >
                        {b.isWicket
                          ? 'W'
                          : b.extraType === 'noball'
                          ? `${b.runs}NB`
                          : b.extraType === 'wide'
                          ? `${b.runs}WD`
                          : b.extraType
                          ? `${b.runs}${b.extraType[0].toUpperCase()}`
                          : b.runs}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2 text-xs text-slate-400">
                          <span className="flex flex-wrap items-center gap-1.5 font-semibold text-slate-200">
                            <span>
                              Ov {b.over - 1}.{b.ballInOver} • {b.bowler} to {b.batter}
                            </span>
                            {b.extraType && (
                              <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
                                +{b.extras} {b.extraType === 'noball' ? 'NB' : b.extraType === 'wide' ? 'WD' : b.extraType}
                              </span>
                            )}
                            {b.isFreeHit && (
                              <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-amber-300 ring-1 ring-amber-500/40">
                                Free Hit
                              </span>
                            )}
                          </span>
                          <span>seq #{b.seq}</span>
                        </div>
                        <p className="mt-1 text-sm leading-relaxed text-slate-300">
                          {b.commentary}
                        </p>
                      </div>
                    </article>

                    {showInningsDivider && (
                      <div className="my-2 flex items-center gap-2 px-1">
                        <div className="h-px flex-1 bg-slate-800" />
                        <span className="rounded-full border border-emerald-500/30 bg-emerald-950/40 px-3 py-0.5 text-[11px] font-semibold text-emerald-300">
                          INNINGS 1 COMPLETE • {prevBall.score.runs}/{prevBall.score.wickets} • Target {prevBall.score.runs + 1}
                        </span>
                        <div className="h-px flex-1 bg-slate-800" />
                      </div>
                    )}

                    {showNewMatchDivider && (
                      <div className="my-2 flex items-center gap-2 px-1">
                        <div className="h-px flex-1 bg-slate-800" />
                        <span className="rounded-full border border-slate-700 bg-slate-900 px-3 py-0.5 text-[11px] font-semibold text-slate-400">
                          Previous Demo Match
                        </span>
                        <div className="h-px flex-1 bg-slate-800" />
                      </div>
                    )}
                  </React.Fragment>
                );
              })
            )}

            {previousMatchBalls.length > 0 && (
              <button
                type="button"
                onClick={() => setShowPreviousMatch((v) => !v)}
                className="w-full rounded-xl border border-slate-800 bg-slate-900/60 py-2 text-xs font-medium text-slate-400 hover:bg-slate-800 hover:text-slate-200"
              >
                {showPreviousMatch
                  ? 'Hide previous demo match'
                  : `Show previous demo match (${previousMatchBalls.length} ${
                      previousMatchBalls.length === 1 ? 'ball' : 'balls'
                    })`}
              </button>
            )}
          </div>
        )}

        {activeTab === 'predict' && (
          <div className="grid gap-4 md:grid-cols-2">
            <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
              <h2 className="text-sm font-bold text-white">
                Predict Innings {match?.innings ?? 1}, Over {nextPredictableOver} Runs
              </h2>
              <p className="mt-1 text-xs text-slate-400">
                10 pts for exact bucket • 3 pts for adjacent bucket • Locks when over starts
              </p>

              <div className="mt-4 grid grid-cols-3 gap-2">
                {(['0-5', '6-10', '11+'] as PredictionBucket[]).map((bucket) => (
                  <button
                    key={bucket}
                    type="button"
                    disabled={predSubmitting}
                    onClick={() => void handlePredict(bucket)}
                    className="rounded-xl border border-slate-700 bg-slate-800 py-3 text-sm font-bold text-white transition hover:border-emerald-500 hover:bg-emerald-500/15 disabled:opacity-50"
                  >
                    {bucket}
                  </button>
                ))}
              </div>

              {predStatus && (
                <p className="mt-3 rounded-lg bg-emerald-500/15 px-3 py-2 text-xs text-emerald-300">
                  {predStatus}
                </p>
              )}
              {predError && (
                <p className="mt-3 rounded-lg bg-rose-500/15 px-3 py-2 text-xs text-rose-300">
                  {predError}
                </p>
              )}

              <h3 className="mt-5 text-xs font-semibold uppercase tracking-wider text-slate-400">
                Your Predictions
              </h3>
              <div className="mt-2 space-y-1.5">
                {myPredictions.length === 0 ? (
                  <p className="text-xs text-slate-500">
                    {user ? 'No predictions yet.' : 'Sign in to place predictions.'}
                  </p>
                ) : (
                  myPredictions.slice(0, 6).map((p) => (
                    <div
                      key={p.id}
                      className="flex items-center justify-between rounded-lg bg-slate-800/70 px-3 py-2 text-xs"
                    >
                      <span>
                        Inn {p.innings} • Ov {p.over}: <strong>{p.bucket}</strong>
                      </span>
                      <span className={p.scored ? 'text-emerald-400 font-semibold' : 'text-amber-400'}>
                        {p.scored ? `+${p.points} pts` : 'Pending'}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </section>

            <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
              <h2 className="flex items-center gap-1.5 text-sm font-bold text-white">
                <Trophy className="h-4 w-4 text-amber-400" /> Live Leaderboard
              </h2>
              <div className="mt-3 space-y-2">
                {leaderboard.length === 0 ? (
                  <p className="text-xs text-slate-500">No predictions scored yet.</p>
                ) : (
                  leaderboard.map((entry, idx) => (
                    <div
                      key={entry.userId}
                      className="flex items-center justify-between rounded-xl bg-slate-800/70 px-3 py-2.5 text-xs"
                    >
                      <div className="flex items-center gap-2.5">
                        <span className="font-bold text-slate-400">#{idx + 1}</span>
                        <span className="font-semibold text-white">{entry.name}</span>
                      </div>
                      <span className="font-bold text-emerald-400">{entry.points} pts</span>
                    </div>
                  ))
                )}
              </div>
            </section>
          </div>
        )}

        {activeTab === 'chat' && (
          <section className="flex h-[460px] flex-col rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-sm font-bold text-white">Live Fan Chat</h2>
              <span className="text-[11px] text-slate-400">AI Moderated • 5 msgs / 10s</span>
            </div>

            <div className="flex-1 space-y-2 overflow-y-auto pr-1">
              {chatMessages.length === 0 ? (
                <p className="pt-8 text-center text-xs text-slate-500">
                  Be the first fan to cheer!
                </p>
              ) : (
                chatMessages.map((m) => (
                  <div key={m.id} className="rounded-xl bg-slate-800/80 px-3 py-2 text-xs">
                    <span className="font-semibold text-emerald-400">{m.userName}: </span>
                    <span className="text-slate-200">{m.text}</span>
                  </div>
                ))
              )}
            </div>

            {chatError && (
              <div className="mt-2 flex items-center gap-1.5 rounded-lg bg-rose-500/15 px-3 py-2 text-xs text-rose-300">
                <ShieldAlert className="h-4 w-4 shrink-0" />
                <span>{chatError}</span>
              </div>
            )}

            <form onSubmit={handleSendChat} className="mt-3 flex gap-2">
              <input
                type="text"
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                placeholder={user ? 'Say something to the stadium...' : 'Sign in to chat...'}
                aria-label="Chat message"
                className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
              />
              <button
                type="submit"
                disabled={chatSending}
                aria-label="Send chat message"
                className="inline-flex items-center justify-center rounded-xl bg-emerald-500 px-4 py-2.5 text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
              >
                <Send className="h-4 w-4" />
              </button>
            </form>
          </section>
        )}

        {activeTab === 'ask' && (
          <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
            <h2 className="flex items-center gap-1.5 text-sm font-bold text-white">
              <Bot className="h-4 w-4 text-emerald-400" /> Ask the Match (Grounded AI)
            </h2>
            <p className="mt-1 text-xs text-slate-400">
              Answers strictly from live stored ball-by-ball stats. Supports voice input!
            </p>

            <div className="mt-3 flex flex-wrap gap-1.5">
              {[
                'Who is the top scorer?',
                'What is the current run rate?',
                'Who has the most wickets?',
              ].map((q) => (
                <button
                  key={q}
                  type="button"
                  onClick={() => void submitQuestion(q)}
                  className="rounded-full border border-slate-700 bg-slate-800 px-3 py-1 text-xs text-slate-300 hover:border-emerald-500 hover:text-white"
                >
                  {q}
                </button>
              ))}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void submitQuestion(askInput);
              }}
              className="mt-3 flex gap-2"
            >
              <input
                type="text"
                value={askInput}
                onChange={(e) => setAskInput(e.target.value)}
                placeholder="Ask anything about the live match..."
                aria-label="Ask the match question"
                className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
              />
              <button
                type="button"
                onClick={handleVoiceAsk}
                aria-label="Voice ask the match"
                className={`rounded-xl border px-3 py-2.5 ${
                  isListening
                    ? 'border-rose-500 bg-rose-500/20 text-rose-300'
                    : 'border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700'
                }`}
              >
                {isListening ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
              </button>
              <button
                type="submit"
                disabled={askLoading}
                className="rounded-xl bg-emerald-500 px-4 py-2.5 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
              >
                {askLoading ? '...' : 'Ask'}
              </button>
            </form>

            <div className="mt-4 space-y-2.5">
              {askHistory.map((item, idx) => (
                <div key={idx} className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                  <div className="text-xs font-semibold text-emerald-400">Q: {item.q}</div>
                  <div className="mt-1 text-sm text-slate-200">{item.a}</div>
                  {item.seq !== undefined && (
                    <div className="mt-1.5 text-[11px] text-slate-500">
                      Source: Match #{item.matchNumber ?? 1} • through seq #{item.seq}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </section>
        )}
      </main>

      {/* Auth Modal */}
      {authModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Authentication"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-sm rounded-2xl border border-slate-800 bg-slate-900 p-5 shadow-2xl">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-base font-bold text-white">
                {authMode === 'login' ? 'Sign In to Krikbuzz Live' : 'Create Fan Account'}
              </h2>
              <button
                type="button"
                onClick={() => setAuthModalOpen(false)}
                className="text-xs text-slate-400 hover:text-white"
              >
                Close
              </button>
            </div>

            <form onSubmit={handleAuthSubmit} className="space-y-3">
              {authMode === 'signup' && (
                <input
                  type="text"
                  required
                  value={authName}
                  onChange={(e) => setAuthName(e.target.value)}
                  placeholder="Your Name"
                  className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-white focus:border-emerald-500 focus:outline-none"
                />
              )}
              <input
                type="email"
                required
                value={authEmail}
                onChange={(e) => setAuthEmail(e.target.value)}
                placeholder="Email address"
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-white focus:border-emerald-500 focus:outline-none"
              />
              <input
                type="password"
                required
                minLength={6}
                value={authPassword}
                onChange={(e) => setAuthPassword(e.target.value)}
                placeholder="Password (min 6 chars)"
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-white focus:border-emerald-500 focus:outline-none"
              />

              {authError && <p className="text-xs text-rose-400">{authError}</p>}

              <button
                type="submit"
                disabled={authLoading}
                className="w-full rounded-xl bg-emerald-500 py-2.5 text-sm font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
              >
                {authLoading ? 'Please wait...' : authMode === 'login' ? 'Sign In' : 'Sign Up'}
              </button>
            </form>

            <button
              type="button"
              onClick={() => {
                setAuthMode(authMode === 'login' ? 'signup' : 'login');
                setAuthError(null);
              }}
              className="mt-3 w-full text-center text-xs text-slate-400 hover:text-emerald-400"
            >
              {authMode === 'login'
                ? "Don't have an account? Sign up"
                : 'Already have an account? Sign in'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
