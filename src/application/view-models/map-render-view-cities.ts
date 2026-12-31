import { requireIndex } from '@/kernel/record-entry';
import type { BuildingCategory, City, CityMaturity, GameState } from '@/core/types';
import { getCapitalCityId, MINOR_CIV_DEFINITIONS } from '@/domain/civs';
import { CITY_MATURITY_DEFINITIONS, getOccupiedCityMood } from '@/domain/cities';
import { BUILDINGS } from '@/domain/production';
import { resolveCivilizationEra } from '@/domain/research';
import { getVisibility } from '@/domain/visibility';
import { parseHexKey } from '@/kernel/hex-utils';
import { isCityHpRegenerating } from '@/systems/city-siege-system';
import { getGrandContestTrophyMapEntries, type GrandContestTrophyMapEntry } from '@/systems/grand-contest-presentation';
import { getLoyaltyPressurePresentationForViewer } from '@/systems/loyalty-pressure-presentation';
import { getPirateWatersPresentation } from '@/systems/pirate-presentation';
import { getReligionBadgePresentationForViewer } from '@/systems/religion-badge-presentation';
import { getWorldPressurePresentationForViewer } from '@/systems/world-pressure-presentation';
import { civTypeToFaction } from './civilization-visual-family';
import { getLegendaryWonderMapEntries, type LegendaryWonderMapEntry } from './wonders/legendary-wonder-map-presentation';
import type {
  CityMapPresentation,
  CityRenderProjection,
  PirateBehaviorTierNumber,
  PirateHeadquartersBehaviorMode,
  PirateHeadquartersMapEntity,
  PirateHeadquartersMapPresentation,
  PirateSuspectedRegionMapPresentation,
  RenderBreachedCityMarkerView,
  RenderCityLiveDetails,
  RenderCityView,
} from './map-render-view.types';

const SPECIALIZATION_ORDER: BuildingCategory[] = [
  'military',
  'food',
  'production',
  'economy',
  'science',
  'culture',
  'espionage',
];

const OWNER_COLORS: Record<string, string> = {
  player: '#4a90d9',
  'ai-1': '#d94a4a',
};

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
    damageTier: 'none',
    underSiege: false,
  };
}

function projectLiveCityDetails(city: City, viewerId: string): RenderCityLiveDetails {
  const isOwn = city.owner === viewerId;
  return {
    id: city.id,
    owner: city.owner,
    unrestLevel: city.unrestLevel,
    isOccupied: Boolean(city.occupation),
    occupiedMood: city.occupation ? getOccupiedCityMood(city) : 0,
    // Privacy: never leak a foreign city's production queue or idle conversion into the renderer.
    productionQueue: isOwn ? [...city.productionQueue] : [],
    idleProduction: isOwn && (city.idleProduction === 'gold' || city.idleProduction === 'science')
      ? city.idleProduction
      : undefined,
  };
}

