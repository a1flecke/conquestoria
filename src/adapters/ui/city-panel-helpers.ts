import type { City, GameState, HexCoord, ResourceType } from '@/core/types';
import { getCivTotalHappiness } from '@/systems/civ-happiness';
import { canUpgradeUnit } from '@/systems/unit-upgrade-system';
import { getCivMaterialLedger } from '@/domain/resources';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import type { ProductionCostContext } from '@/domain/production';
import type { RushBuyDisabledReason } from '@/systems/economy-system';
import type { CityPanelCallbacks, CityPanelTab, CityPanelView } from '@/application/panel-views-port';

export type { CityPanelCallbacks, CityPanelTab, CityPanelView };

export type { City, GameState, HexCoord, ResourceType };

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
    case 'already-built-elsewhere':
      return 'Your empire already has this national project.';
    case 'build-window-expired':
      return 'This national project can no longer be built in your era.';
    case 'obsoleted':
      return 'This item is obsolete.';
    case 'coastal-access-lost':
      return 'This city has no coast to build this on.';
    case 'training-building-missing':
      return 'This city lacks the building that trains this unit.';
    case 'no-longer-available':
      return 'Your empire cannot build this here.';
    case 'not-enough-materials':
      return 'Not enough materials for this item.';
    case 'stale-occurrence':
      return 'The city’s active production changed. Try again.';
    case null:
    default:
      return null;
  }
}

export function civHappinessForBreakdown(state: GameState, civId: string): number {
  // The same figure processFactionTurn uses, so the panel's breakdown matches the turn.
  return getCivTotalHappiness(state, civId);
}


export function mountCityUpgradeSection(
  panel: HTMLElement,
  city: City,
  state: GameState,
  productionCostContext: ProductionCostContext,
  onUpgradeUnit: (unitId: string) => void,
  rerenderPanel: () => void,
  isPanelActive: () => boolean = () => true,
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
    const currentName = UNIT_DEFINITIONS[u.type].name;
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
      if (!upgrade.canUpgrade || !isPanelActive()) return;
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
