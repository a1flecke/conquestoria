import type { City, CityFocus, GameState, HexCoord, ResourceType } from '@/core/types';
import { getCivHappinessFromResources } from '@/systems/resource-acquisition-system';
import type { RouteControlHandler } from './trade-route-presentation';
import { canUpgradeUnit } from '@/systems/unit-upgrade-system';
import { getCivMaterialLedger } from '@/systems/resource-material-state';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import type { ProductionCostContext } from '@/systems/production-cost-context';
import type { RushBuyDisabledReason } from '@/systems/economy-system';

export type { City, CityFocus, GameState, HexCoord, ResourceType };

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

export type CityPanelTab = 'list' | 'districts' | 'citizens' | 'wonders';

export function getWonderBuildListStatus(state: string): string {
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

export function getRushBuyReasonText(reason: RushBuyDisabledReason | null): string | null {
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

export function civHappinessForBreakdown(state: GameState, civId: string): number {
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


export function mountCityUpgradeSection(
  panel: HTMLElement,
  city: City,
  state: GameState,
  productionCostContext: ProductionCostContext,
  onUpgradeUnit: (unitId: string) => void,
  rerenderPanel: () => void,
): void {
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

  if (upgradeEntries.length === 0) return;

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
      .map(item => `${item.missing} × ${item.goodId.replace('resource:', '')}`)
      .join(', ');
    info.textContent = shortage
      ? `${currentName} → ${targetName} (${upgrade.cost} gold · needs ${shortage})`
      : `${currentName} → ${targetName} (${upgrade.cost} gold)`;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Upgrade';
    btn.style.cssText = `padding:4px 10px;min-height:44px;border-radius:6px;border:none;color:white;font-size:11px;${upgrade.canUpgrade ? 'background:#7c3aed;cursor:pointer;' : 'background:#4b5563;cursor:not-allowed;opacity:0.7;'}`;
    btn.disabled = !upgrade.canUpgrade;
    btn.addEventListener('click', () => {
      if (!upgrade.canUpgrade) return;
      onUpgradeUnit(u.id);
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