export function projectRenderCities(state: GameState, viewerId: string): RenderCityView[] {
  const vis = state.civilizations[viewerId]?.visibility;
  if (!vis) return [];

  const worldPressureBadgesByCityId = new Map(
    getWorldPressurePresentationForViewer(state, viewerId).cityBadges.map(badge => [badge.cityId, badge.archetype]),
  );
  const loyaltyPressureCityIds = new Set(
    getLoyaltyPressurePresentationForViewer(state, viewerId).cityBadges.map(badge => badge.cityId),
  );
  const religionBadgeByCityId = new Map(
    getReligionBadgePresentationForViewer(state, viewerId).cityBadges.map(badge => [badge.cityId, badge.isOwnFaith]),
  );

  const landmarksByCoord = new Map<string, LegendaryWonderMapEntry[]>();
  for (const entry of getLegendaryWonderMapEntries(state, viewerId)) {
    const key = `${entry.coord.q},${entry.coord.r}`;
    landmarksByCoord.set(key, [...(landmarksByCoord.get(key) ?? []), entry]);
  }

  const trophiesByCoord = new Map<string, GrandContestTrophyMapEntry[]>();
  for (const trophy of getGrandContestTrophyMapEntries(state, viewerId)) {
    const key = `${trophy.coord.q},${trophy.coord.r}`;
    trophiesByCoord.set(key, [...(trophiesByCoord.get(key) ?? []), trophy]);
  }

  const liveProjections: CityRenderProjection[] = Object.values(state.cities)
    .filter(city => getVisibility(vis, city.position) === 'visible')
    .map(city => ({
      name: city.name,
      position: { ...city.position },
      population: city.population,
      owner: city.owner,
      isLive: true,
      liveCityId: city.id,
    }));

  const staleProjections: CityRenderProjection[] = [];
  for (const snapshot of Object.values(vis.lastSeen ?? {})) {
    if (!snapshot.city || getVisibility(vis, snapshot.coord) !== 'fog') continue;
    staleProjections.push({
      name: snapshot.city.name,
      position: { ...snapshot.coord },
      population: snapshot.city.population,
      owner: snapshot.city.owner,
      isLive: false,
    });
  }

  const projections = [...liveProjections, ...staleProjections];
  const projectedKeys = new Set(projections.map(projection => `${projection.position.q},${projection.position.r}`));
  const viewerSpies = Object.values(state.espionage?.[viewerId]?.spies ?? {});
  const result: RenderCityView[] = [];

  for (const projection of projections) {
    const city = projection.liveCityId ? state.cities[projection.liveCityId] : undefined;
    const mcState = projection.isLive && projection.owner.startsWith('mc-') ? state.minorCivs[projection.owner] : null;
    const mcDef = mcState ? MINOR_CIV_DEFINITIONS.find(definition => definition.id === mcState.definitionId) : null;
    const ownerColor = mcDef?.color
      ?? state.civilizations[projection.owner]?.color
      ?? OWNER_COLORS[projection.owner]
      ?? '#888';
    const breakaway = projection.isLive ? state.civilizations[projection.owner]?.breakaway : undefined;
    const minorCivIcon = mcDef?.archetype === 'militaristic'
      ? '⚔️'
      : mcDef?.archetype === 'mercantile'
        ? '🪙'
        : '📜';
    const coordKey = `${projection.position.q},${projection.position.r}`;
    const landmarkEntries = landmarksByCoord.get(coordKey) ?? [];
    const presentation = projection.isLive && city
      ? buildLiveCityMapPresentation(state, city, landmarkEntries)
      : buildStaleCityMapPresentation(projection.population);
    const religionFlag = city ? religionBadgeByCityId.get(city.id) : undefined;

    result.push({
      projection,
      liveDetails: projection.isLive && city ? projectLiveCityDetails(city, viewerId) : undefined,
      presentation,
      ownerColor,
      isMinorCiv: projection.isLive && projection.owner.startsWith('mc-'),
      minorCivIcon,
      breakaway: breakaway ? { status: breakaway.status } : undefined,
      intel: {
        hasEmbeddedSpy: projection.isLive
          && projection.owner === viewerId
          && viewerSpies.some(spy => spy.status === 'embedded' && spy.targetCityId === city?.id),
        hasInfiltratedSpy: projection.isLive
          && viewerSpies.some(spy => (
            spy.infiltrationCityId === city?.id
            && (spy.status === 'stationed' || spy.status === 'on_mission' || spy.status === 'idle')
          )),
      },
      landmarkEntries,
      contestTrophies: trophiesByCoord.get(coordKey) ?? [],
      worldPressureCrisis: city ? worldPressureBadgesByCityId.get(city.id) : undefined,
      loyaltyPressure: city && loyaltyPressureCityIds.has(city.id) ? true : undefined,
      religionBadge: religionFlag !== undefined ? { isOwnFaith: religionFlag } : undefined,
    });
  }

  for (const [coordKey, landmarkEntries] of landmarksByCoord.entries()) {
    if (projectedKeys.has(coordKey)) continue;
    const firstEntry = landmarkEntries[0];
    if (!firstEntry) continue;
    const coord = parseHexKey(coordKey);
    result.push({
      projection: {
        name: firstEntry.cityName ?? firstEntry.label,
        position: coord,
        population: 0,
        owner: firstEntry.ownerId,
        isLive: false,
        renderMode: 'landmark-only',
      },
      presentation: buildStaleCityMapPresentation(0),
      ownerColor: state.civilizations[firstEntry.ownerId]?.color
        ?? OWNER_COLORS[firstEntry.ownerId]
        ?? '#888',
      isMinorCiv: false,
      intel: { hasEmbeddedSpy: false, hasInfiltratedSpy: false },
      landmarkEntries,
    });
  }

  return result;
}

