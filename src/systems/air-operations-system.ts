import type { Result } from '@/kernel/result';
import { requireIndex } from '@/kernel/record-entry';
import { getPromotionCityDamageMultiplier } from '@/systems/unit-promotions';
import type { EventBus } from '@/kernel/event-bus';
import type { AirBaseRef, AirMission, City, CombatResult, GameEvents, GameState, HexCoord, Unit, UnitType } from '@/core/types';
import { mapHexesInRange, hexKey } from '@/kernel/hex-utils';
import { buildCombatSpyIdentifications, getVisibility, projectUnitForPlayer } from '@/domain/visibility';
import { getCitySiegeRoleMultiplier, UNIT_DEFINITIONS } from '@/domain/roster';
import { deterministicCombatSeed, resolveCombat } from './combat-system';
import { buildCombatContextForDefender, buildObservedCombatContext } from './combat-context';
import { isHostileOwnerTo, resolveChallengeForCiv, withCity, withUnit } from '@/domain/civs';
import { applyCombatOutcomeToState } from './combat-reward-system';
import { appendLegendaryWonderMilitaryFacts, claimTacticalFirstOwnerTurnInterception } from '@/domain/wonders';
import { applyCitySiegeOutcome, getCityGarrisonUnit, getBombardmentGarrisonMitigation, MINOR_CIV_SIEGE_OWNER, getRemainingBombardmentCap, recordBombardment, resolveCitySiegeDamage, resolveCitySiegeOwner, type CitySiegeResult } from './city-siege-system';
import { estimateCombatEraForViewer, resolveCombatEra } from '@/domain/research';
import { recordCampPressureFromAirStrike } from './barbarian-pressure';
import { isWithinTacticalSamCoverage } from './air-defense-system';
import {
  getAirBaseCapacity,
  getAirBaseKind,
  getAirBaseRoster,
  getLegalRebaseDestinations,
  resolveAirBaseLoss,
  getAirBasePosition,
  isCompatibleBase,
  isSameAirBase,
  airDistance,
} from './air-base-loss';
export { getAirBaseCapacity, getAirBaseKind, getAirBaseRoster, getLegalRebaseDestinations, resolveAirBaseLoss };
import { getAirBaseSupport, getAirMissionDenial, getAirReadinessCombatPenalty, withAirStrain } from './air-readiness';
import type { AirBaseFailureReason, AirOperationFailureReason, AirStrikeFailureReason } from './air-mission-failure';

export { AIR_MISSION_FAILURE_MESSAGES } from './air-mission-failure';
export type {
  AirBaseFailureReason,
  AirMissionFailureReason,
  AirOperationFailureReason,
  AirStrikeFailureReason,
} from './air-mission-failure';

export type AirOperationResult = Result<{ state: GameState }, AirOperationFailureReason, { state: GameState }>;

export type AirStrikeResult = Result<{ state: GameState; interception?: { interceptorId: string; result: CombatResult }; targetResult?: CombatResult; cityResult?: { cityId: string; result: CitySiegeResult }; spyIdentification?: GameEvents['combat:spy-identified'] }, AirStrikeFailureReason, { state: GameState }>;

export type AirBaseCheck = Result<{ base: Extract<AirBaseRef, { kind: 'city' }> }, AirBaseFailureReason>;

/**
 * May a new aircraft of `type` be based at `cityId`? `replacingUnitId` names an aircraft that becomes the new one
 * (an in-place upgrade): it already holds a slot, so it is not counted against the capacity.
 */
export function canCompleteAirUnitProduction(
  state: GameState,
  cityId: string,
  type: UnitType,
  replacingUnitId?: string,
): AirBaseCheck {
  const definition = UNIT_DEFINITIONS[type].airOperation;
  if (!definition) return { ok: false, reason: 'not-based-aircraft' };
  const city = state.cities[cityId];
  if (!city) return { ok: false, reason: 'base-missing' };
  const base: Extract<AirBaseRef, { kind: 'city' }> = { kind: 'city', cityId };
  if (!isCompatibleBase(state, { type } as Unit, base)) return { ok: false, reason: 'incompatible-base' };
  const occupied = getAirBaseRoster(state, base).filter(unit => unit.id !== replacingUnitId).length;
  if (occupied >= getAirBaseCapacity(state, base)) return { ok: false, reason: 'base-full' };
  return { ok: true, base };
}

