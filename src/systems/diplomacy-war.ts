import { requireIndex } from '@/kernel/record-entry';
/**
 * War and peace transitions. The public, bilateral entry points are
 * `declareMajorWar` / `makeMajorPeace` (#995); the single-side `declareWar` /
 * `makePeace` are building blocks whose only sanctioned callers are the
 * minor-civ war paths (`minor-civ-actions.ts`, `minor-civ-coalition-system.ts`)
 * -- `tests/application/architecture-boundaries.test.ts` pins that import list and
 * `scripts/check-src-rule-violations.sh` blocks a new call site.
 *
 * Every major-war pair goes through `addWarPair` / `removeMajorWarPair`, the
 * single choke points for war-history (#991) recording, so a caller can never
 * skip the record. `applyVassalageWarConsequences` (bloc propagation, #1054)
 * lives here rather than with vassalage so that vassalage transitions depend
 * on war and never the reverse.
 */
import type { GameState } from '@/core/types';
import type { DiplomacyState } from '@/core/types/diplomacy';
import type { CommandOutcome, PendingEvent } from '@/kernel/event-bus';
import { endMinorCivQuestForWar, getCivilizationLiveness, isAtWar, requireMajorCiv } from '@/domain/civs';
import { MINOR_CIV_DEFINITIONS } from '@/systems/minor-civ-definitions';
import { reconcileMinorCivLeagues } from '@/systems/minor-civ-league-system';
import { declareWarRecord, recordParticipantLeft } from '@/systems/war-history-system';
import { modifyRelationship, withDiplomacy } from '@/systems/diplomacy-state';
import { applyTreachery } from '@/systems/diplomacy-treachery';
import { accessLossNotices } from '@/systems/territorial-access';
import { getActiveVassalIds, hasActiveVassalage, onVassalAttacked } from '@/systems/diplomacy-vassal-rules';

export function resolveOpponentKind(civId: string): 'major' | 'minor' | 'barbarian' {
  if (civId.startsWith('barbarian')) return 'barbarian';
  if (MINOR_CIV_DEFINITIONS.some(d => d.id === civId)) return 'minor';
  return 'major';
}

export function recordMilitaryAttack(
  state: DiplomacyState,
  attackerCivId: string,
  turn: number,
): DiplomacyState {
  if (!Number.isFinite(turn)) return state;
  const withoutDuplicate = state.events.filter(event =>
    event.type !== 'military_attacked'
    || event.otherCiv !== attackerCivId
    || event.turn !== turn);
  const newAttack = {
    type: 'military_attacked',
    turn,
    otherCiv: attackerCivId,
    weight: 1,
  } as const;
  const retainedAttacks = new Set(
    [
      ...withoutDuplicate.filter(event => event.type === 'military_attacked'),
      newAttack,
    ]
      .sort((left, right) =>
        left.turn - right.turn || left.otherCiv.localeCompare(right.otherCiv))
      .slice(-12),
  );
  const defended = state.vassalage.overlord && state.vassalage.overlord !== attackerCivId
    ? onVassalAttacked(state, attackerCivId) : state;
  return {
    ...defended,
    events: [
      ...withoutDuplicate.filter(event =>
        event.type !== 'military_attacked' || retainedAttacks.has(event)),
      ...(retainedAttacks.has(newAttack) ? [newAttack] : []),
    ],
  };
}

/**
 * SINGLE-SIDE war-state write — a building block, not a transition. Writing
 * major↔major war state through this directly leaves the other side out of
 * sync (#995). Use {@link declareMajorWar} for major civs; the minor-civ war
 * paths (`minor-civ-actions.ts`, `minor-civ-coalition-system.ts`) update both
 * sides themselves and are the only sanctioned external callers.
 * `scripts/check-src-rule-violations.sh` blocks a new one.
 */
