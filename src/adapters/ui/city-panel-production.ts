// The city panel's production area: fuel, idle conversion, the item being built and the queue behind it.
import { appendElement, appendMarkup, appendStyledButton, appendText, appendSlot } from '@/adapters/ui/dom-text';
import { requireIndex } from '@/systems/record-entry';
import { getProductionDisplayName } from '@/systems/city-production-presentation';
import { RESOURCE_DEFINITIONS } from '@/systems/resource-definitions';
import { getCityFuelStatus } from '@/systems/resource-fuel-system';
import { getRushBuyQuote } from '@/systems/economy-system';
import { getIdleProductionDecision, getProductionDecision, getQueueMoveConsequence } from '@/systems/production-decision';
import { getCityMaterialProjection } from '@/systems/city-production-materials';
import { getCityMaterialQueueRows, getMaterialGoodPresentation } from '@/systems/resource-reserve-presentation';
import type { getLegendaryWonderPresentationForCity } from '@/systems/legendary-wonder-presentation';
import type { SpriteArt } from '@/application/ports';
import { getProductionItemIconHtml, type ProductionIconOwner } from './city-panel-building-icon';
import { describeHeadChangeLoss, describeProductionDecision } from './production-decision-copy';
import { type City, type GameState, getRushBuyReasonText } from './city-panel-helpers';

type WonderEntry = ReturnType<typeof getLegendaryWonderPresentationForCity>[number];

export interface CityProductionContext {
  readonly city: City;
  readonly state: GameState;
  readonly art: SpriteArt;
  readonly iconOwner: ProductionIconOwner;
  readonly productionPerTurn: number;
  readonly getCost: (itemId: string) => number;
  readonly activeLegendaryEntry: WonderEntry | null;
}

const CARD = 'background:rgba(255,255,255,0.08);border-radius:10px;padding:12px;margin-bottom:16px;';

export function appendFuelStatus(parent: HTMLElement, { city, state }: CityProductionContext): void {
  const fuelStatus = getCityFuelStatus(state, city);
  if (fuelStatus.length === 0) return;
  const box = appendElement(parent, 'div', 'background:rgba(255,255,255,0.06);border-radius:8px;padding:8px 10px;margin-bottom:12px;font-size:12px;color:#e8c170;');
  box.dataset.cityFuel = 'true';
  // Filled only while something is being built, as before.
  appendSlot(box, 'span', 'city-fuel-status', city.productionQueue.length === 0 ? '' : fuelStatus
    .map(entry => `${entry.buildingId}: ${entry.powered ? 'fueled' : 'fallback (no fuel)'} · ${entry.goodId.replace('resource:', '')}`)
    .join(' · '));
}

/** Idle production selector — always visible; conversion only fires when the queue is empty. */
export function appendIdleSelector(parent: HTMLElement, { city, state, productionPerTurn }: CityProductionContext): void {
  const activeMode = city.idleProduction ?? 'none';
  const box = appendElement(parent, 'div', CARD);
  appendText(box, 'div', 'Idle Production', 'font-weight:bold;color:#e8c170;margin-bottom:6px;');
  appendText(box, 'div', `When idle, convert +${productionPerTurn}/turn production to:`, 'font-size:12px;opacity:0.7;margin-bottom:8px;');
  const buttons = appendElement(box, 'div', 'display:flex;gap:8px;');
  const append = (mode: 'gold' | 'science' | 'none', label: string, colors: string, activeColors: string): void => {
    appendStyledButton(buttons, label, `flex:1;padding:8px;${colors}border-radius:6px;color:white;cursor:pointer;font-size:12px;${activeMode === mode ? activeColors : ''}`, {
      type: 'button', 'data-idle-mode': mode,
    });
  };
  append('gold', `💰 Gold +${productionPerTurn}/turn`, 'background:rgba(212,170,44,0.15);border:1px solid rgba(212,170,44,0.4);', 'border-color:#d4aa2c;background:rgba(212,170,44,0.3);');
  append('science', `🔬 Science +${productionPerTurn}/turn`, 'background:rgba(100,150,255,0.15);border:1px solid rgba(100,150,255,0.4);', 'border-color:#6496ff;background:rgba(100,150,255,0.3);');
  append('none', 'None', 'background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.2);', 'border-color:rgba(255,255,255,0.5);background:rgba(255,255,255,0.2);');
  if (getIdleProductionDecision(state, city.owner, city.id)?.dormant) {
    appendText(box, 'div', 'Conversion is paused while something is queued. It applies on a turn that starts with an empty queue.', 'font-size:11px;opacity:0.75;margin-top:6px;')
      .dataset.idleDormant = 'true';
  }
  if (city.productionQueue.length === 0 && city.productionProgress > 0) {
    appendText(box, 'div', `${Math.floor(city.productionProgress)} production carried over is waiting and will go into the next item you build.`, 'font-size:11px;opacity:0.85;margin-top:6px;color:#e8c170;')
      .dataset.storedProduction = 'true';
  }
}

