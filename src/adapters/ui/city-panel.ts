import {
  buildProductionCostContext,
  calculateProjectedCityYields,
  cityFollowsOwnFaith,
  getAvailableBuildings,
  getCityTechYields,
  getCityWorkedResourceEffects,
  getContextualProductionCost,
  getOccupiedCityMood,
  getOccupiedCityYieldMultiplier,
  getQueueableProductionForCity,
  getTrainableUnitsForCity,
  getUnrestYieldMultiplier,
} from '@/domain/cities';
import {
  BUILDINGS,
  CIRCULAR_MANUFACTURING_MATERIALS,
  evaluateProductionPrerequisites,
  getCircularManufacturingMaterial,
  TRAINABLE_UNITS,
} from '@/domain/production';
import {
  getCivAvailableResources,
  getFortificationCapacity,
  getResourceAccessBenefit,
  getResourceAccessLabel,
  getResourceEffectLabel,
  RESOURCE_DEFINITIONS,
} from '@/domain/resources';
import { getTradeRouteAssignmentReadiness, isTradeTraderType, resolveTradeOrigin } from '@/systems/trade-route-contract';
import { getRouteCapacity } from '@/systems/trade-route-economy';
import { SESSION_SHOWN_TIPS } from '@/application/advisor-system';
import { mapDistance } from '@/kernel/hex-utils';
import { getVisibility } from '@/domain/visibility';
import { createGameButton } from './ui-kit';
import { mountCityContestPrizes } from './city-panel-contest-prizes';
import { derivePalette, NEUTRAL_FACTION_PALETTE } from '@/application/view-models/faction-palette';
import { buildCityRouteRows, getOutgoingRoutesForCity } from './trade-route-presentation';
import {
  getCompactLegendaryWonderEntriesForCity,
  getLegendaryWonderPresentationForCity,
} from '@/application/view-models/wonders/legendary-wonder-presentation';
import { getLegendaryLandmarkPreviewViewForCity } from '@/application/view-models/wonders/legendary-wonder-landmark-presentation';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { getCrisisYieldMultiplier } from '@/systems/crisis-system';
import { getCityIntrinsicStrength, isCityHpRegenerating } from '@/systems/city-siege-system';
import { getBlockadedCityIds } from '@/systems/blockade-system';
import { getQueueMoveConsequence } from '@/systems/production-decision';
import { describeHeadChangeLoss, headChangeConfirmLabel } from './production-decision-copy';
import { resolveCivilizationEra, TECH_TREE } from '@/domain/research';
import {
  getActiveArmsControlCap,
  getStrategicArsenal,
  getStrategicArsenalCapacity,
  hasManhattanProject,
  isSuperweaponsEnabled,
} from '@/domain/superweapons';
import { getCapitalCityId, requireMajorCiv } from '@/domain/civs';
import { createCityWorkSection } from './city-grid';
import { createCityDistrictsTab } from './city-districts';
import {
  appendBuildControls,
  appendBuildingOptions,
  appendBuiltBuildings,
  appendLockedItem,
  appendLockedSection,
  appendUnitOptions,
  appendWonderAmbitions,
  type LockedItemView,
} from './city-panel-build-list';
import {
  appendCityEconomy,
  appendCityHeading,
  appendCityResources,
  appendCityTabs,
  appendCityYields,
} from './city-panel-header';
import { createSlotIndex } from './dom-slot-index';
import { appendElement, appendText } from '@/adapters/ui/dom-text';
import { appendCityStatusSections } from './city-panel-status-sections';
import {
  appendCurrentProduction,
  appendFuelStatus,
  appendIdleSelector,
  appendProductionQueue,
  type CityProductionContext,
} from './city-panel-production';
import { hydrateLegendaryWonderIcons } from './legendary-wonder-icon';
import {
  calculateCityBuildingMaintenance,
  calculateCivEconomy,
  formatMaintenanceTooltip,
} from '@/systems/economy-system';

import {
  type City,
  type CityPanelCallbacks,
  type CityPanelTab,
  type CityPanelView,
  type GameState,
  type HexCoord,
  type ResourceType,
  mountCityUpgradeSection,
} from './city-panel-helpers';

export type { CityPanelCallbacks, CityPanelView };

const activeCityPanelCleanup = new WeakMap<Element, () => void>();

interface CityPanelLifecycle {
  readonly isActive: () => boolean;
  readonly markMounted: () => void;
  readonly setFrustrationTimer: (timer: ReturnType<typeof setTimeout> | null) => void;
  readonly cancelFrustrationTimer: () => void;
  readonly teardown: () => void;
  readonly guard: <Args extends unknown[]>(fn: (...args: Args) => void) => (...args: Args) => void;
  readonly closeAndRun: (action: () => void) => void;
}

function createCityPanelLifecycle(
  container: HTMLElement,
  panel: HTMLElement,
  cleanupRegistry: WeakMap<Element, () => void>,
): CityPanelLifecycle {
  let panelState: 'active' | 'closed' = 'active';
  let wasConnected = false;
  let frustrationTimer: ReturnType<typeof setTimeout> | null = null;
  const cancelFrustrationTimer = (): void => {
    if (frustrationTimer !== null) {
      clearTimeout(frustrationTimer);
      frustrationTimer = null;
    }
  };
  const isActive = (): boolean =>
    panelState === 'active' && (wasConnected ? panel.isConnected : container.contains(panel));
  const teardown = (): void => {
    panelState = 'closed';
    cancelFrustrationTimer();
    cleanupRegistry.delete(panel);
    panel.remove();
  };
  cleanupRegistry.set(panel, teardown);
  return {
    isActive,
    markMounted: () => { wasConnected = panel.isConnected; },
    setFrustrationTimer: timer => { frustrationTimer = timer; },
    cancelFrustrationTimer,
    teardown,
    guard: fn => (...args) => {
      if (!isActive()) return;
      fn(...args);
    },
    closeAndRun: action => {
      if (!isActive()) return;
      teardown();
      action();
    },
  };
}

/** Close any mounted city panel through its teardown so its timers are cancelled (#1830). */
export function closeCityPanel(container: ParentNode = document): void {
  const existing = container.querySelector('#city-panel');
  if (!existing) return;
  const teardown = activeCityPanelCleanup.get(existing);
  if (teardown) teardown();
  else existing.remove();
}

export function createCityPanel(
  container: HTMLElement,
  city: City,
  state: GameState,
  callbacks: CityPanelCallbacks,
  initialTab: CityPanelTab = 'list',
): HTMLElement {
  return createCityPanelView(container, city, state, callbacks, initialTab).element;
}

