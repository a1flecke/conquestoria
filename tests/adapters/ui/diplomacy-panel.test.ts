import { workingStateOf, type WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom

import { describe, it, expect, vi } from 'vitest';
import { createDiplomacyPanel } from '@/adapters/ui/diplomacy-panel';
import { enqueuePeaceRequest, enqueueTreatyProposal, PENDING_DIPLOMATIC_REQUEST_TTL_TURNS } from '@/domain/diplomacy/diplomacy-requests.commands';
import { acceptDiplomaticRequest, rejectDiplomaticRequest } from '@/domain/diplomacy/diplomacy.commands';
import { EventBus, announced } from '@/kernel/event-bus';
import { declareWarGoal } from '@/domain/diplomacy/war-goal.commands';
import { declareWarRecord } from '@/domain/diplomacy/war-history.commands';
import { openWarConferencePanel } from '@/adapters/ui/war-conference-panel';
import { openWarGoalPanel } from '@/adapters/ui/war-goal-panel';
import { openSettlementOfferPanel } from '@/adapters/ui/settlement-offer-panel';
import { enqueueSettlementOffer } from '@/systems/settlement-system';
import { getMinorCivPresentationForPlayer } from '@/domain/minor-civs/minor-civ.view';
import { makeDiplomacyFixture } from './helpers/diplomacy-fixture';
import { createUnit } from '@/domain/units/unit-creation.commands';
import type { GameState } from '@/core/types';
import { domProjection, expectHotSeatDifferential, expectViewerSafety, type ViewerSurface } from '../../helpers/viewer-safety';
import {
  AI_A,
  AI_B,
  HUMAN_A,
  HUMAN_B,
  createTwoViewerWorld,
  driftAllRelationships,
  makeMet,
  signTreatyForTest,
} from '../../helpers/viewer-knowledge-fixtures';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

describe('diplomacy-panel cityless rivals', () => {
  it('keeps a met cityless rival with a settler in the visible diplomacy list', () => {
    const { container, state } = makeDiplomacyFixture({ includeThirdCiv: true });
    const outsider = owned(state.civilizations, 'outsider');
    const unit = createUnit('settler', 'outsider', { q: 0, r: 0 }, state.idCounters);
    state.units[unit.id] = unit;
    fixtureValue(outsider).units = [unit.id];
    for (const city of Object.values(state.cities)) {
      if (city.owner === 'outsider') delete state.cities[city.id];
    }
    fixtureValue(outsider).cities = [];
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];

    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });

    expect(panel.textContent).toContain(fixtureValue(outsider).name);
  });
});

