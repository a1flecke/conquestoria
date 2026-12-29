import type { PendingEvent } from '@/kernel/event-bus';
import type {
  City,
  EconomyMaintenanceBreakdown,
  EconomyStatus,
  GameState,
  TreasuryStrainLevel,
  Unit,
  UnitType,
} from '@/core/types';
import { isBuildingObsolete } from './city-system';
import { BUILDINGS, getCityMaterialProjection, getTrainableUnit, type MaterialFundingRow, TRAINABLE_UNITS } from '@/domain/production';
import { isSpyUnitType, UNIT_DEFINITIONS } from '@/domain/roster';
import { TECH_TREE } from '@/domain/research';
import { getNationalProjectBuildDenial, getQueuedBuildingDenial, getQueueHeadSiteDenial, getTrainableUnitsForCiv, type NationalProjectBuildDenial, type QueuedBuildingDenial, type QueueHeadSiteDenial } from './city-availability';
import { calculateProjectedCityYields } from './city-work-system';
import { getLegendaryWonderCityYieldBonus, getLegendaryWonderCivYieldBonus } from './legendary-wonder-system';
import { getNationalProjectCivYieldBonus } from './national-project-system';
import { processTradeRouteIncome } from './trade-route-economy';
import { getClaimedTrophyGoldPerTurn } from './beast-system';
import { getReligionTithesGold } from './religion-system';
import { getMajorCiv, isAtWar, resolveCivDefinition, withMajorCiv } from '@/domain/civs';
import { buildProductionCostContext, getProductionCostForCivItem } from './production-cost-context';

import { getCityLevyGoldBonus } from './city-levy-system';
import { getCivHappinessFromResources } from '@/domain/resources';
import {
  getEmpireTechPercents,
  getCivLuxuryTechGold,
  getEmpireFlatTechYields,
  getCivWonderTechGold,
  getCivRoutePartnerTechGold,
  getMaintenanceDiscountMultiplier,
  getRoadTileTechGold,
  getConnectedCityTechGold,
} from './tech-yield-system';
import { getOwnedRoadTileCount, getCitiesConnectedToCapital } from './road-network';
import { oncePerSize } from '@/kernel/memoize';

/**
 * #1508 MR11: settle one market payment atomically. Every debit is checked against the current
 * balance before any civilization is changed, so a shortfall returns `null` and the caller keeps the
 * input state untouched. Credits and debits for the same civilization net in one pass.
 */
export function settleGoldTransfers(
  state: GameState,
  debits: Readonly<Record<string, number>>,
  credits: Readonly<Record<string, number>>,
): GameState | null {
  const deltas = new Map<string, number>();
  for (const [civId, amount] of Object.entries(debits)) {
    if (!Number.isSafeInteger(amount) || amount < 0) return null;
    deltas.set(civId, (deltas.get(civId) ?? 0) - amount);
  }
  for (const [civId, amount] of Object.entries(credits)) {
    if (!Number.isSafeInteger(amount) || amount < 0) return null;
    deltas.set(civId, (deltas.get(civId) ?? 0) + amount);
  }

  const nextCivilizations = { ...state.civilizations };
  let changed = false;
  for (const [civId, delta] of deltas) {
    if (delta === 0) continue;
    const civ = state.civilizations[civId];
    if (!civ || civ.isEliminated || !Number.isFinite(civ.gold)) return null;
    const gold = civ.gold + delta;
    if (!Number.isFinite(gold) || gold < 0) return null;
    nextCivilizations[civId] = { ...civ, gold };
    changed = true;
  }
  return changed ? { ...state, civilizations: nextCivilizations } : state;
}

export const ECONOMY_RULES = {
  rushBuyMultiplier: 2.5,
  coreFreeBuildings: new Set([
    'city-center',
    'herbalist',
    'workshop',
    'shrine',
    'barracks',
    'library',
    'granary',
  ]),
  freeUnitTypes: new Set<UnitType>(['settler', 'worker', 'scout']),
  buildingUpkeep: {
    default: 1,
    advanced: 2,
  },
  advancedMinEra: 4,
  advancedCombatUnitCostThreshold: 50,
  advancedBuildingIds: new Set([
    'forge',
    'observatory',
    'harbor',
    'amphitheater',
    'security-bureau',
    'intelligence-agency',
  ]),
  unitUpkeep: {
    default: 1,
    advanced: 2,
  },
  advancedUnitTypes: new Set<UnitType>([
    'swordsman',
    'pikeman',
    'musketeer',
    'galley',
    'trireme',
    'spy_scout',
    'spy_informant',
    'spy_agent',
    'spy_operative',
    'spy_intelligence_officer',
    'spy_station_chief',
    'spy_hacker',
    'scout_hound',
    'shadow_warden',
    'war_hound',
    'beast_handler',
  ]),
  specialistUnitTypes: new Set<UnitType>([
    'galley',
    'trireme',
    'spy_scout',
    'spy_informant',
    'spy_agent',
    'spy_operative',
    'spy_intelligence_officer',
    'spy_station_chief',
    'spy_hacker',
    'scout_hound',
    'shadow_warden',
    'war_hound',
    'beast_handler',
  ]),
  basicDefenderTypes: new Set<UnitType>(['warrior', 'archer']),
  defenderSlotsPerCity: 2,
  strainThresholds: {
    highUnpaidMaintenance: 5,
    highUnpaidRatio: 0.25,
    criticalUnpaidMaintenance: 10,
    criticalUnpaidRatio: 0.5,
  },
} as const;