export function baseNewAirUnit(state: GameState, cityId: string, unit: Unit): AirOperationResult {
  // `unit` may already be in `state` (an upgrade); its own slot is then not a competitor.
  const check = canCompleteAirUnitProduction(state, cityId, unit.type, unit.id);
  if (!check.ok) return { ok: false, state, reason: check.reason };
  const city = requireIndex(state.cities, cityId);
  if (city.owner !== unit.owner) return { ok: false, state, reason: 'incompatible-base' };
  return {
    ok: true,
    state: withUnit(state, { ...unit, airBase: check.base, position: { ...city.position } }),
  };
}

export function rebaseAircraft(state: GameState, unitId: string, destination: AirBaseRef): AirOperationResult {
  const unit = state.units[unitId];
  if (!unit) return { ok: false, state, reason: 'missing-unit' };
  if (!unit.airBase || !UNIT_DEFINITIONS[unit.type].airOperation) return { ok: false, state, reason: 'not-based-aircraft' };
  if (unit.hasActed) return { ok: false, state, reason: 'already-acted' };
  if (!getLegalRebaseDestinations(state, unitId).some(base => isSameAirBase(base, destination))) {
    return { ok: false, state, reason: 'invalid-destination' };
  }
  const position = getAirBasePosition(state, destination)!;
  return {
    ok: true,
    state: withUnit(state, { ...unit, airBase: destination, position: { ...position }, movementPointsLeft: 0, hasMoved: true, hasActed: true, airMission: undefined }),
  };
}

/** Only a live fighter at a compatible base it still owns can take the stance. */
export function resolveInterceptStance(
  state: GameState,
  unitId: string,
): Result<{ unit: Unit }, Extract<AirOperationFailureReason, 'ineligible-interceptor' | 'already-acted'>> {
  const unit = state.units[unitId];
  const definition = unit && UNIT_DEFINITIONS[unit.type].airOperation;
  if (!unit || !definition?.missions.includes('intercept') || !unit.airBase || unit.transportId
    || !Number.isFinite(unit.health) || unit.health <= 0
    || getAirBaseSupport(state, unit).reason === 'no-base' || !isCompatibleBase(state, unit, unit.airBase)) {
    return { ok: false, reason: 'ineligible-interceptor' };
  }
  if (unit.hasActed) return { ok: false, reason: 'already-acted' };
  return { ok: true, unit };
}

export function startIntercept(state: GameState, unitId: string): AirOperationResult {
  const resolved = resolveInterceptStance(state, unitId);
  if (!resolved.ok) return { ...resolved, state };
  return {
    ok: true,
    state: withUnit(state, { ...resolved.unit, airMission: 'intercept', movementPointsLeft: 0, hasMoved: true, hasActed: true }),
  };
}

export function getInterceptCoverage(state: GameState, unitId: string): HexCoord[] {
  const unit = state.units[unitId];
  const definition = unit && UNIT_DEFINITIONS[unit.type].airOperation;
  if (!unit || !unit.airBase || (unit.hasActed && unit.airMission !== 'intercept') || !definition?.missions.includes('intercept')) return [];
  return mapHexesInRange(state.map, unit.position, definition.operationalRange);
}

/**
 * Could `unit` ever intercept `incoming` over `target`? Capability only — hostile, based, interceptor-
 * capable, in range. Whether it is actually on an intercept stance, or already spent its interception
 * this turn, is private to its owner and is `selectInterceptor`'s extra condition, not this one's.
 * The strike forecast (#1213) uses this alone, so it can only ever reason about what is public.
 */
export function canInterceptIncomingStrike(state: GameState, unit: Unit, incoming: Unit, target: { q: number; r: number }): boolean {
  const definition = UNIT_DEFINITIONS[unit.type].airOperation;
  return isHostileOwnerTo(state, unit.owner, incoming.owner)
    && unit.airBase !== undefined
    && definition?.missions.includes('intercept') === true
    && airDistance(state, unit.position, target) <= definition.operationalRange;
}

