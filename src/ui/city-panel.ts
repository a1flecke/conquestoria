import type { City, CityFocus, GameState, HexCoord, ResourceType } from '@/core/types';
import { escapeHtmlAttr } from '@/core/html-safety';
import {
  getAvailableBuildings,
  BUILDINGS,
  TRAINABLE_UNITS,
  getTrainableUnitsForCity,
  cityFollowsOwnFaith,
} from '@/systems/city-system';
import { getProductionDisplayName } from '@/systems/city-production-presentation';
import { getQueueableProductionForCity } from '@/systems/city-production-eligibility';
import { getCivAvailableResources, getCivHappinessFromResources } from '@/systems/resource-acquisition-system';
import { RESOURCE_DEFINITIONS, getResourceAccessBenefit } from '@/systems/resource-definitions';
import { getTradeRouteAssignmentReadiness, isTradeTraderType, resolveTradeOrigin } from '@/systems/trade-route-contract';
import { getRouteCapacity } from '@/systems/trade-route-economy';
import { getResourceAccessLabel, getResourceEffectLabel } from '@/systems/resource-definitions';
import { getCityWorkedResourceEffects } from '@/systems/resource-system';
import { getCityFuelStatus } from '@/systems/resource-fuel-system';
import { getResourceAdvantagesForItem } from '@/systems/resource-advantages';
import { SESSION_SHOWN_TIPS } from '@/ui/advisor-system';
import { hexDistance, wrappedHexDistance } from '@/systems/hex-utils';
import { getVisibility } from '@/systems/fog-of-war';
import { createGameButton } from './ui-kit';
import { getAnimatedBuildingIconHtml, getProductionItemIconHtml } from './city-panel-building-icon';
import { derivePalette, NEUTRAL_FACTION_PALETTE } from '@/renderer/sprites/sprite-system';
import { buildCityRouteRows, getOutgoingRoutesForCity, type RouteControlHandler } from './trade-route-presentation';
import {
  getCircularManufacturingMaterial,
  CIRCULAR_MANUFACTURING_MATERIALS,
  getNationalProjectMultiplier,
} from '@/systems/national-project-system';
import {
  getCompactLegendaryWonderEntriesForCity,
  getLegendaryWonderPresentationForCity,
} from '@/systems/legendary-wonder-presentation';
import { getLegendaryLandmarkPreviewViewForCity } from '@/systems/legendary-wonder-landmark-presentation';
import { canUpgradeUnit } from '@/systems/unit-upgrade-system';
import { getCivMaterialLedger } from '@/systems/resource-material-state';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { getUnitRolePresentation } from '@/ui/unit-role-presentation';
import { getCityAppeaseCost, getConcessionCost, CONCESSION_IMMUNITY_TURNS } from '@/systems/faction-commands';
import { getContagionSpread, getUnrestPressureBreakdown } from '@/systems/faction-pressure';
import { getUnrestYieldMultiplier, isCityProductionLocked } from '@/systems/faction-unrest-model';
import { getUnrestRecommendations } from '@/systems/unrest-guidance';
import { unrestRecommendationCopy } from '@/ui/unrest-guidance-copy';
import { getCrisisFlavor, getCrisisDisplayName } from '@/systems/crisis-flavor-definitions';
import { getCrisisYieldMultiplier, getOutbreakSeverityMultiplier, getCatastropheRecoveryMultiplier, FAMINE_CONTAINMENT_SURPLUS_TURNS } from '@/systems/crisis-system';
import { getStrongestPressure } from '@/systems/religion-system';
import { CONVERSION_THRESHOLD } from '@/systems/religion-definitions';
import { getLoyaltyThreshold, getLoyaltyTickAmount, isLoyaltyTrackEligible } from '@/systems/religion-loyalty-system';
import { resolvePressureSeverityForCiv } from '@/core/opponent-challenge';
import { getWorldPressurePresentationForViewer } from '@/systems/world-pressure-presentation';
import { getCityIntrinsicStrength, isCityHpRegenerating } from '@/systems/city-siege-system';
import { getBlockadedCityIds } from '@/systems/blockade-system';
import { getOccupiedCityMood, getOccupiedCityYieldMultiplier } from '@/systems/city-occupation-system';
import { calculateProjectedCityYields } from '@/systems/city-work-system';
import { getIdleProductionDecision, getProductionDecision, getQueueMoveConsequence } from '@/systems/production-decision';
import { getCityMaterialProjection } from '@/systems/city-production-materials';
import { getCityMaterialQueueRows } from '@/systems/resource-reserve-presentation';
import { getMaterialGoodPresentation } from '@/systems/resource-reserve-presentation';
import { selectSoftMaterialTerms } from '@/systems/soft-material-terms';
import { describeHeadChangeLoss, describeProductionDecision, headChangeConfirmLabel } from './production-decision-copy';
import { getFortificationCapacity } from '@/systems/fortification-system';
import {
  CITY_LEVY_GOLD_BONUS,
  CITY_LEVY_LOCK_TURNS,
  CITY_LEVY_UNREST,
  getCityLevyUnrestAmount,
  getSetCityLevyDenial,
  isCityHeldByRecentConquest,
} from '@/systems/city-levy-system';
import { getCityTechYields } from '@/systems/tech-yield-system';
import { buildProductionCostContext, getContextualProductionCost } from '@/systems/production-cost-context';
import { TECH_TREE, resolveCivilizationEra } from '@/systems/tech-definitions';
import { evaluateProductionPrerequisites } from '@/systems/production-prerequisites';
import { getStrategicArsenal, getStrategicArsenalCapacity, hasManhattanProject, getActiveArmsControlCap } from '@/systems/strategic-arsenal-system';
import { getCapitalCityId } from '@/systems/capital-system';
import { isSuperweaponsEnabled } from '@/systems/superweapons-flag';
import { resolveSuperweaponContentDescription } from '@/systems/superweapon-content-honesty';
import { createCityWorkSection } from './city-grid';
import { createCityDistrictsTab } from './city-districts';
import { createSlotIndex } from './dom-slot-index';
import { hydrateLegendaryWonderIcons, productionIconHtml } from './legendary-wonder-icon';
import {
  calculateCityBuildingMaintenance,
  calculateCivEconomy,
  formatMaintenanceTooltip,
  getRushBuyQuote,
  type RushBuyDisabledReason,
} from '@/systems/economy-system';

export interface CityPanelCallbacks {
  onBuild: (cityId: string, itemId: string) => GameState | void;
  onMoveQueueItem?: (cityId: string, fromIndex: number, toIndex: number) => GameState | void;
  onRemoveQueueItem?: (cityId: string, index: number) => GameState | void;
  onOpenWonderPanel: (cityId: string) => void;
  onSetCityFocus?: (cityId: string, focus: Exclude<CityFocus, 'custom'>) => GameState | void;
  onToggleWorkedTile?: (cityId: string, coord: HexCoord, worked: boolean) => GameState | void;
  onPlaceBuilding?: (cityId: string, buildingId: string, row: number, col: number) => void;
  onClose: () => void;
  /** Called when a locked-item frustration tip fires (5 s of looking at locked items). */
  onTip?: (message: string) => void;
  onPrevCity?: () => void;
  onNextCity?: () => void;
  onUpgradeUnit?: (unitId: string) => void;
  /** Selects a unit (e.g. clicking a committed trade route row). */
  onSelectUnit?: (unitId: string) => void;
  /** #1502 MR05: the owner's pause / resume / cancel-and-return controls on a route row. */
  onRouteControl?: RouteControlHandler;
  /** Opens the destination-city picker for an idle trade unit — same path as
   *  selected-unit-info.ts's Establish Route button. */
  onEstablishRoute?: (caravanId: string) => void;
  onSetIdleProduction?: (cityId: string, mode: 'gold' | 'science' | null) => GameState | void;
  onRushBuyActiveProduction?: (cityId: string) => GameState | void;
  /** #1338: place or end the light Imperial Levy on a city held by recent conquest. */
  onSetCityLevy?: (cityId: string, enabled: boolean) => GameState | void;
  onAppeaseFaction?: (cityId: string) => GameState | void;
  onConcedeToMovement?: (cityId: string) => GameState | void;
  onQuarantineCrisis?: (crisisId: string, cityId: string) => GameState | void;
  onRemedyCrisis?: (crisisId: string, cityId: string) => GameState | void;
  onEmpireContainment?: (crisisId: string) => GameState | void; // #919 MR1: Medicine-gated nationwide remedy
  onFindResources?: (
    highlights: HexCoord[],
    toasts: Array<{ message: string; type: 'info' | 'warning' }>,
  ) => void;
  /** Resolves the current human empire's pending Circular Manufacturing choice. */
  onChooseCircularManufacturingMaterial?: (material: ResourceType) => void;
  /** #545 MR4 §14 stage 1: opens the strategic-launch flow for this city's Missile Silo. */
  onPrepareStrategicLaunch?: (cityId: string) => void;
}

type CityPanelTab = 'list' | 'districts' | 'citizens' | 'wonders';

function getWonderBuildListStatus(state: string): string {
  switch (state) {
    case 'ready':
      return 'Ready to build';
    case 'building':
      return 'Under construction';
    case 'recovered':
      return 'Carryover recovered';
    case 'questing':
      return 'Quest in progress';
    case 'near':
      return 'Available soon';
    default:
      return 'Open journal';
  }
}

function getRushBuyReasonText(reason: RushBuyDisabledReason | null): string | null {
  switch (reason) {
    case 'no-active-production':
      return 'Choose production before buying it with gold.';
    case 'wonders-cannot-be-bought':
      return 'Legendary wonders cannot be rush bought.';
    case 'treasury-strain-too-high':
      return 'Rush buy disabled: treasury strain is too high. Improve net gold before buying instantly.';
    case 'not-enough-gold':
      return 'Not enough gold.';
    case 'not-owner':
      return 'Only the owner can buy production.';
    case 'invalid-active-item':
      return 'This production item cannot be bought.';
    default:
      return null;
  }
}

function civHappinessForBreakdown(state: GameState, civId: string): number {
  // Mirrors processFactionTurn's per-civ happiness precompute (faction-system.ts)
  // so the panel's breakdown matches what turn processing actually used.
  const civ = state.civilizations[civId];
  const feasting = (civ?.feastUntilTurn ?? 0) > state.turn;
  return getCivHappinessFromResources(state, civId) + (feasting ? 2 : 0);
}

export interface CityPanelView {
  /** The currently mounted city-panel element (replaced on each internal rerender). */
  element: HTMLElement;
  /** Re-render from a committed state, preserving the open tab. No-op once the panel is closed. */
  update(state: GameState): void;
  /** Remove the panel. The caller owns any subscription lifecycle. */
  close(): void;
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
  const panel = document.createElement('div');
  panel.id = 'city-panel';
  panel.style.cssText = 'position:absolute;top:0;left:0;right:0;bottom:0;background:rgba(15,15,25,0.95);z-index:30;overflow-y:auto;padding:16px;padding-bottom:80px;';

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
  const currentCiv = state.civilizations[city.owner];
  const playerResources = getCivAvailableResources(state, city.owner);
  const happinessResources = RESOURCE_DEFINITIONS.filter(
    d => getResourceAccessBenefit(d).kind === 'happiness' && playerResources.has(d.id as never),
  );
  const workedResourceEffects = getCityWorkedResourceEffects(
    city,
    state.map,
    currentCiv?.techState.completed ?? [],
  );

  function resourceDisplayName(defId: string, defName: string): string {
    // The "gold" resource name collides with the currency name in context like "+1 gold/turn"
    return defId === 'gold' ? 'Gold deposits' : defName;
  }