export interface CalculateCivEconomyOptions {
  grossGoldPerTurn?: number;
  pirateModifiers?: PirateEconomyModifiers;
  maintenanceOverride?: {
    buildingUpkeep?: number;
    unitUpkeep?: number;
  };
}

export interface PirateEconomyModifiers {
  plunderByCiv: Record<string, number>;
  blockadedCityIds: string[];
}

export interface EconomyProjection extends EconomyStatus {
  civId: string;
  startingGold: number;
  endingGold: number;
  grossGoldPerTurn: number;
  grossGoldIncome: number;
  maintenanceGoldPerTurn: number;
  buildingMaintenance: number;
  unitMaintenance: number;
  totalMaintenance: number;
  projectedGold: number;
  rushBuyDisabled: boolean;
  breakdown: EconomyMaintenanceBreakdown;
}

interface LegacyEconomyStatus {
  civId?: string;
  grossGoldPerTurn?: number;
  grossGoldIncome?: number;
  maintenanceGoldPerTurn?: number;
  buildingMaintenance?: number;
  unitMaintenance?: number;
  netGoldPerTurn?: number;
  projectedGold?: number;
  unpaidMaintenance?: number;
  strainLevel?: TreasuryStrainLevel;
  rushBuyDisabled?: boolean;
  breakdown?: Partial<EconomyMaintenanceBreakdown>;
  turn?: number;
}

export type MaintenanceReason = 'exempt' | 'free-support' | 'free-defender' | 'paid' | 'obsolete';

export interface MaintenanceRow {
  id: string;
  label: string;
  upkeep: number;
  reason: MaintenanceReason;
}

export interface CityBuildingMaintenance {
  cityId: string;
  freeSupport: number;
  supportUsed: number;
  upkeep: number;
  exemptBuildings: MaintenanceRow[];
  supportedBuildings: MaintenanceRow[];
  paidBuildings: MaintenanceRow[];
  rows: MaintenanceRow[];
}

export interface CivUnitMaintenance {
  civId: string;
  freeSupport: number;
  supportUsed: number;
  defenderSlots: number;
  defenderSlotsUsed: number;
  upkeep: number;
  exemptUnits: MaintenanceRow[];
  freeDefenderUnits: MaintenanceRow[];
  supportedUnits: MaintenanceRow[];
  paidUnits: MaintenanceRow[];
  rows: MaintenanceRow[];
}

export type RushBuyDisabledReason =
  | 'no-active-production'
  | 'invalid-active-item'
  | 'not-owner'
  | 'not-enough-gold'
  | 'not-enough-materials'
  | 'stale-occurrence'
  | 'treasury-strain-too-high'
  | 'wonders-cannot-be-bought'
  | QueuedBuildingDenial
  | QueueHeadSiteDenial
  | NationalProjectBuildDenial;

type QueuedItemDenial = QueuedBuildingDenial | QueueHeadSiteDenial | NationalProjectBuildDenial;

const QUEUED_ITEM_DENIAL_MESSAGES: Record<QueuedItemDenial, string> = {
  'already-built-elsewhere': 'Your empire already has this national project.',
  'build-window-expired': 'This national project can no longer be built in your era.',
  obsoleted: 'This item is obsolete.',
  'coastal-access-lost': 'This city has no coast to build this on.',
  'training-building-missing': 'This city lacks the building that trains this unit.',
  'no-longer-available': 'Your empire cannot build this here.',
};

/** The rules the turn's queue drops an item by (`processCity`), asked of the item rush-buy would complete. */
function queuedItemDenial(state: GameState, civId: string, civType: string, city: City, itemId: string): QueuedItemDenial | null {
  const context = buildProductionCostContext(state, civId, city.id);
  // A unit at the head of the queue has no building entry.
  const building = Object.hasOwn(BUILDINGS, itemId) ? BUILDINGS[itemId] : undefined;
  if (building) {
    return getQueuedBuildingDenial(building, city, context.completedTechs)
      ?? getQueueHeadSiteDenial(itemId, city, state.map)
      ?? getNationalProjectBuildDenial(building, context.era, civId, new Set(Object.keys(state.builtNationalProjects ?? {})));
  }
  const siteDenial = getQueueHeadSiteDenial(itemId, city, state.map);
  if (siteDenial) return siteDenial;
  if (!TRAINABLE_UNITS.some(unit => unit.type === itemId)) return null;
  const graced = (city.legacyResourceGrace ?? []).includes(itemId) || (city.legacyTechGrace ?? []).includes(itemId);
  const trainable = getTrainableUnitsForCiv(context.completedTechs, civType, context.availableResources)
    .some(unit => unit.type === itemId);
  return trainable || graced ? null : 'no-longer-available';
}

export type RushBuyQuote = {
  cost: number;
  status: EconomyProjection;
} & (
  | { available: true; itemId: string; occurrence: number; reason: null; message: null; missingMaterials: readonly [] }
  | { available: false; itemId: string | null; reason: RushBuyDisabledReason; message: string; missingMaterials: readonly MaterialFundingRow[] }
);

