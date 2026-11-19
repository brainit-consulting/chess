import {
  Color,
  GameState,
  Piece,
  Move,
  getAllLegalMoves,
  getPieceAt,
  getPositionKey,
  isInCheck,
  isSquareAttacked,
  findKingSquare,
  applyMove
} from '../rules';
import { PIECE_VALUES, evaluateState } from './evaluate';
import {
  ensureAccumulator,
  getNnueWeights,
  updateAccumulatorForMove
} from './nnue';

type SearchOptions = {
  depth: number;
  rng: () => number;
  // Max timed searches: two-ply loop penalty per root move, keyed by moveCacheKey. The penalty
  // depends only on the root position and the move, so it is the same in every iteration.
  twoPlyCache?: Map<string, number>;
  // Pure "deadline has passed" check, Max timed searches only. A root move whose two-ply
  // penalty is not cached yet is not computed once this is true.
  pastDeadline?: () => boolean;
  legalMoves?: Move[];
  playForWin?: boolean;
  recentPositions?: string[];
  repetitionPenalty?: number;
  repetitionPenaltyScale?: number;
  hardRepetitionNudgeScale?: number;
  contemptCp?: number;
  microQuiescenceDepth?: number;
  topMoveWindow?: number;
  fairnessWindow?: number;
  maxThinking?: boolean;
  repetitionAvoidWindow?: number;
  repeatBanWindowCp?: number;
  drawHoldThreshold?: number;
  twoPlyRepeatPenalty?: number;
  twoPlyRepeatTopN?: number;
  rootDiagnostics?: boolean;
  usePvs?: boolean;
  tt?: TtStore;
  ordering?: OrderingState;
  nnueMix?: number;
  maxTimeMs?: number;
  now?: () => number;
  stopRequested?: () => boolean;
  instrumentation?: SearchInstrumentation;
};

export type SearchInstrumentation = {
  nodes: number;
  cutoffs: number;
  depthCompleted: number;
  durationMs: number;
  nps: number;
  fallbackUsed: boolean;
  softStopUsed: boolean;
  hardStopUsed: boolean;
  stopReason: 'none' | 'pre_iter_gate' | 'mid_search_deadline' | 'external_cancel';
  budgetMs: number | null;
  effectiveBudgetMs: number | null;
};

type StopReason = SearchInstrumentation['stopReason'];

const MATE_SCORE = 20000;
const DEFAULT_REPETITION_PENALTY = 15;
const REPETITION_SLIGHT_ADVANTAGE = 20;
const REPETITION_STRONG_ADVANTAGE = 120;
const REPETITION_CLEAR_DISADVANTAGE = -120;
const REPETITION_STRONG_MULTIPLIER = 3;
const REPETITION_SLIGHT_MULTIPLIER = 1;
const REPETITION_NEUTRAL_MULTIPLIER = 0.5;
const REPETITION_LOOP_MULTIPLIER = 1.5;
const REPETITION_NEAR_MULTIPLIER = 1;
const REPETITION_TWOFOLD_MULTIPLIER = 2.2;
const REPETITION_THREEFOLD_MULTIPLIER = 4;
const REPETITION_TIEBREAK_WINDOW = 15;
const REPETITION_HARD_NUDGE_ADVANTAGE = 30;
const REPETITION_HARD_NUDGE_WINDOW = 10;
const REPETITION_HARD_NUDGE_THREEFOLD_MULTIPLIER = 1.5;
const REPETITION_ESCAPE_MARGIN = 150;
const REPETITION_AVOID_LOSS_THRESHOLD = -200;
const DRAWISH_REPEAT_PENALTY_CP = 15;
const DRAWISH_REPEAT_THRESHOLD = 80;
const DRAWISH_REPEAT_LOSS_THRESHOLD = -150;
const ROOT_BACKTRACK_PENALTY_CP = 12;
const BACKTRACK_ESCAPE_MARGIN = 150;
const ROOT_THREEFOLD_PENALTY_CP = 40;
const DRAW_HOLD_THRESHOLD_DEFAULT = -80;
const TWO_PLY_REPEAT_TOP_N_DEFAULT = 6;
const ROOT_DIAGNOSTICS_TOP_N = 5;
const HARD_TT_SIZE = 4096;
const HARD_MICRO_QUIESCENCE_MAX_DEPTH = 2;
const FORCING_EXTENSION_MAX_DEPTH = 2;
const FORCING_EXTENSION_MAX_PLY = 6;
const MAX_CHECK_EXTENSION_PLY_LIMIT = 30;
const DEFAULT_TOP_MOVE_WINDOW = 10;
const DEFAULT_FAIRNESS_WINDOW = 25;
const DEFAULT_ASPIRATION_WINDOW = 35;
const DEFAULT_ASPIRATION_MAX_RETRIES = 3;
const SEE_ORDER_PENALTY_THRESHOLD = -200;
const SEE_ORDER_PENALTY_BASE = 400;
const SEE_QUIESCENCE_PRUNE_THRESHOLD = -350;
const ROOT_MAJOR_HANG_SEE_THRESHOLD = 0;
const COUNTERMOVE_BONUS = 900;
const HARD_HISTORY_BONUS_CAP = 250;
const MAX_HISTORY_BONUS_CAP = 1000;
const RECAPTURE_ORDER_BONUS = 25;
const CHECK_EVASION_CAPTURE_BONUS = 2000;
const CHECK_EVASION_BLOCK_BONUS = 1000;
const CHECK_EVASION_KING_MOVE_PENALTY = 200;
const CHECK_EVASION_KING_INTO_ATTACK_PENALTY = 800;
const PROGRESS_BONUS_MINOR = 6;
const PROGRESS_BONUS_CASTLE = 8;
const PROGRESS_BONUS_KING_SAFETY = 4;
const PROGRESS_BONUS_PAWN = 3;
const PROGRESS_BONUS_PAWN_ADVANCED = 3;
const ROOK_SHUFFLE_PENALTY = 6;
const LMR_MIN_DEPTH = 4;
const LMR_START_MOVE = 3;
const LMR_REDUCTION = 1;
const NULL_MOVE_MIN_DEPTH = 3;
const NULL_MOVE_REDUCTION = 2;
const NULL_MOVE_ADAPTIVE_DEPTH = 6;
const NULL_MOVE_ADAPTIVE_REDUCTION = 3;
const NULL_MOVE_MIN_MATERIAL = 1200;
const QUIESCENCE_MAX_DEPTH = 4;
const DEADLINE_BUFFER_MIN_MS = 60;
const DEADLINE_BUFFER_MAX_MS = 250;
const DEADLINE_BUFFER_RATIO = 0.06;
const SE_MIN_DEPTH = 1;
const SE_TT_DEPTH_MARGIN = 3;
const SE_MARGIN_PER_DEPTH = 3;
const IID_MIN_DEPTH = 4;
const IID_REDUCTION = 2;

type TTFlag = 'exact' | 'alpha' | 'beta';

type TTEntry = {
  depth: number;
  score: number;
  flag: TTFlag;
  bestMove?: Move;
};

function getDeadlineBufferMs(maxTimeMs: number): number {
  const scaled = Math.floor(maxTimeMs * DEADLINE_BUFFER_RATIO);
  return Math.min(DEADLINE_BUFFER_MAX_MS, Math.max(DEADLINE_BUFFER_MIN_MS, scaled));
}

type TtStore = {
  get: (key: string) => TTEntry | undefined;
  set: (key: string, entry: TTEntry) => void;
  size?: number;
};

type HardTTEntry = TTEntry & {
  key: string;
};

class HardTT implements TtStore {
  public size = 0;
  private entries: (HardTTEntry | null)[];
  private mask: number;

  constructor(size: number) {
    const capacity = Math.max(2, nextPowerOfTwo(size));
    this.entries = new Array(capacity).fill(null);
    this.mask = capacity - 1;
  }

  get(key: string): TTEntry | undefined {
    const entry = this.entries[hashPositionKey(key) & this.mask];
    if (entry && entry.key === key) {
      return entry;
    }
    return undefined;
  }

  set(key: string, entry: TTEntry): void {
    const index = hashPositionKey(key) & this.mask;
    const slot = this.entries[index];
    if (slot && slot.key === key) {
      slot.depth = entry.depth;
      slot.score = entry.score;
      slot.flag = entry.flag;
      slot.bestMove = entry.bestMove;
      return;
    }
    this.entries[index] = { ...entry, key };
    if (!slot) {
      this.size += 1;
    }
  }
}

function hashPositionKey(key: string): number {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) | 0;
  }
  return hash >>> 0;
}

function nextPowerOfTwo(value: number): number {
  let power = 1;
  while (power < value) {
    power <<= 1;
  }
  return power;
}

export function createHardTt(): TtStore {
  return new HardTT(HARD_TT_SIZE);
}

function getTtSize(tt?: TtStore): number | undefined {
  return tt && typeof tt.size === 'number' ? tt.size : undefined;
}

type RootScore = {
  move: Move;
  baseScore: number;
  score: number;
  repeatCount: number;
  isRepeat: boolean;
  givesCheck: boolean;
};

type RootMoveReason =
  | 'repeat-best-no-close-alt'
  | 'avoid-repeat-within-window'
  | 'losing-allow-repeat'
  | 'non-repeat-best';

export type RootDiagnostics = {
  rootTopMoves: {
    move: Move;
    score: number;
    baseScore: number;
    isRepeat: boolean;
    repeatCount: number;
  }[];
  chosenMoveReason: RootMoveReason;
  bestRepeatKind: 'none' | 'near-repetition' | 'threefold';
  bestIsRepeat: boolean;
};

function buildPositionCounts(positions: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const key of positions) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function getRepetitionPenaltyMultiplier(score: number): number {
  if (score <= REPETITION_CLEAR_DISADVANTAGE) {
    return 0;
  }
  if (score >= REPETITION_STRONG_ADVANTAGE) {
    return REPETITION_STRONG_MULTIPLIER;
  }
  if (score >= REPETITION_SLIGHT_ADVANTAGE) {
    return REPETITION_SLIGHT_MULTIPLIER;
  }
  return REPETITION_NEUTRAL_MULTIPLIER;
}

function applyRepetitionPolicy(
  scores: RootScore[],
  options: SearchOptions,
  playForWin: boolean
): RootScore[] {
  if (!playForWin) {
    return scores;
  }
  if (scores.length <= 1) {
    return scores;
  }
  const scale = options.repetitionPenaltyScale ?? 0;
  if (scale <= 0) {
    return scores;
  }
  const drawHoldThreshold = options.drawHoldThreshold ?? DRAW_HOLD_THRESHOLD_DEFAULT;
  const repeating = scores.filter((entry) => entry.isRepeat);
  if (repeating.length === 0) {
    return scores;
  }
  const nonRepeating = scores.filter((entry) => !entry.isRepeat);
  if (nonRepeating.length === 0) {
    return scores;
  }
  const bestNonRepeat = Math.max(...nonRepeating.map((entry) => entry.baseScore));
  const bestRepeat = Math.max(...repeating.map((entry) => entry.baseScore));
  if (
    bestNonRepeat <= REPETITION_AVOID_LOSS_THRESHOLD &&
    bestRepeat - bestNonRepeat >= REPETITION_ESCAPE_MARGIN
  ) {
    return scores;
  }
  const basePenalty = options.repetitionPenalty ?? DEFAULT_REPETITION_PENALTY;
  const maxThinking = Boolean(options.maxThinking);

  return scores.map((entry) => {
    if (!entry.isRepeat) {
      return entry;
    }
    if (entry.baseScore < drawHoldThreshold) {
      return entry;
    }
    const advantageMultiplier = getRepetitionPenaltyMultiplier(entry.baseScore);
    if (advantageMultiplier <= 0) {
      return entry;
    }
    const repeatMultiplier =
      entry.repeatCount >= 2
        ? REPETITION_THREEFOLD_MULTIPLIER
        : entry.repeatCount === 1
          ? REPETITION_TWOFOLD_MULTIPLIER
          : REPETITION_NEAR_MULTIPLIER;
    let penalty = basePenalty * scale * advantageMultiplier * repeatMultiplier;
    if (maxThinking && entry.repeatCount >= 2) {
      penalty *= REPETITION_LOOP_MULTIPLIER;
    }
    return { ...entry, score: entry.score - penalty };
  });
}

function applyRootContempt(
  scores: RootScore[],
  options: SearchOptions,
  playForWin: boolean
): RootScore[] {
  if (!playForWin) {
    return scores;
  }
  const contempt = options.contemptCp ?? 0;
  if (contempt <= 0) {
    return scores;
  }
  const drawHoldThreshold = options.drawHoldThreshold ?? DRAW_HOLD_THRESHOLD_DEFAULT;
  return scores.map((entry) => {
    if (!entry.isRepeat || entry.baseScore < drawHoldThreshold) {
      return entry;
    }
    return { ...entry, score: entry.score - contempt };
  });
}

function applyDrawishRepeatPenalty(
  scores: RootScore[],
  options: SearchOptions,
  playForWin: boolean
): RootScore[] {
  if (!playForWin) {
    return scores;
  }
  if (scores.length <= 1) {
    return scores;
  }
  const nonRepeating = scores.filter((entry) => !entry.isRepeat);
  if (nonRepeating.length === 0) {
    return scores;
  }
  return scores.map((entry) => {
    if (!entry.isRepeat) {
      return entry;
    }
    if (entry.givesCheck) {
      return entry;
    }
    if (entry.baseScore <= DRAWISH_REPEAT_LOSS_THRESHOLD) {
      return entry;
    }
    if (Math.abs(entry.baseScore) > DRAWISH_REPEAT_THRESHOLD) {
      return entry;
    }
    return { ...entry, score: entry.score - DRAWISH_REPEAT_PENALTY_CP };
  });
}

