/**
 * What a based aircraft, a paratrooper and an air-assault party can do this turn (split out of `ai-tactics.ts`, #2307).
 * Scores are PTE (`ai-value-model.ts`).
 */
import { neverALoss, type AITerms } from './ai-decision-why';
import type { HexCoord } from '@/kernel/hex';
import type { Unit } from '@/domain/units';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { getAirAssaultLaunchState, getAirAssaultTargets, getParadropTargets } from '@/systems/airborne-system';
import { getKnownHostileAirDefenseThreat } from '@/systems/air-defense-system';
import {
  getAirBaseRoster, getAirStrikeDenial, getLegalAirMissionTargets, getLegalRebaseDestinations, getObservedAirStrikeUnit,
  predictAirStrikeCityDamage, resolveInterceptStance,
} from '@/systems/air-operations-system';
import { AIR_RECOVERY_PER_ROUND, getAirBaseSupport, getAirMissionDenial, getAirReadinessStatus } from '@/domain/units';
import { getVisibility } from '@/domain/visibility';
import { requireIndex } from '@/kernel/record-entry';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { airCoverRebaseDestination, defendRebaseDestination, observedInterceptThreat } from './ai-air-cover';
import { isAIHostileOwner } from './ai-hostility';
import { getKnownPerceivedUnits } from './ai-operational-routing';
import { buildMajorCivPerceivedUnits } from './ai-perception';
import { hasArmorWithin, seenHostileUnits } from './ai-seen-hostiles';
import type { AITacticalAction, AITacticalContext } from './ai-tactics-prediction';
import { ranked, targetPosition, worthOf, type RankedAITacticalAction } from './ai-tactics-ranking';
import { PTE } from './ai-value-model';

/** A strike is worth part of what it hits, and never as much as covering what enemy bombers can reach (#1934). */
const strikeValue = (context: AITacticalContext, target: Unit): AITerms => ({
  'a strike nothing on the ground answers': PTE.airStrike,
  'the target hit': Math.min(PTE.airCoverRebase - 1 - PTE.airStrike, worthOf(context, target) * 0.4),
});

const isAtWarWithMajorCiv = ({ state, actorId }: AITacticalContext): boolean =>
  (state.civilizations[actorId]?.diplomacy.atWarWith ?? []).some(id => state.civilizations[id] !== undefined);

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
        { 'shelling a city': PTE.bombard, 'the damage done': predicted.hpLost * PTE.bombardPerHp, 'the plan wants it taken': planBonus },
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
    if (better) return [ranked({ kind: 'air-rebase', unitId: unit.id, base: better }, { 'a base that can repair it': PTE.recoverWing })];
  }
  if (readiness === 'spent') return [];
  if (readiness === 'ready' && operation.missions.includes('recon')) {
    const target = targetPosition(context.plan);
    if (mapDistance(context.state.map, unit.position, target) <= operation.operationalRange) {
      actions.push(ranked({ kind: 'air-recon', unitId: unit.id, target }, { 'a look at the target': PTE.recon }));
    }
  }
  if (operation.missions.includes('intercept')) {
    const threat = observedInterceptThreat(context, unit.position, operation.operationalRange);
    if (resolveInterceptStance(context.state, unit.id).ok) {
      if (threat === 'strike-aircraft') actions.push(ranked({ kind: 'air-intercept', unitId: unit.id }, { 'bombers kept off': PTE.airCover }));
      else if (threat === 'unit') actions.push(ranked({ kind: 'air-intercept', unitId: unit.id }, { 'the sky watched': PTE.intercept }));
      // A bomber's airfield is hardly ever in view, so a rested wing at war stands guard whenever it has nothing better to
      // do: only the war is known, not who is coming. The stance pauses recovery, so a strained wing rests first (#2310).
      else if (!unit.airStrain && isAtWarWithMajorCiv(context)) {
        actions.push(ranked({ kind: 'air-intercept', unitId: unit.id }, { 'on guard while the war lasts': PTE.warGuard }));
      }
    }
    const cover = threat !== 'strike-aircraft' && readiness === 'ready'
      ? airCoverRebaseDestination(context, unit, operation.operationalRange)
      : undefined;
    if (cover) actions.push(ranked({ kind: 'air-rebase', unitId: unit.id, base: cover }, { 'a base to keep bombers off from': PTE.airCoverRebase }));
  }
  const destination = context.plan.objective === 'defend' && readiness === 'ready'
    ? defendRebaseDestination(context, unit, targetPosition(context.plan))
    : undefined;
  if (destination) actions.push(ranked({ kind: 'air-rebase', unitId: unit.id, base: destination }, { 'a base nearer to the city it defends': PTE.defensiveRebase }));
  return actions;
}

