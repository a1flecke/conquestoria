import type { City, GameState, Unit } from './ai-game-records';
import { hexKey } from '@/kernel/hex-utils';
import { majorCivWarOpponentIds } from '@/kernel/owner-kind';
import { getMajorCiv, getOwnedCities } from '@/domain/civs';
import { getCatalogProductionCost, TRAINABLE_UNITS } from '@/systems/city-system';
import {
  calculateCivEconomy, calculateMaintenance, getRushBuyQuote, type EconomyProjection,
} from '@/systems/economy-system';
import { getCityAppeaseCost } from '@/systems/faction-commands';
import { getCivAvailableResources } from '@/domain/resources';
import { getShownEconomicTreasuryTargetForViewer } from '@/systems/legacy-victory-presentation';
import { completesFromOwnProduction } from '@/systems/rush-buy-system';
import { resolveCivilizationEra } from '@/domain/research';
import { getAIStrategicRoles, hasAICombatRole } from '@/systems/unit-strategic-roles';
import { evaluateUnitUpgrade, getCanonicalUpgradeTarget } from '@/systems/unit-upgrade-system';
import { getAiCrisisRemedyReserve } from './ai-crisis-response';
import { evaluateAILegacyPlan } from './ai-legacy-pursuit';
import { getVictoryTreasuryReserve } from './ai-victory-director';

/**
 * One AI civilization's gold and what it is kept for (#2310). Every discretionary payment asks this budget, so no
 * spender can use up what another part of the turn is saving. A new way to spend gold is one more `GoldPurpose` with a
 * line in `KEEPS`; it never works out a reserve of its own.
 *
 * What a payment leaves behind is the highest of its floors plus all of its commitments. A floor is a level the chest
 * must not fall below, and one chest full enough serves several of them. A commitment is a purchase that comes first.
 */
export type GoldPurpose =
  | 'quest' | 'reparations' | 'gift' | 'pirate-hire' | 'upgrade'
  | 'purchase' | 'soldier-purchase' | 'contest' | 'reunification' | 'imports';

type Floor = 'cure' | 'running' | 'emergency' | 'victory' | 'handful';
type Commitment = 'upgrades' | 'treasury-goal' | 'purchases';

/** Floors in the order they are asked: the costliest to work out comes last and is read only when the rest hold. */
const KEEPS: Readonly<Record<GoldPurpose, { readonly floors: readonly Floor[]; readonly first?: readonly Commitment[] }>> = {
  // A request it has taken on, and peace with its neighbours, are worth more than the upkeep of two quiet rounds.
  quest: { floors: ['cure'] },
  reparations: { floors: ['cure'] },
  // A friend is worth less than what the cities are building: gold for both, or for the cities (#2310).
  gift: { floors: ['running', 'victory'], first: ['purchases'] },
  'pirate-hire': { floors: ['running', 'victory'] },
  upgrade: { floors: ['running', 'emergency'] },
  purchase: { floors: ['running', 'victory'] },
  // At peace no raw soldier is bought while an old one could be made as good for less (#2309).
  'soldier-purchase': { floors: ['running', 'victory'], first: ['upgrades'] },
  // #1693: a gift to a Grand Contest is what is left after everything the cities are building could be bought.
  contest: { floors: ['running'], first: ['treasury-goal', 'purchases'] },
  reunification: { floors: ['handful'] },
  imports: { floors: ['running', 'victory'] },
};

/** Rounds of upkeep always kept (#1094). */
const RESERVE_ROUNDS = 2;
/** Gold a civilization keeps when it buys back a city that broke away; the city brings its own income. */
export const AI_REUNIFICATION_GOLD_RESERVE = 50;

function upkeepReserve(state: GameState, civId: string): number {
  const { buildingUpkeep, unitUpkeep } = calculateMaintenance(state, civId);
  return RESERVE_ROUNDS * (buildingUpkeep + unitUpkeep);
}

/** Two rounds of upkeep and the crisis cure the civilization is saving for. */
export function getAITreasuryReserve(state: GameState, civId: string): number {
  return upkeepReserve(state, civId) + getAiCrisisRemedyReserve(state, civId);
}

/** What an ordinary soldier of its era costs, or the dearest settlement of its cities' unrest: whichever is more. */
function emergencyReserve(state: GameState, civId: string): number {
  const era = resolveCivilizationEra(getMajorCiv(state.civilizations, civId)?.techState.completed ?? []);
  const soldier = Math.min(...TRAINABLE_UNITS
    .filter(unit => getAIStrategicRoles(unit.type).includes('frontline'))
    .map(unit => getCatalogProductionCost(unit.type, era)));
  return Math.max(soldier, ...getOwnedCities(state, civId).filter(city => city.unrestLevel > 0).map(getCityAppeaseCost));
}

const standsInCity = (cities: readonly City[], unit: Unit): boolean =>
  cities.some(city => hexKey(city.position) === hexKey(unit.position));