function getRepetitionTieBreakCandidates(
  scores: RootScore[],
  options: SearchOptions,
  playForWin: boolean
): RootScore[] | null {
  if (!playForWin) {
    return null;
  }
  const scale = options.repetitionPenaltyScale ?? 0;
  const hardNudgeScale = options.hardRepetitionNudgeScale ?? 0;
  if (scale <= 0 && hardNudgeScale <= 0) {
    return null;
  }
  let bestEntry = scores[0];
  for (const entry of scores) {
    if (entry.score > bestEntry.score) {
      bestEntry = entry;
    }
  }
  const drawHoldThreshold = options.drawHoldThreshold ?? DRAW_HOLD_THRESHOLD_DEFAULT;
  if (!bestEntry.isRepeat || bestEntry.baseScore < drawHoldThreshold) {
    return null;
  }
  let tieBreakWindow = REPETITION_TIEBREAK_WINDOW * scale;
  if (
    !options.maxThinking &&
    hardNudgeScale > 0 &&
    bestEntry.baseScore >= REPETITION_HARD_NUDGE_ADVANTAGE &&
    bestEntry.repeatCount > 0
  ) {
    const nudgeMultiplier =
      bestEntry.repeatCount >= 2 ? REPETITION_HARD_NUDGE_THREEFOLD_MULTIPLIER : 1;
    tieBreakWindow += REPETITION_HARD_NUDGE_WINDOW * hardNudgeScale * nudgeMultiplier;
  }
  if (tieBreakWindow <= 0) {
    return null;
  }
  const candidates = scores.filter(
    (entry) =>
      !entry.isRepeat &&
      entry.baseScore >= bestEntry.baseScore - tieBreakWindow &&
      entry.baseScore >= drawHoldThreshold
  );
  return candidates.length > 0 ? candidates : null;
}

// Test-only: expose repetition policy logic with synthetic scores.
export function applyRepetitionPolicyForTest(
  scores: {
    move: Move;
    baseScore: number;
    score: number;
    repeatCount: number;
    isRepeat: boolean;
  }[],
  options: {
    repetitionPenalty?: number;
    repetitionPenaltyScale?: number;
    hardRepetitionNudgeScale?: number;
    maxThinking?: boolean;
    drawHoldThreshold?: number;
    recentPositions?: string[];
  },
  playForWin: boolean
): {
  move: Move;
  baseScore: number;
  score: number;
  repeatCount: number;
  isRepeat: boolean;
}[] {
  return applyRepetitionPolicy(scores as RootScore[], options as SearchOptions, playForWin);
}

// Test-only: expose root contempt adjustments with synthetic scores.
export function applyRootContemptForTest(
  scores: {
    move: Move;
    baseScore: number;
    score: number;
    repeatCount: number;
    isRepeat: boolean;
    givesCheck?: boolean;
  }[],
  options: {
    contemptCp?: number;
    drawHoldThreshold?: number;
    recentPositions?: string[];
  },
  playForWin: boolean
): {
  move: Move;
  baseScore: number;
  score: number;
  repeatCount: number;
  isRepeat: boolean;
}[] {
  return applyRootContempt(scores as RootScore[], options as SearchOptions, playForWin);
}

// Test-only: expose drawish repeat penalty logic with synthetic scores.
export function applyDrawishRepeatPenaltyForTest(
  scores: {
    move: Move;
    baseScore: number;
    score: number;
    repeatCount: number;
    isRepeat: boolean;
    givesCheck?: boolean;
  }[],
  options: {
    recentPositions?: string[];
  },
  playForWin: boolean
): {
  move: Move;
  baseScore: number;
  score: number;
  repeatCount: number;
  isRepeat: boolean;
  givesCheck?: boolean;
}[] {
  return applyDrawishRepeatPenalty(scores as RootScore[], options as SearchOptions, playForWin);
}

// Test-only: expose root backtrack penalty logic with synthetic scores.
export function applyRootBacktrackPenaltyForTest(
  state: GameState,
  color: Color,
  scores: {
    move: Move;
    baseScore: number;
    score: number;
    repeatCount: number;
    isRepeat: boolean;
    givesCheck?: boolean;
  }[]
): {
  move: Move;
  baseScore: number;
  score: number;
  repeatCount: number;
  isRepeat: boolean;
  givesCheck?: boolean;
}[] {
  return applyRootBacktrackPenalty(state, color, scores as RootScore[]);
}

// Test-only: expose root threefold avoidance with synthetic scores.
export function applyRootThreefoldAvoidanceForTest(
  state: GameState,
  color: Color,
  scores: {
    move: Move;
    baseScore: number;
    score: number;
    repeatCount: number;
    isRepeat: boolean;
    givesCheck?: boolean;
  }[],
  options: {
    recentPositions?: string[];
    drawHoldThreshold?: number;
  },
  playForWin: boolean
): {
  move: Move;
  baseScore: number;
  score: number;
  repeatCount: number;
  isRepeat: boolean;
  givesCheck?: boolean;
}[] {
  return applyRootThreefoldAvoidance(
    state,
    color,
    scores as RootScore[],
    options as SearchOptions,
    playForWin
  );
}

// Test-only: expose repetition tie-break candidates with synthetic scores.
export function getRepetitionTieBreakCandidatesForTest(
  scores: {
    move: Move;
    baseScore: number;
    score: number;
    repeatCount: number;
    isRepeat: boolean;
  }[],
  options: {
    repetitionPenaltyScale?: number;
    hardRepetitionNudgeScale?: number;
    maxThinking?: boolean;
    recentPositions?: string[];
  },
  playForWin: boolean
): {
  move: Move;
  baseScore: number;
  score: number;
  repeatCount: number;
  isRepeat: boolean;
}[] {
  return (
    getRepetitionTieBreakCandidates(
      scores as RootScore[],
      options as SearchOptions,
      playForWin
    ) ?? []
  );
}

function enforceRootRepetitionAvoidance(
  windowed: RootScore[],
  adjustedScores: RootScore[],
  options: SearchOptions,
  playForWin: boolean
): RootScore[] {
  if (!playForWin || windowed.length === 0) {
    return windowed;
  }
  const avoidWindow = options.repeatBanWindowCp ?? options.repetitionAvoidWindow ?? 0;
  if (avoidWindow <= 0) {
    return windowed;
  }
  let bestEntry = adjustedScores[0];
  for (const entry of adjustedScores) {
    if (entry.score > bestEntry.score) {
      bestEntry = entry;
    }
  }
  const drawHoldThreshold = options.drawHoldThreshold ?? DRAW_HOLD_THRESHOLD_DEFAULT;
  if (!bestEntry.isRepeat || bestEntry.baseScore < drawHoldThreshold) {
    return windowed;
  }
  // When best entry's baseScore is non-finite (e.g., forced move / time cutoff),
  // fall back to accepting any non-repeat above the clear disadvantage threshold
  const banThreshold = Number.isFinite(bestEntry.baseScore)
    ? bestEntry.baseScore - avoidWindow
    : REPETITION_CLEAR_DISADVANTAGE;
  const candidates = adjustedScores
    .filter(
      (entry) =>
        !entry.isRepeat &&
        entry.baseScore >= banThreshold &&
        entry.baseScore > REPETITION_CLEAR_DISADVANTAGE
    )
    .sort((a, b) => b.baseScore - a.baseScore || b.score - a.score);
  if (candidates.length === 0) {
    return windowed;
  }
  const bestNonRepeat = candidates[0];
  return adjustedScores.filter((entry) => entry.move === bestNonRepeat.move);
}

function getRepeatKind(entry: RootScore): 'none' | 'near-repetition' | 'threefold' {
  if (!entry.isRepeat) {
    return 'none';
  }
  return entry.repeatCount >= 2 ? 'threefold' : 'near-repetition';
}

function getBestRootScore(scores: RootScore[]): RootScore {
  let best = scores[0];
  for (const entry of scores) {
    if (entry.score > best.score || (entry.score === best.score && entry.baseScore > best.baseScore)) {
      best = entry;
    }
  }
  return best;
}

function buildRootDiagnostics(
  scores: RootScore[],
  chosen: RootScore,
  options: SearchOptions,
  playForWin: boolean
): RootDiagnostics {
  const sorted = [...scores].sort(
    (a, b) => b.score - a.score || b.baseScore - a.baseScore
  );
  const topMoves = sorted.slice(0, ROOT_DIAGNOSTICS_TOP_N).map((entry) => ({
    move: entry.move,
    score: entry.score,
    baseScore: entry.baseScore,
    isRepeat: entry.isRepeat,
    repeatCount: entry.repeatCount
  }));
  const bestEntry = getBestRootScore(scores);
  const drawHoldThreshold = options.drawHoldThreshold ?? DRAW_HOLD_THRESHOLD_DEFAULT;
  let reason: RootMoveReason = 'non-repeat-best';
  if (playForWin) {
    if (chosen.isRepeat) {
      reason =
        chosen.baseScore < drawHoldThreshold
          ? 'losing-allow-repeat'
          : 'repeat-best-no-close-alt';
    } else if (bestEntry.isRepeat) {
      reason = 'avoid-repeat-within-window';
    } else {
      reason = 'non-repeat-best';
    }
  }
  return {
    rootTopMoves: topMoves,
    chosenMoveReason: reason,
    bestRepeatKind: getRepeatKind(bestEntry),
    bestIsRepeat: bestEntry.isRepeat
  };
}

function orderRootMovesForRepeatAvoidance(
  state: GameState,
  color: Color,
  moves: Move[],
  options: SearchOptions,
  playForWin: boolean
): Move[] {
  if (!playForWin) {
    return moves;
  }
  const repetitionKeys =
    options.recentPositions?.length
      ? options.recentPositions
      : state.positionCounts
        ? Array.from(state.positionCounts.keys())
        : [];
  if (repetitionKeys.length === 0) {
    return moves;
  }
  const drawHoldThreshold = options.drawHoldThreshold ?? DRAW_HOLD_THRESHOLD_DEFAULT;
  const baseEval = evaluateState(state, color, {
    maxThinking: Boolean(options.maxThinking),
    nnueMix: options.nnueMix
  });
  if (baseEval < drawHoldThreshold) {
    return moves;
  }
  const recentSet = new Set(repetitionKeys);
  const annotated = moves.map((move, index) => {
    const quietCandidate = !move.promotion && !isCaptureMove(state, move);
    if (!quietCandidate) {
      return { move, index, deprioritize: false };
    }
    const next = cloneStateForMove(state);
    next.activeColor = color;
    applyMoveWithNnue(next, move);
    const givesCheck = isInCheck(next, opponentColor(color));
    if (givesCheck) {
      return { move, index, deprioritize: false };
    }
    const repeatKey = getPositionKey(next);
    return { move, index, deprioritize: recentSet.has(repeatKey) };
  });
  if (!annotated.some((entry) => entry.deprioritize)) {
    return moves;
  }
  annotated.sort((a, b) => {
    if (a.deprioritize !== b.deprioritize) {
      return a.deprioritize ? 1 : -1;
    }
    return a.index - b.index;
  });
  return annotated.map((entry) => entry.move);
}

function filterRootMovesForQuietMajorHang(
  state: GameState,
  color: Color,
  moves: Move[],
  maxThinking: boolean
): Move[] {
  if (!maxThinking) {
    return moves;
  }
  if (moves.length <= 1) {
    return moves;
  }
  let hasSafe = false;
  const safeMoves: Move[] = [];
  for (const move of moves) {
    const movingPiece = getPieceAt(state, move.from);
    if (!movingPiece) {
      safeMoves.push(move);
      hasSafe = true;
      continue;
    }
    const next = cloneStateForMove(state);
    next.activeColor = color;
    applyMoveWithNnue(next, move);
    const givesCheck = isInCheck(next, opponentColor(color));
    const quiet =
      !isCaptureMove(state, move) &&
      !move.promotion &&
      !givesCheck;
    if (!quiet) {
      safeMoves.push(move);
      hasSafe = true;
      continue;
    }
    if (movingPiece.type !== 'queen' && movingPiece.type !== 'rook') {
      safeMoves.push(move);
      hasSafe = true;
      continue;
    }
    const movedId = next.board[move.to.rank]?.[move.to.file];
    if (!movedId) {
      safeMoves.push(move);
      hasSafe = true;
      continue;
    }
    const opponentMoves = getAllLegalMoves(next, opponentColor(color));
    let unsafe = false;
    for (const reply of opponentMoves) {
      if (reply.capturedId !== movedId) {
        continue;
      }
      const seeNet = seeLiteNet(next, reply, opponentColor(color));
      if (seeNet >= ROOT_MAJOR_HANG_SEE_THRESHOLD) {
        unsafe = true;
        break;
      }
    }
    if (unsafe) {
      continue;
    }
    safeMoves.push(move);
    hasSafe = true;
  }
  if (!hasSafe) {
    return moves;
  }
  return safeMoves;
}

function getProgressBias(
  state: GameState,
  move: Move,
  color: Color,
  baseScore: number,
  options: SearchOptions,
  playForWin: boolean,
  givesCheck: boolean,
  repeatCount: number
): number {
  if (!playForWin) {
    return 0;
  }
  const drawHoldThreshold = options.drawHoldThreshold ?? DRAW_HOLD_THRESHOLD_DEFAULT;
  if (baseScore < drawHoldThreshold) {
    return 0;
  }
  if (isCaptureMove(state, move) || move.promotion || givesCheck) {
    return 0;
  }
  const movingPiece = getPieceAt(state, move.from);
  if (!movingPiece) {
    return 0;
  }

  let bias = 0;

  if (move.isCastle) {
    bias += PROGRESS_BONUS_CASTLE;
  }

  if ((movingPiece.type === 'knight' || movingPiece.type === 'bishop') && !movingPiece.hasMoved) {
    const startRank = color === 'w' ? 0 : 7;
    if (state.fullmoveNumber <= 12 && move.from.rank === startRank && move.to.rank !== startRank) {
      bias += PROGRESS_BONUS_MINOR;
    }
  }

  if (!move.isCastle && movingPiece.type === 'king') {
    const fromCenter = move.from.file >= 2 && move.from.file <= 4;
    const toFlank = move.to.file <= 1 || move.to.file >= 6;
    if (fromCenter && toFlank) {
      bias += PROGRESS_BONUS_KING_SAFETY;
    }
  }

  if (movingPiece.type === 'pawn') {
    const forward = color === 'w' ? 1 : -1;
    if ((move.to.rank - move.from.rank) * forward > 0) {
      bias += PROGRESS_BONUS_PAWN;
      if ((color === 'w' && move.to.rank >= 4) || (color === 'b' && move.to.rank <= 3)) {
        bias += PROGRESS_BONUS_PAWN_ADVANCED;
      }
    }
  }

  if (movingPiece.type === 'rook' && repeatCount > 0) {
    bias -= ROOK_SHUFFLE_PENALTY;
  }

  return bias;
}

