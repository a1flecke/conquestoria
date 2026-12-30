import { draftOf } from '@/kernel/immutability';
import { requireIndex } from '@/kernel/record-entry';
import { getTrainableUnitsForCiv, hasActiveHerdingInsight } from '@/domain/cities';
import { fnv1a32 } from '@/kernel/deterministic-hash';
import type { GameState, StampedeState, UnitType } from '@/core/types';
import type { OpponentChallenge } from '@/core/types/ai';
import { countActiveCrisesForCiv } from '@/systems/crisis-scheduling';
import { CRISIS_FORCE_OWNER } from '@/kernel/owner-kind';
import { normalizeCrisisForces, registerCrisisForce } from '@/systems/crisis-force-system';
import { createUnit } from '@/systems/unit-lifecycle';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { commitHerdRouteForTurn } from '@/systems/stampede-route-system';
import { fallbackMovementCommandPort, type MovementCommandPort } from '@/systems/movement-command-port';
import { getCivilizationLiveness, isHostileOwnerTo, requireMajorCiv, resolvePressureSeverityForCiv } from '@/domain/civs';
import { resolveCivilizationEra } from '@/domain/research';
import { getCivAvailableResources } from '@/domain/resources';
import { deterministicCombatSeed, resolveCombat } from '@/systems/combat-system';
import { applyCombatOutcomeToState } from '@/systems/combat-reward-system';
import { UNIT_CLASS_BY_TYPE } from '@/domain/roster';
import { removeUnits } from '@/systems/unit-removal-system';
import { getBlockingMapEntityKeysForOwner } from '@/systems/unit-movement-legality';

export interface StampedeProfile {
  cooldownTurns: number;
  initialChancePercent: number;
  growthPercent: number;
  capPercent: number;
  herdCount: number;
}

export interface StampedeStatusPresentation { text: string; }

export type StampedeLifecycleTransition =
  | { kind: 'warning'; targetCivId: string }
  | { kind: 'activated'; targetCivId: string; activeTurns: number }
  | { kind: 'resolved'; targetCivId: string; outcome: NonNullable<StampedeState['outcome']>; rewardGranted: boolean };

const STAMPEDE_PROFILES: Record<OpponentChallenge, StampedeProfile> = {
  explorer: { cooldownTurns: 12, initialChancePercent: 3, growthPercent: 1, capPercent: 12, herdCount: 2 },
  standard: { cooldownTurns: 8, initialChancePercent: 4, growthPercent: 2, capPercent: 18, herdCount: 3 },
  veteran: { cooldownTurns: 5, initialChancePercent: 5, growthPercent: 3, capPercent: 25, herdCount: 4 },
};

export function getStampedeProfile(challenge: OpponentChallenge): StampedeProfile {
  return STAMPEDE_PROFILES[challenge];
}

/**
 * Derives one presentation event from the exact before/after state at a Stampede
 * mutation boundary. Callers must retain the pre-mutation record rather than scan
 * final game state, so repeated turns cannot replay an old warning or resolution.
 */
export function getStampedeLifecycleTransition(
  before: StampedeState | undefined,
  after: StampedeState | undefined,
): StampedeLifecycleTransition | undefined {
  if (!after) return undefined;
  if (before?.phase !== 'warning' && after.phase === 'warning') return { kind: 'warning', targetCivId: after.targetCivId };
  if (before?.phase === 'warning' && after.phase === 'active') {
    return { kind: 'activated', targetCivId: after.targetCivId, activeTurns: after.activeTurns };
  }
  if (before?.phase !== 'resolved' && after.phase === 'resolved' && after.outcome) {
    return {
      kind: 'resolved', targetCivId: after.targetCivId, outcome: after.outcome,
      rewardGranted: after.rewardGranted === true,
    };
  }
  return undefined;
}