/** The interception order: strongest effective interception strength, then health, then id. */
export function pickStrongestInterceptor(candidates: readonly Unit[]): Unit | undefined {
  return [...candidates].sort((left, right) => {
    const leftStrength = getInterceptionStrength(left);
    const rightStrength = getInterceptionStrength(right);
    return rightStrength - leftStrength || right.health - left.health || left.id.localeCompare(right.id);
  })[0];
}

export function selectInterceptor(state: GameState, incoming: Unit, target: { q: number; r: number }): Unit | undefined {
  return pickStrongestInterceptor(Object.values(state.units)
    .filter(unit => canInterceptIncomingStrike(state, unit, incoming, target)
      && unit.airMission === 'intercept'
      && (unit.interceptedTurn === undefined || unit.interceptedTurn !== state.turn)));
}

/** Raw damage an air strike deals a city: strength x health x readiness x siege role (the one formula). */
function getAirStrikeCityRawDamage(striker: Unit): number {
  const safeHealth = Number.isFinite(striker.health) ? Math.max(0, striker.health) : 0;
  return Math.max(1, Math.round(UNIT_DEFINITIONS[striker.type].strength * safeHealth / 100
    * getAirReadinessCombatPenalty(striker).multiplier * getCitySiegeRoleMultiplier(striker.type)
    * getPromotionCityDamageMultiplier(striker)));
}

function getInterceptionStrength(unit: Unit): number {
  const definition = UNIT_DEFINITIONS[unit.type];
  const multiplier = definition.airOperation?.interceptionStrengthMultiplier ?? 1;
  const safeHealth = Number.isFinite(unit.health) ? Math.max(0, unit.health) : 0;
  return definition.strength * safeHealth / 100 * multiplier;
}

function isEliminatedCiv(state: Partial<Pick<GameState, 'civilizations'>>, civId: string): boolean {
  return Boolean(state.civilizations?.[civId]?.isEliminated);
}

export function getLegalAirMissionTargets(state: GameState, unitId: string, mission: Extract<AirMission, 'recon' | 'strike' | 'patrol'>): HexCoord[] {
  const unit = state.units[unitId];
  const definition = unit && UNIT_DEFINITIONS[unit.type].airOperation;
  if (!unit
    || !Number.isFinite(unit.health)
    || unit.health <= 0
    || isEliminatedCiv(state, unit.owner)
    || !definition?.missions.includes(mission)
    || !unit.airBase
    || unit.hasActed) return [];
  if (mission === 'strike') {
    // #884: readiness is one gate; the UI shows its typed denial, so an empty list is never unexplained.
    if (getAirMissionDenial(state, unitId, 'strike')) return [];
    const positions = new Map<string, HexCoord>();
    for (const candidate of [...Object.values(state.units), ...Object.values(state.cities)]) {
      if (airDistance(state, unit.position, candidate.position) > definition.operationalRange) continue;
      if ('type' in candidate ? getObservedAirStrikeUnit(state, unit, candidate) : isVisibleHostileTarget(state, unit, candidate)) {
        positions.set(hexKey(candidate.position), { ...candidate.position });
      }
    }
    return [...positions.values()].filter(position => getAirStrikeDenial(state, unitId, position) === null);
  }
  return mapHexesInRange(state.map, unit.position, definition.operationalRange);
}

export function resolveReconMission(state: GameState, unitId: string, center: HexCoord): AirOperationResult {
  const unit = state.units[unitId];
  if (!unit) return { ok: false, state, reason: 'missing-unit' };
  if (unit.hasActed) return { ok: false, state, reason: 'already-acted' };
  if (!getLegalAirMissionTargets(state, unitId, 'recon')
    .some(target => target.q === center.q && target.r === center.r)) {
    return { ok: false, state, reason: 'invalid-recon-target' };
  }
  return {
    ok: true,
    state: {
      ...withUnit(state, withAirStrain({ ...unit, movementPointsLeft: 0, hasMoved: true, hasActed: true }, 'recon')),
      reconReveals: [
        ...(state.reconReveals ?? []).filter(reveal => reveal.expiresAtTurn >= state.turn),
        { ownerCivId: unit.owner, center: { ...center }, range: 3, expiresAtTurn: state.turn },
      ],
    },
  };
}