describe('diplomacy-panel breakaway rows', () => {
  it('renders breakaway status, countdown, reunification and the priced offer for the origin owner', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player-2', includeBreakaway: true });
    const panel = createDiplomacyPanel(container, state, {
      onAction: () => {},
      onClose: () => {},
    });

    const rendered = panel.textContent ?? '';
    expect(rendered).toContain('Breakaway');
    expect(rendered).toContain('50 turns');
    expect(rendered).toContain('Reunification 60%');
    expect(rendered).toContain(`offer reunification (${40 * 4} gold)`);
    expect(rendered).not.toContain('player-1 hidden spies');
  });

  it('hides the offer, but still shows the meter, while the city is not yet halfway', () => {
    const { container, state } = makeDiplomacyFixture({
      currentPlayer: 'player-2',
      includeBreakaway: true,
      reunification: 30,
    });
    const panel = createDiplomacyPanel(container, state, {
      onAction: () => {},
      onClose: () => {},
    });

    const rendered = panel.textContent ?? '';
    expect(rendered).toContain('Reunification 30%');
    expect(rendered).not.toContain('offer reunification');
  });

  it('hides the offer when the origin owner cannot afford it', () => {
    const { container, state } = makeDiplomacyFixture({
      currentPlayer: 'player-2',
      includeBreakaway: true,
      gold: 100,
    });
    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });
    expect(panel.textContent ?? '').not.toContain('offer reunification');
  });

  it('omits unmet major civs from the panel', () => {
    const { container, state } = makeDiplomacyFixture({
      currentPlayer: 'player',
      includeBreakaway: true,
      includeThirdCiv: true,
    });
    delete owned(owned(state.civilizations, 'player'), 'visibility').tiles['4,0'];

    const panel = createDiplomacyPanel(container, state, {
      onAction: () => {},
      onClose: () => {},
    });

    const rendered = (panel as unknown as { innerHTML?: string; textContent?: string }).innerHTML ?? panel.textContent ?? '';
    expect(rendered).not.toContain('Unknown Civilization');
    expect(rendered).not.toContain('Outsider');
  });

  it('omits undiscovered city-states from the panel', () => {
    const { container, state } = makeDiplomacyFixture({
      currentPlayer: 'player',
      includeBreakaway: true,
    });
    state.minorCivs = {
      'mc-sparta': {
        id: 'mc-sparta',
        definitionId: 'sparta',
        cityId: 'mc-city',
        units: [],
        diplomacy: fixtureValue(state.civilizations.player).diplomacy,
        activeQuests: { player: { id: 'quest-1', type: 'gift_gold', description: 'Gift 25 gold', target: { type: 'gift_gold', amount: 25 }, reward: { relationshipBonus: 20 }, progress: 0, status: 'active', turnIssued: 1, expiresOnTurn: 21 } },
        chainStatusByCiv: {},
        questCooldownUntilByCiv: {},
        lastNotifiedStatusByCiv: {},
        isDestroyed: false,
        garrisonCooldown: 0,
        lastEraUpgrade: 0,
      },
    };
    state.cities['mc-city'] = {
      ...fixtureValue(state.cities['city-border']),
      id: 'mc-city',
      owner: 'mc-sparta',
      position: { q: 6, r: 0 },
      ownedTiles: [{ q: 6, r: 0 }],
    };

    const panel = createDiplomacyPanel(container, state, {
      onAction: () => {},
      onClose: () => {},
    });

    const rendered = (panel as unknown as { innerHTML?: string; textContent?: string }).innerHTML ?? panel.textContent ?? '';
    expect(rendered).not.toContain('Sparta');
    expect(rendered).not.toContain('Gift 25 gold');
  });

  it('does not leak an undiscovered city name through a city-state quest row', () => {
    const { container, state } = makeDiplomacyFixture({
      currentPlayer: 'player',
      includeBreakaway: true,
    });
    state.minorCivs = {
      'mc-sparta': {
        id: 'mc-sparta',
        definitionId: 'sparta',
        cityId: 'mc-city',
        units: [],
        diplomacy: fixtureValue(state.civilizations.player).diplomacy,
        activeQuests: {
          player: {
            id: 'quest-1',
            type: 'defeat_units',
            description: 'Clear 2 units from Rome',
            target: { type: 'defeat_units', count: 2, nearPosition: { q: 6, r: 0 }, radius: 8, cityId: 'rome' } as any,
            reward: { relationshipBonus: 20 },
            progress: 0,
            status: 'active',
            turnIssued: 1,
            expiresOnTurn: 21,
          },
        },
        chainStatusByCiv: {},
        questCooldownUntilByCiv: {},
        lastNotifiedStatusByCiv: {},
        isDestroyed: false,
        garrisonCooldown: 0,
        lastEraUpgrade: 0,
      },
    };
    state.cities['mc-city'] = {
      ...fixtureValue(state.cities['city-border']),
      id: 'mc-city',
      owner: 'mc-sparta',
      position: { q: 6, r: 0 },
      ownedTiles: [{ q: 6, r: 0 }],
    };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['6,0'] = 'fog';
    state.cities.rome = {
      ...fixtureValue(state.cities['city-border']),
      id: 'rome',
      owner: 'outsider',
      name: 'Rome',
      position: { q: 7, r: 0 },
      ownedTiles: [{ q: 7, r: 0 }],
    };

    const panel = createDiplomacyPanel(container, state, {
      onAction: () => {},
      onClose: () => {},
    });

    const rendered = (panel as unknown as { innerHTML?: string; textContent?: string }).innerHTML ?? panel.textContent ?? '';
    expect(rendered).toContain('foreign city');
    expect(rendered).not.toContain('Rome');
  });

  it('uses state.currentPlayer contact memory in hot-seat instead of leaking another players contacts', () => {
    const { container, state } = makeDiplomacyFixture({
      currentPlayer: 'player-2',
      includeThirdCiv: true,
    });
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];
    owned(state.civilizations, 'player-2').visibility = { tiles: {} };

    const panel = createDiplomacyPanel(container, state, {
      onAction: () => {},
      onClose: () => {},
    });

    const rendered = (panel as unknown as { innerHTML?: string; textContent?: string }).innerHTML ?? panel.textContent ?? '';
    expect(rendered).not.toContain('Unknown Civilization');
    expect(rendered).not.toContain('Outsider');
  });

  it('hides an eliminated civ (isEliminated flag) from the diplomacy panel', () => {
    const { container, state } = makeDiplomacyFixture({
      currentPlayer: 'player',
      includeThirdCiv: true,
    });
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];
    owned(state.civilizations, 'outsider').knownCivilizations = ['player'];
    owned(state.civilizations, 'outsider').isEliminated = true;

    const panel = createDiplomacyPanel(container, state, {
      onAction: () => {},
      onClose: () => {},
    });

    const rendered = (panel as unknown as { innerHTML?: string; textContent?: string }).innerHTML ?? panel.textContent ?? '';
    expect(rendered).not.toContain('Outsider');
  });

  it('hides a known major civ with no valid owned city even when a legacy save lacks isEliminated', () => {
    const { container, state } = makeDiplomacyFixture({
      currentPlayer: 'player',
      includeThirdCiv: true,
    });
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];
    owned(state.civilizations, 'outsider').knownCivilizations = ['player'];
    owned(state.civilizations, 'outsider').cities = ['missing-city'];
    delete state.cities['city-outsider'];
    delete owned(state.civilizations, 'outsider').isEliminated;

    const panel = createDiplomacyPanel(container, state, {
      onAction: () => {},
      onClose: () => {},
    });

    expect(panel.textContent).not.toContain('Outsider');
  });

  it('keeps a rival named in diplomacy after brief scouting contact is recorded', () => {
    const { container, state } = makeDiplomacyFixture({
      currentPlayer: 'player',
      includeThirdCiv: true,
    });
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];
    owned(state.civilizations, 'outsider').knownCivilizations = ['player'];

    const panel = createDiplomacyPanel(container, state, {
      onAction: () => {},
      onClose: () => {},
    });

    const rendered = (panel as unknown as { innerHTML?: string; textContent?: string }).innerHTML ?? panel.textContent ?? '';
    expect(rendered).toContain('Outsider');
    expect(rendered).not.toContain('Unknown Civilization');
  });

  it('uses the shared presentation helper for discovered city-state names', () => {
    const { container, state } = makeDiplomacyFixture({
      currentPlayer: 'player',
      includeBreakaway: true,
    });
    state.minorCivs = {
      'mc-sparta': {
        id: 'mc-sparta',
        definitionId: 'sparta',
        cityId: 'mc-city',
        units: [],
        diplomacy: fixtureValue(state.civilizations.player).diplomacy,
        activeQuests: {},
        chainStatusByCiv: {},
        questCooldownUntilByCiv: {},
        lastNotifiedStatusByCiv: {},
        isDestroyed: false,
        garrisonCooldown: 0,
        lastEraUpgrade: 0,
      },
    };
    state.cities['mc-city'] = {
      ...fixtureValue(state.cities['city-border']),
      id: 'mc-city',
      owner: 'mc-sparta',
      position: { q: 6, r: 0 },
      ownedTiles: [{ q: 6, r: 0 }],
    };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['6,0'] = 'fog';

    const presentation = getMinorCivPresentationForPlayer(state, 'player', 'mc-sparta');
    const panel = createDiplomacyPanel(container, state, {
      onAction: () => {},
      onClose: () => {},
    });

    const rendered = (panel as unknown as { innerHTML?: string; textContent?: string }).innerHTML ?? panel.textContent ?? '';
    expect(rendered).toContain(presentation.name);
  });

  it('renders the compact line for a discovered city-state without naming an undiscovered peer', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeBreakaway: true });
    state.minorCivs = {
      'mc-sparta': {
        id: 'mc-sparta', definitionId: 'sparta', cityId: 'mc-sparta-city', units: [],
        diplomacy: fixtureValue(state.civilizations.player).diplomacy, activeQuests: {}, chainStatusByCiv: {},
        questCooldownUntilByCiv: {}, lastNotifiedStatusByCiv: {}, isDestroyed: false, garrisonCooldown: 0, lastEraUpgrade: 0,
      },
      'mc-carthage': {
        id: 'mc-carthage', definitionId: 'carthage', cityId: 'mc-carthage-city', units: [],
        diplomacy: fixtureValue(state.civilizations.player).diplomacy, activeQuests: {}, chainStatusByCiv: {},
        questCooldownUntilByCiv: {}, lastNotifiedStatusByCiv: {}, isDestroyed: false, garrisonCooldown: 0, lastEraUpgrade: 0,
      },
    };
    state.cities['mc-sparta-city'] = {
      ...fixtureValue(state.cities['city-border']), id: 'mc-sparta-city', owner: 'mc-sparta', position: { q: 6, r: 0 }, ownedTiles: [{ q: 6, r: 0 }],
    };
    state.cities['mc-carthage-city'] = {
      ...fixtureValue(state.cities['city-border']), id: 'mc-carthage-city', owner: 'mc-carthage', position: { q: 7, r: 0 }, ownedTiles: [{ q: 7, r: 0 }],
    };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['6,0'] = 'fog';
    state.minorCivLeagues = {
      leagues: {
        'minor-compact-1': {
          id: 'minor-compact-1', nameKey: 'amber', charter: 'commerce', memberIds: ['mc-carthage', 'mc-sparta'], formedTurn: 20, readiness: { kind: 'quiet' },
        },
      },
      nextId: 2, nextCheckTurn: 24, lastProcessedTurn: 20,
      eligibleAfterTurnByMinorCiv: { 'mc-sparta': 0, 'mc-carthage': 0 },
    };

    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });

    expect(panel.textContent).toContain('Amber Compact');
    expect(panel.textContent).toContain('Commerce charter');
    expect(panel.textContent).toContain('About this compact');
    expect(panel.textContent).toContain('Other members not yet met.');
    expect(panel.textContent).toContain('Other members may prepare local defenses.');
    expect(panel.textContent).not.toContain('Carthage');
    expect(panel.outerHTML).not.toContain('mc-carthage');
  });

  it('renders chain step details and exact disabled festival requirements for the current viewer', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player' });
    state.minorCivs['mc-alexandria'] = {
      id: 'mc-alexandria', definitionId: 'alexandria', cityId: 'mc-city', units: [],
      diplomacy: fixtureValue(state.civilizations.player).diplomacy,
      activeQuests: {
        player: {
          id: 'quest-festival', type: 'sponsor_festival', description: 'Sponsor the Festival of Ideas',
          target: { type: 'sponsor_festival', amount: 50, requiresLuxury: true },
          reward: { relationshipBonus: 25 }, progress: 0, status: 'active', turnIssued: 1, expiresOnTurn: state.turn,
          chainId: 'festivals-and-exchange', stepIndex: 2,
        },
      },
      chainStatusByCiv: {}, questCooldownUntilByCiv: {}, lastNotifiedStatusByCiv: {},
      isDestroyed: false, garrisonCooldown: 0, lastEraUpgrade: 1,
    };
    state.cities['mc-city'] = {
      ...fixtureValue(state.cities['city-border']), id: 'mc-city', owner: 'mc-alexandria',
      position: { q: 6, r: 0 }, ownedTiles: [{ q: 6, r: 0 }],
    };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['6,0'] = 'fog';

    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });
    const festival = panel.querySelector<HTMLButtonElement>('[data-action="sponsor-festival"]');

    expect(panel.textContent).toContain('Festivals And Exchange');
    expect(panel.textContent).toContain('Step 3 of 3');
    expect(panel.textContent).toContain('0 turns remaining');
    expect(panel.textContent).toContain('Requires access to any luxury resource.');
    expect(festival?.disabled).toBe(true);
  });

  it('renders regional grievance posture and reparations action for the current viewer', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player' });
    // The displayed cost is viewer-specific: World Age must not make a
    // slower hot-seat player pay a higher reparations amount.
    state.era = 12;
    state.minorCivs['mc-sparta'] = {
      id: 'mc-sparta', definitionId: 'sparta', cityId: 'mc-city', units: [],
      diplomacy: fixtureValue(state.civilizations.player).diplomacy,
      activeQuests: {},
      chainStatusByCiv: {}, questCooldownUntilByCiv: {}, lastNotifiedStatusByCiv: {},
      regionalGrievanceByCiv: {
        player: {
          targetCivId: 'player',
          pressure: 55,
          status: 'mobilizing',
          lastUpdatedTurn: state.turn,
          causes: [],
        },
      },
      isDestroyed: false, garrisonCooldown: 0, lastEraUpgrade: 1,
    };
    state.cities['mc-city'] = {
      ...fixtureValue(state.cities['city-border']), id: 'mc-city', owner: 'mc-sparta',
      position: { q: 6, r: 0 }, ownedTiles: [{ q: 6, r: 0 }],
    };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['6,0'] = 'fog';
    let repaired: string | null = null;

    const panel = createDiplomacyPanel(container, state, {
      onAction: () => {},
      onMinorCivReparations: mcId => { repaired = mcId; },
      onClose: () => {},
    });
    const button = panel.querySelector<HTMLButtonElement>('[data-action="pay-reparations"]');

    expect(panel.textContent).toContain('Regional grievance: Mobilizing');
    expect(panel.textContent).not.toContain('(55)');
    expect(button?.textContent).toBe('Pay Reparations (50 Gold)');
    button?.click();
    expect(repaired).toBe('mc-sparta');
  });

  it('marks and scrolls to the city-state row named by focusMinorCivId (Council "Review quest" action)', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player' });
    state.minorCivs['mc-sparta'] = {
      id: 'mc-sparta', definitionId: 'sparta', cityId: 'mc-city', units: [],
      diplomacy: fixtureValue(state.civilizations.player).diplomacy,
      activeQuests: {}, chainStatusByCiv: {}, questCooldownUntilByCiv: {}, lastNotifiedStatusByCiv: {},
      isDestroyed: false, garrisonCooldown: 0, lastEraUpgrade: 1,
    };
    state.minorCivs['mc-carthage'] = {
      id: 'mc-carthage', definitionId: 'carthage', cityId: 'mc-city-2', units: [],
      diplomacy: fixtureValue(state.civilizations.player).diplomacy,
      activeQuests: {}, chainStatusByCiv: {}, questCooldownUntilByCiv: {}, lastNotifiedStatusByCiv: {},
      isDestroyed: false, garrisonCooldown: 0, lastEraUpgrade: 1,
    };
    state.cities['mc-city'] = {
      ...fixtureValue(state.cities['city-border']), id: 'mc-city', owner: 'mc-sparta',
      position: { q: 6, r: 0 }, ownedTiles: [{ q: 6, r: 0 }],
    };
    state.cities['mc-city-2'] = {
      ...fixtureValue(state.cities['city-border']), id: 'mc-city-2', owner: 'mc-carthage',
      position: { q: 7, r: 0 }, ownedTiles: [{ q: 7, r: 0 }],
    };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['6,0'] = 'visible';
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['7,0'] = 'visible';
    const scrollIntoView = vi.fn();
    (window.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = scrollIntoView;

    const panel = createDiplomacyPanel(container, state, {
      onAction: () => {},
      onClose: () => {},
      focusMinorCivId: 'mc-sparta',
    });

    const spartaRow = panel.querySelector('[data-mc-row-id="mc-sparta"]');
    const carthageRow = panel.querySelector('[data-mc-row-id="mc-carthage"]');
    expect(spartaRow).toBeTruthy();
    expect(carthageRow).toBeTruthy();
    expect((spartaRow as HTMLElement).style.outline).not.toBe('');
    expect((carthageRow as HTMLElement).style.outline).toBe('');
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('renders broad economy posture without hiding city-state actions', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player' });
    state.minorCivs['mc-sparta'] = {
      id: 'mc-sparta', definitionId: 'sparta', cityId: 'mc-city', units: [],
      diplomacy: fixtureValue(state.civilizations.player).diplomacy,
      activeQuests: {},
      chainStatusByCiv: {}, questCooldownUntilByCiv: {}, lastNotifiedStatusByCiv: {},
      regionalGrievanceByCiv: {
        player: { targetCivId: 'player', pressure: 55, status: 'mobilizing', lastUpdatedTurn: state.turn, causes: [] },
      },
      economy: {
        policy: 'defense',
        posture: 'mobilizing',
        lastProcessedTurn: state.turn,
        recentProductionSummary: { itemId: 'warrior', itemClass: 'unit', completedTurn: state.turn },
      },
      isDestroyed: false, garrisonCooldown: 0, lastEraUpgrade: 1,
    };
    state.cities['mc-city'] = {
      ...fixtureValue(state.cities['city-border']), id: 'mc-city', owner: 'mc-sparta',
      position: { q: 6, r: 0 }, ownedTiles: [{ q: 6, r: 0 }],
    };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['6,0'] = 'fog';

    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });

    expect(panel.textContent).toContain('Regional grievance: Mobilizing');
    expect(panel.textContent).toContain('training defenders');
    expect(panel.textContent).not.toContain('warrior');
    expect(panel.querySelector('.mc-gift')).not.toBeNull();
    expect(panel.querySelector('.mc-war')).not.toBeNull();
  });

  it('rerenders reparations cooling into economy posture without double charging from stale DOM', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player' });
    owned(state.civilizations, 'player').gold = 200;
    state.minorCivs['mc-sparta'] = {
      id: 'mc-sparta', definitionId: 'sparta', cityId: 'mc-city', units: [],
      diplomacy: fixtureValue(state.civilizations.player).diplomacy,
      activeQuests: {},
      chainStatusByCiv: {}, questCooldownUntilByCiv: {}, lastNotifiedStatusByCiv: {},
      regionalGrievanceByCiv: {
        player: { targetCivId: 'player', pressure: 25, status: 'wary', lastUpdatedTurn: state.turn, causes: [] },
      },
      economy: { policy: 'defense', posture: 'fortifying', lastProcessedTurn: state.turn },
      isDestroyed: false, garrisonCooldown: 0, lastEraUpgrade: 1,
    };
    state.cities['mc-city'] = {
      ...fixtureValue(state.cities['city-border']), id: 'mc-city', owner: 'mc-sparta',
      position: { q: 6, r: 0 }, ownedTiles: [{ q: 6, r: 0 }],
    };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['6,0'] = 'fog';
    let currentState = state;
    const render = (): HTMLElement => createDiplomacyPanel(container, currentState, {
      onAction: () => {},
      onMinorCivReparations: mcId => {
        owned(fixtureValue(currentState.minorCivs[mcId]).regionalGrievanceByCiv, 'player').pressure = 5;
        owned(fixtureValue(currentState.minorCivs[mcId]).regionalGrievanceByCiv, 'player').status = 'wary';
        owned(currentState.minorCivs, mcId).economy = { ...fixtureValue(currentState.minorCivs[mcId]).economy!, posture: 'settled' };
        owned(currentState.civilizations, 'player').gold -= 60;
        render();
      },
      onClose: () => {},
    });

    const panel = render();
    const button = panel.querySelector<HTMLButtonElement>('[data-action="pay-reparations"]')!;
    button.click();
    button.click();
    const rerendered = container.querySelector('#diplomacy-panel') as HTMLElement;

    expect(fixtureValue(currentState.civilizations.player).gold).toBe(140);
    expect(rerendered.textContent).not.toContain('Pay Reparations');
    expect(rerendered.textContent).not.toContain('(25)');
  });

  it('does not render another hot-seat player assignment', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player-2' });
    state.minorCivs['mc-sparta'] = {
      id: 'mc-sparta', definitionId: 'sparta', cityId: 'mc-city', units: [],
      diplomacy: fixtureValue(state.civilizations['player-2']).diplomacy,
      activeQuests: {
        player: {
          id: 'quest-private', type: 'gift_gold', description: 'player-a-only-target',
          target: { type: 'gift_gold', amount: 100 }, reward: { relationshipBonus: 20 },
          progress: 0, status: 'active', turnIssued: 1, expiresOnTurn: 21,
        },
        'player-2': {
          id: 'quest-viewer', type: 'gift_gold', description: 'viewer-target',
          target: { type: 'gift_gold', amount: 25 }, reward: { relationshipBonus: 20 },
          progress: 0, status: 'active', turnIssued: 1, expiresOnTurn: 21,
        },
      },
      chainStatusByCiv: {}, questCooldownUntilByCiv: {}, lastNotifiedStatusByCiv: {},
      isDestroyed: false, garrisonCooldown: 0, lastEraUpgrade: 1,
    };
    state.cities['mc-city'] = {
      ...fixtureValue(state.cities['city-border']), id: 'mc-city', owner: 'mc-sparta',
      position: { q: 6, r: 0 }, ownedTiles: [{ q: 6, r: 0 }],
    };
    owned(owned(state.civilizations, 'player-2'), 'visibility').tiles['6,0'] = 'fog';

    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });

    expect(panel.textContent).toContain('Gift 25 gold');
    expect(panel.textContent).not.toContain('100 gold');
    expect(panel.textContent).not.toContain('player-a-only-target');
  });

  it('shows Peace Requested instead of Request Peace for an outbound proposal', () => {
    const { container, state: baseState } = makeDiplomacyFixture({
      currentPlayer: 'player',
      includeThirdCiv: true,
    });
    let state = baseState;
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['outsider'];
    ownedDiplomacy(owned(state.civilizations, 'outsider')).atWarWith = ['player'];
    state = workingStateOf(enqueuePeaceRequest(state, 'player', 'outsider').state);

    const panel = createDiplomacyPanel(container, state, {
      onAction: () => {},
      onClose: () => {},
    });

    expect(panel.textContent).toContain('Peace Requested');
    expect(panel.textContent).not.toContain('request peace');

    const expired = createDiplomacyPanel(container, { ...state, turn: state.turn + PENDING_DIPLOMATIC_REQUEST_TTL_TURNS }, {
      onAction: () => {},
      onClose: () => {},
    });
    expect(expired.textContent).not.toContain('Peace Requested');
    expect(expired.querySelector('[data-action="request_peace"]')).not.toBeNull();
  });

  it('opens settlement submission when the human recipient’s earlier peace request expires', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
    owned(state.civilizations, 'outsider').isHuman = true;
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['outsider'];
    ownedDiplomacy(owned(state.civilizations, 'outsider')).atWarWith = ['player'];
    const pending = enqueuePeaceRequest(state, 'outsider', 'player').state;
    const onPropose = vi.fn();
    const sendButton = () => fixtureValue(Array.from(container.querySelectorAll<HTMLButtonElement>('#settlement-offer-panel button'))
      .find(button => button.textContent === 'Send Offer'));

    openSettlementOfferPanel(container, pending, 'outsider', onPropose);
    expect(sendButton().disabled).toBe(true);
    sendButton().click();
    expect(onPropose).not.toHaveBeenCalled();

    openSettlementOfferPanel(container, { ...pending, turn: pending.turn + PENDING_DIPLOMATIC_REQUEST_TTL_TURNS }, 'outsider', onPropose);
    expect(sendButton().disabled).toBe(false);
    sendButton().click();
    expect(onPropose).toHaveBeenCalledExactlyOnceWith([]);
  });

  it('shows Accept Peace and Reject Peace for an incoming proposal', () => {
    const { container, state: baseState } = makeDiplomacyFixture({
      currentPlayer: 'player',
      includeThirdCiv: true,
    });
    let state = baseState;
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['outsider'];
    ownedDiplomacy(owned(state.civilizations, 'outsider')).atWarWith = ['player'];
    state = workingStateOf(enqueuePeaceRequest(state, 'outsider', 'player').state);

    const panel = createDiplomacyPanel(container, state, {
      onAction: () => {},
      onAcceptPeaceRequest: () => {},
      onRejectPeaceRequest: () => {},
      onClose: () => {},
    });

    expect(panel.textContent).toContain('Accept Peace');
    expect(panel.textContent).toContain('Reject Peace');
    expect(panel.textContent).not.toContain('request peace');
  });

  it('updates the open panel immediately after accepting an incoming proposal', () => {
    const { container, state } = makeDiplomacyFixture({
      currentPlayer: 'player',
      includeThirdCiv: true,
    });
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['outsider'];
    ownedDiplomacy(owned(state.civilizations, 'outsider')).atWarWith = ['player'];
    let nextState = enqueuePeaceRequest(state, 'outsider', 'player').state;
    const bus = new EventBus();

    const render = () => createDiplomacyPanel(container, nextState, {
      onAction: () => {},
      onAcceptPeaceRequest: (requestId) => {
        nextState = announced(bus, acceptDiplomaticRequest(nextState, 'player', requestId)).state;
        render();
      },
      onRejectPeaceRequest: (requestId) => {
        nextState = rejectDiplomaticRequest(nextState, 'player', requestId).state;
        render();
      },
      onClose: () => {},
    });

    let panel = render();
    (panel.querySelector('[data-action="accept-peace-request"]') as HTMLButtonElement).click();
    panel = container.querySelector('#diplomacy-panel') as HTMLElement;

    expect(panel.textContent).not.toContain('Accept Peace');
    expect(panel.textContent).not.toContain('Reject Peace');
    expect(panel.textContent).not.toContain('Peace Requested');
    expect(panel.textContent).toContain('declare war');
  });
});