function normalizeStampede(targetCivId: string, value: unknown, state: GameState): StampedeState | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !state.civilizations[targetCivId]) return undefined;
  const candidate = value as Partial<StampedeState>;
  if (candidate.targetCivId !== targetCivId) return undefined;
  if (!Number.isInteger(candidate.eligibleTurns) || !Number.isInteger(candidate.activeTurns)
    || !Number.isInteger(candidate.cityDamage) || !Number.isInteger(candidate.civilianDeaths)
    || !Array.isArray(candidate.pillagedTileKeys)) return undefined;
  const eligibleTurns = Number(candidate.eligibleTurns);
  const activeTurns = Number(candidate.activeTurns);
  const cityDamage = Number(candidate.cityDamage);
  const civilianDeaths = Number(candidate.civilianDeaths);
  return {
    targetCivId,
    eligibleTurns: Math.max(0, eligibleTurns),
    activeTurns: Math.max(0, activeTurns),
    cityDamage: Math.max(0, cityDamage),
    civilianDeaths: Math.max(0, civilianDeaths),
    pillagedTileKeys: [...new Set(candidate.pillagedTileKeys.filter((key): key is string => typeof key === 'string'))].sort(),
    ...(Number.isInteger(candidate.pillagesThisTurn) ? { pillagesThisTurn: Math.max(0, Number(candidate.pillagesThisTurn)) } : {}),
    ...(candidate.forceId && state.crisisForces?.[candidate.forceId]?.targetCivId === targetCivId ? { forceId: candidate.forceId } : {}),
    ...(candidate.phase === 'warning' || candidate.phase === 'active' || candidate.phase === 'resolved' ? { phase: candidate.phase } : {}),
    ...(candidate.outcome === 'defeated' || candidate.outcome === 'contained' || candidate.outcome === 'survived' ? { outcome: candidate.outcome } : {}),
    ...(Number.isInteger(candidate.createdTurn) ? { createdTurn: candidate.createdTurn } : {}),
    ...(Number.isInteger(candidate.resolvedTurn) ? { resolvedTurn: candidate.resolvedTurn } : {}),
    ...(Number.isInteger(candidate.lastResolvedTurn) ? { lastResolvedTurn: candidate.lastResolvedTurn } : {}),
    ...(typeof candidate.rewardGranted === 'boolean' ? { rewardGranted: candidate.rewardGranted } : {}),
    ...(candidate.herdingInsight && Number.isInteger(candidate.herdingInsight.expiresTurn)
      ? { herdingInsight: { expiresTurn: candidate.herdingInsight.expiresTurn, ...(typeof candidate.herdingInsight.consumed === 'boolean' ? { consumed: candidate.herdingInsight.consumed } : {}) } }
      : {}),
    ...(typeof candidate.herdingInsightEligibleUnitSeen === 'boolean' ? { herdingInsightEligibleUnitSeen: candidate.herdingInsightEligibleUnitSeen } : {}),
  };
}

export function normalizeStampedes(state: GameState): GameState {
  const stampedes = Object.fromEntries(Object.entries(state.stampedes ?? {}).flatMap(([targetCivId, value]) => {
    const normalized = normalizeStampede(targetCivId, value, state);
    return normalized ? [[targetCivId, normalized]] : [];
  }));
  const referencedForceIds = new Set(Object.values(stampedes).flatMap(stampede => stampede.forceId ? [stampede.forceId] : []));
  const orphanedForceIds = Object.keys(state.crisisForces ?? {})
    .filter(forceId => forceId.startsWith('stampede-') && !referencedForceIds.has(forceId));
  if (orphanedForceIds.length === 0) return { ...state, stampedes };
  const crisisForces = { ...state.crisisForces };
  for (const forceId of orphanedForceIds) delete crisisForces[forceId];
  return normalizeCrisisForces({ ...state, stampedes, crisisForces });
}

