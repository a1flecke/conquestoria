import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom

import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHallOfFamePanel } from '@/adapters/ui/hall-of-fame-panel';
import type { HallOfFameEntry } from '@/domain/generals/great-general-hall-of-fame.view';
import { GENERAL_DEFINITIONS } from '@/domain/generals/great-general.catalog';
import { getGeneralPresentation } from '@/domain/generals/great-general.view';

function makeEntry(over: Partial<HallOfFameEntry> = {}): HallOfFameEntry {
  return {
    generalDefinitionId: 'gen_caesar',
    name: 'Julius Caesar',
    portraitIcon: '🦅',
    era: 2,
    descriptor: 'Dictator of Rome.',
    status: 'fallen',
    stats: {
      generalDefinitionId: 'gen_caesar', spawnedTurn: 4, lastActiveTurn: 20, status: 'fallen',
      careerTurns: 16, battlesInfluenced: 3, citiesCaptured: 2, uniqueCitiesDefended: 1,
      cityDefenseActions: 4, unitsSaved: 2, rallyUses: 1, seizeUses: 0, lastStandUses: 1, finalCommandUsed: true,
    },
    statLine: '2 cities captured, 1 city defended, 2 units saved, 3 battles influenced.',
    specialtyLine: 'Vanguard — presses the attack, weaker on defence',
    profile: { kind: 'historical', summary: 'A Roman general and statesman.', facts: ['Crossed the Rubicon.'], context: 'Late Republic.' },
    bookendStart: 'Turn 4 — took command',
    bookendEnd: 'Turn 20 — fell in battle',
    moments: [
      { turn: 10, text: 'captured Thebes' },
      { turn: 14, text: 'defended Memphis' },
      { turn: 20, text: 'gave their final command' },
    ],
    ...over,
  };
}

