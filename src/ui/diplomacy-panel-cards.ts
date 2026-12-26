// The diplomacy panel's sections as DOM nodes. They render row data the panel has already made viewer-safe;
// the panel wires the buttons, which these mark with classes and data attributes.
import { sanitizeHexColor } from '@/kernel/html-safety';
import { appendElement, appendText } from '@/ui/dom-text';
import { createGameButton } from '@/ui/ui-kit';
import { createMinorCivLeagueDetails } from '@/ui/minor-civ-league-details';
import type { CivRowData, MinorCivRowData } from './diplomacy-panel-formatting';

const PENDING_BOX = 'margin-bottom:8px;background:rgba(232,193,112,0.12);border-radius:6px;padding:6px 8px;';
const PILL = 'display:inline-block;padding:6px 12px;background:rgba(232,193,112,0.2);border:1px solid rgba(232,193,112,0.5);border-radius:6px;color:#e8c170;font-size:11px;';

const actionStyle = (background: string, border: string): string =>
  `min-height:44px;padding:6px 12px;background:${background};border:1px solid ${border};border-radius:6px;color:white;cursor:pointer;font-size:11px;`;
const ACCEPT = actionStyle('rgba(74,155,74,0.3)', '#4a9b4a');
const REJECT = actionStyle('rgba(217,148,74,0.25)', '#d9944a');
const NEUTRAL = actionStyle('rgba(255,255,255,0.1)', 'rgba(255,255,255,0.2)');
const HOSTILE = actionStyle('rgba(217,74,74,0.3)', '#d94a4a');
const answerStyle = (style: string): string => style.replace('min-height:44px;padding:6px 12px;', 'padding:5px 10px;');

function appendStyledButton(
  parent: HTMLElement,
  label: string,
  style: string,
  attributes: Readonly<Record<string, string>>,
): HTMLButtonElement {
  const button = document.createElement('button');
  button.style.cssText = style;
  button.textContent = label;
  for (const [name, value] of Object.entries(attributes)) button.setAttribute(name, value);
  parent.appendChild(button);
  return button;
}

export function appendReligionSummary(panel: HTMLElement, summary: { nameLine: string; statusLine: string }): void {
  const box = appendElement(panel, 'div', 'background:rgba(150,120,217,0.12);border:1px solid rgba(150,120,217,0.35);border-radius:8px;padding:10px 12px;margin-bottom:16px;font-size:12px;');
  appendText(box, 'div', summary.nameLine, 'font-weight:bold;color:#b39ddb;margin-bottom:4px;');
  appendText(box, 'div', summary.statusLine, 'opacity:0.85;');
}

export interface DiplomacyFilterCounts {
  readonly total: number;
  readonly war: number;
  readonly pending: number;
  readonly minor: number;
}

export function appendDiplomacyFilters(panel: HTMLElement, counts: DiplomacyFilterCounts): void {
  if (counts.total <= 1 || (counts.war === 0 && counts.pending === 0 && counts.minor === 0)) return;
  const bar = appendElement(panel, 'div', 'display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px;');
  bar.dataset.diploFilters = 'true';
  const base = 'min-height:44px;padding:6px 12px;border-radius:6px;font:inherit;font-size:12px;cursor:pointer;';
  const append = (filter: string, label: string, pressed: boolean): void => {
    const colors = pressed
      ? 'border:1px solid rgba(232,193,112,0.55);background:rgba(232,193,112,0.22);color:#f6d88b;'
      : 'border:1px solid rgba(255,255,255,0.18);background:rgba(255,255,255,0.08);color:#fff;';
    appendStyledButton(bar, label, `${base}${colors}`, {
      type: 'button', 'data-diplo-filter': filter, 'aria-pressed': String(pressed),
    });
  };
  append('all', `All (${counts.total})`, true);
  if (counts.war > 0) append('war', `At War (${counts.war})`, false);
  if (counts.pending > 0) append('pending', `Pending (${counts.pending})`, false);
  if (counts.minor > 0) append('minor', `City-States (${counts.minor})`, false);
}

export const hasPendingDecision = (row: CivRowData): boolean => row.peaceRequestState === 'incoming'
  || row.settlementOfferState === 'incoming'
  || row.incomingTreatyProposals.length > 0;