/** The reserve model is owner-only: an inspected foreign city never exposes another civ's stock. */
function materialRowsFor({ city, state }: CityProductionContext): NonNullable<ReturnType<typeof getCityMaterialQueueRows>> {
  return city.owner === state.currentPlayer ? getCityMaterialQueueRows(state, city.owner, city.id) ?? [] : [];
}

export function appendCurrentProduction(
  parent: HTMLElement,
  context: CityProductionContext,
  onRushBuy?: (expectedOccurrence: number) => void,
): void {
  const { city, state, art, iconOwner, productionPerTurn, getCost, activeLegendaryEntry } = context;
  if (city.productionQueue.length === 0) return;
  const currentItem = requireIndex(city.productionQueue, 0);
  const totalCost = getCost(currentItem);
  const progress = totalCost > 0 ? Math.round((city.productionProgress / totalCost) * 100) : 0;
  // ONE read of the active item. The panel's own displayed production is passed in so the numbers agree.
  const decision = getProductionDecision(state, city.owner, city.id, { productionPerTurn });
  const notes = describeProductionDecision(decision);
  const activeMaterial = materialRowsFor(context)[0] ?? null;
  const waitingForMaterials = activeMaterial !== null && !activeMaterial.funded;

  const card = appendElement(parent, 'div', 'background:rgba(255,255,255,0.1);border-radius:10px;padding:12px;margin-bottom:16px;');
  const summary = appendElement(card, 'div');
  summary.setAttribute('data-current-production-summary', '');
  summary.setAttribute('tabindex', '-1');
  const title = appendElement(summary, 'div', 'font-weight:bold;color:#e8c170;');
  title.append('Producing: ');
  appendMarkup(title, getProductionItemIconHtml(art, currentItem, iconOwner));
  title.append(' ');
  appendSlot(title, 'span', 'prod-name', getProductionDisplayName(currentItem));
  // The decision query owns the ETA (min 1 turn, 0 production or a lock => no ETA), so a locked city shows no turn
  // count it cannot reach. #1506 MR09: a materially waiting head has no completion estimate.
  const turnsLeft = decision
    ? (decision.turnsToComplete ?? '∞')
    : (productionPerTurn > 0 ? Math.max(1, Math.ceil((totalCost - city.productionProgress) / productionPerTurn)) : '∞');
  appendSlot(summary, 'div', 'prod-eta', activeMaterial !== null && !activeMaterial.known
    ? 'Unknown production item — completion cannot be estimated'
    : waitingForMaterials
      ? 'Waiting for materials — completion estimate unknown until the recipe is funded'
      : `${turnsLeft} turns remaining (estimate from current production)`, 'font-size:12px;opacity:0.7;');
  const track = appendElement(card, 'div', 'background:rgba(0,0,0,0.3);border-radius:4px;height:8px;margin-top:8px;');
  appendElement(track, 'div', `background:#6b9b4b;border-radius:4px;height:8px;width:${progress}%;`);

  // #1506 MR09 task 9: the active occurrence's hard recipe, shown without hover. A waiting head keeps the exact
  // deficit and a clearly separate production-only effort figure.
  if (activeMaterial && activeMaterial.rows.length > 0) {
    const box = appendElement(card, 'div', 'margin-top:10px;border-top:1px solid rgba(232,193,112,0.22);padding-top:10px;');
    box.dataset.activeMaterials = 'true';
    appendSlot(box, 'div', 'prod-material-status', waitingForMaterials ? 'Waiting for materials' : 'Funded — materials are available', 'font-size:12px;font-weight:bold;');
    for (const row of activeMaterial.rows) {
      const parts = [`${row.icon} ${row.name}: ${row.available}/${row.required} available`, `${row.free} free`];
      if (row.committed > 0) parts.push(`${row.committed} reserved`);
      if (row.missing > 0) parts.push(`missing ${row.missing}`);
      const line = appendElement(box, 'div', 'font-size:11px;opacity:0.85;margin-top:2px;');
      line.dataset.materialGood = row.goodId;
      appendSlot(line, 'span', `prod-material-${row.goodId}`, parts.join(' · '));
    }
    appendSlot(box, 'div', 'prod-material-effort', waitingForMaterials && activeMaterial.productionOnlyTurns !== null
      ? `Production-only effort: ${activeMaterial.productionOnlyTurns} turn${activeMaterial.productionOnlyTurns === 1 ? '' : 's'} after materials are funded (not a completion estimate)`
      : '', 'font-size:11px;opacity:0.8;margin-top:4px;color:#d9a25c;');
  }

  const softTerms = city.owner === state.currentPlayer ? getCityMaterialProjection(state, city.id).softTerms : null;
  if (softTerms) {
    const saved = Math.round((1 - softTerms.multiplier) * 100);
    const reserved = softTerms.rows
      .map(row => `${row.quantity} ${getMaterialGoodPresentation(row.goodId)?.name ?? row.goodId}`)
      .join(', ');
    const substituted = softTerms.substitutions
      .map(resource => RESOURCE_DEFINITIONS.find(def => def.id === resource)?.name ?? resource)
      .join(', ');
    const via = [
      reserved ? `${reserved} reserved` : '',
      substituted ? `${substituted} via Circular Manufacturing` : '',
    ].filter(Boolean).join(' · ');
    const box = appendElement(card, 'div', 'font-size:11px;opacity:0.85;margin-top:6px;color:#d9a25c;');
    box.dataset.activeSoftTerms = 'true';
    appendSlot(box, 'span', 'prod-soft-term', `Soft term: ${saved}% cheaper${via ? ` · ${via}` : ''}`);
  }

  if (activeLegendaryEntry) {
    const box = appendElement(card, 'div', 'margin-top:10px;border-top:1px solid rgba(232,193,112,0.22);padding-top:10px;');
    box.dataset.activeLegendary = 'true';
    appendSlot(box, 'div', 'legendary-milestone', activeLegendaryEntry.milestoneLabel ?? '', 'font-size:12px;color:#e8c170;');
    const line = 'font-size:12px;opacity:0.82;';
    appendSlot(box, 'div', 'legendary-reward-teaser', `Reward: ${activeLegendaryEntry.rewardSummary}`, line);
    appendSlot(box, 'div', 'legendary-race-tension', activeLegendaryEntry.raceTensionLabel ?? 'Construction underway', line);
    appendSlot(box, 'div', 'legendary-queue-continuity', activeLegendaryEntry.queueContinuityLabel ?? '', line);
    appendStyledButton(box, 'Open Journal', 'min-height:44px;margin-top:8px;padding:7px 10px;background:rgba(232,193,112,0.16);border:1px solid rgba(232,193,112,0.45);border-radius:6px;color:#f0d897;cursor:pointer;font-size:12px;', {
      type: 'button', 'data-open-active-wonder-journal': 'true',
    });
  }

  const rushQuote = getRushBuyQuote(state, city.owner, city.id);
  const rushReason = getRushBuyReasonText(rushQuote.reason);
  const rushDisabled = !rushQuote.available || !onRushBuy;
  const rushRow = appendElement(card, 'div', 'display:flex;align-items:center;gap:8px;margin-top:10px;flex-wrap:wrap;');
  const rushColors = rushDisabled
    ? 'background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.12);color:rgba(255,255,255,0.45);cursor:not-allowed;'
    : 'background:#d4aa2c;border:1px solid rgba(255,255,255,0.2);color:#1f1700;cursor:pointer;';
  const rushButton = appendStyledButton(rushRow, rushQuote.cost > 0 ? `Buy now: ${rushQuote.cost} gold` : 'Buy now',
    `min-height:44px;padding:7px 10px;border-radius:6px;font-size:12px;font-weight:bold;${rushColors}`,
    { type: 'button', 'data-rush-buy': 'active', title: rushReason ?? '' });
  rushButton.disabled = rushDisabled;
  if (rushQuote.available && onRushBuy) {
    rushButton.addEventListener('click', () => onRushBuy(rushQuote.occurrence));
  }
  if (rushReason) appendSlot(rushRow, 'span', 'rush-reason', rushReason, 'font-size:11px;color:#d9a25c;');

  if (notes.rushNote) appendText(card, 'div', notes.rushNote, 'font-size:11px;opacity:0.85;margin-top:6px;').dataset.rushNote = 'true';
  if (notes.stalledNote) appendText(card, 'div', notes.stalledNote, 'font-size:11px;color:#d9a25c;margin-top:6px;').dataset.productionStalled = 'true';
  if (notes.overflowNote) appendText(card, 'div', notes.overflowNote, 'font-size:11px;opacity:0.8;margin-top:6px;').dataset.overflowNote = 'true';
}