  let resourceBonusSectionHtml = '';
  if (happinessResources.length > 0 || workedResourceEffects.length > 0) {
    let empireBonusHtml = '';
    if (happinessResources.length > 0) {
      let rows = '';
      for (const def of happinessResources) {
        rows += `<div style="font-size:12px;opacity:0.85;" data-res-happiness="${def.id}"></div>`;
      }
      empireBonusHtml = `<div style="font-weight:bold;font-size:12px;color:#d4af70;margin-bottom:4px;">Empire bonuses</div>${rows}`;
    }

    let cityBonusHtml = '';
    if (workedResourceEffects.length > 0) {
      let rows = '';
      for (const [idx] of workedResourceEffects.entries()) {
        rows += `<div style="font-size:12px;opacity:0.85;" data-res-yield="${idx}"></div>`;
      }
      const topMargin = happinessResources.length > 0 ? 'margin-top:8px;' : '';
      cityBonusHtml = `<div style="font-weight:bold;font-size:12px;color:#d4af70;margin-bottom:4px;${topMargin}">Worked-tile bonuses</div>${rows}`;
    }

    resourceBonusSectionHtml = `
      <div style="background:rgba(255,255,255,0.06);border-radius:8px;padding:10px 12px;margin-bottom:16px;">
        <div style="font-size:13px;font-weight:bold;color:#e8c170;margin-bottom:6px;">Resources</div>
        ${empireBonusHtml}${cityBonusHtml}
      </div>
    `;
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
  const resourceRequirementLine = (itemId: string, required: readonly ResourceType[] = []): string => {
    const requiredNames = required.map(id => RESOURCE_DEFINITIONS.find(def => def.id === id)?.name ?? id);
    const advantages = getResourceAdvantagesForItem(itemId);
    const fasterNames = advantages.map(advantage => RESOURCE_DEFINITIONS.find(def => def.id === advantage.resource)?.name ?? advantage.resource);
    const selected = selectSoftMaterialTerms(state, city.owner, itemId);
    const parts: string[] = [];
    if (requiredNames.length) parts.push(`Required: ${requiredNames.join(', ')}`);
    if (fasterNames.length) {
      if (selected.multiplier < 1) {
        const saved = Math.round((1 - selected.multiplier) * 100);
        const reserved = selected.rows
          .map(row => `${row.quantity} ${getMaterialGoodPresentation(row.goodId)?.name ?? row.goodId}`)
          .join(', ');
        const substituted = selected.substitutions
          .map(resource => RESOURCE_DEFINITIONS.find(def => def.id === resource)?.name ?? resource)
          .join(', ');
        const via = [
          reserved ? `${reserved} reserved` : '',
          substituted ? `${substituted} via Circular Manufacturing` : '',
        ].filter(Boolean).join(' · ');
        parts.push(`Faster with: ${fasterNames.join(', ')} (${saved}% discount${via ? ` · ${via}` : ''})`);
      } else {
        parts.push(`Optional soft material: ${fasterNames.join(', ')} (needs a free allotment for the discount; normal cost otherwise)`);
      }
    }
    return parts.length ? `<span style="display:block;font-size:10px;opacity:0.72;">${parts.join(' · ')}</span>` : '';
  };
  // #545: always-visible arsenal count on the available warhead item -- the
  // locked-item reason (below) only shows once at capacity; while under capacity,
  // this is the only place a player can see their current count/capacity (Goal 7 —
  // the full "Strategic Arsenal" summary panel is MR4's job, not this one).
  // #545 MR5/MR6: always-visible arsenal count on the available warhead item --
  // the locked-item reason (below) only shows once at capacity, while under
  // capacity this is the only place a player can see their current
  // count/capacity. MR6: shows the EFFECTIVE cap (min of physical and any
  // active arms-control treaty cap), never just the physical number, so the
  // displayed count never contradicts why production is blocked -- plus a
  // distinct note when a treaty is the binding constraint.
  const arsenalStatusLine = (itemId: string): string => {
    if (itemId !== 'warhead') return '';
    const current = getStrategicArsenal(currentCiv);
    const physicalCapacity = getStrategicArsenalCapacity(state, city.owner);
    const treatyCap = getActiveArmsControlCap(state, city.owner);
    const effectiveCapacity = treatyCap !== null ? Math.min(physicalCapacity, treatyCap) : physicalCapacity;
    const treatyNote = treatyCap !== null && treatyCap < physicalCapacity
      ? '<span style="display:block;font-size:10px;opacity:0.72;color:#e8c170;">Limited by an active arms control pact.</span>'
      : '';
    return `<span style="display:block;font-size:10px;opacity:0.72;">Arsenal: ${current}/${effectiveCapacity}</span>${treatyNote}`;
  };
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
  const rushBuyQuote = getRushBuyQuote(state, city.owner, city.id);
  const rushBuyReason = getRushBuyReasonText(rushBuyQuote.reason);
  // Production-decision arc: ONE read of the active item (cost, progress, this turn's output, overflow, what a queue
  // change would erase). The panel's own displayed production is passed in so the numbers the player sees agree.
  const productionDecision = getProductionDecision(state, city.owner, city.id, { productionPerTurn: yields.production });
  // The reserve model is owner-only: an inspected foreign city never exposes another civ's stock.
  const materialQueueRows = city.owner === state.currentPlayer
    ? getCityMaterialQueueRows(state, city.owner, city.id) ?? []
    : [];
  const activeMaterial = materialQueueRows[0] ?? null;
  const headMaterialsFunded = activeMaterial?.funded ?? true;
  const idleDecision = getIdleProductionDecision(state, city.owner, city.id);
  const productionNotes = describeProductionDecision(productionDecision);
  const appeaseCost = getCityAppeaseCost(city);
  const civGoldForAppease = state.civilizations[city.owner]?.gold ?? 0;
  const appeasedThisTurn = city.appeasedOnTurn === state.turn;
  const canAffordAppease = civGoldForAppease >= appeaseCost;
  const concessionImmuneTurnsLeft = (city.concessionImmunityUntilTurn ?? 0) - state.turn;
  const isConcessionImmune = concessionImmuneTurnsLeft > 0;
  const appeaseDisabled = !canAffordAppease || appeasedThisTurn || isConcessionImmune || !callbacks.onAppeaseFaction;
  const appeaseLabel = appeasedThisTurn
    ? 'Already appeased this turn'
    : !canAffordAppease
      ? `Not enough gold (needs ${appeaseCost})`
      : `Appease (${appeaseCost} gold)`;
  const concessionCost = getConcessionCost(state, city);
  const canAffordConcession = civGoldForAppease >= concessionCost;
  const concedeDisabled = !canAffordConcession || isConcessionImmune || !callbacks.onConcedeToMovement;
  const concedeLabel = !canAffordConcession
    ? `Not enough gold (needs ${concessionCost})`
    : `Concede (${concessionCost} gold)`;
  const appeaseTooltip = `Appease: pay ${appeaseCost} gold to calm this city right now. Cheap and repeatable, but new pressure can build again next turn.`;
  const concedeTooltip = `Concede: pay ${concessionCost} gold for a charter — clears unrest immediately and makes this city immune to new unrest (including spread from other cities) for ${CONCESSION_IMMUNITY_TURNS} turns. Costs more than Appease, but lasts.`;
  // Uprising contagion (MR4): only shown when the term is actually > 0 for THIS city —
  // garrisoning or concession immunity zero out getContagionSpread entirely, so this
  // stays honest rather than a blanket "any revolting civ city" check.
  const contagionSpread = getContagionSpread(city.id, state);
  const contagionSourceCity = contagionSpread.nearestCityId ? state.cities[contagionSpread.nearestCityId] : null;
  const showSpreadWarning = contagionSpread.pressure > 0 && contagionSourceCity !== null;
  const spreadWarningHtml = showSpreadWarning ? `
    <div style="background:rgba(217,80,80,0.10);border:1px solid rgba(217,80,80,0.3);border-radius:8px;padding:8px 12px;margin-bottom:16px;font-size:12px;color:#e88;" data-text="contagion-spread-warning"></div>` : '';
  const immunitySectionHtml = isConcessionImmune ? `
    <div style="background:rgba(74,144,217,0.12);border:1px solid rgba(74,144,217,0.35);border-radius:8px;padding:10px 12px;margin-bottom:16px;font-size:12px;">
      <div style="font-weight:bold;color:#7fb3e8;">🕊️ Immune to unrest for ${concessionImmuneTurnsLeft} more turn${concessionImmuneTurnsLeft === 1 ? '' : 's'}</div>
    </div>` : '';
  const pressureBreakdownRows = city.unrestLevel > 0
    ? getUnrestPressureBreakdown(city.id, state, civHappinessForBreakdown(state, city.owner))
    : [];
  // #919 MR3: actionable "→ do this" advice, one entry per matching pressure row (plus
  // empty-state recs with rowLabel === '' rendered once beneath the list). Text/icons
  // come from the UI copy layer; the systems helper is string-free.
  const unrestRecommendations = city.unrestLevel > 0
    ? getUnrestRecommendations(city.id, state)
    : [];
  const recSubHtml = (recIndex: number) =>
    `<div style="font-size:11px;margin-left:12px;margin-top:2px;" data-recommendation-row="${recIndex}"></div>`;
  const pressureRowsHtml = pressureBreakdownRows
    .map((row, idx) => {
      const subs = unrestRecommendations
        .map((rec, ri) => ({ rec, ri }))
        .filter(({ rec }) => rec.rowLabel === row.label)
        .map(({ ri }) => recSubHtml(ri))
        .join('');
      return `<div style="font-size:11px;opacity:0.85;" data-pressure-row="${idx}"></div>${subs}`;
    })
    .join('');
  const fallbackRecsHtml = unrestRecommendations
    .map((rec, ri) => (rec.rowLabel === '' ? recSubHtml(ri) : ''))
    .join('');
  // #419: a cyber attack locks production with no unrest involved; say so, with the real turns left (a number, never game text).
  const safeCityId = escapeHtmlAttr(city.id);
  const lockoutTurns = city.productionDisabledTurns ?? 0;
  const lockoutSectionHtml = lockoutTurns > 0 && city.unrestLevel === 0 ? `
    <div data-cyber-lockout="${safeCityId}" style="background:rgba(217,80,80,0.12);border:1px solid rgba(217,80,80,0.35);border-radius:8px;padding:10px 12px;margin-bottom:16px;font-size:12px;">
      <div style="font-weight:bold;color:#e88;margin-bottom:4px;">⚠️ Cyber attack — production locked for ${lockoutTurns} more turn${lockoutTurns === 1 ? '' : 's'}</div>
      <div>Rush-buy the current item to break the lock, or wait it out. A Cyber Defense Center makes these attacks fail more often.</div>
    </div>` : '';
  const unrestSectionHtml = city.unrestLevel > 0 ? `
    <div style="background:rgba(217,80,80,0.12);border:1px solid rgba(217,80,80,0.35);border-radius:8px;padding:10px 12px;margin-bottom:16px;font-size:12px;">
      <div style="font-weight:bold;color:#e88;margin-bottom:4px;">
        ${city.unrestLevel === 2 ? '⚠️ Revolt' : '⚠️ Unrest'} — yields reduced${isCityProductionLocked(city) ? ', production locked' : ''}
      </div>
      <div style="margin-bottom:8px;">${pressureRowsHtml}${fallbackRecsHtml}</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button type="button" data-appease="${safeCityId}" ${appeaseDisabled ? 'disabled' : ''} title="${appeaseTooltip}" style="min-height:44px;padding:7px 12px;border-radius:6px;font-size:12px;font-weight:bold;cursor:${appeaseDisabled ? 'default' : 'pointer'};background:${appeaseDisabled ? 'rgba(255,255,255,0.08)' : '#d4aa2c'};color:${appeaseDisabled ? 'rgba(255,255,255,0.4)' : '#1a1a1a'};border:none;">${appeaseLabel}</button>
        <button type="button" data-concede="${safeCityId}" ${concedeDisabled ? 'disabled' : ''} title="${concedeTooltip}" style="min-height:44px;padding:7px 12px;border-radius:6px;font-size:12px;font-weight:bold;cursor:${concedeDisabled ? 'default' : 'pointer'};background:${concedeDisabled ? 'rgba(255,255,255,0.08)' : '#4a90d9'};color:${concedeDisabled ? 'rgba(255,255,255,0.4)' : '#fff'};border:none;">${concedeLabel}</button>
      </div>
      <div style="opacity:0.7;margin-top:6px;" data-text="concede-appease-help"></div>
    </div>` : '';
  // #1338: the light-only Imperial Levy. Shown only for a city that is (or was)
  // held by recent conquest, and only to its owner's panel. Consequences are
  // stated before the player confirms, and the button is disabled (not hidden)
  // while the anti-thrash lock or eligibility denies a change.
  const levyActive = city.levy === 'light';
  const levyEligible = isCityHeldByRecentConquest(city, state);
  const levyDenial = getSetCityLevyDenial(state, { cityId: city.id, actorId: city.owner, enabled: !levyActive });
  const levyDisabled = !callbacks.onSetCityLevy || levyDenial !== null;
  const levyLabel = levyActive ? 'End Imperial Levy' : 'Place light Imperial Levy';
  const levyTooltip = levyActive
    ? 'End the Imperial Levy: removes the extra gold and its unrest row.'
    : 'Place the light Imperial Levy: extra gold now, extra unrest while it stands.';
  const levyStatusText = levyActive
    ? `Levied — +${CITY_LEVY_GOLD_BONUS} gold/turn, +${getCityLevyUnrestAmount(state, city)} unrest pressure.`
    : `Not levied — placing it would add +${CITY_LEVY_GOLD_BONUS} gold/turn and +${CITY_LEVY_UNREST} unrest pressure.`;
  const levyEaseText = levyActive
    ? `Locked for ${CITY_LEVY_LOCK_TURNS} turns after each change. Local Autonomy Writ and decolonization ease the unrest; ordinary relief cannot erase it.`
    : `Each change is locked for ${CITY_LEVY_LOCK_TURNS} turns.`;
  const levySectionHtml = (levyEligible || levyActive) && city.owner === state.currentPlayer ? `
    <div style="background:rgba(232,193,112,0.10);border:1px solid rgba(232,193,112,0.3);border-radius:8px;padding:10px 12px;margin-bottom:16px;font-size:12px;">
      <div style="font-weight:bold;color:#e8c170;margin-bottom:4px;">Imperial Levy</div>
      <div style="opacity:0.85;margin-bottom:4px;">${levyStatusText}</div>
      <div style="opacity:0.7;margin-bottom:8px;">${levyEaseText}</div>
      <button type="button" data-set-levy="${safeCityId}:${levyActive ? 'off' : 'on'}" ${levyDisabled ? 'disabled' : ''} title="${levyTooltip}" style="min-height:44px;padding:7px 12px;border-radius:6px;font-size:12px;font-weight:bold;cursor:${levyDisabled ? 'default' : 'pointer'};background:${levyDisabled ? 'rgba(255,255,255,0.08)' : '#d4aa2c'};color:${levyDisabled ? 'rgba(255,255,255,0.4)' : '#1a1a1a'};border:none;">${levyLabel}</button>
    </div>` : '';
  // Post-catastrophe reward: transient, and the crisis itself may already be gone from
  // activeCrises by the time this is active — must render on its own, not piggyback on
  // the catastrophe crisis chip (see .claude/rules/end-to-end-wiring.md "never compute
  // without rendering").
  const resilienceTurnsLeft = (city.resilienceBonusUntilTurn ?? 0) - state.turn;
  const resilienceSectionHtml = resilienceTurnsLeft > 0 ? `
    <div style="background:rgba(107,155,75,0.12);border:1px solid rgba(107,155,75,0.35);border-radius:8px;padding:10px 12px;margin-bottom:16px;font-size:12px;">
      <div style="font-weight:bold;color:#9bd97b;">🌱 Rebuilding — +1 🌾 +1 ⚒️ for ${resilienceTurnsLeft} more turn${resilienceTurnsLeft === 1 ? '' : 's'}</div>
    </div>` : '';
  const stampedeStatus = city.owner === state.currentPlayer
    ? (getWorldPressurePresentationForViewer(state, state.currentPlayer).ownStampedeStatus
      ?? getWorldPressurePresentationForViewer(state, state.currentPlayer).ownRogueElephantHostStatus)
    : undefined;
  const stampedeSectionHtml = stampedeStatus ? `
    <div style="background:rgba(193,137,68,0.14);border:1px solid rgba(224,172,87,0.45);border-radius:8px;padding:10px 12px;margin-bottom:16px;font-size:12px;">
      <div style="font-weight:bold;color:#e8c170;" data-text="stampede-status"></div>
    </div>` : '';
  const cityCrises = Object.values(state.activeCrises ?? {})
    .filter(c => c.archetype === 'outbreak' && c.cityIds.includes(city.id));
  const crisisChips = cityCrises.map(crisis => {
    const flavor = getCrisisFlavor(crisis.flavorId);
    if (!flavor) return null;
    const civ = state.civilizations[crisis.targetCivId];
    const severity = flavor.severityByChallenge[resolvePressureSeverityForCiv(state, crisis.targetCivId)];
    const isQuarantined = crisis.quarantinedCityIds?.includes(city.id) ?? false;
    const remedyCompletionTurn = crisis.remedyCompletionByCity?.[city.id];
    const remedyPending = remedyCompletionTurn !== undefined;
    // #526 MR7 sabotage_relief: while an unexpired sabotage holds this crisis, the
    // scheduler (crisis-system.ts) freezes remedyCompletionByCity rather than clearing
    // it -- the affected player still deserves an honest status line instead of a
    // "cured in 0 turns" countdown that never resolves. Undiscovered sabotage names no
    // one (matching "undiscovered: no penalty/notification" -- the saboteur stays
    // anonymous); once discovered, the target already knows via the reputation hit and
    // witnessed notification, so naming them here is consistent, not a new leak.
    const sabotaged = crisis.sabotage !== undefined && crisis.sabotage.untilTurn > state.turn;
    const sabotageDiscoveredBy = sabotaged && crisis.sabotage!.discovered
      ? state.civilizations[crisis.sabotage!.byCivId]?.name ?? null
      : null;
    const remedyCost = getCityAppeaseCost(city);
    const canAffordRemedy = (civ?.gold ?? 0) >= remedyCost;
    const yieldPenaltyPct = Math.round(severity.yieldPenalty * 100);
    const quarantinedPenaltyPct = Math.round((1 - getOutbreakSeverityMultiplier(severity, true)) * 100);

    const quarantineDisabled = isQuarantined || !callbacks.onQuarantineCrisis;
    const quarantineLabel = isQuarantined ? 'Quarantined' : 'Quarantine (free)';
    const remedyDisabled = remedyPending || !canAffordRemedy || !callbacks.onRemedyCrisis;
    const remedyLabel = remedyPending
      ? 'Remedy underway'
      : !canAffordRemedy
        ? `Not enough gold (needs ${remedyCost})`
        : `Remedy (${remedyCost} gold)`;

    // #919 MR1: Nationwide Remedy — only for the owning player, only with Medicine,
    // and only when the outbreak spans 2+ still-untreated cities.
    const hasMedicine = civ?.techState.completed.includes('medicine') ?? false;
    const unremediedCount = crisis.cityIds.filter(id => crisis.remedyCompletionByCity?.[id] === undefined).length;
    const empireContainCost = crisis.cityIds
      .filter(id => crisis.remedyCompletionByCity?.[id] === undefined)
      .reduce((sum, id) => {
        const c = state.cities[id];
        return sum + (c ? getCityAppeaseCost(c) : 0);
      }, 0);
    const canAffordEmpireContain = (civ?.gold ?? 0) >= empireContainCost;
    const showEmpireContain =
      hasMedicine && unremediedCount >= 2 && crisis.targetCivId === state.currentPlayer && !!callbacks.onEmpireContainment;
    const empireContainDisabled = !canAffordEmpireContain || sabotaged;
    const empireContainLabel = sabotaged
      ? 'Blocked by sabotage'
      : !canAffordEmpireContain
        ? `Nationwide Remedy — not enough gold (needs ${empireContainCost})`
        : `Nationwide Remedy (${empireContainCost} gold)`;

    return {
      crisis, flavor, isQuarantined, remedyPending, remedyCompletionTurn, sabotaged, sabotageDiscoveredBy,
      yieldPenaltyPct, quarantinedPenaltyPct,
      quarantineDisabled, quarantineLabel, remedyDisabled, remedyLabel,
      showEmpireContain, empireContainDisabled, empireContainLabel,
    };
  }).filter((c): c is NonNullable<typeof c> => c !== null);
  // Catastrophes respond via worker restore_land, not city-panel buttons — the chip is
  // status-only. Distinct data-text namespace so it never collides with outbreak chips.
  const catastropheCrises = Object.values(state.activeCrises ?? {})
    .filter(c => c.archetype === 'catastrophe' && c.cityIds.includes(city.id));
  const catastropheChips = catastropheCrises.map(crisis => {
    const flavor = getCrisisFlavor(crisis.flavorId);
    if (!flavor) return null;
    const severity = flavor.severityByChallenge[resolvePressureSeverityForCiv(state, crisis.targetCivId)];
    const recoveryPenaltyPct = Math.round((1 - getCatastropheRecoveryMultiplier(severity)) * 100);
    return { crisis, flavor, recoveryPenaltyPct };
  }).filter((c): c is NonNullable<typeof c> => c !== null);
  const catastropheSectionHtml = catastropheChips.map((_chip, idx) => `
    <div style="background:rgba(217,80,80,0.12);border:1px solid rgba(217,80,80,0.35);border-radius:8px;padding:10px 12px;margin-bottom:16px;font-size:12px;">
      <div style="font-weight:bold;color:#e88;margin-bottom:4px;" data-text="catastrophe-stage-${idx}"></div>
      <div style="opacity:0.85;" data-text="catastrophe-advisor-${idx}"></div>
    </div>`).join('');
  // Famine (#590 MR3): food-specific wording ("−X% food", never generic "yields"),
  // plus a legible auto-contain progress line (end-to-end-wiring: computed streak
  // progress must render, not just be tracked in state).
  const famineCrises = Object.values(state.activeCrises ?? {})
    .filter(c => c.archetype === 'famine' && c.cityIds.includes(city.id));
  const famineChips = famineCrises.map(crisis => {
    const flavor = getCrisisFlavor(crisis.flavorId);
    if (!flavor) return null;
    const severity = flavor.severityByChallenge[resolvePressureSeverityForCiv(state, crisis.targetCivId)];
    const civForCrisis = state.civilizations[crisis.targetCivId];
    const isQuarantined = crisis.quarantinedCityIds?.includes(city.id) ?? false;
    const remedyCompletionTurn = crisis.remedyCompletionByCity?.[city.id];
    const remedyPending = remedyCompletionTurn !== undefined;
    const remedyCost = getCityAppeaseCost(city);
    const canAffordRemedy = (civForCrisis?.gold ?? 0) >= remedyCost;
    const foodPenaltyPct = Math.round(severity.yieldPenalty * 100);
    const surplusStreak = crisis.famineSurplusStreakByCity?.[city.id] ?? 0;
    const turnsToAutoContain = Math.max(0, FAMINE_CONTAINMENT_SURPLUS_TURNS - surplusStreak);
    // #594 MR7: only relevant when this severity tier actually has pop-loss risk
    // (veteran) AND the civ has researched the tech that halves it -- otherwise the
    // line would be a dead/irrelevant claim on explorer/standard difficulty.
    const hasEpidemicControl = civForCrisis?.techState.completed.includes('epidemic-control') ?? false;
    const showsEpidemicControlLine = severity.popLossEveryNTurnsIgnored !== null && hasEpidemicControl;

    const quarantineDisabled = isQuarantined || !callbacks.onQuarantineCrisis;
    const quarantineLabel = isQuarantined ? 'Quarantined' : 'Quarantine (free)';
    const remedyDisabled = remedyPending || !canAffordRemedy || !callbacks.onRemedyCrisis;
    const remedyLabel = remedyPending
      ? 'Grain shipment underway'
      : !canAffordRemedy
        ? `Not enough gold (needs ${remedyCost})`
        : `Import Grain (${remedyCost} gold)`;

    return {
      crisis, flavor, isQuarantined, remedyPending, remedyCompletionTurn, foodPenaltyPct,
      surplusStreak, turnsToAutoContain, showsEpidemicControlLine,
      quarantineDisabled, quarantineLabel, remedyDisabled, remedyLabel,
    };
  }).filter((c): c is NonNullable<typeof c> => c !== null);
  const famineSectionHtml = famineChips.map((chip, idx) => {
    const safeCrisisId = escapeHtmlAttr(chip.crisis.id);
    return `
    <div style="background:rgba(217,150,80,0.12);border:1px solid rgba(217,150,80,0.35);border-radius:8px;padding:10px 12px;margin-bottom:16px;font-size:12px;">
      <div style="font-weight:bold;color:#e8a85a;margin-bottom:4px;" data-text="famine-stage-${idx}"></div>
      <div style="margin-bottom:4px;opacity:0.85;" data-text="famine-advisor-${idx}"></div>
      <div style="margin-bottom:8px;opacity:0.7;" data-text="famine-progress-${idx}"></div>
      ${chip.showsEpidemicControlLine ? `<div style="margin-bottom:8px;opacity:0.7;color:#8ac97a;" data-text="famine-epidemic-control-${idx}"></div>` : ''}
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button type="button" data-quarantine-crisis="${safeCrisisId}:${safeCityId}" ${chip.quarantineDisabled ? 'disabled' : ''} title="${chip.quarantineLabel}" style="min-height:44px;padding:7px 12px;border-radius:6px;font-size:12px;font-weight:bold;cursor:${chip.quarantineDisabled ? 'default' : 'pointer'};background:${chip.quarantineDisabled ? 'rgba(255,255,255,0.08)' : '#4a90d9'};color:${chip.quarantineDisabled ? 'rgba(255,255,255,0.4)' : '#fff'};border:none;">${chip.quarantineLabel}</button>
        <button type="button" data-remedy-crisis="${safeCrisisId}:${safeCityId}" ${chip.remedyDisabled ? 'disabled' : ''} title="${chip.remedyLabel}" style="min-height:44px;padding:7px 12px;border-radius:6px;font-size:12px;font-weight:bold;cursor:${chip.remedyDisabled ? 'default' : 'pointer'};background:${chip.remedyDisabled ? 'rgba(255,255,255,0.08)' : '#d4aa2c'};color:${chip.remedyDisabled ? 'rgba(255,255,255,0.4)' : '#1a1a1a'};border:none;">${chip.remedyLabel}</button>
      </div>
    </div>`;
  }).join('');
  const crisisSectionHtml = crisisChips.map((chip, idx) => {
    const safeCrisisId = escapeHtmlAttr(chip.crisis.id);
    return `
    <div style="background:rgba(217,80,80,0.12);border:1px solid rgba(217,80,80,0.35);border-radius:8px;padding:10px 12px;margin-bottom:16px;font-size:12px;">
      <div style="font-weight:bold;color:#e88;margin-bottom:4px;" data-text="crisis-stage-${idx}"></div>
      <div style="margin-bottom:8px;opacity:0.85;" data-text="crisis-advisor-${idx}"></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button type="button" data-quarantine-crisis="${safeCrisisId}:${safeCityId}" ${chip.quarantineDisabled ? 'disabled' : ''} title="${chip.quarantineLabel}" style="min-height:44px;padding:7px 12px;border-radius:6px;font-size:12px;font-weight:bold;cursor:${chip.quarantineDisabled ? 'default' : 'pointer'};background:${chip.quarantineDisabled ? 'rgba(255,255,255,0.08)' : '#4a90d9'};color:${chip.quarantineDisabled ? 'rgba(255,255,255,0.4)' : '#fff'};border:none;">${chip.quarantineLabel}</button>
        <button type="button" data-remedy-crisis="${safeCrisisId}:${safeCityId}" ${chip.remedyDisabled ? 'disabled' : ''} title="${chip.remedyLabel}" style="min-height:44px;padding:7px 12px;border-radius:6px;font-size:12px;font-weight:bold;cursor:${chip.remedyDisabled ? 'default' : 'pointer'};background:${chip.remedyDisabled ? 'rgba(255,255,255,0.08)' : '#d4aa2c'};color:${chip.remedyDisabled ? 'rgba(255,255,255,0.4)' : '#1a1a1a'};border:none;">${chip.remedyLabel}</button>
        ${chip.showEmpireContain ? `<button type="button" data-empire-contain-crisis="${safeCrisisId}" ${chip.empireContainDisabled ? 'disabled' : ''} title="Fund a remedy in every affected city at once (requires Medicine)" style="min-height:44px;padding:7px 12px;border-radius:6px;font-size:12px;font-weight:bold;cursor:${chip.empireContainDisabled ? 'default' : 'pointer'};background:${chip.empireContainDisabled ? 'rgba(255,255,255,0.08)' : '#d4aa2c'};color:${chip.empireContainDisabled ? 'rgba(255,255,255,0.4)' : '#1a1a1a'};border:none;">${chip.empireContainLabel}</button>` : ''}
      </div>
    </div>`;
  }).join('');
  // Faith row (#591 MR4): a city has at most one faith relationship at a time, so this
  // is a single optional row, not a chip list like crises. `getStrongestPressure` is
  // recomputed at display time only to derive turns-remaining (display-only per the
  // issue's "points ÷ current rate" spec) — it never mutates state.
  const cityFaithEntry = state.cityFaith?.[city.id];
  const faithReligion = cityFaithEntry ? state.religions?.[cityFaithEntry.religionId] : undefined;
  const faithData = cityFaithEntry && faithReligion ? (() => {
    // #592 MR5: conversionProgress is now a per-religion map (see CityFaith doc comment in
    // types.ts) — the bucket relevant to this display is the one keyed by the city's
    // current pending/settled target, cityFaithEntry.religionId.
    const pointsTowardCurrentTarget = cityFaithEntry.conversionProgress?.[cityFaithEntry.religionId];
    const pressure = pointsTowardCurrentTarget !== undefined ? getStrongestPressure(state, city.id) : null;
    const turnsRemaining = pointsTowardCurrentTarget !== undefined && pressure && pressure.accrual > 0
      ? Math.ceil((CONVERSION_THRESHOLD - pointsTowardCurrentTarget) / pressure.accrual)
      : null;
    // #593 MR6: loyalty-flip counterplay display. Only present when the city is
    // actively on the loyalty track (loyaltyProgress set) -- most cities, most of the
    // time, have none. Inline review fix: re-verify against live eligibility, not just
    // field presence -- a city captured by unrelated combat this same turn (before the
    // next processLoyaltyTurn self-heal) could otherwise show a stale row on a now-
    // immune (e.g. human-owned) city.
    const liveLoyaltyEligibility = isLoyaltyTrackEligible(state, city.id);
    const loyalty = cityFaithEntry.loyaltyProgress && faithReligion
      && liveLoyaltyEligibility?.pressuringCivId === cityFaithEntry.loyaltyProgress.toCivId
      && cityFaithEntry.loyaltyProgress.sinceOwnerId === city.owner ? (() => {
      const pressuringCiv = state.civilizations[cityFaithEntry.loyaltyProgress!.toCivId];
      const threshold = getLoyaltyThreshold(state);
      const tick = getLoyaltyTickAmount(state, city, faithReligion);
      const counterplaySuffix = tick === 0
        ? ' (garrisoned — paused)'
        : city.buildings.includes('temple')
          ? ' (temple — halved)'
          : '';
      return {
        pressuringCivName: pressuringCiv?.name ?? 'Unknown',
        points: cityFaithEntry.loyaltyProgress!.points,
        threshold,
        tick,
        counterplaySuffix,
      };
    })() : null;
    return {
      religionName: faithReligion.name,
      isHolyCity: !!cityFaithEntry.isHolyCity,
      inProgress: pointsTowardCurrentTarget !== undefined,
      turnsRemaining,
      loyalty,
    };
  })() : null;
  const faithSectionHtml = faithData ? `
    <div style="background:rgba(150,120,217,0.12);border:1px solid rgba(150,120,217,0.35);border-radius:8px;padding:10px 12px;margin-bottom:16px;font-size:12px;">
      <div style="font-weight:bold;color:#b39ddb;margin-bottom:4px;">🙏 Faith</div>
      <div data-text="faith-status"></div>
      ${faithData.loyalty ? '<div data-text="faith-loyalty" style="margin-top:4px;color:#e0b0ff;"></div>' : ''}
    </div>` : '';
  const getFutureBuildingUpkeep = (buildingId: string): number => {
    const projected = calculateCityBuildingMaintenance(state, {
      ...city,
      buildings: [...city.buildings, buildingId],
    });
    return Math.max(0, projected.upkeep - cityMaintenance.upkeep);
  };

  // Build placeholders for dynamic data; style attributes with pure numbers (progress%) are safe
  const buildingIconPalette = state.civilizations[city.owner]?.color
    ? derivePalette(state.civilizations[city.owner]!.color)
    : NEUTRAL_FACTION_PALETTE;
  // Every production-list icon wears the city owner's colour (hot seat: the owner of this city, not the viewer).
  const productionIconOwner = { palette: buildingIconPalette, color: state.civilizations[city.owner]?.color ?? null };
  let buildingPlaceholders = '';
  for (let idx = 0; idx < city.buildings.length; idx++) {
    const bid = city.buildings[idx];
    const b = BUILDINGS[bid];
    if (b) {
      const row = cityMaintenance.rows.find(r => r.id === bid);
      const upkeep = row?.upkeep ?? 0;
      let fadingBadge = '';
      if (b.nationalProject && b.uniquePerEmpire) {
        const record = state.builtNationalProjects?.[`${city.owner}:${bid}`];
        if (record) {
          const multiplier = getNationalProjectMultiplier(currentCivEra, record.eraBuilt);
          if (multiplier === 0.5) {
            fadingBadge = ' <span style="color:#f0c040;font-size:10px;" title="This institution is losing relevance and will expire next era.">⏳ (fading)</span>';
          }
        }
      }
      const isObsolete = row?.reason === 'obsolete';
      const obsoleteBadge = isObsolete
        ? ' <span style="color:#e88;font-size:10px;" title="This building\'s purpose no longer applies — later technology has moved past it. No upkeep cost, but no effect either.">⚠️ (obsolete)</span>'
        : '';
      const upkeepText = isObsolete
        ? 'Obsolete — no upkeep'
        : upkeep > 0
          ? `Upkeep: -${upkeep} gold/turn`
          : 'Free support';
      const icon = getAnimatedBuildingIconHtml(bid, buildingIconPalette, `${city.id}:${bid}`);
      buildingPlaceholders += `<div style="background:rgba(255,255,255,0.05);border-radius:6px;padding:8px;margin-bottom:4px;font-size:12px;display:flex;gap:8px;align-items:flex-start;">
        ${icon}
        <div style="flex:1;min-width:0;">
          <strong data-text="bldg-name-${idx}"></strong>${fadingBadge}${obsoleteBadge} — <span data-text="bldg-desc-${idx}"></span>
          <div style="font-size:11px;opacity:0.72;margin-top:3px;" data-text="bldg-upkeep-${idx}">${upkeepText}</div>
        </div>
      </div>`;
    }
  }

  const nationalProjectBuildings = availableBuildings.filter(b => b.nationalProject);
  const regularBuildings = availableBuildings.filter(b => !b.nationalProject);
  const orderedBuildings = [...nationalProjectBuildings, ...regularBuildings];

  let buildItemPlaceholders = '';
  if (nationalProjectBuildings.length > 0) {
    buildItemPlaceholders += `<div style="font-size:11px;font-weight:bold;color:#f0c040;text-transform:uppercase;letter-spacing:0.05em;padding:4px 0 2px;">National Projects</div>`;
  }
  for (let idx = 0; idx < orderedBuildings.length; idx++) {
    const b = orderedBuildings[idx];
    const cost = getDisplayedCost(b.id);
    const turns = yields.production > 0 ? Math.ceil(cost / yields.production) : '∞';
    const isNP = !!b.nationalProject;
    const displayedYields = isNP ? b.civYieldBonus ?? b.yields : b.yields;
    const yieldParts: string[] = [];
    if (displayedYields.food) yieldParts.push(`+${displayedYields.food} 🌾`);
    if (displayedYields.production) yieldParts.push(`+${displayedYields.production} ⚒️`);
    if (displayedYields.gold) yieldParts.push(`+${displayedYields.gold} 💰`);
    if (displayedYields.science) yieldParts.push(`+${displayedYields.science} 🔬`);
    const yieldScope = isNP ? 'Empire-wide: ' : '';
    const yieldStr = yieldParts.length > 0
      ? `${yieldScope}${yieldParts.join(' ')} · `
      : '';
    const futureUpkeep = getFutureBuildingUpkeep(b.id);
    const upkeepStr = futureUpkeep > 0 ? ` · Upkeep: -${futureUpkeep}/turn` : ' · Free support';
    const npBorder = isNP ? 'border:1px solid rgba(240,192,64,0.5);' : 'border:1px solid rgba(255,255,255,0.2);';
    const deadline = isNP ? ` · Era ${(b.nationalProject!.homeEra) + 1} deadline` : '';
    if (idx === nationalProjectBuildings.length && nationalProjectBuildings.length > 0) {
      buildItemPlaceholders += `<div style="font-size:11px;font-weight:bold;color:#aaa;text-transform:uppercase;letter-spacing:0.05em;padding:6px 0 2px;">Buildings</div>`;
    }
    // A real button: a clickable div cannot be focused or activated from the keyboard, and this is how a city
    // queues production (#1459).
    buildItemPlaceholders += `<button type="button" class="build-item" data-item-id="${b.id}" style="display:block;width:100%;color:inherit;font:inherit;text-align:left;background:rgba(255,255,255,0.1);${npBorder}border-radius:8px;padding:10px;margin-bottom:6px;cursor:pointer;">
      <span style="display:block;font-weight:bold;font-size:13px;">${getProductionItemIconHtml(b.id, productionIconOwner)} <span data-text="build-name-${idx}"></span></span>
      <span style="display:block;font-size:11px;opacity:0.7;">${yieldStr}${turns} turns${upkeepStr}${deadline}</span>
      ${resourceRequirementLine(b.id, b.resourceRequired)}
      ${arsenalStatusLine(b.id)}
      <span style="display:block;font-size:10px;opacity:0.5;" data-text="build-desc-${idx}"></span>
    </button>`;
  }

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

  function buildLockedItemReason(resourceId: ResourceType, techs: string[]): string {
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

  let lockedItemsHtml = '';
  for (const item of visibleLockedItems) {
    lockedItemsHtml += `<div style="background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);border-radius:8px;padding:10px;margin-bottom:6px;opacity:0.5;">`;
    lockedItemsHtml += `<div style="font-weight:bold;font-size:13px;">🔒 ${getProductionItemIconHtml(item.id, productionIconOwner)} `;
    lockedItemsHtml += `<span data-locked-name="${item.id}"></span></div>`;
    lockedItemsHtml += `<div style="font-size:11px;" data-locked-reason="${item.id}"></div>`;
    lockedItemsHtml += `</div>`;
  }

  const showMoreButton = hiddenLockedCount > 0
    ? `<button type="button" data-locked-show-more="true" style="width:100%;min-height:44px;padding:8px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.18);border-radius:6px;color:rgba(255,255,255,0.75);cursor:pointer;font-size:12px;">Show ${hiddenLockedCount} more locked</button>`
    : '';

  const lockedSectionHtml = lockedItems.length > 0
    ? `<div data-section="locked-items" style="margin-top:12px;">
        <div style="font-weight:bold;font-size:13px;color:rgba(255,255,255,0.5);margin-bottom:8px;">🔒 Locked — missing requirements</div>
        ${lockedItemsHtml}
        ${showMoreButton}
      </div>`
    : '';

  let unitPlaceholders = '';
  for (let idx = 0; idx < availableUnits.length; idx++) {
    const u = availableUnits[idx];
    const cost = getDisplayedCost(u.type);
    const turns = yields.production > 0 ? Math.ceil(cost / yields.production) : '∞';
    unitPlaceholders += `<button type="button" class="build-item" data-item-id="${u.type}" style="display:block;width:100%;color:inherit;font:inherit;text-align:left;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);border-radius:8px;padding:10px;margin-bottom:6px;cursor:pointer;">
      <span style="display:block;font-weight:bold;font-size:13px;">${getProductionItemIconHtml(u.type, productionIconOwner)} <span data-text="unit-name-${idx}"></span></span>
      <span style="display:block;font-size:11px;opacity:0.7;">Cost: ${cost} · ${turns} turns</span>
      <span style="display:block;font-size:11px;opacity:0.82;margin-top:3px;" data-unit-role-summary="${u.type}"></span>
      <span style="display:block;font-size:10px;opacity:0.72;margin-top:2px;line-height:1.35;" data-unit-role-facts="${u.type}"></span>
      ${resourceRequirementLine(u.type, u.resourceRequired)}
    </button>`;
  }

  let compactWonderHtml = '';
  for (let idx = 0; idx < compactWonderEntries.length; idx++) {
    const entry = compactWonderEntries[idx];
    const turns = yields.production > 0 ? Math.ceil(entry.productionCost / yields.production) : '∞';
    compactWonderHtml += `
      <button type="button" data-wonder-card="${entry.wonderId}" style="display:block;width:100%;color:inherit;font:inherit;text-align:left;background:rgba(232,193,112,0.12);border:1px solid rgba(232,193,112,0.34);border-radius:8px;padding:10px;margin-bottom:6px;cursor:pointer;">
        <span style="display:block;font-weight:bold;font-size:13px;">${productionIconHtml(entry.queueItemId)} <span data-text="wonder-name-${idx}"></span></span>
        <span style="display:block;font-size:11px;color:#e8c170;"><span data-text="wonder-state-${idx}"></span> · ${entry.productionCost} production · ${turns} turns</span>
        <span style="display:block;font-size:10px;opacity:0.65;" data-text="wonder-summary-${idx}"></span>
        <span style="display:block;font-size:10px;opacity:0.72;" data-text="wonder-recovery-${idx}"></span>
        <span style="display:block;font-size:10px;opacity:0.72;" data-text="wonder-resumed-${idx}"></span>
      </button>
    `;
  }
  const compactWonderSectionHtml = `
    <div data-section="compact-wonder-build-list" style="margin-top:12px;margin-bottom:12px;">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;">
        <h3 style="font-size:14px;margin:0;">Wonder Ambitions</h3>
        <button type="button" data-open-wonder-panel="true" style="min-height:44px;padding:7px 10px;background:rgba(232,193,112,0.16);border:1px solid rgba(232,193,112,0.45);border-radius:6px;color:#f0d897;cursor:pointer;font-size:12px;">Show all ambitions</button>
      </div>
      ${compactWonderEntries.length > 0
        ? compactWonderHtml
        : '<div style="font-size:12px;opacity:0.65;">No near-term legendary wonders fit this city yet.</div>'}
    </div>
  `;

  const landmarkPreview = getLegendaryLandmarkPreviewViewForCity(state, state.currentPlayer, city.id);
  const landmarkPreviewHtml = landmarkPreview
    ? `<div data-section="legendary-landmark-preview" style="background:rgba(232,193,112,0.08);border:1px solid rgba(232,193,112,0.22);border-radius:8px;padding:10px;margin-bottom:12px;">
        <div style="font-weight:bold;font-size:13px;color:#e8c170;margin-bottom:6px;">Legendary landmarks</div>
        ${landmarkPreview.items.map((item, index) => `<div data-landmark-preview="${item.wonderId}" style="font-size:12px;opacity:0.86;"><span data-text="landmark-preview-${index}"></span></div>`).join('')}
      </div>`
    : '';

  // Idle production selector — always visible; conversion only fires when queue is empty.
  const activeMode = city.idleProduction ?? 'none';
  const goldActive = activeMode === 'gold' ? 'border-color:#d4aa2c;background:rgba(212,170,44,0.3);' : '';
  const sciActive = activeMode === 'science' ? 'border-color:#6496ff;background:rgba(100,150,255,0.3);' : '';
  const noneActive = activeMode === 'none' ? 'border-color:rgba(255,255,255,0.5);background:rgba(255,255,255,0.2);' : '';
  const idleSelectorHtml = `
    <div style="background:rgba(255,255,255,0.08);border-radius:10px;padding:12px;margin-bottom:16px;">
      <div style="font-weight:bold;color:#e8c170;margin-bottom:6px;">Idle Production</div>
      <div style="font-size:12px;opacity:0.7;margin-bottom:8px;">When idle, convert +${yields.production}/turn production to:</div>
      <div style="display:flex;gap:8px;">
        <button type="button" data-idle-mode="gold" style="flex:1;padding:8px;background:rgba(212,170,44,0.15);border:1px solid rgba(212,170,44,0.4);border-radius:6px;color:white;cursor:pointer;font-size:12px;${goldActive}">💰 Gold +${yields.production}/turn</button>
        <button type="button" data-idle-mode="science" style="flex:1;padding:8px;background:rgba(100,150,255,0.15);border:1px solid rgba(100,150,255,0.4);border-radius:6px;color:white;cursor:pointer;font-size:12px;${sciActive}">🔬 Science +${yields.production}/turn</button>
        <button type="button" data-idle-mode="none" style="flex:1;padding:8px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.2);border-radius:6px;color:white;cursor:pointer;font-size:12px;${noneActive}">None</button>
      </div>
      ${idleDecision?.dormant ? '<div data-idle-dormant="true" style="font-size:11px;opacity:0.75;margin-top:6px;">Conversion is paused while something is queued. It applies on a turn that starts with an empty queue.</div>' : ''}
      ${city.productionQueue.length === 0 && city.productionProgress > 0 ? `<div data-stored-production="true" style="font-size:11px;opacity:0.85;margin-top:6px;color:#e8c170;">${Math.floor(city.productionProgress)} production carried over is waiting and will go into the next item you build.</div>` : ''}
    </div>
  `;

  // #1506 MR09 task 9: the active occurrence's hard recipe, shown without hover. Only a funded head
  // gets a completion estimate; a waiting head keeps the exact deficit and a clearly separate
  // production-only effort figure.
  const activeMaterialHtml = activeMaterial && activeMaterial.rows.length > 0
    ? `
        <div data-active-materials="true" style="margin-top:10px;border-top:1px solid rgba(232,193,112,0.22);padding-top:10px;">
          <div style="font-size:12px;font-weight:bold;" data-text="prod-material-status"></div>
          ${activeMaterial.rows.map(row => `
            <div style="font-size:11px;opacity:0.85;margin-top:2px;" data-material-good="${row.goodId}">
              <span data-text="prod-material-${row.goodId}"></span>
            </div>
          `).join('')}
          <div style="font-size:11px;opacity:0.8;margin-top:4px;color:#d9a25c;" data-text="prod-material-effort"></div>
        </div>
      `
    : '';

  const activeSoftTerms = city.owner === state.currentPlayer
    ? getCityMaterialProjection(state, city.id).softTerms
    : null;
  const activeSoftHtml = activeSoftTerms
    ? `
        <div data-active-soft-terms="true" style="font-size:11px;opacity:0.85;margin-top:6px;color:#d9a25c;">
          <span data-text="prod-soft-term"></span>
        </div>
      `
    : '';

  // Current production placeholders
  const fuelStatus = getCityFuelStatus(state, city);
  const fuelStatusHtml = fuelStatus.length > 0
    ? `<div data-city-fuel="true" style="background:rgba(255,255,255,0.06);border-radius:8px;padding:8px 10px;margin-bottom:12px;font-size:12px;color:#e8c170;"><span data-text="city-fuel-status"></span></div>`
    : '';

  let currentProductionHtml = '';
  if (city.productionQueue.length > 0) {
    const currentItem = city.productionQueue[0];
    const totalCost = getDisplayedCost(currentItem);
    const progress = totalCost > 0 ? Math.round((city.productionProgress / totalCost) * 100) : 0;
    const rushBuyLabel = rushBuyQuote.cost > 0 ? `Buy now: ${rushBuyQuote.cost} gold` : 'Buy now';
    const rushDisabled = !rushBuyQuote.available || !callbacks.onRushBuyActiveProduction;
    const rushDisabledAttr = rushDisabled ? 'disabled' : '';
    const rushButtonStyle = rushDisabled
      ? 'background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.12);color:rgba(255,255,255,0.45);cursor:not-allowed;'
      : 'background:#d4aa2c;border:1px solid rgba(255,255,255,0.2);color:#1f1700;cursor:pointer;';

    currentProductionHtml = `
      <div style="background:rgba(255,255,255,0.1);border-radius:10px;padding:12px;margin-bottom:16px;">
        <div data-current-production-summary tabindex="-1">
          <div style="font-weight:bold;color:#e8c170;">Producing: ${getProductionItemIconHtml(currentItem, productionIconOwner)} <span data-text="prod-name"></span></div>
          <div style="font-size:12px;opacity:0.7;" data-text="prod-eta"></div>
        </div>
        <div style="background:rgba(0,0,0,0.3);border-radius:4px;height:8px;margin-top:8px;">
          <div style="background:#6b9b4b;border-radius:4px;height:8px;width:${progress}%;"></div>
        </div>
        ${activeMaterialHtml}
        ${activeSoftHtml}
        ${activeLegendaryEntry ? `
          <div data-active-legendary="true" style="margin-top:10px;border-top:1px solid rgba(232,193,112,0.22);padding-top:10px;">
            <div style="font-size:12px;color:#e8c170;" data-text="legendary-milestone"></div>
            <div style="font-size:12px;opacity:0.82;" data-text="legendary-reward-teaser"></div>
            <div style="font-size:12px;opacity:0.82;" data-text="legendary-race-tension"></div>
            <div style="font-size:12px;opacity:0.82;" data-text="legendary-queue-continuity"></div>
            <button type="button" data-open-active-wonder-journal="true" style="min-height:44px;margin-top:8px;padding:7px 10px;background:rgba(232,193,112,0.16);border:1px solid rgba(232,193,112,0.45);border-radius:6px;color:#f0d897;cursor:pointer;font-size:12px;">Open Journal</button>
          </div>
        ` : ''}
        <div style="display:flex;align-items:center;gap:8px;margin-top:10px;flex-wrap:wrap;">
          <button type="button" data-rush-buy="active" ${rushDisabledAttr} title="" style="min-height:44px;padding:7px 10px;border-radius:6px;font-size:12px;font-weight:bold;${rushButtonStyle}">${rushBuyLabel}</button>
          ${rushBuyReason ? '<span style="font-size:11px;color:#d9a25c;" data-text="rush-reason"></span>' : ''}
        </div>
        ${productionNotes.rushNote ? '<div data-rush-note="true" style="font-size:11px;opacity:0.85;margin-top:6px;"></div>' : ''}
        ${productionNotes.stalledNote ? '<div data-production-stalled="true" style="font-size:11px;color:#d9a25c;margin-top:6px;"></div>' : ''}
        ${productionNotes.overflowNote ? '<div data-overflow-note="true" style="font-size:11px;opacity:0.8;margin-top:6px;"></div>' : ''}
      </div>
    `;
  }

  // Compute timing for each follow-up queue item (productionQueue[1+])
  const followUpTimings: Array<{ startTurns: number; finishTurns: number } | null> = [];
  if (city.productionQueue.length > 1 && yields.production > 0) {
    const currentItem0 = city.productionQueue[0];
    const currentCost0 = getDisplayedCost(currentItem0);
    // At least one turn: even an already-covered item completes during end-of-turn processing, never "in 0 turns".
    let elapsed = Math.max(1, Math.ceil(Math.max(0, currentCost0 - city.productionProgress) / yields.production));
    for (let i = 1; i < city.productionQueue.length; i++) {
      const followId = city.productionQueue[i];
      const followCost = getDisplayedCost(followId);
      const duration = Math.ceil(followCost / yields.production);
      followUpTimings.push({ startTurns: elapsed, finishTurns: elapsed + duration });
      elapsed += duration;
    }
  } else {
    for (let i = 1; i < city.productionQueue.length; i++) {
      followUpTimings.push(null);
    }
  }

  const queueBtnStyle = 'padding:4px 8px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);border-radius:4px;color:white;cursor:pointer;font-size:13px;';
  const queueBtnDisabledStyle = 'padding:4px 8px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);border-radius:4px;color:rgba(255,255,255,0.3);font-size:13px;cursor:not-allowed;';
  const lastQueueIdx = city.productionQueue.length - 1;
  let queueRowsHtml = '';
  for (let idx = 1; idx < city.productionQueue.length; idx++) {
    const timing = followUpTimings[idx - 1];
    const material = materialQueueRows[idx];
    // A tail never holds a claim, so it always says so. Its timed suffix is only shown when the
    // active head is funded and this tail's own recipe could be funded now; otherwise materials
    // make the start unbounded.
    const canEstimateTiming = headMaterialsFunded && (material ? material.funded : true);
    const slotLabel = `Queue slot ${idx} · Planned, not reserved`;
    const timingLabel = timing && canEstimateTiming
      ? `Starts in ${timing.startTurns} turns · Done in ${timing.finishTurns} turns`
      : '';
    const downStyle = idx === lastQueueIdx ? queueBtnDisabledStyle : queueBtnStyle;
    const downDisabled = idx === lastQueueIdx ? 'disabled' : '';
    // Only the slot right behind the active item can take its place; moving it up erases the stored production.
    const headChangeWarning = idx === 1 ? describeHeadChangeLoss(getQueueMoveConsequence(city, 1, 0).progressLost) : null;
    queueRowsHtml += `
      <div data-queue-index="${idx}" style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;background:rgba(255,255,255,0.06);border-radius:8px;padding:8px;">
        <div>
          <div style="font-weight:bold;">${getProductionItemIconHtml(city.productionQueue[idx], productionIconOwner)} <span data-text="queue-name-${idx}"></span></div>
          <div style="font-size:11px;opacity:0.7;">${slotLabel}</div>
          ${timingLabel ? `<div style="font-size:11px;opacity:0.7;">${timingLabel}</div>` : ''}
          ${material && material.rows.length > 0 ? `<div style="font-size:11px;opacity:0.8;margin-top:2px;" data-text="queue-material-${idx}"></div>` : ''}
          ${headChangeWarning ? '<div data-head-change-warning="true" style="font-size:11px;color:#d9a25c;margin-top:2px;"></div>' : ''}
        </div>
        <div style="display:flex;gap:6px;">
          <button type="button" data-queue-action="up" data-queue-index="${idx}" style="${queueBtnStyle}">↑</button>
          <button type="button" data-queue-action="down" data-queue-index="${idx}" style="${downStyle}" ${downDisabled}>↓</button>
          <button type="button" data-queue-action="remove" data-queue-index="${idx}" style="${queueBtnStyle}">✕</button>
        </div>
      </div>
    `;
  }

  const navHtml = (callbacks.onPrevCity || callbacks.onNextCity)
    ? `<div style="display:flex;align-items:center;gap:8px;">
        <button type="button" id="city-prev" aria-label="Previous city" style="min-width:44px;min-height:44px;color:inherit;font:inherit;border:none;cursor:pointer;font-size:20px;padding:4px 8px;background:rgba(255,255,255,0.1);border-radius:6px;">&#8249;</button>
        <button type="button" id="city-next" aria-label="Next city" style="min-width:44px;min-height:44px;color:inherit;font:inherit;border:none;cursor:pointer;font-size:20px;padding:4px 8px;background:rgba(255,255,255,0.1);border-radius:6px;">&#8250;</button>
      </div>`
    : '';

  const cityHp = city.hp ?? 100;
  const cityDamaged = cityHp < 100;
  const cityRegenerating = cityDamaged && isCityHpRegenerating(state, city);
  const siegeHpPct = Math.max(0, cityHp);
  const hpStatusLabel = cityRegenerating
    ? `🩹 Recovering — ${cityHp}/100 HP (+5/turn)`
    : `⚔️ Under siege — ${cityHp}/100 HP (no regen)`;
  const siegeBarHtml = cityDamaged
    ? `<div style="margin-top:6px;">
        <div style="font-size:12px;color:${cityRegenerating ? '#4ade80' : '#f87171'};font-weight:bold;">${hpStatusLabel}</div>
        <div style="background:rgba(0,0,0,0.4);border-radius:4px;height:6px;margin-top:4px;width:120px;">
          <div style="background:${cityRegenerating ? '#4ade80' : '#ef4444'};border-radius:4px;height:6px;width:${siegeHpPct}%;transition:width 0.3s;"></div>
        </div>
      </div>`
    : '';

  // #1333: the blockaded city's OWNER is told the consequence. Derived from
  // authoritative simulation truth (pirates + hostile major-civ warships), never
  // from what this viewer can see -- a third party's panel must not reveal a
  // foreign fleet, so this row only renders for the city's owner.
  const cityIsBlockaded = city.owner === state.currentPlayer
    && getBlockadedCityIds(state).includes(city.id);
  const blockadeStatusHtml = cityIsBlockaded
    ? '<div style="font-size:12px;color:#f87171;font-weight:bold;margin-top:4px;">⚓ Blockaded — −25% gold, sea trade suspended</div>'
    : '';

  const ownerCivForDefense = state.civilizations[city.owner];
  const defenseRating = ownerCivForDefense
    ? Math.round(getCityIntrinsicStrength(city, ownerCivForDefense.techState.completed ?? [], 'land'))
    : 0;
  const defenseRatingHtml = `
    <div style="font-size:11px;opacity:0.7;margin-top:4px;">
      🛡️ Defense: ${defenseRating}
    </div>`;
  const fortificationCapacity = city.owner === state.currentPlayer
    ? getFortificationCapacity(state, city.owner)
    : null;
  const fortificationCapacityHtml = fortificationCapacity
    ? `<div style="font-size:11px;opacity:0.7;margin-top:2px;">🏰 Forts: ${fortificationCapacity.built}/${fortificationCapacity.limit}</div>`
    : '';

  const html = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
      <div>
        <h2 style="font-size:18px;color:#e8c170;margin:0;"><span data-text="city-name"></span></h2>
        <div style="font-size:12px;opacity:0.7;">Population: <span data-text="city-pop"></span></div>
        ${city.occupation ? '<div style="font-size:12px;color:#e8c170;" data-text="occupied-status"></div>' : ''}
        ${occupiedMoodText ? '<div style="font-size:12px;color:#d9a25c;" data-text="occupied-mood"></div>' : ''}
        ${siegeBarHtml}
        ${blockadeStatusHtml}
        ${defenseRatingHtml}
        ${fortificationCapacityHtml}
      </div>
      <div style="display:flex;align-items:center;gap:8px;">
        ${navHtml}
        <button type="button" id="city-close" aria-label="Close city panel" style="min-width:44px;min-height:44px;color:inherit;font:inherit;border:none;cursor:pointer;font-size:24px;background:none;">&#x2715;</button>
      </div>
    </div>

    <div style="display:flex;gap:16px;margin-bottom:16px;font-size:13px;">
      <span>🌾 +<span data-text="yield-food"></span></span>
      <span>⚒️ +<span data-text="yield-prod"></span></span>
      <span>💰 +<span data-text="yield-gold"></span></span>
      <span>🔬 +<span data-text="yield-science"></span></span>
    </div>
    ${techYieldParts.length > 0 ? `
    <div style="background:rgba(255,255,255,0.06);border-radius:8px;padding:10px 12px;margin-bottom:16px;">
      <div style="font-size:13px;font-weight:bold;color:#e8c170;margin-bottom:6px;">From technology</div>
      ${techYieldParts.map((_, idx) => `<div style="font-size:12px;opacity:0.85;" data-tech-yield="${idx}"></div>`).join('')}
    </div>` : ''}
    ${resourceBonusSectionHtml}
    <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:16px;font-size:12px;color:#d9d3c0;">
      <span title="" data-maintenance-summary>Free support: ${cityFreeBuildings} buildings, ${economyStatus.breakdown.freeUnits} units</span>
      <span title="" data-maintenance-summary>Paid upkeep: -${cityMaintenance.upkeep} city / -${economyStatus.unitMaintenance} empire</span>
      <span>Net treasury: ${economyStatus.netGoldPerTurn >= 0 ? '+' : ''}${economyStatus.netGoldPerTurn}/turn</span>
      ${economyStatus.strainLevel !== 'none' ? '<span style="color:#d9a25c;" data-text="economy-strain"></span>' : ''}
    </div>
    ${showTradeRoutes ? '<div data-section="trade-routes" style="background:rgba(255,255,255,0.06);border-radius:8px;padding:10px 12px;margin-bottom:16px;"></div>' : ''}
    ${immunitySectionHtml}
    ${spreadWarningHtml}
    ${lockoutSectionHtml}
    ${unrestSectionHtml}
    ${levySectionHtml}
    ${crisisSectionHtml}
    ${famineSectionHtml}
    ${catastropheSectionHtml}
    ${faithSectionHtml}
    ${resilienceSectionHtml}
    ${stampedeSectionHtml}

    <div role="group" aria-label="City sections" style="display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap;">
      <button type="button" id="tab-list" aria-pressed="true" style="min-height:44px;color:inherit;font:inherit;border:none;padding:6px 16px;border-radius:6px;cursor:pointer;font-size:12px;background:rgba(255,255,255,0.15);font-weight:bold;">Queue</button>
      <button type="button" id="tab-districts" aria-pressed="false" style="min-height:44px;color:inherit;font:inherit;border:none;padding:6px 16px;border-radius:6px;cursor:pointer;font-size:12px;background:rgba(255,255,255,0.05);font-weight:normal;">Districts</button>
      <button type="button" id="tab-citizens" aria-pressed="false" style="min-height:44px;color:inherit;font:inherit;border:none;padding:6px 16px;border-radius:6px;cursor:pointer;font-size:12px;background:rgba(255,255,255,0.05);font-weight:normal;">Citizens</button>
      <button type="button" id="tab-wonders" style="min-height:44px;color:inherit;font:inherit;border:none;padding:6px 16px;border-radius:6px;cursor:pointer;font-size:12px;background:rgba(255,255,255,0.05);">Legendary Wonders</button>
    </div>
    <div id="city-list-view">
      ${fuelStatusHtml}${landmarkPreviewHtml}${idleSelectorHtml}${currentProductionHtml}
      ${city.productionQueue.length > 1 ? `<div style="background:rgba(255,255,255,0.08);border-radius:10px;padding:12px;margin-bottom:16px;"><div style="font-weight:bold;color:#e8c170;margin-bottom:8px;">Production Queue</div>${queueRowsHtml}</div>` : ''}
      ${cityWonderProject ? `<div style="margin-bottom:12px;font-size:12px;opacity:0.75;">Wonder carryover: ${cityWonderProject.transferableProduction}</div>` : ''}
      ${city.buildings.length > 0 ? `<div style="margin-bottom:16px;"><h3 style="font-size:14px;margin:0 0 8px;">Buildings</h3>${buildingPlaceholders}</div>` : ''}
      <div><h3 style="font-size:14px;margin:0 0 8px;">Build</h3>
        ${buildItemPlaceholders}
        ${compactWonderSectionHtml}
        <div style="margin-top:12px;font-size:12px;opacity:0.5;margin-bottom:8px;">Units</div>
        <div data-section="trainable-units">${unitPlaceholders}</div>
        ${lockedSectionHtml}
      </div>
    </div>
    <div id="city-districts-view" style="display:none;"></div>
    <div id="city-citizens-view" style="display:none;"></div>
  `;

  panel.innerHTML = html;

  // Inject dynamic text via textContent (safe). Placeholders are found through one index, not a DOM walk per row.
  const slot = createSlotIndex(panel);
  const setText = (sel: string, text: string) => {
    const el = slot('data-text', sel);
    if (el) el.textContent = text;
  };
  const byId = <T extends HTMLElement>(id: string): T | null => slot('id', id) as T | null;

  setText('city-name', city.name);
  setText('city-pop', String(city.population));
  if (city.occupation) {
    setText('occupied-status', occupiedStatus);
  }
  if (occupiedMoodText) {
    setText('occupied-mood', occupiedMoodText);
  }
  setText('yield-food', String(yields.food));
  setText('yield-prod', String(yields.production));
  setText('yield-gold', String(yields.gold));
  setText('yield-science', String(yields.science));
  if (stampedeStatus) setText('stampede-status', stampedeStatus);

  if (showSpreadWarning && contagionSourceCity) {
    setText(
      'contagion-spread-warning',
      `Unrest is spreading from ${contagionSourceCity.name} (+${Math.round(contagionSpread.pressure)} pressure/turn) — garrison a unit to block it.`,
    );
  }

  if (city.unrestLevel > 0) {
    setText(
      'concede-appease-help',
      'Appease is cheap and repeatable but unrest can return. Concede costs more but grants long immunity to new unrest.',
    );
  }

  crisisChips.forEach((chip, idx) => {
    const displayName = getCrisisDisplayName(chip.flavor, currentCivEra);
    const stageText = chip.sabotaged
      ? chip.sabotageDiscoveredBy
        ? `Remedy underway — ${chip.sabotageDiscoveredBy}'s spies were caught disrupting relief!`
        : 'Remedy underway — relief efforts have been mysteriously disrupted'
      : chip.remedyPending
      ? `Remedy underway — cured in ${Math.max(0, chip.remedyCompletionTurn! - state.turn)} turn${Math.max(0, chip.remedyCompletionTurn! - state.turn) === 1 ? '' : 's'}`
      : chip.isQuarantined
        ? `Quarantined — spread stopped, −${chip.quarantinedPenaltyPct}% yields`
        : `⚠️ ${displayName} — −${chip.yieldPenaltyPct}% yields`;
    setText(`crisis-stage-${idx}`, stageText);
    const advisorLine = chip.flavor.advisorLine
      .replace('{name}', displayName)
      .replace('{city}', city.name);
    setText(`crisis-advisor-${idx}`, advisorLine);
  });