const techErasById = oncePerSize(() => TECH_TREE.length, () => new Map(TECH_TREE.map(tech => [tech.id, tech.era])));

function getTechEraById(techId: string | null | undefined): number {
  if (!techId) return 1;
  return techErasById().get(techId) ?? 1;
}

function getItemUnlockEra(
  techRequired: string | null | undefined,
  requiredTechs: readonly string[] | undefined,
  homeEra?: number,
): number {
  let era = Math.max(1, homeEra ?? 1, getTechEraById(techRequired));
  if (requiredTechs) {
    for (const techId of requiredTechs) {
      era = Math.max(era, getTechEraById(techId));
    }
  }
  return era;
}

function isAdvancedBuildingId(buildingId: string): boolean {
  if (ECONOMY_RULES.coreFreeBuildings.has(buildingId)) return false;
  if (ECONOMY_RULES.advancedBuildingIds.has(buildingId)) return true;
  const building = BUILDINGS[buildingId];
  if (!building) return false;
  return getItemUnlockEra(
    building.techRequired,
    building.requiredTechs,
    building.nationalProject?.homeEra,
  ) >= ECONOMY_RULES.advancedMinEra;
}

function isAdvancedUnitType(unitType: UnitType): boolean {
  if (ECONOMY_RULES.freeUnitTypes.has(unitType)) return false;
  if (ECONOMY_RULES.advancedUnitTypes.has(unitType)) return true;
  if (isSpyUnitType(unitType)) return true;
  const trainable = getTrainableUnit(unitType);
  if (trainable) {
    const unlockEra = getItemUnlockEra(trainable.techRequired, trainable.requiredTechs);
    if (unlockEra >= ECONOMY_RULES.advancedMinEra) return true;
  }
  const def = UNIT_DEFINITIONS[unitType];
  return (def.strength) > 0 && (def.productionCost) >= ECONOMY_RULES.advancedCombatUnitCostThreshold;
}

export function getBuildingUpkeep(buildingId: string): number {
  if (ECONOMY_RULES.coreFreeBuildings.has(buildingId)) return 0;
  return isAdvancedBuildingId(buildingId)
    ? ECONOMY_RULES.buildingUpkeep.advanced
    : ECONOMY_RULES.buildingUpkeep.default;
}

export function getUnitUpkeep(unitType: UnitType): number {
  if (ECONOMY_RULES.freeUnitTypes.has(unitType)) return 0;
  return isAdvancedUnitType(unitType)
    ? ECONOMY_RULES.unitUpkeep.advanced
    : ECONOMY_RULES.unitUpkeep.default;
}

function getBuildingLabel(buildingId: string): string {
  return BUILDINGS[buildingId]?.name ?? buildingId;
}

function getUnitLabel(unit: Unit): string {
  return UNIT_DEFINITIONS[unit.type].name;
}

function getFreeBuildingSlots(city: City): number {
  const maturityBonusByLevel: Record<City['maturity'], number> = {
    outpost:    0,
    village:    0,
    town:       1,
    city:       2,
    metropolis: 3,
  };
  const safePopulation = Number.isFinite(city.population) ? Math.max(0, city.population) : 0;
  return Math.floor(safePopulation / 2) + maturityBonusByLevel[city.maturity];
}

function getFreeGeneralUnitSlots(cities: City[]): number {
  const totalPopulation = cities.reduce(
    (sum, city) => sum + (Number.isFinite(city.population) ? Math.max(0, city.population) : 0),
    0,
  );
  return 2 + cities.length * 2 + Math.floor(totalPopulation / 3);
}

function getTreasuryStrainLevel(unpaidMaintenance: number, totalMaintenance: number): TreasuryStrainLevel {
  if (unpaidMaintenance <= 0) return 'none';
  const ratio = unpaidMaintenance / Math.max(1, totalMaintenance);
  if (
    unpaidMaintenance >= ECONOMY_RULES.strainThresholds.criticalUnpaidMaintenance
    || ratio >= ECONOMY_RULES.strainThresholds.criticalUnpaidRatio
  ) {
    return 'critical';
  }
  if (
    unpaidMaintenance >= ECONOMY_RULES.strainThresholds.highUnpaidMaintenance
    || ratio >= ECONOMY_RULES.strainThresholds.highUnpaidRatio
  ) {
    return 'high';
  }
  return 'low';
}

export function normalizeEconomyStatus(
  raw: LegacyEconomyStatus | undefined,
  civId: string,
  currentTurn: number,
): EconomyStatus {
  void civId;
  const safeTurn = Number.isFinite(currentTurn) ? currentTurn : 0;
  if (!raw) {
    return {
      turn: safeTurn,
      grossGoldIncome: 0,
      buildingMaintenance: 0,
      unitMaintenance: 0,
      netGoldPerTurn: 0,
      unpaidMaintenance: 0,
      strainLevel: 'none',
    };
  }

  const grossGoldIncome = raw.grossGoldIncome ?? raw.grossGoldPerTurn ?? 0;
  const buildingMaintenance = raw.buildingMaintenance
    ?? raw.breakdown?.buildingUpkeep
    ?? raw.maintenanceGoldPerTurn
    ?? 0;
  const unitMaintenance = raw.unitMaintenance
    ?? raw.breakdown?.unitUpkeep
    ?? 0;
  const totalMaintenance = buildingMaintenance + unitMaintenance;
  const netGoldPerTurn = raw.netGoldPerTurn ?? grossGoldIncome - totalMaintenance;
  const unpaidMaintenance = raw.unpaidMaintenance ?? 0;

  return {
    turn: raw.turn ?? currentTurn,
    grossGoldIncome,
    buildingMaintenance,
    unitMaintenance,
    netGoldPerTurn,
    unpaidMaintenance,
    strainLevel: getTreasuryStrainLevel(unpaidMaintenance, totalMaintenance),
  };
}

