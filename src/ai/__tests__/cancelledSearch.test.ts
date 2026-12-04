import { describe, expect, it } from 'vitest';
import { findBestMoveTimed, type SearchInstrumentation } from '../search';
import { addPiece, createEmptyState, GameState, type Move } from '../../rules';

function sq(name: string) {
  return { file: 'abcdefgh'.indexOf(name[0]), rank: Number(name[1]) - 1 };
}

function build(pieces: Array<[Parameters<typeof addPiece>[1], 'w' | 'b', string]>, active: 'w' | 'b'): GameState {
  const state = createEmptyState();
  for (const [type, color, at] of pieces) addPiece(state, type, color, sq(at), true);
  state.activeColor = active;
  return state;
}

// Rook endgames: few pieces keep a Max search to well under a second at depth 2, so the
// test needs no wall-clock timing at all.
const POSITIONS: Record<string, GameState> = {
  'rook endgame, white to move': build(
    [
      ['king', 'w', 'g1'], ['rook', 'w', 'a1'], ['pawn', 'w', 'f2'], ['pawn', 'w', 'g2'],
      ['king', 'b', 'g8'], ['rook', 'b', 'd8'], ['pawn', 'b', 'f7'], ['pawn', 'b', 'g7']
    ],
    'w'
  ),
  'rook endgame, black to move': build(
    [
      ['king', 'w', 'g1'], ['rook', 'w', 'e1'], ['pawn', 'w', 'f2'], ['pawn', 'w', 'h2'],
      ['king', 'b', 'g8'], ['rook', 'b', 'a8'], ['pawn', 'b', 'f7'], ['pawn', 'b', 'h7'], ['pawn', 'b', 'a6']
    ],
    'b'
  )
};

type Progress = Array<{ depth: number; move: Move | null; polls: number }>;

// Deterministic: the stop signal is a poll counter (`stopRequested`) and the clock is frozen,
// so no wall-clock time is involved. A control run records the best move and poll count for
// each completed depth. A second run with the same seed is then cancelled part-way through
// the next depth. Iterations before the cancel are identical in both runs.
function run(state: GameState, maxDepth: number, stopAfterPolls: number, instrumentation?: SearchInstrumentation) {
  const rng = (() => {
    let s = 7;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
  })();
  let polls = 0;
  const progress: Progress = [];
  const started: number[] = [];
  const move = findBestMoveTimed(state, state.activeColor, {
    maxDepth,
    maxTimeMs: 600_000,
    rng,
    maxThinking: true,
    now: () => 0,
    stopRequested: () => {
      polls += 1;
      return polls > stopAfterPolls;
    },
    onDepth: (d) => started.push(d),
    onProgress: (p) => progress.push({ depth: p.depth, move: p.move, polls }),
    instrumentation
  });
  return { move, progress, started };
}

describe('cancelled search returns the last completed iteration', () => {
  for (const [name, state] of Object.entries(POSITIONS)) {
    it(`plays the depth-2 move when cancelled during depth 3 (${name})`, () => {
      const control = run(state, 2, Number.POSITIVE_INFINITY);
      expect(control.progress.map((p) => p.depth)).toEqual([1, 2]);
      const depth2 = control.progress[1];
      expect(depth2.move).not.toBeNull();

      const instrumentation = {} as SearchInstrumentation;
      const cancelled = run(state, 3, depth2.polls + 25, instrumentation);

      expect(cancelled.started).toEqual([1, 2, 3]); // depth 3 really began
      expect(cancelled.progress.map((p) => p.depth)).toEqual([1, 2]); // and never completed
      expect(instrumentation.depthCompleted).toBe(2);
      expect(instrumentation.hardStopUsed).toBe(true);
      expect(instrumentation.stopReason).toBe('external_cancel');
      expect(instrumentation.fallbackUsed).toBe(false);
      // The move is the depth-2 move: not a partial depth-3 move, not the first-legal fallback.
      expect(cancelled.move).toEqual(depth2.move);
    });

    it(`plays the depth-1 move when cancelled during depth 2 (${name})`, () => {
      const control = run(state, 1, Number.POSITIVE_INFINITY);
      const depth1 = control.progress[0];

      const instrumentation = {} as SearchInstrumentation;
      const cancelled = run(state, 2, depth1.polls + 10, instrumentation);

      expect(cancelled.started).toEqual([1, 2]);
      expect(cancelled.progress.map((p) => p.depth)).toEqual([1]);
      expect(instrumentation.depthCompleted).toBe(1);
      expect(instrumentation.hardStopUsed).toBe(true);
      expect(instrumentation.stopReason).toBe('external_cancel');
      expect(instrumentation.fallbackUsed).toBe(false);
      expect(cancelled.move).toEqual(depth1.move);
    });
  }
});