function isRootBacktrackMove(previousMove: Move | null | undefined, move: Move): boolean {
  if (!previousMove) {
    return false;
  }
  return (
    move.from.file === previousMove.to.file &&
    move.from.rank === previousMove.to.rank &&
    move.to.file === previousMove.from.file &&
    move.to.rank === previousMove.from.rank
  );
}

function applyRootBacktrackPenalty(
  state: GameState,
  color: Color,
  scores: RootScore[]
): RootScore[] {
  const previousMove = state.lastMoveByColor?.[color] ?? null;
  if (!previousMove) {
    return scores;
  }
  if (isInCheck(state, color)) {
    return scores;
  }

  let bestNonBacktrack: number | null = null;
  for (const entry of scores) {
    if (!isRootBacktrackMove(previousMove, entry.move)) {
      if (bestNonBacktrack === null || entry.baseScore > bestNonBacktrack) {
        bestNonBacktrack = entry.baseScore;
      }
    }
  }
  if (bestNonBacktrack === null) {
    return scores;
  }

  return scores.map((entry) => {
    if (!isRootBacktrackMove(previousMove, entry.move)) {
      return entry;
    }
    if (entry.givesCheck) {
      return entry;
    }
    if (entry.baseScore <= DRAWISH_REPEAT_LOSS_THRESHOLD) {
      return entry;
    }
    if (Math.abs(entry.baseScore) > DRAWISH_REPEAT_THRESHOLD) {
      return entry;
    }
    if (getMateInfo(entry.baseScore)) {
      return entry;
    }
    if (bestNonBacktrack < entry.baseScore - BACKTRACK_ESCAPE_MARGIN) {
      return entry;
    }
    return { ...entry, score: entry.score - ROOT_BACKTRACK_PENALTY_CP };
  });
}

function applyRootThreefoldAvoidance(
  state: GameState,
  color: Color,
  scores: RootScore[],
  options: SearchOptions,
  playForWin: boolean
): RootScore[] {
  const hasRepetitionContext = Boolean(options.recentPositions?.length || state.positionCounts);
  const allowForMode = playForWin || Boolean(options.maxThinking);
  if (!allowForMode || !hasRepetitionContext) {
    return scores;
  }
  if (isInCheck(state, color)) {
    return scores;
  }
  const drawHoldThreshold = options.drawHoldThreshold ?? DRAW_HOLD_THRESHOLD_DEFAULT;
  let bestNonThreefold: number | null = null;
  for (const entry of scores) {
    if (entry.repeatCount < 2) {
      if (bestNonThreefold === null || entry.baseScore > bestNonThreefold) {
        bestNonThreefold = entry.baseScore;
      }
    }
  }
  if (bestNonThreefold === null) {
    return scores;
  }

  return scores.map((entry) => {
    if (entry.repeatCount < 2) {
      return entry;
    }
    if (entry.givesCheck) {
      return entry;
    }
    if (getMateInfo(entry.baseScore)) {
      return entry;
    }
    if (entry.baseScore <= drawHoldThreshold) {
      return entry;
    }
    if (bestNonThreefold < entry.baseScore - BACKTRACK_ESCAPE_MARGIN) {
      return entry;
    }
    return { ...entry, score: entry.score - ROOT_THREEFOLD_PENALTY_CP };
  });
}

// Debug counters for the two-ply penalty after the deadline (not part of any normal output).
// calls: calls of applyTwoPlyLoopPenalty with a pastDeadline check.
// callsWithUncached: calls where at least one eligible root move had no cached penalty after the deadline.
// uncachedEntries: such root moves, summed over calls.
// reranks: penalties computed after the deadline because the top-ranked entry had none.
// dropped: calls where two re-ranks were not enough and the entries without a penalty were dropped.
const twoPlyDebug = { calls: 0, callsWithUncached: 0, uncachedEntries: 0, reranks: 0, dropped: 0 };

export function getTwoPlyDebugCounters(): Readonly<typeof twoPlyDebug> {
  return { ...twoPlyDebug };
}

export function resetTwoPlyDebugCounters(): void {
  twoPlyDebug.calls = 0;
  twoPlyDebug.callsWithUncached = 0;
  twoPlyDebug.uncachedEntries = 0;
  twoPlyDebug.reranks = 0;
  twoPlyDebug.dropped = 0;
}

// Most re-ranks (one penalty computation each, about 40-85 ms) allowed after the deadline.
const TWO_PLY_MAX_RERANKS_AFTER_DEADLINE = 2;

function moveCacheKey(move: Move): string {
  return `${move.from.file},${move.from.rank},${move.to.file},${move.to.rank},${move.promotion ?? ''}`;
}

function applyTwoPlyLoopPenalty(
  state: GameState,
  color: Color,
  scores: RootScore[],
  options: SearchOptions,
  playForWin: boolean,
  positionCounts?: Map<string, number>,
  cache?: Map<string, number>,
  pastDeadline?: () => boolean
): RootScore[] {
  const penaltyBase = options.twoPlyRepeatPenalty ?? 0;
  if (!playForWin || penaltyBase <= 0) {
    return scores;
  }
  const drawHoldThreshold = options.drawHoldThreshold ?? DRAW_HOLD_THRESHOLD_DEFAULT;
  const recentSet = new Set(options.recentPositions ?? []);
  const topN = options.twoPlyRepeatTopN ?? TWO_PLY_REPEAT_TOP_N_DEFAULT;
  const sorted = [...scores].sort((a, b) => b.score - a.score).slice(0, topN);

  const penalizedMoves = new Map<Move, number>();
  // Eligible entries that were not computed because the deadline had passed.
  const unresolved = new Map<Move, RootScore>();
  if (pastDeadline) {
    twoPlyDebug.calls += 1;
  }
  const compute = (entry: RootScore): number =>
    computeTwoPlyPenalty(
      state,
      color,
      entry,
      recentSet,
      positionCounts,
      penaltyBase,
      Boolean(options.maxThinking),
      options.nnueMix
    );
  for (const entry of sorted) {
    if (entry.baseScore < drawHoldThreshold) {
      continue;
    }
    // The penalty is a function of the root position and this move only (no depth, window or
    // score), so a value computed in an earlier iteration is the value for this one.
    const cacheKey = cache ? moveCacheKey(entry.move) : null;
    let penalty = cacheKey !== null ? cache?.get(cacheKey) : undefined;
    if (penalty === undefined) {
      // Not computed in an earlier iteration, and the deadline has passed: computing it costs
      // 40-100 ms of full evals with no clock check. Hold it back; it is only computed below
      // if it would end up ranked first.
      if (pastDeadline && pastDeadline()) {
        unresolved.set(entry.move, entry);
        continue;
      }
      penalty = compute(entry);
      if (cacheKey !== null) {
        cache?.set(cacheKey, penalty);
      }
    }
    if (penalty > 0) {
      penalizedMoves.set(entry.move, penalty);
    }
  }

  const applyPenalties = (): RootScore[] =>
    penalizedMoves.size === 0
      ? scores
      : scores.map((entry) => {
          const penalty = penalizedMoves.get(entry.move) ?? 0;
          if (penalty === 0) {
            return entry;
          }
          return { ...entry, score: entry.score - penalty };
        });

  let result = applyPenalties();
  if (unresolved.size === 0) {
    return result;
  }

  // The chosen move must carry its real penalty. If the entry ranked first has none (it was held
  // back above), compute it now and re-rank, at most TWO times. Held-back entries that do not
  // reach the top stay unpenalised, which does not change which move is picked.
  twoPlyDebug.callsWithUncached += 1;
  twoPlyDebug.uncachedEntries += unresolved.size;
  const topUnresolved = (): RootScore | undefined => {
    let top = -Infinity;
    for (const entry of result) {
      top = Math.max(top, entry.score);
    }
    return result.find((entry) => entry.score === top && unresolved.has(entry.move));
  };
  for (let round = 0; round < TWO_PLY_MAX_RERANKS_AFTER_DEADLINE; round += 1) {
    const top = topUnresolved();
    if (!top) {
      break;
    }
    const entry = unresolved.get(top.move) as RootScore;
    const penalty = compute(entry);
    if (cache) {
      cache.set(moveCacheKey(entry.move), penalty);
    }
    unresolved.delete(entry.move);
    if (penalty > 0) {
      penalizedMoves.set(entry.move, penalty);
    }
    twoPlyDebug.reranks += 1;
    result = applyPenalties();
  }
  if (topUnresolved()) {
    // Still no real penalty on the top entry: keep only entries that have one.
    const kept = result.filter((entry) => !unresolved.has(entry.move));
    if (kept.length > 0) {
      result = kept;
      twoPlyDebug.dropped += 1;
    }
  }
  return result;
}

// Exported for tests.
export const applyTwoPlyLoopPenaltyForTest = applyTwoPlyLoopPenalty;

function computeTwoPlyPenalty(
  state: GameState,
  color: Color,
  entry: RootScore,
  recentSet: Set<string>,
  positionCounts: Map<string, number> | undefined,
  penaltyBase: number,
  maxThinking: boolean,
  nnueMix?: number
): number {
  const next = cloneStateForMove(state);
  next.activeColor = color;
  applyMoveWithNnue(next, entry.move);
  const opponent = opponentColor(color);
  const replies = getAllLegalMoves(next, opponent);
  if (replies.length === 0) {
    return 0;
  }
  let worstScore = Infinity;
  let repeatKey: string | null = null;
  for (const reply of replies) {
    const follow = cloneStateForMove(next);
    follow.activeColor = opponent;
    applyMoveWithNnue(follow, reply);
    const key = getPositionKey(follow);
    const score = evaluateState(follow, color, { maxThinking, nnueMix });
    if (score < worstScore) {
      worstScore = score;
      repeatKey = key;
    }
  }
  if (!repeatKey) {
    return 0;
  }
  const repeatCount = positionCounts?.get(repeatKey) ?? 0;
  const isRepeat = recentSet.has(repeatKey) || repeatCount > 0;
  if (!isRepeat) {
    return 0;
  }
  const multiplier = (entry.repeatCount >= 2 ? 1.5 : 1) * (maxThinking ? 1.2 : 1);
  return penaltyBase * multiplier;
}

function storeRootTt(options: SearchOptions, state: GameState, move: Move, score: number): void {
  if (!options.tt) {
    return;
  }
  const key = getPositionKey(state);
  options.tt.set(key, {
    depth: options.depth,
    score,
    flag: 'exact',
    bestMove: move
  });
}

export type OrderingState = {
  killerMoves: { primary?: Move; secondary?: Move }[];
  history: number[];
  counterMoves: (Move | undefined)[];
};

export function createOrderingState(maxDepth: number): OrderingState {
  const maxPlies = Math.max(8, maxDepth + 6);
  return {
    killerMoves: Array.from({ length: maxPlies }, () => ({})),
    history: new Array(64 * 64).fill(0),
    counterMoves: new Array(64 * 64).fill(undefined)
  };
}

type TimedSearchOptions = Omit<SearchOptions, 'depth'> & {
  maxDepth: number;
  maxTimeMs: number;
  now?: () => number;
  onDepth?: (depth: number) => void;
  onProgress?: (update: { depth: number; move: Move | null; score: number | null }) => void;
  aspirationWindow?: number;
  aspirationMaxRetries?: number;
  // Tests only: recompute the two-ply penalty every iteration instead of caching it.
  disableTwoPlyCache?: boolean;
};

export type MateProbeScoredMove = {
  move: Move;
  score: number;
  baseScore: number;
  mateInPly: number | null;
  mateInMoves: number | null;
};

export type MateProbeReport = {
  move: Move | null;
  score: number | null;
  mateInPly: number | null;
  mateInMoves: number | null;
  depthCompleted: number;
  scoredMoves: MateProbeScoredMove[];
  rootDiagnostics?: RootDiagnostics;
  ttEntries?: number;
  aspirationRetries?: number;
};

