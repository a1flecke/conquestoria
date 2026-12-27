// The city panel's lists: the buildings already standing, and everything that can be (or cannot yet be) built.
// The panel decides what is listed and wires the buttons; this renders them.
import { appendElement, appendMarkup, appendStyledButton, appendText, appendSlot } from '@/adapters/ui/dom-text';
import { BUILDINGS } from '@/systems/city-system';
import { RESOURCE_DEFINITIONS } from '@/systems/resource-definitions';
import { getResourceAdvantagesForItem } from '@/systems/resource-advantages';
import { selectSoftMaterialTerms } from '@/systems/soft-material-terms';
import { getMaterialGoodPresentation } from '@/systems/resource-reserve-presentation';
import { getNationalProjectMultiplier } from '@/systems/national-project-system';
import { getActiveArmsControlCap, getStrategicArsenal, getStrategicArsenalCapacity } from '@/systems/strategic-arsenal-system';
import { resolveSuperweaponContentDescription } from '@/systems/superweapon-content-honesty';
import { calculateCityBuildingMaintenance } from '@/systems/economy-system';
import type { getCompactLegendaryWonderEntriesForCity } from '@/systems/legendary-wonder-presentation';
import { getUnitRolePresentation } from '@/adapters/ui/unit-role-presentation';
import type { SpriteArt } from '@/application/ports';
import type { FactionPalette } from '@/application/view-models/faction-palette';
import { getAnimatedBuildingIconHtml, getProductionItemIconHtml, type ProductionIconOwner } from './city-panel-building-icon';
import { productionIconHtml } from './legendary-wonder-icon';
import { type City, type GameState, type ResourceType, getWonderBuildListStatus } from './city-panel-helpers';

type Building = NonNullable<(typeof BUILDINGS)[string]>;
type CompactWonderEntry = ReturnType<typeof getCompactLegendaryWonderEntriesForCity>[number];
type TrainableUnit = ReturnType<typeof import('@/systems/city-system').getTrainableUnitsForCity>[number];

export interface LockedItemView {
  readonly id: string;
  readonly name: string;
  readonly reason: string;
}

export interface BuildOptionsContext {
  readonly city: City;
  readonly state: GameState;
  readonly art: SpriteArt;
  readonly iconOwner: ProductionIconOwner;
  readonly productionPerTurn: number;
  readonly getCost: (itemId: string) => number;
}

const BLOCK = 'display:block;';
const BUILD_BUTTON = 'display:block;width:100%;color:inherit;font:inherit;text-align:left;';
const groupHeading = (color: string, padding: string): string =>
  `font-size:11px;font-weight:bold;color:${color};text-transform:uppercase;letter-spacing:0.05em;padding:${padding};`;

const turnsFor = (cost: number, productionPerTurn: number): number | '∞' =>
  (productionPerTurn > 0 ? Math.ceil(cost / productionPerTurn) : '∞');