/** Advances only the persisted uncertainty clock; spawning remains a later lifecycle step. */
export function advanceStampedePressure(state: GameState, targetCivId: string): GameState {
  if (!state.civilizations[targetCivId] || !getCivilizationLiveness(state, targetCivId).living) return state;
  const hasForcePressure = Object.values(state.crisisForces ?? {}).some(force => force.targetCivId === targetCivId);
  if (countActiveCrisesForCiv(state, targetCivId) > 0 || hasForcePressure) return state;
  const previous = state.stampedes?.[targetCivId];
  const next: StampedeState = previous
    ? { ...previous, eligibleTurns: previous.eligibleTurns + 1 }
    : { targetCivId, eligibleTurns: 1, activeTurns: 0, cityDamage: 0, civilianDeaths: 0, pillagedTileKeys: [] };
  return { ...state, stampedes: { ...(state.stampedes ?? {}), [targetCivId]: next } };
}

function deterministicPercent(seed: string): number {
  return fnv1a32(seed) % 100;
}

/** Schedules independent, target-scoped warnings after the pressure cooldown. */
export function processStampedeScheduling(state: GameState): GameState {
  let next = state;
  for (const civId of Object.keys(state.civilizations).sort()) {
    const civ = next.civilizations[civId];
    if (!civ || !getCivilizationLiveness(next, civId).living) continue;
    const era = resolveCivilizationEra(civ.techState.completed);
    const existing = next.stampedes?.[civId];
    if (era < 3 || era > 8 || existing?.phase === 'warning' || existing?.phase === 'active') continue;
    const severity = resolvePressureSeverityForCiv(next, civId);
    const profile = getStampedeProfile(severity);
    if (existing?.lastResolvedTurn !== undefined
        && Number.isFinite(existing.lastResolvedTurn)
        && Number.isFinite(next.turn)
        && next.turn - existing.lastResolvedTurn < profile.cooldownTurns) continue;
    if (!findStampedeSpawnPositions(next, civId, profile.herdCount)) continue;
    next = advanceStampedePressure(next, civId);
    const rawEligibleTurns = next.stampedes?.[civId]?.eligibleTurns;
    const eligibleTurns = typeof rawEligibleTurns === 'number' && Number.isFinite(rawEligibleTurns) ? rawEligibleTurns : 0;
    const chance = Math.min(profile.capPercent, profile.initialChancePercent + Math.max(0, eligibleTurns - 1) * profile.growthPercent);
    if (deterministicPercent(`${next.gameId}:${civId}:${next.turn}`) < chance) next = startStampedeWarning(next, civId, severity);
  }
  return next;
}

function findStampedeSpawnPositions(state: GameState, targetCivId: string, herdCount: number) {
  const occupied = new Set(
    Object.values(state.units)
      .filter(unit => Number.isFinite(unit.health) && unit.health > 0 && !unit.transportId && !unit.airBase)
      .map(unit => hexKey(unit.position)),
  );
  const cityCenters = new Set(Object.values(state.cities).map(city => hexKey(city.position)));
  // A herd never appears on a camp or pirate stronghold (#994: world actors consult the canonical blocker set).
  const blocked = getBlockingMapEntityKeysForOwner(state, CRISIS_FORCE_OWNER);
  return Object.values(state.cities)
    .filter(candidate => candidate.owner === targetCivId)
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(city => mapNeighbors(state.map, city.position)
      .filter(position => state.map.tiles[hexKey(position)]?.terrain === 'plains' || state.map.tiles[hexKey(position)]?.terrain === 'grassland')
      .filter(position => !occupied.has(hexKey(position)) && !cityCenters.has(hexKey(position)) && !blocked.has(hexKey(position)))
      .sort((a, b) => hexKey(a).localeCompare(hexKey(b))))
    .find(positions => positions.length >= herdCount);
}