export function findBestMove(state: GameState, color: Color, options: SearchOptions): Move | null {
  const legalMoves = options.legalMoves ?? getAllLegalMoves(state, color);
  if (legalMoves.length === 0) {
    if (options.instrumentation) {
      options.instrumentation.depthCompleted = 0;
      options.instrumentation.durationMs = 0;
      options.instrumentation.nps = 0;
      options.instrumentation.fallbackUsed = false;
      options.instrumentation.softStopUsed = false;
      options.instrumentation.hardStopUsed = false;
      options.instrumentation.stopReason = 'none';
    }
    return null;
  }

  const now = options.now ?? defaultNow;
  const start = options.maxTimeMs ? now() : 0;
  const bufferMs =
    options.maxTimeMs !== undefined ? getDeadlineBufferMs(options.maxTimeMs) : 0;
  const effectiveDeadline =
    options.maxTimeMs !== undefined
      ? start + Math.max(0, options.maxTimeMs - bufferMs)
      : 0;
  const instrumentation = options.instrumentation;
  const instrumentationStart = instrumentation ? now() : 0;
  if (instrumentation) {
    instrumentation.nodes = 0;
    instrumentation.cutoffs = 0;
    instrumentation.depthCompleted = options.depth;
    instrumentation.durationMs = 0;
    instrumentation.nps = 0;
    instrumentation.fallbackUsed = false;
    instrumentation.softStopUsed = false;
    instrumentation.hardStopUsed = false;
    instrumentation.stopReason = 'none';
    instrumentation.budgetMs = options.maxTimeMs ?? null;
    instrumentation.effectiveBudgetMs =
      options.maxTimeMs !== undefined ? Math.max(0, options.maxTimeMs - bufferMs) : null;
  }
  const finalizeInstrumentation = () => {
    if (!instrumentation) {
      return;
    }
    const duration = Math.max(0, now() - instrumentationStart);
    instrumentation.durationMs = duration;
    instrumentation.nps = duration > 0 ? (instrumentation.nodes * 1000) / duration : 0;
  };
  let nodeCounter = 0;
  const shouldStop = () => {
    if (options.stopRequested && options.stopRequested()) {
      return true;
    }
    if (options.maxTimeMs === undefined) {
      return false;
    }
    return now() >= effectiveDeadline;
  };
  const shouldStopChecked =
    options.maxTimeMs !== undefined || options.stopRequested
      ? () => {
          nodeCounter += 1;
          if ((nodeCounter & 63) !== 0) {
            return false;
          }
          return shouldStop();
        }
      : undefined;

  const ordering =
    options.ordering ?? (options.maxThinking ? createOrderingState(options.depth + 4) : undefined);
  const usePvs = options.usePvs ?? false;
  const playForWin = Boolean(options.playForWin && options.recentPositions?.length);
  const repeatPolicyActive = playForWin || Boolean(options.maxThinking);
  const preferred = options.tt ? options.tt.get(getPositionKey(state))?.bestMove : undefined;
  const orderedBase = orderMoves(state, legalMoves, color, options.rng, {
    preferred,
    maxThinking: options.maxThinking,
    ordering,
    ply: 0,
    prevMove: state.lastMove
  });
  const ordered = orderRootMovesForRepeatAvoidance(
    state,
    color,
    orderedBase,
    options,
    repeatPolicyActive
  );
  const rootOrdered = filterRootMovesForQuietMajorHang(
    state,
    color,
    ordered,
    options.maxThinking ?? false
  );
  let bestSoFar: Move | null = rootOrdered[0] ?? ordered[0] ?? legalMoves[0] ?? null;
  const positionCounts = options.recentPositions?.length
    ? buildPositionCounts(options.recentPositions ?? [])
    : state.positionCounts;
  const hasRepetitionContext = Boolean(options.recentPositions?.length || positionCounts?.size);
  const topMoveWindow = options.topMoveWindow ?? DEFAULT_TOP_MOVE_WINDOW;
  const fairnessWindow = options.fairnessWindow ?? DEFAULT_FAIRNESS_WINDOW;
  const rootScores: RootScore[] = [];

  for (const move of rootOrdered) {
    if (shouldStop()) {
      finalizeInstrumentation();
      return bestSoFar ?? move;
    }
    const next = cloneStateForMove(state);
    next.activeColor = color;
    applyMoveWithNnue(next, move);

    const baseScore = alphaBeta(
      next,
      options.depth - 1,
      -Infinity,
      Infinity,
      opponentColor(color),
      color,
      options.rng,
      options.maxThinking ?? false,
      usePvs,
      1,
      options.tt,
      ordering,
      shouldStopChecked,
      options.nnueMix,
      options.microQuiescenceDepth,
      instrumentation
    );
    const givesCheck = isInCheck(next, opponentColor(color));
    const repeatKey = positionCounts ? getPositionKey(next) : null;
    const repeatCount =
      repeatKey && positionCounts ? positionCounts.get(repeatKey) ?? 0 : 0;
    const progressBias = getProgressBias(
      state,
      move,
      color,
      baseScore,
      options,
      playForWin,
      givesCheck,
      repeatCount
    );
    rootScores.push({
      move,
      baseScore,
      score: baseScore + progressBias,
      repeatCount,
      isRepeat: repeatCount > 0,
      givesCheck
    });
  }

  if (rootScores.length === 1) {
    storeRootTt(options, state, rootScores[0].move, rootScores[0].baseScore);
    finalizeInstrumentation();
    return rootScores[0].move;
  }

  const backtrackAdjusted = applyRootBacktrackPenalty(state, color, rootScores);
  const threefoldAdjusted = applyRootThreefoldAvoidance(
    state,
    color,
    backtrackAdjusted,
    options,
    repeatPolicyActive
  );
  const adjustedScores = applyRepetitionPolicy(threefoldAdjusted, options, repeatPolicyActive);
  const twoPlyAdjusted = applyTwoPlyLoopPenalty(
    state,
    color,
    adjustedScores,
    options,
    repeatPolicyActive,
    positionCounts
  );
  const contemptAdjusted = applyRootContempt(twoPlyAdjusted, options, repeatPolicyActive);
  const repeatAdjusted = applyDrawishRepeatPenalty(
    contemptAdjusted,
    options,
    repeatPolicyActive
  );
  const scoredMoves = repeatAdjusted.map((entry) => ({
    move: entry.move,
    score: entry.score,
    baseScore: entry.baseScore
  }));

  const bestScore = Math.max(...scoredMoves.map((entry) => entry.score));
  const baseBest = Math.max(...scoredMoves.map((entry) => entry.baseScore));
  const windowingActive = repeatPolicyActive && hasRepetitionContext;
  let windowed =
    windowingActive && topMoveWindow > 0
      ? scoredMoves.filter((entry) => entry.score >= bestScore - topMoveWindow)
      : scoredMoves.filter((entry) => entry.score === bestScore);

  if (windowingActive) {
    windowed = windowed.filter((entry) => entry.baseScore >= baseBest - fairnessWindow);
    if (windowed.length === 0) {
      const baseLeaders = scoredMoves.filter((entry) => entry.baseScore === baseBest);
      const index = Math.floor(options.rng() * baseLeaders.length);
      const chosen = baseLeaders[index];
      storeRootTt(options, state, chosen.move, chosen.baseScore);
      return chosen.move;
    }
  }

  const tieBreakCandidates = getRepetitionTieBreakCandidates(
    repeatAdjusted,
    options,
    repeatPolicyActive
  );
  if (tieBreakCandidates) {
    const tieBreakMoves = new Set(tieBreakCandidates.map((entry) => entry.move));
    const filtered = windowed.filter((entry) => tieBreakMoves.has(entry.move));
    if (filtered.length > 0) {
      windowed = filtered;
    }
  }

  windowed = enforceRootRepetitionAvoidance(
    windowed,
    repeatAdjusted,
    options,
    repeatPolicyActive
  );

  const index = Math.floor(options.rng() * windowed.length);
  const chosen = windowed[index];
  storeRootTt(options, state, chosen.move, chosen.baseScore);
  finalizeInstrumentation();
  return chosen.move;
}

export function findBestMoveTimed(
  state: GameState,
  color: Color,
  options: TimedSearchOptions
): Move | null {
  const legalMoves = options.legalMoves ?? getAllLegalMoves(state, color);
  if (legalMoves.length === 0) {
    return null;
  }

  const now = options.now ?? defaultNow;
  const start = now();
  const bufferMs = getDeadlineBufferMs(options.maxTimeMs);
  const effectiveDeadline = start + Math.max(0, options.maxTimeMs - bufferMs);
  const instrumentation = options.instrumentation;
  const instrumentationStart = instrumentation ? now() : 0;
  if (instrumentation) {
    instrumentation.nodes = 0;
    instrumentation.cutoffs = 0;
    instrumentation.depthCompleted = 0;
    instrumentation.durationMs = 0;
    instrumentation.nps = 0;
    instrumentation.fallbackUsed = false;
    instrumentation.softStopUsed = false;
    instrumentation.hardStopUsed = false;
    instrumentation.stopReason = 'none';
    instrumentation.budgetMs = options.maxTimeMs ?? null;
    instrumentation.effectiveBudgetMs = Math.max(0, options.maxTimeMs - bufferMs);
  }
  const finalizeInstrumentation = () => {
    if (!instrumentation) {
      return;
    }
    const duration = Math.max(0, now() - instrumentationStart);
    instrumentation.durationMs = duration;
    instrumentation.nps = duration > 0 ? (instrumentation.nodes * 1000) / duration : 0;
  };
  const setStopReason = (reason: StopReason) => {
    if (!instrumentation || instrumentation.stopReason !== 'none') {
      return;
    }
    instrumentation.stopReason = reason;
  };
  const getStopReason = (): StopReason => {
    if (options.stopRequested && options.stopRequested()) {
      return 'external_cancel';
    }
    if (now() >= effectiveDeadline) {
      return 'mid_search_deadline';
    }
    return 'none';
  };
  const shouldStop = () => getStopReason() !== 'none';
  const twoPlyCache =
    options.maxThinking && !options.disableTwoPlyCache ? new Map<string, number>() : undefined;
  const pastDeadline = options.maxThinking ? shouldStop : undefined;
  let best: Move | null = null;
  let prevScore: number | null = null;
  const tt = options.tt ?? (options.maxThinking ? new Map<string, TTEntry>() : undefined);
  const ordering =
    options.ordering ?? (options.maxThinking ? createOrderingState(options.maxDepth + 4) : undefined);
  const usePvs = options.usePvs ?? false;
  const aspirationWindow = options.maxThinking
    ? options.aspirationWindow ?? DEFAULT_ASPIRATION_WINDOW
    : 0;
  const aspirationMaxRetries =
    options.aspirationMaxRetries ?? DEFAULT_ASPIRATION_MAX_RETRIES;
  let depthCompleted = 0;
  for (let depth = 1; depth <= options.maxDepth; depth += 1) {
    const preStopReason = getStopReason();
    if (preStopReason !== 'none') {
      if (instrumentation) {
        if (preStopReason === 'external_cancel') {
          setStopReason('external_cancel');
        } else {
          instrumentation.softStopUsed = true;
          setStopReason('pre_iter_gate');
        }
      }
      break;
    }
    if (ordering && depth > 1) {
      decayHistory(ordering);
    }
    options.onDepth?.(depth);
    let stopDuringDepth = false;
    let midSearchStopReason: StopReason = 'none';
    const shouldStopChecked = () => {
      const reason = getStopReason();
      if (reason !== 'none') {
        stopDuringDepth = true;
        if (midSearchStopReason === 'none') {
          midSearchStopReason = reason;
        }
        return true;
      }
      return false;
    };
    let scored: { move: Move | null; score: number | null } | null = null;
    if (options.maxThinking && prevScore !== null && aspirationWindow > 0) {
      const outcome = runAspirationSearch(
        prevScore,
        aspirationWindow,
        aspirationMaxRetries,
        shouldStopChecked,
        (alpha, beta) =>
          scoreRootMoves(
            state,
            color,
            {
              depth,
              rng: options.rng,
              legalMoves,
              playForWin: options.playForWin,
              recentPositions: options.recentPositions,
              repetitionPenalty: options.repetitionPenalty,
              repetitionPenaltyScale: options.repetitionPenaltyScale,
              hardRepetitionNudgeScale: options.hardRepetitionNudgeScale,
              repetitionAvoidWindow: options.repetitionAvoidWindow,
              repeatBanWindowCp: options.repeatBanWindowCp ?? options.repetitionAvoidWindow,
              drawHoldThreshold: options.drawHoldThreshold,
              twoPlyRepeatPenalty: options.twoPlyRepeatPenalty,
              twoPlyRepeatTopN: options.twoPlyRepeatTopN,
              contemptCp: options.contemptCp,
              microQuiescenceDepth: options.microQuiescenceDepth,
              topMoveWindow: options.topMoveWindow,
              fairnessWindow: options.fairnessWindow,
              maxThinking: options.maxThinking,
              usePvs,
              rootDiagnostics: options.rootDiagnostics,
              twoPlyCache,
              pastDeadline,
              instrumentation,
              tt,
              ordering
            },
            { alpha, beta },
            shouldStopChecked
          ),
        (result) => result.score
      );
      scored = { move: outcome.result.move, score: outcome.result.score };
    } else {
      const result = scoreRootMoves(
        state,
        color,
        {
          depth,
          rng: options.rng,
          legalMoves,
          playForWin: options.playForWin,
          recentPositions: options.recentPositions,
          repetitionPenalty: options.repetitionPenalty,
          repetitionPenaltyScale: options.repetitionPenaltyScale,
          hardRepetitionNudgeScale: options.hardRepetitionNudgeScale,
          repetitionAvoidWindow: options.repetitionAvoidWindow,
          repeatBanWindowCp: options.repeatBanWindowCp ?? options.repetitionAvoidWindow,
          drawHoldThreshold: options.drawHoldThreshold,
          twoPlyRepeatPenalty: options.twoPlyRepeatPenalty,
          twoPlyRepeatTopN: options.twoPlyRepeatTopN,
          contemptCp: options.contemptCp,
          microQuiescenceDepth: options.microQuiescenceDepth,
          topMoveWindow: options.topMoveWindow,
          fairnessWindow: options.fairnessWindow,
          maxThinking: options.maxThinking,
          usePvs,
          rootDiagnostics: options.rootDiagnostics,
          twoPlyCache,
          pastDeadline,
          instrumentation,
          tt,
          ordering
        },
        undefined,
        shouldStopChecked
      );
      scored = { move: result.move, score: result.score };
    }

    if (stopDuringDepth) {
      if (instrumentation) {
        instrumentation.hardStopUsed = true;
        setStopReason(
          midSearchStopReason === 'external_cancel'
            ? 'external_cancel'
            : 'mid_search_deadline'
        );
      }
      break;
    }

    if (scored?.move) {
      best = scored.move;
      prevScore = scored.score;
      depthCompleted = depth;
      options.onProgress?.({
        depth,
        move: scored.move,
        score: scored.score
      });
    }
  }

  if (best) {
    if (instrumentation) {
      instrumentation.depthCompleted = depthCompleted;
    }
    finalizeInstrumentation();
    return best;
  }

  if (instrumentation) {
    instrumentation.fallbackUsed = true;
    instrumentation.depthCompleted = Math.max(instrumentation.depthCompleted, 1);
  }
  finalizeInstrumentation();
  return findBestMove(state, color, {
    depth: 1,
    rng: options.rng,
    legalMoves,
    playForWin: options.playForWin,
    recentPositions: options.recentPositions,
    repetitionPenalty: options.repetitionPenalty,
    repetitionPenaltyScale: options.repetitionPenaltyScale,
    hardRepetitionNudgeScale: options.hardRepetitionNudgeScale,
    repetitionAvoidWindow: options.repetitionAvoidWindow,
    repeatBanWindowCp: options.repeatBanWindowCp ?? options.repetitionAvoidWindow,
    drawHoldThreshold: options.drawHoldThreshold,
    twoPlyRepeatPenalty: options.twoPlyRepeatPenalty,
    twoPlyRepeatTopN: options.twoPlyRepeatTopN,
    contemptCp: options.contemptCp,
    microQuiescenceDepth: options.microQuiescenceDepth,
    topMoveWindow: options.topMoveWindow,
    fairnessWindow: options.fairnessWindow,
    maxThinking: options.maxThinking,
    usePvs,
    tt,
    ordering,
    // Max only: keep the fallback inside the full budget. Without this the depth-1
    // fallback ran unbounded and overran the budget by seconds. When the stop
    // fires, findBestMove returns its best ordered root move.
    stopRequested: options.maxThinking
      ? () => options.stopRequested?.() === true || now() >= start + options.maxTimeMs
      : undefined
  });
}

type AspirationOutcome<T> = {
  result: T;
  retries: number;
  timedOut: boolean;
};

