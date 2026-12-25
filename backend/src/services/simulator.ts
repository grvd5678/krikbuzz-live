import crypto from 'crypto';
import { Storage } from '../db/storage';
import { BallEvent, ExtraType, Match } from '../types';
import { MatchWebSocketHub } from '../ws/hub';
import {
  fallbackBallCommentary,
  generateBallCommentary,
  generateInningsSummary,
} from './ai';
import { getBucketForRuns, scoreBucket } from './predictions';

const TEAM_A_BATTERS = [
  'R. Sharma',
  'V. Kohli',
  'S. Yadav',
  'H. Pandya',
  'R. Pant',
  'R. Jadeja',
  'A. Patel',
  'J. Bumrah',
];

const TEAM_B_BATTERS = [
  'T. Head',
  'M. Marsh',
  'S. Smith',
  'G. Maxwell',
  'M. Stoinis',
  'T. David',
  'P. Cummins',
  'M. Starc',
];

const TEAM_A_BOWLERS = ['J. Bumrah', 'A. Singh', 'K. Yadav', 'H. Pandya', 'A. Patel'];
const TEAM_B_BOWLERS = ['M. Starc', 'P. Cummins', 'A. Zampa', 'J. Hazlewood', 'G. Maxwell'];

export interface SimulateBallInput {
  batterRuns?: number;
  extras?: number;
  extraType?: ExtraType;
  isWicket?: boolean;
  wicketType?: string | null;
  batter?: string;
  bowler?: string;
}

interface CreaseState {
  strikerIdx: number;
  nonStrikerIdx: number;
  nextBatterIdx: number;
}

export class MatchEngine {
  private locks = new Map<string, Promise<unknown>>();
  private freeHitByMatch = new Map<string, boolean>();
  private creaseByMatch = new Map<string, CreaseState>();
  private demoTimer: NodeJS.Timeout | null = null;

  constructor(private storage: Storage, private hub: MatchWebSocketHub) {}

  async ensureDemoMatch(): Promise<Match> {
    const existing = await this.storage.getMatch('demo');
    if (existing) return existing;

    const demo: Match = {
      id: 'demo',
      title: 'India vs Australia — T20 Live Demo',
      teamA: 'IND',
      teamB: 'AUS',
      battingTeam: 'IND',
      bowlingTeam: 'AUS',
      status: 'live',
      innings: 1,
      runs: 0,
      wickets: 0,
      legalBalls: 0,
      overs: '0.0',
      runRate: 0,
      target: null,
      currentSeq: 0,
      inningsStartSeq: 0,
      matchNumber: 1,
      maxOvers: 5,
      inningsSummary: null,
      updatedAt: new Date().toISOString(),
    };
    return this.storage.upsertMatch(demo);
  }

  startDemoLoop(intervalMs = 2500): void {
    if (this.demoTimer) return;
    const clampedMs = Math.min(Math.max(intervalMs, 1000), 2900);
    this.demoTimer = setInterval(() => {
      void this.simulateNextBall('demo').catch((err) => {
        console.error('[demo-loop] error:', err);
      });
    }, clampedMs);
  }

  stopDemoLoop(): void {
    if (this.demoTimer) {
      clearInterval(this.demoTimer);
      this.demoTimer = null;
    }
  }

