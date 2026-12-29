import { workingStateOf } from '@/core/working-state';
import type { Draft } from '@/kernel/immutability';
import { requireIndex } from '@/kernel/record-entry';
import type {
  GameState,
  MinorCivCoalitionRecord,
  MinorCivCoalitionStatus,
  MinorCivState,
  MinorCivRegionalCooldown,
  MinorCivRegionalGrievance,
  MinorCivRegionalGrievanceCause,
  MinorCivRegionalGrievanceStatus,
} from '@/core/types';
import { endMinorCivQuestForWar, getCivilizationLiveness, getOwnedUnitCount, resolveOpponentChallenge } from '@/domain/civs';
import { modifyRelationship } from '@/systems/diplomacy-state';
import { declareWar } from '@/systems/diplomacy-war';
import { mapDistance } from '@/kernel/hex-utils';
import { MINOR_CIV_DEFINITIONS } from '@/systems/minor-civ-definitions';
import { resolveNeutralPressureEra } from '@/domain/research';
import { isRecord, isFiniteNumber } from '@/kernel/guards';

export const MINOR_CIV_REGIONAL_GRIEVANCE_RADIUS = 14;
/**
 * Every regional-grievance and coalition knob, in one table so `docs/balance-knobs.md` can be generated from it (#2005).
 * `emergencyLevyPressure` is the pressure at/above which a target grievance justifies an emergency levy (consumed by
 * getMinorCivMobilizationBudget's allowsEmergencyLevy — see #951; the levy mutation itself lives entirely in
 * minor-civ-economy-system.ts, this file only surfaces the signal).
 */
export const MINOR_CIV_COALITION_TUNING = {
  conquestPressure: 35,
  repeatedConquestPressure: 15,
  repeatedConquestWindowTurns: 12,
  decayBlockedTurnsAfterConquest: 4,
  waryFortifyPressure: 20,
  mobilizingPressure: 45,
  coalitionTalksPressure: 70,
  emergencyLevyPressure: 80,
  matureRegionPopulation: 6,
  matureRegionCombatUnits: 2,
  pressureDecayPerTurn: { explorer: 3, standard: 2, veteran: 1 },
  coalitionTalksCountdownTurns: { explorer: 6, standard: 4, veteran: 3 },
} as const;
const TUNING = MINOR_CIV_COALITION_TUNING;

const GRIEVANCE_STATUSES = new Set<MinorCivRegionalGrievanceStatus>([
  'wary',
  'mobilizing',
  'coalition-talks',
  'cooling',
]);

const COALITION_STATUSES = new Set<MinorCivCoalitionStatus>([
  'forming',
  'active',
  'cooling',
]);

export interface MinorCivMobilizationBudget {
  targetCivId: string | null;
  pressure: number;
  status: MinorCivRegionalGrievanceStatus | null;
  wantsDefender: boolean;
  allowsEmergencyLevy: boolean;
}

function getMinorCivArchetype(minorCiv: MinorCivState) {
  return MINOR_CIV_DEFINITIONS.find(definition => definition.id === minorCiv.definitionId)?.archetype;
}

function resolveGrievanceStatus(pressure: number, era: number): MinorCivRegionalGrievanceStatus {
  if (era <= 1) return 'wary';
  if (pressure >= TUNING.coalitionTalksPressure) return 'coalition-talks';
  if (pressure >= TUNING.mobilizingPressure) return 'mobilizing';
  return 'wary';
}

function pressureDecayPerTurn(state: GameState): number {
  return TUNING.pressureDecayPerTurn[resolveOpponentChallenge(state)];
}

function coalitionTalksCountdown(state: GameState): number {
  return TUNING.coalitionTalksCountdownTurns[resolveOpponentChallenge(state)];
}

// Exported so minor-civ-economy-system.ts (the sole emergency-levy mutation owner, #951) can gate
// on the same war signal instead of re-deriving it.
function isDirectWarGrievance(state: GameState, minorCiv: MinorCivState, targetCivId: string): boolean {
  return minorCiv.diplomacy.atWarWith.includes(targetCivId)
    || Boolean(state.civilizations[targetCivId]?.diplomacy.atWarWith.includes(minorCiv.id));
}