function runAspirationSearch<T>(
  prevScore: number,
  window: number,
  maxRetries: number,
  shouldStop: () => boolean,
  search: (alpha: number, beta: number) => T,
  getScore: (result: T) => number | null
): AspirationOutcome<T> {
  let retries = 0;
  let currentWindow = window;
  let result = search(prevScore - currentWindow, prevScore + currentWindow);

  while (true) {
    if (shouldStop()) {
      return { result, retries, timedOut: true };
    }
    const score = getScore(result);
    const alpha = prevScore - currentWindow;
    const beta = prevScore + currentWindow;
    if (score !== null && score > alpha && score < beta) {
      return { result, retries, timedOut: false };
    }
    retries += 1;
    if (retries > maxRetries) {
      result = search(-Infinity, Infinity);
      return { result, retries, timedOut: false };
    }
    currentWindow *= 2;
    result = search(prevScore - currentWindow, prevScore + currentWindow);
  }
}

// Test-only: validate aspiration retry logic with deterministic score sequences.
export function simulateAspirationRetriesForTest(
  scores: number[],
  prevScore: number,
  window: number,
  maxRetries: number
): number {
  let index = 0;
  const outcome = runAspirationSearch(
    prevScore,
    window,
    maxRetries,
    () => false,
    () => {
      const score = scores[Math.min(index, scores.length - 1)] ?? 0;
      index += 1;
      return { score };
    },
    (result) => result.score
  );
  return outcome.retries;
}

// Test-only helper: mirrors timed search but returns root scores + mate info.
export function findBestMoveTimedDebug(
  state: GameState,
  color: Color,
  options: TimedSearchOptions
): MateProbeReport {
  const legalMoves = options.legalMoves ?? getAllLegalMoves(state, color);
  if (legalMoves.length === 0) {
    return {
      move: null,
      score: null,
      mateInPly: null,
      mateInMoves: null,
      depthCompleted: 0,
      scoredMoves: []
    };
  }

  const now = options.now ?? defaultNow;
  const start = now();
  const bufferMs = getDeadlineBufferMs(options.maxTimeMs);
  const effectiveDeadline = start + Math.max(0, options.maxTimeMs - bufferMs);
  const shouldStop = () => {
    if (options.stopRequested && options.stopRequested()) {
      return true;
    }
    return now() >= effectiveDeadline;
  };
  const twoPlyCache =
    options.maxThinking && !options.disableTwoPlyCache ? new Map<string, number>() : undefined;
  const pastDeadline = options.maxThinking ? shouldStop : undefined;
  const tt = options.tt ?? (options.maxThinking ? new Map<string, TTEntry>() : undefined);
  const ordering =
    options.ordering ?? (options.maxThinking ? createOrderingState(options.maxDepth + 4) : undefined);
  const usePvs = options.usePvs ?? false;
  const aspirationWindow = options.maxThinking
    ? options.aspirationWindow ?? DEFAULT_ASPIRATION_WINDOW
    : 0;
  const aspirationMaxRetries =
    options.aspirationMaxRetries ?? DEFAULT_ASPIRATION_MAX_RETRIES;
  let depthCompleted = 0;
  let bestMove: Move | null = null;
  let bestScore: number | null = null;
  let scoredMoves: MateProbeScoredMove[] = [];
  let rootDiagnostics: RootDiagnostics | undefined;
  let aspirationRetries = 0;
  let prevScore: number | null = null;

  for (let depth = 1; depth <= options.maxDepth; depth += 1) {
    if (now() >= effectiveDeadline) {
      break;
    }
    if (ordering && depth > 1) {
      decayHistory(ordering);
    }
    options.onDepth?.(depth);
    let scored:
      | { move: Move | null; score: number | null; scoredMoves: MateProbeScoredMove[] }
      | undefined;
    if (options.maxThinking && prevScore !== null && aspirationWindow > 0) {
      const outcome = runAspirationSearch(
        prevScore,
        aspirationWindow,
        aspirationMaxRetries,
        shouldStop,
        (alpha, beta) =>
          scoreRootMoves(
            state,
            color,
            {
              depth,
              rng: options.rng,
              legalMoves,
              playForWin: options.playForWin,
              recentPositions: options.recentPositions,
              repetitionPenalty: options.repetitionPenalty,
              repetitionPenaltyScale: options.repetitionPenaltyScale,
              hardRepetitionNudgeScale: options.hardRepetitionNudgeScale,
              repetitionAvoidWindow: options.repetitionAvoidWindow,
              repeatBanWindowCp: options.repeatBanWindowCp ?? options.repetitionAvoidWindow,
              drawHoldThreshold: options.drawHoldThreshold,
              twoPlyRepeatPenalty: options.twoPlyRepeatPenalty,
              twoPlyRepeatTopN: options.twoPlyRepeatTopN,
              contemptCp: options.contemptCp,
              microQuiescenceDepth: options.microQuiescenceDepth,
              topMoveWindow: options.topMoveWindow,
              fairnessWindow: options.fairnessWindow,
              maxThinking: options.maxThinking,
              usePvs,
              rootDiagnostics: options.rootDiagnostics,
              twoPlyCache,
              pastDeadline,
              tt,
              ordering
            },
            { alpha, beta },
            shouldStop
          ),
        (result) => result.score
      );
      aspirationRetries += outcome.retries;
      scored = outcome.result;
    } else {
      scored = scoreRootMoves(
        state,
        color,
        {
          depth,
          rng: options.rng,
          legalMoves,
          playForWin: options.playForWin,
          recentPositions: options.recentPositions,
          repetitionPenalty: options.repetitionPenalty,
          repetitionPenaltyScale: options.repetitionPenaltyScale,
          hardRepetitionNudgeScale: options.hardRepetitionNudgeScale,
          repetitionAvoidWindow: options.repetitionAvoidWindow,
          repeatBanWindowCp: options.repeatBanWindowCp ?? options.repetitionAvoidWindow,
          drawHoldThreshold: options.drawHoldThreshold,
          twoPlyRepeatPenalty: options.twoPlyRepeatPenalty,
          twoPlyRepeatTopN: options.twoPlyRepeatTopN,
          contemptCp: options.contemptCp,
          microQuiescenceDepth: options.microQuiescenceDepth,
          topMoveWindow: options.topMoveWindow,
          fairnessWindow: options.fairnessWindow,
          maxThinking: options.maxThinking,
          usePvs,
          rootDiagnostics: options.rootDiagnostics,
          twoPlyCache,
          pastDeadline,
          tt,
          ordering
        },
        undefined,
        shouldStop
      );
    }
    if (!scored) {
      scored = {
        move: null,
        score: null,
        scoredMoves: []
      };
    }
    if (scored.move) {
      bestMove = scored.move;
      bestScore = scored.score;
      scoredMoves = scored.scoredMoves;
      if (scored.rootDiagnostics) {
        rootDiagnostics = scored.rootDiagnostics;
      }
      depthCompleted = depth;
      prevScore = scored.score;
    }
  }

  if (!bestMove) {
    const scored = scoreRootMoves(
      state,
      color,
      {
        depth: 1,
        rng: options.rng,
        legalMoves,
        playForWin: options.playForWin,
        recentPositions: options.recentPositions,
      repetitionPenalty: options.repetitionPenalty,
      repetitionPenaltyScale: options.repetitionPenaltyScale,
      hardRepetitionNudgeScale: options.hardRepetitionNudgeScale,
      repetitionAvoidWindow: options.repetitionAvoidWindow,
      repeatBanWindowCp: options.repeatBanWindowCp ?? options.repetitionAvoidWindow,
      drawHoldThreshold: options.drawHoldThreshold,
      twoPlyRepeatPenalty: options.twoPlyRepeatPenalty,
      twoPlyRepeatTopN: options.twoPlyRepeatTopN,
      contemptCp: options.contemptCp,
      microQuiescenceDepth: options.microQuiescenceDepth,
      topMoveWindow: options.topMoveWindow,
      fairnessWindow: options.fairnessWindow,
      maxThinking: options.maxThinking,
      usePvs,
      rootDiagnostics: options.rootDiagnostics,
      twoPlyCache,
      pastDeadline,
      tt,
      ordering
    },
    undefined,
    shouldStop
  );
  bestMove = scored.move;
  bestScore = scored.score;
  scoredMoves = scored.scoredMoves;
  if (scored.rootDiagnostics) {
    rootDiagnostics = scored.rootDiagnostics;
  }
  depthCompleted = 1;
  }

  const mateInfo = bestScore !== null ? getMateInfo(bestScore) : null;
  return {
    move: bestMove,
    score: bestScore,
    mateInPly: mateInfo?.mateInPly ?? null,
    mateInMoves: mateInfo?.mateInMoves ?? null,
    depthCompleted,
    scoredMoves,
    rootDiagnostics,
    ttEntries: getTtSize(tt),
    aspirationRetries
  };
}

function scoreRootMoves(
  state: GameState,
  color: Color,
  options: SearchOptions,
  window?: { alpha: number; beta: number },
  shouldStop?: () => boolean
): {
  move: Move | null;
  score: number | null;
  scoredMoves: MateProbeScoredMove[];
  rootDiagnostics?: RootDiagnostics;
} {
  const playForWin = Boolean(options.playForWin && options.recentPositions?.length);
  const repeatPolicyActive = playForWin || Boolean(options.maxThinking);
  const orderedBase = orderMoves(state, options.legalMoves ?? [], color, options.rng, {
    preferred: options.tt ? options.tt.get(getPositionKey(state))?.bestMove : undefined,
    maxThinking: options.maxThinking,
    ordering: options.ordering,
    ply: 0,
    prevMove: state.lastMove
  });
  const ordered = orderRootMovesForRepeatAvoidance(
    state,
    color,
    orderedBase,
    options,
    repeatPolicyActive
  );
  const rootOrdered = filterRootMovesForQuietMajorHang(
    state,
    color,
    ordered,
    options.maxThinking ?? false
  );
  const alpha = window?.alpha ?? -Infinity;
  const beta = window?.beta ?? Infinity;
  const positionCounts = options.recentPositions?.length
    ? buildPositionCounts(options.recentPositions ?? [])
    : state.positionCounts;
  const hasRepetitionContext = Boolean(options.recentPositions?.length || positionCounts?.size);
  const topMoveWindow = options.topMoveWindow ?? DEFAULT_TOP_MOVE_WINDOW;
  const fairnessWindow = options.fairnessWindow ?? DEFAULT_FAIRNESS_WINDOW;

  const rootScores: RootScore[] = [];
  for (const move of rootOrdered) {
    if (shouldStop && shouldStop()) {
      break;
    }
    const next = cloneStateForMove(state);
    next.activeColor = color;
    applyMoveWithNnue(next, move);

    const baseScore = alphaBeta(
      next,
      options.depth - 1,
      alpha,
      beta,
      opponentColor(color),
      color,
      options.rng,
      options.maxThinking ?? false,
      options.usePvs ?? false,
      1,
      options.tt,
      options.ordering,
      shouldStop,
      options.nnueMix,
      options.microQuiescenceDepth,
      options.instrumentation
    );
    const givesCheck = isInCheck(next, opponentColor(color));
    const repeatKey = positionCounts ? getPositionKey(next) : null;
    const repeatCount =
      repeatKey && positionCounts ? positionCounts.get(repeatKey) ?? 0 : 0;
    const progressBias = getProgressBias(
      state,
      move,
      color,
      baseScore,
      options,
      playForWin,
      givesCheck,
      repeatCount
    );
    rootScores.push({
      move,
      baseScore,
      score: baseScore + progressBias,
      repeatCount,
      isRepeat: repeatCount > 0,
      givesCheck
    });
  }

  if (rootScores.length === 0) {
    return { move: ordered[0] ?? null, score: null, scoredMoves: [] };
  }

  const backtrackAdjusted = applyRootBacktrackPenalty(state, color, rootScores);
  const threefoldAdjusted = applyRootThreefoldAvoidance(
    state,
    color,
    backtrackAdjusted,
    options,
    repeatPolicyActive
  );
  const adjustedScores = applyRepetitionPolicy(threefoldAdjusted, options, repeatPolicyActive);
  const twoPlyAdjusted = applyTwoPlyLoopPenalty(
    state,
    color,
    adjustedScores,
    options,
    repeatPolicyActive,
    positionCounts,
    options.twoPlyCache,
    options.pastDeadline
  );
  const contemptAdjusted = applyRootContempt(twoPlyAdjusted, options, repeatPolicyActive);
  const repeatAdjusted = applyDrawishRepeatPenalty(
    contemptAdjusted,
    options,
    repeatPolicyActive
  );
  const scoredMoves = repeatAdjusted.map((entry) => {
    const mateInfo = getMateInfo(entry.score);
    return {
      move: entry.move,
      score: entry.score,
      baseScore: entry.baseScore,
      mateInPly: mateInfo?.mateInPly ?? null,
      mateInMoves: mateInfo?.mateInMoves ?? null
    };
  });

  const bestScore = Math.max(...scoredMoves.map((entry) => entry.score));
  const baseBest = Math.max(...scoredMoves.map((entry) => entry.baseScore));
  const windowingActive = repeatPolicyActive && hasRepetitionContext;
  let windowed =
    windowingActive && topMoveWindow > 0
      ? scoredMoves.filter((entry) => entry.score >= bestScore - topMoveWindow)
      : scoredMoves.filter((entry) => entry.score === bestScore);

  if (windowingActive) {
    windowed = windowed.filter((entry) => entry.baseScore >= baseBest - fairnessWindow);
    if (windowed.length === 0) {
      const baseLeaders = scoredMoves.filter((entry) => entry.baseScore === baseBest);
      const index = Math.floor(options.rng() * baseLeaders.length);
      const chosen = baseLeaders[index];
      const chosenEntry =
        contemptAdjusted.find((entry) => entry.move === chosen.move) ?? contemptAdjusted[0];
      const rootDiagnostics =
        options.rootDiagnostics && chosenEntry
          ? buildRootDiagnostics(contemptAdjusted, chosenEntry, options, repeatPolicyActive)
          : undefined;
      storeRootTt(options, state, chosen.move, chosen.baseScore);
      return { move: chosen.move, score: chosen.score, scoredMoves, rootDiagnostics };
    }
  }

  const tieBreakCandidates = getRepetitionTieBreakCandidates(
    repeatAdjusted,
    options,
    repeatPolicyActive
  );
  if (tieBreakCandidates) {
    const tieBreakMoves = new Set(tieBreakCandidates.map((entry) => entry.move));
    const filtered = windowed.filter((entry) => tieBreakMoves.has(entry.move));
    if (filtered.length > 0) {
      windowed = filtered;
    }
  }

  windowed = enforceRootRepetitionAvoidance(
    windowed,
    repeatAdjusted,
    options,
    repeatPolicyActive
  );

  const index = Math.floor(options.rng() * windowed.length);
  const chosen = windowed[index];
  const chosenEntry = contemptAdjusted.find((entry) => entry.move === chosen.move) ?? contemptAdjusted[0];
  const rootDiagnostics =
    options.rootDiagnostics && chosenEntry
      ? buildRootDiagnostics(contemptAdjusted, chosenEntry, options, repeatPolicyActive)
      : undefined;
  storeRootTt(options, state, chosen.move, chosen.baseScore);
  return { move: chosen.move, score: chosen.score, scoredMoves, rootDiagnostics };
}