  famineChips.forEach((chip, idx) => {
    const displayName = getCrisisDisplayName(chip.flavor, currentCivEra);
    const stageText = chip.remedyPending
      ? `Grain shipment underway — arrives in ${Math.max(0, chip.remedyCompletionTurn! - state.turn)} turn${Math.max(0, chip.remedyCompletionTurn! - state.turn) === 1 ? '' : 's'}`
      : chip.isQuarantined
        ? `Quarantined — spread stopped, −${chip.foodPenaltyPct}% food`
        : `⚠️ ${displayName} — −${chip.foodPenaltyPct}% food`;
    setText(`famine-stage-${idx}`, stageText);
    const advisorLine = chip.flavor.advisorLine
      .replace('{name}', displayName)
      .replace('{city}', city.name);
    setText(`famine-advisor-${idx}`, advisorLine);
    const progressText = chip.surplusStreak > 0
      ? `Food surplus is recovering — ${chip.turnsToAutoContain} more turn${chip.turnsToAutoContain === 1 ? '' : 's'} of surplus ends the famine here`
      : 'Build farms or a granary to run a food surplus and end the famine naturally';
    setText(`famine-progress-${idx}`, progressText);
    if (chip.showsEpidemicControlLine) {
      setText(`famine-epidemic-control-${idx}`, 'Epidemic Control halves how often this famine costs population on Veteran difficulty.');
    }
  });