export function startStampedeWarning(state: GameState, targetCivId: string, severity: OpponentChallenge): GameState {
  if (!Number.isFinite(state.turn) || !state.civilizations[targetCivId] || !getCivilizationLiveness(state, targetCivId).living) return state;
  if (state.stampedes?.[targetCivId]?.phase === 'warning' || state.stampedes?.[targetCivId]?.phase === 'active') return state;
  const hostPhase = state.rogueElephantHosts?.[targetCivId]?.phase;
  if (hostPhase === 'warning' || hostPhase === 'active' || hostPhase === 'dispersing') return state;
  const profile = getStampedeProfile(severity);
  const positions = findStampedeSpawnPositions(state, targetCivId, profile.herdCount);
  if (!positions) return state;
  const idCounters = draftOf(state.idCounters);
  const units = { ...state.units };
  const forceId = `stampede-${targetCivId}-${state.turn}`;
  const unitIds = positions.slice(0, profile.herdCount).map(position => {
    const herd = createUnit('beast_stampede_herd', CRISIS_FORCE_OWNER, position, idCounters);
    herd.combatStrengthOverride = 28 + 4 * (Math.max(3, resolveCivilizationEra(requireMajorCiv(state.civilizations, targetCivId, 'startStampedeWarning').techState.completed)) - 3);
    units[herd.id] = herd;
    return herd.id;
  });
  const next = registerCrisisForce({ ...state, idCounters, units }, { id: forceId, targetCivId, severity, createdTurn: state.turn, unitIds });
  return {
    ...next,
    stampedes: {
      ...(next.stampedes ?? {}),
      [targetCivId]: {
        targetCivId, forceId, phase: 'warning', createdTurn: state.turn,
        eligibleTurns: 0, activeTurns: 0, cityDamage: 0, civilianDeaths: 0, pillagedTileKeys: [],
      },
    },
  };
}

export function resolveStampedeOutcome(
  state: GameState,
  targetCivId: string,
  outcome: 'defeated' | 'contained' | 'survived',
): GameState {
  const stampede = state.stampedes?.[targetCivId];
  const civ = state.civilizations[targetCivId];
  if (!Number.isFinite(state.turn) || !stampede || !civ || civ.isEliminated || stampede.phase === 'resolved' || stampede.rewardGranted) return state;
  const rewardGranted = outcome !== 'survived';
  const rewardGold = rewardGranted ? Math.min(10 * resolveCivilizationEra(civ.techState.completed), 80) : 0;
  const safeGold = Number.isFinite(civ.gold) ? civ.gold : 0;
  return {
    ...state,
    civilizations: rewardGold > 0 ? { ...state.civilizations, [targetCivId]: { ...civ, gold: safeGold + rewardGold } } : state.civilizations,
    stampedes: {
      ...state.stampedes,
      [targetCivId]: {
        ...stampede,
        phase: 'resolved', outcome, resolvedTurn: state.turn, lastResolvedTurn: state.turn,
        rewardGranted,
        ...(rewardGranted ? { herdingInsight: { expiresTurn: state.turn + 10 } } : {}),
      },
    },
  };
}

/** Viewer-scoped core facts; never exposes another civilization's Stampede. */
export function getStampedeStatusForViewer(state: GameState, viewerCivId: string): StampedeStatusPresentation | undefined {
  if (state.civilizations[viewerCivId]?.isEliminated) return undefined;
  const stampede = state.stampedes?.[viewerCivId];
  if (!stampede) return undefined;
  const chargeTurns = stampede.herdingInsight && !stampede.herdingInsight.consumed
    && Number.isFinite(stampede.herdingInsight.expiresTurn) && Number.isFinite(state.turn)
    ? Math.max(0, stampede.herdingInsight.expiresTurn - state.turn)
    : 0;
  const charge = chargeTurns > 0 ? ` Herding Insight: next eligible unit −20% (${chargeTurns} turns).` : '';
  if (stampede.phase === 'warning') return { text: `Stampede warning: Herds are approaching; use screens or defeat them before they damage the countryside.${charge}` };
  if (stampede.phase === 'active') {
    const safeActiveTurns = Number.isFinite(stampede.activeTurns) ? Math.max(0, stampede.activeTurns) : 0;
    const remaining = Math.max(0, 6 - safeActiveTurns);
    return { text: `Stampede active: ${remaining} turns remain. Containment: city damage ${stampede.cityDamage}/0, civilian losses ${stampede.civilianDeaths}/0, improvements ${stampede.pillagedTileKeys.length}/2.${charge}` };
  }
  if (stampede.phase === 'resolved') return { text: `Stampede ${stampede.outcome ?? 'resolved'}.${charge}` };
  return undefined;
}

