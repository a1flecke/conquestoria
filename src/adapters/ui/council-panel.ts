import { requireIndex } from '@/kernel/record-entry';
import type { GameState } from '@/core/types';
import type { CouncilCard, CouncilCardAction, CouncilTalkLevel } from '@/core/types/council';
import { buildCouncilAgenda } from '@/systems/council-system';
import { getAssessmentChangesForViewer } from '@/systems/assessment-history';
import type { AssessmentChange } from '@/systems/strategic-assessment';
import { formatCouncilMemoryEntry, getCouncilMemoryEntries } from '@/systems/council-memory';
import { createGameButton } from '@/adapters/ui/ui-kit';
import { EVENT_CHAIN_CARD_ID_PREFIX } from '@/systems/event-chain-presentation';
import type { CouncilPanelCallbacks } from '@/application/panel-views-port';

const BUCKET_COLORS: Record<string, string> = {
  'Do Now': '#d94a4a',
  'Soon': '#e8c170',
  'To Win': '#6b9b4b',
  'Council Drama': '#9b6bd9',
};

const TALK_LEVELS: CouncilTalkLevel[] = ['quiet', 'normal', 'chatty', 'chaos'];

type CouncilSectionFilter = 'all' | 'do-now' | 'strategy' | 'memory';

function matchesCouncilSectionFilter(sectionKey: string, filter: CouncilSectionFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'do-now') return sectionKey === 'since-last-turn' || sectionKey === 'do-now';
  if (filter === 'strategy') return sectionKey === 'soon' || sectionKey === 'to-win';
  return sectionKey === 'council-drama' || sectionKey === 'memory' || sectionKey === 'disagreements';
}

function createBucket(
  sectionKey: string,
  title: string,
  cards: readonly CouncilCard[],
  accent: string,
  onCardAction?: (cardId: string, action?: CouncilCardAction) => void,
): HTMLElement {
  const section = document.createElement('section');
  section.dataset.section = sectionKey;
  section.style.cssText = `margin-top:14px;padding:10px 12px;background:rgba(255,255,255,0.03);border-left:4px solid ${accent};border-radius:8px;`;

  const heading = document.createElement('h3');
  heading.textContent = title;
  heading.style.cssText = `margin:0 0 8px;font-size:14px;color:${accent};`;
  section.appendChild(heading);

  if (cards.length === 0) {
    const empty = document.createElement('p');
    empty.textContent = 'Nothing urgent here.';
    empty.style.cssText = 'margin:0;font-size:12px;opacity:0.5;';
    section.appendChild(empty);
    return section;
  }

  for (const card of cards) {
    const article = document.createElement('article');
    article.dataset.cardType = card.cardType ?? 'standard';
    article.style.cssText = 'background:rgba(255,255,255,0.05);border-radius:6px;padding:10px;margin:6px 0;';

    const cardTitle = document.createElement('strong');
    cardTitle.textContent = card.title;
    cardTitle.style.cssText = 'display:block;font-size:13px;margin-bottom:4px;';
    article.appendChild(cardTitle);

    const summary = document.createElement('p');
    summary.textContent = card.summary;
    summary.style.cssText = 'margin:0 0 4px;font-size:12px;';
    article.appendChild(summary);

    const why = document.createElement('p');
    why.textContent = `Why: ${card.why}`;
    why.style.cssText = 'margin:0;font-size:11px;opacity:0.65;';
    article.appendChild(why);

    if (card.actionLabel && onCardAction && (card.id.startsWith(EVENT_CHAIN_CARD_ID_PREFIX) || card.action)) {
      const actionButton = createGameButton(card.actionLabel, 'secondary');
      actionButton.dataset.cardId = card.id;
      actionButton.style.marginTop = '8px';
      actionButton.addEventListener('click', () => onCardAction(card.id, card.action));
      article.appendChild(actionButton);
    }

    section.appendChild(article);
  }

  return section;
}

const CHANGE_LABEL: Record<AssessmentChange['kind'], string> = {
  new: 'New',
  worsened: 'Worse',
  resolved: 'Resolved',
  'victory-moved': 'Victory',
};

