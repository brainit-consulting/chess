# Engine Roadmap (Hard + Max Strength)

This is a phased plan to increase playing strength for Hard and Max while preserving the current time caps (Hard ~1000ms, Max 10s with Force Move Now). The plan prioritizes Elo gain per risk/perf cost and keeps Max strictly stronger than Hard.

## Constraints

- Default time budgets: Hard ~1000ms; Max 10s.
- Max must remain stronger than Hard.
- Repetition rate must be reduced without altering time budgets.
- Each phase should be measurable with existing benchmarks (self-play + Stockfish).
- Benchmark baseline (going forward): Hard 1000ms; historical hard800 runIds remain as references.

## Phase 0 - Baseline discipline (no engine changes)

- Change list
  - Keep using the self-play harness with `--swap` and `--fenSuite`.
  - Track decisiveness metrics (captures/pawn moves), repetition rate, mate rate.
- Expected benefit
  - Clear baseline to validate later changes.
- Risks / failure modes
  - None (no engine changes).
- Validation plan
  - Self-play: W/D/L, repetition rate, mate rate, avg plies, decisiveness.
  - Stockfish quick bench: `scripts/bench/quickVsStockfish.ts`.
- Rollback plan
  - Not applicable.

## Phase 1 - Safe anti-draw policy (targets repetition)

Goal: Reduce early threefolds without changing time caps.

- Change list (files)
  - `src/ai/search.ts`
    - In `scoreRootMoves` / `findBestMove`, add a stronger repetition penalty when the engine is ahead (material or eval threshold) and `playForWin` is true.
    - Allow repetition when behind (defensive draw).
  - `src/ai/ai.ts`
    - Expose an optional `repetitionPenalty` scale for Max (stronger than Hard).
  - `src/game.ts`
    - Ensure AI vs AI always passes `playForWin` and recent position keys (already present; keep it on).
- Expected benefit
  - Fewer early threefolds, higher mate rate, better conversion when ahead.
- Risks / failure modes
  - Over-pressing in equal positions; can cause avoidable losses if penalty is too strong.
  - Increased move volatility late in games.
- Validation plan
  - Self-play: drop in repetition rate, increase in mate rate without spike in losses.
  - Track early repetition count and avg repetition ply.
- Rollback plan
  - Feature-flag via option (e.g., penalty scale). Revert to default penalty if loss rate increases.

## Phase 1b - Near repetition penalties + root tie-break (completed)

- Change list (files)
  - `src/ai/search.ts`
    - Add near-repetition vs threefold multipliers and root tie-break away from repeating top moves.
- Results (commit b75cc1a)
  - Self-play (Hard 800 vs Max 3000, swap, fenSuite, seed 3000):
    - Total (Hard perspective): 3-7-0
    - Repetition rate: 60% (down from 80% baseline)
    - Mate rate: 30% (up from 10% baseline)
  - Segment: Hard as White vs Max: 0-5-0, repetition 100%.
  - Segment: Max as White vs Hard: 3-2-0, repetition 20%, mate 60%.
- Takeaway
  - Max conversion improved materially; Hard as White still repeats heavily.

## Phase 1c - Hard-only anti-loop nudge (target Hard repeats)

- Change list (files)
  - `src/ai/search.ts`
    - Add a Hard-only tie-break window expansion when slightly ahead and the best move repeats.
    - Only triggers on near/threefold repeats when a non-repeat move is close in eval.
  - `src/ai/ai.ts`
    - Add `hardRepetitionNudgeScale` (default on for Hard; off for Max/others).
- Expected benefit
  - Reduce early repetition for Hard without weakening Max or changing time caps.
- Risks / failure modes
  - Hard may decline safe draws when slightly ahead; keep window small and gate by eval.
- Validation plan
  - Self-play: same config as Phase 1b; verify lower early repetition while Max remains stronger.
- Rollback plan
  - Set `hardRepetitionNudgeScale` to 0.
- Results (seed 3000 fastcheck)
  - 0-10-0, repetition 100%, mate 0% (ineffective).
- Status
  - Attempted but ineffective; superseded by Phase 3.1 anti-loop constraints.

## Phase 2 - Evaluation upgrades (low risk, steady Elo)

- Change list (files)
  - `src/ai/evaluate.ts`
    - Add cheap pawn-structure terms: passed pawns, doubled/isolated pawns, connected passers.
    - Add rook activity: open files, 7th-rank bonus.
    - Add bishop pair bonus (small).
    - Tapered evaluation (opening/middlegame/endgame weights) to avoid early-queen penalties in late game.
    - Keep extra, higher-cost terms gated by `maxThinking` to preserve Max advantage.
- Expected benefit
  - Better conversion, fewer tactical blunders in quiet positions, improved endgame play.
- Risks / failure modes
  - Evaluation noise if weights are too large.
  - Possible time hit if terms are too expensive (Hard budget).
- Validation plan
  - Self-play: higher mate rate, fewer "other" draws, better decisiveness.
  - Stockfish quick bench: should not regress.
- Rollback plan
  - Guard new terms with feature flags and tune weights down if regressions appear.
- Results (seed 4000 fastcheck)
  - 0-9-1, repetition 80%, mate 10%.
- Phase 2a - Pawn structure + bishop pair (implemented, commit b778dce)
  - Added: doubled pawn penalty (-15cp), isolated pawn penalty (-20cp), passed pawn bonus (+20cp base + 10cp/rank advanced), bishop pair bonus (+30cp, Max only).
  - Pawn structure terms apply to all difficulty levels; bishop pair is Max-only.
  - Upgraded pawnFiles from boolean[] to number[] (backward-compatible).
  - 6 new unit tests (128 total passing).
  - Self-play results (runId `pawnstruct-v1`, Hard 1000ms vs Max 3000ms, 10 games, seed 9000, swap, fenSuite):
    - W/D/L (Hard perspective): 4-5-1, score 65%.
    - Mate rate: 50% (up from 25% baseline).
    - Repetition rate: 30% (down from 75% on s8002).
    - Avg plies: 103.3 (up from 92.5).
    - Decision: accepted.
  - Remaining Phase 2 items (not yet implemented): rook 7th-rank bonus, connected passers, tapered evaluation.