export function projectBreachedCityMarkers(state: GameState, viewerId: string): RenderBreachedCityMarkerView[] {
  const vis = state.civilizations[viewerId]?.visibility;
  if (!vis) return [];
  const markers: RenderBreachedCityMarkerView[] = [];
  for (const city of Object.values(state.cities)) {
    if (!city.breach) continue;
    if (
      city.owner !== viewerId
      && city.breach.byCivId !== viewerId
      && getVisibility(vis, city.position) !== 'visible'
    ) {
      continue;
    }
    markers.push({
      coord: { ...city.position },
      color: city.breach.byCivId === viewerId ? '#ffd27a' : '#ff9a8a',
    });
  }
  return markers;
}

function tierForPirateBehavior(behavior: string | undefined): PirateBehaviorTierNumber {
  if (behavior === 'besieging' || behavior === 'blockading') return 3;
  if (behavior === 'raiding') return 2;
  return 1;
}

function damageForPirateBand(band: 'healthy' | 'worn' | 'damaged' | 'critical' | undefined): 0 | 1 | 2 | 3 {
  if (band === 'critical') return 3;
  if (band === 'damaged') return 2;
  if (band === 'worn') return 1;
  return 0;
}

function behaviorModeForPiratePresentation(
  behavior: string | undefined,
  relocationDirection: string | undefined,
): PirateHeadquartersBehaviorMode {
  if (relocationDirection) return 'relocating';
  if (behavior === 'besieging' || behavior === 'blockading') return 'blockade';
  if (behavior === 'raiding') return 'raid';
  return 'patrol';
}

export function projectPirateHeadquarters(
  state: GameState,
  viewerId: string,
  selectedFactionId: string | null = null,
): PirateHeadquartersMapPresentation {
  const presentation = getPirateWatersPresentation(state, viewerId);
  const entities = presentation.factions.flatMap((faction): PirateHeadquartersMapEntity[] => {
    if (!faction.headquarters || !faction.maritimeStage) return [];
    const liveHq = faction.headquarters.current
      ? state.pirates?.factions[faction.factionId]?.headquarters
      : undefined;
    const flagshipUnitId = liveHq?.kind === 'deep-sea-flotilla' ? liveHq.flagshipUnitId : undefined;
    return [{
      id: `pirate-headquarters-${faction.factionId}`,
      factionId: faction.factionId,
      subtype: faction.headquarters.kind,
      coord: { ...faction.headquarters.position },
      stage: faction.maritimeStage,
      tier: tierForPirateBehavior(faction.behavior),
      mode: faction.headquarters.current ? 'current' : 'last-seen',
      behaviorMode: behaviorModeForPiratePresentation(faction.behavior, faction.plannedRelocationDirection),
      damage: damageForPirateBand(faction.headquarters.integrityBand),
      selected: faction.factionId === selectedFactionId,
      label: faction.headquarters.current ? `${faction.name} headquarters` : `Last known ${faction.name} headquarters`,
      ...(flagshipUnitId ? { flagshipUnitId } : {}),
    }];
  });
  const regions = presentation.factions.flatMap((faction): PirateSuspectedRegionMapPresentation[] => {
    if (faction.level !== 'rumor' || !faction.approximateRegion) return [];
    return [{
      factionId: faction.factionId,
      center: { ...faction.approximateRegion.center },
      radius: faction.approximateRegion.radius,
      label: 'Suspected pirate waters',
      selected: faction.factionId === selectedFactionId,
    }];
  });
  return { entities, regions };
}