function getBuildingMaintenancePriority(buildingId: string): number {
  if (ECONOMY_RULES.coreFreeBuildings.has(buildingId)) return 0;
  const building = BUILDINGS[buildingId];
  if (building?.pacing?.band === 'starter') return 1;
  if (building?.category === 'food' || building?.category === 'production' || building?.category === 'economy') return 2;
  if (isAdvancedBuildingId(buildingId)) return 4;
  return 3;
}

function getUnitMaintenancePriority(unit: Unit): number {
  if (ECONOMY_RULES.freeUnitTypes.has(unit.type)) return 0;
  if (ECONOMY_RULES.basicDefenderTypes.has(unit.type)) return 1;
  if (!ECONOMY_RULES.specialistUnitTypes.has(unit.type) && !isSpyUnitType(unit.type) && (UNIT_DEFINITIONS[unit.type].strength) > 0) return 2;
  if (isAdvancedUnitType(unit.type)) return 3;
  return 4;
}

function compareBuildingSupportCandidates(
  left: { id: string; upkeep: number; priority: number },
  right: { id: string; upkeep: number; priority: number },
): number {
  const priorityDelta = left.priority - right.priority;
  if (priorityDelta !== 0) return priorityDelta;
  if (left.upkeep !== right.upkeep) return left.upkeep - right.upkeep;
  return left.id.localeCompare(right.id);
}

function compareUnitSupportCandidates(left: Unit, right: Unit): number {
  const priorityDelta = getUnitMaintenancePriority(left) - getUnitMaintenancePriority(right);
  if (priorityDelta !== 0) return priorityDelta;
  const upkeepDelta = getUnitUpkeep(left.type) - getUnitUpkeep(right.type);
  if (upkeepDelta !== 0) return upkeepDelta;
  return left.id.localeCompare(right.id);
}

export function calculateCityBuildingMaintenance(state: GameState, cityOrId: City | string): CityBuildingMaintenance {
  const city = typeof cityOrId === 'string' ? state.cities[cityOrId] : cityOrId;
  const cityId = typeof cityOrId === 'string' ? cityOrId : cityOrId.id;
  if (!city) {
    return { cityId, freeSupport: 0, supportUsed: 0, upkeep: 0, exemptBuildings: [], supportedBuildings: [], paidBuildings: [], rows: [] };
  }

  const freeSupport = getFreeBuildingSlots(city);
  const exemptBuildings: MaintenanceRow[] = [];
  // The sort key is worked out once per building, not once per comparison (#2303).
  const candidates: Array<MaintenanceRow & { priority: number }> = [];
  const owner = state.civilizations[city.owner];

  for (const buildingId of city.buildings) {
    const building = BUILDINGS[buildingId];
    if (!building) continue;
    if (ECONOMY_RULES.coreFreeBuildings.has(buildingId)) {
      exemptBuildings.push({ id: buildingId, label: getBuildingLabel(buildingId), upkeep: 0, reason: 'exempt' });
      continue;
    }
    if (isBuildingObsolete(building, owner?.techState.completed ?? [])) {
      exemptBuildings.push({ id: buildingId, label: getBuildingLabel(buildingId), upkeep: 0, reason: 'obsolete' });
      continue;
    }
    candidates.push({
      id: buildingId,
      label: getBuildingLabel(buildingId),
      upkeep: getBuildingUpkeep(buildingId),
      reason: 'paid',
      priority: getBuildingMaintenancePriority(buildingId),
    });
  }

  candidates.sort(compareBuildingSupportCandidates);

  const supportedBuildings = candidates.slice(0, freeSupport)
    .map(({ priority: _priority, ...row }) => ({ ...row, upkeep: 0, reason: 'free-support' as const }));
  const paidBuildings = candidates.slice(freeSupport)
    .map(({ priority: _priority, ...row }) => ({ ...row, reason: 'paid' as const }));
  const maintenanceMultiplier = getMaintenanceDiscountMultiplier(owner?.techState.completed ?? [], city.buildings.length);
  const upkeep = Math.round(paidBuildings.reduce((sum, row) => sum + row.upkeep, 0) * maintenanceMultiplier);

  return {
    cityId,
    freeSupport,
    supportUsed: supportedBuildings.length,
    upkeep,
    exemptBuildings,
    supportedBuildings,
    paidBuildings,
    rows: [...exemptBuildings, ...supportedBuildings, ...paidBuildings],
  };
}