/** A tile where a soldier can be set down this turn, and what the flight costs, in PTE. */
export interface AirLanding {
  readonly hex: HexCoord;
  readonly action: Extract<AITacticalAction, { kind: 'paradrop' | 'air-assault' }>;
  readonly cost: number;
}

/**
 * What it costs, in PTE, to spend a helicopter's turn on lifting a unit. Paradrop has no equivalent because a
 * Paratrooper's only job is the drop. It is a price only for the base's last helicopter, while a known hostile armor
 * unit sits within its own operational range (something it could otherwise strike, or that threatens the launch city).
 */
function liftCost({ state, actorId }: Pick<AITacticalContext, 'state' | 'actorId'>, helicopterId: string): number {
  const helicopter = requireIndex(state.units, helicopterId);
  const isOnlyHelicopter = getAirBaseRoster(state, helicopter.airBase!)
    .filter(candidate => UNIT_DEFINITIONS[candidate.type].airAssault !== undefined).length <= 1;
  const range = UNIT_DEFINITIONS[helicopter.type].airOperation!.operationalRange;
  return isOnlyHelicopter && hasArmorWithin(state.map, seenHostileUnits(state, actorId), helicopter.position, range)
    ? PTE.helicopterSpent : 0;
}

/**
 * Where `unit` can land from the air this turn: by parachute, or in a helicopter. The two target lists are what
 * `canParadrop` and `canAirAssault` themselves ask, so no tile is checked a second time: that costs a scan of every
 * unit in the game for each tile.
 */
export function airLandings(context: Pick<AITacticalContext, 'state' | 'actorId'>, unit: Unit): AirLanding[] {
  const { state, actorId } = context;
  const flak = (hex: HexCoord): number => getKnownHostileAirDefenseThreat(state, unit, hex, actorId).flatDefenseModifier * PTE.flakPerPoint;
  const drops: AirLanding[] = getParadropTargets(state, unit.id)
    .map(hex => ({ hex, action: { kind: 'paradrop', unitId: unit.id, destination: hex }, cost: flak(hex) }));
  const launch = getAirAssaultLaunchState(state, unit.id);
  if (!launch.ok) return drops;
  const lift = liftCost(context, launch.helicopterId);
  return [...drops, ...getAirAssaultTargets(state, unit.id)
    .map((hex): AirLanding => ({ hex, action: { kind: 'air-assault', unitId: unit.id, destination: hex }, cost: lift + flak(hex) }))];
}

/** A landing is a way to move: worth a march, more near the plan's target, so an isolated one never outranks an ordinary advance. */
export function rankAirLandings(context: AITacticalContext, unit: Unit): RankedAITacticalAction[] {
  const target = targetPosition(context.plan);
  return airLandings(context, unit).map(({ hex, action, cost }) =>
    ranked(action, neverALoss({
      'a landing': PTE.drop, 'near the target': dropNearness(mapDistance(context.state.map, hex, target)), 'the flight': -cost,
    })));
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
    return ranked({ kind: 'patrol', unitId: unit.id, center }, { 'the sea watched': PTE.patrol, 'near the target': objectiveBonus, 'a submarine seen there': submarineBonus });
  });
}