export function resolvePatrolMission(state: GameState, unitId: string, center: HexCoord): AirOperationResult {
  const unit = state.units[unitId];
  if (!unit) return { ok: false, state, reason: 'missing-unit' };
  if (unit.hasActed) return { ok: false, state, reason: 'already-acted' };
  if (!getLegalAirMissionTargets(state, unitId, 'patrol')
    .some(target => target.q === center.q && target.r === center.r)) {
    return { ok: false, state, reason: 'invalid-patrol-target' };
  }
  const range = 6;
  return {
    ok: true,
    state: {
      ...withUnit(state, withAirStrain({ ...unit, movementPointsLeft: 0, hasMoved: true, hasActed: true }, 'patrol')),
      reconReveals: [
        ...(state.reconReveals ?? []).filter(reveal => reveal.expiresAtTurn >= state.turn),
        { ownerCivId: unit.owner, center: { ...center }, range, expiresAtTurn: state.turn },
      ],
      patrolReveals: [
        ...(state.patrolReveals ?? []).filter(reveal => reveal.expiresAtTurn >= state.turn),
        { ownerCivId: unit.owner, center: { ...center }, range, expiresAtTurn: state.turn },
      ],
    },
  };
}

function applyAirCombatResult(state: GameState, result: CombatResult, seed: number, bus?: EventBus): GameState {
  return applyCombatOutcomeToState(state, result, seed, bus).state;
}

function isVisibleHostileTarget(state: GameState, striker: Unit, candidate: Unit | City): boolean {
  const visibility = state.civilizations[striker.owner]?.visibility;
  if (visibility && getVisibility(visibility, candidate.position) !== 'visible') return false;
  return isHostileOwnerTo(state, striker.owner, candidate.owner);
}

export function getObservedAirStrikeUnit(state: GameState, striker: Unit, candidate: Unit): Unit | undefined {
  if (
    candidate.airBase
    || candidate.transportId
    || (typeof candidate.health === 'number' && (!Number.isFinite(candidate.health) || candidate.health <= 0))
    || !isVisibleHostileTarget(state, striker, candidate)
  ) return undefined;
  return projectUnitForPlayer(candidate, state, striker.owner);
}

/** A hostile observable city takes precedence, then the first eligible unit in the stack. */
export function resolveAirStrikeTarget(state: GameState, striker: Unit, target: HexCoord): { city?: City; unit?: Unit } {
  const atTarget = (candidate: City | Unit) => candidate.position.q === target.q && candidate.position.r === target.r;
  const city = Object.values(state.cities).find(candidate => atTarget(candidate) && isVisibleHostileTarget(state, striker, candidate));
  if (city) return { city };
  for (const candidate of Object.values(state.units).sort((a, b) => a.id.localeCompare(b.id))) {
    if (!atTarget(candidate)) continue;
    const unit = getObservedAirStrikeUnit(state, striker, candidate);
    if (unit) return { unit };
  }
  return {};
}

/**
 * The one eligibility source for an air strike (#1223): the executor (`resolveAirStrike`) and the #1213 forecast
 * preflight both ask it, so a strike the player is shown is a strike the executor will accept, and the two can only
 * ever explain a refusal in the same words. `null` means legal. Viewer-blind by design: it reads the striker's own
 * visibility the same way `getLegalAirMissionTargets` does, and an unseen hostile unit is refused exactly like an
 * empty hex.
 */