  if (faithData) {
    const statusText = faithData.isHolyCity
      ? `Holy City of ${faithData.religionName}`
      : faithData.inProgress
        ? `Converting to ${faithData.religionName}${faithData.turnsRemaining !== null ? ` — ~${faithData.turnsRemaining} turn${faithData.turnsRemaining === 1 ? '' : 's'} remaining` : ''}`
        : `Follows ${faithData.religionName}`;
    setText('faith-status', statusText);
    if (faithData.loyalty) {
      const { pressuringCivName, points, threshold, tick, counterplaySuffix } = faithData.loyalty;
      setText('faith-loyalty', `Loyalty to ${pressuringCivName}: ${points} / ${threshold}${counterplaySuffix}`);
      const loyaltyRowEl = slot('data-text', 'faith-loyalty') as HTMLElement | null;
      if (loyaltyRowEl) {
        loyaltyRowEl.title = `Rises by ${tick}/turn toward ${pressuringCivName}. Garrisoning a unit in this city pauses the tick entirely. A Temple halves the tick. At ${threshold} points the city defects.`;
      }
    }
  }

  catastropheChips.forEach((chip, idx) => {
    const displayName = getCrisisDisplayName(chip.flavor, currentCivEra);
    // 'active' should be effectively unobservable (the shock applies the same turn the
    // scheduler starts it), but shown honestly rather than assuming it never renders.
    const stageText = chip.crisis.stage === 'recovery'
      ? `Recovering — restore devastated tiles, −${chip.recoveryPenaltyPct}% city yields`
      : `⚠️ ${displayName} strikes!`;
    setText(`catastrophe-stage-${idx}`, stageText);
    const advisorLine = chip.flavor.advisorLine
      .replace('{name}', displayName)
      .replace('{city}', city.name);
    setText(`catastrophe-advisor-${idx}`, advisorLine);
  });

