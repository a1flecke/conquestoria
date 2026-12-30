import type { CaptureKind } from '@/core/types/combat';
import { isHostileOwnerTo, requireMajorCiv } from '@/domain/civs';
import { recordWarBattleCasualty } from '@/domain/diplomacy';
import { resolveCivilizationEra, resolveCombatEra } from '@/domain/research';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import {
  buildCombatPresentation,
  buildCombatSpyIdentifications,
} from '@/domain/visibility';
import { publish, type EventBus } from '@/kernel/event-bus';
import { mapDistance } from '@/kernel/hex-utils';
import { CRISIS_FORCE_OWNER } from '@/kernel/owner-kind';
import type { Result } from '@/kernel/result';
import {
  canAttackByProfileOnMap,
  getEmbarkedAssaultTarget,
  getUnitAttackProfile,
  resolveUnitVsUnitAttack,
  type UnitVsUnitAttackDenial,
} from './attack-targeting';
import { buildCombatContextForDefender } from './combat-context';
import { applyCombatOutcomeToState, type CombatOutcomeApplication } from './combat-reward-system';
import { deterministicCombatSeed, resolveCombat } from './combat-system';
import { minorCivQuestTransitionEvents } from './quest-chain-system';
import { detachCargoForEmbarkedAssault } from '@/domain/units';

type AttackGameState = Parameters<typeof resolveUnitVsUnitAttack>[0];
export type UnitAttackCombatResult = ReturnType<typeof resolveCombat>;
export type UnitAttackCombatPresentation = ReturnType<typeof buildCombatPresentation>;
export type UnitAttackSpyIdentifications = NonNullable<ReturnType<typeof buildCombatSpyIdentifications>>;

export type UnitAttackExecutionFailure =
  | UnitVsUnitAttackDenial
  | 'invalid-world-rule'
  | 'detach-failed';

export interface UnitAttackExecutionSuccess {
  readonly state: AttackGameState;
  readonly combatResult: UnitAttackCombatResult;
  readonly presentation: UnitAttackCombatPresentation;
  readonly attackerDefeated: boolean;
  readonly defenderDefeated: boolean;
  readonly attackerCaptured: boolean;
  readonly defenderCaptured: boolean;
  readonly attackerCaptureKind?: CaptureKind;
  readonly defenderCaptureKind?: CaptureKind;
  readonly rewards: CombatOutcomeApplication['rewards'];
  readonly pirateEvents: CombatOutcomeApplication['pirateEvents'];
  readonly beastsSlain: CombatOutcomeApplication['beastsSlain'];
  readonly campDestroyed?: CombatOutcomeApplication['campDestroyed'];
  readonly spyIdentifications?: UnitAttackSpyIdentifications;
}

export type UnitAttackExecutionResult = Result<
  UnitAttackExecutionSuccess,
  UnitAttackExecutionFailure,
  { readonly message: string }
>;

function isLivingFreeUnit(unit: AttackGameState['units'][string] | undefined): unit is NonNullable<AttackGameState['units'][string]> {
  return Boolean(
    unit
    && !unit.transportId
    && !unit.airBase
    && Number.isFinite(unit.health)
    && unit.health > 0,
  );
}