/** "Since your last turn": at most three changes versus the viewer's own previous assessment (#1238). */
function createSinceLastTurnSection(changes: AssessmentChange[]): HTMLElement {
  const section = document.createElement('section');
  section.dataset.section = 'since-last-turn';
  section.style.cssText = 'margin-top:14px;padding:10px 12px;background:rgba(255,255,255,0.03);border-left:4px solid #5b9bd5;border-radius:8px;';

  const heading = document.createElement('h3');
  heading.textContent = 'Since your last turn';
  heading.style.cssText = 'margin:0 0 8px;font-size:14px;color:#5b9bd5;';
  section.appendChild(heading);

  for (const change of changes) {
    const article = document.createElement('article');
    article.dataset.changeKind = change.kind;
    article.style.cssText = 'background:rgba(255,255,255,0.05);border-radius:6px;padding:8px 10px;margin:6px 0;';

    const title = document.createElement('strong');
    title.textContent = `${CHANGE_LABEL[change.kind]}: ${change.title}`;
    title.style.cssText = 'display:block;font-size:13px;margin-bottom:2px;';
    article.appendChild(title);

    const because = document.createElement('p');
    because.textContent = change.changedBecause;
    because.style.cssText = 'margin:0;font-size:12px;opacity:0.8;';
    article.appendChild(because);

    section.appendChild(article);
  }

  return section;
}

function createMemorySection(
  sectionKey: string,
  title: string,
  entries: ReturnType<typeof getCouncilMemoryEntries>,
  state: GameState,
): HTMLElement {
  const section = document.createElement('section');
  section.dataset.section = sectionKey;
  section.style.cssText = 'margin-top:14px;padding:10px 12px;background:rgba(0,0,0,0.2);border-radius:8px;opacity:0.85;';

  const heading = document.createElement('h3');
  heading.textContent = title;
  heading.style.cssText = 'margin:0 0 8px;font-size:13px;color:#aaa;';
  section.appendChild(heading);

  if (entries.length === 0) {
    const empty = document.createElement('p');
    empty.textContent = 'Nothing the council feels compelled to revisit just yet.';
    empty.style.cssText = 'margin:0;font-size:11px;opacity:0.5;';
    section.appendChild(empty);
    return section;
  }

  for (const entry of entries) {
    const article = document.createElement('article');
    article.style.cssText = 'background:rgba(255,255,255,0.03);border-radius:6px;padding:8px;margin:4px 0;';

    const summary = document.createElement('p');
    summary.textContent = formatCouncilMemoryEntry(entry, state, state.currentPlayer);
    summary.style.cssText = 'margin:0 0 2px;font-size:12px;';
    article.appendChild(summary);

    const outcome = document.createElement('p');
    outcome.textContent = `Outcome: ${entry.outcome ?? 'pending'}`;
    outcome.style.cssText = 'margin:0;font-size:11px;opacity:0.6;';
    article.appendChild(outcome);

    section.appendChild(article);
  }

  return section;
}

