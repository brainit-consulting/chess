import { describe, expect, it } from 'vitest';
import {
  applyTwoPlyLoopPenaltyForTest,
  findBestMoveTimedDebug,
  getTwoPlyDebugCounters,
  resetTwoPlyDebugCounters
} from '../search';
import { applyMove, createInitialState, getAllLegalMoves, getPositionKey, GameState, Move } from '../../rules';

function seeded(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function sq(name: string) {
  return { file: 'abcdefgh'.indexOf(name[0]), rank: Number(name[1]) - 1 };
}

function play(state: GameState, uci: string): GameState {
  const from = sq(uci.slice(0, 2));
  const to = sq(uci.slice(2, 4));
  const move = getAllLegalMoves(state, state.activeColor).find(
    (m) => m.from.file === from.file && m.from.rank === from.rank && m.to.file === to.file && m.to.rank === to.rank
  );
  if (!move) throw new Error(`illegal test move ${uci}`);
  return applyMove(state, move);
}

// Both sides shuffle a knight out and back, twice, so positionCounts holds positions that
// a root move can lead back to in two plies. That is what makes the penalty non-zero.
function shuffled(opening: string[], loop: string[], rounds: number): GameState {
  let state = createInitialState();
  for (const m of opening) state = play(state, m);
  for (let i = 0; i < rounds; i += 1) for (const m of loop) state = play(state, m);
  return state;
}

function randomMiddlegame(seed: number, plies: number): GameState {
  const rng = seeded(seed * 7 + 1);
  let state = createInitialState();
  for (let i = 0; i < plies; i += 1) {
    const moves = getAllLegalMoves(state, state.activeColor);
    if (!moves.length) break;
    state = applyMove(state, moves[Math.floor(rng() * moves.length)]);
  }
  return state;
}

// Position keys two plies after every second root move, as if those positions had just been
// played. The penalty then applies to some root moves and not others.
function repeatContext(make: () => GameState): string[] {
  const rootCount = getAllLegalMoves(make(), make().activeColor).length;
  const keys: string[] = [];
  for (let i = 0; i < rootCount; i += 2) {
    const replyCount = getAllLegalMoves(applyMove(make(), getAllLegalMoves(make(), make().activeColor)[i]), make().activeColor === 'w' ? 'b' : 'w').length;
    for (let j = 0; j < replyCount; j += 1) {
      const base = make();
      const color = base.activeColor;
      const next = applyMove(base, getAllLegalMoves(make(), color)[i]);
      const reply = getAllLegalMoves(next, color === 'w' ? 'b' : 'w')[j];
      keys.push(getPositionKey(applyMove(next, reply)));
    }
  }
  return keys;
}

function search(make: () => GameState, opts: { disableTwoPlyCache?: boolean; twoPlyRepeatPenalty: number }) {
  const state = make();
  const recentPositions = repeatContext(make);
  return findBestMoveTimedDebug(state, state.activeColor, {
    recentPositions,
    maxDepth: 2,
    maxTimeMs: 600_000, // never stops on time: fixed depth, so the run is deterministic
    rng: seeded(11),
    maxThinking: true,
    usePvs: true,
    twoPlyRepeatPenalty: opts.twoPlyRepeatPenalty,
    disableTwoPlyCache: opts.disableTwoPlyCache
  });
}

function moveKey(m: Move | null) {
  return m ? `${m.from.file}${m.from.rank}${m.to.file}${m.to.rank}${m.promotion ?? ''}` : 'none';
}

// Issue #11. The two-ply loop penalty for a root move depends only on the root position and
// that move, not on depth or score, so Max computes it once per search and reuses it in
// later iterations. That has to give exactly the same scores as recomputing it each time.
describe('Max two-ply loop penalty cache', () => {
  const scenarios: Array<[string, () => GameState]> = [
    ['knight shuffle g1f3', () => shuffled([], ['g1f3', 'g8f6', 'f3g1', 'f6g8'], 2)],
    ['knight shuffle b1c3', () => shuffled(['e2e4', 'e7e5'], ['b1c3', 'b8c6', 'c3b1', 'c6b8'], 2)],
    ['shuffle after d4', () => shuffled(['d2d4', 'd7d5'], ['g1f3', 'g8f6', 'f3g1', 'f6g8'], 2)]
  ];

  for (const [name, make] of scenarios) {
    it(`gives identical root scores with and without the cache: ${name}`, () => {
      const cached = search(make, { twoPlyRepeatPenalty: 30 });
      const uncached = search(make, { twoPlyRepeatPenalty: 30, disableTwoPlyCache: true });
      expect(moveKey(cached.move)).toBe(moveKey(uncached.move));
      expect(cached.score).toBe(uncached.score);
      expect(cached.scoredMoves.map((s) => [moveKey(s.move), s.score])).toEqual(
        uncached.scoredMoves.map((s) => [moveKey(s.move), s.score])
      );
    }, 120000);
  }

  it('is not vacuous: the penalty changes some scored move in the shuffle positions', () => {
    let changed = 0;
    for (const [, make] of scenarios.slice(0, 1)) {
      const withPenalty = search(make, { twoPlyRepeatPenalty: 30 });
      const without = search(make, { twoPlyRepeatPenalty: 0 });
      const a = withPenalty.scoredMoves.map((s) => [moveKey(s.move), s.score].join(':')).join('|');
      const b = without.scoredMoves.map((s) => [moveKey(s.move), s.score].join(':')).join('|');
      if (a !== b) changed += 1;
    }
    expect(changed).toBeGreaterThan(0);
  }, 120000);
});

// After the deadline a root move with no cached penalty is not computed up front. But the move
// that ends up ranked first must carry its real penalty, or Max could pick a looping move
// because its penalty was skipped.
describe('Max two-ply penalty after the deadline', () => {
  const make = () => shuffled([], ['g1f3', 'g8f6', 'f3g1', 'f6g8'], 2);

  function entries(scoreFor: (index: number) => number) {
    const state = make();
    const moves = getAllLegalMoves(state, state.activeColor);
    return {
      state,
      scores: moves.map((move, i) => ({
        move,
        baseScore: scoreFor(i),
        score: scoreFor(i),
        repeatCount: 0,
        isRepeat: false,
        givesCheck: false
      }))
    };
  }

  function run(scores: ReturnType<typeof entries>['scores'], state: GameState, expired: boolean) {
    return applyTwoPlyLoopPenaltyForTest(
      state,
      state.activeColor,
      scores,
      {
        depth: 2,
        rng: seeded(1),
        maxThinking: true,
        twoPlyRepeatPenalty: 30,
        recentPositions: repeatContext(make)
      },
      true,
      state.positionCounts,
      new Map<string, number>(),
      expired ? () => true : undefined
    );
  }

  const best = (list: Array<{ move: Move; score: number }>) =>
    list.reduce((a, b) => (b.score > a.score ? b : a));

  it('computes the top entry penalty and re-ranks, matching a run with no deadline', { timeout: 60000 }, () => {
    // Even-index root moves lead back to a repeated position, odd ones do not. Entry 0 would
    // win by 5 points without its penalty and loses with it.
    const { state, scores } = entries((i) => 100 - 5 * i);
    const full = run(scores, state, false);
    expect(moveKey(best(full).move)).not.toBe(moveKey(scores[0].move));

    resetTwoPlyDebugCounters();
    const late = run(scores, state, true);
    expect(moveKey(best(late).move)).toBe(moveKey(best(full).move));
    expect(late).toHaveLength(scores.length);
    const counters = getTwoPlyDebugCounters();
    expect(counters.callsWithUncached).toBe(1);
    expect(counters.reranks).toBe(2); // entry 0 (penalised), then entry 1 (no penalty)
    expect(counters.dropped).toBe(0);
  });

  it('after two re-ranks keeps only entries that have a real penalty', { timeout: 60000 }, () => {
    // Entries 0, 2 and 4 are repeats and rank first without penalties. After entries 0 and 2 are
    // computed, entry 4 still ranks first and has no penalty yet.
    const { state, scores } = entries((i) => (i === 0 ? 100 : i === 2 ? 99 : i === 4 ? 98 : 50));
    resetTwoPlyDebugCounters();
    const late = run(scores, state, true);
    const counters = getTwoPlyDebugCounters();
    expect(counters.reranks).toBe(2);
    expect(counters.dropped).toBe(1);
    expect(late.some((e) => moveKey(e.move) === moveKey(scores[4].move))).toBe(false);
    expect(moveKey(best(late).move)).toBe(moveKey(scores[0].move)); // 100 - 36 = 64, the best real score
  });
});
