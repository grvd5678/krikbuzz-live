import { GoogleGenAI } from '@google/genai';
import { BallEvent, Match, MatchAnalytics } from '../types';

const GEMINI_MODEL = 'gemini-2.5-flash';

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({ apiKey });
}

function formatRuns(runs: number): string {
  return runs === 1 ? '1 run' : `${runs} runs`;
}

function formatWickets(wickets: number): string {
  return wickets === 1 ? '1 wicket' : `${wickets} wickets`;
}

// Deterministic fallback commentary strictly from ball data with varied phrasing
export function fallbackBallCommentary(ball: BallEvent): string {
  const overBall = `${ball.over - 1}.${ball.ballInOver}`;
  const scoreSuffix = `Score ${ball.score.runs}/${ball.score.wickets}.`;
  const idx = ball.seq;

  if (ball.isWicket) {
    const lines = [
      `WICKET! ${ball.bowler} dismisses ${ball.batter} (${ball.wicketType || 'out'})!`,
      `OUT! Huge breakthrough for ${ball.bowler} as ${ball.batter} falls (${ball.wicketType || 'out'})!`,
      `GONE! ${ball.batter} departs (${ball.wicketType || 'out'}) off ${ball.bowler}!`,
    ];
    return `${overBall}: ${lines[idx % lines.length]} ${scoreSuffix}`;
  }
  if (ball.extraType === 'wide') {
    return `${overBall}: Wide ball by ${ball.bowler}, ${formatRuns(ball.runs)} added. ${scoreSuffix}`;
  }
  if (ball.extraType === 'noball') {
    return `${overBall}: No-ball from ${ball.bowler}! ${formatRuns(ball.runs)} on the delivery — Free Hit coming up. ${scoreSuffix}`;
  }
  if (ball.batterRuns === 6) {
    const lines = [
      `SIX! ${ball.batter} launches ${ball.bowler} over the ropes!`,
      `MAXIMUM! ${ball.batter} sends ${ball.bowler} deep into the stands!`,
      `SMASHED! Clean strike by ${ball.batter} for six off ${ball.bowler}!`,
    ];
    return `${overBall}: ${lines[idx % lines.length]} ${scoreSuffix}`;
  }
  if (ball.batterRuns === 4) {
    const lines = [
      `FOUR! ${ball.batter} finds the boundary off ${ball.bowler}.`,
      `CRACKED! ${ball.batter} threads the gap for four against ${ball.bowler}.`,
      `BOUNDARY! ${ball.batter} puts ${ball.bowler} away to the fence.`,
    ];
    return `${overBall}: ${lines[idx % lines.length]} ${scoreSuffix}`;
  }
  if (ball.runs === 0) {
    const lines = [
      `Dot ball, tight delivery from ${ball.bowler} to ${ball.batter}.`,
      `No run, ${ball.batter} defends solidly off ${ball.bowler}.`,
      `Good length from ${ball.bowler}, ${ball.batter} plays it back down the pitch.`,
      `Beaten outside off! ${ball.bowler} keeps ${ball.batter} quiet.`,
    ];
    return `${overBall}: ${lines[idx % lines.length]} ${scoreSuffix}`;
  }
  const lines = [
    `${ball.batter} takes ${formatRuns(ball.runs)} off ${ball.bowler}.`,
    `${ball.batter} works ${ball.bowler} into the gap for ${formatRuns(ball.runs)}.`,
    `Quick running! ${ball.batter} adds ${formatRuns(ball.runs)} against ${ball.bowler}.`,
  ];
  return `${overBall}: ${lines[idx % lines.length]} ${scoreSuffix}`;
}

export async function generateBallCommentary(ball: BallEvent): Promise<string> {
  const client = getGeminiClient();
  if (!client) {
    return fallbackBallCommentary(ball);
  }

  try {
    const prompt = [
      'You are a crisp cricket commentator. Write exactly ONE lively sentence (max 22 words) of ball-by-ball commentary.',
      'Use ONLY the verified delivery JSON below. Do NOT invent player stats, match venue, or numbers not present.',
      JSON.stringify({
        overBall: `${ball.over - 1}.${ball.ballInOver}`,
        batter: ball.batter,
        bowler: ball.bowler,
        runs: ball.runs,
        batterRuns: ball.batterRuns,
        extraType: ball.extraType,
        isWicket: ball.isWicket,
        wicketType: ball.wicketType,
        score: `${ball.score.runs}/${ball.score.wickets} (${ball.score.overs} ov)`,
      }),
    ].join('\n');

    const response = await Promise.race([
      client.models.generateContent({ model: GEMINI_MODEL, contents: prompt }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500)),
    ]);

    const text = response?.text?.trim();
    if (text && text.length > 0 && text.length <= 240) {
      return text.replace(/\n+/g, ' ');
    }
  } catch {
    // fallback below
  }
  return fallbackBallCommentary(ball);
}

