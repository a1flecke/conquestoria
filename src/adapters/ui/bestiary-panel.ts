import type { BestiaryEntry } from '@/systems/beast-presentation';
import { trustedSpriteMarkup } from '@/kernel/trusted-markup';
import { NEUTRAL_FACTION_PALETTE } from '@/application/view-models/faction-palette';
import { createGameButton } from '@/adapters/ui/ui-kit';
import type { BestiaryPanelCallbacks } from '@/application/panel-views-port';

const TIER_LABELS: Record<number, string> = {
  1: 'Dangerous', 2: 'Fearsome', 3: 'Terrifying', 4: 'Legendary',
};

export function createBestiaryPanel(
  container: HTMLElement,
  entries: BestiaryEntry[],
  callbacks: BestiaryPanelCallbacks,
): HTMLElement {
  container.querySelector('#bestiary-panel')?.remove();
  document.getElementById('bestiary-panel')?.remove();

  const panel = document.createElement('div');
  panel.id = 'bestiary-panel';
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
  title.textContent = 'Bestiary';
  title.style.cssText = 'font-size:20px;color:#e8c170;margin:0;';
  header.appendChild(title);
  const closeButton = createGameButton('✕', 'close');
  closeButton.dataset.action = 'close';
  closeButton.setAttribute('aria-label', 'Close panel');
  closeButton.addEventListener('click', closePanel);
  header.appendChild(closeButton);
  panel.appendChild(header);

  const intro = document.createElement('p');
  intro.textContent = 'Legendary beasts of this land. Sight them to learn their nature; slay them to claim their hoards.';
  intro.style.cssText = 'font-size:13px;opacity:0.8;margin:0 0 12px;';
  panel.appendChild(intro);

  const cards: HTMLElement[] = [];
  let emptyFilterEl: HTMLElement | null = null;

  if (entries.length > 0) {
    type BestiaryFilter = 'all' | BestiaryEntry['status'];
    const sightedCount = entries.filter(e => e.status === 'sighted').length;
    const slainCount = entries.filter(e => e.status === 'slain').length;
    const unknownCount = entries.filter(e => e.status === 'unknown').length;

    const filterBar = document.createElement('div');
    filterBar.dataset.bestiaryFilters = 'true';
    filterBar.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-bottom:14px;';

    const filterDefs: Array<{ id: BestiaryFilter; label: string }> = [
      { id: 'all', label: `All (${entries.length})` },
      { id: 'sighted', label: `Sighted (${sightedCount})` },
      { id: 'slain', label: `Slain (${slainCount})` },
      { id: 'unknown', label: `Unknown (${unknownCount})` },
    ];
    const filterButtons: HTMLButtonElement[] = [];
    let activeFilter: BestiaryFilter = 'all';

    const applyFilter = (next: BestiaryFilter): void => {
      if (!isPanelActive()) return;
      activeFilter = next;
      for (const btn of filterButtons) {
        const active = btn.dataset.bestiaryFilter === activeFilter;
        btn.setAttribute('aria-pressed', String(active));
        btn.style.background = active ? '#e8c170' : 'rgba(255,255,255,0.08)';
        btn.style.color = active ? '#1f1a12' : '#f4f1e8';
        btn.style.borderColor = active ? '#e8c170' : 'rgba(255,255,255,0.18)';
      }
      let shown = 0;
      for (const card of cards) {
        const visible = activeFilter === 'all' || card.dataset.bestiaryStatus === activeFilter;
        card.hidden = !visible;
        card.style.display = visible ? 'flex' : 'none';
        if (visible) shown++;
      }
      if (emptyFilterEl) {
        emptyFilterEl.hidden = shown > 0;
        emptyFilterEl.style.display = shown > 0 ? 'none' : 'flex';
      }
    };

    for (const def of filterDefs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.bestiaryFilter = def.id;
      btn.textContent = def.label;
      const active = def.id === activeFilter;
      btn.setAttribute('aria-pressed', String(active));
      btn.style.cssText = `min-height:44px;padding:0 12px;border-radius:999px;border:1px solid ${active ? '#e8c170' : 'rgba(255,255,255,0.18)'};background:${active ? '#e8c170' : 'rgba(255,255,255,0.08)'};color:${active ? '#1f1a12' : '#f4f1e8'};font-size:12px;font-weight:bold;cursor:pointer;`;
      btn.addEventListener('click', () => applyFilter(def.id));
      filterBar.appendChild(btn);
      filterButtons.push(btn);
    }
    panel.appendChild(filterBar);

    emptyFilterEl = document.createElement('div');
    emptyFilterEl.dataset.bestiaryEmptyFilter = 'true';
    emptyFilterEl.hidden = true;
    emptyFilterEl.style.cssText = 'display:none;flex-direction:column;align-items:flex-start;gap:10px;padding:12px;background:rgba(255,255,255,0.04);border-radius:10px;margin-bottom:12px;';
    const emptyMsg = document.createElement('div');
    emptyMsg.textContent = 'No beasts match this filter.';
    emptyMsg.style.cssText = 'font-size:13px;opacity:0.8;';
    emptyFilterEl.appendChild(emptyMsg);
    const resetBtn = createGameButton('Show all', 'secondary');
    resetBtn.dataset.bestiaryResetFilter = 'true';
    resetBtn.addEventListener('click', () => applyFilter('all'));
    emptyFilterEl.appendChild(resetBtn);
    panel.appendChild(emptyFilterEl);
  }

  for (const entry of entries) {
    const card = document.createElement('section');
    card.dataset.bestiaryEntry = entry.lairId;
    card.dataset.bestiaryStatus = entry.status;
    card.style.cssText = 'display:flex;gap:12px;align-items:center;margin-bottom:12px;background:rgba(255,255,255,0.06);border-radius:10px;padding:12px;';

    const art = document.createElement('div');
    art.style.cssText = 'width:72px;height:72px;flex:none;display:flex;align-items:center;justify-content:center;overflow:hidden;';
    if (entry.status === 'unknown') {
      art.textContent = '❓';
      art.style.fontSize = '40px';
    } else if (entry.unitType) {
      const holder = document.createElement('div');
      holder.style.cssText = 'width:72px;height:72px;overflow:hidden;';
      // Sprite SVGs are module-authored (`SpriteMarkup`), never game or player text.
      holder.innerHTML = trustedSpriteMarkup(callbacks.art.unitSvg(entry.unitType, NEUTRAL_FACTION_PALETTE) ?? '');
      const svg = holder.querySelector('svg');
      svg?.setAttribute('width', '100%');
      svg?.setAttribute('height', '100%');
      art.appendChild(holder);
    }
    card.appendChild(art);

    const body = document.createElement('div');
    if (entry.status === 'unknown') {
      const label = document.createElement('div');
      label.textContent = 'Unknown Beast';
      label.style.cssText = 'font-size:15px;color:#e8c170;';
      body.appendChild(label);
      const hint = document.createElement('div');
      hint.textContent = entry.hint;
      hint.style.cssText = 'font-size:12px;opacity:0.75;font-style:italic;';
      body.appendChild(hint);
    } else {
      const label = document.createElement('div');
      label.textContent = entry.name ?? '';
      label.style.cssText = 'font-size:15px;color:#e8c170;';
      body.appendChild(label);
      const statusLine = document.createElement('div');
      if (entry.status === 'slain') {
        const slayer = entry.slainBy ? callbacks.slayerNameFor(entry.slainBy) : '';
        statusLine.textContent = `Slain — by ${slayer || 'an unknown power'}, turn ${entry.slainTurn ?? '?'}`;
        statusLine.style.cssText = 'font-size:12px;color:#9ad17b;';
      } else {
        const growthPart = entry.lairGrowth ? ` · Grown +${entry.lairGrowth}` : '';
        const rangePart = entry.territoryRange !== undefined ? ` · Range ${entry.territoryRange}` : '';
        statusLine.textContent = `Sighted · ${TIER_LABELS[entry.tier ?? 1]}${growthPart}${rangePart}`;
        statusLine.style.cssText = 'font-size:12px;color:#d1a35a;';
      }
      body.appendChild(statusLine);
      const hint = document.createElement('div');
      hint.textContent = entry.hint;
      hint.style.cssText = 'font-size:12px;opacity:0.75;font-style:italic;';
      body.appendChild(hint);
    }
    card.appendChild(body);
    cards.push(card);
    panel.appendChild(card);
  }

  if (entries.length === 0) {
    const empty = document.createElement('p');
    empty.textContent = 'No legendary beasts dwell in this land.';
    empty.style.cssText = 'font-size:13px;opacity:0.7;';
    panel.appendChild(empty);
  }

  container.appendChild(panel);
  wasConnected = panel.isConnected;
  return panel;
}