// Read-only mobilization signal (#951): grievance/coalition owns WHY a city-state is under
// regional pressure; it never materializes units itself. minor-civ-economy-system.ts is the only
// place that turns `wantsDefender`/`allowsEmergencyLevy` into an actual unit (ordinary production
// bias, or a gated emergency levy respecting cooldown/population/cap/spawn legality).
export function getMinorCivMobilizationBudget(state: GameState, minorCivId: string): MinorCivMobilizationBudget {
  const minorCiv = state.minorCivs[minorCivId];
  if (!minorCiv || minorCiv.isDestroyed) {
    return {
      targetCivId: null,
      pressure: 0,
      status: null,
      wantsDefender: false,
      allowsEmergencyLevy: false,
    };
  }

  const grievances = Object.values(minorCiv.regionalGrievanceByCiv ?? {})
    .filter(grievance => {
      const target = state.civilizations[grievance.targetCivId];
      return Boolean(target && !target.isEliminated && Number.isFinite(grievance.pressure));
    })
    .sort((left, right) => right.pressure - left.pressure || left.targetCivId.localeCompare(right.targetCivId));
  const top = grievances[0];
  const directWarTarget = minorCiv.diplomacy.atWarWith.find(targetId => {
    const target = state.civilizations[targetId];
    return Boolean(target && !target.isEliminated);
  });

  return {
    targetCivId: top?.targetCivId ?? directWarTarget ?? null,
    pressure: top?.pressure ?? 0,
    status: top?.status ?? null,
    wantsDefender: Boolean(top && (top.status === 'mobilizing' || top.status === 'coalition-talks')),
    allowsEmergencyLevy: Boolean(top && (
      top.pressure >= TUNING.emergencyLevyPressure
      || isDirectWarGrievance(state, minorCiv, top.targetCivId)
    )),
  };
}

function relationshipPenaltyForConquest(minorCiv: MinorCivState, distance: number): number {
  let penalty = distance <= Math.floor(MINOR_CIV_REGIONAL_GRIEVANCE_RADIUS / 2) ? -20 : -10;
  const archetype = getMinorCivArchetype(minorCiv);
  if (archetype === 'cultural' || archetype === 'mercantile') penalty -= 5;
  return penalty;
}

function pressureForConquest(
  state: GameState,
  minorCiv: MinorCivState,
  targetCivId: string,
): number {
  let pressure = TUNING.conquestPressure;
  const existing = minorCiv.regionalGrievanceByCiv?.[targetCivId];
  const recentConquest = existing?.causes.some(cause => (
    cause.type === 'minor-civ-conquest'
    && Number.isFinite(cause.turn)
    && Number.isFinite(state.turn)
    && state.turn - cause.turn <= TUNING.repeatedConquestWindowTurns
  ));
  if (recentConquest) pressure += TUNING.repeatedConquestPressure;
  if (getMinorCivArchetype(minorCiv) === 'militaristic') pressure += 5;
  return pressure;
}

export function applyRegionalGrievanceForMinorCivConquest(
  state: GameState,
  conqueredMinorCivId: string,
  conquerorId: string,
): GameState {
  const conquered = state.minorCivs[conqueredMinorCivId];
  const conqueredCity = conquered ? state.cities[conquered.cityId] : null;
  const conqueror = state.civilizations[conquerorId];
  if (!conquered || !conqueredCity || !conqueror || conqueror.isEliminated || !Number.isFinite(state.turn)) return state;

  let nextState = state;
  for (const [minorCivId, minorCiv] of Object.entries(state.minorCivs)) {
    if (minorCivId === conqueredMinorCivId || minorCiv.isDestroyed) continue;
    const city = state.cities[minorCiv.cityId];
    if (!city) continue;
    const distance = mapDistance(state.map, city.position, conqueredCity.position);
    if (distance > MINOR_CIV_REGIONAL_GRIEVANCE_RADIUS) continue;

    const pressureDelta = pressureForConquest(state, minorCiv, conquerorId);
    const existing = minorCiv.regionalGrievanceByCiv?.[conquerorId];
    const prevPressure = existing && Number.isFinite(existing.pressure) ? Math.max(0, existing.pressure) : 0;
    const nextPressure = Math.min(100, prevPressure + pressureDelta);
    const nextCause: MinorCivRegionalGrievanceCause = {
      type: 'minor-civ-conquest',
      turn: state.turn,
      minorCivId: conqueredMinorCivId,
      distance,
      pressure: pressureDelta,
    };
    const nextGrievance: MinorCivRegionalGrievance = {
      targetCivId: conquerorId,
      pressure: nextPressure,
      status: resolveGrievanceStatus(nextPressure, resolveNeutralPressureEra(state, city.position, conquerorId) ?? 1),
      lastUpdatedTurn: state.turn,
      lastConquestTurn: state.turn,
      decayBlockedUntilTurn: state.turn + TUNING.decayBlockedTurnsAfterConquest,
      causes: [...(existing?.causes ?? []), nextCause].slice(-8),
    };
    nextState = {
      ...nextState,
      minorCivs: {
        ...nextState.minorCivs,
        [minorCivId]: {
          ...requireIndex(nextState.minorCivs, minorCivId),
          diplomacy: modifyRelationship(
            requireIndex(nextState.minorCivs, minorCivId).diplomacy,
            conquerorId,
            relationshipPenaltyForConquest(minorCiv, distance),
          ),
          regionalGrievanceByCiv: {
            ...(requireIndex(nextState.minorCivs, minorCivId).regionalGrievanceByCiv ?? {}),
            [conquerorId]: nextGrievance,
          },
        },
      },
      minorCivCoalitions: nextState.minorCivCoalitions ?? {},
      minorCivRegionalCooldowns: nextState.minorCivRegionalCooldowns ?? {},
    };
  }
  return nextState;
}

