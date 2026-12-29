import type { GameState, City } from '@/core/types';
import { getOwnedCities } from '@/domain/civs';
import { getCityAppeaseCost, getConcessionCost, CONCESSION_IMMUNITY_TURNS } from '@/systems/faction-commands';
import { computeUnrestPressure } from '@/systems/faction-pressure';
import { getCivTotalHappiness } from '@/systems/civ-happiness';
import { calculateProjectedCityYields } from '@/systems/city-work-system';
import { getTopUnrestLever } from '@/systems/unrest-guidance';
import { unrestRecommendationCopy } from '@/adapters/ui/unrest-guidance-copy';
import { createGameButton } from '@/adapters/ui/ui-kit';
import { getProductionDisplayName, getProductionIconForItem } from '@/domain/production';
import type { CityOverviewPanelCallbacks } from '@/application/panel-views-port';

type SortKey = 'name' | 'population' | 'unrest' | 'production';
type FilterKey = 'all' | 'idle' | 'unrest';

// New for #552: the bottom-bar "City" button opens this list first instead of
// jumping straight to one city — replaces clicking through cities one at a
// time to find which are in unrest. Reuses the exact same Appease/Concede
// code path as the single city panel (main.ts's handleAppeaseFaction /
// handleConcedeToMovement) so there is only one implementation of each
// gameplay mutation.
export function createCityOverviewPanel(
  container: HTMLElement,
  state: GameState,
  callbacks: CityOverviewPanelCallbacks,
): HTMLDivElement {
  container.querySelector('#city-overview-panel')?.remove();
  document.getElementById('city-overview-panel')?.remove();
  let sortKey: SortKey = 'unrest';
  let filterKey: FilterKey = 'all';
  const panel = document.createElement('div');
  panel.id = 'city-overview-panel';
  panel.style.cssText = 'position:absolute;top:0;left:0;right:0;bottom:0;z-index:30;background:rgba(8,12,20,0.96);overflow-y:auto;padding:16px;';

  type OverviewPanelState = 'active' | 'closed';
  let panelState: OverviewPanelState = 'active';
  let wasConnected = false;
  const isMounted = (): boolean => (wasConnected ? panel.isConnected : container.contains(panel));
  const isPanelActive = (): boolean => panelState === 'active' && isMounted();

  function ownedCities(): City[] {
    return [...getOwnedCities(state, state.currentPlayer)];
  }

  function unrestPressureFor(city: City): number {
    return computeUnrestPressure(city.id, state, getCivTotalHappiness(state, city.owner));
  }

  function isCityIdle(city: City): boolean {
    return city.productionQueue.length === 0 && !city.idleProduction;
  }

  function sortedCities(): City[] {
    const cities = ownedCities();
    return cities.sort((a, b) => {
      if (sortKey === 'name') return a.name.localeCompare(b.name);
      if (sortKey === 'population') return b.population - a.population;
      if (sortKey === 'production') {
        return calculateProjectedCityYields(state, b.id).production - calculateProjectedCityYields(state, a.id).production;
      }
      // 'unrest': revolt (2) first, then unrest (1), then stable (0); within a
      // tier, higher current pressure first so the worst cities lead the list.
      if (a.unrestLevel !== b.unrestLevel) return b.unrestLevel - a.unrestLevel;
      return unrestPressureFor(b) - unrestPressureFor(a);
    });
  }

  function render(): void {
    if (panelState !== 'active') return;
    panel.textContent = '';

    const header = document.createElement('div');
    header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;';
    const title = document.createElement('h2');
    title.textContent = 'Cities';
    title.style.cssText = 'font-size:18px;color:#e8c170;margin:0;';
    header.appendChild(title);
    const closeBtn = createGameButton('✕', 'close');
    closeBtn.addEventListener('click', () => {
      if (!isPanelActive()) return;
      panelState = 'closed';
      callbacks.onClose();
    });
    header.appendChild(closeBtn);
    panel.appendChild(header);

    const allCities = sortedCities();
    if (allCities.length === 0) {
      const empty = document.createElement('div');
      empty.textContent = 'No cities founded yet!';
      empty.style.cssText = 'opacity:0.7;font-size:13px;';
      panel.appendChild(empty);
      return;
    }

    let totalPop = 0;
    let totalFood = 0;
    let totalProd = 0;
    let totalGold = 0;
    let totalSci = 0;
    let idleCount = 0;
    let unrestCount = 0;
    for (const city of allCities) {
      totalPop += city.population;
      const y = calculateProjectedCityYields(state, city.id);
      totalFood += y.food;
      totalProd += y.production;
      totalGold += y.gold;
      totalSci += y.science;
      if (isCityIdle(city)) idleCount += 1;
      if (city.unrestLevel > 0) unrestCount += 1;
    }

    const totals = document.createElement('div');
    totals.dataset.empireTotals = 'true';
    totals.style.cssText = 'font-size:12px;color:#d6d2e8;background:rgba(255,255,255,0.05);border-radius:8px;padding:8px 10px;margin-bottom:10px;';
    totals.textContent = `${allCities.length} ${allCities.length === 1 ? 'city' : 'cities'} · Pop ${totalPop} · 🌾+${totalFood} ⚒️+${totalProd} 💰+${totalGold} 🔬+${totalSci}`;
    panel.appendChild(totals);

    const filterRow = document.createElement('div');
    filterRow.dataset.cityFilters = 'true';
    filterRow.style.cssText = 'display:flex;gap:8px;margin-bottom:8px;flex-wrap:wrap;';
    ([
      { key: 'all' as const, label: `All (${allCities.length})` },
      { key: 'idle' as const, label: `Idle (${idleCount})` },
      { key: 'unrest' as const, label: `Unrest (${unrestCount})` },
    ]).forEach(({ key, label }) => {
      const btn = createGameButton(label, filterKey === key ? 'primary' : 'secondary');
      btn.dataset.cityFilter = key;
      btn.setAttribute('aria-pressed', String(filterKey === key));
      btn.addEventListener('click', () => {
        if (!isPanelActive()) return;
        filterKey = key;
        render();
      });
      filterRow.appendChild(btn);
    });
    panel.appendChild(filterRow);

    const sortRow = document.createElement('div');
    sortRow.style.cssText = 'display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap;';
    (['unrest', 'name', 'population', 'production'] as SortKey[]).forEach(key => {
      const label = key === 'unrest'
        ? 'Sort: Unrest'
        : key === 'name'
          ? 'Sort: Name'
          : key === 'population'
            ? 'Sort: Population'
            : 'Sort: Production';
      const btn = createGameButton(label, sortKey === key ? 'primary' : 'secondary');
      btn.addEventListener('click', () => {
        if (!isPanelActive()) return;
        sortKey = key;
        render();
      });
      sortRow.appendChild(btn);
    });
    panel.appendChild(sortRow);

    const cities = allCities.filter(city => {
      if (filterKey === 'idle') return isCityIdle(city);
      if (filterKey === 'unrest') return city.unrestLevel > 0;
      return true;
    });

    if (cities.length === 0) {
      const empty = document.createElement('div');
      empty.style.cssText = 'opacity:0.7;font-size:13px;padding:12px 0;';
      empty.textContent = filterKey === 'idle' ? 'No idle cities.' : 'No cities in unrest.';
      panel.appendChild(empty);
      return;
    }

    for (const city of cities) {
      panel.appendChild(renderCityRow(city));
    }
  }

  function renderCityRow(city: City): HTMLDivElement {
    const row = document.createElement('div');
    row.style.cssText = 'background:rgba(255,255,255,0.06);border-radius:8px;padding:10px 12px;margin-bottom:8px;cursor:pointer;';
    row.dataset.cityRow = city.id;

    const yields = calculateProjectedCityYields(state, city.id);
    const statusLabel = city.unrestLevel === 2 ? '⚠️ Revolt' : city.unrestLevel === 1 ? '⚠️ Unrest' : '';
    const statusColor = city.unrestLevel === 2 ? '#e88' : city.unrestLevel === 1 ? '#d9a25c' : '#9bd97b';

    const top = document.createElement('div');
    top.style.cssText = 'display:flex;justify-content:space-between;align-items:center;';
    // The row stays clickable for pointer users, but a row that holds other buttons (Appease/Concede) cannot itself be
    // a button, so opening the city is also a real control the keyboard can reach (#1459).
    row.dataset.pointerShortcut = 'true';
    const nameLine = document.createElement('button');
    nameLine.type = 'button';
    nameLine.dataset.openCity = city.id;
    nameLine.setAttribute('aria-label', `Open ${city.name}, population ${city.population}`);
    nameLine.style.cssText = 'font-weight:bold;min-height:44px;background:none;border:none;color:inherit;font-family:inherit;font-size:inherit;text-align:left;padding:0;cursor:pointer;';
    nameLine.textContent = `${city.name} (pop ${city.population})`;
    nameLine.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!isPanelActive()) return;
      callbacks.onOpenCity(city.id);
    });
    top.appendChild(nameLine);
    const topRight = document.createElement('div');
    topRight.style.cssText = 'display:flex;align-items:center;gap:8px;';
    if (statusLabel) {
      const status = document.createElement('div');
      status.textContent = statusLabel;
      status.style.cssText = `color:${statusColor};font-weight:bold;font-size:12px;`;
      topRight.appendChild(status);
    }
    if (callbacks.onFocusCity) {
      const focusBtn = createGameButton('Show on map', 'ghost');
      focusBtn.dataset.focusCity = city.id;
      focusBtn.setAttribute('aria-label', `Show ${city.name} on map`);
      focusBtn.style.fontSize = '11px';
      focusBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        if (!isPanelActive()) return;
        callbacks.onFocusCity?.(city.id);
      });
      topRight.appendChild(focusBtn);
    }
    if (topRight.childElementCount > 0) top.appendChild(topRight);
    row.appendChild(top);

    const yieldsLine = document.createElement('div');
    yieldsLine.style.cssText = 'display:flex;gap:12px;font-size:12px;opacity:0.85;margin-top:4px;';
    yieldsLine.textContent = `🌾+${yields.food} ⚒️+${yields.production} 💰+${yields.gold} 🔬+${yields.science}`;
    row.appendChild(yieldsLine);

    // #1692 D2: what the city is making, so an idle city is visible from the list.
    const activeItem = city.productionQueue[0];
    const productionLine = document.createElement('div');
    productionLine.dataset.cityProduction = activeItem ? 'building' : 'idle';
    productionLine.style.cssText = `font-size:12px;margin-top:4px;color:${activeItem ? 'rgba(255,255,255,0.8)' : '#d9a25c'};`;
    productionLine.textContent = activeItem
      ? `${getProductionIconForItem(activeItem)} ${getProductionDisplayName(activeItem)}${city.productionQueue.length > 1 ? ` (+${city.productionQueue.length - 1} queued)` : ''}`
      : city.idleProduction
        ? `Nothing queued: production becomes ${city.idleProduction}`
        : '⚠️ Idle: nothing queued';
    row.appendChild(productionLine);

    if (city.unrestLevel > 0) {
      // #919 MR3: one plain-language "top lever" line — the single most useful thing
      // the player can do about this city's unrest right now — above Appease/Concede.
      const lever = getTopUnrestLever(city.id, state);
      if (lever) {
        const { icon, text } = unrestRecommendationCopy(lever);
        const leverLine = document.createElement('div');
        leverLine.dataset.topLever = lever.kind;
        leverLine.dataset.availability = lever.availability;
        // Greyed when the lever isn't actionable this turn; the copy itself already
        // says "first" / "later", so no extra marker is needed.
        const grey = lever.availability !== 'now';
        leverLine.style.cssText = `margin-top:8px;font-size:12px;line-height:1.4;color:${grey ? 'rgba(255,255,255,0.55)' : '#cfe6ff'};`;
        leverLine.textContent = `${icon} ${text}`;
        row.appendChild(leverLine);
      }

      const actions = document.createElement('div');
      actions.style.cssText = 'display:flex;gap:8px;margin-top:8px;flex-wrap:wrap;';

      // Mirror city-panel.ts's exact affordability/eligibility checks (lines
      // ~246-263) so a row button is never clickable when the single city
      // panel would have disabled the same action — a player must never see
      // a live-looking button that silently no-ops via a toast (#552 UX gate).
      const civGold = state.civilizations[city.owner]?.gold ?? 0;
      const isConcessionImmune = (city.concessionImmunityUntilTurn ?? 0) > state.turn;

      const appeaseCost = getCityAppeaseCost(city);
      const appeasedThisTurn = city.appeasedOnTurn === state.turn;
      const canAffordAppease = civGold >= appeaseCost;
      const appeaseDisabled = !canAffordAppease || appeasedThisTurn || isConcessionImmune;
      const appeaseLabel = appeasedThisTurn
        ? 'Already appeased this turn'
        : !canAffordAppease
          ? `Not enough gold (needs ${appeaseCost})`
          : `Appease (${appeaseCost}g)`;
      const appeaseBtn = createGameButton(appeaseLabel, 'secondary', { disabled: appeaseDisabled });
      appeaseBtn.title = `Appease: pay ${appeaseCost} gold to calm this city right now. Cheap and repeatable, but new pressure can build again next turn.`;
      if (!appeaseDisabled) {
        appeaseBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          if (!isPanelActive()) return;
          callbacks.onAppeaseFaction(city.id);
        });
      } else {
        appeaseBtn.addEventListener('click', (event) => event.stopPropagation());
      }
      actions.appendChild(appeaseBtn);

      const concessionCost = getConcessionCost(state, city);
      const canAffordConcession = civGold >= concessionCost;
      const concedeDisabled = !canAffordConcession || isConcessionImmune;
      const concedeLabel = !canAffordConcession
        ? `Not enough gold (needs ${concessionCost})`
        : `Concede (${concessionCost}g)`;
      const concedeBtn = createGameButton(concedeLabel, 'secondary', { disabled: concedeDisabled });
      concedeBtn.title = `Concede: pay ${concessionCost} gold for a charter — clears unrest immediately and grants immunity to new unrest for ${CONCESSION_IMMUNITY_TURNS} turns. Costs more than Appease, but lasts.`;
      if (!concedeDisabled) {
        concedeBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          if (!isPanelActive()) return;
          callbacks.onConcedeToMovement(city.id);
        });
      } else {
        concedeBtn.addEventListener('click', (event) => event.stopPropagation());
      }
      actions.appendChild(concedeBtn);

      row.appendChild(actions);
    }

    row.addEventListener('click', () => {
      if (!isPanelActive()) return;
      callbacks.onOpenCity(city.id);
    });

    return row;
  }

  render();
  container.appendChild(panel);
  wasConnected = panel.isConnected;
  return panel;
}