/** What it costs to modernize the cheapest soldier standing in one of its cities, or 0 with none waiting (#2309). */
function pendingUpgradeCost(state: GameState, civId: string): number {
  const civ = getMajorCiv(state.civilizations, civId);
  if (!civ) return 0;
  const availableResources = getCivAvailableResources(state, civId);
  const cities = getOwnedCities(state, civId);
  const costs = civ.units.flatMap(unitId => {
    const unit = state.units[unitId];
    if (!unit || !hasAICombatRole(unit.type) || !standsInCity(cities, unit)) return [];
    const target = getCanonicalUpgradeTarget(unit, civ.techState.completed, undefined, availableResources);
    return target ? [evaluateUnitUpgrade(state, unitId, target).cost] : [];
  });
  return costs.length > 0 ? Math.min(...costs) : 0;
}

/**
 * #1693: the gold to buy what each of its cities is building now, wherever `applyAIGoldSpending` would buy it (a legal
 * quote, or one short only of gold, for an item the city will not finish from its own production).
 */
function pendingPurchaseCost(state: GameState, civId: string): number {
  let ownerStatus: EconomyProjection | undefined;
  let total = 0;
  for (const city of getOwnedCities(state, civId)) {
    if (city.productionQueue.length === 0) continue;
    ownerStatus ??= calculateCivEconomy(state, civId);
    const quote = getRushBuyQuote(state, civId, city.id, ownerStatus);
    if (!quote.available && quote.reason !== 'not-enough-gold') continue;
    if (!completesFromOwnProduction(state, civId, city.id)) total += quote.cost;
  }
  return total;
}

/**
 * The treasury an AI on the economic path is building: the target its own Goals Hub shows (from Economic stage 2), so it
 * knows no more than a player would. Nothing once Economic stage 3 has been achieved, as when playing on (#2276).
 */
function economicTreasuryGoal(state: GameState, civId: string): number {
  if ((state.legacyVictory?.milestonesByCiv[civId]?.economic?.highestStage ?? 0) >= 3) return 0;
  if (evaluateAILegacyPlan(state, civId)?.preferredPath !== 'economic') return 0;
  return getShownEconomicTreasuryTargetForViewer(state, civId) ?? 0;
}

export interface GoldBudget {
  /** Whether `cost` may be spent on `purpose` and leave what must be kept. */
  affords(state: GameState, cost: number, purpose: GoldPurpose): boolean;
  /** The gold that may go to `purpose` now; negative when even what must be kept is not there. */
  spare(state: GameState, purpose: GoldPurpose): number;
  /** Something was bought that has upkeep of its own. */
  upkeepChanged(): void;
}

/**
 * A budget remembers what it has worked out for as long as one spender runs: open a new one for the next. Only a purchase
 * changes what the cities have left to buy, and no spender that buys waits for `purchases`.
 */
export function openGoldBudget(civId: string): GoldBudget {
  const known = new Map<Floor | Commitment | 'upkeep', number>();
  const once = (key: Floor | Commitment | 'upkeep', work: () => number): number => {
    const value = known.get(key) ?? work();
    known.set(key, value);
    return value;
  };
  const amount = (state: GameState, key: Floor | Commitment): number => {
    switch (key) {
      // No purchase changes a crisis or an infected city, so the cure it saves for holds for the whole spender.
      case 'cure': return once(key, () => getAiCrisisRemedyReserve(state, civId));
      case 'running': return once('upkeep', () => upkeepReserve(state, civId)) + amount(state, 'cure');
      case 'emergency': return once(key, () => emergencyReserve(state, civId));
      case 'victory': return once(key, () => getVictoryTreasuryReserve(state, civId));
      case 'handful': return AI_REUNIFICATION_GOLD_RESERVE;
      case 'upgrades': return once(key, () => pendingUpgradeCost(state, civId));
      case 'treasury-goal': return economicTreasuryGoal(state, civId);
      case 'purchases': return once(key, () => pendingPurchaseCost(state, civId));
    }
  };
  const goldOf = (state: GameState): number => getMajorCiv(state.civilizations, civId)?.gold ?? 0;
  return {
    affords(state, cost, purpose) {
      const { floors, first = [] } = KEEPS[purpose];
      let left = goldOf(state) - cost;
      if (left < 0 || floors.some(floor => left < amount(state, floor))) return false;
      for (const commitment of first) {
        const committed = amount(state, commitment);
        // An upgrade dearer than the soldier itself is no reason to wait.
        if (commitment !== 'upgrades' || committed < cost) left -= committed;
      }
      return first.length === 0 || floors.every(floor => left >= amount(state, floor));
    },
    spare(state, purpose) {
      const { floors, first = [] } = KEEPS[purpose];
      const above = goldOf(state) - Math.max(0, ...floors.map(floor => amount(state, floor)));
      // A purchase price is a quote per city, so it is asked only for a civilization with gold to spare.
      return first.reduce((left, commitment) => left <= 0 ? left : left - amount(state, commitment), above);
    },
    upkeepChanged() { known.delete('upkeep'); },
  };
}

/** A soldier's price competes with the upgrades of those already there, except in a war with another civilization. */
export function soldierPurpose(state: GameState, civId: string): GoldPurpose {
  const atWarWith = getMajorCiv(state.civilizations, civId)?.diplomacy.atWarWith ?? [];
  return majorCivWarOpponentIds(atWarWith).length > 0 ? 'purchase' : 'soldier-purchase';
}