- Phase 2b - Rook on 7th rank + connected passed pawns (implemented, commit 52c7aba)
  - Added: rook on 7th rank bonus (+25cp, +10cp extra if opponent king on back rank), connected passed pawn bonus (+15cp base + 5cp/rank advanced).
  - Both terms apply to all difficulty levels.
  - Added rookSquares tracking to EvalContext.
  - 6 new unit tests (134 total passing).
  - Self-play results (runId `phase2b-rook7th-connpassers`, Hard 1000ms vs Max 3000ms, 10 games, seed 9001, swap, fenSuite):
    - W/D/L (Hard perspective): 6-4-0, score 80%.
    - Mate rate: 60% (up from 50% in Phase 2a).
    - Repetition rate: 20% (down from 30% in Phase 2a).
    - Avg plies: 95.8 (shorter = faster conversion).
    - Zero losses (improved from 1 in Phase 2a).
    - Decision: accepted.
  - Remaining Phase 2 items: tapered evaluation (Phase 2c).

- Phase 2c - Tapered evaluation / material-based game phase (implemented, commit ff4050e)
  - Replaced move-number-based phase with material-based game phase (Q=4, R=2, B/N=1, max 24).
  - Eval weights now interpolate between opening and endgame values based on remaining material.
  - Tapered terms: passed pawns (20→35), rank bonus (10→15), connected passers (15→25, 5→8/rank), doubled penalty (12→20), isolated penalty (15→25), rook on 7th (20→30).
  - King safety terms remain move-number-based (phaseFactor preserved).
  - 6 new unit tests (140 total passing).
  - Self-play results (runId `phase2c-tapered-eval`, Hard 1000ms vs Max 3000ms, 10 games, seed 9002, swap, fenSuite):
    - W/D/L (Hard perspective): 7-3-0, score 85%.
    - Mate rate: 70% (up from 60% in Phase 2b, 25% pre-Phase-2).
    - Repetition rate: 30%.
    - Avg plies: 72.4 (much faster conversion than Phase 2b's 95.8).
    - Zero losses.
    - Decision: accepted.
  - Phase 2 evaluation upgrades complete.

- Hanging major piece penalty (attempted, REJECTED)
  - Penalized queens/rooks attacked by cheaper pieces using existing legal move lists.
  - v1 (scale=0.05, max=40cp): W5-D2-L3, score 60%, 3 losses (too aggressive).
  - v2 (scale=0.03, max=25cp): W5-D5-L0, score 75%, mate rate 50%, rep rate 40% (too passive).
  - Both variants regressed vs Phase 2c baseline (85% score, 70% mate, 0 losses).
  - Root cause: static eval penalty without SEE (Static Exchange Evaluation) cannot distinguish hanging vs defended pieces, causing passive play.
  - Reverted. Requires SEE infrastructure (Phase 7+ scope) to be effective.
  - See `plans/HANGING_PIECE_PENALTY.md` for full analysis.

- Phase 2d - Max-only tapered piece-square tables (implemented, ACCEPTED)
  - Added endgame PST variants for knight and bishop (Max-only `pieceSquareScore()`).
  - Renamed `KNIGHT_PST` → `KNIGHT_PST_OPENING`, `BISHOP_PST` → `BISHOP_PST_OPENING`.
  - Added `KNIGHT_PST_ENDGAME` (max 25cp center) and `BISHOP_PST_ENDGAME` (max 15cp center).
  - Uses `taper()` to blend opening/endgame values based on material game phase.
  - Hard mode completely untouched — change only affects Max difficulty.
  - v1 (all PSTs global, seed 9004): REJECTED — score dropped to 70%, closed Hard-Max gap.
  - v2 (king centralization all levels + Max PSTs, seed 9005): REJECTED — score 60%, mate 20%.
  - v3 (Max-only tapered PSTs, seed 9006): ACCEPTED.
  - Control experiment (baseline code, seed 9006): score 60%, W3-D6-L1, confirmed seed variance.
  - v3 vs control: score 70% vs 60% (+10pp), losses 0 vs 1, rep rate 50% vs 60%.
  - Key lesson: seed variance is significant — always run control benchmarks with same seed.
  - See `plans/GLOBAL_TAPERED_PST.md` for full analysis.

- Phase 2e - King proximity to passed pawns (implemented, ACCEPTED)
  - Added `passedPawns` field to EvalContext; refactored `pawnStructureScore()` to expose detected passed pawns.
  - Added `chebyshevDistance()` helper and `passedPawnKingProximity()` scoring function.
  - Rewards friendly king close to own passed pawns and penalizes enemy king far from passed pawns.
  - Endgame-only via `taper(0, bonus, gamePhase)` — zero effect in opening.
  - Constants: `PASSED_PAWN_ENEMY_KING_DIST_SCALE = 8`, `PASSED_PAWN_FRIENDLY_KING_CLOSE_SCALE = 6`.
  - Max bonus per passed pawn: 56cp in pure endgame. Moderate — won't dominate the eval.
  - Max-only: wired into `evaluateMaxThinking()`. Hard mode completely untouched.
  - 3 new unit tests (143 total passing).
  - Control (baseline, seed 9007): W3-D7-L0, score 65%, mate 30%, rep 50%, avg plies 121.7.
  - Phase 2e (seed 9007): W4-D6-L0, score 70%, mate 40%, rep 60%, avg plies 83.4.
  - Delta: +5pp score, +10pp mate rate, -38.3 avg plies (much faster conversion), 0 losses.
  - Decision: accepted. King proximity dramatically speeds up endgame conversion.

- Phase 2f - Max-only king endgame centralization PST (implemented, ACCEPTED)
  - Added `KING_PST_ENDGAME` table (64 values, max 25cp center, -20cp corners).
  - Added `kingEndgamePst()` function using `taper(0, endgame_value, gamePhase)` — zero opening effect.
  - Max-only: wired into `evaluateMaxThinking()`. Hard mode completely untouched.
  - Addresses perpetual check draws: winning side's king centralizes in endgame, harder to perpetual-check.
  - Phase 2d-v2 tried king centralization globally and was REJECTED; Max-only version succeeds.
  - 3 new unit tests (146 total passing).
  - Control (baseline, seed 9008): W2-D7-L1, score 55%, mate 30%, rep 60%, avg plies 107.9.
  - Phase 2f (seed 9008): W4-D6-L0, score 70%, mate 40%, rep 30%, avg plies 119.4.
  - Delta: +15pp score, +10pp mate rate, -30pp rep rate, 0 losses vs 1, games +11.5 plies.
  - Decision: accepted. Strongest single improvement so far — halved repetition rate and eliminated losses.

- Phase 2g - Max-only lone king mating knowledge (implemented, ACCEPTED)
  - Added `loneKingMatingScore()` function detecting KQ vs K (lone king) endgames.
  - Three scoring components: enemy king edge distance (15cp/unit), corner proximity (10cp/unit), friendly king closeness (12cp/unit).
  - Max bonus ~131cp when enemy king is cornered and friendly king is adjacent — strong gradient toward mating positions.
  - Max-only: wired into `evaluateMaxThinking()`. Hard mode completely untouched.
  - Addresses specific failure pattern: engine had KQ vs K but couldn't deliver checkmate (36% of draws in cumulative analysis).
  - 4 new unit tests (103 total passing).
  - Control (baseline, seed 9011): W3-D7-L0, score 65%, mate 30%, rep 50%, avg plies 122.6.
  - Phase 2g (seed 9011): W3-D7-L0, score 65%, mate 30%, rep 40%, avg plies 128.4.
  - Delta: 0pp score, 0pp mate rate, -10pp rep rate, 0 losses. G1 flipped draw→win, G3 flipped win→draw (net zero).
  - Decision: accepted. Score neutral but rep rate improved; feature is narrowly targeted (KQ vs K only) and theoretically sound. No regressions.
  - Phase 2g-v2 (stronger constants 35/20/25 + KR vs K): REJECTED. Score dropped 70%→65%, mate rate -10pp, avg plies +43. Over-strong bonuses caused engine to prioritize cornering over tactical checkmate delivery.
  - Cumulative validation (seeds 9013+9014, 20 games): W7-D13-L0, score 67.5%, mate 35%, rep 55%, avg plies 99.6. Zero losses. +7.5pp over control baselines.

- Phase 2h - Max-only rook on open/semi-open file bonus (attempted, REJECTED)
  - Added `rookOpenFileScore()` — 20cp open file, 10cp semi-open file, Max-only.
  - Control (seed 9015): W4-D6-L0, 70%, 0 timeouts.
  - Phase 2h (seed 9015): W3-D6-L1, 55%, 16 Max timeouts.
  - Regression: score -15pp, 1 loss, massive timeout increase. Reverted.

- Phase 2i - Max-only knight outpost bonus (implemented, ACCEPTED)
  - Added `knightOutpostScore()` — 20cp bonus for knights on ranks 4-6 (white) or 2-4 (black), supported by a friendly pawn, and no enemy pawns on adjacent files that could attack.
  - Uses existing `pawnRanks` infrastructure for efficient pawn lookups.
  - Max-only: wired into `evaluateMaxThinking()`. Hard mode completely untouched.
  - 3 new unit tests (106 total passing).
  - Control (baseline, seed 9015): W4-D6-L0, score 70%, mate 40%, rep 60%, avg plies 94.9.
  - Phase 2i (seed 9015): W6-D4-L0, score 80%, mate 60%, rep 40%, avg plies 72.7.
  - Delta: +10pp score, +20pp mate rate, -20pp rep rate, -22 avg plies. Zero losses.
  - Decision: accepted. Strong improvement across all metrics — best single result since Phase 2c.

- Phase 2j - Max-only pawn piece-square tables (attempted, REJECTED)
  - Added `PAWN_PST_OPENING` and `PAWN_PST_ENDGAME` tables (center pawns favored in opening, advancement in endgame).
  - Extended `pieceSquareScore()` to include pawns alongside knight/bishop.
  - Control (seed 9016): W3-D7-L0, 65%, 0 timeouts, avg plies 124.6, rep rate 60%.
  - Phase 2j (seed 9016): W2-D8-L0, 60%, 3 timeouts, avg plies 90.8, rep rate 80%.
  - Regression: score -5pp, rep rate +20pp, repetitions happen 40 plies earlier (avg rep ply 96.75 vs 137). Reverted.

- Phase 2k - Extend lone king mating to KR vs K (implemented, ACCEPTED)
  - Extended `loneKingMatingScore()` to detect rook (not just queen) as the major piece.
  - Changed `winnerHasQueen` to `winnerHasMajor` checking for queen OR rook.
  - Same v1 constants (15/10/12) — Phase 2g-v2 tried KR vs K with boosted constants and was REJECTED; this keeps them unchanged.
  - 1 new unit test (107 total passing).
  - Control (baseline, seed 9017): W1-D9-L0, score 55%, mate 10%, rep 60%, avg plies 126, 5 Max timeouts.
  - Phase 2k (seed 9017): W5-D5-L0, score 75%, mate 50%, rep 50%, avg plies 97.3, 0 Max timeouts.
  - Delta: +20pp score, +40pp mate rate, -10pp rep rate, -28.7 avg plies, -5 timeouts. Zero losses.
  - Decision: accepted. Strongest single improvement — directly converts KR vs K endgames that previously drew.
  - Cumulative validation (seeds 9018+9019, 20 games): W7-D13-L0, score 67.5%, mate 35%, rep 60%. Zero losses.

- Phase 2l - Max-only rook behind passed pawn bonus (attempted, REJECTED)
  - Added `rookBehindPassedPawn()` — 20cp endgame-tapered bonus when own rook is behind own passed pawn.
  - Control (seed 9020): W4-D5-L1, 65%, mate 50%, rep 40%.
  - Phase 2l (seed 9020): W2-D8-L0, 60%, mate 20%, rep 80%.
  - Regression: score -5pp, mate rate -30pp, rep rate +40pp. Reverted.

- Phase 3a - Max-only futility pruning (attempted, REJECTED)
  - Added futility pruning at depth 1-2 (margins 250/500cp), skipping quiet moves when static eval + margin can't improve alpha/beta.
  - Control (seed 9021): W5-D5-L0, 75%, mate 50%, rep 30%.
  - Phase 3a (seed 9021): W3-D6-L1, 60%, mate 40%, rep 60%.
  - Regression: score -15pp, gained 1 loss, rep rate +30pp. Margins too aggressive. Reverted.

- Phase 3b - Max-only broad check extensions (ACCEPTED)
  - Broadened check extensions for Max: extend search by 1 ply when side to move is in check, at any depth (ply < 30 safety limit). Hard mode unchanged (restricted to depth 2, ply < 6).
  - Seed 9022: Control W5-D5-L0 (75%), Phase 3b W5-D5-L0 (75%). Neutral score but rep rate -10pp, avg rep ply +43.
  - Seed 9023: Control W2-D8-L0 (60%), Phase 3b W5-D5-L0 (75%). +15pp score, +30pp mate rate.
  - Aggregate (20 games): Control W7-D13-L0 (67.5%), Phase 3b W10-D10-L0 (75%). +7.5pp score, +15pp mate rate, -15pp rep rate. Zero losses.
  - Decision: accepted. Broad check extensions let Max see through check sequences at any depth, converting more games decisively.

- Phase 3c - Max-only log-based LMR (attempted, REJECTED)
  - Replaced flat R=1 LMR with log formula `floor(ln(depth)*ln(moveIndex)*0.6)`, capped at R=2.
  - Control (seed 9024): W5-D5-L0 (75%). Phase 3c: W3-D7-L0 (65%). -10pp, -20pp mate. Reverted.

- Phase 3d - Max-only broad promotion/giving-check extensions (attempted, REJECTED)
  - Broadening all forcing extensions caused search explosion (giving check + in-check extension loop).
  - Promotion-only variant: W5-D4-L1 vs control W5-D5-L0. Gained 1 loss, +5 Max timeouts. Reverted.

- Phase 3e - Dynamic repeat ban window scaling (attempted, REJECTED)
  - Widened repeat avoidance window when winning big: `effectiveWindow = 100 + max(0, bestScore-300)*0.33`, capped 500.
  - Seed 9024: +5pp. Seed 9025: -5pp. Aggregate neutral (80% = 80%). Reverted.

- Cumulative validation (post-Phase 3b, seeds 9026+9027): W5-D15-L0, 62.5%. Zero losses.
- Grand cumulative (seeds 9018-9019, 9022-9023, 9026-9027, 60 games): W22-D38-L0, 68.3%. Zero losses.

- Bugfix: non-finite score in repeat ban window (ACCEPTED)
  - Fixed: when best repeat move had non-finite baseScore (Infinity/-Infinity from forced move / time cutoff), `bestScore - avoidWindow` produced NaN, silently breaking the ban window — no non-repeat could ever qualify as a candidate.
  - Fix: fall back to `REPETITION_CLEAR_DISADVANTAGE` threshold when baseScore is non-finite.
  - Seed 9026: W1-D9-L0 (55%) → W5-D5-L0 (75%), +20pp. Seed 9027: W4-D6-L0 (70%) = W4-D6-L0 (70%), neutral.
  - Aggregate (20 games): +10pp score, zero losses.

- Phase 4a - Singular extensions for Max (ACCEPTED)
  - When TT best move is clearly superior (all alternatives fail low in a verification search at depth/2), extend the TT move's search by 1 ply.
  - Constants: SE_MIN_DEPTH=5, SE_TT_DEPTH_MARGIN=3, SE_MARGIN_PER_DEPTH=3cp.
  - Handles maximizing/minimizing asymmetry: maximizing checks alternatives fail low, minimizing checks alternatives fail high.
  - Seed 9028: W4-D6-L0 (70%) → W6-D3-L1 (75%), +5pp. Seed 9029: W4-D5-L1 (65%) → W4-D6-L0 (70%), +5pp.
  - Aggregate (20 games): W8-D11-L1 (67.5%) → W10-D9-L1 (72.5%), +5pp. Losses neutral (1 each).

- Phase 4b - Internal Iterative Deepening for Max (ACCEPTED)
  - When no TT best move exists at depth >= 4, do a shallow search (depth - 2) to find a good move for ordering.
  - Constants: IID_MIN_DEPTH=4, IID_REDUCTION=2.
  - Only triggers at positions without TT entries — overhead is bounded.
  - Seed 9032: W1-D9-L0 (55%) → W5-D5-L0 (75%), +20pp. Seed 9033: W4-D6-L0 (70%) → W6-D4-L0 (80%), +10pp.
  - Aggregate (20 games): W5-D15-L0 (62.5%) → W11-D9-L0 (77.5%), +15pp. Zero losses.

- History-aware LMR (REJECTED)
  - Exempting high-history quiet moves from LMR (thresholds 300 and 1500 tested).
  - Caused search expansion → +3-11 Max timeouts, +1 loss. Can't reduce fewer moves at our time budget.

## Phase 3 - Search and ordering improvements (moderate risk)

- Change list (files)
  - `src/ai/search.ts`
    - Enable a small TT for Hard (limited size) to cut blunders while staying within 1000ms.
    - Add basic killer/history ordering for Hard, but keep Max with deeper TT and full ordering.
    - Consider light quiescence for Hard at depth 0 for captures only (optional).
  - `src/ai/ai.ts`
    - Separate `maxDepth` and ordering caps for Hard vs Max.
- Expected benefit
  - Higher tactical reliability for Hard, stronger Max conversion with deeper pruning.
- Risks / failure modes
  - Time spikes if TT or ordering grows too large.
  - Reduced variation if ordering becomes too rigid.
- Validation plan
  - Self-play: Hard should improve but Max should remain stronger (W/D/L vs Max).
  - Track average move time and timeouts; ensure Hard stays ~1000ms.
- Rollback plan
  - Keep ordering and TT sizes configurable; revert to current maxThinking-only path if needed.
- Results (seed 5000 fastcheck)
  - 0-10-0, repetition 100%, mate 0%.

## Phase 3.1 - Anti-loop root constraints (pending validation)

- Change list (files)
  - `src/ai/search.ts`
    - Root avoidance constraint: if the top move repeats and a non-repeat is within an eval window, choose the best non-repeat when not losing.
    - Two-ply anti-loop penalty on top root moves that quickly return to recent positions.
  - `src/ai/ai.ts`
    - Defaults (Hard vs Max):
      - Avoid window: Hard 20cp, Max 35cp.
      - Two-ply repeat penalty: Hard 18cp, Max 30cp.
      - Draw-hold threshold: -80cp.
      - Top-N for two-ply check: 6.
- Expected benefit
  - Reduce repetition loops without time-cap changes; preserve Max > Hard.
- Risks / failure modes
  - Small eval regressions if the window is too wide; ensure losing side can still repeat.
- Validation plan (local)
  - Fastcheck: `npm run bench:selfplay -- --hardMs 800 --maxMs 3000 --batch 5 --swap --fenSuite --seed 6000 --runId phase3_1-fastcheck`
  - Real cap: `npm run bench:selfplay -- --hardMs 800 --maxMs 10000 --batch 5 --swap --fenSuite --seed 6000 --runId phase3_1-10000ms`
- Results
  - Pending local validation.

## Phase 4 - Search efficiency + ordering (browser-friendly)

- Change list (files)
  - Phase 4.1 (implemented):
    - PVS in alpha-beta for maxThinking (null-window re-search on non-PV moves).
    - Countermove heuristic for quiet moves (Max only).
    - Root contempt bias in play-for-win scoring (Hard 10cp, Max 20cp; draw-hold threshold -80cp).
    - Quiet history ordering strengthened for Max, modest for Hard.
    - Bench diagnostics: root top moves + chosen move reason in self-play meta.
  - Phase 4.1b (implemented):
    - Root repeat-ban policy: prefer non-repeats within a window when not losing (Hard 60cp, Max 100cp).
    - Diagnostics summarizer for self-play move reasoning (bench-only).
  - Phase 4.1c (implemented):
    - Progress bias for quiet development (minor development, castling/king safety, pawn advance).
    - Twofold repulsion multiplier (stronger than generic near-repeat, below threefold).
    - Root ordering deprioritizes quiet repeat moves when not losing.
  - Phase 4.2 (implemented, locked): bounded selective extensions (recapture-first) with check-extension gating.
  - Phase 4.3 (implemented, commit ecbdd1a): defensive repetition awareness, in-check ordering, mate-distance preference.
  - Phase 4.4 (step 1 implemented, commit c37ffcc): check-pressure safety bias for in-check evasions.
  - Phase 4.4.2 / 4.4.2b (regressed, rolled back): archived check-extension experiments.
- Expected benefit
  - Lower node count for the same depth, higher tactical clarity, fewer drawish loops.
- Risks / failure modes
  - Over-pruning can hide tactics; ordering bias can reduce variety.
- Validation plan
  - Self-play: repetition rate, mate rate, avg plies, timing.
  - Stockfish quick bench: no regression.
- Rollback plan
  - Keep changes gated by `maxThinking` first; revert subphase independently.
- Results
  - Phase 4.1 fastcheck (seed 7000, maxMs 3000): 0-10-0, repetition 100%, mate 0%.
  - Phase 4.1b: pending local validation (seed 7000).
  - Phase 4.1c: pending local validation (shuffle-loop focus).
  - Phase 4.2: locked; no further ladder rungs until Phase 4.3 changes land.
  - Phase 4.3: implemented (commit ecbdd1a).
  - Phase 4.3 baseline reconfirmed: runId `phase4_3-reconfirm-hard800-vs-sf500-b25` (avg plies ~36.3).

### Phase 4.2 detail (completed and locked)

- Objectives
  - Improve tactical stability and conversion while keeping Hard within ~1000ms.
  - Reduce repetition collapse or keep it stable (no regressions vs Phase 4.1 baseline).
  - Preserve Max > Hard strength ordering.
- Changes delivered
  - 4.2A Recapture extension (primary)
    - Add a +1 ply extension for immediate recaptures at the root and inside search.
    - Focus on recapture-first to stabilize tactics without opening full tactical explosions.
  - 4.2B Optional check-extension gating (secondary)
    - Gate the existing check extension so noisy/hanging checks do not inflate depth.
    - Only extend checks that are safe or materially sensible.
- Guardrails / caps
  - Depth gate: extension only when depth > 0 and a small per-line cap is not exceeded.
  - Ply gate: cap total extension plies per line (same style as current forcing-extension caps).
  - Hard-first budget: keep extensions lightweight for Hard; Max can be slightly more permissive.
  - Time-aware: never bypass the existing stop/timeout checks.
- Validation plan
  - Stockfish ladder rungs completed for Hard 800ms vs Stockfish 600/500/400ms (swap + FEN suite).
  - Track repetition rate, mate rate, avg plies, timeouts, and W/D/L.
- Success criteria
  - No increase in Hard timeouts.
  - Mate rate stable or higher; repetition rate stable or lower.
  - No major regression in W/D/L vs Phase 4.1 baseline.
- Out of scope (Phase 4.2)
  - No futility/razoring pruning changes.
  - No evaluation tuning or new eval terms.
  - No 50-move rule or draw-rule changes.

### Phase 4.3 detail (implemented, commit ecbdd1a)

- Objectives
  - Reduced loop resilience in losing positions without weakening defensive draw chances.
  - Improved tactical stability by prioritizing evasions when in check.
  - Prefer faster mates when winning and delay mates when losing.
- Delivered changes
  - 4.3A Perpetual/repetition awareness when losing
    - Repetition penalties and loop penalties are skipped when below the draw-hold threshold.
  - 4.3B In-check move ordering (evasions first)
    - When in check, evasions are ordered ahead of non-evasions.
  - 4.3C Mate-distance preference
    - Mate scoring now prefers shorter mates and delays losses for both Hard and Max.
- Guardrails / caps
  - No benchmark harness changes during Phase 4.3.
  - Preserve Hard ~1000ms and Max 10s caps; no extra heavy eval terms.
  - Keep Max stronger than Hard (Max-only enhancements may be added later if needed).
- Validation
  - Unit tests: `npx vitest run --reporter dot` (added checks for in-check ordering, mate-distance preference, and repetition behavior when losing).
  - Stockfish tracking rung (planned): Hard 800ms vs Stockfish 500ms (b25) after Phase 4.3 changes.
  - Stockfish tracking rung (actual baseline): runId `phase4_2-hard800-vs-sf500-b25` (pre-Phase 4.3 reference in `docs/ScorpionChessEngineVsStockfishReport.md`).
- Success criteria
  - No increase in Hard timeouts.
  - Repetition rate stable or lower; mate rate stable or higher.
  - No regression in Hard vs Max ordering.

### Phase 4.4 detail (step 1 implemented, commit c37ffcc)

- Objective
  - Reduce mate losses by improving the ordering of check evasions (capture > block > king move).
- Delivered change (step 1)
  - Added check-pressure safety bias in in-check move ordering:
    - Capture evasions are prioritized ahead of blocks, with king moves last.
    - King moves into attacked squares are penalized to avoid unsafe evasions.
  - Ordering-only change (no evaluation changes, no legality changes).
- Validation
  - Unit tests: deterministic ordering for capture vs block vs king move; king-into-attack penalty.
  - Stockfish tracking rung after Step 1 (planned): Hard 800ms vs Stockfish 500ms (b25).

- Rolled back experiments (4.4.2 / 4.4.2b)
  - Summary
    - Both experiments showed avg-plies collapse (~35-37 down to ~28-29) with no Elo improvement.
    - SF500 b25 runs remained shutouts with mate-heavy endings.
  - Evidence
    - 4.4.2 runId: `phase4_4_2-hard800-vs-sf500-b25` (avg plies ~28.5).
    - 4.4.2b runId: `phase4_4_2b-hard800-vs-sf500-b25` (avg plies ~29.2).
  - Archive
    - Preserved at branch `archive/phase-4.4-check-extension-experiments`.

## Phase 5 - Endgame conversion (target late-game draws)

- Phase 5.1 (implemented, commit 0f7daf8): king ring safety penalty (attack count).
  - Validation: unit tests + SF500 b25 tracking rung (runId `phase5_1-kingSafety-hard800-vs-sf500-b25`).
- Phase 5.1b (implemented, commit 9f3512a): king ring penalty without full movegen.
  - Validation: unit tests + SF500 b25 tracking rung (runId `phase5_1b-kingSafety-hard800-vs-sf500-b25`).
- Phase 5.1c (implemented, merged to main in v1.1.56; commit 036700e): king ring penalty applies only when queens remain (midgame gate).
  - Validation: unit tests + SF500 b25 tracking rung (runId `phase5_1c-kingSafety-queenGate-hard800-vs-sf500-b25`).
- Phase 5.1d (reverted): king ring penalty coefficient probe (4cp).
  - Reverted (regression): SF500 b25 avg plies 38.3 -> 32.4 at coeff=4; kept 5.1c.
- Branch status: 5.1c is the current best variant; 5.1d reverted due to regression (runId `phase5_1d-kingSafety-queenGate-coeff4-hard800-vs-sf500-b25`).

- Change list (files)
  - `src/ai/evaluate.ts`
    - Add king activity in endgames, pawn races, opposition heuristics.
  - Optional: add small KPK lookup (hard-coded or lightweight table).
- Expected benefit
  - Better conversion in pawn endings; lower repetition in simplified positions.
- Risks / failure modes
  - Heuristic bugs can cause blunders in edge cases.
- Validation plan
  - FEN suite focused on endgames; track conversion rate and mate rate.
- Rollback plan
  - Wrap endgame heuristics behind a feature flag; disable if regressions appear.

## Max remains stronger than Hard

To preserve the strength gap:
- Keep max-only features (TT depth, aspiration windows, quiescence, null-move, LMR).
- If adding shared evaluation terms, add extra terms only under `maxThinking`.
- Use larger repetition penalty for Max than Hard in AI-vs-AI play.

## Validation checklist (every phase)

- Self-play (Hard vs Max): W/D/L, repetition rate, mate rate, avg plies, decisiveness metrics.
- Stockfish quick bench: verify no regression in baseline.
- FEN/tactics suite: measure tactical stability and conversion.
- Time budget guardrails: Hard avg move time stays near 1000ms; Max under 10s with Force Move Now.

## Phase 6 — Time Ladder Plan (Hard + Max)

Purpose / hypothesis
- Increase think-time budgets incrementally (time-only) to see if quality improves before changing depth caps.
- Quality proxy remains: avg plies per game, plus W/D/L and end reasons (mate/repetition).
- Ladder runs isolate time budget effects (one axis at a time).

Controls / invariants (checklist)
- [ ] Same harness, same timeout tolerance.
- [ ] Stockfish settings fixed: Threads=1, Hash=64MB, Ponder=false.
- [ ] Same run parameters: seed=7000, swap=true, fenSuite=true, batch=25 (50 games total).
- [ ] Same opponent time control: Stockfish movetime=500ms.
- [ ] Engine mode: hard (for the Hard ladder).
- [ ] Do NOT alter depth caps for these runs (time-only).
- [ ] Clarification: `--movetime <HARD_MS>` is Scorpion per-move time; `--stockfishMovetime 500` is Stockfish per-move time.

### Run sequence (Hard time ladder, depth unchanged)

A) Baseline reference (already exists, do not rerun unless noted)
- Reference runId: `phase4_3-reconfirm-hard800-vs-sf500-b25`
- Notes:
  - v1.1.55 baseline reconfirm
  - Used as the comparison point for avg plies and timeout behavior