// Pressure/status bookkeeping only (#951): this function no longer materializes any unit. The
// two spawn branches that used to live here (a population-cost "conscription" defender under
// severe pressure, and a mobilization-progress-triggered "trained" defender) are gone — economy
// (processMinorCivEconomyTurn / performMinorCivEmergencyLevy in minor-civ-economy-system.ts) is
// now the single owner of emergency defender creation, reading `allowsEmergencyLevy` from
// getMinorCivMobilizationBudget above instead of recomputing this file's old severeThreat check.
export function processMinorCivRegionalGrievanceTurn(
  state: GameState,
  minorCivId: string,
): GameState {
  const minorCiv = state.minorCivs[minorCivId];
  if (!minorCiv || minorCiv.isDestroyed) return state;

  let nextState = state;
  const grievanceByCiv = { ...(minorCiv.regionalGrievanceByCiv ?? {}) };
  for (const [targetCivId, grievance] of Object.entries(minorCiv.regionalGrievanceByCiv ?? {})) {
    if (!nextState.civilizations[targetCivId] || !getCivilizationLiveness(nextState, targetCivId).living) {
      delete grievanceByCiv[targetCivId];
      continue;
    }

    const safePressure = Number.isFinite(grievance.pressure) ? Math.max(0, grievance.pressure) : 0;
    const safeDecayBlockedUntilTurn = grievance.decayBlockedUntilTurn !== undefined && Number.isFinite(grievance.decayBlockedUntilTurn)
      ? grievance.decayBlockedUntilTurn
      : 0;
    let nextGrievance: MinorCivRegionalGrievance = {
      ...grievance,
      pressure: safePressure,
      status: resolveGrievanceStatus(safePressure, resolveNeutralPressureEra(nextState, requireIndex(nextState.cities, minorCiv.cityId).position, targetCivId) ?? 1),
      causes: [...grievance.causes],
    };
    if (safeDecayBlockedUntilTurn < nextState.turn) {
      nextGrievance = {
        ...nextGrievance,
        pressure: Math.max(0, nextGrievance.pressure - pressureDecayPerTurn(nextState)),
      };
    }
    nextGrievance = {
      ...nextGrievance,
      status: resolveGrievanceStatus(nextGrievance.pressure, resolveNeutralPressureEra(nextState, requireIndex(nextState.cities, requireIndex(nextState.minorCivs, minorCivId).cityId).position, targetCivId) ?? 1),
    };

    grievanceByCiv[targetCivId] = nextGrievance;
  }

  return {
    ...nextState,
    minorCivs: {
      ...nextState.minorCivs,
      [minorCivId]: {
        ...requireIndex(nextState.minorCivs, minorCivId),
        regionalGrievanceByCiv: grievanceByCiv,
      },
    },
  };
}

