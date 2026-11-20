// The evaluation of an engine state for one side. Generic: it reads numbers and zone sizes, never a card name or a card number.
// It reads the engine state as the sim hands it out (determinized): players[me|opp].{fortressStr, memory, hand, front, back, registry, trash}.
//
// value = w.str * (my fortress STR - theirs) + w.board * (my board - theirs) + w.ready * (my ready attackers - theirs)
//       + w.hand * (my hand - theirs) + w.registry * (my registry - theirs) + w.back * (my set cards - theirs) + w.memory * (my memory - theirs)
// and +/- a very large number when the game is decided.
// A card the state has already scheduled for destruction (a delayed effect that destroys it, e.g. a card brought back until the end of the turn) counts as `doomedKeep` of its worth on the
// board (default 1: counted whole, as before; a CPU that reads the effects of cards sets it to 0: the evaluation is of the board that will be there, not the one that is about to go).
// Terms that read what a deck wins with, all 0 by default (so an evaluation with the default weights is the one every table before them was made with); a CPU that reads the effects of cards
// (lookahead with reads=full, cpus/lookahead.mjs) gives them values. Each reads only what the seat can see (the board, the users, the counters and the loads that are on them, its own trash):
//   loadAware (1 = on): a [負荷] on a card in an area lowers its ATK and STR by that many (the rulebook; the engine's own cardAtk / cardStr do it). Off, the evaluation reads the printed numbers.
//   madness: w.madness * (how near the other user is to the ban of the 狂気カウンター, minus how near mine is). The rule (rulebook, 狂気カウンター): the counters on a user are rolled as that many six-sided dice
//     when they are put on and at the start of that user's turn; a total above the user's maximum STR + 15 bans it (and loses the game). The nearness is the chance of that roll plus a share of how far the
//     counters' average total is from it, so that counters put on early count before they can win. A card with counters in an area is banned the same way above its STR + 15: its worth on the board
//     is kept by that much less (madnessCards, 1 = on).
//   userLoad: w.userLoad * (the [負荷] on the other user - the [負荷] on mine): the maximum STR it has lost (the STR it has lost is already in the STR term; the ceiling is not).
//   shield: w.shield * (my face-up [セキュリティ] Obs asleep in the front - theirs): the rulebook makes them the targets an attack must take first, so they stand between the user and the attackers.
//   trash: w.trash * (the cards in my trash): what the decks that bring cards back from the trash (decode, salvage, discount for a name in it) spend.
//   destroyedTurn: w.destroyedTurn * (the cards destroyed so far in this turn, on my turn only): the engine's own count, which the effects that wait for a number of destroyed cards read.
// Two terms are not differences, and are 0 unless a persona (cpus/personas/) sets them: ownStr * (my fortress STR) keeps one's own STR dear, oppBoard * (their board) is an extra
// weight on taking down the other side's board.

export const DEFAULT_WEIGHTS = Object.freeze({ str: 3, board: 1, ready: 1.5, hand: 0.7, registry: 1, back: 0.5, memory: 0.1, hp: 0.6, doomedKeep: 1 });

const num = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
const atkOf = (card) => num(card.atk) + num(card.tempAtk) + num(card.permanentAtk);
const strOf = (card) => num(card.str) + num(card.tempStr) + num(card.permanentStr) - num(card.damage);

// the chance that n six-sided dice add up to more than t (exact, by counting; memoised)
const BAN_CHANCE = new Map();
function banChance(n, t) {
  if (n <= 0) return t < 0 ? 1 : 0;
  if (t >= 6 * n) return 0;
  if (t < n) return 1;
  const key = n * 1000 + t;
  const known = BAN_CHANCE.get(key);
  if (known !== undefined) return known;
  let ways = new Array(6 * n + 1).fill(0); ways[0] = 1;
  for (let die = 0; die < n; die += 1) {
    const next = new Array(6 * n + 1).fill(0);
    for (let total = 0; total <= 6 * die; total += 1) if (ways[total]) for (let face = 1; face <= 6; face += 1) next[total + face] += ways[total] / 6;
    ways = next;
  }
  let chance = 0;
  for (let total = Math.floor(t) + 1; total <= 6 * n; total += 1) chance += ways[total];
  BAN_CHANCE.set(key, chance);
  return chance;
}
// how near n counters are to the ban above t: the chance of the roll, and a share of how far the average total (3.5 a die) is from t
const nearness = (n, t) => { if (!(n > 0)) return 0; const p = banChance(n, t); const reach = Math.min(1, (3.5 * n) / Math.max(1, t)); return p + (1 - p) * 0.4 * reach * reach; };
const hasKeyword = (card, name) => (card.compiled?.keywords ?? []).some((k) => k.name === name && k.intrinsic !== false) || (card.grantedKeywords ?? []).includes(name);
// the engine's own threshold for a user (core/turn.js checkMadnessOfUser): the user's maximum STR as the card gives it (a [負荷] on the user is not taken off it there) + 15
const userCeiling = (player) => Math.max(0, num(player.user?.maxStr));

function side(player, w, doomed) {
  let board = 0; let ready = 0; let shield = 0;
  for (const card of player.front) {
    if (w.shield && card.sleep && !card.faceDown && hasKeyword(card, 'SECURITY')) shield += 1;
    const loaded = w.loadAware ? num(card.load) : 0;
    const attack = Math.max(0, atkOf(card) - loaded); const hp = Math.max(0, strOf(card) - loaded);
    let keep = doomed.has(card.uid) ? num(w.doomedKeep ?? 1) : 1;
    if (w.madnessCards && card.counters?.madness > 0) keep *= 1 - nearness(num(card.counters.madness), num(card.str) + 15);
    board += (attack + hp * w.hp) * (card.sleep ? 0.5 : 1) * keep;
    if (!card.sleep && !card.summoningSick && attack > 0 && keep > 0) ready += 1;
  }
  return { shield, madness: nearness(num(player.counters?.madness), userCeiling(player) + 15), load: num(player.load), trash: player.trash.length, str: num(player.fortressStr), board, ready, hand: player.hand.length, registry: player.registry.length, back: player.back.length, memory: num(player.memory) };
}

// state: an engine state; me: 'player' | 'ai'
export function evaluate(state, me, w = DEFAULT_WEIGHTS) {
  const opp = me === 'player' ? 'ai' : 'player';
  if (state.winner === me) return 1e6;
  if (state.winner === opp) return -1e6;
  // the cards a delayed effect of the state will destroy (nothing when the weight keeps them whole: the list is not even read)
  const doomed = new Set(num(w.doomedKeep ?? 1) === 1 ? [] : (state.delayedEffects ?? []).filter((effect) => effect.type === 'destroy_card' && typeof effect.cardUid === 'string').map((effect) => effect.cardUid));
  const a = side(state.players[me], w, doomed); const b = side(state.players[opp], w, doomed);
  const turnDestroyed = state.active === me ? num(state.turnStats?.destroyedCards) : 0;
  return (w.madness ?? 0) * (b.madness - a.madness) + (w.userLoad ?? 0) * (b.load - a.load) + (w.shield ?? 0) * (a.shield - b.shield) + (w.trash ?? 0) * a.trash + (w.destroyedTurn ?? 0) * turnDestroyed
    + (w.ownStr ?? 0) * a.str - (w.oppBoard ?? 0) * b.board + w.str * (a.str - b.str) + w.board * (a.board - b.board) + w.ready * (a.ready - b.ready)
    + w.hand * (a.hand - b.hand) + w.registry * (a.registry - b.registry) + w.back * (a.back - b.back) + w.memory * (a.memory - b.memory);
}
