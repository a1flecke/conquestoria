import { requireIndex } from '@/kernel/record-entry';
import type { NotificationEntry } from '@/core/notification-log';
import { createGameButton } from '@/adapters/ui/ui-kit';
import type { NotificationLogPanelOptions } from '@/application/panel-views-port';

type JournalFilter = 'all' | 'this-turn' | 'alerts';

export interface JournalIncidentGroup {
  readonly turn: number;
  readonly primary: NotificationEntry;
  readonly related: readonly NotificationEntry[];
}

const colors: Record<NotificationEntry['type'], string> = {
  info: '#e8c170',
  success: '#6b9b4b',
  warning: '#d94a4a',
};

function incidentKeyForEntry(entry: NotificationEntry): string {
  if (entry.linkedCityId) return `${entry.turn}:city:${entry.linkedCityId}`;
  if (entry.target?.kind === 'map') return `${entry.turn}:map:${entry.target.coord.q},${entry.target.coord.r}`;
  return `${entry.turn}:msg:${entry.type}:${entry.message}`;
}

/**
 * Consolidates same-turn notices sharing a city, map hex, or identical text into
 * one incident group (newest/most-severe entry first, older related notices collapsed).
 */
function consolidateJournalIncidents(entries: readonly NotificationEntry[]): JournalIncidentGroup[] {
  const groups: Array<{ key: string; items: NotificationEntry[] }> = [];
  const byKey = new Map<string, { key: string; items: NotificationEntry[] }>();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = requireIndex(entries, i);
    const key = incidentKeyForEntry(entry);
    const existing = byKey.get(key);
    if (existing) {
      existing.items.push(entry);
    } else {
      const created = { key, items: [entry] };
      byKey.set(key, created);
      groups.push(created);
    }
  }
  return groups.map(({ items }) => {
    const primaryIndex = items.findIndex(item => item.type === 'warning');
    const chosenIndex = primaryIndex >= 0 ? primaryIndex : 0;
    const primary = requireIndex(items, chosenIndex);
    const related = items.filter((_, idx) => idx !== chosenIndex);
    return { turn: primary.turn, primary, related };
  });
}

function buildTurnSummaryText(entries: readonly NotificationEntry[], currentTurn?: number): string {
  const turn = currentTurn ?? entries[entries.length - 1]?.turn;
  const thisTurnEntries = turn !== undefined ? entries.filter(e => e.turn === turn) : [];
  const warningCount = (thisTurnEntries.length > 0 ? thisTurnEntries : entries).filter(e => e.type === 'warning').length;
  const alertSuffix = warningCount > 0 ? ` (${warningCount} ${warningCount === 1 ? 'alert' : 'alerts'})` : '';
  if (turn === undefined) return `${entries.length} notices${alertSuffix}`;
  if (thisTurnEntries.length === 0) return `Turn ${turn} · No new notices · ${entries.length} total`;
  return `Turn ${turn} · ${thisTurnEntries.length} new${alertSuffix}`;
}