function isRegionMatureForCoalition(state: GameState, memberIds: string[]): boolean {
  if (memberIds.length < 2) return false;
  let totalPopulation = 0;
  let livingCombatUnits = 0;
  for (const memberId of memberIds) {
    const minorCiv = state.minorCivs[memberId];
    if (!minorCiv || minorCiv.isDestroyed) return false;
    const pop = state.cities[minorCiv.cityId]?.population;
    totalPopulation += typeof pop === 'number' && Number.isFinite(pop) && pop > 0 ? pop : 0;
    livingCombatUnits += getOwnedUnitCount(state, memberId);
  }
  return totalPopulation >= TUNING.matureRegionPopulation || livingCombatUnits >= TUNING.matureRegionCombatUnits;
}

function hasBlockingRegionalCooldown(state: GameState, targetCivId: string, memberIds: string[]): boolean {
  const memberSet = new Set(memberIds);
  return Object.values(state.minorCivRegionalCooldowns ?? {}).some(cooldown => (
    cooldown.targetCivId === targetCivId
    && Number.isFinite(cooldown.cooldownUntil)
    && cooldown.cooldownUntil > state.turn
    && cooldown.memberIds.some(memberId => memberSet.has(memberId))
  ));
}

function activateCoalitionWar(state: GameState, coalition: MinorCivCoalitionRecord): GameState {
  if (!getCivilizationLiveness(state, coalition.targetCivId).living) {
    return {
      ...state,
      minorCivCoalitions: {
        ...(state.minorCivCoalitions ?? {}),
        [coalition.id]: {
          ...coalition,
          status: 'cooling',
          updatedTurn: state.turn,
        },
      },
    };
  }
  let nextState = state;
  for (const memberId of coalition.memberIds) {
    const minorCiv = nextState.minorCivs[memberId];
    const target = nextState.civilizations[coalition.targetCivId];
    if (!minorCiv || minorCiv.isDestroyed || !target) continue;
    const targetAtWar = target.diplomacy.atWarWith.includes(memberId);
    const minorAtWar = minorCiv.diplomacy.atWarWith.includes(coalition.targetCivId);
    const nextMinorDip = minorAtWar
      ? minorCiv.diplomacy
      : declareWar(minorCiv.diplomacy, coalition.targetCivId, nextState.turn);
    const ended = endMinorCivQuestForWar({ ...minorCiv, diplomacy: nextMinorDip }, coalition.targetCivId, nextState.turn);
    nextState = {
      ...nextState,
      civilizations: targetAtWar
        ? nextState.civilizations
        : {
          ...nextState.civilizations,
          [coalition.targetCivId]: {
            ...target,
            diplomacy: declareWar(target.diplomacy, memberId, nextState.turn, false),
          },
        },
      minorCivs: {
        ...nextState.minorCivs,
        [memberId]: ended.minor,
      },
    };
  }
  return {
    ...nextState,
    minorCivCoalitions: {
      ...(nextState.minorCivCoalitions ?? {}),
      [coalition.id]: {
        ...coalition,
        status: 'active',
        updatedTurn: nextState.turn,
      },
    },
  };
}

/** A coalition's war goes on while its target lives and a surviving member is still at war with it. */
function isCoalitionWarOngoing(state: GameState, coalition: MinorCivCoalitionRecord): boolean {
  if (!getCivilizationLiveness(state, coalition.targetCivId).living) return false;
  return coalition.memberIds.some(memberId => {
    const member = state.minorCivs[memberId];
    return Boolean(
      member
      && !member.isDestroyed
      && (member.diplomacy.atWarWith.includes(coalition.targetCivId)
        || Boolean(state.civilizations[coalition.targetCivId]?.diplomacy.atWarWith.includes(member.id))),
    );
  });
}

