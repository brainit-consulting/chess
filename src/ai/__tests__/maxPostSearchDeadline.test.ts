import { describe, expect, it } from 'vitest';
import { chooseMoveWithDiagnostics } from '../ai';
import { applyMove, createInitialState, getAllLegalMoves, GameState } from '../../rules';

function seeded(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function middlegame(seed: number, plies: number): GameState {
  const rng = seeded(seed * 7 + 1);
  let state = createInitialState();
  for (let i = 0; i < plies; i += 1) {
    const moves = getAllLegalMoves(state, state.activeColor);
    if (!moves.length) break;
    state = applyMove(state, moves[Math.floor(rng() * moves.length)]);
  }
  return state;
}

function timedMove(state: GameState, seed: number, maxTimeMs: number) {
  const t0 = performance.now();
  const result = chooseMoveWithDiagnostics(state, {
    color: state.activeColor,
    difficulty: 'max',
    maxTimeMs,
    maxDepth: 7,
    seed
  });
  return { move: result.move, elapsed: performance.now() - t0 };
}

// Issue #11. After the search deadline (budget minus a 180 ms buffer at 3000 ms), Max still
// ran the two-ply loop penalty on its top root moves: every reply gets a full eval and
// nothing in there reads the clock. It took 250-800 ms and pushed moves past the budget.
// The penalty is now computed once per root move and cached for the whole search, and it is
// not started for a new entry once the deadline has passed.
// Measured before the fix on these positions at a 3000 ms budget: +105, +62, +74 ms over
// the budget. After the fix the moves return about 165-180 ms inside it.
describe('Max stops post-search root adjustments at the deadline (issue #11)', () => {
  const budget = 3000;
  const cases = [
    [1, 28],
    [5, 28],
    [9, 28]
  ] as const;

  it('returns inside the nominal budget and still returns a legal move', () => {
    // Warm up so JIT cost on a cold runner does not count against the budget.
    timedMove(middlegame(1, 28), 1, 400);
    for (const [seed, plies] of cases) {
      const state = middlegame(seed, plies);
      const { move, elapsed } = timedMove(state, seed, budget);
      const legal = getAllLegalMoves(state, state.activeColor);
      expect(move).not.toBeNull();
      expect(legal.some((m) => JSON.stringify(m) === JSON.stringify(move))).toBe(true);
      expect(elapsed, `seed ${seed}/${plies} plies took ${elapsed.toFixed(0)}ms`).toBeLessThan(budget);
    }
  }, 60000);
});