  // Tech-yield breakdown rows via textContent (XSS-safe)
  techYieldParts.forEach((part, idx) => {
    const el = slot('data-tech-yield', String(idx));
    if (!el) return;
    const pieces: string[] = [];
    if (part.yields.food) pieces.push(`+${part.yields.food} 🌾`);
    if (part.yields.production) pieces.push(`+${part.yields.production} ⚒️`);
    if (part.yields.gold) pieces.push(`+${part.yields.gold} 💰`);
    if (part.yields.science) pieces.push(`+${part.yields.science} 🔬`);
    el.textContent = `${part.label}: ${pieces.join(' ')}`;
  });

  // Populate unrest pressure breakdown rows via textContent (XSS-safe) (#552)
  pressureBreakdownRows.forEach((row, idx) => {
    const el = slot('data-pressure-row', String(idx));
    if (el) el.textContent = `${row.label}: ${row.amount > 0 ? '+' : ''}${Math.round(row.amount)}`;
  });

  // #919 MR3: populate the recommendation sub-lines via textContent (XSS-safe),
  // greyed when the lever is not actionable right now.
  unrestRecommendations.forEach((rec, ri) => {
    const el = slot('data-recommendation-row', String(ri)) as HTMLElement | null;
    if (!el) return;
    const { icon, text } = unrestRecommendationCopy(rec);
    el.dataset.availability = rec.availability;
    if (rec.availability !== 'now') el.style.opacity = '0.6';
    el.textContent = `→ ${icon} ${text}`;
  });