export function createNotificationLogPanel(
  entries: readonly NotificationEntry[],
  options: NotificationLogPanelOptions,
): HTMLElement {
  const panel = document.createElement('div');
  panel.id = 'notification-log';
  panel.setAttribute('aria-label', 'Message log');
  panel.style.cssText = 'position:absolute;top:calc(var(--hud-height, 60px) + var(--utility-toolbar-height, 44px) + 8px);right:12px;width:min(320px, calc(100vw - 24px));max-height:min(380px, 60vh);overflow-y:auto;background:rgba(10,10,30,0.95);border:1px solid rgba(255,255,255,0.15);border-radius:10px;z-index:25;padding:12px;';

  type LogPanelState = 'active' | 'closed';
  let panelState: LogPanelState = 'active';

  const header = document.createElement('header');
  header.style.cssText = 'font-size:13px;color:#e8c170;margin-bottom:6px;display:flex;justify-content:space-between;align-items:center;gap:8px;';
  const headerTitle = document.createElement('span');
  headerTitle.textContent = 'Journal';
  const closeBtn = createGameButton('X', 'close');
  closeBtn.id = 'close-log';
  closeBtn.setAttribute('aria-label', 'Close message log');
  header.appendChild(headerTitle);
  header.appendChild(closeBtn);
  panel.appendChild(header);

  const list = document.createElement('section');
  list.setAttribute('aria-label', 'Journal entries');

  if (entries.length === 0) {
    const empty = document.createElement('p');
    empty.style.cssText = 'font-size:11px;opacity:0.5;text-align:center;margin:8px 0;';
    empty.textContent = 'No messages yet';
    list.appendChild(empty);
    panel.appendChild(list);
  } else {
    const effectiveTurn = options.currentTurn ?? entries[entries.length - 1]?.turn;
    const summary = document.createElement('p');
    summary.dataset.journalSummary = 'true';
    summary.style.cssText = 'font-size:11px;color:#d6d2e8;margin:0 0 8px;opacity:0.85;';
    summary.textContent = buildTurnSummaryText(entries, options.currentTurn);
    panel.appendChild(summary);

    const thisTurnCount = effectiveTurn !== undefined ? entries.filter(e => e.turn === effectiveTurn).length : 0;
    const alertCount = entries.filter(e => e.type === 'warning').length;
    const hasMultipleTurns = new Set(entries.map(e => e.turn)).size > 1;
    let activeFilter: JournalFilter = 'all';

    const filterButtons = new Map<JournalFilter, HTMLButtonElement>();
    const syncFilterButtons = () => {
      for (const [filter, btn] of filterButtons) {
        const pressed = filter === activeFilter;
        btn.setAttribute('aria-pressed', String(pressed));
        btn.style.background = pressed ? 'rgba(232,193,112,0.22)' : 'rgba(255,255,255,0.06)';
        btn.style.borderColor = pressed ? 'rgba(232,193,112,0.6)' : 'rgba(255,255,255,0.16)';
        btn.style.color = pressed ? '#f6d88b' : '#d6d2e8';
      }
    };

    const renderEntries = () => {
      list.replaceChildren();
      const filtered = entries.filter(entry => {
        if (activeFilter === 'this-turn') return entry.turn === effectiveTurn;
        if (activeFilter === 'alerts') return entry.type === 'warning';
        return true;
      });
      if (filtered.length === 0) {
        const empty = document.createElement('p');
        empty.style.cssText = 'font-size:11px;opacity:0.55;text-align:center;margin:10px 0;';
        empty.textContent = activeFilter === 'alerts' ? 'No alerts recorded.' : 'No notices this turn.';
        list.appendChild(empty);
        return;
      }
      const incidents = consolidateJournalIncidents(filtered);
      const showTurnHeaders = new Set(incidents.map(g => g.turn)).size > 1;
      let lastTurn: number | null = null;
      for (const group of incidents) {
        if (showTurnHeaders && group.turn !== lastTurn) {
          lastTurn = group.turn;
          const turnHeader = document.createElement('p');
          turnHeader.dataset.journalTurnHeader = String(group.turn);
          turnHeader.style.cssText = 'font-size:10px;text-transform:uppercase;letter-spacing:0.05em;color:#e8c170;opacity:0.75;margin:8px 0 4px;';
          turnHeader.textContent = options.currentTurn !== undefined && group.turn === options.currentTurn
            ? `Turn ${group.turn} · This turn`
            : `Turn ${group.turn}`;
          list.appendChild(turnHeader);
        }
        list.appendChild(createNotificationRow(
          group.primary,
          options,
          row => panelState === 'active' && list.contains(row),
          group.related,
        ));
      }
    };

    if (hasMultipleTurns || alertCount > 0) {
      const nav = document.createElement('nav');
      nav.dataset.journalFilters = 'true';
      nav.setAttribute('aria-label', 'Filter journal entries');
      nav.style.cssText = 'display:flex;gap:6px;margin-bottom:8px;flex-wrap:wrap;';
      const defs: Array<{ id: JournalFilter; label: string }> = [
        { id: 'all', label: `All (${entries.length})` },
        ...(options.currentTurn !== undefined ? [{ id: 'this-turn' as const, label: `This turn (${thisTurnCount})` }] : []),
        ...(alertCount > 0 ? [{ id: 'alerts' as const, label: `Alerts (${alertCount})` }] : []),
      ];
      for (const def of defs) {
        const btn = createGameButton(def.label, 'secondary');
        btn.dataset.journalFilter = def.id;
        btn.style.fontSize = '11px';
        btn.style.padding = '6px 10px';
        btn.addEventListener('click', event => {
          event.stopPropagation();
          if (panelState !== 'active') return;
          activeFilter = def.id;
          syncFilterButtons();
          renderEntries();
        });
        filterButtons.set(def.id, btn);
        nav.appendChild(btn);
      }
      syncFilterButtons();
      panel.appendChild(nav);
    }

    renderEntries();
    panel.appendChild(list);
  }

  closeBtn.addEventListener('click', () => {
    if (panelState !== 'active') return;
    panelState = 'closed';
    options.onClose();
  });
  return panel;
}

