import type { HallOfFameEntry } from '@/systems/great-general-hall-of-fame';
import type { GrandContestMedalCaseEntry } from '@/systems/grand-contest-presentation';
import { createGameButton } from '@/adapters/ui/ui-kit';
import { createGeneralPortrait } from '@/adapters/ui/general-portrait';
import type { HallOfFamePanelCallbacks } from '@/application/panel-views-port';

const STATUS_WORD: Record<HallOfFameEntry['status'], string> = {
  active: 'Active',
  retired: 'Retired',
  fallen: 'Fallen',
};

function line(text: string, css: string): HTMLDivElement {
  const el = document.createElement('div');
  el.textContent = text;
  el.style.cssText = css;
  return el;
}

function renderCard(entry: HallOfFameEntry): HTMLDetailsElement {
  const card = document.createElement('details');
  card.dataset.hallOfFameEntry = entry.generalDefinitionId;
  card.dataset.hallOfFameStatus = entry.status;
  card.open = entry.status === 'active';
  card.style.cssText = 'margin-bottom:12px;background:rgba(255,255,255,0.06);border-radius:10px;padding:12px;';

  const summary = document.createElement('summary');
  // Keep the native ▸/▾ disclosure marker — it is the cue that a collapsed
  // card can be opened. Only the roster identity lives here; the deed summary
  // and stats are in the expanded body so a 20-General roster stays scannable.
  summary.style.cssText = 'cursor:pointer;font-size:14px;color:#e8c170;padding:6px 0;';
  const eraText = entry.era === null ? '' : ` · Era ${entry.era}`;
  // #889: the crest comes from the view-model's presentation (the one resolver), never re-derived here. A record
  // with no resolvable definition keeps the plain-text row.
  if (entry.presentation) {
    const crest = createGeneralPortrait(entry.presentation, { size: 28, name: entry.name });
    crest.style.marginRight = '8px';
    summary.appendChild(crest);
    summary.appendChild(document.createTextNode(`${entry.name}${eraText} · ${STATUS_WORD[entry.status]}`));
  } else {
    summary.textContent = `${entry.portraitIcon ? entry.portraitIcon + ' ' : ''}${entry.name}${eraText} · ${STATUS_WORD[entry.status]}`;
  }
  card.appendChild(summary);

  if (entry.statLine) card.appendChild(line(entry.statLine, 'font-size:12px;color:#e8c170;margin-top:6px;'));
  if (entry.descriptor) card.appendChild(line(entry.descriptor, 'font-size:11px;opacity:0.75;margin-top:6px;'));
  if (entry.specialtyLine) card.appendChild(line(entry.specialtyLine, 'font-size:11px;color:#f0c674;margin-top:3px;'));

  const timeline = document.createElement('div');
  timeline.style.cssText = 'font-size:12px;margin-top:8px;opacity:0.9;';
  timeline.appendChild(line(entry.bookendStart, 'margin-top:2px;'));
  for (const moment of entry.moments) {
    timeline.appendChild(line(`Turn ${moment.turn} — ${moment.text}`, 'margin-top:2px;'));
  }
  if (entry.bookendEnd) {
    timeline.appendChild(line(entry.bookendEnd, 'margin-top:2px;'));
  } else if (entry.moments.length === 0) {
    timeline.appendChild(line('Still serving — no notable actions recorded yet.', 'margin-top:2px;opacity:0.7;'));
  }
  card.appendChild(timeline);

  const s = entry.stats;
  card.appendChild(line(
    `Battles turned ${s.battlesInfluenced} · Cities captured ${s.citiesCaptured} · Cities defended ${s.uniqueCitiesDefended} · `
    + `Units saved ${s.unitsSaved} · Rally/Seize/Last Stand ${s.rallyUses}/${s.seizeUses}/${s.lastStandUses} · ${s.careerTurns} turns in command`,
    'font-size:11px;opacity:0.8;margin-top:8px;',
  ));

  if (entry.profile) {
    const bio = document.createElement('details');
    bio.style.cssText = 'margin-top:8px;font-size:11px;opacity:0.85;';
    const bioSummary = document.createElement('summary');
    bioSummary.style.cssText = 'cursor:pointer;opacity:0.8;';
    bioSummary.textContent = entry.profile.kind === 'historical' ? `Who was ${entry.name}?` : `About ${entry.name}`;
    bio.appendChild(bioSummary);
    bio.appendChild(line(entry.profile.summary, 'margin-top:4px;'));
    for (const fact of entry.profile.facts) bio.appendChild(line(`• ${fact}`, 'margin-top:3px;'));
    if (entry.profile.context) bio.appendChild(line(entry.profile.context, 'margin-top:4px;opacity:0.7;'));
    if (entry.profile.loreWork) bio.appendChild(line(`From: ${entry.profile.loreWork}`, 'margin-top:4px;opacity:0.6;font-style:italic;'));
    card.appendChild(bio);
  }

  return card;
}