export function appendBuiltBuildings(
  parent: HTMLElement,
  { city, state, art, palette, era }: {
    readonly city: City;
    readonly state: GameState;
    readonly art: SpriteArt;
    readonly palette: FactionPalette;
    readonly era: number;
  },
): void {
  if (city.buildings.length === 0) return;
  const section = appendElement(parent, 'div', 'margin-bottom:16px;');
  appendText(section, 'h3', 'Buildings', 'font-size:14px;margin:0 0 8px;');
  const maintenance = calculateCityBuildingMaintenance(state, city);
  let index = 0;
  for (const buildingId of city.buildings) {
    const building = BUILDINGS[buildingId];
    if (!building) continue;
    const row = maintenance.rows.find(r => r.id === buildingId);
    const isObsolete = row?.reason === 'obsolete';
    const upkeep = row?.upkeep ?? 0;
    const card = appendElement(section, 'div', 'background:rgba(255,255,255,0.05);border-radius:6px;padding:8px;margin-bottom:4px;font-size:12px;display:flex;gap:8px;align-items:flex-start;');
    appendMarkup(card, getAnimatedBuildingIconHtml(art, buildingId, palette, `${city.id}:${buildingId}`));
    const body = appendElement(card, 'div', 'flex:1;min-width:0;');
    appendSlot(body, 'strong', `bldg-name-${index}`, building.name);
    const record = building.nationalProject && building.uniquePerEmpire
      ? state.builtNationalProjects?.[`${city.owner}:${buildingId}`]
      : undefined;
    if (record && getNationalProjectMultiplier(era, record.eraBuilt) === 0.5) {
      body.append(' ');
      appendText(body, 'span', '⏳ (fading)', 'color:#f0c040;font-size:10px;')
        .title = 'This institution is losing relevance and will expire next era.';
    }
    if (isObsolete) {
      body.append(' ');
      appendText(body, 'span', '⚠️ (obsolete)', 'color:#e88;font-size:10px;')
        .title = 'This building\'s purpose no longer applies — later technology has moved past it. No upkeep cost, but no effect either.';
    }
    body.append(' — ');
    appendSlot(body, 'span', `bldg-desc-${index}`, resolveSuperweaponContentDescription(building.id, building.description, state));
    appendSlot(body, 'div', `bldg-upkeep-${index}`,
      isObsolete ? 'Obsolete — no upkeep' : upkeep > 0 ? `Upkeep: -${upkeep} gold/turn` : 'Free support',
      'font-size:11px;opacity:0.72;margin-top:3px;');
    index++;
  }
}

function appendResourceRequirements(button: HTMLElement, { city, state }: BuildOptionsContext, itemId: string, required: readonly ResourceType[] = []): void {
  const nameOf = (id: ResourceType): string => RESOURCE_DEFINITIONS.find(def => def.id === id)?.name ?? id;
  const fasterNames = getResourceAdvantagesForItem(itemId).map(advantage => nameOf(advantage.resource));
  const selected = selectSoftMaterialTerms(state, city.owner, itemId);
  const parts: string[] = [];
  if (required.length) parts.push(`Required: ${required.map(nameOf).join(', ')}`);
  if (fasterNames.length) {
    if (selected.multiplier < 1) {
      const saved = Math.round((1 - selected.multiplier) * 100);
      const reserved = selected.rows
        .map(row => `${row.quantity} ${getMaterialGoodPresentation(row.goodId)?.name ?? row.goodId}`)
        .join(', ');
      const substituted = selected.substitutions.map(nameOf).join(', ');
      const via = [
        reserved ? `${reserved} reserved` : '',
        substituted ? `${substituted} via Circular Manufacturing` : '',
      ].filter(Boolean).join(' · ');
      parts.push(`Faster with: ${fasterNames.join(', ')} (${saved}% discount${via ? ` · ${via}` : ''})`);
    } else {
      parts.push(`Optional soft material: ${fasterNames.join(', ')} (needs a free allotment for the discount; normal cost otherwise)`);
    }
  }
  if (parts.length) appendText(button, 'span', parts.join(' · '), `${BLOCK}font-size:10px;opacity:0.72;`);
}

/**
 * #545: the always-visible arsenal count on the available warhead item; the locked-item reason only shows at
 * capacity. It shows the EFFECTIVE cap (physical or an arms-control treaty's, whichever is lower) and says when the
 * treaty is what binds.
 */
function appendArsenalStatus(button: HTMLElement, { city, state }: BuildOptionsContext, itemId: string): void {
  if (itemId !== 'warhead') return;
  const civ = state.civilizations[city.owner];
  if (!civ) return;
  const physical = getStrategicArsenalCapacity(state, city.owner);
  const treaty = getActiveArmsControlCap(state, city.owner);
  const capacity = treaty !== null ? Math.min(physical, treaty) : physical;
  appendText(button, 'span', `Arsenal: ${getStrategicArsenal(civ)}/${capacity}`, `${BLOCK}font-size:10px;opacity:0.72;`);
  if (treaty !== null && treaty < physical) {
    appendText(button, 'span', 'Limited by an active arms control pact.', `${BLOCK}font-size:10px;opacity:0.72;color:#e8c170;`);
  }
}