  private withMatchLock<T>(matchId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(matchId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(
      matchId,
      next.catch(() => {})
    );
    return next;
  }

  private getCrease(matchId: string): CreaseState {
    let crease = this.creaseByMatch.get(matchId);
    if (!crease) {
      crease = { strikerIdx: 0, nonStrikerIdx: 1, nextBatterIdx: 2 };
      this.creaseByMatch.set(matchId, crease);
    }
    return crease;
  }

  private pickRandomOutcome(match: Match, isFreeHit: boolean): SimulateBallInput {
    const isTeamABatting = match.battingTeam === match.teamA;
    const batters = isTeamABatting ? TEAM_A_BATTERS : TEAM_B_BATTERS;
    const bowlers = isTeamABatting ? TEAM_B_BOWLERS : TEAM_A_BOWLERS;

    const overIndex = Math.floor(match.legalBalls / 6);
    const crease = this.getCrease(match.id);
    const batter = batters[Math.min(crease.strikerIdx, batters.length - 1)];
    const bowler = bowlers[overIndex % bowlers.length];

    const roll = Math.random();
    // On a Free Hit, batter cannot be dismissed bowled/caught/lbw
    if (!isFreeHit && roll < 0.06) {
      return {
        batterRuns: 0,
        extras: 0,
        extraType: null,
        isWicket: true,
        wicketType: ['caught', 'bowled', 'lbw'][Math.floor(Math.random() * 3)],
        batter,
        bowler,
      };
    }
    if (roll < 0.11) {
      return {
        batterRuns: 0,
        extras: 1,
        extraType: 'wide',
        isWicket: false,
        wicketType: null,
        batter,
        bowler,
      };
    }
    if (roll < 0.14) {
      return {
        batterRuns: 1,
        extras: 1,
        extraType: 'noball',
        isWicket: false,
        wicketType: null,
        batter,
        bowler,
      };
    }
    if (roll < 0.36) {
      return { batterRuns: 0, extras: 0, extraType: null, isWicket: false, wicketType: null, batter, bowler };
    }
    if (roll < 0.68) {
      return { batterRuns: 1, extras: 0, extraType: null, isWicket: false, wicketType: null, batter, bowler };
    }
    if (roll < 0.78) {
      return { batterRuns: 2, extras: 0, extraType: null, isWicket: false, wicketType: null, batter, bowler };
    }
    if (roll < 0.91) {
      return { batterRuns: 4, extras: 0, extraType: null, isWicket: false, wicketType: null, batter, bowler };
    }
    return { batterRuns: 6, extras: 0, extraType: null, isWicket: false, wicketType: null, batter, bowler };
  }

  async simulateNextBall(
    matchId: string,
    custom?: SimulateBallInput
  ): Promise<BallEvent> {
    return this.withMatchLock(matchId, async () => {
      let match = await this.storage.getMatch(matchId);
      if (!match) {
        if (matchId === 'demo') {
          match = await this.ensureDemoMatch();
        } else {
          throw new Error('MATCH_NOT_FOUND');
        }
      }

      // If a demo match finished its 2nd innings or completed, loop cleanly while keeping seq monotonic
      if (match.status === 'completed') {
        match = {
          ...match,
          status: 'live',
          innings: 1,
          runs: 0,
          wickets: 0,
          legalBalls: 0,
          overs: '0.0',
          runRate: 0,
          target: null,
          inningsStartSeq: match.currentSeq,
          matchNumber: (match.matchNumber ?? 1) + 1,
          battingTeam: match.teamA,
          bowlingTeam: match.teamB,
          inningsSummary: null,
          updatedAt: new Date().toISOString(),
        };
      }

      const isFreeHit = this.freeHitByMatch.get(matchId) ?? false;
      const outcome = custom ?? this.pickRandomOutcome(match, isFreeHit);
      const extraType: ExtraType = outcome.extraType ?? null;
      const isLegal = extraType !== 'wide' && extraType !== 'noball';
      const batterRuns = outcome.batterRuns ?? 0;
      const extras = outcome.extras ?? (extraType === 'wide' || extraType === 'noball' ? 1 : 0);
      const totalRuns = batterRuns + extras;
      // Enforce Free Hit rule: suppress caught/bowled/lbw even on custom/auto balls
      const suppressedFreeHitWicket =
        isFreeHit &&
        outcome.isWicket &&
        outcome.wicketType !== 'run out';
      const isWicket = suppressedFreeHitWicket ? false : Boolean(outcome.isWicket);

      const over = Math.floor(match.legalBalls / 6) + 1;
      const newLegalBalls = match.legalBalls + (isLegal ? 1 : 0);
      const ballInOver = isLegal
        ? ((newLegalBalls - 1) % 6) + 1
        : (match.legalBalls % 6) + 1;

      const newRuns = match.runs + totalRuns;
      const newWickets = match.wickets + (isWicket ? 1 : 0);
      const newOvers = `${Math.floor(newLegalBalls / 6)}.${newLegalBalls % 6}`;
      const newRunRate =
        newLegalBalls > 0 ? Number(((newRuns * 6) / newLegalBalls).toFixed(2)) : 0;
      const newSeq = match.currentSeq + 1;

      const ball: BallEvent = {
        id: crypto.randomUUID(),
        matchId,
        seq: newSeq,
        innings: match.innings,
        over,
        ballInOver,
        isLegal,
        runs: totalRuns,
        batterRuns,
        extras,
        extraType,
        isWicket,
        wicketType: isWicket ? outcome.wicketType ?? 'caught' : null,
        isFreeHit,
        batter: outcome.batter || 'R. Sharma',
        bowler: outcome.bowler || 'M. Starc',
        commentary: '',
        score: {
          runs: newRuns,
          wickets: newWickets,
          overs: newOvers,
          legalBalls: newLegalBalls,
          runRate: newRunRate,
        },
        timestamp: new Date().toISOString(),
      };
      ball.commentary = fallbackBallCommentary(ball);

      // Check innings end
      const maxBalls = match.maxOvers * 6;
      const targetChased =
        match.innings === 2 && match.target !== null && newRuns >= match.target;
      const inningsEnded =
        newWickets >= 10 || newLegalBalls >= maxBalls || targetChased;

      // Update Free Hit & Strike Rotation state
      if (inningsEnded) {
        this.freeHitByMatch.set(matchId, false);
        this.creaseByMatch.set(matchId, { strikerIdx: 0, nonStrikerIdx: 1, nextBatterIdx: 2 });
      } else {
        if (extraType === 'noball') {
          this.freeHitByMatch.set(matchId, true);
        } else if (isLegal) {
          this.freeHitByMatch.set(matchId, false);
        }

        const crease = this.getCrease(matchId);
        if (isWicket) {
          crease.strikerIdx = crease.nextBatterIdx;
          crease.nextBatterIdx += 1;
        } else if (batterRuns % 2 === 1) {
          const tmp = crease.strikerIdx;
          crease.strikerIdx = crease.nonStrikerIdx;
          crease.nonStrikerIdx = tmp;
        }
        // Swap ends at the completion of a legal over
        if (isLegal && newLegalBalls % 6 === 0) {
          const tmp = crease.strikerIdx;
          crease.strikerIdx = crease.nonStrikerIdx;
          crease.nonStrikerIdx = tmp;
        }
      }

      let updatedMatch: Match = {
        ...match,
        runs: newRuns,
        wickets: newWickets,
        legalBalls: newLegalBalls,
        overs: newOvers,
        runRate: newRunRate,
        currentSeq: newSeq,
        updatedAt: ball.timestamp,
      };

      if (inningsEnded && match.innings === 1) {
        // Transition to innings 2 for continuous play
        updatedMatch = {
          ...updatedMatch,
          innings: 2,
          target: newRuns + 1,
          inningsStartSeq: newSeq,
          battingTeam: match.teamB,
          bowlingTeam: match.teamA,
          runs: 0,
          wickets: 0,
          legalBalls: 0,
          overs: '0.0',
          runRate: 0,
        };
      } else if (inningsEnded && match.innings === 2) {
        if (matchId === 'demo') {
          // Demo loops forever: reset to innings 1 after this ball, preserving currentSeq
          updatedMatch = {
            ...updatedMatch,
            innings: 1,
            target: null,
            inningsStartSeq: newSeq,
            matchNumber: (match.matchNumber ?? 1) + 1,
            battingTeam: match.teamA,
            bowlingTeam: match.teamB,
            runs: 0,
            wickets: 0,
            legalBalls: 0,
            overs: '0.0',
            runRate: 0,
          };
          if (newSeq > 200) {
            void this.storage.pruneBallsBefore('demo', newSeq - 200).catch(() => {});
          }
        } else {
          updatedMatch = { ...updatedMatch, status: 'completed' };
        }
      }

      await this.storage.appendBall(ball, updatedMatch);

      // 1. Broadcast ball IMMEDIATELY (<10ms)
      await this.hub.broadcast(matchId, { type: 'ball', ...ball });

      // 2. Non-blocking AI commentary enrichment (M6a)
      if (process.env.GEMINI_API_KEY) {
        void generateBallCommentary(ball).then(async (aiCommentary) => {
          if (aiCommentary && aiCommentary !== ball.commentary) {
            await this.storage.updateBallCommentary(matchId, ball.seq, aiCommentary);
            await this.hub.broadcast(matchId, {
              type: 'commentary',
              matchId,
              seq: ball.seq,
              commentary: aiCommentary,
            });
          }
        });
      }

      // 3. Score predictions if over completed (M4)
      if (isLegal && newLegalBalls % 6 === 0) {
        void this.scoreOverPredictions(
          matchId,
          ball.innings,
          over,
          match.inningsStartSeq ?? 0
        );
      }

      // 4. Generate 3-highlight innings summary if innings ended (G2)
      if (inningsEnded) {
        const snapshotMatch = {
          ...match,
          runs: newRuns,
          wickets: newWickets,
          legalBalls: newLegalBalls,
          overs: newOvers,
          runRate: newRunRate,
        };
        const prevStartSeq = match.inningsStartSeq ?? 0;
        void this.storage
          .getBallsSince(matchId, prevStartSeq)
          .then((balls) =>
            generateInningsSummary(
              snapshotMatch,
              balls.filter((b) => b.innings === ball.innings)
            )
          )
          .then(async (highlights) => {
            const latest = await this.storage.getMatch(matchId);
            if (latest) {
              await this.storage.upsertMatch({
                ...latest,
                inningsSummary: highlights,
              });
            }
            await this.hub.broadcast(matchId, {
              type: 'innings_summary',
              matchId,
              innings: ball.innings,
              highlights,
            });
          });
      }

      return ball;
    });
  }

  private async scoreOverPredictions(
    matchId: string,
    innings: number,
    over: number,
    inningsStartSeq = 0
  ): Promise<void> {
    const unscored = await this.storage.getUnscoredPredictionsForOver(
      matchId,
      innings,
      over
    );
    if (unscored.length === 0) return;

    const inningsBalls = await this.storage.getBallsSince(matchId, inningsStartSeq);
    const overRuns = inningsBalls
      .filter((b) => b.innings === innings && b.over === over)
      .reduce((sum, b) => sum + b.runs, 0);

    const actualBucket = getBucketForRuns(overRuns);
    for (const pred of unscored) {
      const pts = scoreBucket(pred.bucket, actualBucket);
      await this.storage.scorePrediction(pred.id, pts);
    }

    const leaderboard = await this.storage.getLeaderboard(matchId);
    await this.hub.broadcast(matchId, {
      type: 'leaderboard',
      matchId,
      leaderboard,
    });
  }
}