  // Populate resource bonus rows via textContent (XSS-safe)
  for (const def of happinessResources) {
    const el = slot('data-res-happiness', def.id);
    if (el) el.textContent = `${def.icon} ${resourceDisplayName(def.id, def.name)} → ${getResourceAccessLabel(def)}`;
  }
  for (const [idx, worked] of workedResourceEffects.entries()) {
    const def = RESOURCE_DEFINITIONS.find(candidate => candidate.id === worked.resource);
    if (!def) continue;
    const el = slot('data-res-yield', String(idx));
    if (el) el.textContent = `${def.icon} ${resourceDisplayName(def.id, def.name)} → ${getResourceEffectLabel(worked.effect)}`;
  }

  if (city.productionQueue.length > 0) {
    const currentItem = city.productionQueue[0];
    const totalCost = getDisplayedCost(currentItem);
    // The decision query owns the ETA (min 1 turn, 0 production or a lock => no ETA), so a locked city no longer
    // shows a turn count it cannot reach. #1506 MR09: a materially waiting head has no completion estimate.
    const turnsLeft = productionDecision
      ? (productionDecision.turnsToComplete ?? '∞')
      : (yields.production > 0 ? Math.max(1, Math.ceil((totalCost - city.productionProgress) / yields.production)) : '∞');
    setText(
      'city-fuel-status',
      fuelStatus
        .map(entry => `${entry.buildingId}: ${entry.powered ? 'fueled' : 'fallback (no fuel)'} · ${entry.goodId.replace('resource:', '')}`)
        .join(' · '),
    );
    setText('prod-name', getProductionDisplayName(currentItem));
    const waitingForMaterials = activeMaterial !== null && !activeMaterial.funded;
    const unknownHead = activeMaterial !== null && !activeMaterial.known;
    setText(
      'prod-eta',
      unknownHead
        ? 'Unknown production item — completion cannot be estimated'
        : waitingForMaterials
          ? 'Waiting for materials — completion estimate unknown until the recipe is funded'
          : `${turnsLeft} turns remaining (estimate from current production)`,
    );
    if (activeMaterial && activeMaterial.rows.length > 0) {
      setText('prod-material-status', waitingForMaterials ? 'Waiting for materials' : 'Funded — materials are available');
      for (const row of activeMaterial.rows) {
        const parts = [`${row.icon} ${row.name}: ${row.available}/${row.required} available`];
        parts.push(`${row.free} free`);
        if (row.committed > 0) parts.push(`${row.committed} reserved`);
        if (row.missing > 0) parts.push(`missing ${row.missing}`);
        setText(`prod-material-${row.goodId}`, parts.join(' · '));
      }
      setText(
        'prod-material-effort',
        waitingForMaterials && activeMaterial.productionOnlyTurns !== null
          ? `Production-only effort: ${activeMaterial.productionOnlyTurns} turn${activeMaterial.productionOnlyTurns === 1 ? '' : 's'} after materials are funded (not a completion estimate)`
          : '',
      );
    }
    if (activeSoftTerms) {
      const saved = Math.round((1 - activeSoftTerms.multiplier) * 100);
      const reserved = activeSoftTerms.rows
        .map(row => `${row.quantity} ${getMaterialGoodPresentation(row.goodId)?.name ?? row.goodId}`)
        .join(', ');
      const substituted = activeSoftTerms.substitutions
        .map(resource => RESOURCE_DEFINITIONS.find(def => def.id === resource)?.name ?? resource)
        .join(', ');
      const via = [
        reserved ? `${reserved} reserved` : '',
        substituted ? `${substituted} via Circular Manufacturing` : '',
      ].filter(Boolean).join(' · ');
      setText('prod-soft-term', `Soft term: ${saved}% cheaper${via ? ` · ${via}` : ''}`);
    }
    if (productionNotes.rushNote) panel.querySelector('[data-rush-note]')!.textContent = productionNotes.rushNote;
    if (productionNotes.stalledNote) panel.querySelector('[data-production-stalled]')!.textContent = productionNotes.stalledNote;
    if (productionNotes.overflowNote) panel.querySelector('[data-overflow-note]')!.textContent = productionNotes.overflowNote;
    if (rushBuyReason) {
      setText('rush-reason', rushBuyReason);
    }
    if (activeLegendaryEntry) {
      setText('legendary-milestone', activeLegendaryEntry.milestoneLabel ?? '');
      setText('legendary-reward-teaser', `Reward: ${activeLegendaryEntry.rewardSummary}`);
      setText('legendary-race-tension', activeLegendaryEntry.raceTensionLabel ?? 'Construction underway');
      setText('legendary-queue-continuity', activeLegendaryEntry.queueContinuityLabel ?? '');
    }
    const rushButton = panel.querySelector<HTMLElement>('[data-rush-buy]');
    if (rushButton && rushBuyReason) rushButton.title = rushBuyReason;
  }
  panel.querySelectorAll<HTMLElement>('[data-maintenance-summary]').forEach(el => {
    el.title = maintenanceTooltip;
  });
  if (economyStatus.strainLevel !== 'none') {
    const strainLabel = economyStatus.strainLevel === 'critical'
      ? 'Critical strain'
      : economyStatus.strainLevel === 'high'
        ? 'High strain'
        : 'Low strain';
    setText('economy-strain', strainLabel);
  }