function createNotificationRow(
  entry: NotificationEntry,
  options: NotificationLogPanelOptions,
  isRowActive: (row: HTMLElement) => boolean,
  relatedEntries: readonly NotificationEntry[] = [],
): HTMLElement {
  const row = document.createElement('div');
  row.style.cssText = 'font-size:11px;padding:4px 0;border-bottom:1px solid rgba(255,255,255,0.05);';
  if (entry.target?.kind === 'map') {
    row.dataset.notificationTarget = 'map';
    row.style.cursor = 'pointer';
    row.title = `Focus ${entry.target.label}`;
    row.addEventListener('click', event => {
      event.stopPropagation();
      if (!isRowActive(row)) return;
      options.onFocusTarget(entry.target!);
    });
  }
  if (entry.linkedCityId) {
    row.dataset.notificationCity = entry.linkedCityId;
    row.style.cursor = 'pointer';
    row.title = 'Open city panel';
    row.addEventListener('click', event => {
      event.stopPropagation();
      if (!isRowActive(row)) return;
      options.onOpenCity?.(entry.linkedCityId!);
    });
  }

  const turnSpan = document.createElement('span');
  turnSpan.style.cssText = `color:${colors[entry.type]};opacity:0.7;margin-right:4px;`;
  turnSpan.textContent = `T${entry.turn}`;
  const jumpTarget = entry.target?.kind === 'map' ? entry.target : null;
  const jumpCityId = entry.linkedCityId ?? null;
  if (jumpTarget || jumpCityId) {
    // #1459: a pointer shortcut needs a keyboard equivalent. The row (which also holds other buttons) stays
    // clickable; the message itself is the control that does the same thing.
    row.dataset.pointerShortcut = 'true';
    const message = document.createElement('button');
    message.type = 'button';
    message.style.cssText = 'display:block;width:100%;min-height:44px;background:none;border:none;color:inherit;font:inherit;text-align:left;padding:0;cursor:pointer;';
    message.setAttribute('aria-label', `${jumpCityId ? 'Open city' : 'Show on map'}, turn ${entry.turn}, ${entry.message}`);
    message.append(turnSpan, document.createTextNode(entry.message));
    const anchorLabel = document.createElement('span');
    anchorLabel.dataset.journalAnchor = jumpCityId ? 'city' : 'map';
    anchorLabel.style.cssText = 'display:block;margin-top:3px;color:#e8c170;text-decoration:underline;';
    anchorLabel.textContent = jumpCityId ? 'Open city' : 'Show on map';
    message.appendChild(anchorLabel);
    message.addEventListener('click', event => {
      event.stopPropagation();
      if (!isRowActive(row)) return;
      if (jumpCityId) options.onOpenCity?.(jumpCityId);
      else options.onFocusTarget(jumpTarget!);
    });
    row.appendChild(message);
  } else {
    row.appendChild(turnSpan);
    row.appendChild(document.createTextNode(entry.message));
  }
  for (const action of entry.cityActions ?? []) {
    const actionButton = createGameButton(action.label, 'secondary');
    actionButton.dataset.wonderCityAction = action.cityId;
    actionButton.style.marginTop = '6px';
    actionButton.addEventListener('click', event => {
      event.stopPropagation();
      if (!isRowActive(row)) return;
      options.onOpenWonderCity?.(action);
    });
    row.appendChild(actionButton);
  }
  if (entry.review) {
    const reviewButton = createGameButton('Review', 'secondary');
    reviewButton.dataset.reviewPirate = entry.review.kind;
    reviewButton.style.marginTop = '6px';
    reviewButton.addEventListener('click', event => {
      event.stopPropagation();
      if (!isRowActive(row)) return;
      options.onMarkRead?.(entry.id);
      options.onReviewPirate?.(entry.review!);
    });
    row.appendChild(reviewButton);
  }
  if (entry.combatDetails) {
    const details = document.createElement('div');
    details.hidden = true;
    details.dataset.combatDetails = 'true';
    details.style.cssText = 'margin-top:6px;padding:6px;background:rgba(255,255,255,0.06);font-size:10px;';
    for (const fact of entry.combatDetails.facts) {
      const line = document.createElement('div');
      const value = fact.operation === 'multiplier' ? `×${fact.value}` : `${fact.value >= 0 ? '+' : ''}${fact.value}`;
      line.textContent = `${fact.label} ${value}${fact.outcome === 'ignored' ? ' (not active)' : ''}`;
      details.appendChild(line);
    }
    const detailsButton = createGameButton('Show calculation', 'secondary');
    detailsButton.dataset.combatDetailsToggle = entry.id;
    detailsButton.style.marginTop = '6px';
    detailsButton.addEventListener('click', event => {
      event.stopPropagation();
      if (!isRowActive(row)) return;
      details.hidden = !details.hidden;
      detailsButton.textContent = details.hidden ? 'Show calculation' : 'Hide calculation';
    });
    row.appendChild(detailsButton);
    row.appendChild(details);
  }
  if (relatedEntries.length > 0) {
    const relatedList = document.createElement('ul');
    relatedList.hidden = true;
    relatedList.dataset.incidentRelated = 'true';
    relatedList.style.cssText = 'margin:6px 0 0;padding:6px 6px 6px 18px;background:rgba(255,255,255,0.05);border-radius:6px;font-size:10px;';
    for (const extra of relatedEntries) {
      const item = document.createElement('li');
      item.style.cssText = 'margin:2px 0;color:#d6d2e8;';
      item.textContent = extra.message;
      relatedList.appendChild(item);
    }
    const relatedLabel = `+${relatedEntries.length} related`;
    const toggleBtn = createGameButton(relatedLabel, 'secondary');
    toggleBtn.dataset.incidentToggle = entry.id;
    toggleBtn.setAttribute('aria-expanded', 'false');
    toggleBtn.style.marginTop = '6px';
    toggleBtn.style.fontSize = '10px';
    toggleBtn.addEventListener('click', event => {
      event.stopPropagation();
      if (!isRowActive(row)) return;
      relatedList.hidden = !relatedList.hidden;
      const expanded = !relatedList.hidden;
      toggleBtn.setAttribute('aria-expanded', String(expanded));
      toggleBtn.textContent = expanded ? 'Hide related' : relatedLabel;
    });
    row.appendChild(toggleBtn);
    row.appendChild(relatedList);
  }
  return row;
}