B) Phase 6 — Hard time ladder (time-only)

Command template (copy verbatim; vary `--movetime` and `--runId` only):
```
npm run bench:quick -- --stockfish "C:\\Users\\snake\\Downloads\\stockfish-windows-x86-64-avx2\\stockfish\\stockfish-windows-x86-64-avx2.exe" --batch 25 --movetime <HARD_MS> --stockfishMovetime 500 --mode hard --swap --fenSuite --seed 7000 --runId <RUNID> --reset
```

Rungs:
1) HARD_MS = 800
   - runId: `phase6-time-hard800-vs-sf500-b25`
   - Note: optional sanity re-run only if drift is suspected
2) HARD_MS = 1200
   - runId: `phase6-time-hard1200-vs-sf500-b25`
3) HARD_MS = 1500
   - runId: `phase6-time-hard1500-vs-sf500-b25`

### Optional: Max time ladder (if/when we add a comparable bench path)

- Reserved / not yet executed.
- Do NOT add commands unless the harness supports Max symmetrically.
- Reserved runIds:
  - `phase6-time-max10s-vs-sf500-b25`
  - `phase6-time-max12s-vs-sf500-b25`
  - `phase6-time-max15s-vs-sf500-b25`

Success / stop criteria
- Primary success: avg plies increases versus the current baseline without timed-out moves increasing by more than ~10% relative.
- If timeouts increase materially (e.g., >~5% of moves):
  - Do NOT change tolerance
  - Log the result and reassess