/** A real button: a clickable div cannot be focused or activated from the keyboard (#1459). */
function appendBuildButton(parent: HTMLElement, category: 'building' | 'unit', itemId: string, border: string): HTMLButtonElement {
  const button = appendStyledButton(parent, '', `${BUILD_BUTTON}background:rgba(255,255,255,0.1);${border}border-radius:8px;padding:10px;margin-bottom:6px;cursor:pointer;`, {
    type: 'button', 'data-build-category': category, 'data-item-id': itemId,
  });
  button.className = 'build-item';
  return button;
}

function appendIconTitle(button: HTMLElement, context: BuildOptionsContext, itemId: string, key: string, name: string): void {
  const title = appendElement(button, 'span', `${BLOCK}font-weight:bold;font-size:13px;`);
  appendMarkup(title, getProductionItemIconHtml(context.art, itemId, context.iconOwner));
  title.append(' ');
  appendSlot(title, 'span', key, name);
}

export function appendBuildingOptions(
  parent: HTMLElement,
  context: BuildOptionsContext,
  nationalProjects: readonly Building[],
  buildings: readonly Building[],
): void {
  const { city, state, productionPerTurn, getCost } = context;
  const maintenance = calculateCityBuildingMaintenance(state, city);
  const futureUpkeep = (buildingId: string): number => Math.max(0, calculateCityBuildingMaintenance(state, {
    ...city,
    buildings: [...city.buildings, buildingId],
  }).upkeep - maintenance.upkeep);

  if (nationalProjects.length > 0) appendText(parent, 'div', 'National Projects', groupHeading('#f0c040', '4px 0 2px'));
  [...nationalProjects, ...buildings].forEach((building, index) => {
    if (index === nationalProjects.length && nationalProjects.length > 0) {
      appendText(parent, 'div', 'Buildings', groupHeading('#aaa', '6px 0 2px'));
    }
    const project = building.nationalProject;
    const shown = project ? building.civYieldBonus ?? building.yields : building.yields;
    const yieldParts: string[] = [];
    if (shown.food) yieldParts.push(`+${shown.food} 🌾`);
    if (shown.production) yieldParts.push(`+${shown.production} ⚒️`);
    if (shown.gold) yieldParts.push(`+${shown.gold} 💰`);
    if (shown.science) yieldParts.push(`+${shown.science} 🔬`);
    const yields = yieldParts.length > 0 ? `${project ? 'Empire-wide: ' : ''}${yieldParts.join(' ')} · ` : '';
    const upkeep = futureUpkeep(building.id);
    const upkeepText = upkeep > 0 ? ` · Upkeep: -${upkeep}/turn` : ' · Free support';
    const deadline = project ? ` · Era ${project.homeEra + 1} deadline` : '';

    const button = appendBuildButton(parent, 'building', building.id,
      project ? 'border:1px solid rgba(240,192,64,0.5);' : 'border:1px solid rgba(255,255,255,0.2);');
    appendIconTitle(button, context, building.id, `build-name-${index}`, building.name);
    appendText(button, 'span', `${yields}${turnsFor(getCost(building.id), productionPerTurn)} turns${upkeepText}${deadline}`, `${BLOCK}font-size:11px;opacity:0.7;`);
    appendResourceRequirements(button, context, building.id, building.resourceRequired);
    appendArsenalStatus(button, context, building.id);
    appendSlot(button, 'span', `build-desc-${index}`, resolveSuperweaponContentDescription(building.id, building.description, state), `${BLOCK}font-size:10px;opacity:0.5;`);
  });
}