function getMateInfo(score: number): { mateInPly: number; mateInMoves: number } | null {
  if (!Number.isFinite(score)) {
    return null;
  }
  const abs = Math.abs(score);
  if (abs < MATE_SCORE - 100) {
    return null;
  }
  const mateInPly = Math.max(0, MATE_SCORE - abs);
  const mateInMoves = Math.ceil(mateInPly / 2);
  return { mateInPly, mateInMoves };
}

function defaultNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function getUnevaluatedNodeFallback(
  state: GameState,
  currentColor: Color,
  maximizingColor: Color,
  maxThinking: boolean,
  nnueMix: number | undefined,
  ply: number,
  excludedAllMoves: boolean
): number {
  if (excludedAllMoves) {
    // Singular-extension verification excludes a move artificially. If that removes
    // every legal reply, treat the side to move as losing rather than leaking infinities.
    return mateScore(currentColor, maximizingColor, ply);
  }
  return evaluateState(state, maximizingColor, { maxThinking, nnueMix });
}

function alphaBeta(
  state: GameState,
  depth: number,
  alpha: number,
  beta: number,
  currentColor: Color,
  maximizingColor: Color,
  rng: () => number,
  maxThinking: boolean,
  usePvs: boolean,
  ply: number,
  tt?: TtStore,
  ordering?: OrderingState,
  stopChecker?: () => boolean,
  nnueMix?: number,
  microQuiescenceDepth?: number,
  instrumentation?: SearchInstrumentation,
  excludedMove?: Move
): number {
  if (instrumentation) {
    instrumentation.nodes += 1;
  }
  if (stopChecker && stopChecker()) {
    return evaluateState(state, maximizingColor, { maxThinking, nnueMix });
  }
  let stopTicker = 0;
  const shouldStopLoop = () => {
    if (!stopChecker) {
      return false;
    }
    if (instrumentation) {
      if ((instrumentation.nodes & 1023) !== 0) {
        return false;
      }
      return stopChecker();
    }
    stopTicker += 1;
    if ((stopTicker & 1023) !== 0) {
      return false;
    }
    return stopChecker();
  };
  const legalMoves = getAllLegalMoves(state, currentColor);
  const alphaOrig = alpha;
  const betaOrig = beta;
  let key: string | null = null;
  let ttBestMove: Move | undefined;
  let cached: TTEntry | undefined;

  if (tt) {
    key = getPositionKey(state);
    cached = tt.get(key);
    if (cached && cached.depth >= depth && !excludedMove) {
      if (cached.flag === 'exact') {
        return cached.score;
      }
      if (cached.flag === 'alpha' && cached.score <= alpha) {
        return cached.score;
      }
      if (cached.flag === 'beta' && cached.score >= beta) {
        return cached.score;
      }
    }
    ttBestMove = cached?.bestMove;
  }

  if (legalMoves.length === 0) {
    if (isInCheck(state, currentColor)) {
      return mateScore(currentColor, maximizingColor, ply);
    }
    return 0;
  }

  if (depth <= 0) {
    if (!maxThinking) {
      const microDepth = Math.min(
        microQuiescenceDepth ?? 0,
        HARD_MICRO_QUIESCENCE_MAX_DEPTH
      );
      if (microDepth > 0) {
        return microQuiescence(
          state,
          alpha,
          beta,
          currentColor,
          maximizingColor,
          rng,
          ply,
          microDepth,
          nnueMix,
          stopChecker,
          instrumentation
        );
      }
      return evaluateState(state, maximizingColor, { maxThinking, nnueMix });
    }
    return quiescence(
      state,
      alpha,
      beta,
      currentColor,
      maximizingColor,
      rng,
      ply,
      0,
      nnueMix,
      stopChecker,
      instrumentation
    );
  }

  const maximizing = currentColor === maximizingColor;
  const inCheck = maxThinking ? isInCheck(state, currentColor) : false;
  const pvsEnabled = maxThinking && usePvs;

  if (
    maxThinking &&
    depth >= NULL_MOVE_MIN_DEPTH &&
    !inCheck &&
    shouldAllowNullMove(state, currentColor)
  ) {
    const next = cloneState(state);
    next.activeColor = opponentColor(currentColor);
    next.enPassantTarget = null;
    const nmR = depth >= NULL_MOVE_ADAPTIVE_DEPTH ? NULL_MOVE_ADAPTIVE_REDUCTION : NULL_MOVE_REDUCTION;
    const reductionDepth = Math.max(0, depth - 1 - nmR);
    const nullScore = alphaBeta(
      next,
      reductionDepth,
      alpha,
      beta,
      opponentColor(currentColor),
      maximizingColor,
      rng,
      maxThinking,
      usePvs,
      ply + 1,
      tt,
      ordering,
      stopChecker,
      nnueMix,
      microQuiescenceDepth,
      instrumentation
    );
    if (maximizing) {
      if (nullScore >= beta) {
        if (instrumentation) {
          instrumentation.cutoffs += 1;
        }
        return nullScore;
      }
    } else if (nullScore <= alpha) {
      if (instrumentation) {
        instrumentation.cutoffs += 1;
      }
      return nullScore;
    }
  }

  let singularExtension = 0;
  let singularMove: Move | undefined;
  if (
    maxThinking &&
    !inCheck &&
    ply > 0 &&
    !excludedMove &&
    depth >= SE_MIN_DEPTH &&
    ttBestMove &&
    cached &&
    cached.depth >= depth - SE_TT_DEPTH_MARGIN &&
    (cached.flag === 'exact' ||
      (maximizing && cached.flag === 'beta') ||
      (!maximizing && cached.flag === 'alpha'))
  ) {
    const seMargin = SE_MARGIN_PER_DEPTH * depth;
    const seDepth = Math.max(1, Math.floor(depth / 2));
    let isSingular = false;
    if (maximizing) {
      const seBeta = cached.score - seMargin;
      const seScore = alphaBeta(
        state, seDepth, seBeta - 1, seBeta,
        currentColor, maximizingColor, rng, maxThinking, false,
        ply, tt, ordering, stopChecker, nnueMix, microQuiescenceDepth,
        instrumentation, ttBestMove
      );
      isSingular = seScore < seBeta;
    } else {
      const seAlpha = cached.score + seMargin;
      const seScore = alphaBeta(
        state, seDepth, seAlpha, seAlpha + 1,
        currentColor, maximizingColor, rng, maxThinking, false,
        ply, tt, ordering, stopChecker, nnueMix, microQuiescenceDepth,
        instrumentation, ttBestMove
      );
      isSingular = seScore > seAlpha;
    }
    if (isSingular) {
      singularExtension = 1;
      singularMove = ttBestMove;
    }
  }

  if (
    maxThinking &&
    !ttBestMove &&
    !excludedMove &&
    depth >= IID_MIN_DEPTH &&
    tt
  ) {
    const iidDepth = Math.max(1, depth - IID_REDUCTION);
    alphaBeta(
      state, iidDepth, alpha, beta,
      currentColor, maximizingColor, rng, maxThinking, false,
      ply, tt, ordering, stopChecker, nnueMix, microQuiescenceDepth,
      instrumentation
    );
    if (key) {
      const iidEntry = tt.get(key);
      if (iidEntry?.bestMove) {
        ttBestMove = iidEntry.bestMove;
      }
    }
  }

  const ordered = orderMoves(state, legalMoves, currentColor, rng, {
    preferred: ttBestMove,
    maxThinking,
    ordering,
    ply,
    prevMove: state.lastMove
  });
  const excludedAllMoves = Boolean(
    excludedMove && ordered.every((move) => sameMove(move, excludedMove))
  );

  if (maximizing) {
    let value = -Infinity;
    let bestMove: Move | undefined;
    let historyRecorded = false;
    let evaluatedAnyMove = false;
    for (let index = 0; index < ordered.length; index += 1) {
      if (shouldStopLoop()) {
        return evaluatedAnyMove
          ? value
          : getUnevaluatedNodeFallback(
              state,
              currentColor,
              maximizingColor,
              maxThinking,
              nnueMix,
              ply,
              excludedAllMoves
            );
      }
      const move = ordered[index];
      if (excludedMove && sameMove(move, excludedMove)) {
        continue;
      }
      evaluatedAnyMove = true;
      const next = cloneStateForMove(state);
      next.activeColor = currentColor;
      applyMoveWithNnue(next, move);
      const reduction = maxThinking
        ? getLmrReduction(depth, index, inCheck, isQuietForLmr(state, move, currentColor))
        : 0;
      const forcingExt = getForcingExtension(state, next, move, currentColor, depth, ply, maxThinking);
      const seExt = (singularMove && sameMove(move, singularMove)) ? singularExtension : 0;
      const extension = Math.max(forcingExt, seExt);
      const reducedDepth = Math.max(0, depth - 1 - reduction + extension);
      const canPvs = pvsEnabled && index > 0 && Number.isFinite(alpha) && Number.isFinite(beta);
      let nextScore: number;
      if (canPvs) {
        nextScore = alphaBeta(
          next,
          reducedDepth,
          alpha,
          alpha + 1,
          opponentColor(currentColor),
          maximizingColor,
          rng,
          maxThinking,
          usePvs,
          ply + 1,
          tt,
          ordering,
          stopChecker,
          nnueMix,
          microQuiescenceDepth,
          instrumentation
        );
        if (nextScore > alpha && nextScore < beta) {
          nextScore = alphaBeta(
            next,
            reducedDepth,
            alpha,
            beta,
            opponentColor(currentColor),
            maximizingColor,
            rng,
            maxThinking,
            usePvs,
            ply + 1,
            tt,
            ordering,
            stopChecker,
            nnueMix,
            microQuiescenceDepth,
            instrumentation
          );
        }
      } else {
        nextScore = alphaBeta(
          next,
          reducedDepth,
          alpha,
          beta,
          opponentColor(currentColor),
          maximizingColor,
          rng,
          maxThinking,
          usePvs,
          ply + 1,
          tt,
          ordering,
          stopChecker,
          nnueMix,
          microQuiescenceDepth,
          instrumentation
        );
      }
      if (reduction > 0 && reducedDepth < depth - 1 && nextScore > alpha) {
        nextScore = alphaBeta(
          next,
          depth - 1 + extension,
          alpha,
          beta,
          opponentColor(currentColor),
          maximizingColor,
          rng,
          maxThinking,
          usePvs,
          ply + 1,
          tt,
          ordering,
          stopChecker,
          nnueMix,
          microQuiescenceDepth,
          instrumentation
        );
      }
      if (stopChecker && stopChecker()) {
        return value;
      }
      if (nextScore > value) {
        value = nextScore;
        bestMove = move;
      }
      alpha = Math.max(alpha, value);
      if (alpha >= beta) {
        if (instrumentation) {
          instrumentation.cutoffs += 1;
        }
        if (ordering && isQuietForOrdering(state, move, currentColor)) {
          if (maxThinking) {
            recordKiller(ordering, ply, move);
            recordCounterMove(ordering, state.lastMove, move);
          }
          recordHistory(ordering, move, depth);
          historyRecorded = true;
        }
        break;
      }
    }
    if (!evaluatedAnyMove) {
      return getUnevaluatedNodeFallback(
        state,
        currentColor,
        maximizingColor,
        maxThinking,
        nnueMix,
        ply,
        excludedAllMoves
      );
    }
    if (
      ordering &&
      !historyRecorded &&
      bestMove &&
      isQuietForOrdering(state, bestMove, currentColor)
    ) {
      recordHistory(ordering, bestMove, Math.max(1, depth - 1));
    }
    if (tt && key) {
      tt.set(key, {
        depth,
        score: value,
        flag: value <= alphaOrig ? 'alpha' : value >= betaOrig ? 'beta' : 'exact',
        bestMove
      });
    }
    return value;
  }

  let value = Infinity;
  let bestMove: Move | undefined;
  let historyRecorded = false;
  let evaluatedAnyMove = false;
  for (let index = 0; index < ordered.length; index += 1) {
    if (shouldStopLoop()) {
      return evaluatedAnyMove
        ? value
        : getUnevaluatedNodeFallback(
            state,
            currentColor,
            maximizingColor,
            maxThinking,
            nnueMix,
            ply,
            excludedAllMoves
          );
    }
    const move = ordered[index];
    if (excludedMove && sameMove(move, excludedMove)) {
      continue;
    }
    evaluatedAnyMove = true;
    const next = cloneStateForMove(state);
    next.activeColor = currentColor;
    applyMoveWithNnue(next, move);
    const reduction = maxThinking
      ? getLmrReduction(depth, index, inCheck, isQuietForLmr(state, move, currentColor))
      : 0;
    const forcingExt = getForcingExtension(state, next, move, currentColor, depth, ply, maxThinking);
    const seExt = (singularMove && sameMove(move, singularMove)) ? singularExtension : 0;
    const extension = Math.max(forcingExt, seExt);
    const reducedDepth = Math.max(0, depth - 1 - reduction + extension);
    const canPvs = pvsEnabled && index > 0 && Number.isFinite(alpha) && Number.isFinite(beta);
    let nextScore: number;
    if (canPvs) {
      nextScore = alphaBeta(
        next,
        reducedDepth,
        beta - 1,
        beta,
        opponentColor(currentColor),
        maximizingColor,
        rng,
        maxThinking,
        usePvs,
        ply + 1,
        tt,
        ordering,
        stopChecker,
        nnueMix,
        microQuiescenceDepth,
        instrumentation
      );
      if (nextScore < beta && nextScore > alpha) {
        nextScore = alphaBeta(
          next,
          reducedDepth,
          alpha,
          beta,
          opponentColor(currentColor),
          maximizingColor,
          rng,
          maxThinking,
          usePvs,
          ply + 1,
          tt,
          ordering,
          stopChecker,
          nnueMix,
          microQuiescenceDepth,
          instrumentation
        );
      }
    } else {
      nextScore = alphaBeta(
        next,
        reducedDepth,
        alpha,
        beta,
        opponentColor(currentColor),
        maximizingColor,
        rng,
        maxThinking,
        usePvs,
        ply + 1,
        tt,
        ordering,
        stopChecker,
        nnueMix,
        microQuiescenceDepth,
        instrumentation
      );
    }
    if (reduction > 0 && reducedDepth < depth - 1 && nextScore < beta) {
      nextScore = alphaBeta(
        next,
        depth - 1 + extension,
        alpha,
        beta,
        opponentColor(currentColor),
        maximizingColor,
        rng,
        maxThinking,
        usePvs,
        ply + 1,
        tt,
        ordering,
        stopChecker,
        nnueMix,
        microQuiescenceDepth,
        instrumentation
      );
    }
    if (stopChecker && stopChecker()) {
      return value;
    }
    if (nextScore < value) {
      value = nextScore;
      bestMove = move;
    }
    beta = Math.min(beta, value);
    if (alpha >= beta) {
      if (instrumentation) {
        instrumentation.cutoffs += 1;
      }
      if (ordering && isQuietForOrdering(state, move, currentColor)) {
        if (maxThinking) {
          recordKiller(ordering, ply, move);
          recordCounterMove(ordering, state.lastMove, move);
        }
        recordHistory(ordering, move, depth);
        historyRecorded = true;
      }
      break;
    }
  }
  if (!evaluatedAnyMove) {
    return getUnevaluatedNodeFallback(
      state,
      currentColor,
      maximizingColor,
      maxThinking,
      nnueMix,
      ply,
      excludedAllMoves
    );
  }
  if (
    ordering &&
    !historyRecorded &&
    bestMove &&
    isQuietForOrdering(state, bestMove, currentColor)
  ) {
    recordHistory(ordering, bestMove, Math.max(1, depth - 1));
  }
  if (tt && key) {
    tt.set(key, {
      depth,
      score: value,
      flag: value <= alphaOrig ? 'alpha' : value >= betaOrig ? 'beta' : 'exact',
      bestMove
    });
  }
  return value;
}