- If avg plies does not improve at higher time budgets:
  - Do NOT increase depth caps yet
  - Pivot to search efficiency and/or evaluation improvements instead

Reporting instructions
- After each rung, append a new result block to `docs/ScorpionChessEngineVsStockfishReport.md`.
- Keep runId naming consistent.
- Never overwrite old run folders unless explicitly re-running with `--reset`.
- Record the engine commit SHA in the report header as usual.

## Phase 8 — NNUE + Defensive Consistency (Hard + Max)

Purpose / hypothesis
- Raise strength and stability by making NNUE the primary evaluation and reducing blunders.
- Emphasis on defensive solidity and long-term planning; keep performance tractable.

Controls / invariants (checklist)
- [ ] Keep search/time caps unchanged unless explicitly called out.
- [ ] Keep benchmarks and runId conventions consistent.
- [ ] Track ACPL, blunder rate, and loss-type breakdown in addition to Elo.

### 8.1 NNUE primary evaluation (implemented, commit 94b5123)
- Why: stronger, smoother evaluation; better positional judgment.
- Deliverables: NNUE feature encoder + accumulator updates; weight loader + starter weights; hybrid eval with default nnueMix=0.0 (Max-only).
- Validation: unit tests (determinism, mirror symmetry, accumulator make/unmake, weight header parse). Benchmark runs pending (no NNUE mix enabled yet).
- Risks: eval drift, perf regressions; mitigated via incremental accumulator and perf tracking.
- Activation wiring fixes (commits 9c3af99, f7eed1d, b00fe3a): fix options undefined bug; thread nnueMix through alphaBeta/quiescence.