describe('diplomacy-panel war goals and settlements (#988)', () => {
  function makeAtWarState() {
    const { container, state: baseState } = makeDiplomacyFixture({
      currentPlayer: 'player',
      includeThirdCiv: true,
    });
    const state = baseState;
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['outsider'];
    ownedDiplomacy(owned(state.civilizations, 'outsider')).atWarWith = ['player'];
    return { container, state };
  }

  it('shows a Declare War Goal button while at war with no declared goal, and it opens a working sub-panel', () => {
    const { container, state } = makeAtWarState();
    const onDeclareWarGoal = vi.fn();
    const panel = createDiplomacyPanel(container, state, {
      onAction: () => {},
      onDeclareWarGoal,
      onClose: () => {},
    });

    const declareBtn = panel.querySelector('.diplo-open-war-goal') as HTMLButtonElement;
    expect(declareBtn).toBeTruthy();
    declareBtn.click();

    const subPanel = container.querySelector('#war-goal-panel') as HTMLElement;
    expect(subPanel).toBeTruthy();
    expect(subPanel.textContent).toContain('Force Vassalage');

    // The player has not discovered any of 'outsider's cities in this fixture,
    // so Force Vassalage is the only guaranteed row -- its Declare button is
    // the last "Declare" button in the sub-panel.
    const declareButtons = Array.from(subPanel.querySelectorAll('button')).filter(b => b.textContent === 'Declare');
    expect(declareButtons.length).toBeGreaterThan(0);
    fixtureValue(declareButtons[declareButtons.length - 1]).click();
    expect(onDeclareWarGoal).toHaveBeenCalledWith('outsider', 'force_vassalage', undefined);
  });

  it('shows the declared war goal status once one exists, and no longer offers to declare a new one', () => {
    const { container, state } = makeAtWarState();
    const cityId = fixtureValue(state.civilizations.outsider).cities[0];
    const next = declareWarGoal(state, 'player', 'outsider', 'conquer_city', cityId, state.turn);

    const panel = createDiplomacyPanel(container, next, { onAction: () => {}, onClose: () => {} });
    expect(panel.textContent).toContain('War Goal:');
    expect(panel.textContent).toContain('Active');
    expect(panel.querySelector('.diplo-open-war-goal')).toBeNull();
  });

  it('shows a Propose Settlement button while at war and opens a working sub-panel that proposes terms', () => {
    const { container, state } = makeAtWarState();
    const onProposeSettlement = vi.fn();
    const panel = createDiplomacyPanel(container, state, {
      onAction: () => {},
      onProposeSettlement,
      onClose: () => {},
    });

    const openBtn = panel.querySelector('.diplo-open-settlement') as HTMLButtonElement;
    expect(openBtn).toBeTruthy();
    openBtn.click();

    const subPanel = container.querySelector('#settlement-offer-panel') as HTMLElement;
    expect(subPanel).toBeTruthy();
    const sendBtn = Array.from(subPanel.querySelectorAll('button')).find(b => b.textContent === 'Send Offer') as HTMLButtonElement;
    sendBtn.click();
    expect(onProposeSettlement).toHaveBeenCalledWith('outsider', []);
  });

  it('renders an incoming settlement offer with Accept/Reject and fires callbacks', () => {
    const { container, state } = makeAtWarState();
    const withOffer = enqueueSettlementOffer(state, 'outsider', 'player', []).state;
    const onAccept = vi.fn();
    const onReject = vi.fn();

    const panel = createDiplomacyPanel(container, withOffer, {
      onAction: () => {},
      onAcceptSettlementOffer: onAccept,
      onRejectSettlementOffer: onReject,
      onClose: () => {},
    });

    expect(panel.textContent).toContain('Settlement proposed');
    expect(panel.textContent).toContain('Unconditional (white) peace');
    (panel.querySelector('.diplo-accept-settlement') as HTMLButtonElement).click();
    expect(onAccept).toHaveBeenCalled();
  });

  it('shows an outgoing settlement offer as a pill, not the propose button', () => {
    const { container, state } = makeAtWarState();
    const withOffer = enqueueSettlementOffer(state, 'player', 'outsider', []).state;
    const panel = createDiplomacyPanel(container, withOffer, { onAction: () => {}, onClose: () => {} });
    expect(panel.textContent).toContain('Settlement Offered');
  });
});

