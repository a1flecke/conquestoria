/**
 * What a based aircraft, a paratrooper and an air-assault party can do this turn (split out of `ai-tactics.ts`, #2307).
 * Scores are PTE (`ai-value-model.ts`).
 */
import type { HexCoord, Unit } from '@/core/types';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { getAirAssaultLaunchState, getAirAssaultTargets, getParadropTargets } from '@/systems/airborne-system';
import { getKnownHostileAirDefenseThreat } from '@/systems/air-defense-system';
import {
  getAirBaseRoster, getAirStrikeDenial, getLegalAirMissionTargets, getLegalRebaseDestinations, getObservedAirStrikeUnit,
  predictAirStrikeCityDamage,
} from '@/systems/air-operations-system';
import { AIR_RECOVERY_PER_ROUND, getAirBaseSupport, getAirMissionDenial, getAirReadinessStatus } from '@/systems/air-readiness';
import { getVisibility } from '@/systems/fog-of-war';
import { requireIndex } from '@/systems/record-entry';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { airCoverRebaseDestination, defendRebaseDestination, observedInterceptThreat } from './ai-air-cover';
import { isAIHostileOwner } from './ai-hostility';
import { getKnownPerceivedUnits } from './ai-operational-routing';
import { buildMajorCivPerceivedUnits } from './ai-perception';
import { hasArmorWithin, seenHostileUnits } from './ai-seen-hostiles';
import type { AITacticalContext } from './ai-tactics-prediction';
import { ranked, targetPosition, worthOf, type RankedAITacticalAction } from './ai-tactics-ranking';
import { PTE } from './ai-value-model';

/** A strike is worth part of what it hits, and never as much as covering what enemy bombers can reach (#1934). */
const strikeValue = (context: AITacticalContext, target: Unit): number =>
  Math.min(PTE.airCoverRebase - 1, PTE.airStrike + worthOf(context, target) * 0.4);

const dropNearness = (distance: number): number => Math.max(0, PTE.dropNearTiles - distance) * PTE.dropPerTile;

export function rankAirStrikes(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  const operation = UNIT_DEFINITIONS[unit.type].airOperation;
  if (context.allowOffensiveActions === false || !operation?.missions.includes('strike') || !unit.airBase || unit.hasActed) return [];
  // #884: the same readiness gate the player's target list and the executor use (own unit only).
  if (getAirMissionDenial(context.state, unit.id, 'strike')) return [];
  const observedUnits = Object.values(context.state.units)
    .filter(target => mapDistance(context.state.map, unit.position, target.position) <= operation.operationalRange)
    .map(target => getObservedAirStrikeUnit(context.state, unit, target))
    .filter((target): target is Unit => target !== undefined)
    .sort((left, right) => UNIT_DEFINITIONS[right.type].productionCost - UNIT_DEFINITIONS[left.type].productionCost || left.id.localeCompare(right.id));
  const canStrike = (position: HexCoord) => getAirStrikeDenial(context.state, unit.id, position) === null;
  const unitTargets = observedUnits
    .filter(target => canStrike(target.position))
    .map(target => ranked({ kind: 'air-strike', unitId: unit.id, target: { ...target.position } }, strikeValue(context, target)));

  const unitCoordKeys = new Set(observedUnits.map(target => hexKey(target.position)));
  const actorVisibility = context.state.civilizations[context.actorId]?.visibility;
  const cityTargets = Object.values(context.state.cities)
    .filter(city =>
      city.owner !== context.actorId
      && Boolean(context.state.civilizations[city.owner])
      && isAIHostileOwner(context.state, context.actorId, city.owner)
      && mapDistance(context.state.map, unit.position, city.position) <= operation.operationalRange
      && getVisibility(actorVisibility, city.position) === 'visible'
      && !unitCoordKeys.has(hexKey(city.position))
      && canStrike(city.position))
    .map(city => ({ city, predicted: predictAirStrikeCityDamage(context.state, unit, city) }))
    .filter(entry => entry.predicted.hpLost > 0)
    .sort((left, right) => right.predicted.hpLost - left.predicted.hpLost || left.city.id.localeCompare(right.city.id))
    .map(({ city, predicted }) => {
      const planBonus = context.plan.target.kind === 'city' && context.plan.target.id === city.id ? PTE.planTarget : 0;
      return ranked(
        { kind: 'air-strike', unitId: unit.id, target: { ...city.position } },
        PTE.bombard + predicted.hpLost * PTE.bombardPerHp + planBonus,
      );
    });

  return [...unitTargets, ...cityTargets];
}