export function calculateCivUnitMaintenance(state: GameState, civId: string): CivUnitMaintenance {
  const civ = state.civilizations[civId];
  if (!civ) {
    return {
      civId,
      freeSupport: 0,
      supportUsed: 0,
      defenderSlots: 0,
      defenderSlotsUsed: 0,
      upkeep: 0,
      exemptUnits: [],
      freeDefenderUnits: [],
      supportedUnits: [],
      paidUnits: [],
      rows: [],
    };
  }

  const cities = (civ.cities).map(cityId => state.cities[cityId]).filter((city): city is City => Boolean(city));
  const units = (civ.units).map(unitId => state.units[unitId]).filter((unit): unit is Unit => Boolean(unit));
  const exemptUnitIds = new Set<string>();
  const exemptUnits: MaintenanceRow[] = [];

  for (const unit of units) {
    if (ECONOMY_RULES.freeUnitTypes.has(unit.type)) {
      exemptUnitIds.add(unit.id);
      exemptUnits.push({ id: unit.id, label: getUnitLabel(unit), upkeep: 0, reason: 'exempt' });
    }
  }

  const defenderSlots = cities.length * ECONOMY_RULES.defenderSlotsPerCity;
  const combatUnits = units
    .filter(unit => !exemptUnitIds.has(unit.id) && (UNIT_DEFINITIONS[unit.type].strength) > 0)
    .sort(compareUnitSupportCandidates);
  const freeDefenderUnits = combatUnits.slice(0, defenderSlots).map(unit => ({
    id: unit.id,
    label: getUnitLabel(unit),
    upkeep: 0,
    reason: 'free-defender' as const,
  }));

  const freeUnitIds = new Set([...exemptUnitIds, ...freeDefenderUnits.map(row => row.id)]);
  const freeSupport = getFreeGeneralUnitSlots(cities);
  const supportCandidates = units
    .filter(unit => !freeUnitIds.has(unit.id))
    .sort(compareUnitSupportCandidates);
  const supportedUnits = supportCandidates.slice(0, freeSupport).map(unit => ({
    id: unit.id,
    label: getUnitLabel(unit),
    upkeep: 0,
    reason: 'free-support' as const,
  }));

  for (const row of supportedUnits) freeUnitIds.add(row.id);

  const paidUnits = units
    .filter(unit => !freeUnitIds.has(unit.id))
    .sort(compareUnitSupportCandidates)
    .map(unit => ({
      id: unit.id,
      label: getUnitLabel(unit),
      upkeep: getUnitUpkeep(unit.type),
      reason: 'paid' as const,
    }));
  const upkeep = paidUnits.reduce((sum, row) => sum + row.upkeep, 0);

  return {
    civId,
    freeSupport,
    supportUsed: supportedUnits.length,
    defenderSlots,
    defenderSlotsUsed: freeDefenderUnits.length,
    upkeep,
    exemptUnits,
    freeDefenderUnits,
    supportedUnits,
    paidUnits,
    rows: [...exemptUnits, ...freeDefenderUnits, ...supportedUnits, ...paidUnits],
  };
}

export function calculateMaintenance(state: GameState, civId: string): EconomyMaintenanceBreakdown {
  const civ = state.civilizations[civId];
  if (!civ) {
    return {
      buildingUpkeep: 0,
      unitUpkeep: 0,
      freeBuildings: 0,
      freeUnits: 0,
      paidBuildings: 0,
      paidUnits: 0,
    };
  }

  const cityBreakdowns = civ.cities.map(cityId => calculateCityBuildingMaintenance(state, cityId));
  const unitBreakdown = calculateCivUnitMaintenance(state, civId);

  return {
    buildingUpkeep: cityBreakdowns.reduce((sum, breakdown) => sum + breakdown.upkeep, 0),
    unitUpkeep: unitBreakdown.upkeep,
    freeBuildings: cityBreakdowns.reduce(
      (sum, breakdown) => sum + breakdown.exemptBuildings.length + breakdown.supportedBuildings.length,
      0,
    ),
    freeUnits: unitBreakdown.exemptUnits.length + unitBreakdown.freeDefenderUnits.length + unitBreakdown.supportedUnits.length,
    paidBuildings: cityBreakdowns.reduce((sum, breakdown) => sum + breakdown.paidBuildings.length, 0),
    paidUnits: unitBreakdown.paidUnits.length,
  };
}