describe('diplomacy-panel war conference (#991)', () => {
  function makeAtWarStateWithRecord() {
    const { container, state: baseState } = makeDiplomacyFixture({
      currentPlayer: 'player',
      includeThirdCiv: true,
    });
    ownedDiplomacy(owned(baseState.civilizations, 'player')).atWarWith = ['outsider'];
    ownedDiplomacy(owned(baseState.civilizations, 'outsider')).atWarWith = ['player'];
    const state = declareWarRecord(baseState, 'player', 'outsider', baseState.turn);
    return { container, state };
  }

  it('shows "War Conference" instead of "Propose Settlement" once a war record exists, and opens it', () => {
    const { container, state } = makeAtWarStateWithRecord();
    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });
    const btn = panel.querySelector('.diplo-open-settlement') as HTMLButtonElement;
    expect(btn.textContent).toBe('War Conference');
    btn.click();
    const conference = container.querySelector('#war-conference-panel') as HTMLElement;
    expect(conference).toBeTruthy();
    expect(conference.textContent).toContain('Active since turn');
  });

  it('the conference embeds the real settlement builder, and proposing through it calls the same callback', () => {
    const { container, state } = makeAtWarStateWithRecord();
    const onProposeSettlement = vi.fn();
    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onProposeSettlement, onClose: () => {} });
    (panel.querySelector('.diplo-open-settlement') as HTMLButtonElement).click();
    const conference = container.querySelector('#war-conference-panel') as HTMLElement;
    const negotiateBtn = Array.from(conference.querySelectorAll('button')).find(b => b.textContent === 'Build Settlement Offer') as HTMLButtonElement;
    expect(negotiateBtn).toBeTruthy();
    negotiateBtn.click();
    const offerPanel = container.querySelector('#settlement-offer-panel') as HTMLElement;
    expect(offerPanel).toBeTruthy();
    const sendBtn = Array.from(offerPanel.querySelectorAll('button')).find(b => b.textContent === 'Send Offer') as HTMLButtonElement;
    sendBtn.click();
    expect(onProposeSettlement).toHaveBeenCalledWith('outsider', []);
  });
});

describe('diplomacy-panel treaty proposals + war attribution (#554)', () => {
  it('renders an incoming treaty proposal with accept/decline and fires callbacks', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
    // A real proposal implies the civs have already made contact -- panel
    // visibility (shouldListMajorCivForViewer) requires contact memory, which
    // a bare pending proposal alone doesn't establish.
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];
    const next = enqueueTreatyProposal(state, 'outsider', 'player', 'non_aggression_pact', 10).state;
    const onAccept = vi.fn();
    const onDecline = vi.fn();

    const panel = createDiplomacyPanel(container, next, {
      onAction: () => {},
      onAcceptTreatyProposal: onAccept,
      onDeclineTreatyProposal: onDecline,
      onClose: () => {},
    });

    const accept = panel.querySelector('[data-action="accept-treaty-proposal"]') as HTMLButtonElement;
    expect(accept).toBeTruthy();
    expect(panel.textContent).toContain('Non-Aggression Pact');
    expect(panel.textContent).toContain('expires in 10 turns');
    accept.click();
    expect(onAccept).toHaveBeenCalledWith(expect.stringContaining('treaty'));
  });

  it('offers a new treaty when the pending proposal reaches its expiry turn (#554)', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['diplomacy-tech'];
    ownedDiplomacy(owned(state.civilizations, 'player')).relationships.outsider = 60;
    ownedDiplomacy(owned(state.civilizations, 'outsider')).relationships.player = 60;
    const next = enqueueTreatyProposal(state, 'outsider', 'player', 'non_aggression_pact', 10).state;

    const panel = createDiplomacyPanel(container, next, {
      onAction: () => {},
      onClose: () => {},
    });

    // The proposal's own accept/decline buttons are present, but the generic
    // "non aggression pact" action button for THIS civ (outsider) must not
    // also be offered (a different row, e.g. the breakaway civ, may still
    // legitimately offer its own non_aggression_pact action).
    expect(panel.querySelector('[data-action="accept-treaty-proposal"]')).toBeTruthy();
    expect(panel.querySelector('[data-civ-id="outsider"][data-action="non_aggression_pact"]')).toBeNull();

    const expired = createDiplomacyPanel(container, { ...next, turn: next.turn + PENDING_DIPLOMATIC_REQUEST_TTL_TURNS }, {
      onAction: () => {},
      onClose: () => {},
    });
    expect.soft(expired.querySelector('[data-action="accept-treaty-proposal"]')).toBeNull();
    expect(expired.querySelector('[data-civ-id="outsider"][data-action="non_aggression_pact"]')).toBeTruthy();
  });

  it('shows war status with start turn and reason for a civ at war with the viewer', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['outsider'];
    ownedDiplomacy(owned(state.civilizations, 'outsider')).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).relationships.outsider = -60;
    ownedDiplomacy(owned(state.civilizations, 'player')).events = [
      { type: 'war_declared', turn: 4, otherCiv: 'outsider', weight: 1 },
    ];

    const panel = createDiplomacyPanel(container, state, {
      onAction: () => {},
      onClose: () => {},
    });

    expect(panel.textContent).toContain('At war since turn 4');
    expect(panel.textContent).toContain('deep hostility');
  });

  it('renders a bare "At war" row when no war_declared event exists (legacy save)', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['outsider'];
    ownedDiplomacy(owned(state.civilizations, 'outsider')).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).events = [];

    const panel = createDiplomacyPanel(container, state, {
      onAction: () => {},
      onClose: () => {},
    });

    expect(panel.textContent).toContain('At War');
    expect(panel.textContent).not.toContain('At war since turn');
  });

  it('never shows proposal buttons to the proposer or third parties', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];
    // Proposal FROM player TO outsider -- player is the proposer, not the recipient.
    const next = enqueueTreatyProposal(state, 'player', 'outsider', 'trade_agreement', -1).state;

    const panel = createDiplomacyPanel(container, next, {
      onAction: () => {},
      onClose: () => {},
    });

    expect(panel.querySelector('[data-action="accept-treaty-proposal"]')).toBeNull();
  });

  it('breaking an existing treaty requires two clicks (arm then confirm) -- no silent destructive UI', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];
    ownedDiplomacy(owned(state.civilizations, 'player')).treaties = [
      { type: 'non_aggression_pact', civA: 'player', civB: 'outsider', turnsRemaining: -1 },
    ];
    const onBreakTreaty = vi.fn();

    const panel = createDiplomacyPanel(container, state, {
      onAction: () => {},
      onBreakTreaty,
      onClose: () => {},
    });

    const breakBtn = panel.querySelector('.diplo-break-treaty') as HTMLButtonElement;
    expect(breakBtn).toBeTruthy();

    breakBtn.click();
    expect(onBreakTreaty).not.toHaveBeenCalled();
    expect(breakBtn.textContent).toBe('Confirm?');

    breakBtn.click();
    expect(onBreakTreaty).toHaveBeenCalledWith('outsider', 'non_aggression_pact');
  });

  it('disarms an armed break-treaty button when opening a child war-goal modal', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
    const warPartner = fixtureValue(Object.values(state.civilizations).find(c => c.id !== 'player' && c.id !== 'outsider'));
    owned(state.civilizations, 'player').knownCivilizations = ['outsider', warPartner.id];
    ownedDiplomacy(owned(state.civilizations, 'player')).treaties = [
      { type: 'non_aggression_pact', civA: 'player', civB: 'outsider', turnsRemaining: -1 },
    ];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [warPartner.id];
    ownedDiplomacy(owned(state.civilizations, warPartner.id)).atWarWith = ['player'];

    const panel = createDiplomacyPanel(container, state, {
      onAction: () => {},
      onBreakTreaty: vi.fn(),
      onDeclareWarGoal: vi.fn(),
      onClose: () => {},
    });

    const breakBtn = panel.querySelector('.diplo-break-treaty') as HTMLButtonElement;
    const warGoalBtn = panel.querySelector('.diplo-open-war-goal') as HTMLButtonElement;
    expect(breakBtn).toBeTruthy();
    expect(warGoalBtn).toBeTruthy();

    breakBtn.click();
    expect(breakBtn.textContent).toBe('Confirm?');

    warGoalBtn.click();
    expect(breakBtn.textContent).toBe('Break');
  });

  it('renders a legacy-shaped save (peace-only pending request, no treatyType) without throwing', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['outsider'];
    ownedDiplomacy(owned(state.civilizations, 'outsider')).atWarWith = ['player'];
    // Shaped like a pre-#554 save: peace request with none of the new optional fields.
    state.pendingDiplomacyRequests = [
      { id: 'peace:outsider:player:1', type: 'peace', fromCivId: 'outsider', toCivId: 'player', turnIssued: 1 } as any,
    ];
    // Also a legacy war with no war_declared event recorded yet.
    ownedDiplomacy(owned(state.civilizations, 'player')).events = [];

    expect(() => createDiplomacyPanel(container, state, {
      onAction: () => {},
      onClose: () => {},
    })).not.toThrow();
  });
});

describe('diplomacy-panel world-pressure crisis status line (#526 MR5 Task 5.3)', () => {
  function addOutsiderCrisis(state: ReturnType<typeof makeDiplomacyFixture>['state']): void {
    state.cities['outsider-city'] = {
      ...fixtureValue(state.cities['city-border']),
      id: 'outsider-city',
      owner: 'outsider',
      position: { q: 7, r: 7 },
      ownedTiles: [{ q: 7, r: 7 }],
    };
    owned(state.civilizations, 'outsider').cities = ['outsider-city'];
    state.activeCrises = {
      'crisis-1': {
        id: 'crisis-1', flavorId: 'plague', archetype: 'outbreak', targetCivId: 'outsider',
        cityIds: ['outsider-city'], tileKeys: [], startedTurn: state.turn - 3, stage: 'active', turnsInStage: 3,
      },
    };
  }

  it('shows a status line for a known civ suffering an active crisis', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
    owned(state, 'settings').aiPressureVisibility = true;
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];
    addOutsiderCrisis(state);

    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });

    expect(panel.textContent).toContain('Suffering:');
    expect(panel.textContent).toContain('3 turns');
  });

  it('does not show a status line when the viewer has not met the crisis-struck civ', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
    owned(state, 'settings').aiPressureVisibility = true;
    // player has NOT met outsider -- shouldListMajorCivForViewer will also hide the row
    // entirely without contact, so this doubles as a "row absent" negative too.
    addOutsiderCrisis(state);

    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });

    expect(panel.textContent).not.toContain('Suffering:');
  });

  it('does not show a status line for a known civ with no active crisis', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
    owned(state, 'settings').aiPressureVisibility = true;
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];

    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });

    expect(panel.textContent).not.toContain('Suffering:');
  });

  it('does not show a status line when aiPressureVisibility is off', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
    owned(state, 'settings').aiPressureVisibility = false;
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];
    addOutsiderCrisis(state);

    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });

    expect(panel.textContent).not.toContain('Suffering:');
  });

  it('re-renders the status line after the crisis resolves (panel-rerender rule)', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
    owned(state, 'settings').aiPressureVisibility = true;
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];
    addOutsiderCrisis(state);

    let currentState = state;
    const render = (): HTMLElement => createDiplomacyPanel(container, currentState, { onAction: () => {}, onClose: () => {} });

    const first = render();
    expect(first.textContent).toContain('Suffering:');

    currentState = { ...currentState, activeCrises: {} };
    const second = render();
    expect(second.textContent).not.toContain('Suffering:');
  });

  // #526 MR7 Task 7.1: exploit_weakness intel detail line.
  it('shows the intel detail line when the viewer has diplomatic-networks', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
    owned(state, 'settings').aiPressureVisibility = true;
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['diplomatic-networks'];
    addOutsiderCrisis(state);
    owned(state.cities, 'outsider-city').name = 'Alexandria';

    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });

    expect(panel.textContent).toContain('Alexandria');
  });

  it('omits the intel detail line when the viewer lacks diplomatic-networks (negative)', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
    owned(state, 'settings').aiPressureVisibility = true;
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];
    owned(owned(state.civilizations, 'player'), 'techState').completed = [];
    addOutsiderCrisis(state);
    owned(state.cities, 'outsider-city').name = 'Alexandria';

    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });

    expect(panel.textContent).not.toContain('Alexandria');
  });
});