export function getAirStrikeDenial(state: GameState, unitId: string, target: HexCoord): AirStrikeFailureReason | null {
  const striker = state.units[unitId];
  const definition = striker && UNIT_DEFINITIONS[striker.type].airOperation;
  if (
    !striker
    || !Number.isFinite(striker.health)
    || striker.health <= 0
    || isEliminatedCiv(state, striker.owner)
    || !definition?.missions.includes('strike')
    || !striker.airBase
  ) return 'ineligible-strike';
  if (striker.hasActed) return 'already-acted';
  const readinessDenial = getAirMissionDenial(state, unitId, 'strike');
  if (readinessDenial) return readinessDenial.reason;
  if (airDistance(state, striker.position, target) > definition.operationalRange) return 'out-of-range';
  const { city, unit } = resolveAirStrikeTarget(state, striker, target);
  if (!unit && !city) return 'invalid-strike-target';
  if (city && getRemainingBombardmentCap(city, state.turn) <= 0) return 'city-bombardment-exhausted';
  return null;
}

/** Scratch lookahead models the unopposed branch. Only real missions resolve private interception orders. */
export function resolveAirStrike(
  state: GameState, unitId: string, target: HexCoord, delivery?: EventBus | 'predict-unintercepted',
): AirStrikeResult {
  const denial = getAirStrikeDenial(state, unitId, target);
  if (denial) return { ok: false, state, reason: denial };
  const predicting = delivery === 'predict-unintercepted';
  const bus = predicting ? undefined : delivery;
  const striker = requireIndex(state.units, unitId);
  const { city: targetCity, unit: targetUnit } = resolveAirStrikeTarget(state, striker, target);
  let nextState = state;
  const interceptor = predicting ? undefined : selectInterceptor(state, striker, target);
  let interception: { interceptorId: string; result: CombatResult } | undefined;
  if (interceptor) {
    const tacticalClaim = claimTacticalFirstOwnerTurnInterception(
      nextState,
      interceptor.owner,
      isWithinTacticalSamCoverage(nextState, interceptor.owner, interceptor.position),
    );
    nextState = tacticalClaim.state;
    // attack-contract-exempt: air-mission: interception is part of the air-mission contract (getLegalAirMissionTargets / getAirMissionDenial), see #1223
    const result = resolveCombat(interceptor, striker, state.map, deterministicCombatSeed(state.gameId, state.turn, interceptor.id, striker.id), buildCombatContextForDefender(nextState, interceptor, striker, {
      isIntercepting: true,
      tacticalInterceptionMultiplier: tacticalClaim.multiplier,
    }), resolveCombatEra(state, interceptor, striker), nextState);
    nextState = applyAirCombatResult(nextState, result, deterministicCombatSeed(state.gameId, state.turn, interceptor.id, striker.id), bus);
    if (nextState.units[interceptor.id]) nextState = withUnit(nextState, withAirStrain({ ...requireIndex(nextState.units, interceptor.id), interceptedTurn: state.turn }, 'interception'));
    if (nextState.units[interceptor.id] && !nextState.units[striker.id]) {
      nextState = appendLegendaryWonderMilitaryFacts(nextState, [{
        id: `interception:${state.turn}:${interceptor.id}:${striker.id}`,
        kind: 'successful-interception',
        civId: interceptor.owner,
        interceptorId: interceptor.id,
        turn: state.turn,
      }]);
    }
    interception = { interceptorId: interceptor.id, result };
    if (!nextState.units[striker.id]) return { ok: true, state: nextState, interception };
  }
  const beforeTargetExchange = nextState;
  const currentStriker = requireIndex(nextState.units, striker.id);
  if (targetCity) {
    const currentCity = nextState.cities[targetCity.id];
    if (!currentCity) return { ok: false, state, reason: 'missing-target' };
    const ownerCiv = resolveCitySiegeOwner(nextState, currentCity.owner) ?? MINOR_CIV_SIEGE_OWNER;
    const cityResult = predicting
      ? predictAirStrikeCityDamage(nextState, currentStriker, currentCity)
      : resolveAirStrikeCitySiege(nextState, currentStriker, currentCity, ownerCiv, getCityGarrisonUnit(nextState.units, currentCity) !== undefined);
    nextState = applyCitySiegeOutcome(nextState, currentCity.id, cityResult);
    if (cityResult.hpLost > 0) {
      // #2336: aircraft, ships and guns share one per-turn cap, and any hit pauses city repair.
      nextState = withCity(nextState, { ...requireIndex(nextState.cities, currentCity.id), bombardment: recordBombardment(currentCity, state.turn, cityResult.hpLost) });
    }
    if (nextState.units[unitId]) nextState = withUnit(nextState, withAirStrain({ ...nextState.units[unitId], movementPointsLeft: 0, hasMoved: true, hasActed: true, lastCombatTurn: state.turn }, 'strike'));
    return { ok: true, state: recordCampPressureFromAirStrike(nextState, striker, target), interception, cityResult: { cityId: currentCity.id, result: cityResult } };
  }
  const currentTarget = targetUnit && (predicting ? targetUnit : nextState.units[targetUnit.id]);
  if (!currentTarget) return { ok: true, state: withUnit(nextState, withAirStrain({ ...currentStriker, movementPointsLeft: 0, hasMoved: true, hasActed: true }, 'strike')), interception };
  const context = predicting ? buildObservedCombatContext(nextState, striker.owner, currentStriker, currentTarget)
    : buildCombatContextForDefender(nextState, currentStriker, currentTarget);
  const era = predicting ? estimateCombatEraForViewer(nextState, striker.owner, currentTarget.owner)
    : resolveCombatEra(nextState, currentStriker, currentTarget);
  const seed = deterministicCombatSeed(nextState.gameId, nextState.turn, currentStriker.id, currentTarget.id);
  // attack-contract-exempt: air-mission: getAirStrikeDenial validates the strike target, see #1223
  const targetResult = resolveCombat(currentStriker, currentTarget, nextState.map, seed, context, era, nextState);
  nextState = applyAirCombatResult(nextState, targetResult, seed, bus);
  if (nextState.units[unitId]) nextState = withUnit(nextState, withAirStrain({ ...nextState.units[unitId], movementPointsLeft: 0, hasMoved: true, hasActed: true }, 'strike'));
  const identifications = bus && buildCombatSpyIdentifications(beforeTargetExchange, nextState, currentStriker, currentTarget);
  const spyIdentification = identifications?.defenderIdentified
    ? { recipientCivId: currentStriker.owner, unitType: currentTarget.type }
    : undefined;
  return {
    ok: true, state: recordCampPressureFromAirStrike(nextState, striker, target), interception, targetResult,
    ...(spyIdentification ? { spyIdentification } : {}),
  };
}