function finalizeCombatApplication(
  beforeState: AttackGameState,
  attacker: NonNullable<AttackGameState['units'][string]>,
  defender: NonNullable<AttackGameState['units'][string]>,
  result: UnitAttackCombatResult,
  seed: number,
  bus: EventBus | undefined,
  emitCombatResolved: boolean,
): UnitAttackExecutionSuccess {
  const presentation = buildCombatPresentation(beforeState, result, attacker, defender);
  const applied = applyCombatOutcomeToState(beforeState, result, seed, bus);
  let nextState = applied.state;
  if (applied.defenderDefeated && !applied.defenderCaptured) {
    nextState = recordWarBattleCasualty(
      nextState,
      defender.owner,
      attacker.owner,
      defender.type,
      beforeState.turn,
      presentation.visibleToViewerIds,
    );
  }
  if (applied.attackerDefeated && !applied.attackerCaptured) {
    nextState = recordWarBattleCasualty(
      nextState,
      attacker.owner,
      defender.owner,
      attacker.type,
      beforeState.turn,
      presentation.visibleToViewerIds,
    );
  }
  const spyIdentifications = buildCombatSpyIdentifications(beforeState, nextState, attacker, defender);
  if (bus) {
    publish(bus, minorCivQuestTransitionEvents(applied.questTransitions));
    if (emitCombatResolved) {
      bus.emit('combat:resolved', {
        result,
        ...presentation,
        attackerCaptureKind: applied.attackerCaptureKind,
        defenderCaptureKind: applied.defenderCaptureKind,
        ...(spyIdentifications ? { spyIdentifications } : {}),
      });
    }
    for (const reward of applied.rewards) {
      bus.emit('combat:reward-earned', { reward });
    }
  }
  return {
    state: nextState,
    combatResult: result,
    presentation,
    attackerDefeated: applied.attackerDefeated,
    defenderDefeated: applied.defenderDefeated,
    attackerCaptured: applied.attackerCaptured,
    defenderCaptured: applied.defenderCaptured,
    ...(applied.attackerCaptureKind !== undefined ? { attackerCaptureKind: applied.attackerCaptureKind } : {}),
    ...(applied.defenderCaptureKind !== undefined ? { defenderCaptureKind: applied.defenderCaptureKind } : {}),
    rewards: applied.rewards,
    pirateEvents: applied.pirateEvents,
    beastsSlain: applied.beastsSlain,
    ...(applied.campDestroyed !== undefined ? { campDestroyed: applied.campDestroyed } : {}),
    ...(spyIdentifications !== undefined ? { spyIdentifications } : {}),
  };
}

/**
 * Canonical unit-vs-unit attack execution (#2462 M2.3) shared by human, AI, and world actors.
 * Validates legality (standard or embarked assault) at execution time, detaches embarked cargo
 * atomically when applicable, preserves `deterministicCombatSeed` + `resolveCombat` draw order,
 * and applies all post-combat consequences once via `applyCombatOutcomeToState`.
 */
export function executeStandardUnitAttack(
  state: AttackGameState,
  params: {
    readonly attackerId: string;
    readonly targetUnitId: string;
    readonly viewerId?: string;
    readonly requireVisibility: boolean;
    readonly embarkedAssault?: boolean;
    readonly bus?: EventBus;
    readonly emitCombatResolved?: boolean;
  },
): UnitAttackExecutionResult {
  const initialAttacker = state.units[params.attackerId];
  const defender = state.units[params.targetUnitId];
  if (!initialAttacker) {
    return { ok: false, reason: 'missing-attacker', message: `Attacker ${params.attackerId} does not exist.` };
  }
  if (!defender) {
    return { ok: false, reason: 'no-target', message: `Target unit ${params.targetUnitId} does not exist.` };
  }

  let combatState = state;
  let attacker = initialAttacker;
  const amphibiousAssault = params.embarkedAssault === true;

  if (amphibiousAssault) {
    const legality = getEmbarkedAssaultTarget(state, initialAttacker.id, defender.position, {
      viewerId: params.viewerId,
      requireVisibility: params.requireVisibility,
    });
    if (!legality.ok) {
      return { ok: false, reason: legality.reason, message: `Embarked assault rejected (${legality.reason}).` };
    }
    if (legality.targetType !== 'unit' || legality.targetUnitId !== defender.id) {
      return { ok: false, reason: 'not-the-defender', message: `Target ${defender.id} is not the embarked assault defender.` };
    }
    const detached = detachCargoForEmbarkedAssault(state, initialAttacker.id);
    if (!detached.ok) {
      return { ok: false, reason: 'detach-failed', message: 'Embarked cargo could not detach for coastal assault.' };
    }
    combatState = detached.state;
    attacker = detached.attacker;
  } else {
    const legality = resolveUnitVsUnitAttack(state, initialAttacker, defender, {
      viewerId: params.viewerId,
      requireVisibility: params.requireVisibility,
    });
    if (!legality.ok) {
      return { ok: false, reason: legality.reason, message: `Unit attack rejected (${legality.reason}).` };
    }
  }

  const liveDefender = combatState.units[params.targetUnitId] ?? defender;
  const seed = deterministicCombatSeed(combatState.gameId, combatState.turn, attacker.id, liveDefender.id);
  const result = resolveCombat(
    attacker,
    liveDefender,
    combatState.map,
    seed,
    buildCombatContextForDefender(combatState, attacker, liveDefender, { amphibiousAssault }),
    resolveCombatEra(combatState, attacker, liveDefender),
    combatState,
  );
  const outcome = finalizeCombatApplication(
    combatState,
    attacker,
    liveDefender,
    result,
    seed,
    params.bus,
    params.emitCombatResolved ?? true,
  );
  return { ok: true, ...outcome };
}

