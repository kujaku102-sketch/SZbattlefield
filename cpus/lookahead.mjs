// CPU: one move of look-ahead.
//
// For each move the seat has, it tries the move on K determinized states (the seat's view with everything it cannot see re-drawn at random),
// evaluates the state after the move against the state before it, and plays the move with the best average gain when that gain is worth
// playing. Anything else (a choice to answer, a move with no engine call yet, no gain, no time) is the current CPU's move (view.baseline()).
//
// A move that was accepted and changed nothing the seat can see is not chosen again in the same turn (the current CPU's move too: the turn
// ends instead). Without this, a command that is accepted but has no effect would be repeated for ever.
//
// A CPU with `needsSim` gets view.sim (see src/sim-host.mjs). It never gets the real state: only what that gives it, and the seat's own query.
// This file may import only files of this folder (checked when it is loaded).
//
// Parameters (CPU spec `lookahead?k=2&margin=0.01&w_str=3...`): k = determinized states, margin = the smallest average gain worth a move,
// reads = full (default) | basic: what the sim reads of the moves (src/sim-host.mjs `reads`): full also reads a Sp, a card effect, a card executed from the registry, mounting and the other redeploys, and
// answers the windows a move leaves open before the move is valued (src/sim-windows.mjs, with this CPU's weights); basic = the moves and states of the tables made before 2026-11-17,
// window_budget = how the sim answers the windows a move opens: 0 (default) = the way the game's own CPU answers them (the state the match reaches only when that CPU is who answers; an opponent that answers its own windows another way is not modeled); N > 0 = the best answer, trying at most N copies
// (reads the move as if the windows were answered well),
// w_* = weights of the evaluation (cpus/lookahead/eval.mjs), guard=1 with budget=<ms> = hand the move to the current CPU when the thinking
// runs over the time (off by default: a decision must not depend on how fast the machine is).
import { evaluate, DEFAULT_WEIGHTS } from './lookahead/eval.mjs';
import { weightsFor } from './personas/index.mjs';
import { createLoopGuard } from './learned/loopguard.mjs';

// What the seat sees, without the revision: if it is the same after a move, the move changed nothing.
const looks = (query) => { const { revision, ...rest } = query.observation ?? {}; return JSON.stringify(rest); };

// what a CPU that reads the effects of cards (reads=full) adds to the default weights of the evaluation (cpus/lookahead/eval.mjs): a card a delayed effect will destroy is worth nothing, a [負荷] on a card
// counts, and the terms for what the two decks of the control kind win with (狂気カウンター, [負荷] on the user, the trash) have a value. Not given to reads=basic: its matches are the ones made before.
const FULL_READS_WEIGHTS = { doomedKeep: 0, loadAware: 1, madnessCards: 1, madness: 40, userLoad: 1, trash: 0.3 };
// and, for a persona, what reads=full sets after the persona's own weights (the persona file is the one reads=basic plays with and is not touched): the control persona counts the cards in hand more
const FULL_READS_PERSONA = {};

// the weights of the evaluation the CPU values states with: the defaults, the persona's, and the w_* of the spec
export function weightsOf(params) {
  // a CPU that reads the effects of cards (reads=full) values a card that is about to be destroyed by a delayed effect as nothing, unless the persona or the spec says otherwise
  const weights = { ...DEFAULT_WEIGHTS, ...(params.reads === 'basic' ? {} : FULL_READS_WEIGHTS), ...(params.persona ? weightsFor(params.persona) : {}), ...(params.reads === 'basic' ? {} : (FULL_READS_PERSONA[params.persona] ?? {})) };
  for (const [key, value] of Object.entries(params)) if (key.startsWith('w_') && Number.isFinite(Number(value))) weights[key.slice(2)] = Number(value);
  return weights;
}
// what the sim reads for this CPU (the harness hands it to the sim; nothing here depends on it)
export const simReadsOf = (params) => (params.reads === 'basic' ? 'basic' : { mode: 'full', weights: weightsOf(params), budget: Number(params.window_budget ?? 0) });