export function declareWar(
  state: DiplomacyState,
  targetCivId: string,
  turn: number,
  isVoluntary: boolean = true,
): DiplomacyState {
  let updated: DiplomacyState = modifyRelationship({
    ...state,
    atWarWith: state.atWarWith.includes(targetCivId)
      ? [...state.atWarWith]
      : [...state.atWarWith, targetCivId],
    events: [...state.events, { type: 'war_declared', turn, otherCiv: targetCivId, weight: 1 }],
  }, targetCivId, -50);
  // If voluntary, apply treachery for each broken treaty (excluding vassalage)
  if (isVoluntary) {
    const brokenTreaties = state.treaties.filter(t =>
      (t.civA === targetCivId || t.civB === targetCivId) && t.type !== 'vassalage'
    );
    for (const treaty of brokenTreaties) {
      updated = applyTreachery(updated, treaty.type);
    }
  }
  return state.vassalage.overlord && targetCivId !== state.vassalage.overlord && !state.atWarWith.includes(targetCivId)
    ? onVassalAttacked(updated, targetCivId) : updated;
}

/**
 * SINGLE-SIDE peace-state write — the mirror of {@link declareWar} and, like it,
 * a building block, not a transition. Use {@link makeMajorPeace} for major civs
 * (#995). Same sanctioned-caller list and source-rule guard.
 */
export function makePeace(
  state: DiplomacyState,
  targetCivId: string,
  turn: number,
): DiplomacyState {
  // #988: this side's own declared war goal against targetCivId does not
  // survive the war it was declared for -- a fresh war starts clean, and
  // status can never be queried against a goal from a prior, already-ended
  // conflict.
  let warGoals = state.warGoals;
  if (warGoals?.[targetCivId]) {
    const { [targetCivId]: _cleared, ...rest } = warGoals;
    warGoals = rest;
  }
  return modifyRelationship({
    ...state,
    vassalage: { ...state.vassalage, protectionTimers: state.vassalage.protectionTimers.filter(t => t.attackerCivId !== targetCivId) },
    atWarWith: state.atWarWith.filter(id => id !== targetCivId),
    events: [...state.events, { type: 'peace_made', turn, otherCiv: targetCivId, weight: 1 }],
    warGoals,
  }, targetCivId, 10);
}

function isDestroyedMinorDefender(state: Partial<Pick<GameState, 'minorCivs'>>, defenderId: string): boolean {
  return state.minorCivs?.[defenderId]?.isDestroyed === true;
}

/** Effect-level bilateral war; forced joins may involve a city-state. */
export function addWarPair(state: GameState, attackerId: string, defenderId: string, voluntary: boolean): CommandOutcome<GameState> {
  const attacker = state.civilizations[attackerId];
  const defender = state.civilizations[defenderId] ?? state.minorCivs[defenderId];
  if (
    !attacker
    || !defender
    || attackerId === defenderId
    || attacker.isEliminated
    || state.civilizations[defenderId]?.isEliminated
    || isDestroyedMinorDefender(state, defenderId)
  ) return { state, events: [] };
  let next = state;
  const events: PendingEvent[] = [];
  if (!isAtWar(attacker.diplomacy, defenderId)) {
    const diplomacy = declareWar(attacker.diplomacy, defenderId, state.turn, voluntary);
    next = withDiplomacy(next, attackerId, { ...diplomacy, treaties: diplomacy.treaties.filter(t => t.civA !== defenderId && t.civB !== defenderId) });
  }
  if (!isAtWar(defender.diplomacy, attackerId)) {
    const declared = declareWar(defender.diplomacy, attackerId, state.turn, false);
    const diplomacy = { ...declared, treaties: declared.treaties.filter(t => t.civA !== attackerId && t.civB !== attackerId) };
    if (next.civilizations[defenderId]) next = withDiplomacy(next, defenderId, diplomacy);
    else {
      const ended = endMinorCivQuestForWar({ ...requireIndex(next.minorCivs, defenderId), diplomacy }, attackerId, state.turn);
      next = { ...next, minorCivs: { ...next.minorCivs, [defenderId]: ended.minor } };
      if (ended.brokenChainId) events.push({ type: 'minor-civ:alliance-broken', data: { minorCivId: defenderId, majorCivId: attackerId, chainId: ended.brokenChainId } });
    }
  }
  // #991: a persistent named war record -- major-vs-major only (see
  // war-history-system.ts's own scope note); a minor-civ/city-state defender
  // never gets one. `addWarPair` is the single choke point for every
  // major-civ bilateral war pair (voluntary declaration, vassal drag-in), so
  // hooking here covers all of them without a caller-by-caller wiring.
  if (next.civilizations[defenderId]) {
    next = declareWarRecord(next, attackerId, defenderId, state.turn);
  }
  return { state: next, events };
}