  let bldgIdx = 0;
  for (const bid of city.buildings) {
    const b = BUILDINGS[bid];
    if (b) {
      setText(`bldg-name-${bldgIdx}`, b.name);
      setText(`bldg-desc-${bldgIdx}`, resolveSuperweaponContentDescription(b.id, b.description, state));
      bldgIdx++;
    }
  }

  orderedBuildings.forEach((b, i) => {
    setText(`build-name-${i}`, b.name);
    setText(`build-desc-${i}`, resolveSuperweaponContentDescription(b.id, b.description, state));
  });

  availableUnits.forEach((u, i) => {
    setText(`unit-name-${i}`, u.name);
    const roleSummary = slot('data-unit-role-summary', u.type);
    if (roleSummary) {
      roleSummary.textContent = getUnitRolePresentation(u.type, completedTechs)?.summary ?? '';
    }
    const roleFacts = slot('data-unit-role-facts', u.type);
    const presentation = getUnitRolePresentation(u.type, completedTechs);
    if (roleFacts && presentation) {
      roleFacts.textContent = [
        ...presentation.counters,
        ...presentation.vulnerabilities,
        ...presentation.publicFacts,
        presentation.upgrade,
      ].map(fact => `${fact.icon} ${fact.text}`).join(' · ');
    }
  });

  // Fill locked item names and reasons via textContent (XSS-safe)
  for (const item of visibleLockedItems) {
    const nameEl = slot('data-locked-name', item.id);
    if (nameEl) nameEl.textContent = item.name;
    const reasonEl = slot('data-locked-reason', item.id);
    if (reasonEl) reasonEl.textContent = getLockedItemReason(item);
  }

  city.productionQueue.forEach((itemId, index) => {
    setText(`queue-name-${index}`, getProductionDisplayName(itemId));
    const material = materialQueueRows[index];
    if (material && material.rows.length > 0) {
      const parts = material.rows.map(row => `${row.icon} ${row.name}: ${row.available}/${row.required} (${row.free} free)${row.missing > 0 ? ` · missing ${row.missing}` : ' available'}`);
      setText(
        `queue-material-${index}`,
        material.funded ? `Materials available — ${parts.join(' · ')}` : `Planned, not reserved — ${parts.join(' · ')}`,
      );
    }
  });
  const headChangeLoss = city.productionQueue.length > 1 ? getQueueMoveConsequence(city, 1, 0).progressLost : 0;
  const headWarningEl = panel.querySelector('[data-head-change-warning]');
  if (headWarningEl) headWarningEl.textContent = describeHeadChangeLoss(headChangeLoss) ?? '';

  compactWonderEntries.forEach((entry, index) => {
    setText(`wonder-name-${index}`, entry.name);
    setText(`wonder-state-${index}`, getWonderBuildListStatus(entry.visibleState));
    const missing = entry.missingRequirements.slice(0, 2).join(', ');
    setText(`wonder-summary-${index}`, entry.canStartBuild
      ? 'Open the journal to start construction.'
      : missing
        ? `Needs ${missing}.`
        : entry.rewardSummary);
    setText(`wonder-recovery-${index}`, entry.recoveryLabel ?? '');
    setText(`wonder-resumed-${index}`, entry.productionResumedLabel ?? '');
  });

  landmarkPreview?.items.forEach((item, index) => {
    setText(`landmark-preview-${index}`, item.state === 'under-construction'
      ? `${item.label} — Under construction`
      : `${item.label} — Completed`);
  });