const ABUSIVE_PATTERNS = [
  /\b(fuck|shit|bitch|asshole|bastard|dick|cunt|slut|whore|motherfucker)\b/i,
  /\b(chutiya|madarchod|bhenchod|bhosdike|harami|gaandu|kamina)\b/i,
  /\b(kill yourself|kys|die\s+bitch|i will kill you)\b/i,
  /\b(nigger|faggot|retard)\b/i,
];

export async function moderateChatMessage(
  text: string
): Promise<{ allowed: boolean; reason?: string }> {
  const trimmed = text.trim();
  if (!trimmed) {
    return { allowed: false, reason: 'Message cannot be empty' };
  }

  for (const pattern of ABUSIVE_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { allowed: false, reason: 'Abusive or offensive language detected' };
    }
  }

  const client = getGeminiClient();
  if (!client) {
    return { allowed: true };
  }

  try {
    const prompt = [
      'You are a strict chat moderator for a live cricket fan chat.',
      'Reply ONLY with JSON: {"allowed": true} or {"allowed": false, "reason": "short reason"}.',
      'Block hate speech, slurs, harassment, threats, explicit profanity, or spam links. Allow normal cricket banter and excitement.',
      `Message: ${JSON.stringify(trimmed)}`,
    ].join('\n');

    const response = await Promise.race([
      client.models.generateContent({ model: GEMINI_MODEL, contents: prompt }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
    ]);

    const raw = response?.text?.trim() ?? '';
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]) as {
        allowed?: boolean;
        reason?: string;
      };
      if (parsed.allowed === false) {
        return {
          allowed: false,
          reason: parsed.reason || 'Blocked by AI moderation',
        };
      }
    }
  } catch {
    // Allow if LLM call fails and deterministic check passed
  }

  return { allowed: true };
}

export function fallbackMatchAnswer(
  question: string,
  analytics: MatchAnalytics
): string {
  const q = question.toLowerCase();
  const { match, topScorer, topWicketTaker, batters, bowlers } = analytics;

  if (q.includes('top scorer') || q.includes('highest run') || q.includes('most runs')) {
    if (!topScorer) return 'No batters have scored yet in the current innings.';
    return `${topScorer.name} is the top scorer in this innings with ${topScorer.runs} runs off ${topScorer.balls} balls.`;
  }

  if (q.includes('wicket') && (q.includes('top') || q.includes('most') || q.includes('leading'))) {
    if (!topWicketTaker) return 'No wickets have been taken by a bowler yet in the current innings.';
    return `${topWicketTaker.name} leads the bowling with ${formatWickets(topWicketTaker.wickets)} for ${formatRuns(topWicketTaker.runsConceded)}.`;
  }

  if (q.includes('score') || q.includes('runs') || q.includes('overs') || q.includes('run rate')) {
    const targetText = match.target ? ` Target: ${match.target}.` : '';
    return `${match.battingTeam} is ${match.runs}/${match.wickets} in ${match.overs} overs (Run Rate: ${match.runRate}).${targetText}`;
  }

  if (q.includes('batter') || q.includes('batsman') || q.includes('batting')) {
    if (batters.length === 0) return 'No batting data is recorded yet for this innings.';
    const summary = batters
      .slice(0, 3)
      .map((b) => `${b.name}: ${b.runs} (${b.balls})`)
      .join(', ');
    return `Current innings batters: ${summary}.`;
  }

  if (q.includes('bowler') || q.includes('bowling')) {
    if (bowlers.length === 0) return 'No bowling data is recorded yet for this innings.';
    const summary = bowlers
      .slice(0, 3)
      .map((bw) => `${bw.name}: ${bw.wickets}/${bw.runsConceded} (${bw.overs} ov)`)
      .join(', ');
    return `Current innings bowlers: ${summary}.`;
  }

  return `I cannot answer that from the stored match data. Available data covers the current score (${match.battingTeam} ${match.runs}/${match.wickets} in ${match.overs} overs), batters, bowlers, and recent deliveries.`;
}