export function processMinorCivCoalitionsTurn(state: GameState): GameState {
  let nextState: GameState = {
    ...state,
    minorCivCoalitions: state.minorCivCoalitions ?? {},
    minorCivRegionalCooldowns: state.minorCivRegionalCooldowns ?? {},
  };

  for (const coalition of Object.values(nextState.minorCivCoalitions ?? {})) {
    if (coalition.status === 'forming' && (!Number.isFinite(coalition.cooldownUntilTurn) || coalition.cooldownUntilTurn <= nextState.turn)) {
      nextState = activateCoalitionWar(nextState, coalition);
    } else if (coalition.status === 'active' && !isCoalitionWarOngoing(nextState, coalition)) {
      // Nothing else ends a coalition: an 'active' one whose war is over would keep its members mobilized,
      // bar them from graduating and block any new coalition against the same civilization forever.
      nextState = {
        ...nextState,
        minorCivCoalitions: {
          ...nextState.minorCivCoalitions,
          [coalition.id]: { ...coalition, status: 'cooling', updatedTurn: nextState.turn },
        },
      };
    }
  }

  const existingTargets = new Set(
    Object.values(nextState.minorCivCoalitions ?? {})
      .filter(coalition => coalition.status === 'forming' || coalition.status === 'active')
      .map(coalition => coalition.targetCivId),
  );
  const candidatesByTarget: Record<string, string[]> = {};
  for (const [minorCivId, minorCiv] of Object.entries(nextState.minorCivs)) {
    if (minorCiv.isDestroyed) continue;
    for (const [targetCivId, grievance] of Object.entries(minorCiv.regionalGrievanceByCiv ?? {})) {
      if (
        grievance.status === 'coalition-talks'
        && grievance.pressure >= TUNING.coalitionTalksPressure
        && !existingTargets.has(targetCivId)
        && getCivilizationLiveness(nextState, targetCivId).living
      ) {
        candidatesByTarget[targetCivId] ??= [];
        candidatesByTarget[targetCivId].push(minorCivId);
      }
    }
  }

  for (const [targetCivId, memberIds] of Object.entries(candidatesByTarget)) {
    const sortedMemberIds = Array.from(new Set(memberIds)).sort();
    if (
      hasBlockingRegionalCooldown(nextState, targetCivId, sortedMemberIds)
      || !isRegionMatureForCoalition(nextState, sortedMemberIds)
    ) continue;
    const id = `minor-civ-coalition-${targetCivId}-${nextState.turn}`;
    nextState = {
      ...nextState,
      minorCivCoalitions: {
        ...(nextState.minorCivCoalitions ?? {}),
        [id]: {
          id,
          targetCivId,
          memberIds: sortedMemberIds,
          status: 'forming',
          createdTurn: nextState.turn,
          updatedTurn: nextState.turn,
          cooldownUntilTurn: nextState.turn + coalitionTalksCountdown(nextState),
        },
      },
    };
  }

  return nextState;
}

function normalizeCause(cause: unknown, state: GameState): MinorCivRegionalGrievanceCause | null {
  if (!isRecord(cause)) return null;
  if (cause.type === 'minor-civ-conquest') {
    if (
      !isFiniteNumber(cause.turn)
      || !isFiniteNumber(cause.distance)
      || !isFiniteNumber(cause.pressure)
      || typeof cause.minorCivId !== 'string'
      || !state.minorCivs[cause.minorCivId]
    ) return null;
    return {
      type: 'minor-civ-conquest',
      turn: cause.turn,
      minorCivId: cause.minorCivId,
      distance: cause.distance,
      pressure: cause.pressure,
    };
  }
  if (cause.type === 'reparations') {
    if (
      !isFiniteNumber(cause.turn)
      || !isFiniteNumber(cause.pressure)
      || typeof cause.actorCivId !== 'string'
      || !state.civilizations[cause.actorCivId]
    ) return null;
    return {
      type: 'reparations',
      turn: cause.turn,
      actorCivId: cause.actorCivId,
      pressure: cause.pressure,
    };
  }
  return null;
}

function normalizeGrievance(value: unknown, state: GameState): MinorCivRegionalGrievance | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.targetCivId !== 'string'
    || !state.civilizations[value.targetCivId]
    || !isFiniteNumber(value.pressure)
    || value.pressure < 0
    || value.pressure > 100
    || typeof value.status !== 'string'
    || !GRIEVANCE_STATUSES.has(value.status as MinorCivRegionalGrievanceStatus)
    || !isFiniteNumber(value.lastUpdatedTurn)
    || !Array.isArray(value.causes)
  ) return null;

  const causes = value.causes
    .map(cause => normalizeCause(cause, state))
    .filter((cause): cause is MinorCivRegionalGrievanceCause => cause !== null);
  if (causes.length !== value.causes.length) return null;

  const grievance: Draft<MinorCivRegionalGrievance> = {
    targetCivId: value.targetCivId,
    pressure: value.pressure,
    status: value.status as MinorCivRegionalGrievanceStatus,
    lastUpdatedTurn: value.lastUpdatedTurn,
    causes,
  };
  if (isFiniteNumber(value.lastConquestTurn)) grievance.lastConquestTurn = value.lastConquestTurn;
  if (isFiniteNumber(value.decayBlockedUntilTurn)) grievance.decayBlockedUntilTurn = value.decayBlockedUntilTurn;
  // mobilizationProgress/lastMobilizedTurn/conscriptCooldownUntilTurn/recoveryStrainedUntilTurn
  // (#951) and cooldownUntilTurn (never assigned a fresh value anywhere; a dead "pair cooldown"
  // field left over from the original design doc): dead fields with no remaining reader. Any of
  // these present on an old save are simply dropped here rather than round-tripped.
  return grievance;
}

