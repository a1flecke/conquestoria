// @vitest-environment jsdom

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createBestiaryPanel } from '@/adapters/ui/bestiary-panel';
import { showBeastSlayCeremony } from '@/adapters/ui/beast-slay-ceremony';
import { spriteArt } from '../../helpers/sprite-art';
import type { BestiaryEntry } from '@/systems/beast-presentation';

const unknownEntry: BestiaryEntry = {
  lairId: 'lair-giant_boar', status: 'unknown',
  hint: 'Trees splinter and the ground is churned in the deep woods. Something heavy lives there.',
};
const sightedEntry: BestiaryEntry = {
  ...unknownEntry, status: 'sighted', name: 'Giant Boar', unitType: 'beast_boar', tier: 1,
  sightingFlavor: 'Your scouts lay eyes on the Giant Boar — a beast of legend!',
};
const slainEntry: BestiaryEntry = {
  ...sightedEntry, status: 'slain', slainBy: 'player', slainTurn: 22,
};

describe('bestiary panel', () => {
  let container: HTMLElement;
  beforeEach(() => {
    document.body.innerHTML = '';
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  it('renders unknown entries with hint only — never the name (negative privacy test)', () => {
    createBestiaryPanel(container, [unknownEntry], { onClose: () => {}, slayerNameFor: () => '', art: spriteArt });
    const panel = container.querySelector('#bestiary-panel')!;
    expect(panel.textContent).toContain('Something heavy lives there');
    expect(panel.textContent).not.toContain('Giant Boar');
    expect(panel.textContent).not.toContain('forest'); // habitat must not leak via labels
  });

  it('renders sighted entries with name and tier', () => {
    createBestiaryPanel(container, [sightedEntry], { onClose: () => {}, slayerNameFor: () => '', art: spriteArt });
    const panel = container.querySelector('#bestiary-panel')!;
    expect(panel.textContent).toContain('Giant Boar');
    expect(panel.textContent).toContain('Sighted');
  });

  it('contains discovered beast art inside its fixed 72px slot', () => {
    createBestiaryPanel(container, [{ ...sightedEntry, unitType: 'beast_sea_serpent' }], { onClose: () => {}, slayerNameFor: () => '', art: spriteArt });

    const art = container.querySelector('[data-bestiary-entry] > div') as HTMLElement;
    const holder = art.firstElementChild as HTMLElement;
    const svg = holder.querySelector('svg') as SVGElement;
    expect(art.style.overflow).toBe('hidden');
    expect(holder.style.width).toBe('72px');
    expect(svg.getAttribute('width')).toBe('100%');
    expect(svg.getAttribute('height')).toBe('100%');
  });

  it('renders slain entries with slayer credit and turn', () => {
    createBestiaryPanel(container, [slainEntry], { onClose: () => {}, slayerNameFor: () => 'Rome', art: spriteArt });
    const panel = container.querySelector('#bestiary-panel')!;
    expect(panel.textContent).toContain('Slain');
    expect(panel.textContent).toContain('Rome');
    expect(panel.textContent).toContain('22');
  });

  it('close button removes the panel; reopening never duplicates', () => {
    let closed = 0;
    createBestiaryPanel(container, [unknownEntry], { onClose: () => { closed++; }, slayerNameFor: () => '', art: spriteArt });
    createBestiaryPanel(container, [unknownEntry], { onClose: () => { closed++; }, slayerNameFor: () => '', art: spriteArt });
    expect(container.querySelectorAll('#bestiary-panel')).toHaveLength(1);
    (container.querySelector('#bestiary-panel button[data-action="close"]') as HTMLButtonElement).click();
    expect(container.querySelector('#bestiary-panel')).toBeNull();
    expect(closed).toBe(1);
  });

  it('lists every provided entry (catalog completeness)', () => {
    createBestiaryPanel(container, [unknownEntry, sightedEntry], { onClose: () => {}, slayerNameFor: () => '', art: spriteArt });
    expect(container.querySelectorAll('#bestiary-panel [data-bestiary-entry]')).toHaveLength(2);
  });

  it('#1932: filters bestiary entries by status with 44px controls, live counts, and Show all recovery', () => {
    createBestiaryPanel(
      container,
      [
        { ...unknownEntry, lairId: 'lair-1' },
        { ...sightedEntry, lairId: 'lair-2' },
      ],
      { onClose: () => {}, slayerNameFor: () => 'Rome', art: spriteArt },
    );

    const filterBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-bestiary-filter]'));
    expect(filterBtns.map(b => b.dataset.bestiaryFilter)).toEqual(['all', 'sighted', 'slain', 'unknown']);
    expect(filterBtns.map(b => b.textContent)).toEqual(['All (2)', 'Sighted (1)', 'Slain (0)', 'Unknown (1)']);
    for (const btn of filterBtns) {
      expect(btn.type).toBe('button');
      expect(btn.style.minHeight).toBe('44px');
    }

    const visibleIds = () =>
      Array.from(container.querySelectorAll<HTMLElement>('[data-bestiary-entry]'))
        .filter(el => !el.hidden)
        .map(el => el.dataset.bestiaryEntry);

    expect(filterBtns[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(visibleIds()).toEqual(['lair-1', 'lair-2']);

    // Filter to Sighted
    filterBtns[1]!.click();
    expect(filterBtns[1]!.getAttribute('aria-pressed')).toBe('true');
    expect(visibleIds()).toEqual(['lair-2']);

    // Filter to Slain (0 matches) -> empty state with 44px Show all
    filterBtns[2]!.click();
    expect(visibleIds()).toEqual([]);
    const emptyEl = container.querySelector<HTMLElement>('[data-bestiary-empty-filter="true"]')!;
    expect(emptyEl.hidden).toBe(false);
    const resetBtn = container.querySelector<HTMLButtonElement>('[data-bestiary-reset-filter="true"]')!;
    expect(resetBtn.style.minHeight).toBe('44px');
    resetBtn.click();
    expect(filterBtns[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(visibleIds()).toEqual(['lair-1', 'lair-2']);
  });

  it('ignores repeated or detached close and filter clicks and deduplicates across containers', () => {
    const onCloseFirst = vi.fn();
    const firstPanel = createBestiaryPanel(container, [unknownEntry, sightedEntry], { onClose: onCloseFirst, slayerNameFor: () => '', art: spriteArt });
    const firstClose = firstPanel.querySelector<HTMLButtonElement>('[data-action="close"]')!;
    const firstFilter = firstPanel.querySelector<HTMLButtonElement>('[data-bestiary-filter="sighted"]')!;

    const secondContainer = document.createElement('div');
    document.body.appendChild(secondContainer);
    const onCloseSecond = vi.fn();
    const secondPanel = createBestiaryPanel(secondContainer, [unknownEntry, sightedEntry], { onClose: onCloseSecond, slayerNameFor: () => '', art: spriteArt });

    expect(document.querySelectorAll('#bestiary-panel')).toHaveLength(1);
    firstClose.click();
    firstFilter.click();
    expect(onCloseFirst).not.toHaveBeenCalled();
    expect(firstFilter.getAttribute('aria-pressed')).toBe('false');

    const secondClose = secondPanel.querySelector<HTMLButtonElement>('[data-action="close"]')!;
    secondClose.click();
    secondClose.click();
    expect(onCloseSecond).toHaveBeenCalledTimes(1);
  });

  it('renders lairGrowth and territoryRange on sighted cards without showing them on unknown cards (#2333 F11)', () => {
    const container = document.createElement('div');
    createBestiaryPanel(container, [
      {
        lairId: 'lair-boar',
        status: 'sighted',
        hint: 'Tusks in the brush.',
        name: 'Giant Boar',
        unitType: 'beast_boar',
        tier: 1,
        lairGrowth: 4,
        territoryRange: 5,
      },
      {
        lairId: 'lair-dragon',
        status: 'unknown',
        hint: 'Smoke over the peaks.',
      },
    ], {
      art: spriteArt,
      slayerNameFor: id => id,
      onClose: vi.fn(),
    });

    const boarCard = container.querySelector('[data-bestiary-entry="lair-boar"]')!;
    expect(boarCard.textContent).toContain('Sighted · Dangerous · Grown +4 · Range 5');
    const dragonCard = container.querySelector('[data-bestiary-entry="lair-dragon"]')!;
    expect(dragonCard.textContent).not.toContain('Grown');
    expect(dragonCard.textContent).not.toContain('Range');
  });
});

describe('showBeastSlayCeremony lifecycle', () => {
  let container: HTMLElement;
  beforeEach(() => {
    document.body.innerHTML = '';
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  function show(onContinue = vi.fn()) {
    const overlay = showBeastSlayCeremony(container, {
      beastName: 'Ancient Dragon',
      unitType: 'beast_dragon',
      slayerName: 'Rome',
      rewardLines: ['+50 Gold'],
      art: spriteArt,
      onContinue,
    });
    return { overlay, onContinue };
  }

  it('calls onContinue at most once across click and Escape/Enter keydown', () => {
    const { overlay, onContinue } = show();

    const button = overlay.querySelector('button')!;
    button.click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(document.getElementById('beast-slay-ceremony')).toBeNull();
  });

  it('cleans up the prior ceremony keydown listener when a replacement ceremony opens', () => {
    const first = show();
    const second = show();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    expect(first.onContinue).not.toHaveBeenCalled();
    expect(second.onContinue).toHaveBeenCalledTimes(1);
  });

  it('self-cleans up without calling onContinue when externally removed from the DOM', () => {
    const { overlay, onContinue } = show();
    const button = overlay.querySelector('button')!;

    overlay.remove();
    button.click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    expect(onContinue).not.toHaveBeenCalled();
  });
});
