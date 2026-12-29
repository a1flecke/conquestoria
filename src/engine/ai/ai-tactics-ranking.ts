/**
 * The tactical ranker's shared vocabulary (#2307): a ranked action, what the ranker knows about values and danger, and
 * the order a force acts in. A leaf: every ranker imports it and it imports none of them.
 */
import type { HexCoord } from '@/kernel/hex';
import type { Unit } from '@/domain/units';
import type { AIStrategicPlan } from '@/core/types/ai';
import { hexKey } from '@/kernel/hex-utils';
import { getUnitAttackProfile } from '@/systems/attack-targeting';
import { forecastCombat, type CombatForecast } from '@/systems/battle-forecast';
import { buildObservedCombatContext } from '@/systems/combat-context';
import { selectDefenderForAttack } from '@/systems/combat-defense-strength';
import { estimateCombatEraForViewer, resolveCivilizationEra } from '@/domain/research';
import { resolveOpponentChallenge } from '@/domain/civs';
import { entryOf } from '@/kernel/record-entry';
import { createOperationalRouting } from './ai-operational-routing';
import { sumOf, type AITerms } from './ai-decision-why';
import type { AITacticalAction, AITacticalContext } from './ai-tactics-prediction';
import { createThreatMap, type ThreatField } from './ai-threat-map';
import { exchangeValue, exposureCost, PTE, unitWorth, VALUE_MODULATION, type ValueModulation } from './ai-value-model';

export interface RankedAITacticalAction {
  id: string;
  action: AITacticalAction;
  /** Production-Turn Equivalents (`ai-value-model.ts`). */
  score: number;
  /** What `score` is the sum of. */
  terms: AITerms;
  mandatory: boolean;
  /** Waits for nobody: an open city is entered before the guns spend themselves on it. */
  atOnce?: true;
}

export function targetPosition(plan: AIStrategicPlan): HexCoord {
  switch (plan.target.kind) {
    case 'city':
    case 'unit':
    case 'camp':
      return plan.target.lastKnownPosition;
    case 'resource':
      return plan.target.position;
    case 'region':
      return plan.target.anchor;
  }
}

export function actionId(action: AITacticalAction): string {
  switch (action.kind) {
    case 'attack':
      return `attack:${action.unitId}:${action.targetUnitId}`;
    case 'bombard-city':
      return `bombard-city:${action.unitId}:${action.cityId}`;
    case 'embarked-attack':
      return `embarked-attack:${action.unitId}:${action.targetUnitId}`;
    case 'air-strike':
      return `air-strike:${action.unitId}:${hexKey(action.target)}`;
    case 'air-recon':
      return `air-recon:${action.unitId}:${hexKey(action.target)}`;
    case 'air-intercept':
      return `air-intercept:${action.unitId}`;
    case 'air-rebase':
      return `air-rebase:${action.unitId}:${action.base.kind === 'city' ? action.base.cityId : action.base.unitId}`;
    case 'capture-city':
      return `capture-city:${action.unitId}:${action.cityId}`;
    case 'assault-camp':
      return `assault-camp:${action.unitId}:${action.campId}`;
    case 'move':
    case 'withdraw':
    case 'found-city':
    case 'unload':
    case 'paradrop':
    case 'air-assault':
      return `${action.kind}:${action.unitId}:${hexKey(action.destination)}`;
    case 'patrol':
      return `patrol:${action.unitId}:${hexKey(action.center)}`;
    case 'worker-action':
      return `worker-action:${action.unitId}:${action.action}`;
    case 'load':
      return `load:${action.unitId}:${action.transportId}`;
    case 'establish-outpost':
    case 'rest':
    case 'hold':
      return `${action.kind}:${action.unitId}`;
  }
}

/** `terms` are in PTE. An action is worth their sum, and their names are what its trace says about it. */
export function ranked(
  action: AITacticalAction,
  terms: AITerms,
  mandatory = false,
): RankedAITacticalAction {
  const score = sumOf(terms);
  return {
    id: actionId(action),
    action,
    score: Number.isFinite(score) ? score : -Number.MAX_VALUE,
    terms,
    mandatory,
  };
}

export function sortRanked(
  candidates: RankedAITacticalAction[],
): RankedAITacticalAction[] {
  return candidates.sort((left, right) => {
    const leftScore = Number.isFinite(left.score) ? left.score : -Number.MAX_VALUE;
    const rightScore = Number.isFinite(right.score) ? right.score : -Number.MAX_VALUE;
    return Number(right.mandatory) - Number(left.mandatory)
      || rightScore - leftScore
      || left.id.localeCompare(right.id);
  });
}

/** The part of a tactical context that worth and danger depend on: no plan, so a unit without one can be asked too. */
export type ValueContext = Pick<AITacticalContext, 'state' | 'actorId' | 'routing' | 'threats'>;