export function createCityPanelView(
  container: HTMLElement,
  city: City,
  state: GameState,
  callbacks: CityPanelCallbacks,
  initialTab: CityPanelTab = 'list',
  sharedView?: CityPanelView,
): CityPanelView {
  closeCityPanel(container);
  closeCityPanel(document);
  const panel = document.createElement('div');
  panel.id = 'city-panel';
  panel.style.cssText = 'position:absolute;top:0;left:0;right:0;bottom:0;background:rgba(15,15,25,0.95);z-index:30;overflow-y:auto;padding:16px;padding-bottom:80px;';
  const lifecycle = createCityPanelLifecycle(container, panel, activeCityPanelCleanup);

  let currentTab: CityPanelTab = initialTab;
  const view: CityPanelView = sharedView ?? {
    element: panel,
    update: () => {},
    close: () => {},
  };
  view.element = panel;

  const baseYields = calculateProjectedCityYields(state, city.id);
  const baseYieldMultiplier = Math.min(getUnrestYieldMultiplier(city), getOccupiedCityYieldMultiplier(city));
  const crisisMultiplier = getCrisisYieldMultiplier(state, city.id);
  const yieldMultiplier = {
    food: baseYieldMultiplier * crisisMultiplier.food,
    production: baseYieldMultiplier * crisisMultiplier.production,
    gold: baseYieldMultiplier * crisisMultiplier.gold,
    science: baseYieldMultiplier * crisisMultiplier.science,
  };
  const techYieldParts = getCityTechYields(
    city,
    state.map,
    state.civilizations[city.owner]?.techState.completed ?? [],
    {
      hostsCompletedLegendaryWonder: Object.values(state.completedLegendaryWonders ?? {})
        .some(w => w.cityId === city.id),
    },
  ).parts;
  const yields = {
    food: Math.floor(baseYields.food * yieldMultiplier.food),
    production: Math.floor(baseYields.production * yieldMultiplier.production),
    gold: Math.floor(baseYields.gold * yieldMultiplier.gold),
    science: Math.floor(baseYields.science * yieldMultiplier.science),
  };
  const occupiedMood = getOccupiedCityMood(city);
  const occupiedStatus = city.occupation ? `Occupied: ${city.occupation.turnsRemaining} turns to integrate` : '';
  const occupiedMoodText = occupiedMood === 2 ? 'Very Unhappy' : occupiedMood === 1 ? 'Unhappy' : '';

  // Resource bonus sections: happiness (empire-wide) and yield (per-city)
  const currentCiv = requireMajorCiv(state.civilizations, city.owner, 'createCityPanelView');
  const playerResources = getCivAvailableResources(state, city.owner);
  const happinessResources = RESOURCE_DEFINITIONS.filter(
    d => getResourceAccessBenefit(d).kind === 'happiness' && playerResources.has(d.id as never),
  );
  const workedResourceEffects = getCityWorkedResourceEffects(
    city,
    state.map,
    currentCiv.techState.completed,
  );

  function resourceDisplayName(defId: string, defName: string): string {
    // The "gold" resource name collides with the currency name in context like "+1 gold/turn"
    return defId === 'gold' ? 'Gold deposits' : defName;
  }

  const currentCivEra = resolveCivilizationEra(currentCiv.techState.completed);
  // #984: one canonical, owner-scoped context. The panel only ever opens for a
  // city the current player owns (`map-tap-intent.ts` gates `open-city` on
  // `owner === currentPlayer`), so scoping the reward charges to the owner
  // rather than the viewer shows the same number the owner will actually pay
  // and leaks nothing.
  const productionCostContext = buildProductionCostContext(state, city.owner, city.id);
  const getDisplayedCost = (itemId: string): number =>
    getContextualProductionCost(itemId, productionCostContext);
  // #1220: the Build tab lists exactly what `enqueueCityProduction` will accept (one shared derivation).
  const queueableProduction = getQueueableProductionForCity(state, city.id) ?? { buildings: [], units: [] };
  const availableBuildings = queueableProduction.buildings;
  const cityWonderEntries = getLegendaryWonderPresentationForCity(state, state.currentPlayer, city.id);
  const compactWonderEntries = getCompactLegendaryWonderEntriesForCity(state, state.currentPlayer, city.id, 4);
  const activeLegendaryEntry = city.productionQueue[0]?.startsWith('legendary:')
    ? cityWonderEntries.find(entry => entry.queueItemId === city.productionQueue[0]) ?? null
    : null;
  const cityWonderProject = Object.values(state.legendaryWonderProjects ?? {}).find(project => project.cityId === city.id);
  const economyStatus = calculateCivEconomy(state, city.owner);
  const cityMaintenance = calculateCityBuildingMaintenance(state, city);
  const cityFreeBuildings = cityMaintenance.exemptBuildings.length + cityMaintenance.supportedBuildings.length;
  const maintenanceTooltip = formatMaintenanceTooltip(economyStatus);
  // Build placeholders for dynamic data; style attributes with pure numbers (progress%) are safe
  const buildingIconPalette = state.civilizations[city.owner]?.color
    ? derivePalette(requireMajorCiv(state.civilizations, city.owner, 'createCityPanelView').color)
    : NEUTRAL_FACTION_PALETTE;
  // Every production-list icon wears the city owner's colour (hot seat: the owner of this city, not the viewer).
  const productionIconOwner = { palette: buildingIconPalette, color: state.civilizations[city.owner]?.color ?? null };
  const nationalProjectBuildings = availableBuildings.filter(b => b.nationalProject);
  const regularBuildings = availableBuildings.filter(b => !b.nationalProject);

  const completedTechs = currentCiv.techState.completed;
  const availableUnits = queueableProduction.units;

  // An existing route still needs controls when it came from a scenario or an older save.
  const hasTradeRoutesTech = completedTechs.includes('trade-routes');
  const outgoingTradeRoutes = getOutgoingRoutesForCity(state, city.id);
  const showTradeRoutes = hasTradeRoutesTech || outgoingTradeRoutes.length > 0;
  const tradeRouteCapacity = showTradeRoutes ? getRouteCapacity(state, city.id) : 0;
  const tradeRouteRemainingCapacity = Math.max(0, tradeRouteCapacity - outgoingTradeRoutes.length);
  // Show the trader at its default origin, so the chooser starts from the city in this panel.
  const localTradeUnits = hasTradeRoutesTech && city.owner === state.currentPlayer && tradeRouteRemainingCapacity > 0
    ? Object.values(state.units).flatMap(unit => {
        const readiness = getTradeRouteAssignmentReadiness(state, unit.id, state.currentPlayer);
        if (!readiness.ok && readiness.reason !== 'unit-unavailable') return [];
        if (resolveTradeOrigin(state, unit)?.id !== city.id) return [];
        return [{ unit, ready: readiness.ok }];
      })
    : [];
  // Derived from getTrainableUnitsForCity (the same city-aware eligibility helper used
  // for the Build tab above) filtered to trade-role units — naturally offers Naval
  // Trader for coastal cities and stays generic as new trade lines are added.
  const eligibleTradeUnitTypes = hasTradeRoutesTech
    ? availableUnits.filter(u => isTradeTraderType(u.type))
    : [];

  // Locked items retain explanatory resource and partial-conjunction states.
  const allTechUnlockedUnits = getTrainableUnitsForCity(city, completedTechs, state.map, currentCiv.civType, undefined, cityFollowsOwnFaith(state, city));
  const lockedUnits = allTechUnlockedUnits.filter(u => !availableUnits.some(a => a.type === u.type));

  const allTechUnlockedBuildings = getAvailableBuildings(
    city,
    completedTechs,
    state.map,
    undefined,
    undefined,
    undefined,
    city.owner,
    undefined,
    getCapitalCityId(state, city.owner),
  )
    .filter(b => !b.nationalProject);
  const lockedBuildings = allTechUnlockedBuildings.filter(b => !availableBuildings.some(a => a.id === b.id));

  const partialPrerequisiteUnits = TRAINABLE_UNITS.filter(unit => {
    const prerequisites = evaluateProductionPrerequisites(unit, completedTechs);
    return prerequisites.required.length > 1
      && prerequisites.missing.length > 0
      && !availableUnits.some(available => available.type === unit.type)
      && !lockedUnits.some(locked => locked.type === unit.type)
      && (!unit.civTypeRequired || unit.civTypeRequired === currentCiv.civType);
  });

  const partialPrerequisiteBuildings = Object.values(BUILDINGS).filter(building => {
    const prerequisites = evaluateProductionPrerequisites(building, completedTechs);
    return prerequisites.required.length > 1
      && prerequisites.missing.length > 0
      && !building.nationalProject
      && !city.buildings.includes(building.id)
      && !availableBuildings.some(available => available.id === building.id)
      && !lockedBuildings.some(locked => locked.id === building.id);
  });

  // getAvailableBuildings intentionally excludes buildings whose local building
  // requirements are unmet. Keep those projects visible here with a concrete
  // next step; otherwise a player who has finished every required technology
  // has no way to discover why the project is absent from the Build list.
  const localPrerequisiteBuildings = Object.values(BUILDINGS).filter(building => {
    const prerequisites = evaluateProductionPrerequisites(building, completedTechs);
    const missingBuildings = (building.requiresBuildings ?? [])
      .filter(requiredBuilding => !city.buildings.includes(requiredBuilding));
    return prerequisites.missing.length === 0
      && missingBuildings.length > 0
      && !building.nationalProject
      && !city.buildings.includes(building.id)
      && !availableBuildings.some(available => available.id === building.id)
      && !lockedBuildings.some(locked => locked.id === building.id)
      && !partialPrerequisiteBuildings.some(partial => partial.id === building.id);
  });

  const lockedItems: Array<{
    id: string;
    name: string;
    missingResources: ResourceType[];
    requiredTechs: string[];
    requiredBuildings: string[];
  }> = [
    ...lockedUnits.map(u => ({
      id: u.type,
      name: u.name,
      missingResources: (u.resourceRequired ?? []).filter(r => !playerResources.has(r)),
      requiredTechs: [],
      requiredBuildings: [],
    })),
    ...lockedBuildings.map(b => ({
      id: b.id,
      name: b.name,
      missingResources: (b.resourceRequired ?? []).filter(r => !playerResources.has(r)),
      requiredTechs: [],
      requiredBuildings: [],
    })),
    ...partialPrerequisiteUnits.map(unit => ({
      id: unit.type,
      name: unit.name,
      missingResources: [],
      requiredTechs: evaluateProductionPrerequisites(unit, completedTechs).required,
      requiredBuildings: [],
    })),
    ...partialPrerequisiteBuildings.map(building => ({
      id: building.id,
      name: building.name,
      missingResources: (building.resourceRequired ?? []).filter(r => !playerResources.has(r)),
      requiredTechs: evaluateProductionPrerequisites(building, completedTechs).required,
      requiredBuildings: (building.requiresBuildings ?? [])
        .filter(requiredBuilding => !city.buildings.includes(requiredBuilding)),
    })),
    ...localPrerequisiteBuildings.map(building => ({
      id: building.id,
      name: building.name,
      missingResources: (building.resourceRequired ?? []).filter(r => !playerResources.has(r)),
      requiredTechs: [],
      requiredBuildings: (building.requiresBuildings ?? [])
        .filter(requiredBuilding => !city.buildings.includes(requiredBuilding)),
    })),
  ];

  // #1692 D3: nearest first. An item blocked only by a resource or a local building comes before one waiting on
  // research; among those, the earliest era and then the fewest missing technologies lead, so the preview shows
  // what the player can reach next instead of whatever the catalog happens to list first. Stable otherwise.
  const techEraById = new Map(TECH_TREE.map(tech => [tech.id, tech.era] as const));
  const lockedDistance = (item: typeof lockedItems[number]): [number, number] => {
    const missing = item.requiredTechs.filter(techId => !completedTechs.includes(techId));
    return [Math.max(0, ...missing.map(techId => techEraById.get(techId) ?? 0)), missing.length];
  };
  const lockedOrder = new Map(lockedItems.map((item, index) => [item, index] as const));
  lockedItems.sort((left, right) => {
    const [leftEra, leftCount] = lockedDistance(left);
    const [rightEra, rightCount] = lockedDistance(right);
    return leftEra - rightEra || leftCount - rightCount || lockedOrder.get(left)! - lockedOrder.get(right)!;
  });

  const prerequisiteChecklist = (techIds: readonly string[]): string => techIds
    .map(techId => {
      const name = TECH_TREE.find(tech => tech.id === techId)?.name ?? techId;
      return completedTechs.includes(techId) ? `${name} ✓` : name;
    })
    .join(' + ');

  const buildingPrerequisiteChecklist = (buildingIds: readonly string[]): string => buildingIds
    .map(buildingId => BUILDINGS[buildingId]?.name ?? buildingId)
    .join(' + ');

  const IMPROVEMENT_LABELS: Record<string, string> = { mine: 'Mine', pasture: 'Pasture', quarry: 'Quarry', plantation: 'Plantation', camp: 'Camp', oil_well: 'Oil Well' };

  function buildLockedItemReason(resourceId: ResourceType, techs: readonly string[]): string {
    const def = RESOURCE_DEFINITIONS.find(d => d.id === resourceId);
    if (!def) return String(resourceId);
    const impName = IMPROVEMENT_LABELS[def.requiredImprovement] ?? def.requiredImprovement;
    const lines = [
      `Needs ${def.name}. To get it:`,
      `• Expand your city + build a ${impName} on a nearby ${def.name} tile`,
      `• Send an Expedition to plant a Resource Outpost (no tech wait)`,
    ];
    if (techs.includes('trade-routes')) {
      lines.push(`• Buy access from a known civ (mid-game)`);
    }
    return lines.join('\n');
  }

  function getLockedItemReason(item: typeof lockedItems[number]): string {
    if (item.id === 'warhead') {
      if (!isSuperweaponsEnabled(state)) {
        return 'Superweapons are turned off for this game. Enable them from the pause menu Settings to build this.';
      }
      if (!hasManhattanProject(state, city.owner)) {
        return 'Requires Manhattan Project to be completed anywhere in your empire.';
      }
      // #545 MR6: use the EFFECTIVE cap (min of physical and any active
      // arms-control treaty cap) -- otherwise a civ locked out by a treaty
      // but under physical capacity would see no lock reason at all here,
      // even though arsenalStatusLine's own effective-cap math is why the
      // item moved into the locked list to begin with.
      const physicalCapacity = getStrategicArsenalCapacity(state, city.owner);
      const treatyCap = getActiveArmsControlCap(state, city.owner);
      const capacity = treatyCap !== null ? Math.min(physicalCapacity, treatyCap) : physicalCapacity;
      const current = getStrategicArsenal(currentCiv);
      if (current >= capacity) {
        return treatyCap !== null && treatyCap < physicalCapacity
          ? `Limited by an active arms control pact. Arsenal at ${current}/${capacity}.`
          : `Arsenal at capacity (${current}/${capacity}) — build Nuclear Arsenal or Missile Silo to expand.`;
      }
      // Manhattan Project built and under capacity -- if still locked, it's for an
      // ordinary reason (e.g. missing uranium), handled generically below.
    }
    const requirements: string[] = [];
    if (item.requiredTechs.length > 0) {
      requirements.push(prerequisiteChecklist(item.requiredTechs));
    }
    if (item.requiredBuildings.length > 0) {
      requirements.push(buildingPrerequisiteChecklist(item.requiredBuildings));
    }
    if (requirements.length > 0) {
      const resourceReasons = item.missingResources
        .map(resource => buildLockedItemReason(resource, completedTechs))
        .join('\n\n');
      return resourceReasons.length > 0
        ? `Requires: ${requirements.join(' + ')}\n\n${resourceReasons}`
        : `Requires: ${requirements.join(' + ')}`;
    }
    return item.missingResources.map(resource => buildLockedItemReason(resource, completedTechs)).join('\n\n');
  }

  const LOCKED_SHOW_LIMIT = 3;
  const visibleLockedItems = lockedItems.slice(0, LOCKED_SHOW_LIMIT);
  const hiddenLockedCount = lockedItems.length - visibleLockedItems.length;

  const toLockedView = (item: typeof lockedItems[number]): LockedItemView =>
    ({ id: item.id, name: item.name, reason: getLockedItemReason(item) });
  const landmarkPreview = getLegendaryLandmarkPreviewViewForCity(state, state.currentPlayer, city.id);

  const productionContext: CityProductionContext = {
    city, state, art: callbacks.art, iconOwner: productionIconOwner,
    productionPerTurn: yields.production, getCost: getDisplayedCost, activeLegendaryEntry,
  };

  const cityHp = city.hp ?? 100;
  const cityDamaged = cityHp < 100;
  const cityRegenerating = cityDamaged && isCityHpRegenerating(state, city);
  const siegeHpPct = Math.max(0, cityHp);
  const hpStatusLabel = cityRegenerating
    ? `🩹 Recovering — ${cityHp}/100 HP (+5/turn)`
    : `⚔️ Under siege — ${cityHp}/100 HP (no regen)`;
  // #1333: the blockaded city's OWNER is told the consequence. Derived from
  // authoritative simulation truth (pirates + hostile major-civ warships), never
  // from what this viewer can see -- a third party's panel must not reveal a
  // foreign fleet, so this row only renders for the city's owner.
  const cityIsBlockaded = city.owner === state.currentPlayer
    && getBlockadedCityIds(state).includes(city.id);
  const ownerCivForDefense = state.civilizations[city.owner];
  const defenseRating = ownerCivForDefense
    ? Math.round(getCityIntrinsicStrength(city, ownerCivForDefense.techState.completed, 'land'))
    : 0;
  const fortificationCapacity = city.owner === state.currentPlayer
    ? getFortificationCapacity(state, city.owner)
    : null;
  const strainLabels = { low: 'Low strain', high: 'High strain', critical: 'Critical strain' } as const;
  appendCityHeading(panel, {
    name: city.name,
    population: city.population,
    occupiedStatus: city.occupation ? occupiedStatus : null,
    occupiedMood: occupiedMoodText || null,
    siege: cityDamaged
      ? {
        label: hpStatusLabel,
        color: cityRegenerating ? '#4ade80' : '#f87171',
        barColor: cityRegenerating ? '#4ade80' : '#ef4444',
        percent: siegeHpPct,
      }
      : null,
    blockaded: cityIsBlockaded,
    defense: defenseRating,
    forts: fortificationCapacity,
    canCycleCities: Boolean(callbacks.onPrevCity || callbacks.onNextCity),
  });
  appendCityYields(panel, yields, techYieldParts);
  appendCityResources(
    panel,
    happinessResources.map(def => ({ id: def.id, text: `${def.icon} ${resourceDisplayName(def.id, def.name)} → ${getResourceAccessLabel(def)}` })),
    workedResourceEffects.map(worked => {
      const def = RESOURCE_DEFINITIONS.find(candidate => candidate.id === worked.resource);
      return def ? `${def.icon} ${resourceDisplayName(def.id, def.name)} → ${getResourceEffectLabel(worked.effect)}` : '';
    }),
  );
  appendElement(panel, 'div').dataset.slot = 'contest-prizes';
  appendCityEconomy(panel, {
    freeSupport: `Free support: ${cityFreeBuildings} buildings, ${economyStatus.breakdown.freeUnits} units`,
    paidUpkeep: `Paid upkeep: -${cityMaintenance.upkeep} city / -${economyStatus.unitMaintenance} empire`,
    netTreasury: `Net treasury: ${economyStatus.netGoldPerTurn >= 0 ? '+' : ''}${economyStatus.netGoldPerTurn}/turn`,
    strain: economyStatus.strainLevel === 'none' ? null : strainLabels[economyStatus.strainLevel],
    tooltip: maintenanceTooltip,
  });
  if (showTradeRoutes) {
    appendElement(panel, 'div', 'background:rgba(255,255,255,0.06);border-radius:8px;padding:10px 12px;margin-bottom:16px;')
      .dataset.section = 'trade-routes';
  }
  appendCityStatusSections(panel, { city, state, callbacks, era: currentCivEra });
  appendCityTabs(panel);

  const listContent = appendElement(panel, 'div');
  listContent.id = 'city-list-view';
  appendFuelStatus(listContent, productionContext);
  if (landmarkPreview) {
    const box = appendElement(listContent, 'div', 'background:rgba(232,193,112,0.08);border:1px solid rgba(232,193,112,0.22);border-radius:8px;padding:10px;margin-bottom:12px;');
    box.dataset.section = 'legendary-landmark-preview';
    appendText(box, 'div', 'Legendary landmarks', 'font-weight:bold;font-size:13px;color:#e8c170;margin-bottom:6px;');
    landmarkPreview.items.forEach((item, index) => {
      const line = appendElement(box, 'div', 'font-size:12px;opacity:0.86;');
      line.dataset.landmarkPreview = item.wonderId;
      appendText(line, 'span', item.state === 'under-construction' ? `${item.label} — Under construction` : `${item.label} — Completed`)
        .dataset.text = `landmark-preview-${index}`;
    });
  }
  appendIdleSelector(listContent, productionContext);
  const rushBuy = callbacks.onRushBuyActiveProduction;
  appendCurrentProduction(listContent, productionContext, rushBuy
    ? lifecycle.guard(occurrence => rerenderPanel(rushBuy(city.id, occurrence)))
    : undefined);
  appendProductionQueue(listContent, productionContext);
  if (cityWonderProject) {
    appendText(listContent, 'div', `Wonder carryover: ${cityWonderProject.transferableProduction}`, 'margin-bottom:12px;font-size:12px;opacity:0.75;');
  }
  appendBuiltBuildings(listContent, { city, state, art: callbacks.art, palette: buildingIconPalette, era: currentCivEra });

  const build = appendElement(listContent, 'div');
  appendText(build, 'h3', 'Build', 'font-size:14px;margin:0 0 8px;');
  appendBuildControls(build);
  appendBuildingOptions(build, productionContext, nationalProjectBuildings, regularBuildings);
  appendWonderAmbitions(build, productionContext, compactWonderEntries);
  appendUnitOptions(build, productionContext, availableUnits, completedTechs);
  appendLockedSection(build, productionContext, visibleLockedItems.map(toLockedView), hiddenLockedCount);

  for (const id of ['city-districts-view', 'city-citizens-view']) appendElement(panel, 'div', 'display:none;').id = id;
  // One walk for every id lookup, taken once the whole skeleton exists.
  const slot = createSlotIndex(panel);
  const byId = <T extends HTMLElement>(id: string): T | null => slot('id', id) as T | null;

  mountCityContestPrizes(panel, state, city.owner); // #2045: the panel only opens for the viewer's own city

  hydrateLegendaryWonderIcons(panel);
  container.appendChild(panel);
  lifecycle.markMounted();

  // This choice belongs to the owning empire, not the host city. Keep it scoped to
  // the active human player so a hot-seat handoff never exposes another player's
  // unfinished decision or offers an automatic default.
  const circularChoiceKey = `${city.owner}:circular_manufacturing_network`;
  const hasCircularNetwork = Boolean(state.builtNationalProjects?.[circularChoiceKey]);
  const circularMaterial = getCircularManufacturingMaterial(state, city.owner);
  if (hasCircularNetwork && !circularMaterial && city.owner === state.currentPlayer && currentCiv.isHuman) {
    const choiceSection = document.createElement('section');
    choiceSection.dataset.circularMaterialChoice = 'true';
    choiceSection.style.cssText = 'background:rgba(104,184,136,0.12);border:1px solid rgba(104,184,136,0.45);border-radius:8px;padding:10px 12px;margin:0 0 16px;font-size:12px;';
    const title = document.createElement('div');
    title.textContent = 'Circular Manufacturing Network: choose one material substitute';
    title.style.cssText = 'font-weight:bold;color:#9bd3a8;margin-bottom:4px;';
    choiceSection.appendChild(title);
    const description = document.createElement('div');
    description.textContent = 'It gives its normal cost advantage whenever that material would help, but never bypasses a unit or building requirement.';
    description.style.cssText = 'opacity:0.8;margin-bottom:8px;';
    choiceSection.appendChild(description);
    for (const material of CIRCULAR_MANUFACTURING_MATERIALS) {
      const label = RESOURCE_DEFINITIONS.find(def => def.id === material)?.name ?? material;
      const button = createGameButton(label, 'secondary');
      button.dataset.circularMaterial = material;
      button.style.margin = '0 6px 6px 0';
      button.addEventListener('click', lifecycle.guard(() => callbacks.onChooseCircularManufacturingMaterial?.(material)));
      choiceSection.appendChild(button);
    }
    panel.insertBefore(choiceSection, panel.firstChild);
  }

  // #545 MR4 §14 stage 1: Prepare Strategic Launch action for a Missile Silo,
  // same hot-seat scoping as the Circular Manufacturing choice above.
  if (isSuperweaponsEnabled(state) && city.buildings.includes('missile_silo') && city.owner === state.currentPlayer && currentCiv.isHuman) {
    const arsenal = getStrategicArsenal(currentCiv);
    const capacity = getStrategicArsenalCapacity(state, currentCiv.id);
    const launchSection = document.createElement('section');
    launchSection.dataset.role = 'strategic-launch-action';
    launchSection.style.cssText = 'background:rgba(200,60,40,0.10);border:1px solid rgba(200,60,40,0.4);border-radius:8px;padding:10px 12px;margin:0 0 16px;font-size:12px;';
    const launchTitle = document.createElement('div');
    launchTitle.textContent = `Strategic Arsenal: ${arsenal} / ${capacity} warheads`;
    launchTitle.style.cssText = 'font-weight:bold;color:#e8917a;margin-bottom:4px;';
    launchSection.appendChild(launchTitle);
    const launchButton = createGameButton('Prepare Strategic Launch', 'danger', { disabled: arsenal < 1 });
    launchButton.dataset.action = 'prepare-strategic-launch';
    launchButton.addEventListener('click', lifecycle.guard(() => {
      if (arsenal < 1 || launchButton.disabled) return;
      callbacks.onPrepareStrategicLaunch?.(city.id);
    }));
    launchSection.appendChild(launchButton);
    if (arsenal < 1) {
      const launchReason = document.createElement('div');
      launchReason.textContent = 'No warheads in arsenal.';
      launchReason.style.cssText = 'opacity:0.7;margin-top:6px;';
      launchSection.appendChild(launchReason);
    }
    panel.insertBefore(launchSection, panel.firstChild);
  }

  // Trade Routes Overhaul (#553 MR4/4) — populate the Trade Routes section placeholder.
  // Built with real DOM nodes (textContent-safe) rather than an HTML string, sharing
  // buildCityRouteRows with marketplace-panel.ts so the route rows never drift.
  if (showTradeRoutes) {
    const tradeSection = panel.querySelector<HTMLElement>('[data-section="trade-routes"]');
    if (tradeSection) {
      const heading = document.createElement('div');
      heading.textContent = 'Trade Routes';
      heading.style.cssText = 'font-size:13px;font-weight:bold;color:#e8c170;margin-bottom:6px;';
      tradeSection.appendChild(heading);

      const helpText = document.createElement('div');
      helpText.textContent = hasTradeRoutesTech
        ? 'Train a trade unit, then use Establish Route to start a new route.'
        : 'Research Trade Routes to start new routes.';
      helpText.style.cssText = 'font-size:11px;opacity:0.7;margin-bottom:8px;';
      tradeSection.appendChild(helpText);

      const onSelectUnit = callbacks.onSelectUnit ? lifecycle.guard(callbacks.onSelectUnit) : undefined;
      const onRouteControl = callbacks.onRouteControl ? lifecycle.guard(callbacks.onRouteControl) : undefined;
      const routeRows = buildCityRouteRows(state, city.id, onSelectUnit, onRouteControl);
      if (routeRows) {
        tradeSection.appendChild(routeRows);
      } else {
        const empty = document.createElement('div');
        empty.textContent = 'No active routes from this city.';
        empty.style.cssText = 'font-size:12px;opacity:0.5;padding:4px 0;';
        tradeSection.appendChild(empty);
      }

      const capacityLine = document.createElement('div');
      capacityLine.textContent = `Route capacity: ${outgoingTradeRoutes.length}/${tradeRouteCapacity}`;
      capacityLine.style.cssText = 'font-size:11px;opacity:0.7;margin-top:6px;';
      tradeSection.appendChild(capacityLine);

      if (tradeRouteRemainingCapacity > 0) {
        if (localTradeUnits.length > 0) {
          for (const { unit, ready } of localTradeUnits) {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-top:6px;gap:8px;';
            const label = document.createElement('span');
            label.style.cssText = 'font-size:12px;';
            const name = UNIT_DEFINITIONS[unit.type].name;
            label.textContent = ready ? `${name} ready to establish a route` : `${name} can establish a route next turn`;
            row.appendChild(label);
            if (ready && callbacks.onEstablishRoute) {
              const btn = createGameButton('Establish Route', 'primary');
              btn.style.fontSize = '11px';
              btn.style.padding = '4px 10px';
              btn.addEventListener('click', lifecycle.guard(() => callbacks.onEstablishRoute!(unit.id)));
              row.appendChild(btn);
            }
            tradeSection.appendChild(row);
          }
        } else if (eligibleTradeUnitTypes.length > 0) {
          const prompt = document.createElement('div');
          const names = eligibleTradeUnitTypes.map(u => u.name).join(', ');
          prompt.textContent = `Train ${names} to start a new route.`;
          prompt.style.cssText = 'font-size:11px;color:#d9a25c;margin-top:6px;';
          tradeSection.appendChild(prompt);
        }
      }
    }
  }

  // Insert 📍 Find missing resources button into the locked section header
  if (lockedItems.some(item => item.missingResources.length > 0)) {
    const lockedSection = panel.querySelector('[data-section="locked-items"]');
    if (lockedSection) {
      const sectionHeader = lockedSection.firstElementChild as HTMLElement | null;
      if (sectionHeader) {
        sectionHeader.style.display = 'flex';
        sectionHeader.style.alignItems = 'center';
        sectionHeader.style.justifyContent = 'space-between';
        sectionHeader.style.gap = '8px';
        const findBtn = createGameButton('📍 Find missing resources', 'ghost');
        findBtn.dataset.findResourcesBtn = 'true';
        findBtn.style.fontSize = '11px';
        findBtn.style.padding = '4px 8px';
        sectionHeader.appendChild(findBtn);

        findBtn.addEventListener('click', () => {
          if (!lifecycle.isActive()) return;
          const highlights: HexCoord[] = [];
          const toasts: Array<{ message: string; type: 'info' | 'warning' }> = [];
          const seenResources = new Set<ResourceType>();
          const visibility = state.civilizations[state.currentPlayer]?.visibility;

          for (const item of lockedItems) {
            for (const resourceId of item.missingResources) {
              if (seenResources.has(resourceId)) continue;
              seenResources.add(resourceId);

              let nearestCoord: HexCoord | null = null;
              let nearestDist = Infinity;
              for (const tile of Object.values(state.map.tiles)) {
                if (tile.resource !== resourceId) continue;
                const tileVis = visibility ? getVisibility(visibility, tile.coord) : 'unexplored';
                if (tileVis !== 'visible' && tileVis !== 'fog') continue;
                const dist = mapDistance(state.map, city.position, tile.coord);
                if (dist < nearestDist) {
                  nearestDist = dist;
                  nearestCoord = tile.coord;
                }
              }

              const def = RESOURCE_DEFINITIONS.find(d => d.id === resourceId);
              const resourceName = def?.name ?? String(resourceId);
              const impName = def ? (IMPROVEMENT_LABELS[def.requiredImprovement] ?? def.requiredImprovement) : '';

              if (nearestCoord) {
                highlights.push(nearestCoord);
                const lines = [
                  `${resourceName} spotted! To acquire it:`,
                  `• Expand your city + build a ${impName} on that tile`,
                  `• Send an Expedition to plant a Resource Outpost there (no tech wait)`,
                ];
                if (completedTechs.includes('trade-routes')) {
                  lines.push(`• Buy access from a known civ (mid-game)`);
                }
                toasts.push({ message: lines.join('\n'), type: 'info' });
              } else {
                toasts.push({ message: `No ${resourceName} spotted yet — keep exploring!`, type: 'warning' });
              }
            }
          }

          lifecycle.closeAndRun(() => {
            callbacks.onFindResources?.(highlights, toasts);
            callbacks.onClose();
          });
        });
      }
    }
  }

  const rerenderPanel = (nextState: GameState | void = state, nextTab: CityPanelTab = currentTab) => {
    // A committed-state subscriber may already have replaced this element; its own instance owns rendering.
    if (!lifecycle.isActive()) return;
    currentTab = nextTab;
    const renderState = nextState ?? state;
    const refreshedCity = renderState.cities[city.id];
    if (!refreshedCity) {
      lifecycle.closeAndRun(() => callbacks.onClose());
      return;
    }

    lifecycle.teardown();
    createCityPanelView(container, refreshedCity, renderState, callbacks, nextTab, view);
  };

  view.update = (nextState: GameState) => {
    rerenderPanel(nextState, currentTab);
  };
  view.close = () => {
    lifecycle.teardown();
  };

  // Locked-item frustration tip: suggest unlocking the top missing resource after 5 s.
  const actionableLocked = callbacks.onTip ? lockedItems.find(it => it.missingResources.length > 0) : undefined;
  if (actionableLocked && callbacks.onTip) {
    const onTip = callbacks.onTip;
    lifecycle.setFrustrationTimer(setTimeout(() => {
      lifecycle.setFrustrationTimer(null);
      if (!lifecycle.isActive()) return;
      const resourceId = actionableLocked.missingResources[0];
      const tipId = `locked-frustration-${resourceId}`;
      if (SESSION_SHOWN_TIPS.has(tipId)) return;
      SESSION_SHOWN_TIPS.add(tipId);
      const resourceName = RESOURCE_DEFINITIONS.find(d => d.id === resourceId)?.name ?? String(resourceId);
      onTip(`To unlock ${actionableLocked.name}, you need ${resourceName}. Train an Expedition to find and claim a nearby deposit!`);
    }, 5000));
  }

  byId('city-close')?.addEventListener('click', () => lifecycle.closeAndRun(() => callbacks.onClose()));
  if (callbacks.onPrevCity) byId('city-prev')?.addEventListener('click', () => lifecycle.closeAndRun(() => callbacks.onPrevCity!()));
  if (callbacks.onNextCity) byId('city-next')?.addEventListener('click', () => lifecycle.closeAndRun(() => callbacks.onNextCity!()));

  panel.querySelectorAll('.build-item').forEach(el => {
    el.addEventListener('click', lifecycle.guard(() => {
      const itemId = (el as HTMLElement).dataset.itemId!;
      const wasIdle = city.productionQueue.length === 0;
      const nextState = callbacks.onBuild(city.id, itemId);
      rerenderPanel(nextState);
      if (wasIdle && nextState) {
        view.element.querySelector<HTMLElement>('[data-current-production-summary]')?.focus();
      }
    }));
  });

  const buildFilterButtons = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-build-filter]'));
  const buildSearchInput = panel.querySelector<HTMLInputElement>('[data-city-build-search="true"]');
  const buildEmptyNotice = panel.querySelector<HTMLElement>('[data-city-build-empty="true"]');
  const buildClearBtn = panel.querySelector<HTMLButtonElement>('[data-clear-build-filter="true"]');
  const unitsHeading = panel.querySelector<HTMLElement>('[data-section="trainable-units-heading"]');
  let activeBuildFilter: 'all' | 'buildings' | 'units' = 'all';

  const applyBuildFilter = () => {
    if (!lifecycle.isActive()) return;
    const query = (buildSearchInput?.value ?? '').trim().toLowerCase();
    for (const btn of buildFilterButtons) {
      const pressed = btn.dataset.buildFilter === activeBuildFilter;
      btn.setAttribute('aria-pressed', String(pressed));
      btn.style.background = pressed ? 'rgba(232,193,112,0.22)' : 'rgba(255,255,255,0.08)';
      btn.style.borderColor = pressed ? 'rgba(232,193,112,0.55)' : 'rgba(255,255,255,0.18)';
      btn.style.color = pressed ? '#f6d88b' : '#fff';
    }
    let visibleCount = 0;
    let visibleUnits = 0;
    panel.querySelectorAll<HTMLButtonElement>('button.build-item').forEach(item => {
      const cat = item.dataset.buildCategory;
      const matchesCat = activeBuildFilter === 'all'
        || (activeBuildFilter === 'buildings' && cat === 'building')
        || (activeBuildFilter === 'units' && cat === 'unit');
      const matchesQuery = query.length === 0 || (item.textContent).toLowerCase().includes(query);
      const visible = matchesCat && matchesQuery;
      item.hidden = !visible;
      if (visible) {
        visibleCount += 1;
        if (cat === 'unit') visibleUnits += 1;
      }
    });
    if (unitsHeading) unitsHeading.hidden = visibleUnits === 0;
    if (buildEmptyNotice) buildEmptyNotice.hidden = visibleCount > 0;
  };

  for (const btn of buildFilterButtons) {
    btn.addEventListener('click', lifecycle.guard(() => {
      const filter = btn.dataset.buildFilter;
      if (filter === 'all' || filter === 'buildings' || filter === 'units') {
        activeBuildFilter = filter;
        applyBuildFilter();
      }
    }));
  }
  buildSearchInput?.addEventListener('input', applyBuildFilter);
  buildClearBtn?.addEventListener('click', lifecycle.guard(() => {
    activeBuildFilter = 'all';
    if (buildSearchInput) buildSearchInput.value = '';
    applyBuildFilter();
    buildSearchInput?.focus();
  }));

  const openWonderPanelAndClose = () => lifecycle.closeAndRun(() => callbacks.onOpenWonderPanel(city.id));
  panel.querySelectorAll<HTMLElement>('[data-wonder-card]').forEach(el => el.addEventListener('click', openWonderPanelAndClose));
  panel.querySelector<HTMLElement>('[data-locked-show-more]')?.addEventListener('click', lifecycle.guard(() => {
    const btn = panel.querySelector<HTMLElement>('[data-locked-show-more]');
    if (!btn) return;
    const hiddenItems = lockedItems.slice(LOCKED_SHOW_LIMIT);
    const rows = document.createElement('div');
    for (const item of hiddenItems) appendLockedItem(rows, productionContext, toLockedView(item), true);
    btn.before(...rows.childNodes);
    btn.remove();
  }));
  panel.querySelector<HTMLElement>('[data-open-wonder-panel]')?.addEventListener('click', openWonderPanelAndClose);
  panel.querySelector<HTMLElement>('[data-open-active-wonder-journal]')?.addEventListener('click', openWonderPanelAndClose);

  panel.querySelectorAll('[data-queue-action]').forEach(el => {
    el.addEventListener('click', event => {
      event.stopPropagation();
      if (!lifecycle.isActive()) return;
      const action = (el as HTMLElement).dataset.queueAction;
      const index = Number((el as HTMLElement).dataset.queueIndex);

      if (!Number.isInteger(index)) {
        return;
      }

      if (action === 'remove') {
        const nextState = callbacks.onRemoveQueueItem?.(city.id, index);
        rerenderPanel(nextState);
        return;
      }

      if (action === 'up' && index > 0) {
        // Replacing the active item erases its stored production. Say so with a second, explicit tap -- but only
        // when something would really be lost; every other reorder stays a single tap.
        const progressLost = getQueueMoveConsequence(city, index, index - 1).progressLost;
        const button = el as HTMLButtonElement;
        if (progressLost > 0 && button.dataset.armed !== 'true') {
          button.dataset.armed = 'true';
          button.textContent = headChangeConfirmLabel(progressLost);
          button.setAttribute('aria-label', `Confirm: ${describeHeadChangeLoss(progressLost) ?? ''}`);
          return;
        }
        const nextState = callbacks.onMoveQueueItem?.(city.id, index, index - 1);
        rerenderPanel(nextState);
        return;
      }

      if (action === 'down' && index < city.productionQueue.length - 1) {
        const nextState = callbacks.onMoveQueueItem?.(city.id, index, index + 1);
        rerenderPanel(nextState);
      }
    });
  });

  panel.querySelectorAll<HTMLButtonElement>('[data-appease]').forEach(btn => {
    btn.addEventListener('click', lifecycle.guard(() => {
      if (btn.disabled) return;
      rerenderPanel(callbacks.onAppeaseFaction?.(city.id));
    }));
  });

  panel.querySelectorAll<HTMLButtonElement>('[data-set-levy]').forEach(btn => {
    btn.addEventListener('click', lifecycle.guard(() => {
      if (btn.disabled) return;
      const [cityId, mode] = btn.dataset.setLevy?.split(':') ?? [];
      if (!cityId || !mode) return;
      rerenderPanel(callbacks.onSetCityLevy?.(cityId, mode === 'on'));
    }));
  });

  panel.querySelectorAll<HTMLButtonElement>('[data-concede]').forEach(btn => {
    btn.addEventListener('click', lifecycle.guard(() => {
      if (btn.disabled) return;
      rerenderPanel(callbacks.onConcedeToMovement?.(city.id));
    }));
  });

  panel.querySelectorAll<HTMLButtonElement>('[data-quarantine-crisis]').forEach(btn => {
    btn.addEventListener('click', lifecycle.guard(() => {
      if (btn.disabled) return;
      const [crisisId, cityId] = btn.dataset.quarantineCrisis?.split(':') ?? [];
      if (!crisisId || !cityId) return;
      rerenderPanel(callbacks.onQuarantineCrisis?.(crisisId, cityId));
    }));
  });

  panel.querySelectorAll<HTMLButtonElement>('[data-remedy-crisis]').forEach(btn => {
    btn.addEventListener('click', lifecycle.guard(() => {
      if (btn.disabled) return;
      const [crisisId, cityId] = btn.dataset.remedyCrisis?.split(':') ?? [];
      if (!crisisId || !cityId) return;
      rerenderPanel(callbacks.onRemedyCrisis?.(crisisId, cityId));
    }));
  });

  panel.querySelectorAll<HTMLButtonElement>('[data-empire-contain-crisis]').forEach(btn => {
    btn.addEventListener('click', lifecycle.guard(() => {
      if (btn.disabled) return;
      rerenderPanel(callbacks.onEmpireContainment?.(btn.dataset.empireContainCrisis!));
    }));
  });

  panel.querySelectorAll<HTMLElement>('[data-idle-mode]').forEach(btn => {
    btn.addEventListener('click', lifecycle.guard(() => {
      const raw = btn.dataset.idleMode;
      const mode = raw === 'gold' || raw === 'science' ? raw : null;
      rerenderPanel(callbacks.onSetIdleProduction?.(city.id, mode));
    }));
  });

  // Tab switching
  const listTab = byId('tab-list') as HTMLElement;
  const districtsTab = byId('tab-districts') as HTMLElement;
  const citizensTab = byId('tab-citizens') as HTMLElement;
  const wondersTab = byId('tab-wonders') as HTMLElement;
  const listView = byId('city-list-view') as HTMLElement;
  const districtsView = byId('city-districts-view') as HTMLElement;
  const citizensView = byId('city-citizens-view') as HTMLElement;

  const ALL_VIEWS = [listView, districtsView, citizensView];
  const ALL_TABS = [listTab, districtsTab, citizensTab, wondersTab];
  const ACTIVE_BG = 'rgba(255,255,255,0.15)';
  const INACTIVE_BG = 'rgba(255,255,255,0.05)';

  const deactivateAll = () => {
    for (const v of ALL_VIEWS) v.style.display = 'none';
    for (const t of ALL_TABS) {
      t.style.background = INACTIVE_BG;
      t.style.fontWeight = 'normal';
      // The three view switchers are toggle buttons; "Legendary Wonders" opens another panel and has no state.
      if (t.hasAttribute('aria-pressed')) t.setAttribute('aria-pressed', 'false');
    }
  };

  const activateListTab = () => {
    currentTab = 'list';
    deactivateAll();
    listView.style.display = 'block';
    listTab.style.background = ACTIVE_BG;
    listTab.style.fontWeight = 'bold';
    listTab.setAttribute('aria-pressed', 'true');
  };

  const activateDistrictsTab = () => {
    currentTab = 'districts';
    deactivateAll();
    districtsView.textContent = '';
    districtsView.appendChild(createCityDistrictsTab(city));
    districtsView.style.display = 'block';
    districtsTab.style.background = ACTIVE_BG;
    districtsTab.style.fontWeight = 'bold';
    districtsTab.setAttribute('aria-pressed', 'true');
  };

  const activateCitizensTab = () => {
    currentTab = 'citizens';
    deactivateAll();
    citizensView.textContent = '';
    citizensView.appendChild(createCityWorkSection(city, state.map, {
      state,
      onSetCityFocus: lifecycle.guard((cityId, focus) => rerenderPanel(callbacks.onSetCityFocus?.(cityId, focus), 'citizens')),
      onToggleWorkedTile: lifecycle.guard((cityId, coord, worked) => rerenderPanel(callbacks.onToggleWorkedTile?.(cityId, coord, worked), 'citizens')),
    }));
    citizensView.style.display = 'block';
    citizensTab.style.background = ACTIVE_BG;
    citizensTab.style.fontWeight = 'bold';
    citizensTab.setAttribute('aria-pressed', 'true');
  };

  listTab.addEventListener('click', lifecycle.guard(activateListTab));
  districtsTab.addEventListener('click', lifecycle.guard(activateDistrictsTab));
  citizensTab.addEventListener('click', lifecycle.guard(activateCitizensTab));

  const firstBuild = listView.querySelector<HTMLButtonElement>('button.build-item:not(:disabled)');
  if (city.productionQueue.length === 0 && firstBuild) {
    const chooseBuild = createGameButton('Choose build', 'primary');
    chooseBuild.style.marginBottom = '12px';
    chooseBuild.addEventListener('click', lifecycle.guard(() => {
      activateListTab();
      firstBuild.focus();
    }));
    panel.firstElementChild?.after(chooseBuild);
  }

  wondersTab.addEventListener('click', openWonderPanelAndClose);

  if (initialTab === 'districts') {
    activateDistrictsTab();
  } else if (initialTab === 'citizens') {
    activateCitizensTab();
  } else {
    activateListTab();
  }

  // Upgradeable units section — computed and rendered after rerenderPanel is defined
  // so click handlers can call rerenderPanel() to refresh after upgrade.
  if (callbacks.onUpgradeUnit) {
    mountCityUpgradeSection(panel, city, state, productionCostContext, callbacks.onUpgradeUnit, rerenderPanel, lifecycle.isActive);
  }

  return view;
}