describe('hall of fame panel', () => {
  let container: HTMLElement;
  beforeEach(() => {
    document.body.innerHTML = '';
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  it('renders one <details> card per entry with no truncation', () => {
    const entries = [makeEntry({ generalDefinitionId: 'a', name: 'A' }), makeEntry({ generalDefinitionId: 'b', name: 'B' }), makeEntry({ generalDefinitionId: 'c', name: 'C' })];
    createHallOfFamePanel(container, entries, { onClose: () => {} });
    expect(container.querySelectorAll('[data-hall-of-fame-entry]')).toHaveLength(3);
  });

  it('keeps the collapsed summary to identity only (icon, name, era, status) — deed summary is in the body', () => {
    createHallOfFamePanel(container, [makeEntry()], { onClose: () => {} });
    const summary = container.querySelector('[data-hall-of-fame-entry] summary')!;
    expect(summary.textContent).toBe('🦅 Julius Caesar · Era 2 · Fallen');
    // the stat line still appears, but in the card body (visible once expanded), not the summary
    expect(summary.textContent).not.toContain('2 cities captured');
    const card = container.querySelector('[data-hall-of-fame-entry]')!;
    expect(card.textContent).toContain('2 cities captured, 1 city defended, 2 units saved, 3 battles influenced.');
  });

  it('keeps the native disclosure marker so a collapsed card reads as expandable', () => {
    createHallOfFamePanel(container, [makeEntry({ status: 'retired' })], { onClose: () => {} });
    const summary = container.querySelector<HTMLElement>('[data-hall-of-fame-entry] summary')!;
    expect(summary.style.listStyle).toBe('');
    expect(summary.style.cssText).not.toContain('list-style');
  });

  it('opens the active General card and leaves an ended one collapsed', () => {
    const [active, ended] = [makeEntry({ generalDefinitionId: 'x', status: 'active', bookendEnd: undefined }), makeEntry({ generalDefinitionId: 'y', status: 'retired' })];
    createHallOfFamePanel(container, [active, ended], { onClose: () => {} });
    const cards = container.querySelectorAll<HTMLDetailsElement>('[data-hall-of-fame-entry]');
    expect(fixtureValue(cards[0]).open).toBe(true);
    expect(fixtureValue(cards[1]).open).toBe(false);
  });

  it('shows no dangling separator for a General with no recorded deeds (any status)', () => {
    createHallOfFamePanel(container, [makeEntry({ status: 'retired', statLine: '', profile: undefined })], { onClose: () => {} });
    const summary = container.querySelector('[data-hall-of-fame-entry] summary')!;
    expect(summary.textContent).toBe('🦅 Julius Caesar · Era 2 · Retired');
    expect(summary.textContent).not.toContain('yet');
    expect(summary.textContent).not.toMatch(/[—-]\s*$/);
  });

  it('renders the timeline chronologically between the two bookends', () => {
    createHallOfFamePanel(container, [makeEntry()], { onClose: () => {} });
    const body = container.querySelector('[data-hall-of-fame-entry]')!.textContent!;
    const iStart = body.indexOf('Turn 4 — took command');
    const iT10 = body.indexOf('Turn 10 — captured Thebes');
    const iT14 = body.indexOf('Turn 14 — defended Memphis');
    const iEnd = body.indexOf('Turn 20 — fell in battle');
    expect(iStart).toBeGreaterThanOrEqual(0);
    expect(iStart).toBeLessThan(iT10);
    expect(iT10).toBeLessThan(iT14);
    expect(iT14).toBeLessThan(iEnd);
  });

  it('renders every stat number including zeros and uses uniqueCitiesDefended', () => {
    createHallOfFamePanel(container, [makeEntry()], { onClose: () => {} });
    const text = container.querySelector('[data-hall-of-fame-entry]')!.textContent!;
    expect(text).toContain('Cities defended 1');   // uniqueCitiesDefended, not cityDefenseActions (4)
    expect(text).toContain('Seize');               // the Rally/Seize/Last Stand triplet label
    expect(text).toContain('1/0/1');               // seizeUses is 0 and must still be shown
  });

  it('shows the empty-state message and no cards for an empty roster', () => {
    createHallOfFamePanel(container, [], { onClose: () => {} });
    expect(container.querySelectorAll('[data-hall-of-fame-entry]')).toHaveLength(0);
    expect(container.textContent).toContain('No Great Generals have served yet');
  });

  it('close button removes the panel and calls onClose; a second call replaces rather than duplicates', () => {
    let closed = 0;
    createHallOfFamePanel(container, [makeEntry()], { onClose: () => { closed += 1; } });
    createHallOfFamePanel(container, [makeEntry()], { onClose: () => { closed += 1; } });
    expect(container.querySelectorAll('#hall-of-fame-panel')).toHaveLength(1);
    container.querySelector<HTMLButtonElement>('#hall-of-fame-panel [data-action="close"]')!.click();
    expect(container.querySelector('#hall-of-fame-panel')).toBeNull();
    expect(closed).toBe(1);
  });

  it('renders a name containing markup as literal text', () => {
    createHallOfFamePanel(container, [makeEntry({ name: '<b>Nero</b>' })], { onClose: () => {} });
    expect(container.querySelector('#hall-of-fame-panel b')).toBeNull();
    expect(container.textContent).toContain('<b>Nero</b>');
  });

  it('the panel module imports no GameState', () => {
    const src = readFileSync('src/adapters/ui/hall-of-fame-panel.ts', 'utf8');
    expect(src).not.toMatch(/\bGameState\b/);
  });

  it('#889: draws the crest from the view-model, and keeps the plain-text row for a record with no presentation', () => {
    const caesar = GENERAL_DEFINITIONS.find(g => g.id === 'gen_caesar')!;
    createHallOfFamePanel(container, [makeEntry({ presentation: getGeneralPresentation(caesar) })], { onClose: () => {} });
    const summary = container.querySelector('[data-hall-of-fame-entry] summary')!;
    expect(summary.querySelector('[data-general-portrait="gen_caesar"]')).not.toBeNull();
    expect(summary.textContent).toBe('Julius Caesar · Era 2 · Fallen');

    container.innerHTML = '';
    createHallOfFamePanel(container, [makeEntry({ presentation: undefined })], { onClose: () => {} });
    const plain = container.querySelector('[data-hall-of-fame-entry] summary')!;
    expect(plain.querySelector('[data-general-portrait]')).toBeNull();
    expect(plain.textContent).toBe('🦅 Julius Caesar · Era 2 · Fallen');
  });

  it('#1932: filters Great Generals by status with 44px controls, live counts, and Show all recovery', () => {
    createHallOfFamePanel(
      container,
      [
        makeEntry({ generalDefinitionId: 'gen_a', name: 'Scipio', status: 'active' }),
        makeEntry({ generalDefinitionId: 'gen_b', name: 'Caesar', status: 'fallen' }),
      ],
      { onClose: () => {} },
    );

    const filterBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-hall-of-fame-filter]'));
    expect(filterBtns.map(b => b.dataset.hallOfFameFilter)).toEqual(['all', 'active', 'retired', 'fallen']);
    expect(filterBtns.map(b => b.textContent)).toEqual(['All (2)', 'Active (1)', 'Retired (0)', 'Fallen (1)']);
    for (const btn of filterBtns) {
      expect(btn.type).toBe('button');
      expect(btn.style.minHeight).toBe('44px');
    }

    const visibleIds = () =>
      Array.from(container.querySelectorAll<HTMLElement>('[data-hall-of-fame-entry]'))
        .filter(el => !el.hidden)
        .map(el => el.dataset.hallOfFameEntry);

    expect(filterBtns[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(visibleIds()).toEqual(['gen_a', 'gen_b']);

    // Filter to Active
    filterBtns[1]!.click();
    expect(filterBtns[1]!.getAttribute('aria-pressed')).toBe('true');
    expect(visibleIds()).toEqual(['gen_a']);

    // Filter to Retired (0 matches) -> empty state with 44px Show all
    filterBtns[2]!.click();
    expect(visibleIds()).toEqual([]);
    const emptyEl = container.querySelector<HTMLElement>('[data-hall-of-fame-empty-filter="true"]')!;
    expect(emptyEl.hidden).toBe(false);
    const resetBtn = container.querySelector<HTMLButtonElement>('[data-hall-of-fame-reset-filter="true"]')!;
    expect(resetBtn.style.minHeight).toBe('44px');
    resetBtn.click();
    expect(filterBtns[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(visibleIds()).toEqual(['gen_a', 'gen_b']);
  });

  describe('Grand Contests medal case (#1693)', () => {
    const medals = [
      { contestName: 'World Harvest Fair', editionLabel: '1st edition', medal: 'silver' as const, champion: false, turn: 140 },
      { contestName: 'Grand Exhibition', editionLabel: '2nd edition', medal: 'gold' as const, champion: true, turn: 120 },
    ];

    it("medal case lists the viewer's awards in the order given (newest first), champion marked", () => {
      createHallOfFamePanel(container, [], { onClose: () => {} }, medals);
      const rows = [...container.querySelectorAll('[data-role="medal-case-entry"]')].map(r => r.textContent);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toContain('World Harvest Fair');
      expect(rows[0]).toContain('Silver');
      expect(rows[0]).toContain('Turn 140');
      expect(rows[1]).toContain('Grand Exhibition');
      expect(rows[1]).toContain('Champion');
      expect(container.textContent).toContain('Grand Contests');
    });

    it('no medal case section without awards', () => {
      createHallOfFamePanel(container, [makeEntry()], { onClose: () => {} });
      expect(container.textContent).not.toContain('Grand Contests');
    });

    it('a civilization with medals and no Generals sees its medals, not a dead end', () => {
      createHallOfFamePanel(container, [], { onClose: () => {} }, medals);
      expect(container.querySelectorAll('[data-role="medal-case-entry"]')).toHaveLength(2);
      expect(container.textContent).toContain('No Great Generals have served yet.');
    });
  });

  it('ignores repeated or detached close and filter clicks and deduplicates across containers', () => {
    let firstClosed = 0;
    const firstPanel = createHallOfFamePanel(container, [makeEntry({ status: 'active' }), makeEntry({ generalDefinitionId: 'gen_b', status: 'fallen' })], { onClose: () => { firstClosed++; } });
    const firstClose = firstPanel.querySelector<HTMLButtonElement>('[data-action="close"]')!;
    const firstFilter = firstPanel.querySelector<HTMLButtonElement>('[data-hall-of-fame-filter="fallen"]')!;

    const secondContainer = document.createElement('div');
    document.body.appendChild(secondContainer);
    let secondClosed = 0;
    const secondPanel = createHallOfFamePanel(secondContainer, [makeEntry({ status: 'active' })], { onClose: () => { secondClosed++; } });

    expect(document.querySelectorAll('#hall-of-fame-panel')).toHaveLength(1);
    firstClose.click();
    firstFilter.click();
    expect(firstClosed).toBe(0);
    expect(firstFilter.getAttribute('aria-pressed')).toBe('false');

    const secondClose = secondPanel.querySelector<HTMLButtonElement>('[data-action="close"]')!;
    secondClose.click();
    secondClose.click();
    expect(secondClosed).toBe(1);
  });
});