/**
 * Canonical legendary-beast attack execution (#2462 M2.3). Validates beast ownership, liveness,
 * and attack profile range at dispatch time, then resolves through `resolveCombat` + `applyCombatOutcomeToState`.
 */
export function executeBeastUnitAttack(
  state: AttackGameState,
  params: {
    readonly attackerId: string;
    readonly targetUnitId: string;
    readonly bus?: EventBus;
    readonly emitCombatResolved?: boolean;
  },
): UnitAttackExecutionResult {
  const attacker = state.units[params.attackerId];
  const defender = state.units[params.targetUnitId];
  if (!isLivingFreeUnit(attacker) || attacker.owner !== 'beasts') {
    return { ok: false, reason: 'missing-attacker', message: `Beast attacker ${params.attackerId} is unavailable.` };
  }
  if (!isLivingFreeUnit(defender) || defender.owner === 'beasts') {
    return { ok: false, reason: 'no-target', message: `Beast target ${params.targetUnitId} is unavailable.` };
  }
  const range = mapDistance(state.map, attacker.position, defender.position);
  const profile = getUnitAttackProfile(attacker.type);
  const maxRange = profile.kind === 'ranged' ? profile.range : 1;
  if (UNIT_DEFINITIONS[attacker.type].strength <= 0 || range <= 0 || range > maxRange) {
    return { ok: false, reason: 'out-of-range', message: `Beast target ${params.targetUnitId} is out of range.` };
  }

  const seed = deterministicCombatSeed(state.gameId, state.turn, attacker.id, defender.id);
  // attack-contract-exempt: world-actor: legendary beasts pick their own targets in beast-system (processBeasts); not a civ's attack order
  const result = resolveCombat(
    attacker,
    defender,
    state.map,
    seed,
    buildCombatContextForDefender(state, attacker, defender),
    resolveCombatEra(state, attacker, defender),
    state,
  );
  const outcome = finalizeCombatApplication(
    state,
    attacker,
    defender,
    result,
    seed,
    params.bus,
    params.emitCombatResolved ?? true,
  );
  return { ok: true, ...outcome };
}

/**
 * Canonical crisis-stampede trample execution (#2462 M2.3). Preserves exact herd trample combat
 * rules (no defender combat context, era from the targeted civilization, silent outcome application).
 */
export function executeStampedeTrampleAttack(
  state: AttackGameState,
  params: {
    readonly attackerId: string;
    readonly targetUnitId: string;
    readonly targetCivId: string;
  },
): UnitAttackExecutionResult {
  const attacker = state.units[params.attackerId];
  const defender = state.units[params.targetUnitId];
  if (!isLivingFreeUnit(attacker) || attacker.owner !== CRISIS_FORCE_OWNER) {
    return { ok: false, reason: 'missing-attacker', message: `Stampede herd ${params.attackerId} is unavailable.` };
  }
  if (!isLivingFreeUnit(defender) || !isHostileOwnerTo(state, attacker.owner, defender.owner)) {
    return { ok: false, reason: 'not-hostile', message: `Stampede target ${params.targetUnitId} is not a hostile blocker.` };
  }
  if (!state.civilizations[params.targetCivId]) {
    return { ok: false, reason: 'invalid-world-rule', message: `Stampede target civ ${params.targetCivId} does not exist.` };
  }
  if (mapDistance(state.map, attacker.position, defender.position) !== 1) {
    return { ok: false, reason: 'out-of-range', message: `Stampede target ${params.targetUnitId} is not adjacent.` };
  }

  const seed = deterministicCombatSeed(state.gameId, state.turn, attacker.id, defender.id);
  const era = resolveCivilizationEra(requireMajorCiv(state.civilizations, params.targetCivId, 'executeStampedeTrampleAttack').techState.completed);
  // attack-contract-exempt: world-actor: a crisis herd tramples whatever hostile unit blocks its ordered route
  const result = resolveCombat(
    attacker,
    defender,
    state.map,
    seed,
    undefined,
    era,
    state,
  );
  const presentation = buildCombatPresentation(state, result, attacker, defender);
  const applied = applyCombatOutcomeToState(state, result, seed);
  return {
    ok: true,
    state: applied.state,
    combatResult: result,
    presentation,
    attackerDefeated: applied.attackerDefeated,
    defenderDefeated: applied.defenderDefeated,
    attackerCaptured: applied.attackerCaptured,
    defenderCaptured: applied.defenderCaptured,
    ...(applied.attackerCaptureKind !== undefined ? { attackerCaptureKind: applied.attackerCaptureKind } : {}),
    ...(applied.defenderCaptureKind !== undefined ? { defenderCaptureKind: applied.defenderCaptureKind } : {}),
    rewards: applied.rewards,
    pirateEvents: applied.pirateEvents,
    beastsSlain: applied.beastsSlain,
    ...(applied.campDestroyed !== undefined ? { campDestroyed: applied.campDestroyed } : {}),
  };
}