export function hasObservedAirStrikeGarrison(state: GameState, striker: Unit, city: City): boolean {
  return getCityGarrisonUnit(state.units, city, unit => !!getObservedAirStrikeUnit(state, striker, unit)) !== undefined;
}

/**
 * The one city-damage rule for an air strike: the executor and the prediction differ only in what they know about
 * the owner and the garrison. An air strike is bombardment, so it never destroys (#2336); `era` only drives the
 * destruction that `preventDestruction` rules out.
 */
function resolveAirStrikeCitySiege(
  state: GameState, striker: Unit, city: City,
  ownerCiv: Parameters<typeof resolveCitySiegeDamage>[0]['ownerCiv'], hasGarrison: boolean,
): CitySiegeResult {
  return resolveCitySiegeDamage({
    city, ownerCiv, hasGarrison,
    rawDamage: getAirStrikeCityRawDamage(striker), attackerDomain: 'air',
    preventDestruction: true, maxHpLoss: getRemainingBombardmentCap(city, state.turn),
    ignoreGarrison: true, garrisonMitigation: getBombardmentGarrisonMitigation(city, striker.owner),
    era: 1, challenge: resolveChallengeForCiv(state, city.owner),
  });
}

/** Estimate the siege without the owner's private research or unobserved garrison. */
export function predictAirStrikeCityDamage(
  state: GameState, striker: Unit, city: City, hasGarrison = hasObservedAirStrikeGarrison(state, striker, city),
): CitySiegeResult {
  const owner = resolveCitySiegeOwner(state, city.owner) ?? MINOR_CIV_SIEGE_OWNER;
  return resolveAirStrikeCitySiege(state, striker, city, { ...owner, techState: { completed: [] } }, hasGarrison);
}