### 8.2 Defensive safeguards (planned)
- Why: reduce hanging pieces, missed tactics, and collapse losses.
- Ideas: critical-position extensions; verification re-search for sharp drops; safer tie-breaks.
- Validation: lower blunder rate and slower loss curves vs stronger engines.

### 8.3 Positional planning improvements (planned)
- Why: improve pawn structure, piece coordination, and endgame steering.
- Ideas: targeted NNUE training emphasis; small hybrid nudges if needed.
- Validation: improved results in positional/endgame suites.

### 8.4 Data-driven improvement loop (planned)
- Why: systematic correction of recurring mistakes.
- Deliverables: PGN annotation + mistake mining pipeline; targeted training sets.
- Validation: measurable drop in repeated failure patterns.

### 8.5 Benchmarking & metrics (planned)
- Core metrics: Elo/SPRT, ACPL, blunder rate, draw ratio vs stronger engines, loss-type breakdown, NPS/strength-per-node, endgame conversion.
- Suite structure: tactical, positional, endgame, match play.

### 8.6 NNUE training pipeline (implemented, commit 6901135)
- Deliverables: Python training script (clean-filtered JSONL), Huber loss, gameId split, weight writer.
- Status: smoke-trained weights produced for validation only.
- Note: weights trained but NOT activated in engine (nnueMix stays 0.0).
- Wrap-up note: Max-only NNUE activation tests show mix 0.10 is stable; mix 0.15 is rejected (earlier collapse). Default remains 0.0 until activation decision.