export function rankAirSupport(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  const operation = UNIT_DEFINITIONS[unit.type].airOperation;
  if (!operation || !unit.airBase || unit.hasActed) return [];
  const actions: RankedAITacticalAction[] = [];
  // #884: a non-ready wing recovers by idling at a supporting base. A spent aircraft stays on the
  // ground; a worn one only answers a real threat. If its base cannot restore it (damaged airfield,
  // depleted carrier) and a fully-supporting base is in ferry range, it rebases instead.
  const readiness = getAirReadinessStatus(unit);
  if (readiness !== 'ready' && getAirBaseSupport(context.state, unit).recoveryPerRound < AIR_RECOVERY_PER_ROUND) {
    const better = getLegalRebaseDestinations(context.state, unit.id)
      .find(base => getAirBaseSupport(context.state, { owner: unit.owner, airBase: base }).recoveryPerRound >= AIR_RECOVERY_PER_ROUND);
    if (better) return [ranked({ kind: 'air-rebase', unitId: unit.id, base: better }, PTE.recoverWing)];
  }
  if (readiness === 'spent') return [];
  if (readiness === 'ready' && operation.missions.includes('recon')) {
    const target = targetPosition(context.plan);
    if (mapDistance(context.state.map, unit.position, target) <= operation.operationalRange) {
      actions.push(ranked({ kind: 'air-recon', unitId: unit.id, target }, PTE.recon));
    }
  }
  if (operation.missions.includes('intercept')) {
    const threat = observedInterceptThreat(context, unit.position, operation.operationalRange);
    if (threat === 'strike-aircraft') actions.push(ranked({ kind: 'air-intercept', unitId: unit.id }, PTE.airCover));
    else if (threat === 'unit') actions.push(ranked({ kind: 'air-intercept', unitId: unit.id }, PTE.intercept));
    const cover = threat !== 'strike-aircraft' && readiness === 'ready'
      ? airCoverRebaseDestination(context, unit, operation.operationalRange)
      : undefined;
    if (cover) actions.push(ranked({ kind: 'air-rebase', unitId: unit.id, base: cover }, PTE.airCoverRebase));
  }
  const destination = context.plan.objective === 'defend' && readiness === 'ready'
    ? defendRebaseDestination(context, unit, targetPosition(context.plan))
    : undefined;
  if (destination) actions.push(ranked({ kind: 'air-rebase', unitId: unit.id, base: destination }, PTE.defensiveRebase));
  return actions;
}

export function rankParadrop(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  if (!UNIT_DEFINITIONS[unit.type].paradrop || unit.hasActed) return [];
  const targets = getParadropTargets(context.state, unit.id);
  return targets.map(destination => {
    const threat = getKnownHostileAirDefenseThreat(context.state, unit, destination, context.actorId);
    const objectiveDistance = mapDistance(context.state.map, destination, targetPosition(context.plan));
    // A drop is a way to move: worth a march, more near the plan's target and less under known flak, so an isolated
    // drop never outranks an ordinary advance.
    const riskDiscount = threat.flatDefenseModifier * PTE.flakPerPoint;
    const objectiveBonus = dropNearness(objectiveDistance);
    return ranked({ kind: 'paradrop', unitId: unit.id, destination }, Math.max(0, PTE.drop + objectiveBonus - riskDiscount));
  });
  // No canParadrop re-check here (unlike rankCapture's pattern this was
  // originally modeled on): getParadropTargets IS canParadrop's own source
  // of truth for every one of these tiles (canParadrop's cross-check calls
  // this exact function), so re-validating each candidate individually is
  // a provable no-op -- confirmed by the "parity with canParadrop" test --
  // that costs O(targets) extra full target-list rebuilds (each an
  // O(units in game) occupancy scan) in this AI hot path, called every
  // turn per eligible unit per AI civ. canParadrop itself still exists and
  // still guards the single-tile player/executor call sites.
}