function orderMoves(
  state: GameState,
  moves: Move[],
  color: Color,
  rng: () => number,
  options?: {
    preferred?: Move;
    maxThinking?: boolean;
    ordering?: OrderingState;
    ply?: number;
    prevMove?: Move | null;
  }
): Move[] {
  const preferred = options?.preferred;
  const maxThinking = options?.maxThinking ?? false;
  const ordering = options?.ordering;
  const ply = options?.ply ?? 0;
  const prevMove = options?.prevMove ?? null;
  const inCheck = isInCheck(state, color);
  const len = moves.length;
  const scores = new Array<number>(len);
  const ties = new Array<number>(len);
  const indices = new Array<number>(len);
  for (let i = 0; i < len; i++) {
    scores[i] =
      buildOrderScore(state, moves[i], color, maxThinking, {
        preferred,
        ordering,
        ply,
        prevMove
      }) +
      (inCheck ? scoreCheckEvasion(state, moves[i], color) : 0);
    ties[i] = maxThinking ? i : rng();
    indices[i] = i;
  }

  indices.sort((a, b) => scores[b] - scores[a] || ties[a] - ties[b]);

  const result = new Array<Move>(len);
  for (let i = 0; i < len; i++) {
    result[i] = moves[indices[i]];
  }
  return result;
}

function scoreCheckEvasion(state: GameState, move: Move, color: Color): number {
  const next = cloneStateForMove(state);
  next.activeColor = color;
  applyMoveWithNnue(next, move);
  if (isInCheck(next, color)) {
    return -CHECK_EVASION_KING_INTO_ATTACK_PENALTY;
  }

  const movingPiece = getPieceAt(state, move.from);
  if (!movingPiece) {
    return 0;
  }

  const isCapture = isCaptureMove(state, move);
  if (isCapture) {
    return CHECK_EVASION_CAPTURE_BONUS;
  }

  if (movingPiece.type !== 'king') {
    return CHECK_EVASION_BLOCK_BONUS;
  }

  let score = -CHECK_EVASION_KING_MOVE_PENALTY;
  if (isSquareAttackedByOpponent(next, move.to, color)) {
    score -= CHECK_EVASION_KING_INTO_ATTACK_PENALTY;
  }
  return score;
}

function isSquareAttackedByOpponent(
  state: GameState,
  square: { file: number; rank: number },
  color: Color
): boolean {
  const opponentMoves = getAllLegalMoves(state, opponentColor(color));
  return opponentMoves.some(
    (move) => move.to.file === square.file && move.to.rank === square.rank
  );
}

export function orderMovesForTest(
  state: GameState,
  moves: Move[],
  color: Color,
  rng: () => number,
  options?: {
    preferred?: Move;
    maxThinking?: boolean;
    ordering?: OrderingState;
    ply?: number;
    prevMove?: Move | null;
  }
): Move[] {
  return orderMoves(state, moves, color, rng, options);
}

function scoreMoveHeuristic(
  state: GameState,
  move: Move,
  color: Color,
  maxThinking: boolean
): number {
  const movingPiece = getPieceAt(state, move.from);
  const movedValue = movingPiece ? PIECE_VALUES[movingPiece.type] : 0;

  let score = 0;

  if (move.promotion) {
    score += PIECE_VALUES[move.promotion] - PIECE_VALUES.pawn;
  }

  const capturedValue = getCaptureValue(state, move);
  score += capturedValue;

  const isQuiet = capturedValue === 0 && !move.promotion;

  // Max-only: fast check detection for quiet moves via temporary board swap.
  // Avoids expensive cloneStateForMove + applyMove + getAllLegalMoves.
  if (maxThinking && isQuiet) {
    const opColor = opponentColor(color);
    const kingSquare = findKingSquare(state, opColor);
    if (kingSquare) {
      const fromId = state.board[move.from.rank][move.from.file];
      state.board[move.from.rank][move.from.file] = null;
      state.board[move.to.rank][move.to.file] = fromId;

      const givesCheck = isSquareAttacked(state, kingSquare, color);

      state.board[move.from.rank][move.from.file] = fromId;
      state.board[move.to.rank][move.to.file] = null;

      if (givesCheck) {
        score += 100;
      }
    }

    if (movingPiece && (movingPiece.type === 'knight' || movingPiece.type === 'bishop')) {
      const startRank = color === 'w' ? 0 : 7;
      if (state.fullmoveNumber <= 4 && move.from.rank === startRank && move.to.rank !== startRank) {
        score += 15;
      }
    }
    return score;
  }

  const next = cloneStateForMove(state);
  next.activeColor = color;
  applyMoveWithNnue(next, move);

  const givesCheck = isInCheck(next, opponentColor(color));
  const hanging = isMovedPieceHanging(next, move, color);

  if (givesCheck && !hanging) {
    score += 40;
  }

  if (maxThinking) {
    if (capturedValue > 0) {
      score += capturedValue * 10 - movedValue;
      const seeNet = seeLiteNet(state, move, color);
      if (seeNet <= SEE_ORDER_PENALTY_THRESHOLD) {
        score -= SEE_ORDER_PENALTY_BASE + Math.abs(seeNet);
      }
    }
    if (givesCheck) {
      score += 60;
    }
  }

  if (hanging) {
    score -= movedValue * 0.75;
  }

  if (movingPiece && (movingPiece.type === 'knight' || movingPiece.type === 'bishop')) {
    const startRank = color === 'w' ? 0 : 7;
    if (state.fullmoveNumber <= 4 && move.from.rank === startRank && move.to.rank !== startRank) {
      score += 15;
    }
  }

  return score;
}

function buildOrderScore(
  state: GameState,
  move: Move,
  color: Color,
  maxThinking: boolean,
  options: {
    preferred?: Move;
    ordering?: OrderingState;
    ply: number;
    prevMove?: Move | null;
  }
): number {
  let score = scoreMoveHeuristic(state, move, color, maxThinking);

  if (state.lastMove && isRecapture(state, move)) {
    score += RECAPTURE_ORDER_BONUS;
  }

  if (options.preferred && sameMove(move, options.preferred)) {
    score += 100000;
  }

  if (options.ordering) {
    const quiet = isQuietForOrdering(state, move, color);
    const historyCap = maxThinking ? MAX_HISTORY_BONUS_CAP : HARD_HISTORY_BONUS_CAP;
    const historyScore = quiet
      ? Math.min(getHistoryScore(options.ordering, move), historyCap)
      : 0;
    const killerScore = maxThinking ? getKillerScore(options.ordering, options.ply, move) : 0;
    const countermoveScore =
      maxThinking && options.prevMove ? getCounterMoveScore(options.ordering, options.prevMove, move) : 0;
    score += killerScore + historyScore + countermoveScore;
  }

  return score;
}

function getKillerScore(ordering: OrderingState, ply: number, move: Move): number {
  const slot = ordering.killerMoves[ply];
  if (!slot) {
    return 0;
  }
  if (slot.primary && sameMove(slot.primary, move)) {
    return 3000;
  }
  if (slot.secondary && sameMove(slot.secondary, move)) {
    return 2000;
  }
  return 0;
}

function getHistoryScore(ordering: OrderingState, move: Move): number {
  return ordering.history[getHistoryIndex(move)] ?? 0;
}

function getCounterMoveScore(
  ordering: OrderingState,
  previousMove: Move,
  move: Move
): number {
  const counter = ordering.counterMoves[getCounterMoveIndex(previousMove)];
  if (counter && sameMove(counter, move)) {
    return COUNTERMOVE_BONUS;
  }
  return 0;
}

function recordCounterMove(
  ordering: OrderingState,
  previousMove: Move | null | undefined,
  move: Move
): void {
  if (!previousMove) {
    return;
  }
  ordering.counterMoves[getCounterMoveIndex(previousMove)] = move;
}

function recordKiller(ordering: OrderingState, ply: number, move: Move): void {
  if (!ordering.killerMoves[ply]) {
    ordering.killerMoves[ply] = {};
  }
  const slot = ordering.killerMoves[ply];
  if (slot.primary && sameMove(slot.primary, move)) {
    return;
  }
  slot.secondary = slot.primary;
  slot.primary = move;
}

function recordHistory(ordering: OrderingState, move: Move, depth: number): void {
  const index = getHistoryIndex(move);
  ordering.history[index] = Math.min(ordering.history[index] + depth * depth, 50000);
}

function decayHistory(ordering: OrderingState): void {
  for (let i = 0; i < ordering.history.length; i += 1) {
    ordering.history[i] = Math.floor(ordering.history[i] * 0.9);
  }
}

function getHistoryIndex(move: Move): number {
  const from = move.from.rank * 8 + move.from.file;
  const to = move.to.rank * 8 + move.to.file;
  return from * 64 + to;
}

function getCounterMoveIndex(move: Move): number {
  return getHistoryIndex(move);
}

function microQuiescence(
  state: GameState,
  alpha: number,
  beta: number,
  currentColor: Color,
  maximizingColor: Color,
  rng: () => number,
  ply: number,
  depthLeft: number,
  nnueMix?: number,
  stopChecker?: () => boolean,
  instrumentation?: SearchInstrumentation
): number {
  if (instrumentation) {
    instrumentation.nodes += 1;
  }
  if (stopChecker && stopChecker()) {
    return evaluateState(state, maximizingColor, { maxThinking: false, nnueMix });
  }

  const legalMoves = getAllLegalMoves(state, currentColor);
  if (legalMoves.length === 0) {
    if (isInCheck(state, currentColor)) {
      return mateScore(currentColor, maximizingColor, ply);
    }
    return 0;
  }

  const standPat = evaluateState(state, maximizingColor, {
    maxThinking: false,
    nnueMix
  });
  if (depthLeft <= 0) {
    return standPat;
  }

  const noisyMoves = legalMoves.filter(
    (move) => isCaptureMove(state, move) || Boolean(move.promotion)
  );
  if (noisyMoves.length === 0) {
    return standPat;
  }

  const ordered = orderMoves(state, noisyMoves, currentColor, rng, {
    maxThinking: false,
    prevMove: state.lastMove
  });
  const maximizing = currentColor === maximizingColor;

  if (maximizing) {
    let value = standPat;
    for (const move of ordered) {
      if (stopChecker && stopChecker()) {
        return value;
      }
      const next = cloneStateForMove(state);
      next.activeColor = currentColor;
      applyMoveWithNnue(next, move);
      value = Math.max(
        value,
        microQuiescence(
          next,
          alpha,
          beta,
          opponentColor(currentColor),
          maximizingColor,
          rng,
          ply + 1,
          depthLeft - 1,
          nnueMix,
          stopChecker,
          instrumentation
        )
      );
      alpha = Math.max(alpha, value);
      if (alpha >= beta) {
        if (instrumentation) {
          instrumentation.cutoffs += 1;
        }
        break;
      }
    }
    return value;
  }

  let value = standPat;
  for (const move of ordered) {
    if (stopChecker && stopChecker()) {
      return value;
    }
    const next = cloneStateForMove(state);
    next.activeColor = currentColor;
    applyMoveWithNnue(next, move);
    value = Math.min(
      value,
      microQuiescence(
        next,
        alpha,
        beta,
        opponentColor(currentColor),
        maximizingColor,
        rng,
        ply + 1,
        depthLeft - 1,
        nnueMix,
        stopChecker,
        instrumentation
      )
    );
    beta = Math.min(beta, value);
    if (alpha >= beta) {
      if (instrumentation) {
        instrumentation.cutoffs += 1;
      }
      break;
    }
  }
  return value;
}

function isRecapture(state: GameState, move: Move): boolean {
  if (!state.lastMove) {
    return false;
  }
  if (!isCaptureMove(state, move)) {
    return false;
  }
  return (
    move.to.file === state.lastMove.to.file &&
    move.to.rank === state.lastMove.to.rank
  );
}