Notes / sequence
- Start with NNUE integration + stability (do not proceed until stable).
- Then defensive safeguards; then data-mining loop and training iterations.

## Phase 7 — Tactical Depth & Threat Awareness (Hard + Max)

Purpose / hypothesis
- Improve tactical accuracy by effectively looking 2–3 plies deeper in forcing lines without changing time budgets.
- Focus on search efficiency and leaf-level threat awareness, not broad eval changes.

Controls / invariants (checklist)
- [ ] No time-budget changes in Phase 7 (Hard/Max caps stay as-is).
- [ ] No benchmark harness changes.
- [ ] Same tracking rung for comparability (Hard vs SF500 b25, swap, fenSuite, seed=7000).

### 7.1 Hard leaf check-only micro-quiescence (planned)
- Why: catches immediate checking threats at leaf without full quiescence cost.
- Files: `src/ai/search.ts`.
- Tests: leaf position where a checking move refutes a tactic at depth boundary.
- Success criterion: avg plies >= 38.0 with no timeout regression vs baseline rung.
- Risks: minor node increase in check-rich positions.

### 7.2 Hard PVS enablement (planned)
- Why: reduces node count so Hard can reach deeper effective depth within the same time cap.
- Files: `src/ai/search.ts`, `src/ai/ai.ts` (wiring `usePvs` for Hard).
- Tests: deterministic position where PVS returns same best move as full-window search.
- Success criterion: avg plies >= 38.0 with stable timeouts.
- Risks: incorrect window handling could cause PV instability if bugs exist.