/**
 * Effect-level bilateral peace between two MAJOR civilizations — the mirror of
 * {@link addWarPair}. Clears the pair from BOTH sides' `atWarWith` (and the
 * matching vassal protection timers, via `makePeace`) in one mutation, so a
 * caller can never write one side and forget the other (#995). Idempotent when
 * neither side is at war with the other. Does no vassalage reconciliation and no
 * consent/eligibility checks — {@link makeMajorPeace} is the public entry point.
 */
function removeMajorWarPair(state: GameState, aId: string, bId: string): GameState {
  const a = state.civilizations[aId];
  const b = state.civilizations[bId];
  if (!a || !b || aId === bId) return state;
  let next = state;
  // History reads remaining opposing war edges before this pair is removed.
  // Retire only combatants whose last opponent in a record is this peace pair.
  if (isAtWar(a.diplomacy, bId)) next = recordParticipantLeft(next, aId, bId, state.turn);
  if (isAtWar(b.diplomacy, aId)) next = recordParticipantLeft(next, bId, aId, state.turn);
  if (isAtWar(a.diplomacy, bId)) next = withDiplomacy(next, aId, makePeace(requireMajorCiv(next.civilizations, aId, 'removeMajorWarPair').diplomacy, bId, state.turn));
  if (isAtWar(requireMajorCiv(next.civilizations, bId, 'removeMajorWarPair').diplomacy, aId)) {
    next = withDiplomacy(next, bId, makePeace(requireMajorCiv(next.civilizations, bId, 'removeMajorWarPair').diplomacy, aId, state.turn));
  }
  return next;
}

/** The civs a peace signed by `civId` speaks for: itself plus its active vassals. */
function warBlocMembers(state: GameState, civId: string): string[] {
  return state.civilizations[civId] ? [civId, ...getActiveVassalIds(state, civId)] : [];
}

/**
 * The public bilateral peace transition between two MAJOR civilizations — the
 * mirror of {@link declareMajorWar}. Callers must use this (or an
 * `acceptDiplomaticRequest`-style flow that wraps it) rather than the
 * module-private single-side `makePeace`. No-ops if either peace party is itself
 * a vassal, or neither side is currently at war with the other.
 *
 * #1054 — peace is made between the two *blocs*, not just the two principals.
 * `applyVassalageWarConsequences` drags every vassal into every war its overlord
 * holds, so by the time two vassal-holding civs are at war the state contains the
 * full bloc x bloc cross product of war pairs (overlord-overlord,
 * overlord-vassal, AND vassal-vassal). Clearing only the principal pair and each
 * principal's own vassals leaves the two sides' vassals permanently at war with
 * each other — neither can sue for peace, and both overlords are at peace. So the
 * exit clears the same cross product the join built. Bilateral throughout
 * (`assertBilateralWar` stays green); every freed vassal is notified via
 * `diplomacy:vassal-auto-peace`, naming its own overlord.
 */
export function makeMajorPeace(state: GameState, aId: string, bId: string): CommandOutcome<GameState> {
  const a = state.civilizations[aId];
  const b = state.civilizations[bId];
  if (!a || !b || aId === bId
    || a.diplomacy.vassalage.overlord || b.diplomacy.vassalage.overlord
    || (!isAtWar(a.diplomacy, bId) && !isAtWar(b.diplomacy, aId))) return { state, events: [] };
  // Blocs are read once from the pre-peace state: peace only edits `atWarWith`
  // and protection timers, never `vassalage.vassals`, so the membership is
  // stable and the iteration order is deterministic.
  const blocA = warBlocMembers(state, aId);
  const blocB = warBlocMembers(state, bId);
  let next = state;
  const events: PendingEvent[] = [];
  for (const memberA of blocA) {
    for (const memberB of blocB) {
      if (memberA === memberB) continue;
      const before = next;
      next = removeMajorWarPair(next, memberA, memberB);
      if (next === before) continue;
      if (memberA !== aId) {
        events.push({ type: 'diplomacy:vassal-auto-peace', data: { vassalId: memberA, overlordId: aId, targetCivId: memberB } });
      }
      if (memberB !== bId) {
        events.push({ type: 'diplomacy:vassal-auto-peace', data: { vassalId: memberB, overlordId: bId, targetCivId: memberA } });
      }
    }
  }
  // #871: war granted passage; peace ends it. Units left inside the other side's land are told
  // (once, at the transition) -- they may leave but not re-enter.
  events.push(...accessLossNotices(state, next));
  return { state: next, events };
}