  hydrateLegendaryWonderIcons(panel);
  container.appendChild(panel);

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
      button.addEventListener('click', () => callbacks.onChooseCircularManufacturingMaterial?.(material));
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
    launchButton.addEventListener('click', () => callbacks.onPrepareStrategicLaunch?.(city.id));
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

      const routeRows = buildCityRouteRows(state, city.id, callbacks.onSelectUnit, callbacks.onRouteControl);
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
            const name = UNIT_DEFINITIONS[unit.type]?.name ?? unit.type;
            label.textContent = ready ? `${name} ready to establish a route` : `${name} can establish a route next turn`;
            row.appendChild(label);
            if (ready && callbacks.onEstablishRoute) {
              const btn = createGameButton('Establish Route', 'primary');
              btn.style.fontSize = '11px';
              btn.style.padding = '4px 10px';
              btn.addEventListener('click', () => callbacks.onEstablishRoute!(unit.id));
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

  // Declare ref and teardown helper early so every close/switch/rerender path cancels the timer.
  const frustrationRef: { timer: ReturnType<typeof setTimeout> | null } = { timer: null };
  const cancelFrustrationTimer = () => {
    if (frustrationRef.timer !== null) {
      clearTimeout(frustrationRef.timer);
      frustrationRef.timer = null;
    }
  };
  const teardownPanel = () => {
    cancelFrustrationTimer();
    panel.remove();
  };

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
          cancelFrustrationTimer();

          const highlights: HexCoord[] = [];
          const toasts: Array<{ message: string; type: 'info' | 'warning' }> = [];
          const seenResources = new Set<ResourceType>();
          const visibility = state.civilizations[state.currentPlayer]?.visibility;
          const calcDist = state.map.wrapsHorizontally
            ? (a: HexCoord, b: HexCoord) => wrappedHexDistance(a, b, state.map.width)
            : hexDistance;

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
                const dist = calcDist(city.position, tile.coord);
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

          callbacks.onFindResources?.(highlights, toasts);
          teardownPanel();
          callbacks.onClose();
        });
      }
    }
  }

  const rerenderPanel = (nextState: GameState | void = state, nextTab: CityPanelTab = currentTab) => {
    // A committed-state subscriber may already have replaced this element; its own instance owns rendering.
    if (!panel.isConnected) return;
    currentTab = nextTab;
    // Cancel the frustration timer before destroying this panel instance.
    cancelFrustrationTimer();
    const renderState = nextState ?? state;
    const refreshedCity = renderState.cities[city.id];
    if (!refreshedCity) {
      teardownPanel();
      callbacks.onClose();
      return;
    }

    teardownPanel();
    createCityPanelView(container, refreshedCity, renderState, callbacks, nextTab, view);
  };

  view.update = (nextState: GameState) => {
    if (!panel.isConnected) return;
    rerenderPanel(nextState, currentTab);
  };
  view.close = () => {
    teardownPanel();
  };

  // Locked-item frustration tip: if the player stares at a locked section for
  // 5 s without tapping a build item, suggest how to unlock the top resource.
  if (lockedItems.length > 0 && callbacks.onTip) {
    const onTip = callbacks.onTip;
    // Only suggest for items that have a concrete missing resource
    const actionableItem = lockedItems.find(it => it.missingResources.length > 0);
    if (actionableItem) {
      frustrationRef.timer = setTimeout(() => {
        frustrationRef.timer = null;
        const resourceId = actionableItem.missingResources[0];
        const tipId = `locked-frustration-${resourceId}`;
        if (SESSION_SHOWN_TIPS.has(tipId)) return;
        SESSION_SHOWN_TIPS.add(tipId);
        const def = RESOURCE_DEFINITIONS.find(d => d.id === resourceId);
        const resourceName = def?.name ?? String(resourceId);
        onTip(
          `To unlock ${actionableItem.name}, you need ${resourceName}. `
          + `Train an Expedition to find and claim a nearby deposit!`,
        );
      }, 5000);
    }
  }

  byId('city-close')?.addEventListener('click', () => {
    teardownPanel();
    callbacks.onClose();
  });

  if (callbacks.onPrevCity) {
    byId('city-prev')?.addEventListener('click', () => {
      teardownPanel();
      callbacks.onPrevCity!();
    });
  }
  if (callbacks.onNextCity) {
    byId('city-next')?.addEventListener('click', () => {
      teardownPanel();
      callbacks.onNextCity!();
    });
  }

  panel.querySelectorAll('.build-item').forEach(el => {
    el.addEventListener('click', () => {
      const itemId = (el as HTMLElement).dataset.itemId!;
      const wasIdle = city.productionQueue.length === 0;
      const nextState = callbacks.onBuild(city.id, itemId);
      rerenderPanel(nextState);
      if (wasIdle && nextState) {
        view.element.querySelector<HTMLElement>('[data-current-production-summary]')?.focus();
      }
    });
  });

  panel.querySelectorAll<HTMLElement>('[data-wonder-card]').forEach(el => {
    el.addEventListener('click', () => {
      callbacks.onOpenWonderPanel(city.id);
      teardownPanel();
    });
  });

  panel.querySelector<HTMLElement>('[data-locked-show-more]')?.addEventListener('click', () => {
    const btn = panel.querySelector<HTMLElement>('[data-locked-show-more]');
    if (!btn) return;
    const hiddenItems = lockedItems.slice(LOCKED_SHOW_LIMIT);
    for (const item of hiddenItems) {
      let html = `<div style="background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);border-radius:8px;padding:10px;margin-bottom:6px;opacity:0.5;">`;
      html += `<div style="font-weight:bold;font-size:13px;">🔒 ${getProductionItemIconHtml(item.id, productionIconOwner)} `;
      html += `<span data-locked-name-extra="${item.id}"></span></div>`;
      html += `<div style="font-size:11px;" data-locked-reason-extra="${item.id}"></div>`;
      html += `</div>`;
      btn.insertAdjacentHTML('beforebegin', html);
      // Fill dynamic text via textContent (XSS-safe). Look inside the row just inserted (the slot index is a snapshot of the
      // initial build), which is also a walk of one small row instead of the whole panel.
      const insertedRow = btn.previousElementSibling;
      const nameEl = insertedRow?.querySelector('[data-locked-name-extra]');
      if (nameEl) nameEl.textContent = item.name;
      const reasonEl = insertedRow?.querySelector('[data-locked-reason-extra]');
      if (reasonEl) reasonEl.textContent = getLockedItemReason(item);
    }
    btn.remove();
  });

  panel.querySelector<HTMLElement>('[data-open-wonder-panel]')?.addEventListener('click', () => {
    callbacks.onOpenWonderPanel(city.id);
    teardownPanel();
  });

  panel.querySelector<HTMLElement>('[data-open-active-wonder-journal]')?.addEventListener('click', () => {
    callbacks.onOpenWonderPanel(city.id);
    teardownPanel();
  });

  panel.querySelectorAll('[data-queue-action]').forEach(el => {
    el.addEventListener('click', event => {
      event.stopPropagation();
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

  panel.querySelectorAll<HTMLElement>('[data-rush-buy]').forEach(btn => {
    btn.addEventListener('click', () => {
      const nextState = callbacks.onRushBuyActiveProduction?.(city.id);
      rerenderPanel(nextState);
    });
  });

  panel.querySelectorAll<HTMLButtonElement>('[data-appease]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      const nextState = callbacks.onAppeaseFaction?.(city.id);
      rerenderPanel(nextState);
    });
  });

  panel.querySelectorAll<HTMLButtonElement>('[data-set-levy]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      const [cityId, mode] = btn.dataset.setLevy!.split(':');
      const nextState = callbacks.onSetCityLevy?.(cityId, mode === 'on');
      rerenderPanel(nextState);
    });
  });

  panel.querySelectorAll<HTMLButtonElement>('[data-concede]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      const nextState = callbacks.onConcedeToMovement?.(city.id);
      rerenderPanel(nextState);
    });
  });

  panel.querySelectorAll<HTMLButtonElement>('[data-quarantine-crisis]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      const [crisisId, cityId] = btn.dataset.quarantineCrisis!.split(':');
      const nextState = callbacks.onQuarantineCrisis?.(crisisId, cityId);
      rerenderPanel(nextState);
    });
  });

  panel.querySelectorAll<HTMLButtonElement>('[data-remedy-crisis]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      const [crisisId, cityId] = btn.dataset.remedyCrisis!.split(':');
      const nextState = callbacks.onRemedyCrisis?.(crisisId, cityId);
      rerenderPanel(nextState);
    });
  });

  panel.querySelectorAll<HTMLButtonElement>('[data-empire-contain-crisis]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      const crisisId = btn.dataset.empireContainCrisis!;
      const nextState = callbacks.onEmpireContainment?.(crisisId);
      rerenderPanel(nextState);
    });
  });

  panel.querySelectorAll<HTMLElement>('[data-idle-mode]').forEach(btn => {
    btn.addEventListener('click', () => {
      const raw = btn.dataset.idleMode;
      const mode = raw === 'gold' || raw === 'science' ? raw : null;
      const nextState = callbacks.onSetIdleProduction?.(city.id, mode);
      rerenderPanel(nextState);
    });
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
      onSetCityFocus: (cityId, focus) => rerenderPanel(callbacks.onSetCityFocus?.(cityId, focus), 'citizens'),
      onToggleWorkedTile: (cityId, coord, worked) => rerenderPanel(callbacks.onToggleWorkedTile?.(cityId, coord, worked), 'citizens'),
    }));
    citizensView.style.display = 'block';
    citizensTab.style.background = ACTIVE_BG;
    citizensTab.style.fontWeight = 'bold';
    citizensTab.setAttribute('aria-pressed', 'true');
  };

  listTab?.addEventListener('click', activateListTab);
  districtsTab?.addEventListener('click', activateDistrictsTab);
  citizensTab?.addEventListener('click', activateCitizensTab);

  const firstBuild = listView.querySelector<HTMLButtonElement>('button.build-item:not(:disabled)');
  if (city.productionQueue.length === 0 && firstBuild) {
    const chooseBuild = createGameButton('Choose build', 'primary');
    chooseBuild.style.marginBottom = '12px';
    chooseBuild.addEventListener('click', () => {
      activateListTab();
      firstBuild.focus();
    });
    panel.firstElementChild?.after(chooseBuild);
  }

  wondersTab?.addEventListener('click', () => {
    callbacks.onOpenWonderPanel(city.id);
    teardownPanel();
  });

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
    const civGold = state.civilizations[city.owner]?.gold ?? 0;
    const upgradeEntries = Object.values(state.units)
      .map(u => ({
        u,
        upgrade: canUpgradeUnit(
          u,
          city.id,
          state.cities,
          productionCostContext,
          civGold,
          getCivMaterialLedger(state, city.owner),
        ),
      }))
      .filter(({ u, upgrade }) =>
        u.owner === city.owner &&
        u.position.q === city.position.q &&
        u.position.r === city.position.r &&
        (upgrade.canUpgrade || upgrade.reason === 'missing-materials'),
      );

    if (upgradeEntries.length > 0) {
      const upgradeSection = document.createElement('div');
      upgradeSection.style.cssText = 'margin-top:16px;';

      const header = document.createElement('div');
      header.style.cssText = 'font-size:12px;font-weight:bold;color:#a78bfa;margin-bottom:8px;';
      header.textContent = 'Upgradeable Units';
      upgradeSection.appendChild(header);

      for (const { u, upgrade } of upgradeEntries) {
        if (!upgrade.targetType) continue;

        const row = document.createElement('div');
        row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;background:rgba(255,255,255,0.06);border-radius:8px;padding:8px;margin-bottom:6px;';

        const info = document.createElement('span');
        info.style.cssText = 'font-size:12px;';
        const currentName = UNIT_DEFINITIONS[u.type]?.name ?? u.type;
        const targetName = UNIT_DEFINITIONS[upgrade.targetType].name;
        const shortage = upgrade.missingMaterials
          .map(row => `${row.missing} × ${row.goodId.replace('resource:', '')}`)
          .join(', ');
        info.textContent = shortage
          ? `${currentName} → ${targetName} (${upgrade.cost} gold · needs ${shortage})`
          : `${currentName} → ${targetName} (${upgrade.cost} gold)`;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = 'Upgrade';
        btn.style.cssText = `padding:4px 10px;border-radius:6px;border:none;color:white;font-size:11px;${upgrade.canUpgrade ? 'background:#7c3aed;cursor:pointer;' : 'background:#4b5563;cursor:not-allowed;opacity:0.7;'}`;
        btn.disabled = !upgrade.canUpgrade;
        btn.addEventListener('click', () => {
          if (!upgrade.canUpgrade) return;
          callbacks.onUpgradeUnit!(u.id);
          rerenderPanel();
        });

        row.appendChild(info);
        row.appendChild(btn);
        upgradeSection.appendChild(row);
      }

      const listViewEl = panel.querySelector('#city-list-view');
      if (listViewEl) {
        listViewEl.appendChild(upgradeSection);
      } else {
        panel.appendChild(upgradeSection);
      }
    }
  }

  return view;
}
