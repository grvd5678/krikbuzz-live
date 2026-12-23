import { BallEvent, Match, MatchAnalytics } from '../types';

export function computeMatchAnalytics(
  match: Match,
  allBalls: BallEvent[]
): MatchAnalytics {
  // Scope strictly to the current innings of the current match loop
  const startSeq = match.inningsStartSeq ?? 0;
  const inningsBalls = allBalls.filter(
    (b) => b.innings === match.innings && b.seq > startSeq
  );

  const batterMap = new Map<
    string,
    { name: string; runs: number; balls: number; fours: number; sixes: number; out: boolean }
  >();

  const bowlerMap = new Map<
    string,
    { name: string; legalBalls: number; runsConceded: number; wickets: number }
  >();

  let extrasTotal = 0;

  for (const b of inningsBalls) {
    extrasTotal += b.extras;

    // Batter stats (wide doesn't count as ball faced)
    let bat = batterMap.get(b.batter);
    if (!bat) {
      bat = { name: b.batter, runs: 0, balls: 0, fours: 0, sixes: 0, out: false };
      batterMap.set(b.batter, bat);
    }
    if (b.extraType !== 'wide') {
      bat.balls += 1;
    }
    bat.runs += b.batterRuns;
    if (b.batterRuns === 4) bat.fours += 1;
    if (b.batterRuns === 6) bat.sixes += 1;
    if (b.isWicket) bat.out = true;

    // Bowler stats
    let bowl = bowlerMap.get(b.bowler);
    if (!bowl) {
      bowl = { name: b.bowler, legalBalls: 0, runsConceded: 0, wickets: 0 };
      bowlerMap.set(b.bowler, bowl);
    }
    if (b.isLegal) bowl.legalBalls += 1;
    if (b.extraType !== 'bye' && b.extraType !== 'legbye') {
      bowl.runsConceded += b.runs;
    }
    if (b.isWicket && b.wicketType !== 'run out') {
      bowl.wickets += 1;
    }
  }

  const batters = Array.from(batterMap.values())
    .map((b) => ({
      ...b,
      strikeRate: b.balls > 0 ? Number(((b.runs * 100) / b.balls).toFixed(1)) : 0,
    }))
    .sort((a, b) => b.runs - a.runs || a.balls - b.balls);

  const bowlers = Array.from(bowlerMap.values())
    .map((bw) => ({
      ...bw,
      overs: `${Math.floor(bw.legalBalls / 6)}.${bw.legalBalls % 6}`,
      economy:
        bw.legalBalls > 0
          ? Number(((bw.runsConceded * 6) / bw.legalBalls).toFixed(2))
          : 0,
    }))
    .sort((a, b) => b.wickets - a.wickets || a.economy - b.economy);

  const topScorer = batters[0]
    ? { name: batters[0].name, runs: batters[0].runs, balls: batters[0].balls }
    : null;

  const topWicketTaker = bowlers[0] && bowlers[0].wickets > 0
    ? {
        name: bowlers[0].name,
        wickets: bowlers[0].wickets,
        runsConceded: bowlers[0].runsConceded,
      }
    : null;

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
  const lineup = match.battingTeam === match.teamA ? TEAM_A_BATTERS : TEAM_B_BATTERS;

  const lastBall = inningsBalls[inningsBalls.length - 1] ?? null;
  const notOutBatters = batters.filter((b) => !b.out);
  const activeBatters = notOutBatters
    .slice(0, 2)
    .map((b) => ({
      name: b.name,
      runs: b.runs,
      balls: b.balls,
      onStrike: lastBall && !lastBall.isWicket ? b.name === lastBall.batter : false,
    }));

  // If a wicket just fell, bring the incoming 0(0)* batter onto the crease immediately
  if (lastBall?.isWicket && match.wickets < 10 && activeBatters.length < 2) {
    const incomingName = lineup.find((n) => !batterMap.has(n));
    if (incomingName) {
      activeBatters.push({
        name: incomingName,
        runs: 0,
        balls: 0,
        onStrike: true,
      });
    }
  }

  const currentBowlerObj = lastBall
    ? bowlers.find((bw) => bw.name === lastBall.bowler) ?? null
    : null;
  const currentBowler = currentBowlerObj
    ? {
        name: currentBowlerObj.name,
        overs: currentBowlerObj.overs,
        runsConceded: currentBowlerObj.runsConceded,
        wickets: currentBowlerObj.wickets,
      }
    : null;

  return {
    match,
    batters,
    bowlers,
    topScorer,
    topWicketTaker,
    activeBatters,
    currentBowler,
    extrasTotal,
    recentBalls: inningsBalls.slice(-12),
  };
}