export async function answerMatchQuestion(
  question: string,
  analytics: MatchAnalytics
): Promise<string> {
  const client = getGeminiClient();
  if (!client) {
    return fallbackMatchAnswer(question, analytics);
  }

  try {
    const verifiedFacts = {
      matchTitle: analytics.match.title,
      battingTeam: analytics.match.battingTeam,
      bowlingTeam: analytics.match.bowlingTeam,
      innings: analytics.match.innings,
      score: `${analytics.match.runs}/${analytics.match.wickets}`,
      overs: analytics.match.overs,
      runRate: analytics.match.runRate,
      target: analytics.match.target,
      extrasTotal: analytics.extrasTotal,
      topScorer: analytics.topScorer,
      topWicketTaker: analytics.topWicketTaker,
      batters: analytics.batters,
      bowlers: analytics.bowlers,
      recentBalls: analytics.recentBalls.slice(-6).map((b) => ({
        seq: b.seq,
        overBall: `${b.over - 1}.${b.ballInOver}`,
        batter: b.batter,
        bowler: b.bowler,
        runs: b.runs,
        isWicket: b.isWicket,
      })),
    };

    const prompt = [
      'You are Krikbuzz AI, a strictly grounded cricket match analyst.',
      'RULES:',
      '1. Answer ONLY using the VERIFIED_MATCH_DATA JSON below.',
      '2. NEVER invent, estimate, or extrapolate any number, player, weather, venue, or future prediction.',
      '3. If the VERIFIED_MATCH_DATA does not contain enough information to answer the question, politely refuse and state what match data is available.',
      '4. Keep the answer concise (1-3 sentences).',
      '',
      `VERIFIED_MATCH_DATA: ${JSON.stringify(verifiedFacts)}`,
      `USER_QUESTION: ${JSON.stringify(question)}`,
    ].join('\n');

    const response = await Promise.race([
      client.models.generateContent({ model: GEMINI_MODEL, contents: prompt }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
    ]);

    const text = response?.text?.trim();
    if (text && text.length > 0) {
      return text;
    }
  } catch {
    // fallback below
  }

  return fallbackMatchAnswer(question, analytics);
}

export async function generateInningsSummary(
  match: Match,
  inningsBalls: BallEvent[]
): Promise<string[]> {
  const analytics = computeQuickSummary(match, inningsBalls);
  const client = getGeminiClient();

  if (!client) {
    return analytics;
  }

  try {
    const prompt = [
      'Summarize this completed cricket innings in exactly 3 short bullet highlights (plain strings, no markdown bullets).',
      'Use ONLY the verified facts below.',
      JSON.stringify(analytics),
      'Return ONLY a JSON array of 3 strings.',
    ].join('\n');

    const response = await Promise.race([
      client.models.generateContent({ model: GEMINI_MODEL, contents: prompt }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
    ]);

    const raw = response?.text?.trim() ?? '';
    const matchArr = raw.match(/\[[\s\S]*\]/);
    if (matchArr) {
      const parsed = JSON.parse(matchArr[0]) as unknown[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.slice(0, 3).map((s) => String(s));
      }
    }
  } catch {
    // fallback below
  }

  return analytics;
}

function computeQuickSummary(match: Match, balls: BallEvent[]): string[] {
  const totalRuns = balls.reduce((acc, b) => acc + b.runs, 0);
  const totalWickets = balls.filter((b) => b.isWicket).length;
  const boundaries = balls.filter((b) => b.batterRuns === 4 || b.batterRuns === 6).length;
  const last = balls[balls.length - 1];
  const finalBallLine = !last
    ? 'Innings completed.'
    : last.isWicket
    ? `Final ball: ${last.bowler} dismissed ${last.batter} (${last.wicketType || 'out'}).`
    : `Final ball: ${last.batter} hit ${last.bowler} for ${formatRuns(last.runs)}.`;

  return [
    `${match.battingTeam} finished the innings at ${totalRuns}/${totalWickets} in ${match.overs} overs (RR ${match.runRate}).`,
    `${boundaries} boundaries (4s & 6s) were struck during the innings.`,
    finalBallLine,
  ];
}