### 7.3 Hard conservative LMR/null-move gating (planned)
- Why: cut obvious quiet move branches to allow deeper tactical lines.
- Files: `src/ai/search.ts`.
- Tests: ensure LMR/null-move is disabled in check and in low-material endgames.
- Success criterion: avg plies >= 38.0 and timeout rate not worse than baseline.
- Risks: over-pruning can miss tactics; must be tightly gated.

### 7.4 Forcing-extension cap tuning (planned)
- Why: deepen recapture/check lines by +1 ply without opening broad search.
- Files: `src/ai/search.ts`.
- Tests: recapture/check line where extension improves tactical stability.
- Success criterion: avg plies >= 38.0 and no timeouts regression.
- Risks: time spikes in tactical positions if caps are too loose.

### 7.5 In-check node extension (planned)
- Why: add 1 ply only when side to move is in check to improve defense.
- Files: `src/ai/search.ts`.
- Tests: in-check position where one evasion fails on next ply and one survives.
- Success criterion: avg plies >= 38.0 with stable timeouts.
- Risks: depth blowup if applied outside strict guardrails.

## Phase 9 - Time Safety & Timeout Reduction (Hard + Max)

Purpose / hypothesis
- Reduce engine timed-out moves from ~2% to <1% (target <0.5%) at existing time controls.
- Improve strength-per-time by preventing deep search from overrunning the time budget.
- Keep gameplay identical except for fewer timeouts and better time management.