/** The era and the challenge that turn this civ's facts into PTE. */
export function valuationOf({ state, actorId }: ValueContext): { era: number; modulation: ValueModulation } {
  return {
    era: resolveCivilizationEra(state.civilizations[actorId]?.techState.completed ?? []),
    modulation: VALUE_MODULATION[resolveOpponentChallenge(state)],
  };
}

export function worthOf(context: ValueContext, unit: Unit): number {
  return unitWorth(unit, valuationOf(context).era);
}

/** The danger field of the context's state. `withThreats` makes one map serve a whole ranking or look-ahead. */
export function threatsOf(context: ValueContext): ThreatField {
  return (context.threats ?? withThreats(context).threats).at(context.state);
}

export function withThreats<Context extends ValueContext>(context: Context): Context & Required<Pick<ValueContext, 'threats'>> {
  const { state, actorId, routing } = context;
  return { ...context, threats: context.threats ?? createThreatMap(state, actorId, routing ?? createOperationalRouting()) };
}

/** What ending the turn alone at `hex` is expected to cost `unit`, in PTE. */
function loneExposure(context: ValueContext, unit: Unit, hex: HexCoord): number {
  const threats = threatsOf(context);
  const danger = threats.danger(hex, unit);
  if (danger.damage <= 0) return 0;
  const { era, modulation } = valuationOf(context);
  // A ship that sinks takes everyone aboard with it.
  const cargo = (unit.cargoUnitIds ?? []).reduce((sum, id) => {
    const passenger = entryOf(context.state.units, id);
    return sum + (passenger ? unitWorth(passenger, era) : 0);
  }, 0);
  return exposureCost(unit, { ...danger, supporters: threats.supporters(hex, unit) }, era, modulation)
    + modulation.caution * danger.killRisk * cargo;
}

/**
 * What ending the turn at `hex` is expected to cost the civ, in PTE. Units may share a tile, and then only the
 * strongest answers a blow (#2308): a weaker newcomer is in danger once that one falls, and a stronger one takes the
 * blow in its place, which spares it. `company` is who stands there with it: left out, whoever is there now; `null`,
 * nobody.
 */
export function exposureAt(context: ValueContext, unit: Unit, hex: HexCoord, company?: Unit | null): number {
  const alone = loneExposure(context, unit, hex);
  const threats = threatsOf(context);
  const shield = company === undefined ? threats.shield(hex, unit) : company;
  if (alone <= 0 || !shield) return alone;
  const here = { ...unit, position: hex };
  if (selectDefenderForAttack([here, shield], context.state.map) === here) {
    return alone - loneExposure(context, shield, hex) * (1 - threats.danger(hex, unit).killRisk);
  }
  return alone * threats.danger(hex, shield).killRisk;
}

/**
 * What `unit` gains by attacking `defender` (as its owner sees it) from where it stands, in PTE: the exchange, less the
 * danger of still standing there afterwards. The tile is as dangerous as before, less the enemy this strike removes.
 */
export function strikeWorth(
  context: ValueContext,
  unit: Unit,
  defender: Unit,
  distance: number,
): { terms: AITerms; forecast: CombatForecast } {
  const { state, actorId } = context;
  const forecast = forecastCombat(unit, defender, state.map, buildObservedCombatContext(state, actorId, unit, defender),
    estimateCombatEraForViewer(state, actorId, defender.owner), state);
  const { era, modulation } = valuationOf(context);
  const survivor = { ...unit, health: Math.max(1, unit.health - forecast.attackerDamage.expected) };
  const terms = {
    'the exchange of blows': exchangeValue(unit, defender, forecast, era, modulation),
    'an enemy that cannot answer': distance > getUnitAttackProfile(defender.type).range ? PTE.unanswered : 0,
    'danger afterwards': -exposureAt(context, survivor, unit.position) * (1 - forecast.defenderKillChance),
  };
  return { terms, forecast };
}

/**
 * Who in a force acts first. Worth says what each unit should do; this says when, so a siege gun is never held back
 * because a rider's march is worth more: guns and wings open, then the line closes, then somebody walks into the city.
 */
export function actingOrder(action: AITacticalAction, unit: Unit | undefined): number {
  switch (action.kind) {
    case 'air-intercept':
    case 'air-strike':
    case 'bombard-city':
      return 0;
    case 'attack':
      return unit && getUnitAttackProfile(unit.type).range > 1 ? 0 : 1;
    case 'embarked-attack':
    case 'assault-camp':
      return 1;
    case 'capture-city':
      return 2;
    case 'hold':
    case 'rest':
      return 4;
    case 'air-assault':
    case 'air-rebase':
    case 'air-recon':
    case 'establish-outpost':
    case 'found-city':
    case 'load':
    case 'move':
    case 'paradrop':
    case 'patrol':
    case 'unload':
    case 'withdraw':
    case 'worker-action':
      return 3;
  }
}