function appendNotes(column: HTMLElement, row: CivRowData): void {
  const note = (text: string | null, style: string): void => {
    if (text) appendText(column, 'div', text, `${style}margin-bottom:8px;`);
  };
  note(row.warSinceText, 'font-size:11px;color:#d94a4a;');
  note(row.borderTensionText, 'font-size:11px;color:#e8c170;');
  note(row.reunificationText, 'font-size:11px;color:#9ecbff;');
  note(row.formerCityStateText, 'font-size:11px;opacity:0.7;');
  note(row.worldPressureStatusText, 'font-size:11px;color:#e88;');
  // #526 MR7 Task 7.1: exploit_weakness intel detail, only present when the viewer has diplomatic-networks.
  note(row.worldPressureDetailText, 'font-size:10px;opacity:0.75;');
  note(row.strategicCautionNoteText, 'font-size:11px;color:#e8c170;');
  note(row.rivalryText, 'font-size:11px;color:#d97757;'); // #989
  note(row.warGoalStatusText, 'font-size:11px;color:#e8c170;'); // #988
}

function appendTreatyProposals(column: HTMLElement, row: CivRowData): void {
  for (const proposal of row.incomingTreatyProposals) {
    const box = appendElement(column, 'div', 'display:flex;align-items:center;gap:8px;margin-bottom:6px;background:rgba(232,193,112,0.12);border-radius:6px;padding:6px 8px;');
    const text = appendElement(box, 'span', 'font-size:11px;flex:1;');
    text.append('Proposes: ');
    appendText(text, 'strong', proposal.label);
    text.append(' ');
    appendText(text, 'span', `(expires in ${proposal.expiresInTurns} turns)`);
    appendStyledButton(box, 'Accept', answerStyle(ACCEPT), {
      class: 'diplo-accept-treaty', 'data-request-id': proposal.id, 'data-action': 'accept-treaty-proposal',
    });
    appendStyledButton(box, 'Decline', answerStyle(REJECT), {
      class: 'diplo-decline-treaty', 'data-request-id': proposal.id, 'data-action': 'decline-treaty-proposal',
    });
  }
}

function appendSendAid(card: HTMLElement, row: CivRowData): void {
  if (!row.sendAidCrisisId) return;
  const box = appendElement(card, 'div', 'margin-bottom:8px;');
  appendText(box, 'div', row.sendAidHelpText ?? '', 'font-size:10px;opacity:0.75;margin-bottom:4px;');
  const slot = appendElement(box, 'div');
  slot.dataset.role = `send-aid-${row.civIdx}`;
  const button = createGameButton(row.sendAidLabel ?? 'Send Aid', 'secondary', { disabled: row.sendAidDisabled });
  button.className = 'diplo-send-aid';
  button.dataset.crisisId = row.sendAidCrisisId;
  if (row.sendAidDisabledReason) button.title = row.sendAidDisabledReason;
  slot.appendChild(button);
}

function appendTreaties(card: HTMLElement, row: CivRowData): void {
  if (row.treaties.length === 0) return;
  const list = appendElement(card, 'div', 'margin-bottom:8px;display:flex;flex-wrap:wrap;gap:4px;');
  for (const treaty of row.treaties) {
    const chip = appendElement(list, 'span', 'display:inline-flex;align-items:center;gap:4px;background:rgba(232,193,112,0.2);border-radius:4px;padding:2px 4px 2px 8px;font-size:10px;');
    const text = appendElement(chip, 'span');
    appendText(text, 'span', treaty.label);
    if (treaty.turns > 0) {
      text.append(' (');
      appendText(text, 'span', String(treaty.turns));
      text.append(' turns)');
    }
    appendStyledButton(chip, 'Break', 'padding:2px 6px;background:rgba(217,74,74,0.25);border:1px solid #d94a4a;border-radius:4px;color:white;cursor:pointer;font-size:9px;', {
      class: 'diplo-break-treaty', 'data-civ-id': row.civId, 'data-treaty-type': treaty.type,
    });
  }
}

