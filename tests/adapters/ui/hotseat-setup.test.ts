import { fixtureValue } from '../../helpers/fixture-value';
/** @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { restoreGeoStartCapacity, shrinkGeoStartCapacity } from '../../helpers/geo-start-capacity-override';
vi.mock('@/domain/world/geo-start-capacity.catalog', async importActual => ({
  GEO_START_CAPACITY: structuredClone((await importActual<typeof import('@/domain/world/geo-start-capacity.catalog')>()).GEO_START_CAPACITY),
}));
afterEach(() => restoreGeoStartCapacity());
import { showHotSeatSetup } from '@/adapters/ui/hotseat-setup';
import type { CustomCivDefinition } from '@/core/types';
import { createDefaultSettings } from '@/engine/setup/game-state';

const customCiv: CustomCivDefinition = {
  id: 'custom-sunfolk',
  name: 'Sunfolk',
  color: '#d9a441',
  leaderName: 'Aurelia',
  cityNames: ['Solara', 'Embergate', 'Sunspire', 'Goldmere', 'Dawnwatch', 'Auric'],
  primaryTrait: 'scholarly',
  temperamentTraits: ['diplomatic', 'trader'],
};

let storedSettings = createDefaultSettings('small');

async function flushAsyncWork(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
}

function click(selector: string): void {
  const element = document.querySelector(selector) as HTMLElement | null;
  if (!element) throw new Error(`Missing element: ${selector}`);
  element.click();
}

function setInputValue(selector: string, value: string): void {
  const input = document.querySelector(selector) as HTMLInputElement | null;
  if (!input) throw new Error(`Missing input: ${selector}`);
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function advanceThroughMapType(): void {
  click('#hs-map-type-next');
  click('#hs-challenge-next');
}

function chooseCiv(civId: string): void {
  click(`.civ-card[data-civ-id="${civId}"]`);
  click('#civ-start');
  const personalChallengeNext = document.querySelector<HTMLElement>('#hs-personal-challenge-next');
  if (personalChallengeNext) personalChallengeNext.click();
  const reviewStart = document.querySelector<HTMLElement>('#hs-review-start');
  if (reviewStart) reviewStart.click();
}

function primaryCivActionLabel(): string {
  const button = document.querySelector('#civ-start') as HTMLButtonElement | null;
  if (!button) throw new Error('Missing #civ-start button');
  return button.textContent ?? '';
}

function fillAndSaveCustomCiv(name: string): void {
  const civNameInput = document.querySelector('[data-field="civ-name"]') as HTMLInputElement;
  civNameInput.value = name;
  civNameInput.dispatchEvent(new Event('input', { bubbles: true }));

  const leaderNameInput = document.querySelector('[data-field="leader-name"]') as HTMLInputElement;
  leaderNameInput.value = 'Aurelia';
  leaderNameInput.dispatchEvent(new Event('input', { bubbles: true }));

  const cityNamesInput = document.querySelector('[data-field="city-names"]') as HTMLTextAreaElement;
  cityNamesInput.value = 'Solara\nEmbergate\nSunspire\nGoldmere\nDawnwatch\nAuric';
  cityNamesInput.dispatchEvent(new Event('input', { bubbles: true }));

  const primaryTraitButton = document.querySelector('[data-section="primary-trait"] button') as HTMLButtonElement;
  primaryTraitButton.click();
  const temperamentTraitButton = document.querySelector('[data-section="temperament-traits"] button') as HTMLButtonElement;
  temperamentTraitButton.click();

  (document.querySelector('[data-action="save-custom-civ"]') as HTMLButtonElement).click();
}

const settingsStore = {
  loadSettings: async () => storedSettings,
  saveSettings: async (settings: typeof storedSettings) => {
    storedSettings = settings;
  },
};

beforeEach(() => {
  document.body.innerHTML = '';
  storedSettings = createDefaultSettings('small');
  vi.restoreAllMocks();
});

describe('hotseat-setup', () => {
  it('defaults geographic maps to balanced placement and hides the choice for generated maps', () => {
    showHotSeatSetup(document.body, { settings: settingsStore,
      onComplete: vi.fn(),
      onCancel: vi.fn(),
    });

    click('[data-size="medium"]');
    expect(document.querySelector('[data-placement-mode="balanced"]')?.getAttribute('data-selected'))
      .toBe('true');
    click('[data-map-script="balanced"]');
    expect((document.querySelector('[data-role="start-placement-options"]') as HTMLElement).hidden)
      .toBe(true);
  });

  it('names the placement choices Anywhere and Homelands (True Start), and the review says the same', () => {
    showHotSeatSetup(document.body, { settings: settingsStore, onComplete: vi.fn(), onCancel: vi.fn() });
    click('[data-size="medium"]');
    expect(document.querySelector('[data-placement-mode="balanced"]')?.textContent).toBe('Anywhere (Recommended)');
    expect(document.querySelector('[data-placement-mode="historical"]')?.textContent).toBe('Homelands (True Start)');
    expect(document.querySelector('[data-map-script="balanced"]')?.textContent).toContain('Balanced');
  });

  it('offers True Start only when the real-world map is too small for separated starts (design 2026-11-25)', () => {
    // Simulate an undersized map: every real-world map now fits its full player count.
    shrinkGeoStartCapacity('earth', 'small', 1);
    showHotSeatSetup(document.body, { settings: settingsStore, onComplete: vi.fn(), onCancel: vi.fn() });
    click('[data-size="small"]');
    expect((document.querySelector('[data-placement-mode="balanced"]') as HTMLButtonElement).disabled).toBe(true);
    expect(document.querySelector('[data-placement-mode="historical"]')?.getAttribute('data-selected')).toBe('true');
    expect(document.querySelector('[data-role="start-placement-description"]')?.textContent)
      .toContain('too small for separated starts');
    click('[data-map-script="old-world"]');
    expect((document.querySelector('[data-placement-mode="balanced"]') as HTMLButtonElement).disabled).toBe(false);
    // The forced True Start ends with the constraint: the players never chose it.
    expect(document.querySelector('[data-placement-mode="balanced"]')?.getAttribute('data-selected')).toBe('true');
  });

  it('chooses AI count independently and previews exactly that many roster-aware opponents', () => {
    const onComplete = vi.fn();
    showHotSeatSetup(document.body, { settings: settingsStore, onComplete, onCancel: vi.fn() });

    click('[data-size="medium"]');
    advanceThroughMapType();
    click('[data-count="2"]');
    click('[data-ai-count="2"]');
    click('#hs-names-next');
    chooseCiv('england');
    click('#hs-civ-ready');
    click('.civ-card[data-civ-id="germany"]');
    click('#civ-start');
    click('#hs-personal-challenge-next');

    expect(document.querySelector('[data-role="hotseat-final-review"]')?.textContent)
      .toContain('AI opponents (2)');
    click('#hs-review-start');

    const config = onComplete.mock.calls[0]![0];
    expect(config.players.filter((player: { isHuman: boolean }) => !player.isHuman)).toHaveLength(2);
    expect(config.startPlacementMode).toBe('balanced');
  });

  it('defaults superweapons to on and threads the choice into settingsOverrides (#545 MR7)', () => {
    const onComplete = vi.fn();
    showHotSeatSetup(document.body, { settings: settingsStore, onComplete, onCancel: vi.fn() });

    click('[data-size="medium"]');
    advanceThroughMapType();
    click('[data-count="2"]');
    click('[data-ai-count="2"]');
    click('#hs-names-next');
    chooseCiv('england');
    click('#hs-civ-ready');
    click('.civ-card[data-civ-id="germany"]');
    click('#civ-start');
    click('#hs-personal-challenge-next');

    expect(document.querySelector('[data-superweapons-option="on"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(document.body.textContent).toContain('research, arsenals, and launches are available');
    click('[data-superweapons-option="off"]');
    expect(document.querySelector('[data-superweapons-option="off"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(document.body.textContent).toContain('No nuclear weapons this game');
    click('#hs-review-start');

    const config = onComplete.mock.calls[0]![0];
    expect(config.settingsOverrides).toEqual({ superweapons: 'off', cityStateGraduation: 'off', homelandPicker: 'on', startStyle: 'fair' });
  });

  it('offers city-state graduation off by default and threads an On choice into settingsOverrides (#497)', () => {
    const onComplete = vi.fn();
    showHotSeatSetup(document.body, { settings: settingsStore, onComplete, onCancel: vi.fn() });

    click('[data-size="medium"]');
    advanceThroughMapType();
    click('[data-count="2"]');
    click('[data-ai-count="2"]');
    click('#hs-names-next');
    chooseCiv('england');
    click('#hs-civ-ready');
    click('.civ-card[data-civ-id="germany"]');
    click('#civ-start');
    click('#hs-personal-challenge-next');

    expect(document.querySelector('[data-graduation-option="off"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(document.body.textContent).toContain('City-states stay city-states for the whole game');
    click('[data-graduation-option="on"]');
    expect(document.querySelector('[data-graduation-option="on"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(document.body.textContent).toContain('becomes a new civilization');
    // The superweapons card rewrites the whole override object; it must keep the graduation choice.
    click('[data-superweapons-option="off"]');
    click('#hs-review-start');

    const config = onComplete.mock.calls[0]![0];
    expect(config.settingsOverrides).toEqual({ superweapons: 'off', cityStateGraduation: 'on', homelandPicker: 'on', startStyle: 'fair' });
  });

  it('offers Fair starts by default and threads a Wild choice without dropping the others (#1837)', () => {
    const onComplete = vi.fn();
    showHotSeatSetup(document.body, { settings: settingsStore, onComplete, onCancel: vi.fn() });

    click('[data-size="medium"]');
    advanceThroughMapType();
    click('[data-count="2"]');
    click('[data-ai-count="2"]');
    click('#hs-names-next');
    chooseCiv('england');
    click('#hs-civ-ready');
    click('.civ-card[data-civ-id="germany"]');
    click('#civ-start');
    click('#hs-personal-challenge-next');

    expect(document.querySelector('[data-start-style-option="fair"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('[data-start-style-option="varied"]')?.getAttribute('aria-pressed')).toBe('false');
    expect(document.body.textContent).toContain('as even as the map allows');
    click('[data-start-style-option="wild"]');
    expect(document.querySelector('[data-start-style-option="wild"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('[data-start-style-option="fair"]')?.getAttribute('aria-pressed')).toBe('false');
    expect(document.body.textContent).toContain('Any start that meets the minimum');
    // Every other card rewrites the override object from the same builder; none may drop the start style.
    click('[data-homeland-option="off"]');
    click('[data-graduation-option="on"]');
    click('[data-superweapons-option="off"]');
    click('#hs-review-start');

    const config = onComplete.mock.calls[0]![0];
    expect(config.settingsOverrides).toEqual({ superweapons: 'off', cityStateGraduation: 'on', homelandPicker: 'off', startStyle: 'wild' });
  });

  it('offers the turn-1 homeland choice on by default and threads an Off choice without dropping the others (#1837)', () => {
    const onComplete = vi.fn();
    showHotSeatSetup(document.body, { settings: settingsStore, onComplete, onCancel: vi.fn() });

    click('[data-size="medium"]');
    advanceThroughMapType();
    click('[data-count="2"]');
    click('[data-ai-count="2"]');
    click('#hs-names-next');
    chooseCiv('england');
    click('#hs-civ-ready');
    click('.civ-card[data-civ-id="germany"]');
    click('#civ-start');
    click('#hs-personal-challenge-next');

    expect(document.querySelector('[data-homeland-option="on"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(document.body.textContent).toContain('offered up to three good places to begin');
    click('[data-homeland-option="off"]');
    expect(document.querySelector('[data-homeland-option="off"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(document.body.textContent).toContain('Every player begins where the map places them');
    // Every other card rewrites the override object from the same builder; none may drop the homeland choice.
    click('[data-graduation-option="on"]');
    click('[data-superweapons-option="off"]');
    click('#hs-review-start');

    const config = onComplete.mock.calls[0]![0];
    expect(config.settingsOverrides).toEqual({ superweapons: 'off', cityStateGraduation: 'on', homelandPicker: 'off', startStyle: 'fair' });
  });

  it('reserves capacity for an explicitly chosen AI instead of offering every seat to humans', () => {
    showHotSeatSetup(document.body, { settings: settingsStore, onComplete: vi.fn(), onCancel: vi.fn() });
    click('[data-size="large"]');
    advanceThroughMapType();

    expect(document.body.textContent).toContain('choose AI opponents separately');
    expect(document.querySelector('[data-count="7"]')).not.toBeNull();
    expect(document.querySelector('[data-count="8"]')).toBeNull();
  });

  it('requires explicit confirmation for a crowded true-start roster', () => {
    const onComplete = vi.fn();
    showHotSeatSetup(document.body, { settings: settingsStore, onComplete, onCancel: vi.fn() });

    click('[data-size="large"]');
    click('[data-placement-mode="historical"]');
    advanceThroughMapType();
    click('[data-count="2"]');
    click('#hs-names-next');
    chooseCiv('england');
    click('#hs-civ-ready');
    click('.civ-card[data-civ-id="germany"]');
    click('#civ-start');
    click('#hs-personal-challenge-next');

    expect(document.querySelector('[data-role="historical-crowding-warning"]')).not.toBeNull();
    click('#hs-review-start');
    expect(onComplete).not.toHaveBeenCalled();
    expect(document.querySelector('#hs-review-start')?.textContent)
      .toContain('Start Crowded Historical Game');
    click('#hs-review-start');
    expect(onComplete).toHaveBeenCalledOnce();
  });

  it('always routes through opponent challenge selection after launch', () => {
    showHotSeatSetup(document.body, { settings: settingsStore,
      onComplete: vi.fn(),
      onCancel: vi.fn(),
    });

    click('[data-size="small"]');
    click('#hs-map-type-next');

    expect(document.querySelector('[data-opponent-challenge-selector]')).not.toBeNull();
    expect(document.body.textContent).toContain('Choose Opponent Challenge');
  });

  it('chooses challenge as a group before private hot-seat setup and returns it separately', () => {
    const onComplete = vi.fn();
    showHotSeatSetup(
      document.body,
      { settings: settingsStore, onComplete, onCancel: vi.fn() },
    );

    click('[data-size="medium"]');
    click('#hs-map-type-next');
    expect(document.body.textContent).toContain('Choose Opponent Challenge');
    expect(document.body.textContent).not.toContain('Player Names');
    click('[data-challenge="explorer"]');
    click('#hs-challenge-next');
    click('[data-count="2"]');
    click('#hs-names-next');
    chooseCiv('egypt');
    click('#hs-civ-ready');
    chooseCiv('rome');

    expect(onComplete).toHaveBeenCalledWith(
      expect.not.objectContaining({ opponentChallenge: expect.anything() }),
      'explorer',
    );
  });

  it('explains that supported map sizes use balanced starts before player-count selection', () => {
    showHotSeatSetup(
      document.body,
      { settings: settingsStore,
        onComplete: () => {},
        onCancel: () => {},
      },
    );

    expect(document.querySelector('[data-role="hotseat-start-spacing-note"]')?.textContent)
      .toContain('Anywhere placement keeps rival civilizations from beginning next door');
  });

  it('passes custom civ definitions into hot-seat setup selection flow for later players', () => {
    showHotSeatSetup(
      document.body,
      { settings: settingsStore,
        onComplete: () => {},
        onCancel: () => {},
      },
      {
        initialCustomCivilizations: [customCiv],
      },
    );

    click('[data-size="small"]');
    advanceThroughMapType();
    click('[data-count="2"]');
    click('#hs-names-next');

    expect(document.body.textContent).toContain('Sunfolk');
  });

  it('allows a hot-seat player to select a custom civ and include it in the final config', () => {
    const onComplete = vi.fn();
    showHotSeatSetup(
      document.body,
      { settings: settingsStore,
        onComplete,
        onCancel: () => {},
      },
      {
        initialCustomCivilizations: [customCiv],
      },
    );

    click('[data-size="small"]');
    advanceThroughMapType();
    click('[data-count="2"]');
    click('#hs-names-next');

    const civCard = Array.from(document.querySelectorAll('.civ-card'))
      .find(node => node.textContent?.includes('Sunfolk'));
    expect(civCard).toBeTruthy();
    civCard?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    click('#civ-start');
    click('#hs-personal-challenge-next');
    click('#hs-civ-ready');

    const secondPlayerCiv = Array.from(document.querySelectorAll('.civ-card'))
      .find(node => !node.textContent?.includes('Sunfolk'));
    expect(secondPlayerCiv).toBeTruthy();
    secondPlayerCiv?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    click('#civ-start');
    click('#hs-personal-challenge-next');
    click('#hs-review-start');

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({
      customCivilizations: [customCiv],
      players: expect.arrayContaining([
        expect.objectContaining({
          slotId: 'player-1',
          civType: 'custom-sunfolk',
          isHuman: true,
        }),
      ]),
    }), 'standard');
  });

  it('preserves a saved custom civ in the hot-seat completion config registry', () => {
    const onComplete = vi.fn();

    showHotSeatSetup(
      document.body,
      { settings: settingsStore,
        onComplete,
        onCancel: () => {},
      },
      {
        initialCustomCivilizations: [customCiv],
      },
    );

    click('[data-size="small"]');
    advanceThroughMapType();
    click('[data-count="2"]');
    click('#hs-names-next');

    const firstPlayerCiv = Array.from(document.querySelectorAll('.civ-card'))
      .find(node => node.textContent?.includes('Sunfolk'));
    expect(firstPlayerCiv).toBeTruthy();
    firstPlayerCiv?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    click('#civ-start');
    click('#hs-personal-challenge-next');

    click('#hs-civ-ready');
    const secondPlayerCiv = Array.from(document.querySelectorAll('.civ-card'))
      .find(node => !node.textContent?.includes('Sunfolk'));
    expect(secondPlayerCiv).toBeTruthy();
    secondPlayerCiv?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    click('#civ-start');
    click('#hs-personal-challenge-next');
    click('#hs-review-start');

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({
      customCivilizations: [customCiv],
    }), 'standard');
  });

  it('reopens the hot-seat civ picker with one live picker after saving a custom civ and lets the flow continue', async () => {
    const onComplete = vi.fn();

    showHotSeatSetup(
      document.body,
      { settings: settingsStore,
        onComplete,
        onCancel: () => {},
      },
      {
        initialCustomCivilizations: [],
      },
    );

    click('[data-size="small"]');
    advanceThroughMapType();
    click('[data-count="2"]');
    click('#hs-names-next');
    click('[data-action="create-custom-civ"]');
    fillAndSaveCustomCiv('Sunfolk');
    await flushAsyncWork();

    expect(document.querySelectorAll('#civ-select')).toHaveLength(1);
    click('[data-action="create-custom-civ"]');
    expect(document.querySelectorAll('#custom-civ-panel')).toHaveLength(1);
    click('[data-action="cancel-custom-civ"]');
    expect(document.querySelectorAll('#custom-civ-panel')).toHaveLength(0);

    const civCard = Array.from(document.querySelectorAll('.civ-card'))
      .find(node => node.textContent?.includes('Sunfolk'));
    expect(civCard).toBeTruthy();
    civCard?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    click('#civ-start');
    click('#hs-personal-challenge-next');

    expect(document.querySelector('#hs-civ-ready')).toBeTruthy();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('creates a distinct id when saving a same-name custom civ from the hot-seat setup registry', async () => {
    storedSettings = {
      ...createDefaultSettings('small'),
      customCivilizations: [customCiv],
    };

    showHotSeatSetup(
      document.body,
      { settings: settingsStore,
        onComplete: () => {},
        onCancel: () => {},
      },
      {
        initialCustomCivilizations: [customCiv],
      },
    );

    click('[data-size="small"]');
    advanceThroughMapType();
    click('[data-count="2"]');
    click('#hs-names-next');
    click('[data-action="create-custom-civ"]');
    fillAndSaveCustomCiv('Sunfolk');
    await flushAsyncWork();

    expect(storedSettings.customCivilizations).toEqual([
      customCiv,
      expect.objectContaining({
        id: 'custom-sunfolk-2',
        name: 'Sunfolk',
      }),
    ]);
    expect(storedSettings.customCivilizations?.map(def => def.id)).toEqual([
      'custom-sunfolk',
      'custom-sunfolk-2',
    ]);
  });

  it('preserves newer stored custom civs when hot-seat setup saves from a stale initial registry, even if the slug now collides', async () => {
    const staleCustomCiv: CustomCivDefinition = {
      ...customCiv,
      id: 'custom-stale-sunfolk',
      name: 'Stale Sunfolk',
    };
    const newerStoredCiv: CustomCivDefinition = {
      ...customCiv,
      id: 'custom-sunfolk',
      name: 'Sunfolk',
      leaderName: 'Selene',
      cityNames: ['Moonfall', 'Silverkeep', 'Starharbor', 'Nightbloom', 'Lunara', 'Crescenta'],
    };

    storedSettings = {
      ...createDefaultSettings('small'),
      customCivilizations: [staleCustomCiv, newerStoredCiv],
    };

    showHotSeatSetup(
      document.body,
      { settings: settingsStore,
        onComplete: () => {},
        onCancel: () => {},
      },
      {
        initialCustomCivilizations: [staleCustomCiv],
      },
    );

    click('[data-size="small"]');
    advanceThroughMapType();
    click('[data-count="2"]');
    click('#hs-names-next');
    click('[data-action="create-custom-civ"]');
    fillAndSaveCustomCiv('Sunfolk');
    await flushAsyncWork();

    expect(storedSettings.customCivilizations).toEqual(expect.arrayContaining([
      staleCustomCiv,
      newerStoredCiv,
      expect.objectContaining({
        id: 'custom-sunfolk-2',
        name: 'Sunfolk',
      }),
    ]));
    expect(storedSettings.customCivilizations?.map(def => def.id)).toEqual([
      'custom-stale-sunfolk',
      'custom-sunfolk',
      'custom-sunfolk-2',
    ]);
  });

  it('keeps the newer stored version of an existing custom civ when hot-seat setup saves from a stale snapshot', async () => {
    const staleCustomCiv: CustomCivDefinition = {
      ...customCiv,
      leaderName: 'Aurelia',
    };
    const newerStoredCiv: CustomCivDefinition = {
      ...customCiv,
      leaderName: 'Selene',
      cityNames: ['Moonfall', 'Silverkeep', 'Starharbor', 'Nightbloom', 'Lunara', 'Crescenta'],
    };

    storedSettings = {
      ...createDefaultSettings('small'),
      customCivilizations: [newerStoredCiv],
    };

    showHotSeatSetup(
      document.body,
      { settings: settingsStore,
        onComplete: () => {},
        onCancel: () => {},
      },
      {
        initialCustomCivilizations: [staleCustomCiv],
      },
    );

    click('[data-size="small"]');
    advanceThroughMapType();
    click('[data-count="2"]');
    click('#hs-names-next');
    click('[data-action="create-custom-civ"]');
    fillAndSaveCustomCiv('Moonfolk');
    await flushAsyncWork();

    expect(storedSettings.customCivilizations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'custom-sunfolk',
        leaderName: 'Selene',
        cityNames: newerStoredCiv.cityNames,
      }),
      expect.objectContaining({
        id: 'custom-moonfolk',
        name: 'Moonfolk',
      }),
    ]));
  });

  it('does not finish after the first human chooses a civilization', () => {
    const onComplete = vi.fn();

    showHotSeatSetup(document.body, { settings: settingsStore,
      onComplete,
      onCancel: () => {},
    });

    click('.map-size-card[data-size="small"]');
    advanceThroughMapType();
    click('.count-card[data-count="2"]');
    setInputValue('.player-name-input[data-idx="0"]', 'Alice');
    setInputValue('.player-name-input[data-idx="1"]', 'Bob');
    click('#hs-names-next');

    chooseCiv('egypt');

    expect(onComplete).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Pass the device to');
    expect(document.body.textContent).toContain('Bob');
  });

  it('lets the second human choose a different civilization and completes with both picks', () => {
    const onComplete = vi.fn();

    showHotSeatSetup(document.body, { settings: settingsStore,
      onComplete,
      onCancel: () => {},
    });

    click('.map-size-card[data-size="medium"]');
    advanceThroughMapType();
    click('.count-card[data-count="2"]');
    setInputValue('.player-name-input[data-idx="0"]', 'Alice');
    setInputValue('.player-name-input[data-idx="1"]', 'Bob');
    click('#hs-names-next');

    chooseCiv('egypt');
    click('#hs-civ-ready');

    expect(document.body.textContent).toContain('Bob, choose your civilization');
    expect((document.querySelector('.civ-card[data-civ-id="egypt"]') as HTMLElement).style.cssText).toContain('pointer-events: none;');

    chooseCiv('rome');

    expect(onComplete).toHaveBeenCalledTimes(1);
    const config = fixtureValue(onComplete.mock.calls[0])[0];
    const humanPlayers = config.players.filter((player: { isHuman: boolean }) => player.isHuman);
    expect(humanPlayers).toEqual([
      expect.objectContaining({ name: 'Alice', slotId: 'player-1', civType: 'egypt', isHuman: true }),
      expect.objectContaining({ name: 'Bob', slotId: 'player-2', civType: 'rome', isHuman: true }),
    ]);
  });

  it('shows Next as the civ-pick CTA for every human player — it never starts the game directly, since the personal-difficulty screen always follows', () => {
    showHotSeatSetup(document.body, { settings: settingsStore,
      onComplete: () => {},
      onCancel: () => {},
    });

    click('.map-size-card[data-size="small"]');
    advanceThroughMapType();
    click('.count-card[data-count="2"]');
    setInputValue('.player-name-input[data-idx="0"]', 'Alice');
    setInputValue('.player-name-input[data-idx="1"]', 'Bob');
    click('#hs-names-next');

    expect(document.body.textContent).toContain('Alice, choose your civilization');
    expect(primaryCivActionLabel()).toBe('Next');

    click('.civ-card[data-civ-id="egypt"]');
    click('#civ-start');
    click('#hs-personal-challenge-next');
    click('#hs-civ-ready');

    expect(document.body.textContent).toContain('Bob, choose your civilization');
    expect(primaryCivActionLabel()).toBe('Next');
  });

  it('shows Start Game as the CTA on the final player\'s personal-difficulty screen', () => {
    showHotSeatSetup(document.body, { settings: settingsStore,
      onComplete: () => {},
      onCancel: () => {},
    });

    click('.map-size-card[data-size="small"]');
    advanceThroughMapType();
    click('.count-card[data-count="2"]');
    setInputValue('.player-name-input[data-idx="0"]', 'Alice');
    setInputValue('.player-name-input[data-idx="1"]', 'Bob');
    click('#hs-names-next');

    chooseCiv('egypt');
    click('#hs-civ-ready');
    click('.civ-card[data-civ-id="rome"]');
    click('#civ-start');

    expect(document.body.textContent).toContain('Your Personal Difficulty');
    const startButton = document.querySelector('#hs-personal-challenge-next');
    expect(startButton?.textContent).toBe('Start Game');
  });

  describe('map type stage', () => {
    it('shows the map type stage after selecting a map size', () => {
      showHotSeatSetup(document.body, { settings: settingsStore, onComplete: () => {}, onCancel: () => {} });

      click('[data-size="small"]');

      expect(document.querySelector('[data-map-script="earth"]')).toBeTruthy();
      expect(document.querySelector('[data-map-script="old-world"]')).toBeTruthy();
      expect(document.querySelector('[data-map-script="new-world"]')).toBeTruthy();
      expect(document.querySelector('[data-map-script="balanced"]')).toBeTruthy();
      expect(document.querySelector('[data-map-script="single-continent"]')).toBeTruthy();
    });

    it('pre-selects earth and shows a description', () => {
      showHotSeatSetup(document.body, { settings: settingsStore, onComplete: () => {}, onCancel: () => {} });

      click('[data-size="small"]');

      const earthCard = document.querySelector('[data-map-script="earth"]') as HTMLElement | null;
      expect(earthCard?.dataset.selected).toBe('true');
      expect(document.querySelector('[data-role="map-script-description"]')?.textContent?.length).toBeGreaterThan(0);
    });

    it('updates description when a different map type is clicked', () => {
      showHotSeatSetup(document.body, { settings: settingsStore, onComplete: () => {}, onCancel: () => {} });

      click('[data-size="small"]');
      const earthDesc = document.querySelector('[data-role="map-script-description"]')?.textContent ?? '';

      click('[data-map-script="balanced"]');
      const balancedDesc = document.querySelector('[data-role="map-script-description"]')?.textContent ?? '';

      expect(balancedDesc).not.toBe(earthDesc);
      expect(balancedDesc.length).toBeGreaterThan(0);
    });

    it('advances to player count after clicking Next', () => {
      showHotSeatSetup(document.body, { settings: settingsStore, onComplete: () => {}, onCancel: () => {} });

      click('[data-size="small"]');
      advanceThroughMapType();

      expect(document.querySelector('.count-card[data-count="2"]')).toBeTruthy();
    });

    it('returns to map size stage when Back is clicked from the map type stage', () => {
      showHotSeatSetup(document.body, { settings: settingsStore, onComplete: () => {}, onCancel: () => {} });

      click('[data-size="small"]');
      expect(document.querySelector('[data-map-script="earth"]')).toBeTruthy();

      click('#hs-back-map-size');

      expect(document.querySelector('[data-size="small"]')).toBeTruthy();
      expect(document.querySelector('[data-map-script="earth"]')).toBeFalsy();
    });

    it('returns to opponent challenge, then map type (not map size), when clicking Back from player count', () => {
      showHotSeatSetup(document.body, { settings: settingsStore, onComplete: () => {}, onCancel: () => {} });

      click('[data-size="small"]');
      advanceThroughMapType();
      expect(document.querySelector('.count-card[data-count="2"]')).toBeTruthy();

      click('#hs-back-size');
      expect(document.querySelector('#hs-challenge-back')).toBeTruthy();
      expect(document.querySelector('[data-map-script="earth"]')).toBeFalsy();

      click('#hs-challenge-back');
      expect(document.querySelector('[data-map-script="earth"]')).toBeTruthy();
      expect(document.querySelector('[data-size="small"]')).toBeFalsy();
    });

    it('passes the selected map script to onComplete', () => {
      const onComplete = vi.fn();
      showHotSeatSetup(document.body, { settings: settingsStore, onComplete, onCancel: () => {} });

      click('[data-size="small"]');
      click('[data-map-script="balanced"]');
      advanceThroughMapType();
      click('[data-count="2"]');
      setInputValue('.player-name-input[data-idx="0"]', 'Alice');
      setInputValue('.player-name-input[data-idx="1"]', 'Bob');
      click('#hs-names-next');
      chooseCiv('egypt');
      click('#hs-civ-ready');
      chooseCiv('rome');

      expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({
        mapScript: 'balanced',
      }), 'standard');
    });

    it('defaults to earth when no map type card is clicked before Next', () => {
      const onComplete = vi.fn();
      showHotSeatSetup(document.body, { settings: settingsStore, onComplete, onCancel: () => {} });

      click('[data-size="medium"]');
      // do not click any map type card — just advance
      advanceThroughMapType();
      click('[data-count="2"]');
      setInputValue('.player-name-input[data-idx="0"]', 'Alice');
      setInputValue('.player-name-input[data-idx="1"]', 'Bob');
      click('#hs-names-next');
      chooseCiv('egypt');
      click('#hs-civ-ready');
      chooseCiv('rome');

      expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({
        mapScript: 'earth',
      }), 'standard');
    });
  });
});

describe('hot-seat setup keyboard and focus contract (#1459)', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('is a modal from the first stage, with real-button choices and Cancel on Escape', () => {
    const onCancel = vi.fn();
    showHotSeatSetup(document.body, { settings: settingsStore, onComplete: vi.fn(), onCancel });
    const panel = document.getElementById('hotseat-setup')!;
    expect(panel.hasAttribute('data-modal')).toBe(true);
    expect(panel.getAttribute('role')).toBe('dialog');
    expect(panel.getAttribute('aria-label')).toBe('Hot Seat Setup');
    const cards = Array.from(panel.querySelectorAll('.map-size-card'));
    expect(cards.length).toBe(3);
    expect(cards.every(card => card.tagName === 'BUTTON')).toBe(true);
    expect(document.activeElement).toBe(cards[0]);
    panel.querySelector<HTMLElement>('[data-modal-cancel]')!.click();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('every later stage renames the dialog, takes focus and makes its Back control the Escape target', () => {
    showHotSeatSetup(document.body, { settings: settingsStore, onComplete: vi.fn(), onCancel: vi.fn() });
    const panel = document.getElementById('hotseat-setup')!;
    click('.map-size-card[data-size="small"]');
    expect(panel.getAttribute('aria-label')).toBe('Choose Map Type');
    expect(panel.contains(document.activeElement)).toBe(true);
    expect(panel.querySelector('[data-modal-cancel]')!.id).toBe('hs-back-map-size');
    advanceThroughMapType();
    expect(panel.getAttribute('aria-label')).toBe('How Many Players?');
    const count = panel.querySelector('.count-card')!;
    expect(count.tagName).toBe('BUTTON');
    click('.count-card[data-count="2"]');
    expect(panel.getAttribute('aria-label')).toBe('Player Names');
    expect(document.activeElement).toBe(panel.querySelector('.player-name-input'));
    for (const input of Array.from(panel.querySelectorAll('.player-name-input'))) {
      expect(input.getAttribute('aria-label')).toMatch(/^Player \d+ name$/);
    }
    for (const button of Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-ai-count]'))) {
      expect(button.getAttribute('aria-pressed')).toBe(button.dataset.selected);
    }
  });

  it('returns to Choose Opponent Challenge (not Map Type) when clicking Back on How Many Players (#1830)', () => {
    showHotSeatSetup(document.body, { settings: settingsStore, onComplete: vi.fn(), onCancel: vi.fn() });
    const panel = document.getElementById('hotseat-setup')!;

    click('.map-size-card[data-size="small"]');
    click('#hs-map-type-next');
    expect(panel.getAttribute('aria-label')).toBe('Choose Opponent Challenge');
    click('[data-challenge="veteran"]');
    click('#hs-challenge-next');
    expect(panel.getAttribute('aria-label')).toBe('How Many Players?');

    // Back from How Many Players must return to Opponent Challenge and preserve selection.
    click('#hs-back-size');
    expect(panel.getAttribute('aria-label')).toBe('Choose Opponent Challenge');
    expect(panel.querySelector('[data-challenge="veteran"]')?.getAttribute('aria-pressed')).toBe('true');

    // Back from Opponent Challenge then returns to Choose Map Type.
    click('#hs-challenge-back');
    expect(panel.getAttribute('aria-label')).toBe('Choose Map Type');
  });

  it('opens the civilization picker beside the wizard so it is managed as the top screen', () => {
    showHotSeatSetup(document.body, { settings: settingsStore, onComplete: vi.fn(), onCancel: vi.fn() });
    click('.map-size-card[data-size="small"]');
    advanceThroughMapType();
    click('.count-card[data-count="2"]');
    click('#hs-names-next');
    const picker = document.getElementById('civ-select')!;
    expect(picker.parentElement).toBe(document.body);
    expect(picker.hasAttribute('data-modal')).toBe(true);
  });

  it('locks final-review toggle buttons while async start is in flight and restores them on failure', async () => {
    let rejectStart!: (error: Error) => void;
    const onComplete = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectStart = reject;
    }));
    showHotSeatSetup(document.body, { settings: settingsStore, onComplete, onCancel: vi.fn() });

    click('.map-size-card[data-size="small"]');
    advanceThroughMapType();
    click('.count-card[data-count="2"]');
    click('#hs-names-next');
    (document.querySelector('.civ-card') as HTMLElement).click();
    click('#civ-start');
    click('#hs-personal-challenge-next');
    click('#hs-civ-ready');
    const secondCiv = Array.from(document.querySelectorAll<HTMLButtonElement>('.civ-card')).find(c => !c.disabled)!;
    secondCiv.click();
    click('#civ-start');
    click('#hs-personal-challenge-next');

    const superweaponsOff = document.querySelector<HTMLButtonElement>('[data-superweapons-option="off"]')!;
    const graduationOn = document.querySelector<HTMLButtonElement>('[data-graduation-option="on"]')!;
    click('#hs-review-start');

    expect(superweaponsOff.disabled).toBe(true);
    expect(graduationOn.disabled).toBe(true);

    rejectStart(new Error('map load failed'));
    await flushAsyncWork();

    expect(superweaponsOff.disabled).toBe(false);
    expect(graduationOn.disabled).toBe(false);
  });

  it('deduplicates across containers and ignores retained controls after external DOM detachment', () => {
    const firstCancel = vi.fn();
    const secondComplete = vi.fn();
    const secondCancel = vi.fn();
    const containerA = document.createElement('div');
    const containerB = document.createElement('div');
    document.body.append(containerA, containerB);

    showHotSeatSetup(containerA, { settings: settingsStore, onComplete: vi.fn(), onCancel: firstCancel });
    const staleCancel = containerA.querySelector<HTMLButtonElement>('[data-modal-cancel]')!;
    showHotSeatSetup(containerB, { settings: settingsStore, onComplete: secondComplete, onCancel: secondCancel });

    expect(document.querySelectorAll('#hotseat-setup')).toHaveLength(1);
    staleCancel.click();
    expect(firstCancel).not.toHaveBeenCalled();

    const activePanel = containerB.querySelector<HTMLElement>('#hotseat-setup')!;
    const sizeSmall = activePanel.querySelector<HTMLButtonElement>('[data-size="small"]')!;
    const activeCancel = activePanel.querySelector<HTMLButtonElement>('[data-modal-cancel]')!;

    activePanel.remove();
    sizeSmall.click();
    activeCancel.click();

    expect(secondCancel).not.toHaveBeenCalled();
    expect(secondComplete).not.toHaveBeenCalled();
    expect(activePanel.querySelector('[data-map-script="earth"]')).toBeNull();
  });
});