function getForcingExtension(
  state: GameState,
  next: GameState,
  move: Move,
  currentColor: Color,
  depth: number,
  ply: number,
  maxThinking?: boolean
): number {
  if (depth <= 0) {
    return 0;
  }
  // Max-only: broad check extension at any depth (with ply safety limit)
  if (maxThinking && isInCheck(state, currentColor) && ply < MAX_CHECK_EXTENSION_PLY_LIMIT) {
    return 1;
  }
  if (depth > FORCING_EXTENSION_MAX_DEPTH || ply >= FORCING_EXTENSION_MAX_PLY) {
    return 0;
  }
  if (!maxThinking && depth >= 2 && isInCheck(state, currentColor)) {
    return 1;
  }
  if (move.promotion) {
    return 1;
  }
  if (depth >= 2 && isRecapture(state, move)) {
    return 1;
  }
  if (
    isInCheck(next, opponentColor(currentColor)) &&
    !isMovedPieceHanging(next, move, currentColor)
  ) {
    return 1;
  }
  return 0;
}

function quiescence(
  state: GameState,
  alpha: number,
  beta: number,
  currentColor: Color,
  maximizingColor: Color,
  rng: () => number,
  ply: number,
  qDepth: number,
  nnueMix?: number,
  stopChecker?: () => boolean,
  instrumentation?: SearchInstrumentation
): number {
  if (instrumentation) {
    instrumentation.nodes += 1;
  }
  if (stopChecker && stopChecker()) {
    return evaluateState(state, maximizingColor, { maxThinking: true, nnueMix });
  }
  let stopTicker = 0;
  const shouldStopLoop = () => {
    if (!stopChecker) {
      return false;
    }
    if (instrumentation) {
      if ((instrumentation.nodes & 1023) !== 0) {
        return false;
      }
      return stopChecker();
    }
    stopTicker += 1;
    if ((stopTicker & 1023) !== 0) {
      return false;
    }
    return stopChecker();
  };
  const legalMoves = getAllLegalMoves(state, currentColor);
  if (legalMoves.length === 0) {
    if (isInCheck(state, currentColor)) {
      return mateScore(currentColor, maximizingColor, ply);
    }
    return 0;
  }

  const standPat = evaluateState(state, maximizingColor, {
    maxThinking: true,
    nnueMix
  });
  const maximizing = currentColor === maximizingColor;

  if (maximizing) {
    if (standPat >= beta) {
      if (instrumentation) {
        instrumentation.cutoffs += 1;
      }
      return standPat;
    }
    alpha = Math.max(alpha, standPat);
  } else {
    if (standPat <= alpha) {
      if (instrumentation) {
        instrumentation.cutoffs += 1;
      }
      return standPat;
    }
    beta = Math.min(beta, standPat);
  }

  if (qDepth >= QUIESCENCE_MAX_DEPTH) {
    return standPat;
  }

  // Fast check detection for quiet moves: board-swap (same pattern as Phase 5b).
  // Handles direct + discovered checks. Promotions always included (material change).
  const opKingSquareQs = findKingSquare(state, opponentColor(currentColor));
  const filtered = legalMoves.filter((move) => {
    if (isCaptureMove(state, move)) {
      return !shouldPruneCapture(state, move, currentColor);
    }
    if (move.promotion) return true;
    if (!opKingSquareQs) return false;
    const fromId = state.board[move.from.rank][move.from.file];
    const toId = state.board[move.to.rank][move.to.file];
    state.board[move.from.rank][move.from.file] = null;
    state.board[move.to.rank][move.to.file] = fromId;
    const gives = isSquareAttacked(state, opKingSquareQs, currentColor);
    state.board[move.from.rank][move.from.file] = fromId;
    state.board[move.to.rank][move.to.file] = toId;
    return gives;
  });
  if (filtered.length === 0) {
    return standPat;
  }

  const ordered = orderMoves(state, filtered, currentColor, rng, {
    maxThinking: true,
    prevMove: state.lastMove
  });

  if (maximizing) {
    let value = standPat;
    for (const move of ordered) {
      if (shouldStopLoop()) {
        return value;
      }
      const next = cloneStateForMove(state);
      next.activeColor = currentColor;
      applyMoveWithNnue(next, move);
      value = Math.max(
        value,
        quiescence(
          next,
          alpha,
          beta,
          opponentColor(currentColor),
          maximizingColor,
          rng,
          ply + 1,
          qDepth + 1,
          nnueMix,
          stopChecker,
          instrumentation
        )
      );
      if (stopChecker && stopChecker()) {
        return value;
      }
      alpha = Math.max(alpha, value);
      if (alpha >= beta) {
        if (instrumentation) {
          instrumentation.cutoffs += 1;
        }
        break;
      }
    }
    return value;
  }

  let value = standPat;
  for (const move of ordered) {
    if (shouldStopLoop()) {
      return value;
    }
    const next = cloneStateForMove(state);
    next.activeColor = currentColor;
    applyMoveWithNnue(next, move);
    value = Math.min(
      value,
      quiescence(
        next,
        alpha,
        beta,
        opponentColor(currentColor),
        maximizingColor,
        rng,
        ply + 1,
        qDepth + 1,
        nnueMix,
        stopChecker,
        instrumentation
      )
    );
    if (stopChecker && stopChecker()) {
      return value;
    }
    beta = Math.min(beta, value);
    if (alpha >= beta) {
      if (instrumentation) {
        instrumentation.cutoffs += 1;
      }
      break;
    }
  }
  return value;
}

function isCaptureMove(state: GameState, move: Move): boolean {
  if (move.capturedId || move.isEnPassant) {
    return true;
  }
  const target = getPieceAt(state, move.to);
  return Boolean(target);
}

function shouldPruneCapture(state: GameState, move: Move, color: Color): boolean {
  if (!isCaptureMove(state, move)) {
    return false;
  }
  if (givesCheck(state, move, color)) {
    return false;
  }
  const net = seeLiteNet(state, move, color);
  return net <= SEE_QUIESCENCE_PRUNE_THRESHOLD;
}

function getLmrReduction(
  depth: number,
  moveIndex: number,
  inCheck: boolean,
  isQuiet: boolean
): number {
  if (depth < LMR_MIN_DEPTH) {
    return 0;
  }
  if (moveIndex < LMR_START_MOVE) {
    return 0;
  }
  if (inCheck || !isQuiet) {
    return 0;
  }
  return LMR_REDUCTION;
}

function shouldAllowNullMove(state: GameState, color: Color): boolean {
  let totalMaterial = 0;
  let hasNonPawnForSide = false;
  for (const piece of state.pieces.values()) {
    if (piece.type === 'king') {
      continue;
    }
    totalMaterial += PIECE_VALUES[piece.type];
    if (piece.color === color && piece.type !== 'pawn') {
      hasNonPawnForSide = true;
    }
  }
  if (!hasNonPawnForSide) {
    return false;
  }
  if (totalMaterial < NULL_MOVE_MIN_MATERIAL) {
    return false;
  }
  return true;
}

function isQuietForOrdering(state: GameState, move: Move, color: Color): boolean {
  if (move.isCastle || move.promotion) {
    return false;
  }
  if (isCaptureMove(state, move)) {
    return false;
  }
  return !givesCheck(state, move, color);
}

function isQuietForLmr(state: GameState, move: Move, color: Color): boolean {
  return isQuietForOrdering(state, move, color);
}

function givesCheck(state: GameState, move: Move, color: Color): boolean {
  const next = cloneStateForMove(state);
  next.activeColor = color;
  applyMoveWithNnue(next, move);
  return isInCheck(next, opponentColor(color));
}

function getCaptureValue(state: GameState, move: Move): number {
  if (move.capturedId) {
    const captured = state.pieces.get(move.capturedId);
    return captured ? PIECE_VALUES[captured.type] : 0;
  }
  if (move.isEnPassant) {
    return PIECE_VALUES.pawn;
  }
  return 0;
}

function seeLiteNet(state: GameState, move: Move, color: Color): number {
  const movingPiece = getPieceAt(state, move.from);
  const capturedValue = getCaptureValue(state, move);
  if (!movingPiece || capturedValue === 0) {
    return 0;
  }
  const attackerValue = PIECE_VALUES[movingPiece.type];
  const next = cloneStateForMove(state);
  next.activeColor = color;
  applyMoveWithNnue(next, move);

  const movedId = next.board[move.to.rank]?.[move.to.file];
  if (!movedId) {
    return capturedValue - attackerValue;
  }

  const opponentMoves = getAllLegalMoves(next, opponentColor(color));
  let defenderValue = 0;
  for (const reply of opponentMoves) {
    if (reply.capturedId !== movedId) {
      continue;
    }
    const defender = getPieceAt(next, reply.from);
    if (!defender) {
      continue;
    }
    const value = PIECE_VALUES[defender.type];
    if (defenderValue === 0 || value < defenderValue) {
      defenderValue = value;
    }
  }

  return capturedValue - attackerValue - defenderValue;
}

function isMovedPieceHanging(state: GameState, move: Move, color: Color): boolean {
  const movedId = state.board[move.to.rank]?.[move.to.file];
  if (!movedId) {
    return false;
  }
  const opponentMoves = getAllLegalMoves(state, opponentColor(color));
  return opponentMoves.some((candidate) => candidate.capturedId === movedId);
}

function opponentColor(color: Color): Color {
  return color === 'w' ? 'b' : 'w';
}

function sameMove(a: Move, b: Move): boolean {
  return (
    a.from.file === b.from.file &&
    a.from.rank === b.from.rank &&
    a.to.file === b.to.file &&
    a.to.rank === b.to.rank &&
    a.promotion === b.promotion &&
    a.isCastle === b.isCastle &&
    a.isEnPassant === b.isEnPassant
  );
}

function mateScore(currentColor: Color, maximizingColor: Color, ply: number): number {
  const sign = currentColor === maximizingColor ? -1 : 1;
  return sign * (MATE_SCORE - ply);
}

// Test-only: expose mate-distance scoring preference.
export function mateScoreForTest(
  currentColor: Color,
  maximizingColor: Color,
  ply: number
): number {
  return mateScore(currentColor, maximizingColor, ply);
}

// Test-only: exercise the excluded-move alpha-beta path used by singular extensions.
export function alphaBetaWithExcludedMoveForTest(
  state: GameState,
  options: {
    depth: number;
    currentColor: Color;
    maximizingColor: Color;
    rng: () => number;
    excludedMove: Move;
    alpha?: number;
    beta?: number;
    maxThinking?: boolean;
    usePvs?: boolean;
    ply?: number;
  }
): number {
  return alphaBeta(
    state,
    options.depth,
    options.alpha ?? -Infinity,
    options.beta ?? Infinity,
    options.currentColor,
    options.maximizingColor,
    options.rng,
    options.maxThinking ?? true,
    options.usePvs ?? false,
    options.ply ?? 0,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    options.excludedMove
  );
}

// Test-only helpers for SEE-lite assertions.
export function seeLiteNetForTest(state: GameState, move: Move, color: Color): number {
  return seeLiteNet(state, move, color);
}

export function shouldPruneCaptureForTest(
  state: GameState,
  move: Move,
  color: Color
): boolean {
  return shouldPruneCapture(state, move, color);
}

export function getLmrReductionForTest(
  depth: number,
  moveIndex: number,
  inCheck: boolean,
  isQuiet: boolean
): number {
  return getLmrReduction(depth, moveIndex, inCheck, isQuiet);
}

export function shouldAllowNullMoveForTest(state: GameState, color: Color): boolean {
  return shouldAllowNullMove(state, color);
}

export function isRecaptureForTest(state: GameState, move: Move): boolean {
  return isRecapture(state, move);
}

export function getForcingExtensionForTest(
  state: GameState,
  next: GameState,
  move: Move,
  currentColor: Color,
  depth: number,
  ply: number
): number {
  return getForcingExtension(state, next, move, currentColor, depth, ply);
}

// Test-only: expose avoidance selection with synthetic scores.
export function chooseWithRepetitionAvoidanceForTest(
  windowed: {
    move: Move;
    baseScore: number;
    score: number;
    repeatCount: number;
    isRepeat: boolean;
  }[],
  adjustedScores: {
    move: Move;
    baseScore: number;
    score: number;
    repeatCount: number;
    isRepeat: boolean;
  }[],
  options: {
    repeatBanWindowCp?: number;
    repetitionAvoidWindow?: number;
    drawHoldThreshold?: number;
  }
): Move | null {
  const result = enforceRootRepetitionAvoidance(
    windowed as RootScore[],
    adjustedScores as RootScore[],
    options as SearchOptions,
    true
  );
  return result[0]?.move ?? null;
}

function applyMoveWithNnue(state: GameState, move: Move): GameState {
  const weights = getNnueWeights();
  if (weights) {
    const acc = ensureAccumulator(state, weights);
    state.nnue = updateAccumulatorForMove(acc, state, move, weights);
  }
  return applyMove(state, move);
}

function cloneState(state: GameState): GameState {
  const board = state.board.map((row) => row.slice());
  const clonedPieces = new Map<number, Piece>();
  for (const [id, piece] of state.pieces) {
    clonedPieces.set(id, { ...piece });
  }
  return {
    board,
    pieces: clonedPieces,
    activeColor: state.activeColor,
    castlingRights: { ...state.castlingRights },
    enPassantTarget: state.enPassantTarget ? { ...state.enPassantTarget } : null,
    halfmoveClock: state.halfmoveClock,
    fullmoveNumber: state.fullmoveNumber,
    lastMove: state.lastMove ? cloneMove(state.lastMove) : null,
    nnue: state.nnue
      ? {
          inputSize: state.nnue.inputSize,
          hiddenSize: state.nnue.hiddenSize,
          accumulator: new Float32Array(state.nnue.accumulator)
        }
      : undefined
  };
}

// Fast clone that skips NNUE accumulator copy. Use when applyMoveWithNnue
// will be called immediately after (it replaces the accumulator anyway).
function cloneStateForMove(state: GameState): GameState {
  const board = state.board.map((row) => row.slice());
  const clonedPieces = new Map<number, Piece>();
  for (const [id, piece] of state.pieces) {
    clonedPieces.set(id, { ...piece });
  }
  return {
    board,
    pieces: clonedPieces,
    activeColor: state.activeColor,
    castlingRights: { ...state.castlingRights },
    enPassantTarget: state.enPassantTarget ? { ...state.enPassantTarget } : null,
    halfmoveClock: state.halfmoveClock,
    fullmoveNumber: state.fullmoveNumber,
    lastMove: state.lastMove ? cloneMove(state.lastMove) : null,
    nnue: state.nnue
  };
}

function cloneMove(move: Move): Move {
  return {
    from: { ...move.from },
    to: { ...move.to },
    promotion: move.promotion,
    isCastle: move.isCastle,
    isEnPassant: move.isEnPassant,
    capturedId: move.capturedId
  };
}

