/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCivSelectPanel } from '@/adapters/ui/civ-select';
import { getPlayableCivDefinitions } from '@/domain/civs/civ-registry.queries';
import type { CustomCivDefinition } from '@/core/types';

const customCiv: CustomCivDefinition = {
  id: 'custom-sunfolk',
  name: 'Sunfolk',
  color: '#d9a441',
  leaderName: 'Aurelia',
  cityNames: ['Solara', 'Embergate', 'Sunspire', 'Goldmere', 'Dawnwatch', 'Auric'],
  primaryTrait: 'scholarly',
  temperamentTraits: ['diplomatic', 'trader'],
};

describe('civ-select', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('marks the chosen civ card as selected and exposes a back action', () => {
    const onCancel = vi.fn();
    const panel = createCivSelectPanel(document.body, {
      onSelect: () => {},
      onCancel,
    }, {
      civDefinitions: getPlayableCivDefinitions({ customCivilizations: [customCiv] }),
      headerText: 'Choose your civilization',
      primaryActionText: 'Confirm Civilization',
    });

    const card = Array.from(panel.querySelectorAll('.civ-card'))
      .find(node => node.textContent?.includes('Sunfolk')) as HTMLElement;
    card.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(card.dataset.selected).toBe('true');
    expect((panel.querySelector('#civ-start') as HTMLButtonElement).textContent).toBe('Confirm Civilization');
    (panel.querySelector('[data-action="cancel-civ-select"]') as HTMLButtonElement).click();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('renders saved custom civs in the real civ picker and allows selecting them', () => {
    const onSelect = vi.fn();
    const panel = createCivSelectPanel(document.body, { onSelect }, {
      civDefinitions: getPlayableCivDefinitions({
        customCivilizations: [customCiv],
      }),
    });

    expect(panel.textContent).toContain('Sunfolk');
    const card = Array.from(panel.querySelectorAll('.civ-card')).find(node => node.textContent?.includes('Sunfolk'));
    expect(card).toBeTruthy();
    card?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    (panel.querySelector('#civ-start') as HTMLButtonElement).click();
    expect(onSelect).toHaveBeenCalledWith('custom-sunfolk');
  });

  it('renders custom civ names with DOM nodes instead of trusting markup', () => {
    const panel = createCivSelectPanel(document.body, { onSelect: () => {} }, {
      civDefinitions: getPlayableCivDefinitions({
        customCivilizations: [{ ...customCiv, name: '<img src=x onerror=alert(1)>' }],
      }),
    });

    expect(panel.querySelector('img')).toBeNull();
    expect(panel.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('offers a create-custom-civ action from the real civ picker', () => {
    const onCreateCustomCiv = vi.fn();
    const panel = createCivSelectPanel(document.body, {
      onSelect: () => {},
      onCreateCustomCiv,
    }, {
      civDefinitions: getPlayableCivDefinitions({}),
    });

    (panel.querySelector('[data-action="create-custom-civ"]') as HTMLButtonElement).click();
    expect(onCreateCustomCiv).toHaveBeenCalledTimes(1);
  });

  it('keeps the full civ catalog reachable and presents the refreshed action labels', () => {
    const civDefinitions = getPlayableCivDefinitions({ customCivilizations: [customCiv] });
    const panel = createCivSelectPanel(document.body, {
      onSelect: () => {},
      onCreateCustomCiv: () => {},
      onCancel: () => {},
    }, {
      civDefinitions,
      primaryActionText: 'Confirm Civilization',
    });

    expect(panel.querySelectorAll('.civ-card').length).toBe(civDefinitions.length);
    expect(panel.textContent).toContain('Surprise Me');
    expect(panel.textContent).toContain('Create Custom Civilization');
    expect(panel.textContent).toContain('Confirm Civilization');
  });
});

describe('civ-select keyboard contract (#1459)', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('civilization cards are real buttons, so they can be focused and chosen with Enter or Space', () => {
    const panel = createCivSelectPanel(document.body, { onSelect: () => {}, onCancel: () => {} }, {
      civDefinitions: getPlayableCivDefinitions({ customCivilizations: [] }),
    });
    const cards = Array.from(panel.querySelectorAll('.civ-card'));
    expect(cards.length).toBeGreaterThan(3);
    for (const card of cards) {
      expect(card.tagName).toBe('BUTTON');
      expect(card.getAttribute('aria-pressed')).toBe('false');
    }
    // No clickable-but-unfocusable element is left in the picker.
    expect(panel.querySelectorAll('div[style*="cursor: pointer"], div[style*="cursor:pointer"]').length).toBe(0);
  });

  it('exposes the chosen card as pressed and moves the state with the choice', () => {
    const panel = createCivSelectPanel(document.body, { onSelect: () => {} }, {
      civDefinitions: getPlayableCivDefinitions({ customCivilizations: [] }),
    });
    const [first, second] = Array.from(panel.querySelectorAll<HTMLButtonElement>('.civ-card'));
    first!.click();
    expect(first!.getAttribute('aria-pressed')).toBe('true');
    second!.click();
    expect(first!.getAttribute('aria-pressed')).toBe('false');
    expect(second!.getAttribute('aria-pressed')).toBe('true');
  });

  it('disabled civilizations leave the tab order', () => {
    const defs = getPlayableCivDefinitions({ customCivilizations: [] });
    const taken = defs[0]!.id;
    const panel = createCivSelectPanel(document.body, { onSelect: () => {} }, { civDefinitions: defs, disabledCivs: [taken] });
    expect(panel.querySelector<HTMLButtonElement>(`.civ-card[data-civ-id="${taken}"]`)!.disabled).toBe(true);
    // Focus starts on the first card that can actually be chosen.
    const initial = panel.querySelector<HTMLButtonElement>('[data-modal-initial-focus]')!;
    expect(initial.classList.contains('civ-card')).toBe(true);
    expect(initial.dataset.civId).not.toBe(taken);
  });

  it('Escape is Back only when there is somewhere to go back to', () => {
    const withBack = createCivSelectPanel(document.body, { onSelect: () => {}, onCancel: () => {} });
    expect(withBack.querySelector('[data-modal-cancel]')?.textContent).toBe('Back');
    document.body.innerHTML = '';
    const required = createCivSelectPanel(document.body, { onSelect: () => {} });
    expect(required.querySelector('[data-modal-cancel]')).toBeNull();
    expect(required.hasAttribute('data-modal')).toBe(true);
  });

  it('filters civilizations live by name or bonus with a 44px search input and clear recovery (#1932)', () => {
    const civDefinitions = getPlayableCivDefinitions({ customCivilizations: [customCiv] });
    const panel = createCivSelectPanel(document.body, { onSelect: () => {} }, { civDefinitions });

    const search = panel.querySelector<HTMLInputElement>('[data-civ-search="true"]')!;
    expect(search).not.toBeNull();
    expect(search.style.minHeight).toBe('44px');
    expect(search.getAttribute('aria-label')).toBe('Search civilizations');

    const visibleCards = () => Array.from(panel.querySelectorAll<HTMLElement>('.civ-card')).filter(c => !c.hidden);
    expect(visibleCards().length).toBe(civDefinitions.length);

    search.value = 'sunfolk';
    search.dispatchEvent(new Event('input'));
    expect(visibleCards()).toHaveLength(1);
    expect(visibleCards()[0]!.dataset.civId).toBe('custom-sunfolk');
    expect(panel.querySelector('[data-civ-search-count="true"]')?.textContent).toBe(`Showing 1 of ${civDefinitions.length}`);
    expect((panel.querySelector('[data-civ-empty="true"]') as HTMLElement).hidden).toBe(true);

    search.value = 'zzz-no-such-civ';
    search.dispatchEvent(new Event('input'));
    expect(visibleCards()).toHaveLength(0);
    expect((panel.querySelector('[data-civ-empty="true"]') as HTMLElement).hidden).toBe(false);

    (panel.querySelector('[data-action="clear-civ-search"]') as HTMLButtonElement).click();
    expect(search.value).toBe('');
    expect(visibleCards().length).toBe(civDefinitions.length);
    expect((panel.querySelector('[data-civ-empty="true"]') as HTMLElement).hidden).toBe(true);
  });

  it('deduplicates pickers in the container and ignores retained start/cancel clicks after close or replacement', () => {
    const firstSelect = vi.fn();
    const firstCancel = vi.fn();
    const firstPanel = createCivSelectPanel(document.body, {
      onSelect: firstSelect,
      onCancel: firstCancel,
    }, { civDefinitions: getPlayableCivDefinitions({}) });
    (firstPanel.querySelector('.civ-card') as HTMLButtonElement).click();
    const firstStart = firstPanel.querySelector<HTMLButtonElement>('#civ-start')!;

    const secondSelect = vi.fn();
    const secondCancel = vi.fn();
    const secondPanel = createCivSelectPanel(document.body, {
      onSelect: secondSelect,
      onCancel: secondCancel,
    }, { civDefinitions: getPlayableCivDefinitions({}) });
    expect(document.querySelectorAll('#civ-select')).toHaveLength(1);

    firstStart.click();
    expect(firstSelect).not.toHaveBeenCalled();

    (secondPanel.querySelector('.civ-card') as HTMLButtonElement).click();
    const secondStart = secondPanel.querySelector<HTMLButtonElement>('#civ-start')!;
    const secondBack = secondPanel.querySelector<HTMLButtonElement>('[data-action="cancel-civ-select"]')!;
    secondStart.click();
    secondStart.click();
    secondBack.click();

    expect(secondSelect).toHaveBeenCalledTimes(1);
    expect(secondCancel).not.toHaveBeenCalled();
  });

  it('deduplicates across containers and ignores disabled or detached card/search interactions', () => {
    const defs = getPlayableCivDefinitions({ customCivilizations: [] });
    const taken = defs[0]!.id;
    const containerA = document.createElement('div');
    const containerB = document.createElement('div');
    document.body.append(containerA, containerB);

    createCivSelectPanel(containerA, { onSelect: vi.fn() }, { civDefinitions: defs });
    const panelB = createCivSelectPanel(containerB, { onSelect: vi.fn() }, { civDefinitions: defs, disabledCivs: [taken] });
    expect(document.querySelectorAll('#civ-select')).toHaveLength(1);

    const disabledCard = panelB.querySelector<HTMLButtonElement>(`.civ-card[data-civ-id="${taken}"]`)!;
    const startBtn = panelB.querySelector<HTMLButtonElement>('#civ-start')!;
    disabledCard.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(disabledCard.dataset.selected).toBe('false');
    expect(startBtn.disabled).toBe(true);

    const liveCard = panelB.querySelector<HTMLButtonElement>(`.civ-card[data-civ-id="${defs[1]!.id}"]`)!;
    const search = panelB.querySelector<HTMLInputElement>('[data-civ-search="true"]')!;
    panelB.remove();
    liveCard.click();
    search.value = 'zzz';
    search.dispatchEvent(new Event('input'));
    expect(liveCard.dataset.selected).toBe('false');
    expect(startBtn.disabled).toBe(true);
  });
});