export function declareMajorWar(state: GameState, attackerId: string, defenderId: string): CommandOutcome<GameState> {
  const attacker = state.civilizations[attackerId];
  if (!attacker || attacker.diplomacy.vassalage.overlord || !state.civilizations[defenderId]
    || attackerId === defenderId || !getCivilizationLiveness(state, attackerId).living
    || !getCivilizationLiveness(state, defenderId).living
    || attacker.diplomacy.vassalage.vassals.includes(defenderId)) return { state, events: [] };
  const atWar = addWarPair(state, attackerId, defenderId, true);
  if (atWar.state === state) return { state, events: [] };
  const next = applyVassalageWarConsequences(state, atWar.state);
  return { state: next.state, events: [...atWar.events, ...next.events] };
}

/** A before/after transition, never a steady-state scan that replays war events. */
export function applyVassalageWarConsequences(before: GameState, after: GameState): CommandOutcome<GameState> {
  let next = after;
  const events: PendingEvent[] = [];
  for (const [vassalId, candidate] of Object.entries(after.civilizations).sort(([a], [b]) => a.localeCompare(b))) {
    const overlordId = candidate.diplomacy.vassalage.overlord;
    if (!overlordId || !hasActiveVassalage(next, vassalId, overlordId)) continue;
    const overlord = requireMajorCiv(next.civilizations, overlordId, 'applyVassalageWarConsequences');
    const newAgreement = before.civilizations[vassalId]?.diplomacy.vassalage.overlord !== overlordId;
    for (const enemyId of overlord.diplomacy.atWarWith) {
      if (enemyId === vassalId || isAtWar(requireMajorCiv(next.civilizations, vassalId, 'applyVassalageWarConsequences').diplomacy, enemyId)) continue;
      if (!newAgreement && before.civilizations[overlordId]?.diplomacy.atWarWith.includes(enemyId)) continue;
      const joined = addWarPair(next, vassalId, enemyId, false);
      events.push(...joined.events);
      if (joined.state !== next) events.push({ type: 'diplomacy:vassal-auto-war', data: { vassalId, overlordId, targetCivId: enemyId } });
      next = joined.state;
    }
    let dip = requireMajorCiv(next.civilizations, vassalId, 'applyVassalageWarConsequences').diplomacy;
    if (newAgreement) {
      for (const enemyId of dip.atWarWith) {
        if (enemyId !== overlordId && !isAtWar(overlord.diplomacy, enemyId)) dip = onVassalAttacked(dip, enemyId);
      }
    }
    const timers = dip.vassalage.protectionTimers.filter(timer => {
      const attackerId = timer.attackerCivId;
      const vassalAtWar = dip.atWarWith.includes(attackerId)
        || Boolean(next.civilizations[attackerId]?.diplomacy.atWarWith.includes(vassalId))
        || Boolean(next.minorCivs[attackerId]?.diplomacy.atWarWith.includes(vassalId));
      const overlordAtWar = overlord.diplomacy.atWarWith.includes(attackerId)
        || Boolean(next.civilizations[attackerId]?.diplomacy.atWarWith.includes(overlordId))
        || Boolean(next.minorCivs[attackerId]?.diplomacy.atWarWith.includes(overlordId));
      return getCivilizationLiveness(next, attackerId).living && vassalAtWar && !overlordAtWar;
    });
    const previousTimers = before.civilizations[vassalId]?.diplomacy.vassalage.protectionTimers ?? [];
    for (const timer of timers) {
      if (newAgreement || !previousTimers.some(old => old.attackerCivId === timer.attackerCivId)) {
        events.push({ type: 'diplomacy:protection-requested', data: { vassalId, overlordId, attackerId: timer.attackerCivId } });
      }
    }
    if (dip !== requireMajorCiv(next.civilizations, vassalId, 'applyVassalageWarConsequences').diplomacy || timers.length !== dip.vassalage.protectionTimers.length) {
      next = withDiplomacy(next, vassalId, { ...dip, vassalage: { ...dip.vassalage, protectionTimers: timers } });
    }
  }
  return { state: reconcileMinorCivLeagues(next), events };
}
