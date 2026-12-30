import type { WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { panelViews } from '@/adapters/ui/panel-views';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import { createGameSession } from '@/application/game-session';
import { grantTestResourceAccess } from '../../helpers/resource-access-fixtures';
import { enqueuePeaceRequest, enqueueTreatyProposal } from '@/domain/diplomacy/diplomacy-requests.commands';
import { enqueueSettlementOffer } from '@/systems/settlement-system';
import { signTreaty } from '@/domain/diplomacy/diplomacy-treaties.commands';
import { ALLIANCE_TECHS } from '@/domain/diplomacy/diplomacy-actions.rules';
import { DIPLOMATIC_ACTION_DENIAL_MESSAGES, DIPLOMATIC_REQUEST_DENIAL_MESSAGES } from '@/domain/diplomacy/diplomacy.commands';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { getMarketProcurementPolicy, refreshMarketOffers, setMarketProcurementPolicy } from '@/domain/economy/resource-market-offers.commands';
import * as saveManager from '@/adapters/storage/save-manager';
import type { City, GameState, HexCoord } from '@/core/types';
import {
  createDiplomacyActionsController,
  type DiplomacyActionsControllerDeps,
} from '@/application/controllers/diplomacy-actions-controller';

// createNewGame only seeds a settler for major civs (minor civs start with an
// already-founded city) -- tests exercising a real player/AI-owned city must
// found one by hand. Field set matches faction-system.test.ts's makeCity.
function placeCity(state: WorkingState, id: string, owner: string, position: HexCoord, overrides: Partial<City> = {}): City {
  const city: City = {
    id, name: id, owner, position,
    population: 4, food: 0, foodNeeded: 20,
    buildings: [], productionQueue: [], productionProgress: 0,
    ownedTiles: [], workedTiles: [],
    focus: 'balanced', maturity: 'outpost',
    unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
    ...overrides,
  };
  state.cities[id] = city;
  if (!owned(state.civilizations, owner).cities.includes(id)) owned(state.civilizations, owner).cities.push(id);
  return city;
}

vi.mock('@/adapters/ui/establish-route-panel', () => ({
  openEstablishRoutePanel: vi.fn(),
}));
import { openEstablishRoutePanel } from '@/adapters/ui/establish-route-panel';
import { createModuleBackedSaveRepository } from '../../helpers/module-backed-save-repository';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

function makeFixture(seed = 'diplomacy-actions-controller'): { state: WorkingState; aiCivId: string; mcId: string } {
  const state = createNewGame(undefined, seed, 'small');
  state.currentPlayer = 'player';
  state.pendingDiplomacyRequests = [];
  const aiCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
  const mcId = fixtureValue(Object.keys(state.minorCivs)[0]);
  return { state, aiCivId, mcId };
}

/** #1221: the executor enforces the same unlock gate the panel does, so an alliance test must have earned it. */
function grantAllianceUnlock(state: GameState): void {
  owned(owned(state.civilizations, 'player'), 'techState').completed.push(...ALLIANCE_TECHS);
}

function makeDeps(state: GameState, overrides: Partial<DiplomacyActionsControllerDeps> = {}) {
  const deps = {
    session: createGameSession(state),
    saves: createModuleBackedSaveRepository(),
    bus: new EventBus(),
    renderLoop: { setGameState: vi.fn() },
    hud: { update: vi.fn() },
    selectionController: { selectUnit: vi.fn() },
    uiLayer: document.createElement('div'),
    panelViews,
    showNotification: vi.fn(),
    openDiplomacyPanel: vi.fn(),
    ...overrides,
  };
  // Mirrors bootstrap.ts: the renderer and HUD are session subscribers, so every
  // handler publishes through `commit`/`batch` rather than refreshing by hand (#1015).
  deps.session.subscribe(next => deps.renderLoop.setGameState(next));
  deps.session.subscribe(() => deps.hud.update());
  return deps;
}

function build(state: GameState, overrides: Partial<DiplomacyActionsControllerDeps> = {}) {
  const deps = makeDeps(state, overrides);
  const controller = createDiplomacyActionsController(deps);
  return { deps, controller };
}

describe('DiplomacyActionsController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('handleDiplomaticAction', () => {
    it('request_peace to an AI that consents ends the war and tells the player peace was made', () => {
      const { state, aiCivId } = makeFixture('diplomatic-action-peace');
      owned(state.civilizations, 'player').knownCivilizations = [aiCivId];
      owned(state.civilizations, aiCivId).knownCivilizations = ['player'];
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [aiCivId];
      ownedDiplomacy(owned(state.civilizations, aiCivId)).atWarWith = ['player'];
      const { deps, controller } = build(state);

      controller.handleDiplomaticAction(aiCivId, 'request_peace');

      expect(deps.session.getState().pendingDiplomacyRequests).toEqual([]);
      expect(fixtureValue(deps.session.getState().civilizations.player).diplomacy.atWarWith).not.toContain(aiCivId);
      expect(deps.renderLoop.setGameState).toHaveBeenCalledWith(deps.session.getState());
      expect(deps.hud.update).toHaveBeenCalledTimes(1);
      expect(deps.openDiplomacyPanel).toHaveBeenCalledTimes(1);
      // #901 review: the war is already over -- an affirmative "peace made", not
      // the misleading "Peace requested." the human->human queue path uses.
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('Peace made with'), 'success');
    });

    it('declare_war applies the opportunistic-war-penalty check and shows the generic action message', () => {
      const { state, aiCivId } = makeFixture('diplomatic-action-war');
      // #435 guard: declare_war requires the two civs to have already met.
      owned(state.civilizations, 'player').knownCivilizations = [aiCivId];
      const { deps, controller } = build(state);

      controller.handleDiplomaticAction(aiCivId, 'declare_war');

      expect(fixtureValue(deps.session.getState().civilizations.player).diplomacy.atWarWith).toContain(aiCivId);
      expect(deps.showNotification).toHaveBeenCalledWith('Diplomatic action: declare war', 'info');
    });

    it('request_peace tells the player when the AI target refuses consent', () => {
      const { state, aiCivId } = makeFixture('diplomatic-action-peace-refused');
      owned(state.civilizations, 'player').knownCivilizations = [aiCivId];
      owned(state.civilizations, aiCivId).knownCivilizations = ['player'];
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [aiCivId];
      ownedDiplomacy(owned(state.civilizations, aiCivId)).atWarWith = ['player'];
      ownedDiplomacy(owned(state.civilizations, aiCivId)).relationships.player = -50;
      const { deps, controller } = build(state);

      controller.handleDiplomaticAction(aiCivId, 'request_peace');

      expect(fixtureValue(deps.session.getState().civilizations.player).diplomacy.atWarWith).toContain(aiCivId);
      expect(deps.showNotification).toHaveBeenCalledWith(
        expect.stringContaining('unwilling to make peace'),
        'warning',
      );
    });

    it('surfaces an AI refusal of a bilateral treaty instead of a false affirmative', () => {
      const { state, aiCivId } = makeFixture('diplomatic-action-treaty-declined');
      owned(state.civilizations, 'player').knownCivilizations = [aiCivId];
      owned(state.civilizations, aiCivId).knownCivilizations = ['player'];
      ownedDiplomacy(owned(state.civilizations, 'player')).relationships[aiCivId] = 0;
      ownedDiplomacy(owned(state.civilizations, aiCivId)).relationships.player = 0;
      grantAllianceUnlock(state);
      const { deps, controller } = build(state);

      controller.handleDiplomaticAction(aiCivId, 'alliance');

      expect(fixtureValue(deps.session.getState().civilizations.player).diplomacy.treaties).toHaveLength(0);
      expect(deps.showNotification).toHaveBeenCalledWith(
        expect.stringContaining('declined'),
        'warning',
      );
    });

    it('#1221: a treaty the civilization has not unlocked is refused with its own copy and changes nothing', () => {
      const { state, aiCivId } = makeFixture('diplomatic-action-locked-treaty');
      owned(state.civilizations, 'player').knownCivilizations = [aiCivId];
      owned(state.civilizations, aiCivId).knownCivilizations = ['player'];
      const { deps, controller } = build(state);

      controller.handleDiplomaticAction(aiCivId, 'alliance');

      expect(deps.showNotification).toHaveBeenCalledWith(DIPLOMATIC_ACTION_DENIAL_MESSAGES['not-yet-unlocked'], 'warning');
      expect(fixtureValue(deps.session.getState().civilizations.player).diplomacy.treaties).toHaveLength(0);
      expect(deps.session.getState().pendingDiplomacyRequests).toHaveLength(0);
    });

    it('#901 review: a bilateral treaty to a HUMAN co-player reports it as proposed, not signed', () => {
      const { state, aiCivId } = makeFixture('diplomatic-action-treaty-human-target');
      owned(state.civilizations, aiCivId).isHuman = true; // hot-seat co-player
      owned(state.civilizations, 'player').knownCivilizations = [aiCivId];
      owned(state.civilizations, aiCivId).knownCivilizations = ['player'];
      grantAllianceUnlock(state);
      const { deps, controller } = build(state);

      controller.handleDiplomaticAction(aiCivId, 'alliance');

      // nothing signed -- a recipient-owned proposal is queued
      expect(fixtureValue(deps.session.getState().civilizations.player).diplomacy.treaties).toHaveLength(0);
      expect(deps.session.getState().pendingDiplomacyRequests).toContainEqual(
        expect.objectContaining({ type: 'treaty', treatyType: 'alliance', fromCivId: 'player', toCivId: aiCivId }),
      );
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('proposed to'), 'info');
      expect(deps.showNotification).not.toHaveBeenCalledWith(expect.stringContaining('Diplomatic action'), expect.anything());
    });

    it('#901 review: a bilateral treaty an AI ACCEPTS this turn shows no generic controller toast (the treaty-accepted event owns that feedback)', () => {
      const { state } = makeFixture('diplomatic-action-treaty-accepted');
      // egypt has personality.diplomacyFocus 0.7 > 0.5, so an alliance at rel > 40 is accepted
      const baseAi = fixtureValue(state.civilizations[Object.keys(state.civilizations).find(id => id !== 'player')!]);
      const baseSettler = fixtureValue(state.units[fixtureValue(baseAi.units.find(id => state.units[id]?.type === 'settler'))]);
      state.units['ai-egypt-settler'] = { ...baseSettler, id: 'ai-egypt-settler', owner: 'ai-egypt' };
      state.civilizations['ai-egypt'] = {
        ...baseAi,
        id: 'ai-egypt', civType: 'egypt', isHuman: false,
        cities: [], units: ['ai-egypt-settler'],
        knownCivilizations: ['player'],
        diplomacy: { ...fixtureValue(state.civilizations.player).diplomacy, relationships: { player: 50 }, atWarWith: [], treaties: [], events: [] },
      };
      owned(state.civilizations, 'player').knownCivilizations = ['ai-egypt'];
      ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-egypt'] = 50;
      grantAllianceUnlock(state);
      const { deps, controller } = build(state);

      controller.handleDiplomaticAction('ai-egypt', 'alliance');

      expect(fixtureValue(deps.session.getState().civilizations.player).diplomacy.treaties).toContainEqual(
        expect.objectContaining({ type: 'alliance' }),
      );
      expect(deps.showNotification).not.toHaveBeenCalled();
    });

    it('#901 review: proposing a treaty a reciprocal pending proposal already covers points the player at the panel, not a false decline', () => {
      const { state, aiCivId } = makeFixture('diplomatic-action-treaty-reciprocal');
      owned(state.civilizations, aiCivId).isHuman = true;
      owned(state.civilizations, 'player').knownCivilizations = [aiCivId];
      owned(state.civilizations, aiCivId).knownCivilizations = ['player'];
      // the co-player already proposed an alliance to us
      grantAllianceUnlock(state);
      const seeded = enqueueTreatyProposal(state, aiCivId, 'player', 'alliance', -1).state;
      const { deps, controller } = build(seeded);

      controller.handleDiplomaticAction(aiCivId, 'alliance');

      expect(deps.session.getState()).toBe(seeded);
      expect(deps.showNotification).toHaveBeenCalledWith(
        DIPLOMATIC_ACTION_DENIAL_MESSAGES['treaty-proposal-pending'],
        'info',
      );
      expect(deps.showNotification).not.toHaveBeenCalledWith(expect.stringContaining('declined'), expect.anything());
    });
  });

  describe('handleAcceptPeaceRequest / handleRejectPeaceRequest', () => {
    function warFixture(seed: string) {
      const { state, aiCivId } = makeFixture(seed);
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [aiCivId];
      ownedDiplomacy(owned(state.civilizations, aiCivId)).atWarWith = ['player'];
      const withRequest = enqueuePeaceRequest(state, aiCivId, 'player').state;
      const requestId = fixtureValue(withRequest.pendingDiplomacyRequests![0]).id;
      return { state: withRequest, aiCivId, requestId };
    }

    it('accepting clears the request, ends the war, refreshes the panel, and confirms', () => {
      const { state, aiCivId, requestId } = warFixture('accept-peace');
      const { deps, controller } = build(state);

      controller.handleAcceptPeaceRequest(requestId);

      expect(deps.session.getState().pendingDiplomacyRequests).toEqual([]);
      expect(fixtureValue(deps.session.getState().civilizations.player).diplomacy.atWarWith).not.toContain(aiCivId);
      expect(deps.openDiplomacyPanel).toHaveBeenCalledTimes(1);
      expect(deps.showNotification).toHaveBeenCalledWith('Peace accepted.', 'success');
    });

    it('rejecting clears the request but keeps the war active', () => {
      const { state, aiCivId, requestId } = warFixture('reject-peace');
      const { deps, controller } = build(state);

      controller.handleRejectPeaceRequest(requestId);

      expect(deps.session.getState().pendingDiplomacyRequests).toEqual([]);
      expect(fixtureValue(deps.session.getState().civilizations.player).diplomacy.atWarWith).toContain(aiCivId);
      expect(deps.openDiplomacyPanel).toHaveBeenCalledTimes(1);
      expect(deps.showNotification).toHaveBeenCalledWith('Peace request rejected.', 'info');
    });
  });

  it('does not publish or announce success when live settlement terms are no longer payable', () => {
    const { state, aiCivId } = makeFixture('stale-settlement');
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [aiCivId];
    ownedDiplomacy(owned(state.civilizations, aiCivId)).atWarWith = ['player'];
    owned(state.civilizations, 'player').gold = 50;
    const offer = enqueueSettlementOffer(state, aiCivId, 'player', [
      { kind: 'reparations', fromCivId: 'player', toCivId: aiCivId, goldAmount: 50 },
    ]).state;
    const request = fixtureValue(offer.pendingDiplomacyRequests?.[0]);
    const { deps, controller } = build(offer);
    const player = fixtureValue(offer.civilizations.player);
    deps.session.commit({ ...offer, civilizations: { ...offer.civilizations, player: { ...player, gold: 49 } } });
    const before = deps.session.getState();
    deps.renderLoop.setGameState.mockClear();
    const emit = vi.spyOn(deps.bus, 'emit');

    controller.handleAcceptSettlementOffer(request.id);

    expect(deps.session.getState()).toBe(before);
    expect(deps.renderLoop.setGameState).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(deps.showNotification).not.toHaveBeenCalled();
  });

  describe('handleAcceptTreatyProposal / handleDeclineTreatyProposal', () => {
    function proposalFixture(seed: string) {
      const { state, aiCivId } = makeFixture(seed);
      owned(state.civilizations, 'player').knownCivilizations = [aiCivId];
      owned(state.civilizations, aiCivId).knownCivilizations = ['player'];
      const withProposal = enqueueTreatyProposal(state, aiCivId, 'player', 'trade_agreement', 10).state;
      const requestId = fixtureValue(withProposal.pendingDiplomacyRequests![0]).id;
      return { state: withProposal, aiCivId, requestId };
    }

    it('accepting signs the treaty on both sides and confirms', () => {
      const { state, aiCivId, requestId } = proposalFixture('accept-treaty');
      const { deps, controller } = build(state);

      controller.handleAcceptTreatyProposal(requestId);

      const next = deps.session.getState();
      expect(next.pendingDiplomacyRequests).toEqual([]);
      expect(fixtureValue(next.civilizations.player).diplomacy.treaties.some(t => t.type === 'trade_agreement' && t.civB === aiCivId)).toBe(true);
      expect(fixtureValue(next.civilizations[aiCivId]).diplomacy.treaties.some(t => t.type === 'trade_agreement' && t.civB === 'player')).toBe(true);
      expect(deps.openDiplomacyPanel).toHaveBeenCalledTimes(1);
      expect(deps.showNotification).toHaveBeenCalledWith('Treaty signed.', 'success');
    });

    it('declining clears the proposal without signing a treaty, and tells the proposer (#901)', () => {
      const { state, aiCivId, requestId } = proposalFixture('decline-treaty');
      const { deps, controller } = build(state);
      const declined: unknown[] = [];
      deps.bus.on('diplomacy:treaty-declined', e => declined.push(e));

      controller.handleDeclineTreatyProposal(requestId);

      const next = deps.session.getState();
      expect(next.pendingDiplomacyRequests).toEqual([]);
      expect(fixtureValue(next.civilizations.player).diplomacy.treaties.some(t => t.civB === aiCivId)).toBe(false);
      expect(deps.showNotification).toHaveBeenCalledWith('Proposal declined.', 'info');
      expect(declined).toEqual([{ proposerCivId: aiCivId, targetCivId: 'player', treaty: 'trade_agreement' }]);
    });
  });

  describe('handleBreakTreaty', () => {
    it('breaks the treaty on both sides and names it in the notification', () => {
      const { state, aiCivId } = makeFixture('break-treaty');
      owned(state.civilizations, 'player').diplomacy = draftOf(signTreaty(fixtureValue(state.civilizations.player).diplomacy, 'player', aiCivId, 'trade_agreement', 10, state.turn));
      owned(state.civilizations, aiCivId).diplomacy = draftOf(signTreaty(fixtureValue(state.civilizations[aiCivId]).diplomacy, aiCivId, 'player', 'trade_agreement', 10, state.turn));
      const { deps, controller } = build(state);

      controller.handleBreakTreaty(aiCivId, 'trade_agreement');

      const next = deps.session.getState();
      expect(fixtureValue(next.civilizations.player).diplomacy.treaties.some(t => t.type === 'trade_agreement')).toBe(false);
      expect(fixtureValue(next.civilizations[aiCivId]).diplomacy.treaties.some(t => t.type === 'trade_agreement')).toBe(false);
      expect(deps.openDiplomacyPanel).toHaveBeenCalledTimes(1);
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('broken with'), 'warning');
    });

    it('is a no-op for an unknown civ id -- no commit, no notification', () => {
      const { state } = makeFixture('break-treaty-unknown');
      const { deps, controller } = build(state);

      controller.handleBreakTreaty('no-such-civ', 'trade_agreement');

      expect(deps.openDiplomacyPanel).not.toHaveBeenCalled();
      expect(deps.showNotification).not.toHaveBeenCalled();
    });
  });

  describe('handleGiftGold', () => {
    it('deducts gold, completes the quest transition, refreshes, and confirms', () => {
      const { state, mcId } = makeFixture('gift-gold');
      owned(state.civilizations, 'player').gold = 200;
      const { deps, controller } = build(state);

      controller.handleGiftGold(mcId);

      expect(fixtureValue(deps.session.getState().civilizations.player).gold).toBeLessThan(200);
      expect(deps.renderLoop.setGameState).toHaveBeenCalled();
      expect(deps.hud.update).toHaveBeenCalled();
      expect(deps.openDiplomacyPanel).toHaveBeenCalledTimes(1);
      expect(deps.showNotification).toHaveBeenCalledWith('Gift delivered.', 'info');
    });

    it('shows a warning and does not refresh when gold is insufficient', () => {
      const { state, mcId } = makeFixture('gift-gold-poor');
      owned(state.civilizations, 'player').gold = 0;
      const { deps, controller } = build(state);

      controller.handleGiftGold(mcId);

      expect(fixtureValue(deps.session.getState().civilizations.player).gold).toBe(0);
      expect(deps.openDiplomacyPanel).not.toHaveBeenCalled();
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('gold'), 'warning');
    });
  });

  describe('handleSponsorFestival', () => {
    it('deducts gold, completes the quest transition, refreshes, and confirms', () => {
      const { state, mcId } = makeFixture('sponsor-festival-ok');
      owned(owned(state.civilizations, 'player'), 'techState').completed.push('pottery');
      grantTestResourceAccess(state, 'player', ['wine']);
      owned(state.civilizations, 'player').gold = 99999;
      owned(state.minorCivs, mcId).activeQuests.player = {
        id: 'quest-festival', type: 'sponsor_festival', description: 'Sponsor a festival',
        target: { type: 'sponsor_festival', amount: 50, requiresLuxury: true }, reward: { relationshipBonus: 20 },
        progress: 0, status: 'active', turnIssued: state.turn, expiresOnTurn: state.turn + 20,
      };
      const { deps, controller } = build(state);

      controller.handleSponsorFestival(mcId);

      expect(fixtureValue(deps.session.getState().civilizations.player).gold).toBeLessThan(99999);
      expect(deps.renderLoop.setGameState).toHaveBeenCalled();
      expect(deps.hud.update).toHaveBeenCalled();
      expect(deps.openDiplomacyPanel).toHaveBeenCalledTimes(1);
      expect(deps.showNotification).toHaveBeenCalledWith('Festival sponsored.', 'success');
    });

    it('shows a warning and does not refresh when the festival is unavailable', () => {
      const { state, mcId } = makeFixture('sponsor-festival-fail');
      const { deps, controller } = build(state);

      controller.handleSponsorFestival(mcId);

      expect(deps.openDiplomacyPanel).not.toHaveBeenCalled();
      expect(deps.showNotification).toHaveBeenCalledWith(expect.any(String), 'warning');
    });
  });

  describe('handleMinorCivReparations', () => {
    it('pays reparations, reduces grievance pressure, refreshes, and confirms', () => {
      const { state, mcId } = makeFixture('reparations-ok');
      owned(state.civilizations, 'player').gold = 99999;
      owned(state.minorCivs, mcId).regionalGrievanceByCiv = {
        player: { targetCivId: 'player', pressure: 40, status: 'wary', lastUpdatedTurn: state.turn, causes: [] },
      };
      const { deps, controller } = build(state);

      controller.handleMinorCivReparations(mcId);

      expect(fixtureValue(fixtureValue(deps.session.getState().minorCivs[mcId]).regionalGrievanceByCiv!.player).pressure).toBeLessThan(40);
      expect(deps.openDiplomacyPanel).toHaveBeenCalledTimes(1);
      expect(deps.showNotification).toHaveBeenCalledWith('Reparations paid.', 'success');
    });

    it('shows a warning and does not refresh with no active grievance', () => {
      const { state, mcId } = makeFixture('reparations-fail');
      const { deps, controller } = build(state);

      controller.handleMinorCivReparations(mcId);

      expect(deps.openDiplomacyPanel).not.toHaveBeenCalled();
      expect(deps.showNotification).toHaveBeenCalledWith('No active regional grievance.', 'warning');
    });
  });

  describe('handleSendAid', () => {
    function crisisFixture(seed: string, overrides: { actorGold?: number; actorTechs?: string[]; met?: boolean } = {}) {
      const { state, aiCivId } = makeFixture(seed);
      const targetCityId = 'crisis-city';
      placeCity(state, targetCityId, aiCivId, { q: 3, r: 3 });
      if (overrides.met !== false) {
        owned(state.civilizations, 'player').knownCivilizations = [aiCivId];
      }
      owned(state.civilizations, 'player').gold = overrides.actorGold ?? 99999;
      owned(owned(state.civilizations, 'player'), 'techState').completed = overrides.actorTechs ?? ['medicine'];
      state.activeCrises = {
        'crisis-1': {
          id: 'crisis-1',
          flavorId: 'outbreak-flavor',
          archetype: 'outbreak',
          targetCivId: aiCivId,
          cityIds: [targetCityId],
          tileKeys: [],
          startedTurn: state.turn,
          stage: 'active',
          turnsInStage: 1,
        },
      };
      return { state, crisisId: 'crisis-1' };
    }

    it('pays gold, sends aid, refreshes, and confirms', () => {
      const { state, crisisId } = crisisFixture('send-aid-ok');
      const goldBefore = fixtureValue(state.civilizations.player).gold;
      const { deps, controller } = build(state);

      controller.handleSendAid(crisisId);

      expect(fixtureValue(deps.session.getState().civilizations.player).gold).toBeLessThan(goldBefore);
      expect(deps.openDiplomacyPanel).toHaveBeenCalledTimes(1);
      expect(deps.showNotification).toHaveBeenCalledWith('Aid sent.', 'success');
    });

    it('shows a generic warning and does not refresh when the actor lacks the required tech', () => {
      const { state, crisisId } = crisisFixture('send-aid-no-tech', { actorTechs: [] });
      const { deps, controller } = build(state);

      controller.handleSendAid(crisisId);

      expect(deps.openDiplomacyPanel).not.toHaveBeenCalled();
      expect(deps.showNotification).toHaveBeenCalledWith('Send Aid unavailable.', 'warning');
    });

    it('refuses aid for an unmet civilization crisis with identical generic copy and no gold debit (#2466)', () => {
      const { state, crisisId } = crisisFixture('send-aid-unmet', { met: false });
      const goldBefore = fixtureValue(state.civilizations.player).gold;
      const { deps, controller } = build(state);

      controller.handleSendAid(crisisId);

      expect(fixtureValue(deps.session.getState().civilizations.player).gold).toBe(goldBefore);
      expect(deps.openDiplomacyPanel).not.toHaveBeenCalled();
      expect(deps.showNotification).toHaveBeenCalledWith('Send Aid unavailable.', 'warning');
    });
  });

  describe('handleMinorCivWarPeace', () => {
    it('declares war on a city-state when not currently at war', () => {
      const { state, mcId } = makeFixture('mc-war');
      const { deps, controller } = build(state);

      controller.handleMinorCivWarPeace(mcId, false);

      expect(fixtureValue(deps.session.getState().civilizations.player).diplomacy.atWarWith).toContain(mcId);
      expect(deps.openDiplomacyPanel).toHaveBeenCalledTimes(1);
      expect(deps.showNotification).toHaveBeenCalledWith('War declared on city-state!', 'warning');
    });

    it('makes peace with a city-state when currently at war', () => {
      const { state, mcId } = makeFixture('mc-peace');
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [mcId];
      const { deps, controller } = build(state);

      controller.handleMinorCivWarPeace(mcId, true);

      expect(fixtureValue(deps.session.getState().civilizations.player).diplomacy.atWarWith).not.toContain(mcId);
      expect(deps.showNotification).toHaveBeenCalledWith('Peace with city-state', 'success');
    });

    it('is a no-op for an unknown minor civ -- no refresh, no notification', () => {
      const { state } = makeFixture('mc-war-unknown');
      const { deps, controller } = build(state);

      controller.handleMinorCivWarPeace('no-such-mc', false);

      expect(deps.openDiplomacyPanel).not.toHaveBeenCalled();
      expect(deps.showNotification).not.toHaveBeenCalled();
    });
  });

  describe('handleAppeaseFaction', () => {
    it('spends gold, clears unrest, and returns the updated state', () => {
      const { state } = makeFixture('appease-ok');
      const cityId = 'player-city';
      placeCity(state, cityId, 'player', { q: 1, r: 1 }, { unrestLevel: 1 });
      owned(state.civilizations, 'player').gold = 99999;
      const { deps, controller } = build(state);

      const result = controller.handleAppeaseFaction(cityId);

      expect(result).toBe(deps.session.getState());
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('appeased'), 'success');
    });

    it('returns state unchanged and warns for a city with no unrest', () => {
      const { state } = makeFixture('appease-none');
      const cityId = 'player-city';
      placeCity(state, cityId, 'player', { q: 1, r: 1 });
      const { deps, controller } = build(state);
      const before = deps.session.getState();

      const result = controller.handleAppeaseFaction(cityId);

      expect(result).toBe(before);
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('no unrest'), 'warning');
    });

    it('returns state unchanged for an unknown city id, without notifying', () => {
      const { state } = makeFixture('appease-unknown');
      const { deps, controller } = build(state);
      const before = deps.session.getState();

      const result = controller.handleAppeaseFaction('no-such-city');

      expect(result).toBe(before);
      expect(deps.showNotification).not.toHaveBeenCalled();
    });
  });

  describe('handleConcedeToMovement', () => {
    it('spends gold, grants a charter, emits faction events, refreshes, and returns the updated state', () => {
      const { state } = makeFixture('concede-ok');
      const cityId = 'player-city';
      placeCity(state, cityId, 'player', { q: 1, r: 1 }, { unrestLevel: 1 });
      owned(state.civilizations, 'player').gold = 99999;
      const bus = new EventBus();
      const emitSpy = vi.spyOn(bus, 'emit');
      const { deps, controller } = build(state, { bus });

      const result = controller.handleConcedeToMovement(cityId);

      expect(result).toBe(deps.session.getState());
      expect(emitSpy).toHaveBeenCalledWith('faction:unrest-resolved', { cityId, owner: 'player' });
      expect(emitSpy).toHaveBeenCalledWith('faction:concession-made', { cityId, owner: 'player', concessionType: 'charter' });
      expect(deps.renderLoop.setGameState).toHaveBeenCalled();
      expect(deps.hud.update).toHaveBeenCalled();
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringContaining('charter'), 'success');
    });

    it('returns state unchanged for an unknown city id, without notifying', () => {
      const { state } = makeFixture('concede-unknown');
      const { deps, controller } = build(state);
      const before = deps.session.getState();

      const result = controller.handleConcedeToMovement('no-such-city');

      expect(result).toBe(before);
      expect(deps.showNotification).not.toHaveBeenCalled();
    });
  });

  describe('handleEstablishRoute', () => {
    it.each([
      { name: 'editing the floor', edits: { treasuryFloor: 32 }, floor: 32, budget: 48 },
      { name: 'keeping the policy', edits: {}, floor: 27, budget: 48 },
      { name: 'removing the budget', edits: { roundBudget: null }, floor: 27, budget: undefined },
    ])('preserves prior spend and the empire price cap when $name', ({ edits, floor, budget }) => {
      const { state } = makeFixture('establish-route');
      const destination = Object.keys(state.cities)[0];
      const start = Object.values(state.units).find(unit => unit.owner === 'player')!.position;
      const origin = placeCity(state, 'player-city', 'player', start);
      const trader = createUnit('caravan', 'player', start, state.idCounters);
      state.units[trader.id] = trader;
      for (const key of Object.keys(state.map.tiles)) owned(owned(state.civilizations, 'player'), 'visibility').tiles[key] = 'visible';
      const policy = { maxUnitPrice: 15, treasuryFloor: 27, roundBudget: 48, spentThisTurn: 35 };
      const { deps, controller } = build(setMarketProcurementPolicy(refreshMarketOffers(state), 'player', policy));

      controller.handleEstablishRoute(trader.id);
      const onEstablish = vi.mocked(openEstablishRoutePanel).mock.calls[0]![3];
      deps.session.commit(setMarketProcurementPolicy(deps.session.getState(), 'player', { ...policy, spentThisTurn: 39 }));
      const orders = [{ goodId: 'resource:iron' as const, targetQuantity: 6, maxUnitPrice: 9 }];
      onEstablish(fixtureValue(destination), origin.id, 'commerce', { procurement: { orders }, detourRounds: 2, ...edits });

      const result = deps.session.getState();
      expect(result.marketplace?.tradeRoutes.find(route => route.toCityId === destination)?.procurement?.orders).toEqual(orders);
      expect(getMarketProcurementPolicy(result, 'player')).toEqual({
        maxUnitPrice: 15, treasuryFloor: floor, roundBudget: budget, spentThisTurn: 39,
      });
    });

    it('refuses to open the chooser from a stale route setup action for a spent trader', () => {
      const { state } = makeFixture('spent-trader');
      const start = Object.values(state.units).find(unit => unit.owner === 'player')!.position;
      const trader = { ...createUnit('caravan', 'player', start, state.idCounters), hasActed: true };
      state.units[trader.id] = trader;
      const { deps, controller } = build(state);

      controller.handleEstablishRoute(trader.id);

      expect(openEstablishRoutePanel).not.toHaveBeenCalled();
      expect(deps.showNotification).toHaveBeenCalledExactlyOnceWith(
        'That trade unit has already acted this turn. It can establish a route next turn.',
        'warning',
      );
    });

    it('opens the chooser, establishes a real route and confirms success after the save', async () => {
      const { state } = makeFixture('establish-route');
      const caravanId = 'caravan-1';
      const toCityId = Object.keys(state.cities)[0]; // an existing, already-reachable minor-civ city
      const playerStartPosition = Object.values(state.units).find(u => u.owner === 'player')!.position;
      const fromCityId = 'player-city';
      placeCity(state, fromCityId, 'player', playerStartPosition);
      const idCounters = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };
      state.units[caravanId] = { ...createUnit('caravan', 'player', playerStartPosition, idCounters), id: caravanId };

      // #1500 MR03: an assignment now needs a discovered destination and an explored corridor.
      for (const key of Object.keys(state.map.tiles)) {
        owned(owned(state.civilizations, 'player'), 'visibility').tiles[key] = 'visible';
      }

      const { deps, controller } = build(state);

      controller.handleEstablishRoute(caravanId);

      expect(openEstablishRoutePanel).toHaveBeenCalledTimes(1);
      const onEstablish = fixtureValue((openEstablishRoutePanel as ReturnType<typeof vi.fn>).mock.calls[0])[3] as (toCityId: string) => void;

      let finishSave!: () => void;
      const saved = new Promise<void>(resolve => { finishSave = resolve; });
      const autoSave = vi.spyOn(saveManager, 'autoSave').mockReturnValue(saved);
      try {
        onEstablish(fixtureValue(toCityId));

        expect(deps.session.getState().marketplace?.tradeRoutes.some(route => route.toCityId === toCityId)).toBe(true);
        expect(deps.renderLoop.setGameState).toHaveBeenCalled();
        expect(deps.hud.update).toHaveBeenCalled();
        expect(deps.selectionController.selectUnit).toHaveBeenCalledWith(caravanId);
        expect(autoSave).toHaveBeenCalledExactlyOnceWith(deps.session.getState(), deps.session.getState());
        expect(deps.showNotification).not.toHaveBeenCalled();

        finishSave();
        await saved;
        expect(deps.showNotification).toHaveBeenCalledWith('Trade route established. Progress saved.', 'success');
      } finally {
        autoSave.mockRestore();
      }
    });

    it('ignores duplicate or stale viewer/playthrough callbacks from the route chooser', () => {
      const { state, aiCivId } = makeFixture('establish-route-stale');
      const caravanId = 'caravan-stale-1';
      const toCityId = Object.keys(state.cities)[0]!;
      const playerStartPosition = Object.values(state.units).find(u => u.owner === 'player')!.position;
      placeCity(state, 'player-city', 'player', playerStartPosition);
      const idCounters = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };
      state.units[caravanId] = { ...createUnit('caravan', 'player', playerStartPosition, idCounters), id: caravanId };
      for (const key of Object.keys(state.map.tiles)) {
        owned(owned(state.civilizations, 'player'), 'visibility').tiles[key] = 'visible';
      }

      const { deps, controller } = build(state);
      controller.handleEstablishRoute(caravanId);
      const onEstablish = fixtureValue((openEstablishRoutePanel as ReturnType<typeof vi.fn>).mock.calls[0])[3] as (toCityId: string) => void;

      // Seat changed before the stale chooser callback fired
      const switched = { ...deps.session.getState(), currentPlayer: aiCivId };
      deps.session.commit(switched);
      const committed = deps.session.getState();
      onEstablish(toCityId);
      expect(deps.session.getState()).toBe(committed);

      // Even if the seat switches back, the callback is already settled (single-shot)
      deps.session.commit(state);
      onEstablish(toCityId);
      expect(deps.session.getState().marketplace?.tradeRoutes ?? []).toHaveLength(0);
    });

    it('silently drops async save completion feedback when the campaign session has been cleared', async () => {
      const { state } = makeFixture('establish-route-session-cleared');
      const caravanId = 'caravan-cleared-1';
      const toCityId = Object.keys(state.cities)[0]!;
      const playerStartPosition = Object.values(state.units).find(u => u.owner === 'player')!.position;
      placeCity(state, 'player-city', 'player', playerStartPosition);
      const idCounters = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };
      state.units[caravanId] = { ...createUnit('caravan', 'player', playerStartPosition, idCounters), id: caravanId };
      for (const key of Object.keys(state.map.tiles)) {
        owned(owned(state.civilizations, 'player'), 'visibility').tiles[key] = 'visible';
      }

      let active = true;
      const realSession = createGameSession(state);
      const session: typeof realSession = {
        ...realSession,
        getState: () => {
          if (!active) throw new Error('No campaign is active');
          return realSession.getState();
        },
        getStateIfPresent: () => (active ? realSession.getStateIfPresent() : undefined),
      };
      const { deps, controller } = build(state, { session });
      controller.handleEstablishRoute(caravanId);
      const onEstablish = fixtureValue((openEstablishRoutePanel as ReturnType<typeof vi.fn>).mock.calls[0])[3] as (toCityId: string) => void;

      let finishSave!: () => void;
      const saved = new Promise<void>(resolve => { finishSave = resolve; });
      const autoSave = vi.spyOn(saveManager, 'autoSave').mockReturnValue(saved);
      try {
        onEstablish(toCityId);
        active = false;
        finishSave();
        await saved;
        await Promise.resolve();
        expect(deps.showNotification).not.toHaveBeenCalled();
      } finally {
        autoSave.mockRestore();
      }
    });
  });
});