/** Marks the single reward charge spent after its discounted completion. */
export function consumeHerdingInsight(state: GameState, targetCivId: string, unitType: UnitType): GameState {
  if ((unitType !== 'beast_handler' && unitType !== 'war_elephant') || !hasActiveHerdingInsight(state, targetCivId)) return state;
  const stampede = requireIndex(state.stampedes!, targetCivId);
  return {
    ...state,
    stampedes: {
      ...state.stampedes,
      [targetCivId]: { ...stampede, herdingInsight: { ...stampede.herdingInsight!, consumed: true } },
    },
  };
}

/** Tracks whether the charge was ever actionable, then settles its expiry once. */
export function processHerdingInsight(state: GameState, targetCivId: string): GameState {
  const stampede = state.stampedes?.[targetCivId];
  const civ = state.civilizations[targetCivId];
  const insight = stampede?.herdingInsight;
  if (!stampede || !civ || civ.isEliminated || !insight || insight.consumed) return state;
  if (Number.isFinite(state.turn) && Number.isFinite(insight.expiresTurn) && state.turn < insight.expiresTurn) {
    const eligibleNow = getTrainableUnitsForCiv(civ.techState.completed, civ.civType, getCivAvailableResources(state, targetCivId))
      .some(unit => unit.type === 'beast_handler' || unit.type === 'war_elephant');
    if (!eligibleNow || stampede.herdingInsightEligibleUnitSeen) return state;
    return {
      ...state,
      stampedes: { ...state.stampedes, [targetCivId]: { ...stampede, herdingInsightEligibleUnitSeen: true } },
    };
  }
  const gold = stampede.herdingInsightEligibleUnitSeen ? 0 : 20;
  const safeGold = Number.isFinite(civ.gold) ? civ.gold : 0;
  return {
    ...state,
    civilizations: gold > 0 ? { ...state.civilizations, [targetCivId]: { ...civ, gold: safeGold + gold } } : state.civilizations,
    stampedes: {
      ...state.stampedes,
      [targetCivId]: { ...stampede, herdingInsight: { ...insight, consumed: true } },
    },
  };
}

/** Crisis pillage is intentionally actor-neutral: it destroys an improvement only. */
export function applyStampedePillage(state: GameState, targetCivId: string, unitId: string): GameState {
  const stampede = state.stampedes?.[targetCivId];
  const unit = state.units[unitId];
  if (!stampede || stampede.phase === 'resolved' || !unit || !Number.isFinite(unit.health) || unit.health <= 0 || unit.transportId || unit.airBase || unit.owner !== CRISIS_FORCE_OWNER || (stampede.pillagesThisTurn ?? 0) >= 2) return state;
  const key = hexKey(unit.position);
  const tile = state.map.tiles[key];
  if (!tile || tile.owner !== targetCivId || tile.improvement === 'none' || tile.improvementTurnsLeft !== 0 || stampede.pillagedTileKeys.includes(key)) return state;
  return {
    ...state,
    map: { ...state.map, tiles: { ...state.map.tiles, [key]: { ...tile, improvement: 'none', improvementTurnsLeft: 0 } } },
    stampedes: {
      ...state.stampedes,
      [targetCivId]: {
        ...stampede,
        pillagedTileKeys: [...stampede.pillagedTileKeys, key],
        pillagesThisTurn: (stampede.pillagesThisTurn ?? 0) + 1,
      },
    },
  };
}

function removeStampedeForce(state: GameState, forceId: string): GameState {
  const crisisForces = { ...state.crisisForces };
  delete crisisForces[forceId];
  return normalizeCrisisForces({ ...state, crisisForces });
}