function appendSettlementOffer(card: HTMLElement, row: CivRowData): void {
  if (row.settlementOfferState === 'incoming' && row.settlementOfferId) {
    const box = appendElement(card, 'div', PENDING_BOX);
    const summary = appendElement(box, 'div', 'font-size:11px;margin-bottom:6px;');
    summary.append('Settlement proposed: ');
    appendText(summary, 'span', row.settlementOfferSummaryText ?? '');
    appendStyledButton(box, 'Accept', ACCEPT, {
      type: 'button', class: 'diplo-accept-settlement', 'data-request-id': row.settlementOfferId,
    });
    appendStyledButton(box, 'Reject', REJECT, {
      type: 'button', class: 'diplo-reject-settlement', 'data-request-id': row.settlementOfferId,
    });
  } else if (row.settlementOfferState === 'outgoing') {
    appendText(appendElement(card, 'div', 'margin-bottom:8px;'), 'span', 'Settlement Offered', PILL);
  }
}

function appendMajorActions(card: HTMLElement, row: CivRowData): void {
  const bar = appendElement(card, 'div', 'display:flex;flex-wrap:wrap;gap:6px;');
  if (row.peaceRequestState === 'incoming' && row.peaceRequestId) {
    appendStyledButton(bar, 'Accept Peace', ACCEPT, {
      type: 'button', class: 'diplo-accept-peace', 'data-request-id': row.peaceRequestId, 'data-action': 'accept-peace-request',
    });
    appendStyledButton(bar, 'Reject Peace', REJECT, {
      type: 'button', class: 'diplo-reject-peace', 'data-request-id': row.peaceRequestId, 'data-action': 'reject-peace-request',
    });
  } else if (row.peaceRequestState === 'outgoing') {
    appendText(bar, 'span', 'Peace Requested', PILL).dataset.role = 'peace-requested-pill';
  }
  for (const action of row.actions) {
    appendStyledButton(bar, action.label ?? action.action.replace(/_/g, ' '), `${action.isHostile ? HOSTILE : NEUTRAL}text-transform:capitalize;`, {
      type: 'button', class: 'diplo-action', 'data-civ-id': row.civId, 'data-action': action.action,
    });
  }
  // #988
  if (row.canDeclareWarGoal) {
    appendStyledButton(bar, 'Declare War Goal', NEUTRAL, { type: 'button', class: 'diplo-open-war-goal', 'data-civ-id': row.civId });
  }
  if (row.canProposeSettlement) {
    appendStyledButton(bar, row.activeWarId ? 'War Conference' : 'Propose Settlement', NEUTRAL, {
      type: 'button', class: 'diplo-open-settlement', 'data-civ-id': row.civId, 'data-war-id': row.activeWarId ?? '',
    });
  }
}

export function appendMajorCivCard(panel: HTMLElement, row: CivRowData): void {
  const card = appendElement(panel, 'div', 'background:rgba(255,255,255,0.08);border-radius:10px;padding:14px;margin-bottom:12px;');
  card.dataset.diploCard = 'major';
  card.dataset.diploWar = String(row.atWar);
  card.dataset.diploPending = String(hasPendingDecision(row));

  const header = appendElement(card, 'div', 'display:flex;align-items:center;gap:10px;margin-bottom:8px;');
  appendElement(header, 'div', `width:24px;height:24px;border-radius:50%;background:${sanitizeHexColor(row.color)};`);
  const column = appendElement(header, 'div');
  appendText(column, 'div', row.name, 'font-weight:bold;font-size:14px;');
  const standing = appendElement(column, 'div', 'font-size:11px;opacity:0.6;');
  appendText(standing, 'span', row.bonusName);
  standing.append(' · ');
  appendText(standing, 'span', row.statusText);
  appendNotes(column, row);
  appendTreatyProposals(column, row);

  const relationship = appendElement(card, 'div', 'display:flex;align-items:center;gap:8px;margin-bottom:10px;');
  appendText(relationship, 'span', String(row.relationship), 'font-size:11px;opacity:0.5;min-width:30px;');
  const track = appendElement(relationship, 'div', 'flex:1;background:rgba(0,0,0,0.3);border-radius:4px;height:8px;');
  appendElement(track, 'div', `background:${row.barColor};border-radius:4px;height:8px;width:${row.barWidth}%;`);

  appendSendAid(card, row);
  appendTreaties(card, row);
  for (const role of ['vassalage', 'tribute', 'border-confrontation']) {
    appendElement(card, 'div').dataset.role = `${role}-${row.civIdx}`;
  }
  appendSettlementOffer(card, row);
  appendMajorActions(card, row);
}