describe('diplomacy-panel Send Aid button (#526 MR6 Task 6.3)', () => {
  function addOutsiderCrisis(
    state: ReturnType<typeof makeDiplomacyFixture>['state'],
    archetype: 'outbreak' | 'catastrophe' | 'famine' = 'outbreak',
  ): void {
    state.cities['outsider-city'] = {
      ...fixtureValue(state.cities['city-border']),
      id: 'outsider-city',
      owner: 'outsider',
      position: { q: 7, r: 7 },
      ownedTiles: [{ q: 7, r: 7 }],
      population: 5,
    };
    owned(state.civilizations, 'outsider').cities = ['outsider-city'];
    const flavorIdByArchetype = { outbreak: 'plague', catastrophe: 'earthquake', famine: 'crop-blight' } as const;
    state.activeCrises = {
      'crisis-1': {
        id: 'crisis-1', flavorId: flavorIdByArchetype[archetype], archetype,
        targetCivId: 'outsider',
        cityIds: ['outsider-city'], tileKeys: [], startedTurn: state.turn - 3,
        stage: archetype === 'catastrophe' ? 'recovery' : 'active', turnsInStage: 3,
      },
    };
  }

  function readyState(archetype: 'outbreak' | 'catastrophe' | 'famine' = 'outbreak') {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
    owned(state, 'settings').aiPressureVisibility = true;
    owned(state, 'settings').aiCrisisInteractions = 'benign';
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['medicine', 'trade-routes'];
    addOutsiderCrisis(state, archetype);
    return { container, state };
  }

  it('renders an enabled Send Aid button showing the gold cost, plus an effect/memory help line', () => {
    const { container, state } = readyState();
    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {}, onSendAid: () => {} });

    const button = panel.querySelector<HTMLButtonElement>('[data-crisis-id="crisis-1"]');
    expect(button).toBeTruthy();
    expect(button!.disabled).toBe(false);
    expect(button!.textContent).toContain('75');
    expect(panel.textContent).toContain('will remember this');
  });

  it('clicking Send Aid invokes the callback with the crisis id, and the panel re-renders', () => {
    const { container, state } = readyState();
    let currentState = state;
    const onSendAid = vi.fn((_crisisId: string) => {
      currentState = { ...currentState, activeCrises: {} }; // simulate main.ts applying aid + re-deriving state
      render();
    });
    const render = (): HTMLElement => createDiplomacyPanel(container, currentState, { onAction: () => {}, onClose: () => {}, onSendAid });

    const panel = render();
    const button = panel.querySelector<HTMLButtonElement>('[data-crisis-id="crisis-1"]')!;
    button.click();

    expect(onSendAid).toHaveBeenCalledWith('crisis-1');
    const rerendered = container.querySelector('#diplomacy-panel') as HTMLElement;
    expect(rerendered.textContent).not.toContain('Send Aid');
  });

  it('disables the button and names the specific missing tech in the help text (not a vague "requires tech")', () => {
    const { container, state } = readyState();
    owned(owned(state.civilizations, 'player'), 'techState').completed = [];
    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {}, onSendAid: () => {} });

    const button = panel.querySelector<HTMLButtonElement>('[data-crisis-id="crisis-1"]');
    expect(button!.disabled).toBe(true);
    expect(button!.title).toBe('Requires Medicine.');
  });

  it('still shows the gold cost in the button label when disabled for a reason other than affordability', () => {
    const { container, state } = readyState();
    owned(owned(state.civilizations, 'player'), 'techState').completed = [];
    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {}, onSendAid: () => {} });

    const button = panel.querySelector<HTMLButtonElement>('[data-crisis-id="crisis-1"]');
    expect(button!.textContent).toContain('75');
  });

  it('shows a distinct "already sent aid" help line instead of the pay-gold line once already aided', () => {
    const { container, state } = readyState();
    owned(state.activeCrises, 'crisis-1').aidedByCivIds = ['player'];
    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {}, onSendAid: () => {} });

    expect(panel.textContent).toContain('already sent aid');
    expect(panel.textContent).not.toContain('Pay 75 gold');
  });

  it('disables the button when the actor cannot afford the cost', () => {
    const { container, state } = readyState();
    owned(state.civilizations, 'player').gold = 0;
    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {}, onSendAid: () => {} });

    const button = panel.querySelector<HTMLButtonElement>('[data-crisis-id="crisis-1"]');
    expect(button!.disabled).toBe(true);
    expect(button!.title).toContain('75');
  });

  it('keeps the Send Aid button visible but disabled once the actor has already aided this crisis', () => {
    const { container, state } = readyState();
    owned(state.activeCrises, 'crisis-1').aidedByCivIds = ['player'];
    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {}, onSendAid: () => {} });

    const button = panel.querySelector<HTMLButtonElement>('[data-crisis-id="crisis-1"]');
    expect(button!.disabled).toBe(true);
  });

  it('does not render a Send Aid button for a hunt-archetype crisis (not a send-aid hook)', () => {
    const { container, state } = readyState();
    state.activeCrises!['crisis-1'] = { ...state.activeCrises!['crisis-1']!, archetype: 'hunt', flavorId: 'beast-awakening' };
    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {}, onSendAid: () => {} });

    expect(panel.querySelector('[data-crisis-id="crisis-1"]')).toBeNull();
  });

  it('works for a catastrophe crisis, requiring trade-routes instead of medicine', () => {
    const { container, state } = readyState('catastrophe');
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['medicine']; // missing trade-routes
    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {}, onSendAid: () => {} });

    const button = panel.querySelector<HTMLButtonElement>('[data-crisis-id="crisis-1"]');
    expect(button!.disabled).toBe(true);
  });

  it('#590 MR3: famine gets the "cured in 2 turns" wording, never the catastrophe "receives it as relief" wording', () => {
    const { container, state } = readyState('famine');
    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {}, onSendAid: () => {} });

    expect(panel.textContent).toContain('cured in 2 turns');
    expect(panel.textContent).not.toContain('receives it as relief');
  });

  it('#590 MR3: famine requires medicine, same as outbreak', () => {
    const { container, state } = readyState('famine');
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['trade-routes']; // missing medicine
    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {}, onSendAid: () => {} });

    const button = panel.querySelector<HTMLButtonElement>('[data-crisis-id="crisis-1"]');
    expect(button!.disabled).toBe(true);
    expect(button!.title).toBe('Requires Medicine.');
  });
});

describe('#591 MR4 — diplomacy panel religion summary', () => {
  it('shows the viewer\'s own religion name, boon, and follower counts', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player' });
    state.religions = { 'religion-player': { id: 'religion-player', name: 'Order of Test', ownerCivId: 'player', boon: 'tithes', foundedTurn: 1 } };
    state.cityFaith = {
      'city-border': { religionId: 'religion-player', isHolyCity: true },
      'outsider-city-placeholder': { religionId: 'religion-player' },
    };
    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {}, onSendAid: () => {} });

    expect(panel.textContent).toContain('Order of Test');
    expect(panel.textContent).toContain('Tithes');
  });

  it('shows a pending-choice note when the boon is not yet chosen', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player' });
    state.religions = { 'religion-player': { id: 'religion-player', name: 'Order of Test', ownerCivId: 'player', foundedTurn: 1 } };
    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {}, onSendAid: () => {} });

    expect(panel.textContent).toContain('Choosing a boon');
  });

  it('renders no religion summary when the viewer has not founded a religion', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player' });
    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {}, onSendAid: () => {} });

    expect(panel.textContent).not.toContain('Boon:');
    expect(panel.textContent).not.toContain('🙏');
  });

  it('never shows a rival civ\'s religion as the viewer\'s own', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
    state.religions = { 'religion-outsider': { id: 'religion-outsider', name: 'Rival Faith', ownerCivId: 'outsider', boon: 'fervor', foundedTurn: 1 } };
    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {}, onSendAid: () => {} });

    expect(panel.textContent).not.toContain('Rival Faith');
  });
});

describe('strategic deterrence caution note (#545 MR5)', () => {
  it('shows a caution note for a not-at-war civ with known strategic capability', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeBreakaway: true, includeThirdCiv: true });
    owned(state.civilizations, 'outsider').knownCivilizations = ['player'];
    state.builtNationalProjects = { 'player:manhattan_project': { civId: 'player', cityId: 'city-capital', eraBuilt: 10 } };

    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });

    const rendered = (panel as unknown as { innerHTML?: string; textContent?: string }).innerHTML ?? panel.textContent ?? '';
    expect(rendered).toContain('wary of your strategic capability');
  });

  it('omits the note when the civ has no known strategic capability', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeBreakaway: true, includeThirdCiv: true });
    owned(state.civilizations, 'outsider').knownCivilizations = ['player'];
    // No builtNationalProjects -- Manhattan Project not built.

    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });

    const rendered = (panel as unknown as { innerHTML?: string; textContent?: string }).innerHTML ?? panel.textContent ?? '';
    expect(rendered).not.toContain('wary of your strategic capability');
  });

  it('omits the note for a civ currently at war (the caution factor only matters pre-war)', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeBreakaway: true, includeThirdCiv: true });
    owned(state.civilizations, 'outsider').knownCivilizations = ['player'];
    state.builtNationalProjects = { 'player:manhattan_project': { civId: 'player', cityId: 'city-capital', eraBuilt: 10 } };
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['outsider', 'breakaway-city-border'];
    ownedDiplomacy(owned(state.civilizations, 'outsider')).atWarWith = ['player'];
    // The breakaway civ is always "met" via its own origin relation
    // (hasMetCivilizationByCurrentEvidence's breakaway.originOwnerId check),
    // so once player has Manhattan Project it independently qualifies for
    // the caution note too -- put it at war as well so this test's
    // whole-panel assertion isn't confounded by that unrelated row.
    ownedDiplomacy(owned(state.civilizations, 'breakaway-city-border')).atWarWith = ['player'];

    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });

    const rendered = (panel as unknown as { innerHTML?: string; textContent?: string }).innerHTML ?? panel.textContent ?? '';
    expect(rendered).not.toContain('wary of your strategic capability');
  });
});