/** The warning-to-active boundary intentionally consumes no herd movement. */
export function processStampedeTurn(
  state: GameState,
  targetCivId: string,
  movementPort: MovementCommandPort = fallbackMovementCommandPort,
): GameState {
  const stateWithInsight = processHerdingInsight(state, targetCivId);
  const stampede = stateWithInsight.stampedes?.[targetCivId];
  if (!stampede) return stateWithInsight;
  if (stampede.phase === 'warning') {
    const activated = {
      ...stateWithInsight,
      stampedes: { ...stateWithInsight.stampedes, [targetCivId]: { ...stampede, phase: 'active' as const, activeTurns: 0 } },
    };
    // The warning lasts exactly one target turn; the following target turn immediately
    // begins its first ordered herd pass rather than adding an accidental extra delay.
    return processStampedeTurn(activated, targetCivId, movementPort);
  }
  if (stampede.phase !== 'active' || !stampede.forceId) return stateWithInsight;
  let next = stateWithInsight;
  const force = next.crisisForces?.[stampede.forceId];
  if (!force) return next;
  if (!force.unitIds.some(unitId => (next.units[unitId]?.health ?? 0) > 0)) {
    return removeStampedeForce(resolveStampedeOutcome(next, targetCivId, 'defeated'), force.id);
  }
  next = {
    ...next,
    stampedes: { ...next.stampedes, [targetCivId]: { ...stampede, pillagesThisTurn: 0 } },
  };
  for (const unitId of [...force.unitIds].sort()) {
    next = commitHerdRouteForTurn(next, force.id, unitId);
    for (const step of next.crisisForces?.[force.id]?.herdRoutes?.[unitId]?.steps ?? []) {
      const herd = next.units[unitId];
      const blocker = herd && Object.values(next.units).find(candidate => candidate.id !== unitId
        && candidate.health > 0 && !candidate.transportId && !candidate.airBase && hexKey(candidate.position) === hexKey(step));
      if (herd && blocker && isHostileOwnerTo(next, herd.owner, blocker.owner)) {
        // attack-contract-exempt: world-actor: a crisis herd tramples whatever hostile unit blocks its ordered route
        const combat = resolveCombat(
          herd,
          blocker,
          next.map,
          deterministicCombatSeed(next.gameId, next.turn, herd.id, blocker.id),
          undefined,
          resolveCivilizationEra(requireMajorCiv(next.civilizations, targetCivId, 'processStampedeTurn').techState.completed),
          next,
        );
        const applied = applyCombatOutcomeToState(next, combat, deterministicCombatSeed(next.gameId, next.turn, herd.id, blocker.id));
        next = applied.state;
        if (applied.defenderDefeated && UNIT_CLASS_BY_TYPE[blocker.type].includes('civilian')) {
          const current = next.stampedes?.[targetCivId];
          if (current) next = {
            ...next,
            stampedes: { ...next.stampedes, [targetCivId]: { ...current, civilianDeaths: current.civilianDeaths + 1 } },
          };
        }
        if (!next.units[unitId] || next.units[blocker.id]) break;
      }
      const moved = movementPort.dispatchMove(next, { actor: { kind: 'world' }, unitId, to: step });
      if (!moved.ok) break;
      next = moved.state;
      next = applyStampedePillage(next, targetCivId, unitId);
      if (moved.stopReason) break;
    }
  }
  const currentStampede = next.stampedes?.[targetCivId] ?? stampede;
  const activeTurns = currentStampede.activeTurns + 1;
  if (activeTurns < 6) {
    return { ...next, stampedes: { ...next.stampedes, [targetCivId]: { ...currentStampede, activeTurns } } };
  }
  const outcome = currentStampede.cityDamage === 0 && currentStampede.civilianDeaths === 0 && currentStampede.pillagedTileKeys.length <= 2
    ? 'contained'
    : 'survived';
  const withoutHerds = {
    ...removeUnits(next, force.unitIds, { reason: 'eliminated' }).state,
    stampedes: { ...next.stampedes, [targetCivId]: { ...currentStampede, activeTurns } },
  };
  return removeStampedeForce(resolveStampedeOutcome(withoutHerds, targetCivId, outcome), force.id);
}
