// The top of the city panel: who the city is, what it yields, what it costs, and the section tabs.
// The panel wires the buttons by id.
import { appendElement, appendStyledButton, appendText, appendSlot } from '@/adapters/ui/dom-text';

export interface CityHeadingView {
  readonly name: string;
  readonly population: number;
  readonly occupiedStatus: string | null;
  readonly occupiedMood: string | null;
  /** Null when the city is at full health. */
  readonly siege: { readonly label: string; readonly color: string; readonly barColor: string; readonly percent: number } | null;
  readonly blockaded: boolean;
  readonly defense: number;
  readonly forts: { readonly built: number; readonly limit: number } | null;
  readonly canCycleCities: boolean;
}

export function appendCityHeading(panel: HTMLElement, view: CityHeadingView): void {
  const row = appendElement(panel, 'div', 'display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;');
  const identity = appendElement(row, 'div');
  const heading = appendElement(identity, 'h2', 'font-size:18px;color:#e8c170;margin:0;');
  appendSlot(heading, 'span', 'city-name', view.name);
  const population = appendElement(identity, 'div', 'font-size:12px;opacity:0.7;');
  population.append('Population: ');
  appendSlot(population, 'span', 'city-pop', String(view.population));
  if (view.occupiedStatus !== null) appendSlot(identity, 'div', 'occupied-status', view.occupiedStatus, 'font-size:12px;color:#e8c170;');
  if (view.occupiedMood !== null) appendSlot(identity, 'div', 'occupied-mood', view.occupiedMood, 'font-size:12px;color:#d9a25c;');
  if (view.siege) {
    const siege = appendElement(identity, 'div', 'margin-top:6px;');
    appendText(siege, 'div', view.siege.label, `font-size:12px;color:${view.siege.color};font-weight:bold;`);
    const track = appendElement(siege, 'div', 'background:rgba(0,0,0,0.4);border-radius:4px;height:6px;margin-top:4px;width:120px;');
    appendElement(track, 'div', `background:${view.siege.barColor};border-radius:4px;height:6px;width:${view.siege.percent}%;transition:width 0.3s;`);
  }
  if (view.blockaded) appendText(identity, 'div', '⚓ Blockaded — −25% gold, sea trade suspended', 'font-size:12px;color:#f87171;font-weight:bold;margin-top:4px;');
  appendText(identity, 'div', `🛡️ Defense: ${view.defense}`, 'font-size:11px;opacity:0.7;margin-top:4px;');
  if (view.forts) appendText(identity, 'div', `🏰 Forts: ${view.forts.built}/${view.forts.limit}`, 'font-size:11px;opacity:0.7;margin-top:2px;');

  const controls = appendElement(row, 'div', 'display:flex;align-items:center;gap:8px;');
  const round = 'min-width:44px;min-height:44px;color:inherit;font:inherit;border:none;cursor:pointer;';
  if (view.canCycleCities) {
    const nav = appendElement(controls, 'div', 'display:flex;align-items:center;gap:8px;');
    const arrow = `${round}font-size:20px;padding:4px 8px;background:rgba(255,255,255,0.1);border-radius:6px;`;
    appendStyledButton(nav, '‹', arrow, { type: 'button', id: 'city-prev', 'aria-label': 'Previous city' });
    appendStyledButton(nav, '›', arrow, { type: 'button', id: 'city-next', 'aria-label': 'Next city' });
  }
  appendStyledButton(controls, '✕', `${round}font-size:24px;background:none;`, { type: 'button', id: 'city-close', 'aria-label': 'Close city panel' });
}

interface Yields {
  readonly food?: number;
  readonly production?: number;
  readonly gold?: number;
  readonly science?: number;
}