function appendMinorActions(card: HTMLElement, row: MinorCivRowData, isVassal: boolean): void {
  const bar = appendElement(card, 'div', 'display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;');
  bar.dataset.role = `mc-actions-${row.mcIdx}`;
  const append = (label: string, variant: Parameters<typeof createGameButton>[1], className: string, disabled: boolean): HTMLButtonElement => {
    const button = createGameButton(label, variant, { disabled });
    button.className = className;
    button.dataset.mcId = row.mcId;
    bar.appendChild(button);
    return button;
  };
  append(row.giftLabel, 'secondary', 'mc-gift', row.atWar);
  if (row.festivalLabel) {
    append(row.festivalLabel, 'primary', 'mc-festival', row.atWar || Boolean(row.festivalDisabledReason)).dataset.action = 'sponsor-festival';
  }
  if (row.reparationsLabel) {
    append(row.reparationsLabel, 'secondary', 'mc-reparations', Boolean(row.reparationsDisabledReason)).dataset.action = 'pay-reparations';
  }
  append(row.atWar ? 'Make Peace' : 'Declare War', row.atWar ? 'secondary' : 'danger', 'mc-war', isVassal).dataset.atWar = String(row.atWar);
  if (row.compactWarHelp) appendText(bar, 'p', row.compactWarHelp, 'margin:4px 0 0;font-size:10px;line-height:1.35;opacity:0.78;');
}

export function appendMinorCivCard(
  panel: HTMLElement,
  row: MinorCivRowData,
  options: { readonly focused: boolean; readonly isVassal: boolean },
): void {
  const card = appendElement(panel, 'div', `background:rgba(255,255,255,0.05);border-radius:8px;padding:10px;margin-bottom:8px;${options.focused ? 'outline:2px solid #e8c170;' : ''}`);
  card.dataset.diploCard = 'minor';
  card.dataset.diploWar = String(row.atWar);
  card.dataset.diploPending = 'false';
  card.dataset.mcRowId = row.mcId;

  const header = appendElement(card, 'div', 'display:flex;justify-content:space-between;align-items:center;');
  const title = appendElement(header, 'span', 'font-size:13px;');
  title.append(`${row.archIcon} `);
  appendText(title, 'strong', row.defName, `color:${sanitizeHexColor(row.defColor)};`);
  appendText(header, 'span', row.statusText, `font-size:12px;color:${row.statusColor};`);

  if (row.questDescription !== null) {
    const quest = appendElement(card, 'div', 'font-size:11px;opacity:0.7;margin-top:4px;');
    quest.append('Quest: ');
    appendText(quest, 'span', row.questDescription);
  }
  if (row.regionalGrievanceText !== null) appendText(card, 'div', row.regionalGrievanceText, 'font-size:11px;color:#e8c170;margin-top:4px;');
  if (row.economyHintText !== null) appendText(card, 'div', row.economyHintText, 'font-size:11px;opacity:0.65;margin-top:4px;');
  if (row.compactText !== null) {
    appendText(card, 'div', row.compactText, 'font-size:11px;opacity:0.75;margin-top:4px;');
    const details = appendElement(card, 'div');
    details.dataset.role = `mc-compact-details-${row.mcIdx}`;
    if (row.compactPresentation) details.append(createMinorCivLeagueDetails(row.compactPresentation));
  }
  if (row.festivalDisabledReason) appendText(card, 'div', row.festivalDisabledReason, 'font-size:10px;color:#e8c170;margin-top:5px;');
  if (row.reparationsDisabledReason) appendText(card, 'div', row.reparationsDisabledReason, 'font-size:10px;color:#e8c170;margin-top:5px;');
  appendMinorActions(card, row, options.isVassal);
}