/**
 * Canonical militaristic minor-civ flavour scuffle execution (#2462 M2.3). Non-lethal exchange
 * between two distinct active minor civs gated by `canAttackByProfileOnMap`, clamping both units
 * to >= 1 HP and emitting `minor-civ:scuffle`.
 */
export function executeMinorCivScuffleAttack(
  state: AttackGameState,
  params: {
    readonly attackerId: string;
    readonly targetUnitId: string;
    readonly bus?: EventBus;
  },
): UnitAttackExecutionResult {
  const attacker = state.units[params.attackerId];
  const defender = state.units[params.targetUnitId];
  if (!isLivingFreeUnit(attacker)) {
    return { ok: false, reason: 'missing-attacker', message: `Scuffle attacker ${params.attackerId} is unavailable.` };
  }
  if (!isLivingFreeUnit(defender)) {
    return { ok: false, reason: 'no-target', message: `Scuffle defender ${params.targetUnitId} is unavailable.` };
  }
  const attackerMinor = state.minorCivs[attacker.owner];
  const defenderMinor = state.minorCivs[defender.owner];
  if (!attackerMinor || attackerMinor.isDestroyed || !defenderMinor || defenderMinor.isDestroyed || attackerMinor.id === defenderMinor.id) {
    return { ok: false, reason: 'invalid-world-rule', message: 'Minor-civ scuffle requires two distinct active minor civs.' };
  }
  if (!canAttackByProfileOnMap(attacker, defender, state.map)) {
    return { ok: false, reason: 'out-of-range', message: 'Minor-civ scuffle units cannot attack by profile on map.' };
  }
  const defenderCity = state.cities[defenderMinor.cityId];
  if (!defenderCity) {
    return { ok: false, reason: 'invalid-world-rule', message: `Minor civ ${defenderMinor.id} has no city.` };
  }

  const seed = deterministicCombatSeed(state.gameId, state.turn, attacker.id, defender.id);
  // attack-contract-exempt: world-actor: neutral city-state scuffles are a flavour rule between minor civs, gated by canAttackByProfileOnMap, not by war state
  const result = resolveCombat(
    attacker,
    defender,
    state.map,
    seed,
    buildCombatContextForDefender(state, attacker, defender),
    resolveCombatEra(state, attacker, defender),
    state,
  );
  const presentation = buildCombatPresentation(state, result, attacker, defender);
  const nextState: AttackGameState = {
    ...state,
    units: {
      ...state.units,
      [attacker.id]: { ...attacker, health: Math.max(1, attacker.health - result.attackerDamage) },
      [defender.id]: { ...defender, health: Math.max(1, defender.health - result.defenderDamage) },
    },
  };
  params.bus?.emit('minor-civ:scuffle', {
    attackerId: attackerMinor.id,
    defenderId: defenderMinor.id,
    position: defenderCity.position,
  });
  return {
    ok: true,
    state: nextState,
    combatResult: result,
    presentation,
    attackerDefeated: false,
    defenderDefeated: false,
    attackerCaptured: false,
    defenderCaptured: false,
    rewards: [],
    pirateEvents: [],
    beastsSlain: [],
  };
}