export function appendCityYields(
  panel: HTMLElement,
  yields: Required<Yields>,
  techParts: readonly { readonly label: string; readonly yields: Yields }[],
): void {
  const row = appendElement(panel, 'div', 'display:flex;gap:16px;margin-bottom:16px;font-size:13px;');
  for (const [icon, key, value] of [['🌾', 'yield-food', yields.food], ['⚒️', 'yield-prod', yields.production], ['💰', 'yield-gold', yields.gold], ['🔬', 'yield-science', yields.science]] as const) {
    const cell = appendElement(row, 'span');
    cell.append(`${icon} +`);
    appendSlot(cell, 'span', key, String(value));
  }
  if (techParts.length === 0) return;
  const box = appendElement(panel, 'div', 'background:rgba(255,255,255,0.06);border-radius:8px;padding:10px 12px;margin-bottom:16px;');
  appendText(box, 'div', 'From technology', 'font-size:13px;font-weight:bold;color:#e8c170;margin-bottom:6px;');
  techParts.forEach((part, index) => {
    const pieces: string[] = [];
    if (part.yields.food) pieces.push(`+${part.yields.food} 🌾`);
    if (part.yields.production) pieces.push(`+${part.yields.production} ⚒️`);
    if (part.yields.gold) pieces.push(`+${part.yields.gold} 💰`);
    if (part.yields.science) pieces.push(`+${part.yields.science} 🔬`);
    appendText(box, 'div', `${part.label}: ${pieces.join(' ')}`, 'font-size:12px;opacity:0.85;').dataset.techYield = String(index);
  });
}

/** Empire-wide happiness bonuses, then the bonuses from this city's worked tiles. Each row arrives as finished text. */
export function appendCityResources(
  panel: HTMLElement,
  empire: readonly { readonly id: string; readonly text: string }[],
  worked: readonly string[],
): void {
  if (empire.length === 0 && worked.length === 0) return;
  const box = appendElement(panel, 'div', 'background:rgba(255,255,255,0.06);border-radius:8px;padding:10px 12px;margin-bottom:16px;');
  appendText(box, 'div', 'Resources', 'font-size:13px;font-weight:bold;color:#e8c170;margin-bottom:6px;');
  const heading = 'font-weight:bold;font-size:12px;color:#d4af70;margin-bottom:4px;';
  const line = 'font-size:12px;opacity:0.85;';
  if (empire.length > 0) {
    appendText(box, 'div', 'Empire bonuses', heading);
    for (const row of empire) appendText(box, 'div', row.text, line).dataset.resHappiness = row.id;
  }
  if (worked.length > 0) {
    appendText(box, 'div', 'Worked-tile bonuses', `${heading}${empire.length > 0 ? 'margin-top:8px;' : ''}`);
    worked.forEach((text, index) => { appendText(box, 'div', text, line).dataset.resYield = String(index); });
  }
}

export function appendCityEconomy(
  panel: HTMLElement,
  view: {
    readonly freeSupport: string;
    readonly paidUpkeep: string;
    readonly netTreasury: string;
    readonly strain: string | null;
    readonly tooltip: string;
  },
): void {
  const row = appendElement(panel, 'div', 'display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:16px;font-size:12px;color:#d9d3c0;');
  for (const text of [view.freeSupport, view.paidUpkeep]) {
    const summary = appendText(row, 'span', text);
    summary.setAttribute('data-maintenance-summary', '');
    summary.title = view.tooltip;
  }
  appendText(row, 'span', view.netTreasury);
  if (view.strain !== null) appendSlot(row, 'span', 'economy-strain', view.strain, 'color:#d9a25c;');
}

export function appendCityTabs(panel: HTMLElement): void {
  const row = appendElement(panel, 'div', 'display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap;');
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', 'City sections');
  const base = 'min-height:44px;color:inherit;font:inherit;border:none;padding:6px 16px;border-radius:6px;cursor:pointer;font-size:12px;';
  const idle = 'background:rgba(255,255,255,0.05);font-weight:normal;';
  appendStyledButton(row, 'Queue', `${base}background:rgba(255,255,255,0.15);font-weight:bold;`, { type: 'button', id: 'tab-list', 'aria-pressed': 'true' });
  appendStyledButton(row, 'Districts', `${base}${idle}`, { type: 'button', id: 'tab-districts', 'aria-pressed': 'false' });
  appendStyledButton(row, 'Citizens', `${base}${idle}`, { type: 'button', id: 'tab-citizens', 'aria-pressed': 'false' });
  appendStyledButton(row, 'Legendary Wonders', `${base}background:rgba(255,255,255,0.05);`, { type: 'button', id: 'tab-wonders' });
}