/** Start and finish turns for each follow-up item; null when this city produces nothing. */
function followUpTimings({ city, productionPerTurn, getCost }: CityProductionContext): Array<{ startTurns: number; finishTurns: number } | null> {
  const followUps = city.productionQueue.slice(1);
  if (followUps.length === 0 || productionPerTurn <= 0) return followUps.map(() => null);
  const currentCost = getCost(requireIndex(city.productionQueue, 0));
  // At least one turn: even an already-covered item completes during end-of-turn processing, never "in 0 turns".
  let elapsed = Math.max(1, Math.ceil(Math.max(0, currentCost - city.productionProgress) / productionPerTurn));
  return followUps.map(itemId => {
    const startTurns = elapsed;
    elapsed += Math.ceil(getCost(itemId) / productionPerTurn);
    return { startTurns, finishTurns: elapsed };
  });
}

export function appendProductionQueue(parent: HTMLElement, context: CityProductionContext): void {
  const { city, art, iconOwner } = context;
  if (city.productionQueue.length <= 1) return;
  const card = appendElement(parent, 'div', CARD);
  appendText(card, 'div', 'Production Queue', 'font-weight:bold;color:#e8c170;margin-bottom:8px;');
  const materialRows = materialRowsFor(context);
  const headMaterialsFunded = materialRows[0]?.funded ?? true;
  const timings = followUpTimings(context);
  const buttonStyle = 'min-width:44px;min-height:44px;padding:4px 8px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);border-radius:4px;color:white;cursor:pointer;font-size:13px;';
  const disabledStyle = 'min-width:44px;min-height:44px;padding:4px 8px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);border-radius:4px;color:rgba(255,255,255,0.3);font-size:13px;cursor:not-allowed;';
  const lastIndex = city.productionQueue.length - 1;

  for (let index = 1; index <= lastIndex; index++) {
    const itemId = requireIndex(city.productionQueue, index);
    const name = getProductionDisplayName(itemId);
    const timing = timings[index - 1];
    const material = materialRows[index];
    const row = appendElement(card, 'div', 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;background:rgba(255,255,255,0.06);border-radius:8px;padding:8px;');
    row.dataset.queueIndex = String(index);
    const text = appendElement(row, 'div');
    const title = appendElement(text, 'div', 'font-weight:bold;');
    appendMarkup(title, getProductionItemIconHtml(art, itemId, iconOwner));
    title.append(' ');
    appendSlot(title, 'span', `queue-name-${index}`, name);
    // A tail never holds a claim, so it always says so. Its timing is only shown when the active head is funded and
    // this tail's own recipe could be funded now; otherwise materials make the start unbounded.
    appendText(text, 'div', `Queue slot ${index} · Planned, not reserved`, 'font-size:11px;opacity:0.7;');
    if (timing && headMaterialsFunded && (material ? material.funded : true)) {
      appendText(text, 'div', `Starts in ${timing.startTurns} turns · Done in ${timing.finishTurns} turns`, 'font-size:11px;opacity:0.7;');
    }
    if (material && material.rows.length > 0) {
      const parts = material.rows.map(r => `${r.icon} ${r.name}: ${r.available}/${r.required} (${r.free} free)${r.missing > 0 ? ` · missing ${r.missing}` : ' available'}`);
      appendSlot(text, 'div', `queue-material-${index}`,
        material.funded ? `Materials available — ${parts.join(' · ')}` : `Planned, not reserved — ${parts.join(' · ')}`,
        'font-size:11px;opacity:0.8;margin-top:2px;');
    }
    // Only the slot right behind the active item can take its place; moving it up erases the stored production.
    const headChange = index === 1 ? describeHeadChangeLoss(getQueueMoveConsequence(city, 1, 0).progressLost) : null;
    if (headChange) {
      appendText(text, 'div', headChange, 'font-size:11px;color:#d9a25c;margin-top:2px;').dataset.headChangeWarning = 'true';
    }
    const buttons = appendElement(row, 'div', 'display:flex;gap:6px;');
    const append = (action: string, label: string, style: string, ariaLabel: string): HTMLButtonElement =>
      appendStyledButton(buttons, label, style, {
        type: 'button', 'data-queue-action': action, 'data-queue-index': String(index), 'aria-label': ariaLabel,
      });
    append('up', '↑', buttonStyle, `Move ${name} earlier in queue`);
    append('down', '↓', index === lastIndex ? disabledStyle : buttonStyle, `Move ${name} later in queue`).disabled = index === lastIndex;
    append('remove', '✕', buttonStyle, `Remove ${name} from queue`);
  }
}