export function projectCivGrossGold(
  state: GameState,
  civId: string,
  pirateModifiers: PirateEconomyModifiers = { plunderByCiv: {}, blockadedCityIds: [] },
): number {
  const civ = state.civilizations[civId];
  if (!civ) return 0;

  const civDef = resolveCivDefinition(state, civ.civType);
  const blockadedCityIds = new Set(pirateModifiers.blockadedCityIds);
  const empireTechPercents = getEmpireTechPercents(civ.techState.completed);
  let grossGold = 0;

  for (const cityId of civ.cities) {
    const projected = calculateProjectedCityYields(state, cityId, civDef?.bonusEffect);
    const wonderCityBonuses = getLegendaryWonderCityYieldBonus(state, civId, cityId);
    const cityGold = (projected.gold + (wonderCityBonuses.gold ?? 0)) * (1 + (empireTechPercents.gold ?? 0) / 100);
    grossGold += blockadedCityIds.has(cityId) ? cityGold * 0.75 : cityGold;
    // #1338: the Imperial Levy is a flat, capped per-city bonus. Added outside the
    // blockade multiplier (it is a separate extraction, not city trade income) and
    // read from the one levy definition so UI/AI/economy cannot drift.
    const city = state.cities[cityId];
    if (city) grossGold += getCityLevyGoldBonus(city);
  }

  const wonderCivBonuses = getLegendaryWonderCivYieldBonus(state, civId);
  grossGold += wonderCivBonuses.gold ?? 0;
  const npCivBonuses = getNationalProjectCivYieldBonus(state, civId);
  grossGold += npCivBonuses.gold ?? 0;
  grossGold += getCivLuxuryTechGold(civ.techState.completed, getCivHappinessFromResources(state, civId));
  grossGold += getEmpireFlatTechYields(civ.techState.completed).gold;
  grossGold += getRoadTileTechGold(civ.techState.completed, getOwnedRoadTileCount(state, civId));
  grossGold += getConnectedCityTechGold(civ.techState.completed, getCitiesConnectedToCapital(state, civId).size);

  const completedWonderCount = Object.values(state.completedLegendaryWonders ?? {})
    .filter(wonder => wonder.ownerId === civId).length;
  grossGold += getCivWonderTechGold(civ.techState.completed, completedWonderCount);

  const routePartnerCivIds = new Set<string>();
  for (const route of state.marketplace?.tradeRoutes ?? []) {
    const routeFromCity = state.cities[route.fromCityId];
    const routeToCity = state.cities[route.toCityId];
    let partnerCivId: string | undefined;
    if (routeFromCity?.owner === civId && route.foreignCivId) {
      partnerCivId = route.foreignCivId;
    } else if (routeToCity?.owner === civId && routeFromCity && routeFromCity.owner !== civId) {
      partnerCivId = routeFromCity.owner;
    }
    if (!partnerCivId || !state.civilizations[partnerCivId]) continue;
    if (isAtWar(civ.diplomacy, partnerCivId)) continue;
    routePartnerCivIds.add(partnerCivId);
  }
  grossGold += getCivRoutePartnerTechGold(civ.techState.completed, routePartnerCivIds.size);

  if (civDef?.bonusEffect.type === 'allied_kingdoms') {
    const allianceCount = civ.diplomacy.treaties.filter(treaty => treaty.type === 'alliance').length;
    grossGold += allianceCount * civDef.bonusEffect.allianceYieldBonus;
  }

  for (const treaty of civ.diplomacy.treaties) {
    if (treaty.type === 'trade_agreement' && treaty.goldPerTurn) {
      grossGold += treaty.goldPerTurn;
    }
  }

  if (state.marketplace) {
    const earningRoutes = state.marketplace.tradeRoutes.filter(route =>
      state.cities[route.fromCityId]?.owner === civId
      && !blockadedCityIds.has(route.fromCityId)
      && !blockadedCityIds.has(route.toCityId),
    );
    grossGold += processTradeRouteIncome(earningRoutes, state);
    // Persia "Silk Road" / the custom Trade Dominance trait (#1692 A5): a flat bonus per route that is
    // earning this turn, so a blockaded route pays neither its income nor the bonus.
    if (civDef?.bonusEffect.type === 'trade_route_bonus') {
      grossGold += earningRoutes.length * civDef.bonusEffect.bonusGold;
    }
  }

  grossGold += getClaimedTrophyGoldPerTurn(state, civId);
  grossGold += getReligionTithesGold(state, civId);

  return grossGold;
}

/**
 * The five civ-wide gold credits the round must settle but no city's yields contain:
 * national-project civ gold, the Tithes boon, postal-service road gold,
 * connected-city rail gold and the Imperial Levy. Lives here - next to
 * `projectCivGrossGold`, reading the exact same helpers - so the per-civ
 * crediting step needs ONE import instead of five, and display and settlement
 * cannot drift.
 */
export function getCivWideGoldCredits(state: GameState, civId: string): number {
  const civ = state.civilizations[civId];
  if (!civ) return 0;
  let credits = 0;
  // #1338: the levy is a flat per-city extraction outside the city-yield
  // multipliers, exactly as the projection adds it.
  for (const cityId of civ.cities) {
    const city = state.cities[cityId];
    if (city) credits += getCityLevyGoldBonus(city);
  }
  credits += getNationalProjectCivYieldBonus(state, civId).gold ?? 0;
  credits += getRoadTileTechGold(civ.techState.completed, getOwnedRoadTileCount(state, civId));
  credits += getConnectedCityTechGold(civ.techState.completed, getCitiesConnectedToCapital(state, civId).size);
  credits += getReligionTithesGold(state, civId);
  return credits;
}