export function rankAirAssault(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  if (!UNIT_DEFINITIONS[unit.type].airAssaultPassengerEligible || unit.hasActed) return [];
  const launchState = getAirAssaultLaunchState(context.state, unit.id);
  if (!launchState.ok) return [];
  const targets = getAirAssaultTargets(context.state, unit.id);
  if (targets.length === 0) return [];

  // Opportunity-cost discount: Paradrop has no equivalent because a
  // Paratrooper's only job is the drop. This spends a real combat piece's
  // turn, so discount when it's the base's only available helicopter and
  // a known hostile armor unit sits within its own operational range
  // (i.e. something it could otherwise strike, or that threatens the
  // launch city it's defending by sitting there).
  const helicopter = requireIndex(context.state.units, launchState.helicopterId);
  const helicopterDef = UNIT_DEFINITIONS[helicopter.type];
  const roster = getAirBaseRoster(context.state, helicopter.airBase!);
  const isOnlyHelicopter = roster.filter(candidate => UNIT_DEFINITIONS[candidate.type].airAssault !== undefined).length <= 1;
  const range = helicopterDef.airOperation!.operationalRange;
  const nearbyKnownArmorThreat = isOnlyHelicopter
    && hasArmorWithin(context.state.map, seenHostileUnits(context.state, context.actorId), helicopter.position, range);
  const opportunityCostPenalty = nearbyKnownArmorThreat ? PTE.helicopterSpent : 0;

  return targets.map(destination => {
    const threat = getKnownHostileAirDefenseThreat(context.state, unit, destination, context.actorId);
    const objectiveDistance = mapDistance(context.state.map, destination, targetPosition(context.plan));
    const riskDiscount = threat.flatDefenseModifier * PTE.flakPerPoint;
    const objectiveBonus = dropNearness(objectiveDistance);
    return ranked({ kind: 'air-assault', unitId: unit.id, destination }, Math.max(0, PTE.drop + objectiveBonus - riskDiscount - opportunityCostPenalty));
  });
  // No canAirAssault re-check here, same reasoning as rankParadrop's
  // comment above it: getAirAssaultTargets IS canAirAssault's own source
  // of truth for these tiles.
}

export function rankPatrol(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  const operation = UNIT_DEFINITIONS[unit.type].airOperation;
  if (!operation?.missions.includes('patrol') || !unit.airBase || unit.hasActed) return [];
  if (getAirReadinessStatus(unit) !== 'ready') return [];
  const legalTargets = getLegalAirMissionTargets(context.state, unit.id, 'patrol');
  if (legalTargets.length === 0) return [];
  const legalTargetKeys = new Set(legalTargets.map(hexKey));

  // Bounded candidate set, not one per legal tile -- avoids an O(legal
  // targets) scan on top of Paradrop/Air Assault's own (#543's own
  // performance lesson, explicitly re-checked per #582's review
  // instruction). Mirrors rankDestroyerEscortMoves' own
  // getKnownPerceivedUnits usage exactly -- same viewer-scoped,
  // decay-aware "remembered" pattern, not raw GameState positions.
  const remembered = getKnownPerceivedUnits(
    context.state,
    context.actorId,
    buildMajorCivPerceivedUnits,
    context.routing,
  ).find(candidate =>
    (candidate.type === 'submarine' || candidate.type === 'missile_submarine')
    && candidate.confidence !== 'rumored'
    && candidate.position !== null
    && legalTargetKeys.has(hexKey(candidate.position)));

  const candidateCenters = [remembered?.position, unit.position]
    .filter((coord): coord is HexCoord => coord != null && legalTargetKeys.has(hexKey(coord)));
  const uniqueCenters = [...new Map(candidateCenters.map(c => [hexKey(c), c])).values()];

  return uniqueCenters.map(center => {
    const objectiveDistance = mapDistance(context.state.map, center, targetPosition(context.plan));
    const objectiveBonus = dropNearness(objectiveDistance);
    const submarineBonus = remembered && hexKey(center) === hexKey(remembered.position!) ? PTE.submarineContact : 0;
    return ranked({ kind: 'patrol', unitId: unit.id, center }, PTE.patrol + objectiveBonus + submarineBonus);
  });
}