Controls / invariants (checklist)
- [ ] Do not change evaluation logic (including NNUE defaults).
- [ ] Do not change search correctness or move legality rules.
- [ ] Keep default time controls unchanged (Hard=1000ms, Max ladder unchanged).
- [ ] No benchmark parameter changes unless explicitly called out as measurement only.

### 9.1 Instrumentation (implemented, commit 9b0d1b0)
- Deliverables:
  - Log/track per-move: allocated ms, actual ms, depth reached, nodes, NPS, cutoffs, and fallback/early-exit use.
  - Expose these in bench meta JSON for timeout-cause analysis.
- Validation:
  - Unit test: instrumentation does not change chosen move for deterministic seeds.

### 9.2 Hard time budget guardrails (implemented, commit 994c9ce)
- Deliverables:
  - Soft stop: stop deepening when remaining budget < X ms (dynamic based on prior iteration cost).
  - Hard stop: safe exit before deadline with best-known PV (never exceed budget).
  - Ensure iterative deepening returns last completed depth result reliably.
  - AI-vs-AI Hard safety timer: send stop request at maxTimeMs + small grace to prevent runaway moves.
- Validation:
  - Timeout rate drops on the same rung (Hard1000 vs SF500) without increasing early collapse metrics.

### 9.3 MaxThinking time ladder guardrails (planned)
- Deliverables:
  - Similar guardrails but with larger budget; emphasize stability (no runaway searches).
  - Avoid giant last-iteration overrun (cap next depth attempt if previous depth cost exploded).
- Validation:
  - Timeout rate drops on Max rung without lowering avg plies.

### 9.4 Safe fallback move selection (planned)
- Deliverables:
  - If time is nearly exhausted, ensure a legal move is always returned:
    - prefer cached best move from last completed iteration
    - else a quick ordered move list pick
  - Never return “no move” or throw.
- Validation:
  - Unit test: in forced low-time simulation, engine always returns a legal move.
  - Regression tests added in `src/ai/__tests__/ai.test.ts` (`safe fallback and simple tactics`): legal move at hard/max with a 1ms budget and with `stopRequested` immediately true (returned move matches the last reported iteration move), plus mate-in-one and hanging-piece FEN sets at medium/hard/max. The fallback behaviour itself already passes these tests; no engine change was needed.

### 9.5 Bench & metrics (planned)
- Core metrics:
  - timeout_moves_rate (primary)
  - avg plies
  - firstEval<=-300 and <=-500 medians (via Phase 8.4 pipeline)
  - strength-per-time proxy: avg depth / nodes per ms (from instrumentation)
- Suite:
  - Keep using existing SF500 quick bench rungs + seeds.

## Phase 7b: Max two-ply penalty cache (issue #11)
- Finding (measured, seed 9060 traced self-play, 3000 ms): Max overruns came from `applyTwoPlyLoopPenalty`, which runs after every depth iteration with no clock check. It took 218-510 ms per call in the stopped iteration, and 35 of the 36 moves over 3040 ms would have returned within 80 ms of the engine deadline without it. 4-5% of Max moves were flagged timed out by the bench.
- Change (Max timed searches only): the penalty for a root move depends only on the root position and the move, so it is cached per root move for the search. An entry with no cached value is not computed once the deadline has passed (no penalty for it).
- Tests: `maxTwoPlyPenaltyCache.test.ts` (cached equals uncached), `maxPostSearchDeadline.test.ts` (returns inside the nominal budget).
- Self-play, seeds 9054+9055, 20 games per arm, control main f995ce3 vs a832a46: Max timeouts 83 of 732 moves (11.3%) to 12 of 1106 (1.1%); Max losses 0 and 0; Max score 20% to 27.5%. Open: one 898 ms gap with no clock read inside the root alpha-beta loop, not located.

## Phase 7a: Bound the Max depth-1 fallback (issue #7) — accepted as a budget fix, no strength change
- Finding: the stop poll (`& 1023`) is not the cause of Max overruns. Every node entry already calls stopChecker, which reads the clock. Probe at maxTimeMs 1000 on seeded 24-ply positions: longest gap between clock reads was 85 ms. Overruns (0.7-3.3 s) came from the unbounded depth-1 `findBestMove` fallback in `findBestMoveTimed`, used when the deadline hits before depth 1 completes. Every overrun had `fallbackUsed=true`; every run without the fallback ended at ~942 ms.
- Change (Max-only): the fallback now stops at the full `maxTimeMs` and returns its best ordered root move. Hard is unchanged.
- Tests: `src/ai/__tests__/maxTimeoutFallback.test.ts`. The timing tests fail on the old search.ts and pass on the fix. Legality, one-legal-move, mate/stalemate and poll-cadence tests were added. `stopTicker` resets per call (read from code); a test shows clock reads >= nodes searched either way, so behaviour was not changed.
- Maintainer's revised criteria (https://github.com/brainit-consulting/chess/issues/7#issuecomment-7324740254): the poll mask stays at 1023 (measured 85 ms max gap); "fewer self-play timeouts" is withdrawn for this PR; the 200 ms timing grace stays for now.
- Self-play A/B, seed 9053, `--hardMs 1000 --maxMs 3000 --batch 5 --swap --fenSuite`. summary.json W/D/L is Hard's record; Max score = (Hard losses + Hard draws/2)/games.
  - Control f995ce3: Hard 6/4/0, Max 20%, 0 Max losses, 28 Max timeouts in 418 moves.
  - Experiment 8169de0, first run: Hard 4/6/0, Max 30%, 36 timeouts in 502 moves (machine load suspected).
  - Experiment 8169de0, clean rerun: Hard 6/4/0, Max 20%, 0 losses, 40 timeouts in 637 moves (6.3% per move).
  - Conclusion: no strength change, no extra losses, a flat per-move timeout rate. The self-play timeouts come from `applyTwoPlyLoopPenalty` (issue #11), not from this fallback.