export function calculateCivEconomy(
  state: GameState,
  civId: string,
  options: CalculateCivEconomyOptions = {},
): EconomyProjection {
  const civ = state.civilizations[civId];
  const modifiers = options.pirateModifiers ?? { plunderByCiv: {}, blockadedCityIds: [] };
  const modifiedProjectedGross = projectCivGrossGold(state, civId, modifiers);
  // #1126: `baseProjectedGross` (the un-modified projection) is only ever read to
  // compute a delta when the caller overrides `grossGoldPerTurn` -- every real
  // production call site (getRushBuyQuote, city-panel.ts, hud-controller.ts,
  // quest-objective-system.ts, pirate-actions.ts) omits it, so recomputing the
  // whole civ-wide, O(cities) projection a second time was pure discarded work on
  // every single call. Only the tests that exercise the override actually need it.
  const grossGoldIncome = options.grossGoldPerTurn === undefined
    ? modifiedProjectedGross
    : options.grossGoldPerTurn + (modifiedProjectedGross - projectCivGrossGold(state, civId));
  const baseBreakdown = calculateMaintenance(state, civId);
  const breakdown = {
    ...baseBreakdown,
    buildingUpkeep: options.maintenanceOverride?.buildingUpkeep ?? baseBreakdown.buildingUpkeep,
    unitUpkeep: options.maintenanceOverride?.unitUpkeep ?? baseBreakdown.unitUpkeep,
  };
  const buildingMaintenance = breakdown.buildingUpkeep;
  const unitMaintenance = breakdown.unitUpkeep;
  const totalMaintenance = buildingMaintenance + unitMaintenance;
  const netGoldPerTurn = grossGoldIncome - totalMaintenance;
  const safeGold = typeof civ?.gold === 'number' && Number.isFinite(civ.gold) ? civ.gold : 0;
  const rawPlunder = modifiers.plunderByCiv[civId] ?? 0;
  const safePlunder = Number.isFinite(rawPlunder) ? Math.max(0, rawPlunder) : 0;
  const startingGold = Math.max(0, safeGold - safePlunder);
  const endingGold = Math.max(0, startingGold + netGoldPerTurn);
  const unpaidMaintenance = Math.max(0, totalMaintenance - (startingGold + grossGoldIncome));
  const strainLevel = getTreasuryStrainLevel(unpaidMaintenance, totalMaintenance);

  return {
    civId,
    turn: state.turn,
    startingGold,
    endingGold,
    grossGoldPerTurn: grossGoldIncome,
    grossGoldIncome,
    maintenanceGoldPerTurn: totalMaintenance,
    buildingMaintenance,
    unitMaintenance,
    totalMaintenance,
    netGoldPerTurn,
    projectedGold: endingGold,
    unpaidMaintenance,
    strainLevel,
    rushBuyDisabled: strainLevel === 'high' || strainLevel === 'critical',
    breakdown,
  };
}

export function toResolvedEconomyStatus(result: EconomyProjection): EconomyStatus {
  return {
    turn: result.turn,
    grossGoldIncome: result.grossGoldIncome,
    buildingMaintenance: result.buildingMaintenance,
    unitMaintenance: result.unitMaintenance,
    netGoldPerTurn: result.netGoldPerTurn,
    unpaidMaintenance: result.unpaidMaintenance,
    strainLevel: result.strainLevel,
  };
}

export function applyEconomyTurn(
  state: GameState,
  civId: string,
  grossGoldPerTurn: number,
  pirateModifiers?: PirateEconomyModifiers,
): GameState {
  const civ = state.civilizations[civId];
  if (!civ) return state;

  const status = calculateCivEconomy(state, civId, { grossGoldPerTurn, pirateModifiers });
  return {
    ...withMajorCiv(state, civId, current => ({
      ...current,
      gold: status.projectedGold,
    })),
    economyStatusByCiv: {
      ...(state.economyStatusByCiv ?? {}),
      [civId]: toResolvedEconomyStatus(status),
    },
  };
}

export function economyStrainNotices(
  previous: EconomyStatus | undefined,
  current: EconomyStatus,
  civId: string,
): PendingEvent[] {
  if (current.strainLevel === 'none') return [];
  const previousStatus = normalizeEconomyStatus(previous as LegacyEconomyStatus | undefined, civId, current.turn);
  if (
    previousStatus.strainLevel === current.strainLevel
    && previousStatus.unpaidMaintenance === current.unpaidMaintenance
    && previousStatus.turn === current.turn
  ) {
    return [];
  }
  return [{
    type: 'economy:treasury-strain',
    data: {
      civId,
      level: current.strainLevel,
      netGoldPerTurn: current.netGoldPerTurn,
      unpaidMaintenance: current.unpaidMaintenance,
    },
  }];
}

export function getEconomyStatusForCiv(state: GameState, civId: string): EconomyStatus {
  return normalizeEconomyStatus(state.economyStatusByCiv?.[civId], civId, state.turn);
}

export function getProductionLabel(itemId: string): string {
  return BUILDINGS[itemId]?.name
    ?? TRAINABLE_UNITS.find(unit => unit.type === itemId)?.name
    ?? itemId;
}