describe('arms control pact (#545 MR6)', () => {
  it('shows the cap number in the treaty label', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeBreakaway: true, includeThirdCiv: true });
    owned(state.civilizations, 'outsider').knownCivilizations = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).treaties = [
      { type: 'arms_control_pact', civA: 'player', civB: 'outsider', turnsRemaining: -1, arsenalCap: 3 },
    ];

    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });

    const rendered = (panel as unknown as { innerHTML?: string; textContent?: string }).innerHTML ?? panel.textContent ?? '';
    expect(rendered).toContain('Arms Control Pact');
    expect(rendered).toContain('cap: 3');
  });

  it('the propose action appears once the viewer has the national project', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeBreakaway: true, includeThirdCiv: true });
    owned(state.civilizations, 'outsider').knownCivilizations = ['player'];
    state.builtNationalProjects = { 'player:arms_control_treaty': { civId: 'player', cityId: 'city-capital', eraBuilt: 11 } };

    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });

    const rendered = (panel as unknown as { innerHTML?: string; textContent?: string }).innerHTML ?? panel.textContent ?? '';
    expect(rendered.toLowerCase()).toContain('arms control pact');
  });
});

// #1002 — the rendered panel (visible text AND tooltip/ARIA/data attributes) through the shared
// harness. Diplomacy is where authoritative relationship state lives, so it is the natural
// place for the #435 shape to leak: cross-civ treaties, drift-capped relationships, or an unmet
// civ's own changes must not alter what the current player sees.
describe('#1002 diplomacy panel through the shared viewer-safety harness', () => {
  const renderedPanel: ViewerSurface<WorkingState, ReturnType<typeof domProjection>> = {
    name: 'diplomacy panel (rendered)',
    project: (state, viewerId) => {
      const viewing = { ...state, currentPlayer: viewerId };
      const panel = createDiplomacyPanel(document.createElement('div'), viewing, { onAction: () => {}, onClose: () => {} });
      return domProjection(panel);
    },
  };

  function world(): WorkingState {
    const state = createTwoViewerWorld('viewer-safety-diplomacy');
    makeMet(state, HUMAN_A, AI_A);
    return state;
  }

  it('authoritative relationship facts about an unmet civ never change the panel', () => {
    expectViewerSafety(renderedPanel, {
      world: world(),
      viewerId: HUMAN_A,
      hidden: [
        { label: `unmet ${AI_B} signs a trade agreement with the known ${AI_A}`, apply: s => signTreatyForTest(s, AI_A, AI_B) },
        {
          label: 'relationship drift across every pair the viewer has not met (the #435 precondition)',
          apply: s => driftAllRelationships(s, 30, { viewerId: HUMAN_A, known: [AI_A] }),
        },
        { label: `unmet ${AI_B} and ${AI_A} go to war with each other`, apply: s => {
          ownedDiplomacy(owned(s.civilizations, AI_A)).atWarWith.push(AI_B);
          ownedDiplomacy(owned(s.civilizations, AI_B)).atWarWith.push(AI_A);
        } },
        { label: `unmet ${AI_B} renames itself`, apply: s => { owned(s.civilizations, AI_B).name = 'Hidden Dominion'; } },
        {
          // #988: a war goal is stored only on the declaring civ's OWN
          // diplomacy state and the panel only ever reads the viewer's own
          // record -- a war between two other civs, and a goal one of them
          // declares in it, must never surface on the viewer's own panel.
          label: `unmet ${AI_B} declares a war goal against known ${AI_A}`,
          apply: s => {
            ownedDiplomacy(owned(s.civilizations, AI_B)).atWarWith.push(AI_A);
            ownedDiplomacy(owned(s.civilizations, AI_A)).atWarWith.push(AI_B);
            ownedDiplomacy(owned(s.civilizations, AI_B)).warGoals = {
              [AI_A]: { kind: 'conquer_city', opponentCivId: AI_A, declaredTurn: 1, citiesCapturedFromOpponent: 0, overreachPenaltyApplied: false },
            };
          },
        },
      ],
      earned: [{ label: `${HUMAN_A} meets ${AI_B}`, apply: s => makeMet(s, HUMAN_A, AI_B) }],
    });
  });

  it('hot seat: one world, Bob\'s contact never appears on Alice\'s panel', () => {
    expectHotSeatDifferential(renderedPanel, {
      world: world(),
      viewers: [HUMAN_A, HUMAN_B],
      knownOnlyTo: HUMAN_B,
      mutation: { label: `${HUMAN_B} meets ${AI_B}`, apply: s => makeMet(s, HUMAN_B, AI_B) },
    });
  });

  it('hot seat: a war goal Alice declares against a civ Bob also knows never appears on Bob\'s panel (#988)', () => {
    const twoHumanWorld = world();
    makeMet(twoHumanWorld, HUMAN_B, AI_A);
    ownedDiplomacy(owned(twoHumanWorld.civilizations, HUMAN_A)).atWarWith.push(AI_A);
    ownedDiplomacy(owned(twoHumanWorld.civilizations, AI_A)).atWarWith.push(HUMAN_A);
    expectHotSeatDifferential(renderedPanel, {
      world: twoHumanWorld,
      viewers: [HUMAN_A, HUMAN_B],
      knownOnlyTo: HUMAN_A,
      mutation: {
        label: `${HUMAN_A} declares a war goal against ${AI_A}`,
        apply: s => {
          ownedDiplomacy(owned(s.civilizations, HUMAN_A)).warGoals = {
            [AI_A]: { kind: 'force_vassalage', opponentCivId: AI_A, declaredTurn: 1, citiesCapturedFromOpponent: 0, overreachPenaltyApplied: false },
          };
        },
      },
    });
  });
});

// #991: the war conference is a new viewer-sensitive surface in its own
// right (a separate sub-panel, not part of createDiplomacyPanel's own
// output), so it needs its own differential coverage per
// .claude/rules/ui-panels.md's Viewer Safety Contract.
describe('#991 war conference panel through the shared viewer-safety harness', () => {
  const conferencePanel: ViewerSurface<WorkingState, ReturnType<typeof domProjection>> = {
    name: 'war conference panel (rendered)',
    project: (state, viewerId) => {
      const viewing = { ...state, currentPlayer: viewerId };
      const container = document.createElement('div');
      const warId = Object.keys(viewing.wars ?? {})[0]!;
      openWarConferencePanel(container, viewing, AI_A, warId, () => {});
      return domProjection(container);
    },
  };

  function worldWithWar(): WorkingState {
    const state = createTwoViewerWorld('viewer-safety-war-conference');
    makeMet(state, HUMAN_A, AI_A);
    ownedDiplomacy(owned(state.civilizations, HUMAN_A)).atWarWith.push(AI_A);
    ownedDiplomacy(owned(state.civilizations, AI_A)).atWarWith.push(HUMAN_A);
    return workingStateOf(declareWarRecord(state, HUMAN_A, AI_A, state.turn));
  }

  it('unmet-civ facts unrelated to this war never change the conference; meeting a third participant reveals it', () => {
    const world = worldWithWar();
    const warId = Object.keys(world.wars!)[0]!;
    // Drag AI_B into the SAME war record as an aggressor-side participant,
    // simulating a vassal/coalition join, without yet being known to HUMAN_A.
    const withThirdParty = workingStateOf({
      ...world,
      wars: {
        ...world.wars,
        [warId]: {
          ...world.wars![warId]!,
          participants: [...world.wars![warId]!.participants, { civId: AI_B, side: 'aggressor' as const, joinedTurn: world.turn }],
        },
      },
    });
    expectViewerSafety(conferencePanel, {
      world: withThirdParty,
      viewerId: HUMAN_A,
      hidden: [
        { label: `unmet ${AI_B} renames itself`, apply: s => { owned(s.civilizations, AI_B).name = 'Hidden Dominion'; } },
        { label: `unmet ${AI_B} and known ${AI_A} sign an unrelated treaty`, apply: s => signTreatyForTest(s, AI_A, AI_B) },
      ],
      earned: [{ label: `${HUMAN_A} meets ${AI_B}`, apply: s => makeMet(s, HUMAN_A, AI_B) }],
    });
  });

  it('hot seat: a war HUMAN_A knows about does not surface for HUMAN_B until HUMAN_B also learns of a participant', () => {
    const world = worldWithWar();
    expectHotSeatDifferential(conferencePanel, {
      world,
      viewers: [HUMAN_A, HUMAN_B],
      knownOnlyTo: HUMAN_B,
      mutation: { label: `${HUMAN_B} meets ${AI_A}`, apply: s => makeMet(s, HUMAN_B, AI_A) },
    });
  });
});

/** Two concluded wars between `civId` and `opponentId`, the second with a
 * capital capture -- enough real history to cross the `'rival'` threshold. */
function withQualifyingRivalry(state: GameState, civId: string, opponentId: string): WorkingState {
  const warA = {
    id: `war-${civId}-${opponentId}-1`, nameTemplateIndex: 0,
    originalAggressorId: civId, originalDefenderId: opponentId,
    startTurn: 1, endTurn: 2, outcome: 'white-peace' as const,
    participants: [
      { civId, side: 'aggressor' as const, joinedTurn: 1, leftTurn: 2, leaveReason: 'peace' as const },
      { civId: opponentId, side: 'defender' as const, joinedTurn: 1, leftTurn: 2, leaveReason: 'peace' as const },
    ],
    events: [{ type: 'declared' as const, turn: 1, aggressorId: civId, defenderId: opponentId }],
  };
  const warB = {
    id: `war-${civId}-${opponentId}-2`, nameTemplateIndex: 0,
    originalAggressorId: civId, originalDefenderId: opponentId,
    startTurn: 5, endTurn: 6, outcome: 'settled' as const,
    participants: [
      { civId, side: 'aggressor' as const, joinedTurn: 5, leftTurn: 6, leaveReason: 'peace' as const },
      { civId: opponentId, side: 'defender' as const, joinedTurn: 5, leftTurn: 6, leaveReason: 'peace' as const },
    ],
    events: [
      { type: 'declared' as const, turn: 5, aggressorId: civId, defenderId: opponentId },
      { type: 'city-captured' as const, turn: 5, cityId: 'capital-city', cityName: 'Their Capital', fromCivId: opponentId, toCivId: civId, wasCapital: true },
    ],
  };
  return workingStateOf({ ...state, wars: { ...state.wars, [warA.id]: warA, [warB.id]: warB } });
}

describe('diplomacy-panel rivalry rendering (#989)', () => {
  it('shows a rivalry line citing a concrete fact and turn once real qualifying history exists', () => {
    const state = withQualifyingRivalry(createTwoViewerWorld('rivalry-rendering'), HUMAN_A, AI_A);
    makeMet(state, HUMAN_A, AI_A);
    const viewing = { ...state, currentPlayer: HUMAN_A };
    const panel = createDiplomacyPanel(document.createElement('div'), viewing, { onAction: () => {}, onClose: () => {} });
    expect(panel.textContent).toContain('Longstanding Rival');
    expect(panel.textContent).toContain('captured their capital');
    expect(panel.textContent).toContain('turn 5');
  });

  it('shows no rivalry line for a civ with no shared history', () => {
    const state = createTwoViewerWorld('rivalry-rendering-none');
    makeMet(state, HUMAN_A, AI_A);
    const viewing = { ...state, currentPlayer: HUMAN_A };
    const panel = createDiplomacyPanel(document.createElement('div'), viewing, { onAction: () => {}, onClose: () => {} });
    expect(panel.textContent).not.toContain('Rival');
  });
});

