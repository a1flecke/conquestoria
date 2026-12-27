import { requireIndex } from '@/systems/record-entry';
import type { BuildingCategory, City, CityMaturity, GameState } from '@/core/types';
import { getCapitalCityId } from '@/systems/capital-system';
import { CITY_MATURITY_DEFINITIONS } from '@/systems/city-maturity-system';
import { BUILDINGS } from '@/systems/city-system';
import { isCityHpRegenerating } from '@/systems/city-siege-system';
import type { LegendaryWonderMapEntry } from '@/systems/legendary-wonder-map-presentation';
import { resolveCivilizationEra } from '@/systems/tech-definitions';
import { civTypeToFaction } from '@/adapters/renderer/civilization-visual-family';

const SPECIALIZATION_ORDER: BuildingCategory[] = [
  'military',
  'food',
  'production',
  'economy',
  'science',
  'culture',
  'espionage',
];

export interface CityMapPresentation {
  architectureEra: number;
  populationTier: CityMaturity;
  visualFamily: string;
  specializations: BuildingCategory[];
  isCapital: boolean;
  isBreakawayCapital: boolean;
  primaryWonder?: LegendaryWonderMapEntry;
  completedWonderOverflowCount: number;
  visibilityMode: 'live' | 'last-seen';
  // True when the city is below max HP and not currently regenerating (a hostile unit
  // is adjacent) — mirrors the city panel's "Under siege (no regen)" label (#522) via
  // the same isCityHpRegenerating helper so the map badge and panel can never drift.
  underSiege: boolean;
  /**
   * #974: how wrecked the city looks. `underSiege` is binary, so a city at 92 HP and one at
   * 4 HP read identically -- with bombardment now a multi-turn loop, the player needs to see
   * progress on the map, not only in a panel.
   */
  damageTier: 'none' | 'scarred' | 'burning';
}

export interface CityWonderSelection {
  primary?: LegendaryWonderMapEntry;
  completedOverflowCount: number;
}

export function resolvePopulationTier(population: number): CityMaturity {
  let result: CityMaturity = requireIndex(CITY_MATURITY_DEFINITIONS, 0).id;
  for (const definition of CITY_MATURITY_DEFINITIONS) {
    if (population >= definition.populationRequired) result = definition.id;
  }
  return result;
}

export function rankCitySpecializations(city: Pick<City, 'buildings'>): BuildingCategory[] {
  const categoryCounts = new Map<BuildingCategory, number>();
  for (const buildingId of new Set(city.buildings)) {
    const category = BUILDINGS[buildingId]?.category;
    if (!category) continue;
    categoryCounts.set(category, (categoryCounts.get(category) ?? 0) + 1);
  }

  return [...categoryCounts.entries()]
    .sort((a, b) => {
      const countDifference = b[1] - a[1];
      return countDifference || SPECIALIZATION_ORDER.indexOf(a[0]) - SPECIALIZATION_ORDER.indexOf(b[0]);
    })
    .slice(0, 2)
    .map(([category]) => category);
}

export function selectPrimaryCityWonder(entries: readonly LegendaryWonderMapEntry[]): CityWonderSelection {
  const completed = entries
    .filter(entry => entry.state === 'completed')
    .sort((a, b) => b.turnCompleted - a.turnCompleted || a.wonderId.localeCompare(b.wonderId));
  const ownedGhost = entries
    .filter(entry => (
      entry.relationship === 'owned'
      && entry.state === 'under-construction'
      && (entry.progressRatio ?? 0) >= 0.6
    ))
    .sort((a, b) => b.turnCompleted - a.turnCompleted || a.wonderId.localeCompare(b.wonderId))[0];
  const primary = ownedGhost ?? completed[0];

  return {
    primary,
    completedOverflowCount: Math.max(0, completed.length - (primary?.state === 'completed' ? 1 : 0)),
  };
}

/**
 * #974: thresholds chosen against the siege loop rather than arbitrarily. The per-turn
 * bombardment cap is 20 HP, so `scarred` appears after roughly one full turn of shelling and
 * `burning` around the point a city is nearly ready to storm -- the two moments a besieging
 * player actually wants to see at a glance.
 */
export function resolveCityDamageTier(cityHp: number): 'none' | 'scarred' | 'burning' {
  if (cityHp <= 35) return 'burning';
  if (cityHp < 85) return 'scarred';
  return 'none';
}

export function buildLiveCityMapPresentation(
  state: GameState,
  city: City,
  landmarkEntries: readonly LegendaryWonderMapEntry[],
): CityMapPresentation {
  const owner = state.civilizations[city.owner];
  const wonder = selectPrimaryCityWonder(landmarkEntries);
  const isMinorCiv = city.owner.startsWith('mc-');
  const cityHp = city.hp ?? 100;
  return {
    architectureEra: resolveCivilizationEra(owner?.techState.completed ?? []),
    populationTier: resolvePopulationTier(city.population),
    visualFamily: isMinorCiv || !owner ? 'generic' : civTypeToFaction(owner.civType),
    specializations: isMinorCiv ? [] : rankCitySpecializations(city),
    isCapital: getCapitalCityId(state, city.owner) === city.id,
    isBreakawayCapital: owner?.breakaway?.originCityId === city.id,
    primaryWonder: wonder.primary,
    completedWonderOverflowCount: wonder.completedOverflowCount,
    visibilityMode: 'live',
    underSiege: cityHp < 100 && !isCityHpRegenerating(state, city),
    damageTier: resolveCityDamageTier(cityHp),
  };
}

export function buildStaleCityMapPresentation(population: number): CityMapPresentation {
  return {
    architectureEra: 1,
    populationTier: resolvePopulationTier(population),
    visualFamily: 'generic',
    specializations: [],
    isCapital: false,
    isBreakawayCapital: false,
    primaryWonder: undefined,
    completedWonderOverflowCount: 0,
    visibilityMode: 'last-seen',
    // Last-seen (fogged) presentation has no live HP data; a badge here would be
    // stale/misleading, so it's always false.
    damageTier: 'none',
    underSiege: false,
  };
}