export function appendWonderAmbitions(parent: HTMLElement, context: BuildOptionsContext, entries: readonly CompactWonderEntry[]): void {
  const section = appendElement(parent, 'div', 'margin-top:12px;margin-bottom:12px;');
  section.dataset.section = 'compact-wonder-build-list';
  const header = appendElement(section, 'div', 'display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;');
  appendText(header, 'h3', 'Wonder Ambitions', 'font-size:14px;margin:0;');
  appendStyledButton(header, 'Show all ambitions', 'min-height:44px;padding:7px 10px;background:rgba(232,193,112,0.16);border:1px solid rgba(232,193,112,0.45);border-radius:6px;color:#f0d897;cursor:pointer;font-size:12px;', {
    type: 'button', 'data-open-wonder-panel': 'true',
  });
  if (entries.length === 0) {
    appendText(section, 'div', 'No near-term legendary wonders fit this city yet.', 'font-size:12px;opacity:0.65;');
    return;
  }
  entries.forEach((entry, index) => {
    const card = appendStyledButton(section, '', `${BUILD_BUTTON}background:rgba(232,193,112,0.12);border:1px solid rgba(232,193,112,0.34);border-radius:8px;padding:10px;margin-bottom:6px;cursor:pointer;`, {
      type: 'button', 'data-wonder-card': entry.wonderId,
    });
    const title = appendElement(card, 'span', `${BLOCK}font-weight:bold;font-size:13px;`);
    appendMarkup(title, productionIconHtml(entry.queueItemId));
    title.append(' ');
    appendSlot(title, 'span', `wonder-name-${index}`, entry.name);
    const status = appendElement(card, 'span', `${BLOCK}font-size:11px;color:#e8c170;`);
    appendSlot(status, 'span', `wonder-state-${index}`, getWonderBuildListStatus(entry.visibleState));
    status.append(` · ${entry.productionCost} production · ${turnsFor(entry.productionCost, context.productionPerTurn)} turns`);
    const missing = entry.missingRequirements.slice(0, 2).join(', ');
    appendSlot(card, 'span', `wonder-summary-${index}`,
      entry.canStartBuild ? 'Open the journal to start construction.' : missing ? `Needs ${missing}.` : entry.rewardSummary,
      `${BLOCK}font-size:10px;opacity:0.65;`);
    appendSlot(card, 'span', `wonder-recovery-${index}`, entry.recoveryLabel ?? '', `${BLOCK}font-size:10px;opacity:0.72;`);
    appendSlot(card, 'span', `wonder-resumed-${index}`, entry.productionResumedLabel ?? '', `${BLOCK}font-size:10px;opacity:0.72;`);
  });
}

export function appendUnitOptions(
  parent: HTMLElement,
  context: BuildOptionsContext,
  units: readonly TrainableUnit[],
  completedTechs: readonly string[],
): void {
  const heading = appendText(parent, 'div', 'Units', 'margin-top:12px;font-size:12px;opacity:0.5;margin-bottom:8px;');
  heading.dataset.section = 'trainable-units-heading';
  const section = appendElement(parent, 'div');
  section.dataset.section = 'trainable-units';
  units.forEach((unit, index) => {
    const cost = context.getCost(unit.type);
    const button = appendBuildButton(section, 'unit', unit.type, 'border:1px solid rgba(255,255,255,0.2);');
    appendIconTitle(button, context, unit.type, `unit-name-${index}`, unit.name);
    appendText(button, 'span', `Cost: ${cost} · ${turnsFor(cost, context.productionPerTurn)} turns`, `${BLOCK}font-size:11px;opacity:0.7;`);
    const presentation = getUnitRolePresentation(unit.type, completedTechs);
    appendText(button, 'span', presentation?.summary ?? '', `${BLOCK}font-size:11px;opacity:0.82;margin-top:3px;`)
      .dataset.unitRoleSummary = unit.type;
    const facts = presentation
      ? [...presentation.counters, ...presentation.vulnerabilities, ...presentation.publicFacts, presentation.upgrade]
        .map(fact => `${fact.icon} ${fact.text}`).join(' · ')
      : '';
    appendText(button, 'span', facts, `${BLOCK}font-size:10px;opacity:0.72;margin-top:2px;line-height:1.35;`)
      .dataset.unitRoleFacts = unit.type;
    appendResourceRequirements(button, context, unit.type, unit.resourceRequired);
  });
}