// #989: rivalry is rendered directly on the existing diplomacy panel row (not
// a separate sub-panel), but it is a new fact the panel exposes -- a
// qualifying rivalry between the viewer and an opponent it derives from
// state.wars -- so it needs its own coverage per the Viewer Safety Contract.
describe('#989 rivalry through the shared diplomacy panel viewer-safety harness', () => {
  const renderedPanel: ViewerSurface<WorkingState, ReturnType<typeof domProjection>> = {
    name: 'diplomacy panel (rendered)',
    project: (state, viewerId) => {
      const viewing = { ...state, currentPlayer: viewerId };
      const panel = createDiplomacyPanel(document.createElement('div'), viewing, { onAction: () => {}, onClose: () => {} });
      return domProjection(panel);
    },
  };

  it('a real qualifying rivalry with an unmet civ never surfaces; meeting them reveals it', () => {
    const world = withQualifyingRivalry(createTwoViewerWorld('viewer-safety-rivalry'), HUMAN_A, AI_B);
    expectViewerSafety(renderedPanel, {
      world,
      viewerId: HUMAN_A,
      hidden: [
        { label: `unmet ${AI_B} renames itself`, apply: s => { owned(s.civilizations, AI_B).name = 'Hidden Dominion'; } },
        {
          label: `unmet ${AI_B} escalates the SAME rivalry further while still unmet`,
          apply: s => {
            const warId = `war-${HUMAN_A}-${AI_B}-2`;
            s.wars = { ...s.wars, [warId]: { ...s.wars![warId]!, events: [...s.wars![warId]!.events, { type: 'settlement-signed', turn: 6, termCount: 1 }] } };
          },
        },
      ],
      earned: [{ label: `${HUMAN_A} meets ${AI_B}`, apply: s => makeMet(s, HUMAN_A, AI_B) }],
    });
  });

  it('hot seat: a rivalry only HUMAN_B has actually fought stays invisible on HUMAN_A\'s panel, and only reveals on HUMAN_B\'s once HUMAN_B meets the opponent', () => {
    // The war history exists in state before contact is established (state.wars
    // is authoritative, independent of discovery) -- exactly like #991's own
    // war records can predate a viewer's knowledge of a participant.
    const world = withQualifyingRivalry(createTwoViewerWorld('viewer-safety-rivalry-hotseat'), HUMAN_B, AI_A);
    expectHotSeatDifferential(renderedPanel, {
      world,
      viewers: [HUMAN_A, HUMAN_B],
      knownOnlyTo: HUMAN_B,
      mutation: { label: `${HUMAN_B} meets ${AI_A}`, apply: s => makeMet(s, HUMAN_B, AI_A) },
    });
  });
});

describe('diplomacy-panel border tension', () => {
  function stateWithWarriorNearOutsiderCity(): { container: HTMLElement; state: GameState } {
    const fixture = makeDiplomacyFixture({ includeThirdCiv: true });
    const unit = createUnit('warrior', 'player', { q: 5, r: 0 }, fixture.state.idCounters);
    fixture.state.units[unit.id] = unit;
    owned(fixture.state.civilizations, 'player').units.push(unit.id);
    owned(fixture.state.civilizations, 'player').knownCivilizations = ['outsider'];
    return fixture;
  }

  it('tells the player their troops near a rival city are souring the rival', () => {
    const { container, state } = stateWithWarriorNearOutsiderCity();
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['6,0'] = 'fog';
    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });
    expect(panel.innerHTML).toContain('Your troops near their cities are souring their opinion of you.');
  });

  it('says nothing about a rival city the player has not found', () => {
    const { container, state } = stateWithWarriorNearOutsiderCity();
    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });
    expect(panel.innerHTML).not.toContain('souring');
  });

  it('offers a withdrawal demand only from a rival unit the player can actually see', () => {
    const { container, state } = makeDiplomacyFixture({ includeThirdCiv: true });
    const playerCity = state.cities[fixtureValue(fixtureValue(state.civilizations.player).cities[0])]!;
    const unit = createUnit('warrior', 'outsider', { q: playerCity.position.q + 1, r: playerCity.position.r }, state.idCounters);
    state.units[unit.id] = unit;
    owned(state.civilizations, 'outsider').units.push(unit.id);
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];
    owned(state.civilizations, 'outsider').knownCivilizations = ['player'];

    const hidden = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });
    expect(hidden.innerHTML).not.toContain('Demand withdrawal');

    owned(owned(state.civilizations, 'player'), 'visibility').tiles[`${unit.position.q},${unit.position.r}`] = 'visible';
    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });
    expect(panel.innerHTML).toContain('Demand withdrawal');
    expect(panel.innerHTML).toContain('Their armed units are near your cities');
  });

  it('#1830: neutralizes malicious civ colors and attribute payloads without injecting HTML elements', () => {
    const { container, state } = makeDiplomacyFixture({ includeThirdCiv: true });
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];
    owned(state.civilizations, 'outsider').color = '"><img src=x onerror=alert(1)>';

    const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {} });
    expect(panel.querySelectorAll('img, script').length).toBe(0);
    expect(panel.innerHTML).not.toContain('onerror');
    expect(panel.innerHTML).not.toContain('alert(1)');
  });
});