export function createCouncilPanel(
  container: HTMLElement,
  state: GameState,
  callbacks: CouncilPanelCallbacks,
): HTMLDivElement {
  container.querySelector('#council-panel')?.remove();
  document.getElementById('council-panel')?.remove();

  const panel = document.createElement('div');
  panel.id = 'council-panel';
  panel.style.cssText = 'position:absolute;inset:12px 12px 96px 12px;z-index:30;padding:16px 18px;border-radius:14px;background:rgba(15,15,25,0.96);color:#f4f1e8;overflow:auto;font-family:system-ui,sans-serif;';

  let panelState: 'active' | 'closed' = 'active';
  let wasConnected = false;
  const isPanelActive = (): boolean =>
    panelState === 'active' && (wasConnected ? panel.isConnected : container.contains(panel));

  // --- Header ---
  const header = document.createElement('header');
  header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;';

  const title = document.createElement('h2');
  title.textContent = 'Council';
  title.style.cssText = 'margin:0;font-size:18px;color:#e8c170;';
  header.appendChild(title);

  const closeButton = createGameButton('✕', 'close');
  closeButton.setAttribute('aria-label', 'Close council');
  closeButton.style.fontSize = '18px';
  closeButton.addEventListener('click', () => {
    if (!isPanelActive()) return;
    panelState = 'closed';
    panel.remove();
    callbacks.onClose();
  });
  header.appendChild(closeButton);

  panel.appendChild(header);

  // --- Talk-level pills ---
  const talkLevelBar = document.createElement('div');
  talkLevelBar.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px;';
  const activeLevel = state.settings.councilTalkLevel;

  const buttons: HTMLButtonElement[] = [];
  for (const level of TALK_LEVELS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.talkLevel = level;
    button.textContent = level;
    const isActive = level === activeLevel;
    button.setAttribute('aria-pressed', String(isActive));
    button.style.cssText = `min-height:44px;padding:0 14px;border-radius:999px;border:none;cursor:pointer;font-size:12px;font-weight:bold;text-transform:capitalize;background:${isActive ? '#e8c170' : 'rgba(255,255,255,0.08)'};color:${isActive ? '#1a1a2e' : '#f4f1e8'};`;
    button.addEventListener('click', () => {
      if (!isPanelActive()) return;
      // Immediate visual feedback (don't wait for state-driven re-render)
      for (const b of buttons) {
        const active = b === button;
        b.setAttribute('aria-pressed', String(active));
        b.style.background = active ? '#e8c170' : 'rgba(255,255,255,0.08)';
        b.style.color = active ? '#1a1a2e' : '#f4f1e8';
      }
      callbacks.onTalkLevelChange(level);
    });
    talkLevelBar.appendChild(button);
    buttons.push(button);
  }
  panel.appendChild(talkLevelBar);

  // --- Agenda & Memory data ---
  const agenda = buildCouncilAgenda(state, state.currentPlayer);
  const changes = getAssessmentChangesForViewer(state, state.currentPlayer);
  const memoryEntries = getCouncilMemoryEntries(state, state.currentPlayer);

  // --- Section filter bar ---
  const filterBar = document.createElement('div');
  filterBar.dataset.councilFilters = 'true';
  filterBar.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px;';

  const filterDefs: Array<{ id: CouncilSectionFilter; label: string }> = [
    { id: 'all', label: 'All' },
    { id: 'do-now', label: `Do Now (${agenda.doNow.length})` },
    { id: 'strategy', label: `Strategy (${agenda.soon.length + agenda.toWin.length})` },
    { id: 'memory', label: `Drama & Memory (${agenda.drama.length + memoryEntries.length})` },
  ];

  const sections: HTMLElement[] = [];
  const filterButtons: HTMLButtonElement[] = [];
  let activeFilter: CouncilSectionFilter = 'all';

  const applySectionFilter = (nextFilter: CouncilSectionFilter): void => {
    if (!isPanelActive()) return;
    activeFilter = nextFilter;
    for (const btn of filterButtons) {
      const isActive = btn.dataset.councilFilter === activeFilter;
      btn.setAttribute('aria-pressed', String(isActive));
      btn.style.background = isActive ? '#e8c170' : 'rgba(255,255,255,0.08)';
      btn.style.color = isActive ? '#1a1a2e' : '#f4f1e8';
      btn.style.borderColor = isActive ? '#e8c170' : 'rgba(255,255,255,0.18)';
    }
    for (const sec of sections) {
      const visible = matchesCouncilSectionFilter(sec.dataset.section ?? '', activeFilter);
      sec.hidden = !visible;
      sec.style.display = visible ? '' : 'none';
    }
  };

  for (const def of filterDefs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.councilFilter = def.id;
    btn.textContent = def.label;
    const isActive = def.id === activeFilter;
    btn.setAttribute('aria-pressed', String(isActive));
    btn.style.cssText = `min-height:44px;padding:0 14px;border-radius:999px;border:1px solid ${isActive ? '#e8c170' : 'rgba(255,255,255,0.18)'};cursor:pointer;font-size:12px;font-weight:bold;background:${isActive ? '#e8c170' : 'rgba(255,255,255,0.08)'};color:${isActive ? '#1a1a2e' : '#f4f1e8'};`;
    btn.addEventListener('click', () => applySectionFilter(def.id));
    filterBar.appendChild(btn);
    filterButtons.push(btn);
  }
  panel.appendChild(filterBar);

  const onCardAction = callbacks.onCardAction
    ? (cardId: string, action?: CouncilCardAction) => {
        if (!isPanelActive()) return;
        callbacks.onCardAction?.(cardId, action);
      }
    : undefined;

  // --- Agenda buckets ---
  if (changes.length > 0) sections.push(createSinceLastTurnSection(changes));
  sections.push(createBucket('do-now', 'Do Now', agenda.doNow, requireIndex(BUCKET_COLORS, 'Do Now'), onCardAction));
  sections.push(createBucket('soon', 'Soon', agenda.soon, requireIndex(BUCKET_COLORS, 'Soon'), onCardAction));
  sections.push(createBucket('to-win', 'To Win', agenda.toWin, requireIndex(BUCKET_COLORS, 'To Win'), onCardAction));
  sections.push(createBucket('council-drama', 'Council Drama', agenda.drama, requireIndex(BUCKET_COLORS, 'Council Drama'), onCardAction));

  // --- Memory ---
  sections.push(createMemorySection(
    'memory',
    'Council Memory',
    memoryEntries.filter(entry => entry.kind !== 'advisor-disagreement'),
    state,
  ));
  sections.push(createMemorySection(
    'disagreements',
    'Council Disagreements',
    memoryEntries.filter(entry => entry.kind === 'advisor-disagreement'),
    state,
  ));

  for (const sec of sections) panel.appendChild(sec);

  container.appendChild(panel);
  wasConnected = panel.isConnected;
  return panel;
}