function normalizeMemberIds(value: unknown, state: GameState): string[] | null {
  if (!Array.isArray(value)) return null;
  const ids = value.filter((memberId): memberId is string => (
    typeof memberId === 'string'
    && Boolean(state.minorCivs[memberId])
    && !requireIndex(state.minorCivs, memberId).isDestroyed
  ));
  if (ids.length !== value.length) return null;
  return Array.from(new Set(ids)).sort();
}

function normalizeCoalition(value: unknown, state: GameState): MinorCivCoalitionRecord | null {
  if (!isRecord(value)) return null;
  const memberIds = normalizeMemberIds(value.memberIds, state);
  if (
    typeof value.id !== 'string'
    || typeof value.targetCivId !== 'string'
    || !state.civilizations[value.targetCivId]
    || !memberIds
    || memberIds.length < 2
    || typeof value.status !== 'string'
    || !COALITION_STATUSES.has(value.status as MinorCivCoalitionStatus)
    || !isFiniteNumber(value.createdTurn)
    || !isFiniteNumber(value.updatedTurn)
    || !isFiniteNumber(value.cooldownUntilTurn)
  ) return null;
  return {
    id: value.id,
    targetCivId: value.targetCivId,
    memberIds,
    status: value.status as MinorCivCoalitionStatus,
    createdTurn: value.createdTurn,
    updatedTurn: value.updatedTurn,
    cooldownUntilTurn: value.cooldownUntilTurn,
  };
}

function normalizeRegionalCooldown(value: unknown, state: GameState): MinorCivRegionalCooldown | null {
  if (!isRecord(value)) return null;
  const memberIds = normalizeMemberIds(value.memberIds, state);
  if (
    typeof value.targetCivId !== 'string'
    || !state.civilizations[value.targetCivId]
    || !memberIds
    || memberIds.length < 2
    || !isFiniteNumber(value.cooldownUntil)
  ) return null;
  return {
    targetCivId: value.targetCivId,
    memberIds,
    cooldownUntil: value.cooldownUntil,
  };
}

export function normalizeMinorCivCoalitionState(state: GameState): GameState {
  const nextState = workingStateOf(state);
  for (const [minorCivId, minorCiv] of Object.entries(nextState.minorCivs)) {
    const grievanceByCiv: Record<string, MinorCivRegionalGrievance> = {};
    for (const [targetCivId, grievance] of Object.entries(minorCiv.regionalGrievanceByCiv ?? {})) {
      const normalized = normalizeGrievance(grievance, nextState);
      if (normalized && normalized.targetCivId === targetCivId) {
        grievanceByCiv[targetCivId] = normalized;
      }
    }
    nextState.minorCivs[minorCivId] = {
      ...minorCiv,
      regionalGrievanceByCiv: grievanceByCiv,
    };
  }

  nextState.minorCivCoalitions = {};
  for (const [coalitionId, coalition] of Object.entries(state.minorCivCoalitions ?? {})) {
    const normalized = normalizeCoalition(coalition, nextState);
    if (normalized && normalized.id === coalitionId) {
      nextState.minorCivCoalitions[coalitionId] = normalized;
    }
  }

  nextState.minorCivRegionalCooldowns = {};
  for (const [cooldownId, cooldown] of Object.entries(state.minorCivRegionalCooldowns ?? {})) {
    const normalized = normalizeRegionalCooldown(cooldown, nextState);
    if (normalized) {
      nextState.minorCivRegionalCooldowns[cooldownId] = normalized;
    }
  }

  return nextState;
}