describe('Diplomacy panel status filters and viewer-safe counts (#1932)', () => {
  it('filters known major civs by All, At War, and Pending without leaking unmet civs', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
    const otherCivId = Object.keys(state.civilizations).find(id => id !== 'player' && id !== 'outsider')!;
    // Meet outsider and otherCivId; declare war on outsider and enqueue an incoming treaty proposal from otherCivId.
    owned(state.civilizations, 'player').knownCivilizations = ['outsider', otherCivId];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['outsider'];
    ownedDiplomacy(owned(state.civilizations, 'outsider')).atWarWith = ['player'];
    const withOffer = enqueueTreatyProposal(state, otherCivId, 'player', 'non_aggression_pact', 10).state;

    const panel = createDiplomacyPanel(container, withOffer, { onAction: () => {}, onClose: () => {} });
    const allCards = () => Array.from(panel.querySelectorAll<HTMLElement>('[data-diplo-card]'));
    const visibleCards = () => allCards().filter(card => !card.hidden);
    expect(visibleCards().length).toBeGreaterThanOrEqual(2);

    const allBtn = panel.querySelector<HTMLButtonElement>('[data-diplo-filter="all"]')!;
    const warBtn = panel.querySelector<HTMLButtonElement>('[data-diplo-filter="war"]')!;
    const pendingBtn = panel.querySelector<HTMLButtonElement>('[data-diplo-filter="pending"]')!;
    expect(allBtn.getAttribute('aria-pressed')).toBe('true');

    warBtn.click();
    expect(warBtn.getAttribute('aria-pressed')).toBe('true');
    expect(visibleCards()).toHaveLength(1);
    expect(visibleCards()[0]!.dataset.diploWar).toBe('true');

    pendingBtn.click();
    expect(pendingBtn.getAttribute('aria-pressed')).toBe('true');
    expect(visibleCards()).toHaveLength(1);
    expect(visibleCards()[0]!.dataset.diploPending).toBe('true');

    allBtn.click();
    expect(allBtn.getAttribute('aria-pressed')).toBe('true');
    expect(visibleCards().length).toBe(allCards().length);
  });

  it('disarms a previously armed break-treaty button when another is armed and skips detached buttons on timeout', () => {
    vi.useFakeTimers();
    try {
      const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
      document.body.appendChild(container);
      try {
        const otherCivId = Object.keys(state.civilizations).find(id => id !== 'player' && id !== 'outsider')!;
        owned(state.civilizations, 'player').knownCivilizations = ['outsider', otherCivId];
        ownedDiplomacy(owned(state.civilizations, 'player')).treaties = [
          { type: 'non_aggression_pact', civA: 'player', civB: 'outsider', turnsRemaining: 10 },
          { type: 'open_borders', civA: 'player', civB: otherCivId, turnsRemaining: 10 },
        ];
        const onBreakTreaty = vi.fn();
        const panel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {}, onBreakTreaty });
        const buttons = Array.from(panel.querySelectorAll<HTMLButtonElement>('.diplo-break-treaty'));
        expect(buttons).toHaveLength(2);
        const [firstBtn, secondBtn] = buttons as [HTMLButtonElement, HTMLButtonElement];

        firstBtn.click();
        expect(firstBtn.textContent).toBe('Confirm?');

        // Arming the second button immediately disarms the first.
        secondBtn.click();
        expect(firstBtn.textContent).toBe('Break');
        expect(secondBtn.textContent).toBe('Confirm?');

        // Detaching the panel externally prevents the 3s timeout from mutating the detached button.
        panel.remove();
        vi.advanceTimersByTime(3100);
        expect(secondBtn.textContent).toBe('Confirm?');
        expect(onBreakTreaty).not.toHaveBeenCalled();

        // Closing via the panel's own close button cancels any armed break-treaty timer immediately.
        const secondPanel = createDiplomacyPanel(container, state, { onAction: () => {}, onClose: () => {}, onBreakTreaty });
        const armedBtn = secondPanel.querySelector<HTMLButtonElement>('.diplo-break-treaty')!;
        armedBtn.click();
        expect(vi.getTimerCount()).toBe(1);
        const closeBtn = Array.from(secondPanel.querySelectorAll('button')).find(b => b.textContent === '✕')!;
        closeBtn.click();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        container.remove();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('reopening tears down an existing diplomacy panel with its armed timer and guards detached/repeated action clicks', () => {
    vi.useFakeTimers();
    try {
      const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player' });
      document.body.appendChild(container);
      try {
        const otherCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
        owned(state.civilizations, 'player').knownCivilizations = [otherCivId];
        ownedDiplomacy(owned(state.civilizations, 'player')).treaties = [
          { type: 'non_aggression_pact', civA: 'player', civB: otherCivId, turnsRemaining: 10 },
        ];
        const firstClose = vi.fn();
        const firstBreak = vi.fn();
        const firstPanel = createDiplomacyPanel(container, state, {
          onAction: () => {},
          onClose: firstClose,
          onBreakTreaty: firstBreak,
        });
        const firstBreakBtn = firstPanel.querySelector<HTMLButtonElement>('.diplo-break-treaty')!;
        const firstCloseBtn = firstPanel.querySelector<HTMLButtonElement>('#diplo-close')!;
        firstBreakBtn.click();
        expect(vi.getTimerCount()).toBe(1);

        // Reopening replaces the previous panel and cancels its armed 3s break-treaty timer immediately.
        const secondClose = vi.fn();
        const secondPanel = createDiplomacyPanel(container, state, {
          onAction: () => {},
          onClose: secondClose,
          onBreakTreaty: vi.fn(),
        });
        expect(container.querySelectorAll('#diplomacy-panel')).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);

        // Clicking retained buttons from the replaced panel must be ignored.
        firstBreakBtn.click();
        firstCloseBtn.click();
        expect(firstBreak).not.toHaveBeenCalled();
        expect(firstClose).not.toHaveBeenCalled();

        // Double-clicking the active close button fires onClose only once.
        const secondCloseBtn = secondPanel.querySelector<HTMLButtonElement>('#diplo-close')!;
        secondCloseBtn.click();
        secondCloseBtn.click();
        expect(secondClose).toHaveBeenCalledTimes(1);
      } finally {
        container.remove();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('War goal, settlement offer, and war conference modal UX (#1932)', () => {
  it('wires modal contract and accessible labels on war goal, settlement offer, and war conference panels', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player' });
    const opponentId = Object.keys(state.civilizations).find(id => id !== 'player')!;
    owned(state.civilizations, 'player').knownCivilizations = [opponentId];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [opponentId];
    ownedDiplomacy(owned(state.civilizations, opponentId)).atWarWith = ['player'];
    const withWar = declareWarRecord(state, 'player', opponentId, state.turn);
    const warId = Object.keys(withWar.wars!)[0]!;

    openWarGoalPanel(container, withWar, opponentId, () => {});
    const warGoalPanel = container.querySelector('#war-goal-panel') as HTMLElement;
    expect(warGoalPanel.getAttribute('data-modal')).toBe('true');
    expect(warGoalPanel.getAttribute('aria-labelledby')).toBe('war-goal-panel-title');
    const warGoalClose = warGoalPanel.querySelector('[aria-label="Close war goal panel"]') as HTMLButtonElement;
    expect(warGoalClose.getAttribute('data-modal-cancel')).toBe('true');
    expect(warGoalClose.getAttribute('data-modal-initial-focus')).toBe('true');

    openSettlementOfferPanel(container, withWar, opponentId, () => {});
    const settlementPanel = container.querySelector('#settlement-offer-panel') as HTMLElement;
    expect(settlementPanel.getAttribute('data-modal')).toBe('true');
    expect(settlementPanel.getAttribute('aria-labelledby')).toBe('settlement-offer-panel-title');
    expect(settlementPanel.querySelector('[aria-label="Close settlement offer"]')).not.toBeNull();
    const cancelBtn = Array.from(settlementPanel.querySelectorAll('button')).find(b => b.textContent === 'Cancel') as HTMLButtonElement;
    expect(cancelBtn.getAttribute('data-modal-cancel')).toBe('true');
    expect(cancelBtn.getAttribute('data-modal-initial-focus')).toBe('true');

    const slider = settlementPanel.querySelector<HTMLInputElement>('input[type="range"]')!;
    expect(slider.getAttribute('aria-label')).toBe('Gold reparations amount');
    expect(slider.style.minHeight).toBe('44px');

    const summary = settlementPanel.querySelector<HTMLElement>('[data-settlement-summary]')!;
    expect(summary.textContent).toBe('Offer summary: Unconditional white peace');
    const repCheckbox = settlementPanel.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    repCheckbox.checked = true;
    repCheckbox.dispatchEvent(new Event('change'));
    expect(summary.textContent).toBe('Offer summary: 1 term selected');
    repCheckbox.checked = false;
    repCheckbox.dispatchEvent(new Event('change'));
    expect(summary.textContent).toBe('Offer summary: Unconditional white peace');

    openWarConferencePanel(container, withWar, opponentId, warId, () => {});
    const conferencePanel = container.querySelector('#war-conference-panel') as HTMLElement;
    expect(conferencePanel.getAttribute('data-modal')).toBe('true');
    expect(conferencePanel.getAttribute('aria-labelledby')).toBe('war-conference-panel-title');
    const conferenceClose = conferencePanel.querySelector('[aria-label="Close war conference"]') as HTMLButtonElement;
    expect(conferenceClose.getAttribute('data-modal-cancel')).toBe('true');
    const negotiateBtn = Array.from(conferencePanel.querySelectorAll('button')).find(b => b.textContent === 'Build Settlement Offer') as HTMLButtonElement;
    expect(negotiateBtn.getAttribute('data-modal-initial-focus')).toBe('true');

    const withEmptyEvents: GameState = {
      ...withWar,
      wars: {
        ...withWar.wars,
        [warId]: { ...withWar.wars![warId]!, events: [] },
      },
    };
    openWarConferencePanel(container, withEmptyEvents, opponentId, warId, () => {});
    const emptyEventsPanel = container.querySelector('#war-conference-panel') as HTMLElement;
    expect(emptyEventsPanel.textContent).toContain('No major recorded events yet.');
  });

  it('ignores retained action clicks after war-goal, settlement-offer, or war-conference panels are replaced, and deduplicates repeated settlement term changes', () => {
    const { container, state } = makeDiplomacyFixture({ currentPlayer: 'player' });
    const opponentId = Object.keys(state.civilizations).find(id => id !== 'player')!;
    owned(state.civilizations, 'player').knownCivilizations = [opponentId];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [opponentId];
    ownedDiplomacy(owned(state.civilizations, opponentId)).atWarWith = ['player'];
    const withWar = declareWarRecord(state, 'player', opponentId, state.turn);
    const warId = Object.keys(withWar.wars!)[0]!;

    // War goal panel: replacing it invalidates retained Declare button.
    const firstDeclare = vi.fn();
    openWarGoalPanel(container, withWar, opponentId, firstDeclare);
    const staleDeclareBtn = Array.from(container.querySelectorAll('#war-goal-panel button'))
      .find(b => b.textContent === 'Declare') as HTMLButtonElement;
    openWarGoalPanel(container, withWar, opponentId, vi.fn());
    staleDeclareBtn.click();
    expect(firstDeclare).not.toHaveBeenCalled();

    // Settlement offer panel: duplicate checked change events must not duplicate terms; replaced panel ignores Send Offer.
    const firstPropose = vi.fn();
    openSettlementOfferPanel(container, withWar, opponentId, firstPropose);
    const firstSettlementPanel = container.querySelector('#settlement-offer-panel') as HTMLElement;
    const staleSendBtn = Array.from(firstSettlementPanel.querySelectorAll('button'))
      .find(b => b.textContent === 'Send Offer') as HTMLButtonElement;

    const secondPropose = vi.fn();
    openSettlementOfferPanel(container, withWar, opponentId, secondPropose);
    staleSendBtn.click();
    expect(firstPropose).not.toHaveBeenCalled();

    const activeSettlement = container.querySelector('#settlement-offer-panel') as HTMLElement;
    const repCheckbox = activeSettlement.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    repCheckbox.checked = true;
    repCheckbox.dispatchEvent(new Event('change'));
    repCheckbox.dispatchEvent(new Event('change'));
    const activeSendBtn = Array.from(activeSettlement.querySelectorAll('button'))
      .find(b => b.textContent === 'Send Offer') as HTMLButtonElement;
    activeSendBtn.click();
    expect(secondPropose).toHaveBeenCalledTimes(1);
    expect(secondPropose.mock.calls[0]![0]).toHaveLength(1);

    // War conference panel: detached Build Settlement Offer button must not open a stale settlement panel.
    openWarConferencePanel(container, withWar, opponentId, warId, vi.fn());
    const confPanel = container.querySelector('#war-conference-panel') as HTMLElement;
    const staleNegotiateBtn = Array.from(confPanel.querySelectorAll('button'))
      .find(b => b.textContent === 'Build Settlement Offer') as HTMLButtonElement;
    confPanel.remove();
    staleNegotiateBtn.click();
    expect(container.querySelector('#settlement-offer-panel')).toBeNull();
  });

  it('deduplicates across containers, tears down child sub-panels on close, and ignores stale sub-panel or filter clicks', () => {
    const { state } = makeDiplomacyFixture({ currentPlayer: 'player', includeThirdCiv: true });
    const otherCivIds = Object.keys(state.civilizations).filter(id => id !== 'player');
    const opponentId = otherCivIds[0]!;
    owned(state.civilizations, 'player').knownCivilizations = otherCivIds;
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [opponentId];
    ownedDiplomacy(owned(state.civilizations, opponentId)).atWarWith = ['player'];

    const containerA = document.createElement('div');
    const containerB = document.createElement('div');
    document.body.append(containerA, containerB);
    try {
      const onDeclareA = vi.fn();
      const onProposeA = vi.fn();
      const panelA = createDiplomacyPanel(containerA, state, {
        onAction: () => {},
        onClose: () => {},
        onDeclareWarGoal: onDeclareA,
        onProposeSettlement: onProposeA,
      });

      const warFilterA = panelA.querySelector<HTMLButtonElement>('[data-diplo-filter="war"]')!;
      panelA.querySelector<HTMLButtonElement>('.diplo-open-war-goal')!.click();
      expect(document.querySelector('#war-goal-panel')).not.toBeNull();
      const staleDeclareBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('#war-goal-panel button'))
        .find(b => b.textContent === 'Declare')!;

      // Reopening diplomacy in another container deduplicates and tears down child sub-panels.
      createDiplomacyPanel(containerB, state, {
        onAction: () => {},
        onClose: () => {},
      });
      expect(document.querySelectorAll('#diplomacy-panel')).toHaveLength(1);
      expect(document.querySelector('#war-goal-panel')).toBeNull();

      warFilterA.click();
      expect(warFilterA.getAttribute('aria-pressed')).toBe('false');
      staleDeclareBtn.click();
      expect(onDeclareA).not.toHaveBeenCalled();

      // External detachment of the diplomacy panel also blocks late settlement-offer callbacks.
      const onProposeB = vi.fn();
      const panelB = createDiplomacyPanel(containerB, state, {
        onAction: () => {},
        onClose: () => {},
        onProposeSettlement: onProposeB,
      });
      panelB.querySelector<HTMLButtonElement>('.diplo-open-settlement')!.click();
      const sendOfferBtn = Array.from(containerB.querySelectorAll<HTMLButtonElement>('#settlement-offer-panel button'))
        .find(b => b.textContent === 'Send Offer')!;
      panelB.remove();
      sendOfferBtn.click();
      expect(onProposeB).not.toHaveBeenCalled();
    } finally {
      containerA.remove();
      containerB.remove();
    }
  });

  it('deduplicates diplomacy sub-panels across containers and ignores detached settlement input events', () => {
    const { container: firstContainer, state } = makeDiplomacyFixture({ currentPlayer: 'player' });
    const secondContainer = document.createElement('div');
    document.body.append(firstContainer, secondContainer);
    try {
      const opponentId = Object.keys(state.civilizations).find(id => id !== 'player')!;
      owned(state.civilizations, 'player').knownCivilizations = [opponentId];
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [opponentId];
      ownedDiplomacy(owned(state.civilizations, opponentId)).atWarWith = ['player'];
      const withWar = declareWarRecord(state, 'player', opponentId, state.turn);
      const warId = Object.keys(withWar.wars!)[0]!;

      openWarGoalPanel(firstContainer, withWar, opponentId, vi.fn());
      openWarGoalPanel(secondContainer, withWar, opponentId, vi.fn());
      expect(document.querySelectorAll('#war-goal-panel')).toHaveLength(1);
      expect(firstContainer.querySelector('#war-goal-panel')).toBeNull();

      openWarConferencePanel(firstContainer, withWar, opponentId, warId, vi.fn());
      openWarConferencePanel(secondContainer, withWar, opponentId, warId, vi.fn());
      expect(document.querySelectorAll('#war-conference-panel')).toHaveLength(1);
      expect(firstContainer.querySelector('#war-conference-panel')).toBeNull();

      openSettlementOfferPanel(firstContainer, withWar, opponentId, vi.fn());
      const detachedPanel = firstContainer.querySelector('#settlement-offer-panel') as HTMLElement;
      const staleCheckbox = detachedPanel.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      const staleRange = detachedPanel.querySelector<HTMLInputElement>('input[type="range"]')!;
      const summaryBefore = detachedPanel.textContent;

      openSettlementOfferPanel(secondContainer, withWar, opponentId, vi.fn());
      expect(document.querySelectorAll('#settlement-offer-panel')).toHaveLength(1);
      expect(firstContainer.querySelector('#settlement-offer-panel')).toBeNull();

      // Mutating controls on the replaced detached panel must not update summary or label text.
      staleCheckbox.checked = true;
      staleCheckbox.dispatchEvent(new Event('change'));
      staleRange.value = '150';
      staleRange.dispatchEvent(new Event('input'));
      expect(detachedPanel.textContent).toBe(summaryBefore);
    } finally {
      firstContainer.remove();
      secondContainer.remove();
    }
  });
});