export function getRushBuyQuote(
  state: GameState,
  civId: string,
  cityId: string,
  precomputedOwnerStatus?: EconomyProjection,
): RushBuyQuote {
  const city = state.cities[cityId];
  const civ = getMajorCiv(state.civilizations, civId);
  // #1125: `calculateCivEconomy` is a pure function of `(state, civId)` -- no
  // per-city input at all -- so a caller checking several of one civ's cities
  // against the SAME unchanged `state` (the AI treasury batch loop) can compute
  // it once and pass it in here, instead of every call re-deriving it. Every
  // other caller (the single-city UI/guidance sites) omits this argument and
  // gets byte-identical behavior to before. See docs/superpowers/specs/
  // 2026-09-18-issue-1125-long-horizon-stability-design.md §5b.
  const ownerStatus = precomputedOwnerStatus ?? calculateCivEconomy(state, civId);

  if (!city || !civ) {
    return { available: false, itemId: null, cost: 0, reason: 'invalid-active-item', message: 'This production item cannot be bought.', status: ownerStatus, missingMaterials: [] };
  }

  // This owned city supplies the survival asset. Elimination still disqualifies its owner.
  if (city.owner !== civId || civ.isEliminated) {
    return { available: false, itemId: null, cost: 0, reason: 'not-owner', message: 'Only the owner can buy production.', status: ownerStatus, missingMaterials: [] };
  }

  const itemId = city.productionQueue[0] ?? null;
  if (!itemId) {
    return { available: false, itemId: null, cost: 0, reason: 'no-active-production', message: 'No active production to buy.', status: ownerStatus, missingMaterials: [] };
  }

  if (itemId.startsWith('legendary:')) {
    return { available: false, itemId, cost: 0, reason: 'wonders-cannot-be-bought', message: 'Wonders cannot be bought.', status: ownerStatus, missingMaterials: [] };
  }

  // #1934: buy only what the turn would let complete. A captured city keeps its captor's queue; the turn drops what the
  // new owner cannot build, and rush-buy had bought it (lh-veteran-medium: a second Sacred Council).
  const itemDenial = queuedItemDenial(state, civId, civ.civType, city, itemId);
  if (itemDenial) {
    return { available: false, itemId, cost: 0, reason: itemDenial, message: QUEUED_ITEM_DENIAL_MESSAGES[itemDenial], status: ownerStatus, missingMaterials: [] };
  }

  if (ownerStatus.strainLevel === 'high' || ownerStatus.strainLevel === 'critical') {
    return {
      available: false,
      itemId,
      cost: 0,
      reason: 'treasury-strain-too-high',
      message: 'Treasury strain is too high.',
      status: ownerStatus,
      missingMaterials: [],
    };
  }

  // #1506 MR09: buying production pays the same hard recipe as natural completion. The quote
  // reports the exact missing rows, and an unfunded item is a typed refusal — never a free buy.
  const projection = getCityMaterialProjection(state, cityId);
  const missingMaterials = projection.missing;
  if (!projection.funded) {
    const summary = missingMaterials
      .map(row => `${row.missing} × ${row.goodId.replace('resource:', '')}`)
      .join(', ');
    return {
      available: false,
      itemId,
      cost: 0,
      reason: 'not-enough-materials',
      message: `Not enough materials: need ${summary}.`,
      status: ownerStatus,
      missingMaterials,
    };
  }

  const cost = getProductionCostForCivItem(state, civId, cityId, itemId);
  if (cost <= 0) {
    return { available: false, itemId, cost: 0, reason: 'invalid-active-item', message: 'This production item cannot be bought.', status: ownerStatus, missingMaterials: [] };
  }

  const safeProgress = Number.isFinite(city.productionProgress) ? Math.max(0, city.productionProgress) : 0;
  const remainingProduction = Math.max(1, cost - safeProgress);
  const rushCost = Math.ceil(remainingProduction * ECONOMY_RULES.rushBuyMultiplier);
  if (!Number.isFinite(civ.gold) || civ.gold < rushCost) {
    return {
      available: false,
      itemId,
      cost: rushCost,
      reason: 'not-enough-gold',
      message: `Not enough gold: need ${rushCost}.`,
      status: ownerStatus,
      missingMaterials: [],
    };
  }

  return {
    available: true,
    itemId,
    occurrence: city.productionMaterials?.activeOccurrence ?? 0,
    cost: rushCost,
    reason: null,
    message: null,
    status: ownerStatus,
    missingMaterials: [],
  };
}

export function formatGoldHudText(status: EconomyStatus | EconomyProjection, currentGold: number): string {
  const sign = status.netGoldPerTurn >= 0 ? '+' : '';
  const base = `${currentGold} (${sign}${status.netGoldPerTurn} net)`;
  if (status.strainLevel === 'critical') return `${base} · Critical strain`;
  if (status.strainLevel === 'high') return `${base} · Rush-buy blocked`;
  if (status.strainLevel === 'low') return `${base} · Treasury strain`;
  return base;
}

export function formatMaintenanceTooltip(status: EconomyStatus | EconomyProjection): string {
  const buildingMaintenance = 'buildingMaintenance' in status ? status.buildingMaintenance : 0;
  const unitMaintenance = 'unitMaintenance' in status ? status.unitMaintenance : 0;
  const parts = [
    `Income: ${status.grossGoldIncome}`,
    `Maintenance: -${buildingMaintenance + unitMaintenance}`,
  ];
  if ('breakdown' in status) {
    if (status.breakdown.paidBuildings > 0) {
      parts.push(`${status.breakdown.paidBuildings} paid buildings`);
    }
    if (status.breakdown.paidUnits > 0) {
      parts.push(`${status.breakdown.paidUnits} paid units`);
    }
  }
  if (status.unpaidMaintenance > 0) {
    parts.push(`${status.unpaidMaintenance} unpaid`);
  }
  return parts.join(' | ');
}