describe('#910 response truth', () => {
  it('does not report a signed treaty for a stale or foreign request', () => {
    const { state } = makeFixture();
    const { deps, controller } = build(state);
    controller.handleAcceptTreatyProposal('expired-request');
    expect(deps.showNotification).not.toHaveBeenCalledWith('Treaty signed.', 'success');
    expect(deps.showNotification).toHaveBeenCalledWith(DIPLOMATIC_REQUEST_DENIAL_MESSAGES['request-not-found'], 'warning');
  });
  it('does not allow generic Break to bypass bilateral vassalage cleanup', () => {
    const { state, aiCivId } = makeFixture();
    ownedDiplomacy(owned(state.civilizations, 'player')).treaties = [{type: 'vassalage', civA: 'player', civB: aiCivId, turnsRemaining: -1}];
    ownedDiplomacy(owned(state.civilizations, 'player')).vassalage.overlord = aiCivId;
    const { deps, controller } = build(state);
    controller.handleBreakTreaty(aiCivId, 'vassalage');
    expect(deps.session.getState()).toBe(state);
  });
});

describe('#2466 (M2.6) — repeated taps, reopen, vanished target and hot-seat switches', () => {
  it('repeated concession tap debits gold once and warns on the second tap without duplicate events', () => {
    const { state } = makeFixture('m26-repeat-concede');
    const cityId = 'player-city';
    placeCity(state, cityId, 'player', { q: 1, r: 1 }, { unrestLevel: 1 });
    owned(state.civilizations, 'player').gold = 500;
    const bus = new EventBus();
    const events: string[] = [];
    bus.on('faction:concession-made', () => events.push('concession'));
    const { deps, controller } = build(state, { bus });

    controller.handleConcedeToMovement(cityId);
    const goldAfterFirst = fixtureValue(deps.session.getState().civilizations.player).gold;
    const seqAfterFirst = deps.session.getState().commandSequence;

    controller.handleConcedeToMovement(cityId);
    expect(fixtureValue(deps.session.getState().civilizations.player).gold).toBe(goldAfterFirst);
    expect(deps.session.getState().commandSequence).toBe(seqAfterFirst);
    expect(events).toEqual(['concession']);
    expect(deps.showNotification).toHaveBeenLastCalledWith(expect.stringContaining('no unrest'), 'warning');
  });

  it('refuses vanished/eliminated target and hot-seat seat switches cleanly without revealing foreign requests', () => {
    const { state, aiCivId } = makeFixture('m26-vanished-and-hotseat');
    owned(state.civilizations, aiCivId).isHuman = true;
    owned(state.civilizations, 'player').knownCivilizations = [aiCivId];
    owned(state.civilizations, aiCivId).knownCivilizations = ['player'];
    const withProposal = enqueueTreatyProposal(state, aiCivId, 'player', 'trade_agreement', 10).state;
    const requestId = fixtureValue(withProposal.pendingDiplomacyRequests![0]).id;
    const { deps, controller } = build(withProposal);

    // Hot-seat switches to aiCivId: accepting player's pending proposal refuses identically to missing request
    deps.session.commit({ ...deps.session.getState(), currentPlayer: aiCivId });
    controller.handleAcceptTreatyProposal(requestId);
    expect(deps.showNotification).toHaveBeenLastCalledWith(DIPLOMATIC_REQUEST_DENIAL_MESSAGES['request-not-found'], 'warning');
    expect(deps.session.getState().pendingDiplomacyRequests).toHaveLength(1);

    // Switch back to player, eliminate target before tap -> vanished target refuses cleanly
    const live = deps.session.getState();
    deps.session.commit({
      ...live,
      currentPlayer: 'player',
      civilizations: {
        ...live.civilizations,
        [aiCivId]: { ...fixtureValue(live.civilizations[aiCivId]), isEliminated: true },
      },
    });
    const beforeVanished = deps.session.getState();
    controller.handleDiplomaticAction(aiCivId, 'declare_war');
    expect(deps.session.getState()).toBe(beforeVanished);
    expect(deps.showNotification).toHaveBeenLastCalledWith(DIPLOMATIC_ACTION_DENIAL_MESSAGES['not-alive'], 'warning');
    expect(deps.openDiplomacyPanel).toHaveBeenCalled();
  });
});