export default {
  id: 'lookahead',
  needsSim: true,
  simReadsOf,
  create(gameDir, params = {}) {
    const k = Math.max(1, Number(params.k ?? 2));
    // `guard`: 0 (default) = decisions depend only on the state and the parameters, so a match replays exactly; 1 = the time guard below is on:
    // the current CPU decides when the thinking has run over `budget` ms (a real-time safety net, which makes results depend on the machine's speed).
    const guard = Number(params.guard ?? 0) === 1;
    const budget = Number(params.budget ?? 30);
    const margin = Number(params.margin ?? 0.01);
    const weights = weightsOf(params);
    const reads = params.reads === 'basic' ? 'basic' : 'full';   // what the sim read when a label was made: move ids and move types of the two reads are not the same list
    let last = { revision: -1, id: -1 };
    let turn = null;                 // the turn the no-effect memory belongs to
    let pending = null;              // the move handed out at the last decision: { key, looks }
    const noEffect = new Set();      // keys of moves that were accepted and changed nothing this turn
    // how often each kind of decision was made (the harness writes these into the match result)
    const counters = { own: 0, baseline: 0, baselineWhy: {}, noEffectMoves: 0, endedTurnInstead: 0, windowsChanged: 0, loopUnavoidable: 0 };
    // what the last decision was, for a recorder that learns from this CPU (the harness reads it; nothing here depends on it):
    // { kind: 'own' | 'baseline', why, moveId (own), gains: [{ id, value }] (the average gain of every move it tried, when it tried), reads: 'full' | 'basic' (a moveId only means something in a list read the same way) }
    let lastDecision = null;
    const loopGuard = createLoopGuard();   // what this CPU does not do: repeat a process that changes nothing, on the same board in one turn (cpus/learned/loopguard.mjs)
    let board = '';
    let gainsOut = null;
    const hand = (key, query, result) => { pending = { key, looks: looks(query) }; return result; };
    const fallback = (view, why) => {
      counters.baseline += 1; counters.baselineWhy[why] = (counters.baselineWhy[why] ?? 0) + 1;
      lastDecision = { kind: 'baseline', why, moveId: null, gains: gainsOut, reads };
      let result = view.baseline();
      if (result?.ok && view.query.requiredInput !== null) {
        result = loopGuard.answer(view.query, board, result);
        counters.windowsChanged = loopGuard.stats.changed; counters.loopUnavoidable = loopGuard.stats.unavoidable;
      }
      if (!result?.ok) return result;
      const key = `base:${JSON.stringify(result.value.action)}`;
      if (noEffect.has(key)) {
        // the current CPU wants a move that did nothing earlier this turn: end the turn instead
        const end = view.query.legalActions.find((entry) => entry.kind === 'fixed' && entry.action?.type === 'endTurn');
        if (end) {
          counters.endedTurnInstead += 1;
          return hand('base:endTurn', view.query, { ok: true, value: { commandId: view.commandId, expectedRevision: view.query.status.revision, action: structuredClone(end.action) } });
        }
      }
      return hand(key, view.query, result);
    };
    return {
      needsSim: true,
      simReads: simReadsOf(params),
      counters,
      get lastDecision() { return lastDecision; },
      choose(view) {
        const { sim, query } = view;
        lastDecision = null; gainsOut = null;
        const revision = query.status?.revision;
        const now = query.observation?.turnNumber ?? null;
        if (now !== turn) { turn = now; noEffect.clear(); pending = null; }
        if (pending !== null && pending.looks === looks(query)) { noEffect.add(pending.key); counters.noEffectMoves += 1; }
        pending = null;
        board = loopGuard.begin(query);
        // a choice to answer, no sim, or the same decision again (the move chosen last time was not accepted): the current CPU
        if (!sim || query.requiredInput !== null || revision === last.revision) return fallback(view, !sim ? 'no-sim' : query.requiredInput !== null ? 'choice' : 'repeat');
        const candidates = sim.moves.filter((move) => move.type !== 'endTurn' && !noEffect.has(`own:${move.type}:${[...move.uids].sort().join(',')}`));
        if (candidates.length === 0) return fallback(view, 'no-supported-move');
        const gain = new Map(candidates.map((move) => [move.id, { sum: 0, n: 0 }]));
        let complete = 0;
        let sampleMs = 0;
        for (let sample = 0; sample < k; sample += 1) {
          // another sample only if it is expected to fit in the time (the first one always runs: with no time for it, the current CPU decides)
          if (guard && sample > 0 && sim.elapsedMs() + sampleMs > budget) break;
          const started = sim.elapsedMs();
          const before = evaluate(sim.now(sample), sim.me, weights);
          for (const move of candidates) {
            const after = sim.after(move.id, sample);
            if (after !== null) { const g = gain.get(move.id); g.sum += evaluate(after, sim.me, weights) - before; g.n += 1; }
            if (guard && sample === 0 && sim.elapsedMs() > budget) return fallback(view, 'over-budget');
          }
          complete += 1;
          sampleMs = sim.elapsedMs() - started;
        }
        gainsOut = candidates.filter((move) => gain.get(move.id).n === complete).map((move) => ({ id: move.id, value: gain.get(move.id).sum / gain.get(move.id).n }));
        let best = null;
        for (const move of candidates) {
          const g = gain.get(move.id);
          if (g.n === complete && (best === null || g.sum / g.n > best.value)) best = { id: move.id, value: g.sum / g.n, move };
        }
        if (best === null || best.value <= margin) return fallback(view, 'no-gain');
        counters.own += 1;
        last = { revision, id: best.id };
        lastDecision = { kind: 'own', why: 'own', moveId: best.id, gains: gainsOut, reads };
        return hand(`own:${best.move.type}:${[...best.move.uids].sort().join(',')}`, query,
          { ok: true, value: sim.intent(best.id, { commandId: view.commandId, expectedRevision: revision }) });
      }
    };
  }
};