const MEDAL_WORD = { bronze: 'Bronze', silver: 'Silver', gold: 'Gold' } as const;

/** #1693: the viewer's own Grand Contest awards, in the order given (newest first). */
function renderMedalCase(medals: readonly GrandContestMedalCaseEntry[]): HTMLElement {
  const section = document.createElement('section');
  section.style.cssText = 'margin-top:24px;';
  const heading = document.createElement('h3');
  heading.textContent = 'Grand Contests';
  heading.style.cssText = 'font-size:16px;color:#e8c170;margin:0 0 8px;';
  section.appendChild(heading);
  for (const medal of medals) {
    const titles = [medal.medal ? MEDAL_WORD[medal.medal] : null, medal.champion ? 'Champion' : null].filter(Boolean).join(' · ');
    const row = line(`${medal.champion ? '🏆' : '🏅'} ${medal.contestName}, ${medal.editionLabel} — ${titles} (Turn ${medal.turn})`, 'font-size:13px;margin:4px 0;');
    row.dataset.role = 'medal-case-entry';
    section.appendChild(row);
  }
  return section;
}

export function createHallOfFamePanel(
  container: HTMLElement,
  entries: HallOfFameEntry[],
  callbacks: HallOfFamePanelCallbacks,
  medals: readonly GrandContestMedalCaseEntry[] = [],
): HTMLElement {
  container.querySelector('#hall-of-fame-panel')?.remove();
  document.getElementById('hall-of-fame-panel')?.remove();

  const panel = document.createElement('div');
  panel.id = 'hall-of-fame-panel';
  panel.style.cssText = 'position:absolute;inset:0;background:rgba(12,12,24,0.96);z-index:40;padding:16px;overflow:auto;';

  let panelState: 'active' | 'closed' = 'active';
  let wasConnected = false;
  const isPanelActive = (): boolean =>
    panelState === 'active' && (wasConnected ? panel.isConnected : container.contains(panel));
  const closePanel = (): void => {
    if (!isPanelActive()) return;
    panelState = 'closed';
    panel.remove();
    callbacks.onClose();
  };

  const header = document.createElement('div');
  header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;';
  const title = document.createElement('h2');
  title.textContent = 'Hall of Fame';
  title.style.cssText = 'font-size:20px;color:#e8c170;margin:0;';
  header.appendChild(title);
  const closeButton = createGameButton('✕', 'close');
  closeButton.dataset.action = 'close';
  closeButton.setAttribute('aria-label', 'Close panel');
  closeButton.addEventListener('click', closePanel);
  header.appendChild(closeButton);
  panel.appendChild(header);

  panel.appendChild(line('Every Great General who has served your civilization.', 'font-size:13px;opacity:0.8;margin:0 0 12px;'));

  if (entries.length === 0) {
    panel.appendChild(line(
      'No Great Generals have served yet. Earn one by leading your armies to hard-won victories.',
      'text-align:center;opacity:0.75;margin-top:32px;font-size:14px;',
    ));
  } else {
    type HallOfFameFilter = 'all' | HallOfFameEntry['status'];
    const activeCount = entries.filter(e => e.status === 'active').length;
    const retiredCount = entries.filter(e => e.status === 'retired').length;
    const fallenCount = entries.filter(e => e.status === 'fallen').length;

    const filterBar = document.createElement('div');
    filterBar.dataset.hallOfFameFilters = 'true';
    filterBar.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-bottom:14px;';

    const filterDefs: Array<{ id: HallOfFameFilter; label: string }> = [
      { id: 'all', label: `All (${entries.length})` },
      { id: 'active', label: `Active (${activeCount})` },
      { id: 'retired', label: `Retired (${retiredCount})` },
      { id: 'fallen', label: `Fallen (${fallenCount})` },
    ];
    const filterButtons: HTMLButtonElement[] = [];
    const cards: HTMLDetailsElement[] = [];
    let activeFilter: HallOfFameFilter = 'all';

    const emptyFilterEl = document.createElement('div');
    emptyFilterEl.dataset.hallOfFameEmptyFilter = 'true';
    emptyFilterEl.hidden = true;
    emptyFilterEl.style.cssText = 'display:none;flex-direction:column;align-items:flex-start;gap:10px;padding:12px;background:rgba(255,255,255,0.04);border-radius:10px;margin-bottom:12px;';
    emptyFilterEl.appendChild(line('No Great Generals match this filter.', 'font-size:13px;opacity:0.8;'));

    const applyFilter = (next: HallOfFameFilter): void => {
      if (!isPanelActive()) return;
      activeFilter = next;
      for (const btn of filterButtons) {
        const active = btn.dataset.hallOfFameFilter === activeFilter;
        btn.setAttribute('aria-pressed', String(active));
        btn.style.background = active ? '#e8c170' : 'rgba(255,255,255,0.08)';
        btn.style.color = active ? '#1f1a12' : '#f4f1e8';
        btn.style.borderColor = active ? '#e8c170' : 'rgba(255,255,255,0.18)';
      }
      let shown = 0;
      for (const card of cards) {
        const visible = activeFilter === 'all' || card.dataset.hallOfFameStatus === activeFilter;
        card.hidden = !visible;
        card.style.display = visible ? '' : 'none';
        if (visible) shown++;
      }
      emptyFilterEl.hidden = shown > 0;
      emptyFilterEl.style.display = shown > 0 ? 'none' : 'flex';
    };

    const resetBtn = createGameButton('Show all', 'secondary');
    resetBtn.dataset.hallOfFameResetFilter = 'true';
    resetBtn.addEventListener('click', () => applyFilter('all'));
    emptyFilterEl.appendChild(resetBtn);

    for (const def of filterDefs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.hallOfFameFilter = def.id;
      btn.textContent = def.label;
      const active = def.id === activeFilter;
      btn.setAttribute('aria-pressed', String(active));
      btn.style.cssText = `min-height:44px;padding:0 12px;border-radius:999px;border:1px solid ${active ? '#e8c170' : 'rgba(255,255,255,0.18)'};background:${active ? '#e8c170' : 'rgba(255,255,255,0.08)'};color:${active ? '#1f1a12' : '#f4f1e8'};font-size:12px;font-weight:bold;cursor:pointer;`;
      btn.addEventListener('click', () => applyFilter(def.id));
      filterBar.appendChild(btn);
      filterButtons.push(btn);
    }

    panel.appendChild(filterBar);
    panel.appendChild(emptyFilterEl);
    for (const entry of entries) {
      const card = renderCard(entry);
      cards.push(card);
      panel.appendChild(card);
    }
  }
  if (medals.length > 0) panel.appendChild(renderMedalCase(medals));

  container.appendChild(panel);
  wasConnected = panel.isConnected;
  return panel;
}