/** `extra` marks a row added by "Show more", which the tests tell apart from the first rows. */
export function appendLockedItem(parent: HTMLElement, context: BuildOptionsContext, item: LockedItemView, extra: boolean): void {
  const card = appendElement(parent, 'div', 'background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);border-radius:8px;padding:10px;margin-bottom:6px;opacity:0.5;');
  const title = appendElement(card, 'div', 'font-weight:bold;font-size:13px;');
  title.append('🔒 ');
  appendMarkup(title, getProductionItemIconHtml(context.art, item.id, context.iconOwner));
  title.append(' ');
  const suffix = extra ? '-extra' : '';
  appendText(title, 'span', item.name).setAttribute(`data-locked-name${suffix}`, item.id);
  appendText(card, 'div', item.reason, 'font-size:11px;').setAttribute(`data-locked-reason${suffix}`, item.id);
}

export function appendLockedSection(
  parent: HTMLElement,
  context: BuildOptionsContext,
  visible: readonly LockedItemView[],
  hiddenCount: number,
): void {
  if (visible.length === 0) return;
  const section = appendElement(parent, 'div', 'margin-top:12px;');
  section.dataset.section = 'locked-items';
  appendText(section, 'div', '🔒 Locked — missing requirements', 'font-weight:bold;font-size:13px;color:rgba(255,255,255,0.5);margin-bottom:8px;');
  for (const item of visible) appendLockedItem(section, context, item, false);
  if (hiddenCount > 0) {
    appendStyledButton(section, `Show ${hiddenCount} more locked`, 'width:100%;min-height:44px;padding:8px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.18);border-radius:6px;color:rgba(255,255,255,0.75);cursor:pointer;font-size:12px;', {
      type: 'button', 'data-locked-show-more': 'true',
    });
  }
}

export function appendBuildControls(parent: HTMLElement): void {
  const bar = appendElement(parent, 'div', 'display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:10px;');
  bar.dataset.cityBuildControls = 'true';
  const base = 'min-height:44px;padding:6px 12px;border-radius:6px;';
  const tail = 'font:inherit;font-size:12px;cursor:pointer;';
  for (const [filter, label] of [['all', 'All'], ['buildings', 'Buildings'], ['units', 'Units']] as const) {
    const pressed = filter === 'all';
    const colors = pressed
      ? 'border:1px solid rgba(232,193,112,0.55);background:rgba(232,193,112,0.22);color:#f6d88b;'
      : 'border:1px solid rgba(255,255,255,0.18);background:rgba(255,255,255,0.08);color:#fff;';
    appendStyledButton(bar, label, `${base}${colors}${tail}`, {
      type: 'button', 'data-build-filter': filter, 'aria-pressed': String(pressed),
    });
  }
  const search = appendElement(bar, 'input', 'flex:1 1 160px;min-width:140px;min-height:44px;padding:8px 10px;border-radius:6px;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.08);color:#fff;font:inherit;font-size:12px;box-sizing:border-box;');
  search.type = 'search';
  search.dataset.cityBuildSearch = 'true';
  search.setAttribute('aria-label', 'Filter build options');
  search.placeholder = 'Search buildings or units…';

  const empty = appendElement(parent, 'div', 'padding:12px;margin-bottom:10px;border-radius:8px;background:rgba(255,255,255,0.05);font-size:12px;color:#d6d2e8;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;');
  empty.dataset.cityBuildEmpty = 'true';
  empty.hidden = true;
  appendText(empty, 'span', 'No matching build options.');
  appendStyledButton(empty, 'Clear filter', 'min-height:44px;padding:6px 12px;border-radius:6px;border:1px solid rgba(255,255,255,0.22);background:rgba(255,255,255,0.1);color:#fff;font:inherit;font-size:12px;cursor:pointer;', {
    type: 'button', 'data-clear-build-filter': 'true',
  });
}
