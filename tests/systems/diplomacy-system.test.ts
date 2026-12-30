import { published, announced } from '@/kernel/event-bus';
import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { getRelationship, hasAllianceTreaty, hasTreatyBetween, isAtWar } from '@/domain/civs/diplomacy.queries';
import { enqueuePeaceRequest, getPendingWarResolutionRequestForPair, enqueueTreatyProposal, getPendingTreatyProposalsFor, pruneExpiredDiplomaticRequests, PENDING_DIPLOMATIC_REQUEST_TTL_TURNS } from '@/domain/diplomacy/diplomacy-requests.commands';
import { createDiplomacyState, modifyRelationship, processRelationshipDrift, decayEvents } from '@/domain/diplomacy/diplomacy-state.commands';
import { acceptDiplomaticRequest, applyDiplomaticAction, getAvailableActions, rejectDiplomaticRequest } from '@/domain/diplomacy/diplomacy.commands';
import { TRADE_TECHS, ALLIANCE_TECHS, NAP_TECHS } from '@/domain/diplomacy/diplomacy-actions.rules';
import { signTreaty, breakTreaty, hasArmsControlTreaty, commitTreatyAgreement } from '@/domain/diplomacy/diplomacy-treaties.commands';
import { proposeVassalage } from '@/domain/diplomacy/diplomacy-vassalage.commands';
import { declareWar, makePeace, recordMilitaryAttack } from '@/domain/diplomacy/diplomacy-war.commands';
import { civilizationEraFromNumber } from '@/domain/civs/era.queries';
import { EventBus } from '@/kernel/event-bus';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
import { simTimeout } from '../helpers/sim-timeout';
import { declareMajorWar } from '@/domain/diplomacy/diplomacy.commands';
import { eliminateCivilization } from '@/systems/civilization-elimination-system';
import { removeUnits } from '@/domain/units/unit-removal.commands';
import { collectGameStateViolations, formatGameStateViolations } from '@/engine/state-invariants';
import { assertBilateralWar } from '@/engine/state-invariants/entity-invariants';
import { deepFreeze } from '@/kernel/published-state-freeze';
import {
  exploreScripts,
  firstMismatch,
  formatCounterexample,
  minimalCounterexample,
  type Decide,
} from '../helpers/model-check';
import type { GameState } from '@/core/types';
import type { DiplomacyState } from '@/core/types/diplomacy';
import { makeBreakawayFixture } from './helpers/breakaway-fixture';
import { applyReabsorbBreakawayAction } from '@/systems/breakaway-system';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

function makeWarState(): GameState {
  const state = createNewGame(undefined, 'peace-request-test', 'small');
  ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
  ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
  ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = -25;
  ownedDiplomacy(owned(state.civilizations, 'ai-1')).relationships.player = -25;
  state.pendingDiplomacyRequests = [];
  return state;
}

describe('diplomacy-system', () => {
  const civIds = ['player', 'ai-egypt', 'ai-rome'];

  describe('treaty queries (#1011 seam)', () => {
    function withTreaty(type: 'alliance' | 'open_borders', sides: Array<'player' | 'ai-1'>): GameState {
      const state = createNewGame(undefined, 'treaty-query-test', 'small');
      for (const side of sides) {
        const other = side === 'player' ? 'ai-1' : 'player';
        ownedDiplomacy(owned(state.civilizations, side)).treaties = [{ type, civA: side, civB: other, turnsRemaining: -1 }];
      }
      return state;
    }

    it('answers symmetrically regardless of argument order or which party signed as civA', () => {
      const state = withTreaty('open_borders', ['player', 'ai-1']);
      expect(hasTreatyBetween(state, 'player', 'ai-1', 'open_borders')).toBe(true);
      expect(hasTreatyBetween(state, 'ai-1', 'player', 'open_borders')).toBe(true);
    });

    it('distinguishes treaty types: open borders is not an alliance and vice versa', () => {
      const openBorders = withTreaty('open_borders', ['player', 'ai-1']);
      expect(hasAllianceTreaty(openBorders, 'player', 'ai-1')).toBe(false);
      const alliance = withTreaty('alliance', ['player', 'ai-1']);
      expect(hasTreatyBetween(alliance, 'player', 'ai-1', 'open_borders')).toBe(false);
      expect(hasAllianceTreaty(alliance, 'ai-1', 'player')).toBe(true);
    });

    it('reads either party\'s ledger, so one recorded side is enough (one shared semantic for every query)', () => {
      const state = withTreaty('alliance', ['ai-1']);
      expect(hasTreatyBetween(state, 'player', 'ai-1', 'alliance')).toBe(true);
      expect(hasTreatyBetween(state, 'ai-1', 'player', 'alliance')).toBe(true);
    });

    it('is false for an unrelated third civ and for unknown civ ids', () => {
      const state = withTreaty('alliance', ['player', 'ai-1']);
      expect(hasTreatyBetween(state, 'player', 'ai-2', 'alliance')).toBe(false);
      expect(hasTreatyBetween(state, 'nobody', 'ai-1', 'alliance')).toBe(false);
    });
  });

  describe('createDiplomacyState', () => {
    it('creates state with zero relationships', () => {
      const state = createDiplomacyState(civIds, 'player');
      expect(getRelationship(state, 'ai-egypt')).toBe(0);
      expect(getRelationship(state, 'ai-rome')).toBe(0);
    });

    it('applies diplomacy start bonus', () => {
      const state = createDiplomacyState(civIds, 'player', 20);
      expect(getRelationship(state, 'ai-egypt')).toBe(20);
      expect(getRelationship(state, 'ai-rome')).toBe(20);
    });

    it('initializes strategicStrikesReceivedFrom empty (#545 MR4)', () => {
      const state = createDiplomacyState(civIds, 'player');
      expect(state.strategicStrikesReceivedFrom).toEqual([]);
    });
  });

  describe('modifyRelationship', () => {
    it('adds to relationship score', () => {
      let state: DiplomacyState = createDiplomacyState(civIds, 'player');
      state = modifyRelationship(state, 'ai-egypt', 15);
      expect(getRelationship(state, 'ai-egypt')).toBe(15);
    });

    it('clamps to -100 / +100', () => {
      let state: DiplomacyState = createDiplomacyState(civIds, 'player');
      state = modifyRelationship(state, 'ai-egypt', 200);
      expect(getRelationship(state, 'ai-egypt')).toBe(100);
      state = modifyRelationship(state, 'ai-egypt', -300);
      expect(getRelationship(state, 'ai-egypt')).toBe(-100);
    });
  });

  describe('declareWar', () => {
    it('sets atWarWith and reduces relationship by 50', () => {
      let state: DiplomacyState = createDiplomacyState(civIds, 'player');
      state = declareWar(state, 'ai-egypt', 5);
      expect(isAtWar(state, 'ai-egypt')).toBe(true);
      expect(getRelationship(state, 'ai-egypt')).toBe(-50);
    });

    it('records a diplomatic event', () => {
      let state: DiplomacyState = createDiplomacyState(civIds, 'player');
      state = declareWar(state, 'ai-egypt', 5);
      expect(state.events).toHaveLength(1);
      expect(fixtureValue(state.events[0]).type).toBe('war_declared');
    });
  });

  describe('recordMilitaryAttack', () => {
    it('coalesces attacks from the same civilization in one turn', () => {
      let state: DiplomacyState = createDiplomacyState(civIds, 'player');
      state = recordMilitaryAttack(state, 'ai-egypt', 8);
      state = recordMilitaryAttack(state, 'ai-egypt', 8);

      expect(state.events.filter(event => event.type === 'military_attacked')).toEqual([{
        type: 'military_attacked',
        turn: 8,
        otherCiv: 'ai-egypt',
        weight: 1,
      }]);
    });

    it('retains the newest twelve attacks without rewriting unrelated history', () => {
      const initial = createDiplomacyState(civIds, 'player');
      initial.events.push({ type: 'peace_made', turn: 1, otherCiv: 'ai-rome', weight: 0.5 });
      let state: DiplomacyState = initial;
      for (let turn = 1; turn <= 14; turn++) {
        state = recordMilitaryAttack(state, `attacker-${turn}`, turn);
      }

      expect(state.events.find(event => event.type === 'peace_made')).toEqual({
        type: 'peace_made',
        turn: 1,
        otherCiv: 'ai-rome',
        weight: 0.5,
      });
      const attacks = state.events.filter(event => event.type === 'military_attacked');
      expect(attacks).toHaveLength(12);
      expect(fixtureValue(attacks[0]).turn).toBe(3);
      expect(attacks.at(-1)?.turn).toBe(14);
    });

    it('preserves the relative order of unrelated diplomatic history', () => {
      const initial = createDiplomacyState(civIds, 'player');
      initial.events = [
        { type: 'war_declared', turn: 1, otherCiv: 'ai-egypt', weight: 1 },
        { type: 'military_attacked', turn: 2, otherCiv: 'ai-egypt', weight: 1 },
        { type: 'peace_made', turn: 3, otherCiv: 'ai-egypt', weight: 1 },
      ];

      const state = recordMilitaryAttack(initial, 'ai-rome', 4);

      expect(state.events.map(event => event.type)).toEqual([
        'war_declared',
        'military_attacked',
        'peace_made',
        'military_attacked',
      ]);
    });
  });

  describe('makePeace', () => {
    it('removes from atWarWith and adds +10', () => {
      let state: DiplomacyState = createDiplomacyState(civIds, 'player');
      state = declareWar(state, 'ai-egypt', 5);
      state = makePeace(state, 'ai-egypt', 10);
      expect(isAtWar(state, 'ai-egypt')).toBe(false);
      expect(getRelationship(state, 'ai-egypt')).toBe(-40);
    });
  });

  describe('treaties', () => {
    it('signTreaty adds a treaty', () => {
      let state: DiplomacyState = createDiplomacyState(civIds, 'player');
      state = signTreaty(state, 'player', 'ai-egypt', 'non_aggression_pact', 10, 15);
      expect(state.treaties).toHaveLength(1);
      expect(fixtureValue(state.treaties[0]).type).toBe('non_aggression_pact');
      expect(fixtureValue(state.treaties[0]).turnsRemaining).toBe(10);
      expect(fixtureValue(state.treaties[0]).civA).toBe('player');
    });

    it('trade_agreement adds gold per turn', () => {
      let state: DiplomacyState = createDiplomacyState(civIds, 'player');
      state = modifyRelationship(state, 'ai-egypt', 10);
      state = signTreaty(state, 'player', 'ai-egypt', 'trade_agreement', -1, 20);
      expect(fixtureValue(state.treaties[0]).goldPerTurn).toBe(2);
    });

    it('breakTreaty removes treaty and penalizes -30', () => {
      let state: DiplomacyState = createDiplomacyState(civIds, 'player');
      state = signTreaty(state, 'player', 'ai-egypt', 'non_aggression_pact', 10, 15);
      state = breakTreaty(state, 'ai-egypt', 'non_aggression_pact', 20);
      expect(state.treaties).toHaveLength(0);
      expect(getRelationship(state, 'ai-egypt')).toBe(-25); // +5 from propose, -30 from break
    });

    it('arsenalCap is set only for arms_control_pact, ignored for every other type (#545 MR6)', () => {
      let state: DiplomacyState = createDiplomacyState(civIds, 'player');
      state = signTreaty(state, 'player', 'ai-egypt', 'arms_control_pact', -1, 15, 4);
      expect(fixtureValue(state.treaties[0]).arsenalCap).toBe(4);

      let other: DiplomacyState = createDiplomacyState(civIds, 'player');
      other = signTreaty(other, 'player', 'ai-egypt', 'alliance', -1, 15, 4); // stray cap value must not leak
      expect(fixtureValue(other.treaties[0]).arsenalCap).toBeUndefined();
    });
  });

  describe('hasAllianceTreaty', () => {
    it('returns true when civA has an alliance treaty with civB', () => {
      const state = makeWarState();
      ownedDiplomacy(owned(state.civilizations, 'player')).treaties.push({
        type: 'alliance', civA: 'player', civB: 'ai-1', turnsRemaining: 5,
      });
      expect(hasAllianceTreaty(state, 'player', 'ai-1')).toBe(true);
    });

    it('is symmetric regardless of which civ is passed first', () => {
      const state = makeWarState();
      ownedDiplomacy(owned(state.civilizations, 'player')).treaties.push({
        type: 'alliance', civA: 'player', civB: 'ai-1', turnsRemaining: 5,
      });
      expect(hasAllianceTreaty(state, 'ai-1', 'player')).toBe(true);
    });

    it('returns false when no alliance treaty exists', () => {
      const state = makeWarState();
      expect(hasAllianceTreaty(state, 'player', 'ai-1')).toBe(false);
    });

    it('returns false for a non-alliance treaty type', () => {
      const state = makeWarState();
      ownedDiplomacy(owned(state.civilizations, 'player')).treaties.push({
        type: 'non_aggression_pact', civA: 'player', civB: 'ai-1', turnsRemaining: 5,
      });
      expect(hasAllianceTreaty(state, 'player', 'ai-1')).toBe(false);
    });
  });

  describe('processRelationshipDrift', () => {
    it('peaceful neighbors gain +1 per turn (cap 30)', () => {
      let state: DiplomacyState = createDiplomacyState(civIds, 'player');
      state = modifyRelationship(state, 'ai-egypt', 29);
      state = processRelationshipDrift(state, { 'ai-egypt': false, 'ai-rome': false });
      expect(getRelationship(state, 'ai-egypt')).toBe(30);
      expect(getRelationship(state, 'ai-rome')).toBe(1);
    });

    it('units near borders cause -2 per turn', () => {
      let state: DiplomacyState = createDiplomacyState(civIds, 'player');
      state = processRelationshipDrift(state, { 'ai-egypt': true, 'ai-rome': false });
      expect(getRelationship(state, 'ai-egypt')).toBe(-2);
    });
  });

  describe('decayEvents', () => {
    it('reduces event weight after 20 turns', () => {
      let state: DiplomacyState = createDiplomacyState(civIds, 'player');
      state = declareWar(state, 'ai-egypt', 1);
      state = makePeace(state, 'ai-egypt', 5);
      state = decayEvents(state, 30);
      for (const e of state.events) {
        expect(e.weight).toBeLessThan(1);
      }
    });
  });

  describe('getAvailableActions', () => {
    it('always includes declare_war when not at war', () => {
      const state = createDiplomacyState(civIds, 'player');
      const actions = getAvailableActions(state, 'ai-egypt', { completedTechs: [], civilizationEra: civilizationEraFromNumber(1), hasArmsControlTreaty: false });
      expect(actions).toContain('declare_war');
    });

    it('includes request_peace when at war', () => {
      let state: DiplomacyState = createDiplomacyState(civIds, 'player');
      state = declareWar(state, 'ai-egypt', 1);
      const actions = getAvailableActions(state, 'ai-egypt', { completedTechs: [], civilizationEra: civilizationEraFromNumber(1), hasArmsControlTreaty: false });
      expect(actions).toContain('request_peace');
      expect(actions).not.toContain('declare_war');
    });

    it('includes non_aggression_pact with diplomacy-tech', () => {
      const state = createDiplomacyState(civIds, 'player');
      const actions = getAvailableActions(state, 'ai-egypt', { completedTechs: ['diplomacy-tech'], civilizationEra: civilizationEraFromNumber(1), hasArmsControlTreaty: false });
      expect(actions).toContain('non_aggression_pact');
    });

    it('includes trade_agreement with trade-routes tech and positive relationship', () => {
      let state: DiplomacyState = createDiplomacyState(civIds, 'player');
      state = modifyRelationship(state, 'ai-egypt', 10);
      const actions = getAvailableActions(state, 'ai-egypt', { completedTechs: ['trade-routes'], civilizationEra: civilizationEraFromNumber(1), hasArmsControlTreaty: false });
      expect(actions).toContain('trade_agreement');
    });

    it('offers arms_control_pact once the proposer has hasArmsControlTreaty', () => {
      const state = createDiplomacyState(civIds, 'player');
      const actions = getAvailableActions(state, 'ai-egypt', { completedTechs: [], civilizationEra: civilizationEraFromNumber(1), hasArmsControlTreaty: true });
      expect(actions).toContain('arms_control_pact');
    });

    it('omits arms_control_pact without the national project, regardless of relationship/era/tech', () => {
      let state: DiplomacyState = createDiplomacyState(civIds, 'player');
      state = modifyRelationship(state, 'ai-egypt', 90);
      const actions = getAvailableActions(state, 'ai-egypt', { completedTechs: ['diplomacy-tech', 'trade-routes'], civilizationEra: civilizationEraFromNumber(12), hasArmsControlTreaty: false });
      expect(actions).not.toContain('arms_control_pact');
    });

    it('omits arms_control_pact once already signed with that specific civ, matching every other treaty type\'s not-already-signed guard (#545 MR6)', () => {
      let state: DiplomacyState = createDiplomacyState(civIds, 'player');
      state = signTreaty(state, 'player', 'ai-egypt', 'arms_control_pact', -1, 1, 4);
      const actions = getAvailableActions(state, 'ai-egypt', { completedTechs: [], civilizationEra: civilizationEraFromNumber(1), hasArmsControlTreaty: true });
      expect(actions).not.toContain('arms_control_pact');
    });

    it('still offers arms_control_pact to a DIFFERENT civ even after signing one with another', () => {
      let state: DiplomacyState = createDiplomacyState(civIds, 'player');
      state = signTreaty(state, 'player', 'ai-egypt', 'arms_control_pact', -1, 1, 4);
      const actions = getAvailableActions(state, 'ai-rome', { completedTechs: [], civilizationEra: civilizationEraFromNumber(1), hasArmsControlTreaty: true });
      expect(actions).toContain('arms_control_pact');
    });
  });

  describe('hasArmsControlTreaty (#545 MR6)', () => {
    it('is false when the Arms Control Treaty national project has not been built', () => {
      const state = createNewGame(undefined, 'arms-control-np-test', 'small');
      expect(hasArmsControlTreaty(state, 'player')).toBe(false);
    });

    it('is true once player:arms_control_treaty is in builtNationalProjects', () => {
      const state = createNewGame(undefined, 'arms-control-np-test-2', 'small');
      state.builtNationalProjects = { 'player:arms_control_treaty': { civId: 'player', cityId: 'c1', eraBuilt: 11 } };
      expect(hasArmsControlTreaty(state, 'player')).toBe(true);
    });

    it('is civ-scoped', () => {
      const state = createNewGame(undefined, 'arms-control-np-test-3', 'small');
      state.builtNationalProjects = { 'ai-1:arms_control_treaty': { civId: 'ai-1', cityId: 'c1', eraBuilt: 11 } };
      expect(hasArmsControlTreaty(state, 'player')).toBe(false);
    });

    it('is false when superweapons is off, even with the national project built (#545 MR7)', () => {
      const state = createNewGame(undefined, 'arms-control-np-test-off', 'small');
      state.builtNationalProjects = { 'player:arms_control_treaty': { civId: 'player', cityId: 'c1', eraBuilt: 11 } };
      owned(state, 'settings').superweapons = 'off';
      expect(hasArmsControlTreaty(state, 'player')).toBe(false);
    });
  });

  describe('applyDiplomaticAction', () => {
    it('request_peace enqueues a proposal instead of clearing war state', () => {
      const state = makeWarState();

      const result = applyDiplomaticAction(state, 'ai-1', 'player', 'request_peace').state;

      expect(fixtureValue(result.civilizations.player).diplomacy.atWarWith).toContain('ai-1');
      expect(result.pendingDiplomacyRequests).toContainEqual(
        expect.objectContaining({ fromCivId: 'ai-1', toCivId: 'player', type: 'peace' }),
      );
    });

    // #1090: before this, a human proposing peace directly to an AI target (the synchronous
    // evaluatePeaceConsent path -- target is not human, so no pending request is ever created)
    // silently discarded the computed refusal reason: no event, no notification, nothing.
    it('#1090: a human peace proposal an AI target refuses emits diplomacy:peace-declined with the computed reason', () => {
      const state = makeWarState(); // relationship -25 both sides -> evaluatePeaceConsent refuses
      const bus = new EventBus();
      const declined: unknown[] = [];
      bus.on('diplomacy:peace-declined', e => declined.push(e));

      const result = announced(bus, applyDiplomaticAction(state, 'player', 'ai-1', 'request_peace')).state;

      expect(fixtureValue(result.civilizations.player).diplomacy.atWarWith).toContain('ai-1'); // still at war -- refused
      expect(declined).toEqual([{ proposerCivId: 'player', targetCivId: 'ai-1', reason: 'peace-not-acceptable' }]);
    });

    it('#1090: a human treaty proposal an AI target refuses emits diplomacy:treaty-declined with the computed reason', () => {
      const state = createNewGame(undefined, 'treaty-decline-test', 'small');
      owned(state.civilizations, 'player').knownCivilizations = ['ai-1'];
      owned(state.civilizations, 'ai-1').knownCivilizations = ['player'];
      owned(owned(state.civilizations, 'player'), 'techState').completed = [...NAP_TECHS]; // #1221: the executor enforces the unlock gate
      // Deeply negative relationship forces evaluateTreatyConsent's NAP branch to refuse
      // ('relations-too-strained') regardless of the AI civ's personality diplomacyFocus.
      ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = -80;
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).relationships.player = -80;
      state.pendingDiplomacyRequests = [];
      const bus = new EventBus();
      const declined: unknown[] = [];
      bus.on('diplomacy:treaty-declined', e => declined.push(e));

      const result = announced(bus, applyDiplomaticAction(state, 'player', 'ai-1', 'non_aggression_pact')).state;

      expect(fixtureValue(result.civilizations.player).diplomacy.treaties ?? []).toEqual([]);
      expect(declined).toEqual([{
        proposerCivId: 'player', targetCivId: 'ai-1', treaty: 'non_aggression_pact', reason: 'relations-too-strained',
      }]);
    });

    it('#1090: a vassalage offer an AI overlord refuses now carries the computed reason', () => {
      const state = createNewGame(undefined, 'vassalage-decline-test', 'small');
      owned(state.civilizations, 'player').knownCivilizations = ['ai-1'];
      owned(state.civilizations, 'ai-1').knownCivilizations = ['player'];
      owned(owned(state.civilizations, 'player'), 'techState').completed = TECH_TREE.filter(tech => tech.era <= 2).map(tech => tech.id);
      ownedDiplomacy(owned(state.civilizations, 'player')).vassalage = {
        overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 4, peakMilitary: 0,
      };
      // getVassalageEligibility requires both civs to currently own a city.
      const playerCity = foundCity('player', { q: 2, r: 2 }, state.map, state.idCounters);
      state.cities[playerCity.id] = playerCity;
      owned(state.civilizations, 'player').cities = [playerCity.id];
      const aiCity = foundCity('ai-1', { q: 8, r: 8 }, state.map, state.idCounters);
      state.cities[aiCity.id] = aiCity;
      owned(state.civilizations, 'ai-1').cities = [aiCity.id];
      // Negative relationship forces evaluateVassalageConsent's unconditional refusal branch
      // ('relations-too-strained') regardless of the overlord's personality/military counts.
      ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = -10;
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).relationships.player = -10;
      const bus = new EventBus();
      const declined: unknown[] = [];
      bus.on('diplomacy:treaty-declined', e => declined.push(e));

      const result = published(bus, proposeVassalage(state, 'player', 'ai-1'));

      expect(fixtureValue(result.civilizations.player).diplomacy.vassalage.overlord).toBeNull();
      expect(declined).toEqual([{
        proposerCivId: 'player', targetCivId: 'ai-1', treaty: 'vassalage', reason: 'relations-too-strained',
      }]);
    });

    it('#1090: a human peace proposal an AI target accepts emits no diplomacy:peace-declined', () => {
      const state = makeWarState();
      ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = 10;
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).relationships.player = 10;
      const bus = new EventBus();
      const declined: unknown[] = [];
      bus.on('diplomacy:peace-declined', e => declined.push(e));

      const result = announced(bus, applyDiplomaticAction(state, 'player', 'ai-1', 'request_peace')).state;

      expect(fixtureValue(result.civilizations.player).diplomacy.atWarWith).not.toContain('ai-1'); // peace made
      expect(declined).toEqual([]);
    });

    it('clears a stale opposite-direction peace request when an AI consents to peace immediately', () => {
      const state = makeWarState();
      ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = -10;
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).relationships.player = -10;
      // ai-1 had already asked the player for peace on an earlier turn.
      const withPending = enqueuePeaceRequest(state, 'ai-1', 'player').state;
      expect(withPending.pendingDiplomacyRequests).toHaveLength(1);

      // The player proposes peace straight back; the AI target consents this turn.
      const result = applyDiplomaticAction(withPending, 'player', 'ai-1', 'request_peace').state;

      expect(fixtureValue(result.civilizations.player).diplomacy.atWarWith).not.toContain('ai-1');
      expect(fixtureValue(result.civilizations['ai-1']).diplomacy.atWarWith).not.toContain('player');
      expect(result.pendingDiplomacyRequests).toEqual([]);
    });

    it('deduplicates pending peace requests across both directions for the same civ pair', () => {
      const state = makeWarState();

      const first = enqueuePeaceRequest(state, 'ai-1', 'player').state;
      const second = enqueuePeaceRequest(first, 'player', 'ai-1').state;

      expect(second.pendingDiplomacyRequests).toHaveLength(1);
      expect(getPendingWarResolutionRequestForPair(second, 'player', 'ai-1')).toEqual(first.pendingDiplomacyRequests?.[0]);
    });

    it.each(['peace', 'settlement'] as const)('lets the AI send fresh peace when a queued %s reaches its expiry turn', type => {
      const state = makeWarState();
      const bus = new EventBus();
      const requested: unknown[] = [];
      bus.on('diplomacy:peace-requested', event => requested.push(event));
      const queued = { id: 'old-offer', type, fromCivId: 'player', toCivId: 'ai-1', turnIssued: state.turn };
      const expiryTurn = state.turn + PENDING_DIPLOMATIC_REQUEST_TTL_TURNS;
      const live = { ...state, turn: expiryTurn - 1, pendingDiplomacyRequests: [queued] };

      const duplicate = announced(bus, applyDiplomaticAction(live, 'ai-1', 'player', 'request_peace'));
      expect(duplicate).toEqual({ ok: false, state: live, reason: 'war-resolution-pending', events: [] });
      expect(duplicate.state).toBe(live);
      expect(requested).toEqual([]);

      const expired = { ...live, turn: expiryTurn };
      const replacement = announced(bus, applyDiplomaticAction(expired, 'ai-1', 'player', 'request_peace'));
      expect(replacement.ok).toBe(true);
      expect(replacement.state.pendingDiplomacyRequests).toEqual([
        { id: `peace:ai-1:player:${expiryTurn}`, type: 'peace', fromCivId: 'ai-1', toCivId: 'player', turnIssued: expiryTurn },
      ]);
      expect(expired.pendingDiplomacyRequests).toEqual([queued]);
      expect(requested).toEqual([{ fromCivId: 'ai-1', toCivId: 'player' }]);
    });

    it('accepts a peace request only for the addressed civ and clears pair requests', () => {
      const state = makeWarState();
      const bus = new EventBus();
      const first = enqueuePeaceRequest(state, 'ai-1', 'player').state;
      const pairRequestId = first.pendingDiplomacyRequests?.[0]?.id;
      if (!pairRequestId) {
        throw new Error('expected pending peace request');
      }

      const wrongActorResult = announced(bus, acceptDiplomaticRequest(first, 'ai-1', pairRequestId)).state;
      expect(wrongActorResult).toBe(first);

      const second = {
        ...first,
        pendingDiplomacyRequests: [
          ...(first.pendingDiplomacyRequests ?? []),
          {
            id: 'peace:player:ai-1:10',
            type: 'peace' as const,
            fromCivId: 'player',
            toCivId: 'ai-1',
            turnIssued: first.turn,
          },
        ],
      };

      const accepted = announced(bus, acceptDiplomaticRequest(second, 'player', pairRequestId)).state;
      expect(accepted.pendingDiplomacyRequests).toEqual([]);
      expect(fixtureValue(accepted.civilizations.player).diplomacy.atWarWith).not.toContain('ai-1');
      expect(fixtureValue(accepted.civilizations['ai-1']).diplomacy.atWarWith).not.toContain('player');
    });

    it('rejects a peace request only for the addressed civ and keeps war active', () => {
      const state = makeWarState();
      const requested = enqueuePeaceRequest(state, 'ai-1', 'player').state;
      const requestId = requested.pendingDiplomacyRequests?.[0]?.id;
      if (!requestId) {
        throw new Error('expected pending peace request');
      }

      const wrongActorResult = rejectDiplomaticRequest(requested, 'ai-1', requestId).state;
      expect(wrongActorResult).toBe(requested);

      const rejected = rejectDiplomaticRequest(requested, 'player', requestId).state;
      expect(rejected.pendingDiplomacyRequests).toEqual([]);
      expect(fixtureValue(rejected.civilizations.player).diplomacy.atWarWith).toContain('ai-1');
      expect(fixtureValue(rejected.civilizations['ai-1']).diplomacy.atWarWith).toContain('player');
    });

    // Issue #435: treaties between unmet civs become contact "evidence" and cascade
    // into mass discovery. applyDiplomaticAction is the shared treaty writer, so it
    // must refuse counterpart actions between civs that have never met.
    it('refuses to sign a treaty between civs that have never met', () => {
      const state = createNewGame({
        civType: 'egypt',
        mapSize: 'medium',
        opponentCount: 2,
        gameTitle: 'Unmet Treaty Guard',
        seed: 'unmet-treaty-guard',
      });
      state.era = 3;
      owned(state.civilizations, 'ai-1').knownCivilizations = [];
      owned(state.civilizations, 'player').knownCivilizations = [];
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).relationships.player = 30;
      ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = 30;

      const result = applyDiplomaticAction(state, 'ai-1', 'player', 'trade_agreement').state;

      expect(fixtureValue(result.civilizations['ai-1']).diplomacy.treaties).toEqual([]);
      expect(fixtureValue(result.civilizations.player).diplomacy.treaties).toEqual([]);
    });

    it('refuses to declare war on a civ that has never been met', () => {
      const state = createNewGame({
        civType: 'egypt',
        mapSize: 'medium',
        opponentCount: 2,
        gameTitle: 'Unmet War Guard',
        seed: 'unmet-war-guard',
      });
      owned(state.civilizations, 'ai-1').knownCivilizations = [];
      owned(state.civilizations, 'player').knownCivilizations = [];

      const result = applyDiplomaticAction(state, 'ai-1', 'player', 'declare_war').state;

      expect(fixtureValue(result.civilizations['ai-1']).diplomacy.atWarWith).toEqual([]);
      expect(fixtureValue(result.civilizations.player).diplomacy.atWarWith).toEqual([]);
    });

    it('queues a treaty proposal when the recipient is human', () => {
      const state = createNewGame({
        civType: 'egypt',
        mapSize: 'medium',
        opponentCount: 2,
        gameTitle: 'Met Treaty Allowed',
        seed: 'met-treaty-allowed',
      });
      state.era = 3;
      owned(state.civilizations, 'ai-1').knownCivilizations = ['player'];
      owned(state.civilizations, 'player').knownCivilizations = ['ai-1'];
      owned(owned(state.civilizations, 'ai-1'), 'techState').completed = [...TRADE_TECHS]; // #1221: the executor enforces the unlock gate
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).relationships.player = 30;
      ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = 30;

      const result = applyDiplomaticAction(state, 'ai-1', 'player', 'trade_agreement').state;

      expect(fixtureValue(result.civilizations['ai-1']).diplomacy.treaties).toHaveLength(0);
      expect(fixtureValue(result.civilizations.player).diplomacy.treaties).toHaveLength(0);
      expect(result.pendingDiplomacyRequests).toContainEqual(expect.objectContaining({
        type: 'treaty', treatyType: 'trade_agreement', fromCivId: 'ai-1', toCivId: 'player',
      }));
    });

    it('applies Narnias treaty relationship bonus symmetrically when a treaty is signed', () => {
      const bus = new EventBus();
      const state = {
        turn: 12,
        cities: {
          'c-player': { id: 'c-player', owner: 'player' },
          'c-egypt': { id: 'c-egypt', owner: 'ai-egypt' },
        },
        units: {},
        civilizations: {
          player: {
            id: 'player',
            civType: 'narnia',
            cities: ['c-player'],
            units: [],
            techState: { completed: [...ALLIANCE_TECHS] },
            knownCivilizations: ['ai-egypt'],
            diplomacy: createDiplomacyState(['player', 'ai-egypt'], 'player'),
          },
          'ai-egypt': {
            id: 'ai-egypt',
            civType: 'egypt',
            cities: ['c-egypt'],
            units: [],
            knownCivilizations: ['player'],
            diplomacy: createDiplomacyState(['player', 'ai-egypt'], 'ai-egypt'),
          },
        },
      } as any;
      state.civilizations.player.diplomacy.relationships['ai-egypt'] = 50;
      state.civilizations['ai-egypt'].diplomacy.relationships.player = 50;

      const result = announced(bus, applyDiplomaticAction(state, 'player', 'ai-egypt', 'alliance')).state;

      expect(getRelationship(fixtureValue(result.civilizations.player).diplomacy, 'ai-egypt')).toBe(65);
      expect(getRelationship(fixtureValue(result.civilizations['ai-egypt']).diplomacy, 'player')).toBe(65);
    });

    it('reabsorbs an eligible breakaway state instead of leaving the action as a no-op', () => {
      const { state, breakawayId, cityId } = makeBreakawayFixture({
        breakawayStartedTurn: 12,
        gold: 250,
        reunification: 75,
      });
      const bus = new EventBus();
      const reabsorbed: Array<{ how: string }> = [];
      bus.on('faction:breakaway-reabsorbed', event => reabsorbed.push(event));

      const result = announced(bus, applyReabsorbBreakawayAction(state, 'player', breakawayId)).state;

      expect(fixtureValue(result.cities[cityId]).owner).toBe('player');
      expect(result.civilizations[breakawayId]).toBeUndefined();
      expect(fixtureValue(result.civilizations.player).gold).toBe(250 - 25 * 4);
      expect(reabsorbed).toEqual([expect.objectContaining({ how: 'offer' })]);
    });

    it('rejects direct reabsorb actions from non-origin owners', () => {
      const { state, breakawayId } = makeBreakawayFixture({
        breakawayStartedTurn: 12,
        relationship: 70,
        gold: 250,
        includeThirdCiv: true,
      });
      const bus = new EventBus();

      // #1221: a typed refusal, not a thrown Error, and the state is returned untouched.
      const outcome = announced(bus, applyReabsorbBreakawayAction(state, 'outsider', breakawayId));
      expect(outcome.ok).toBe(false);
      expect(outcome.state).toBe(state);
    });

    it('does not bypass AI arms-control consent without known capability (#545 MR6)', () => {
      const state = createNewGame(undefined, 'arms-control-sign-test', 'small');
      owned(state.civilizations, 'player').knownCivilizations = ['ai-1'];
      owned(state.civilizations, 'ai-1').knownCivilizations = ['player'];
      owned(state.civilizations, 'player').strategicArsenal = 3;
      owned(state.civilizations, 'ai-1').strategicArsenal = 1;

      const result = applyDiplomaticAction(state, 'player', 'ai-1', 'arms_control_pact').state;

      expect(fixtureValue(result.civilizations.player).diplomacy.treaties).toHaveLength(0);
      expect(fixtureValue(result.civilizations['ai-1']).diplomacy.treaties).toHaveLength(0);
    });

    it('arms_control_pact requires prior contact, same #435 guard as every other treaty type', () => {
      const state = createNewGame(undefined, 'arms-control-no-contact-test', 'small');
      // No knownCivilizations set on either side -- unmet.
      const result = applyDiplomaticAction(state, 'player', 'ai-1', 'arms_control_pact').state;
      expect(result).toBe(state); // unchanged -- guard returns the input state verbatim
      expect(fixtureValue(result.civilizations.player).diplomacy.treaties).toHaveLength(0);
    });

    it('rejects diplomatic actions and treaty commits involving an eliminated civilization', () => {
      const state = createNewGame(undefined, 'eliminated-diplomacy-test', 'small');
      owned(state.civilizations, 'player').knownCivilizations = ['ai-1'];
      owned(state.civilizations, 'ai-1').knownCivilizations = ['player'];
      for (const unitId of [...fixtureValue(state.civilizations['ai-1']).units]) delete state.units[unitId];
      for (const cityId of [...fixtureValue(state.civilizations['ai-1']).cities]) delete state.cities[cityId];
      owned(state.civilizations, 'ai-1').units = [];
      owned(state.civilizations, 'ai-1').cities = [];
      owned(state.civilizations, 'ai-1').isEliminated = true;

      const action = applyDiplomaticAction(state, 'player', 'ai-1', 'open_borders');
      expect(action).toEqual({ ok: false, state, reason: 'not-alive', events: [] });

      const committed = commitTreatyAgreement(state, 'player', 'ai-1', 'open_borders').state;
      expect(committed).toBe(state);
      expect(fixtureValue(committed.civilizations.player).diplomacy.treaties).toHaveLength(0);
    });
  });

  describe('treaty proposals (#554)', () => {
    function makeTreatyState(): WorkingState {
      const state = createNewGame(undefined, 'treaty-proposal-test', 'small');
      owned(state.civilizations, 'player').knownCivilizations = ['ai-1'];
      owned(state.civilizations, 'ai-1').knownCivilizations = ['player'];
      ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = 40;
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).relationships.player = 40;
      state.pendingDiplomacyRequests = [];
      return state;
    }

    it('enqueues a proposal without touching either civ\'s treaties', () => {
      const state = makeTreatyState();
      const bus = new EventBus();
      const next = published(bus, enqueueTreatyProposal(state, 'ai-1', 'player', 'non_aggression_pact', 10));
      expect(next.pendingDiplomacyRequests).toHaveLength(1);
      expect(next.pendingDiplomacyRequests![0]).toMatchObject({
        type: 'treaty', treatyType: 'non_aggression_pact', fromCivId: 'ai-1', toCivId: 'player', turnsRemaining: 10,
      });
      expect(fixtureValue(next.civilizations.player).diplomacy.treaties).toHaveLength(0);
      expect(fixtureValue(next.civilizations['ai-1']).diplomacy.treaties).toHaveLength(0);
    });

    it('dedupes: same pair+type proposal is not enqueued twice and rejects non-finite turnsRemaining', () => {
      const state = makeTreatyState();
      expect(enqueueTreatyProposal(state, 'ai-1', 'player', 'non_aggression_pact', Number.NaN).state).toBe(state);
      let next = enqueueTreatyProposal(state, 'ai-1', 'player', 'open_borders', -1).state;
      next = enqueueTreatyProposal(next, 'player', 'ai-1', 'open_borders', -1).state;
      expect(next.pendingDiplomacyRequests).toHaveLength(1);
    });

    it('accept signs both sides and clears the request', () => {
      const state = makeTreatyState();
      const bus = new EventBus();
      let next = published(bus, enqueueTreatyProposal(state, 'ai-1', 'player', 'trade_agreement', -1));
      const requestId = fixtureValue(next.pendingDiplomacyRequests![0]).id;
      next = announced(bus, acceptDiplomaticRequest(next, 'player', requestId)).state;
      expect(fixtureValue(next.civilizations.player).diplomacy.treaties.some(t => t.type === 'trade_agreement')).toBe(true);
      expect(fixtureValue(next.civilizations['ai-1']).diplomacy.treaties.some(t => t.type === 'trade_agreement')).toBe(true);
      expect(next.pendingDiplomacyRequests).toHaveLength(0);
    });

    it('only the recipient can accept', () => {
      const state = makeTreatyState();
      const bus = new EventBus();
      let next = enqueueTreatyProposal(state, 'ai-1', 'player', 'alliance', -1).state;
      const requestId = fixtureValue(next.pendingDiplomacyRequests![0]).id;
      const after = announced(bus, acceptDiplomaticRequest(next, 'ai-1', requestId)).state; // proposer cannot self-accept
      expect(fixtureValue(after.civilizations.player).diplomacy.treaties).toHaveLength(0);
    });

    it('refuses (typed, state untouched) a treaty proposal that becomes invalid before the recipient accepts it (#1221)', () => {
      const state = makeTreatyState();
      const proposed = enqueueTreatyProposal(state, 'ai-1', 'player', 'trade_agreement', -1).state;
      const requestId = fixtureValue(proposed.pendingDiplomacyRequests![0]).id;
      ownedDiplomacy(owned(proposed.civilizations, 'player')).atWarWith = ['ai-1'];
      ownedDiplomacy(owned(proposed.civilizations, 'ai-1')).atWarWith = ['player'];

      const outcome = acceptDiplomaticRequest(proposed, 'player', requestId);

      expect(outcome.ok).toBe(false);
      if (outcome.ok) throw new Error('unreachable');
      expect(outcome.reason).toBe('request-no-longer-valid');
      expect(outcome.state).toBe(proposed);
      expect(fixtureValue(outcome.state.civilizations.player).diplomacy.treaties).toHaveLength(0);
    });

    it('reject clears the request with no relationship penalty', () => {
      const state = makeTreatyState();
      let next = enqueueTreatyProposal(state, 'ai-1', 'player', 'alliance', -1).state;
      const before = fixtureValue(next.civilizations.player).diplomacy.relationships['ai-1'] ?? 0;
      const requestId = fixtureValue(next.pendingDiplomacyRequests![0]).id;
      next = rejectDiplomaticRequest(next, 'player', requestId).state;
      expect(next.pendingDiplomacyRequests).toHaveLength(0);
      expect(fixtureValue(next.civilizations.player).diplomacy.relationships['ai-1'] ?? 0).toBe(before);
    });

    it('#901: an explicit decline (bus passed) tells the proposer via diplomacy:treaty-declined', () => {
      const state = makeTreatyState();
      const bus = new EventBus();
      const declined: unknown[] = [];
      bus.on('diplomacy:treaty-declined', e => declined.push(e));
      let next = enqueueTreatyProposal(state, 'ai-1', 'player', 'alliance', -1).state;
      const requestId = fixtureValue(next.pendingDiplomacyRequests![0]).id;

      next = published(bus, rejectDiplomaticRequest(next, 'player', requestId, true));

      expect(next.pendingDiplomacyRequests).toHaveLength(0);
      expect(declined).toEqual([{ proposerCivId: 'ai-1', targetCivId: 'player', treaty: 'alliance' }]);
    });

    it('#901: a silent reject (no bus) -- the acceptDiplomaticRequest lapsed-request path -- emits nothing', () => {
      const state = makeTreatyState();
      const bus = new EventBus();
      const declined: unknown[] = [];
      bus.on('diplomacy:treaty-declined', e => declined.push(e));
      let next = enqueueTreatyProposal(state, 'ai-1', 'player', 'alliance', -1).state;
      const requestId = fixtureValue(next.pendingDiplomacyRequests![0]).id;

      next = rejectDiplomaticRequest(next, 'player', requestId).state; // no bus

      expect(next.pendingDiplomacyRequests).toHaveLength(0);
      expect(declined).toEqual([]);
    });

    it('allows exactly one replacement at treaty expiry, before the turn processor prunes the queue', () => {
      const state = makeTreatyState();
      owned(state.civilizations, 'ai-1').isHuman = true;
      owned(owned(state.civilizations, 'player'), 'techState').completed = [...ALLIANCE_TECHS];
      const proposed = enqueueTreatyProposal(state, 'ai-1', 'player', 'open_borders', -1).state;
      const original = fixtureValue(proposed.pendingDiplomacyRequests?.[0]);
      const lastLiveTurn = { ...proposed, turn: state.turn + PENDING_DIPLOMATIC_REQUEST_TTL_TURNS - 1 };
      const other = enqueueTreatyProposal(lastLiveTurn, 'ai-1', 'player', 'trade_agreement', -1).state;
      const differentTreaty = fixtureValue(other.pendingDiplomacyRequests?.[1]);
      const expired = { ...other, turn: lastLiveTurn.turn + 1 };
      const bus = new EventBus();
      const events: unknown[] = [];
      bus.on('diplomacy:treaty-proposed', event => events.push(event));
      bus.on('diplomacy:treaty-accepted', event => events.push(event));

      expect.soft(announced(bus, applyDiplomaticAction(other, 'player', 'ai-1', 'open_borders'))).toEqual({
        ok: false, state: other, reason: 'treaty-proposal-pending', events: [],
      });
      const denied = announced(bus, acceptDiplomaticRequest(expired, 'player', original.id));
      expect(denied).toEqual({ ok: false, state: expired, reason: 'request-no-longer-valid', events: [] });
      expect(denied.state).toBe(expired);
      expect(events).toEqual([]);
      expect.soft(getPendingTreatyProposalsFor(expired, 'player')).toEqual([differentTreaty]);
      expect(pruneExpiredDiplomaticRequests(expired).pendingDiplomacyRequests).toEqual([differentTreaty]);

      const renewed = announced(bus, applyDiplomaticAction(expired, 'player', 'ai-1', 'open_borders'));

      expect(renewed.ok).toBe(true);
      expect(renewed.state.pendingDiplomacyRequests).toEqual([differentTreaty, {
        ...original, id: `treaty:player:ai-1:open_borders:${expired.turn}`,
        fromCivId: 'player', toCivId: 'ai-1', turnIssued: expired.turn,
      }]);
      expect(getPendingTreatyProposalsFor(renewed.state, 'ai-1')).toEqual([renewed.state.pendingDiplomacyRequests?.[1]]);
      expect(events).toEqual([{ fromCiv: 'player', toCiv: 'ai-1', treaty: 'open_borders' }]);
      assertBilateralWar(renewed.state);
    });

    it('does not prune a peace request or treaty proposal before its 10-turn TTL', () => {
      const state = makeTreatyState();
      let next = enqueueTreatyProposal(state, 'ai-1', 'player', 'open_borders', -1).state;
      next = { ...next, turn: next.turn + 9 };
      next = pruneExpiredDiplomaticRequests(next);
      expect(next.pendingDiplomacyRequests).toHaveLength(1);
    });

    it('tolerates a legacy-shaped peace request (no treatyType/turnsRemaining) when pruning', () => {
      const state = makeTreatyState();
      // Shaped like a pre-#554 save: only the original peace-request fields.
      state.pendingDiplomacyRequests = [
        { id: 'peace:ai-1:player:1', type: 'peace', fromCivId: 'ai-1', toCivId: 'player', turnIssued: state.turn },
      ];
      const next = pruneExpiredDiplomaticRequests({ ...state, turn: state.turn + 5 });
      expect(next.pendingDiplomacyRequests).toHaveLength(1);
      const pruned = pruneExpiredDiplomaticRequests({ ...state, turn: state.turn + 11 });
      expect(pruned.pendingDiplomacyRequests).toHaveLength(0);
    });

    it('accepting a pending arms_control_pact computes the cap at accept time, not propose time (#545 MR6)', () => {
      const state = makeTreatyState();
      owned(state.civilizations, 'ai-1').strategicArsenal = 2;
      owned(state.civilizations, 'player').strategicArsenal = 1;
      const proposed = enqueueTreatyProposal(state, 'ai-1', 'player', 'arms_control_pact', -1).state;
      const requestId = fixtureValue(proposed.pendingDiplomacyRequests![0]).id;

      // Arsenal changes between proposal and accept -- the cap must reflect
      // the CURRENT counts at accept time.
      const grown = {
        ...proposed,
        civilizations: {
          ...proposed.civilizations,
          player: { ...fixtureValue(proposed.civilizations.player), strategicArsenal: 5 },
        },
      };

      const accepted = acceptDiplomaticRequest(grown, 'player', requestId).state;
      expect(fixtureValue(accepted.civilizations.player).diplomacy.treaties).toContainEqual(
        expect.objectContaining({ type: 'arms_control_pact', arsenalCap: 5 }),
      );
      expect(fixtureValue(accepted.civilizations['ai-1']).diplomacy.treaties).toContainEqual(
        expect.objectContaining({ type: 'arms_control_pact', arsenalCap: 5 }),
      );
    });
  });
});

/**
 * #1992 — the peace-request lifecycle, model-checked against the real commands.
 *
 * Three human seats (requests queue only for a human target): A and B at war, C a bystander. Every sequence of
 * proposals both ways, accepting or rejecting the oldest pending request, answering an already-answered request
 * again (a duplicate commit), five turns passing with the per-turn prune, a new war, and A being eliminated, is run
 * against `applyDiplomaticAction('request_peace')`, `acceptDiplomaticRequest`, `rejectDiplomaticRequest`,
 * `pruneExpiredDiplomaticRequests`, `declareMajorWar` and `eliminateCivilization`. Every input is deep-frozen, so a
 * command that writes to the state it was given throws. The model, written from the contract rather than the code:
 *
 *   - one war-resolution request per pair, either direction; a second proposal is a no-op;
 *   - accepting a live request makes peace on both sides and clears every request between the pair;
 *   - a refused accept (gone, or no longer valid) changes nothing at all;
 *   - a request lives `PENDING_DIPLOMATIC_REQUEST_TTL_TURNS` turns, then the prune removes it;
 *   - eliminating a civilization removes every request it sent or received and every war it was in;
 *   - every state keeps every `GAME_STATE_INVARIANTS` entry.
 *
 * Request ids are `peace:<from>:<to>:<turn>`, so a request rejected and proposed again in the same turn gets the
 * same id, and a repeated answer to the first one answers the second: they are the same offer, so the model treats
 * a request as identified by its id, as the panel does.
 */
describe('#1992 — peace-request lifecycle, model-checked', () => {
  const [A, B, C] = ['player-1', 'player-2', 'player-3'] as const;
  type Op = 'A-asks-peace' | 'B-asks-peace' | 'accept' | 'reject' | 'answer-again' | 'wait' | 'war' | 'eliminate-A';
  const STEPS = 5;
  const TTL = 10;
  const WAIT = 5;

  interface Request { id: string; from: string; to: string; turnIssued: number }
  interface Observation {
    turn: number;
    /** A's view and B's view of the war between them. */
    war: [boolean, boolean];
    requests: string[];
    /** What the last accept returned, or null when the step was not an accept. */
    accept: string | null;
    aAlive: boolean;
  }
  interface LifecycleModel { turn: number; atWar: boolean; aAlive: boolean; requests: Request[]; answered: Request | null; accept: string | null }

  const label = (request: Request): string => `${request.from}>${request.to}@${request.turnIssued}`;
  const isPair = (request: Request): boolean =>
    (request.from === A && request.to === B) || (request.from === B && request.to === A);

  function enabledOps(model: LifecycleModel): Op[] {
    const ops: Op[] = [];
    if (model.aAlive && model.atWar) ops.push('A-asks-peace', 'B-asks-peace');
    if (model.requests.length > 0) ops.push('accept', 'reject');
    if (model.answered) ops.push('answer-again');
    ops.push('wait');
    if (model.aAlive && !model.atWar) ops.push('war');
    if (model.aAlive) ops.push('eliminate-A');
    return ops;
  }

  function accept(model: LifecycleModel, id: string, by: string): string {
    const request = model.requests.find(candidate => candidate.id === id);
    if (!request || request.to !== by) return 'request-not-found';
    model.atWar = false;
    model.requests = model.requests.filter(candidate => !isPair(candidate));
    return 'ok';
  }

  function apply(model: LifecycleModel, op: Op): void {
    model.accept = null;
    if (op === 'A-asks-peace' || op === 'B-asks-peace') {
      const [from, to] = op === 'A-asks-peace' ? [A, B] : [B, A];
      if (model.requests.some(isPair)) return;
      model.requests.push({ id: `peace:${from}:${to}:${model.turn}`, from, to, turnIssued: model.turn });
    } else if (op === 'accept') {
      const request = model.requests[0]!;
      model.answered = request;
      model.accept = accept(model, request.id, request.to);
    } else if (op === 'reject') {
      const request = model.requests[0]!;
      model.answered = request;
      model.requests = model.requests.filter(candidate => candidate.id !== request.id);
    } else if (op === 'answer-again') {
      model.accept = accept(model, model.answered!.id, model.answered!.to);
    } else if (op === 'wait') {
      model.turn += WAIT;
      model.requests = model.requests.filter(request => model.turn - request.turnIssued < TTL);
    } else if (op === 'war') {
      model.atWar = true;
    } else {
      model.aAlive = false;
      model.atWar = false;
      model.requests = model.requests.filter(request => request.from !== A && request.to !== A);
    }
  }

  const observe = (model: LifecycleModel): Observation => ({
    turn: model.turn,
    war: [model.atWar, model.atWar],
    requests: model.requests.map(label),
    accept: model.accept,
    aAlive: model.aAlive,
  });

  let world: GameState | undefined;
  /** Three humans, A and B at war, during the bystander C's turn (A can be eliminated then); cloned per script. */
  function freshWorld(): GameState {
    world ??= { ...declareMajorWar(createHotSeatGame({
      playerCount: 3,
      mapSize: 'small',
      players: [
        { name: 'A', slotId: A, civType: 'rome', isHuman: true },
        { name: 'B', slotId: B, civType: 'egypt', isHuman: true },
        { name: 'C', slotId: C, civType: 'greece', isHuman: true },
      ],
    }, 'model-check-1992-peace'), A, B).state, currentPlayer: C };
    return structuredClone(world);
  }

  function runModel(decide: Decide<Op>): { ops: Op[]; expected: Observation[] } {
    const model: LifecycleModel = { turn: freshWorld().turn, atWar: true, aAlive: true, requests: [], answered: null, accept: null };
    const ops: Op[] = [];
    const expected: Observation[] = [];
    for (let i = 0; i < STEPS; i++) {
      const op = decide(enabledOps(model));
      ops.push(op);
      apply(model, op);
      expected.push(observe(model));
    }
    return { ops, expected };
  }

  /** Runs `ops` against the real commands; each step's input is deep-frozen. */
  function runReal(ops: readonly Op[]): Array<Observation & { violations: string | null }> {
    let state = freshWorld();
    const bus = new EventBus();
    let answered: { id: string; to: string } | null = null;
    const out: Array<Observation & { violations: string | null }> = [];
    for (const op of ops) {
      const input = deepFreeze(state);
      let acceptResult: string | null = null;
      const oldest = (): { id: string; toCivId: string } => input.pendingDiplomacyRequests![0]!;
      if (op === 'A-asks-peace' || op === 'B-asks-peace') {
        const [from, to] = op === 'A-asks-peace' ? [A, B] : [B, A];
        const result = announced(bus, applyDiplomaticAction(input, from, to, 'request_peace'));
        state = result.state;
      } else if (op === 'accept' || op === 'answer-again') {
        const target: { id: string; to: string } = op === 'accept' ? { id: oldest().id, to: oldest().toCivId } : answered!;
        answered = target;
        const result = announced(bus, acceptDiplomaticRequest(input, target.to, target.id));
        acceptResult = result.ok ? 'ok' : result.reason;
        if (!result.ok && result.state !== input) acceptResult = `${result.reason} (and changed the state)`;
        state = result.state;
      } else if (op === 'reject') {
        answered = { id: oldest().id, to: oldest().toCivId };
        state = published(bus, rejectDiplomaticRequest(input, answered.to, answered.id, true));
      } else if (op === 'wait') {
        state = pruneExpiredDiplomaticRequests({ ...input, turn: input.turn + WAIT });
      } else if (op === 'war') {
        state = declareMajorWar(input, A, B).state;
      } else {
        const unitIds = Object.values(input.units).filter(unit => unit.owner === A).map(unit => unit.id);
        const stripped = removeUnits(input, unitIds, { reason: 'destroyed' }).state;
        state = eliminateCivilization(stripped, A, B).state;
      }
      const violations = collectGameStateViolations(state);
      out.push({
        turn: state.turn,
        war: [isAtWar(state.civilizations[A]!.diplomacy, B), isAtWar(state.civilizations[B]!.diplomacy, A)],
        requests: (state.pendingDiplomacyRequests ?? []).map(request => label({
          id: request.id, from: request.fromCivId, to: request.toCivId, turnIssued: request.turnIssued,
        })),
        accept: acceptResult,
        aAlive: !state.civilizations[A]!.isEliminated,
        violations: violations.length > 0 ? formatGameStateViolations(violations) : null,
      });
    }
    return out;
  }

  // Bounded: every sequence of STEPS lifecycle operations.
  const scripts = exploreScripts<Op, ReturnType<typeof runModel>>(runModel, { maxScripts: 20_000 });

  it(`the real commands agree with the model for all ${scripts.length} request sequences of ${STEPS} operations`, async () => {
    expect(scripts.length).toBeGreaterThan(1_000);
    const counterexample = await minimalCounterexample(scripts, ({ result: { ops, expected } }) => {
      const actual = runReal(ops);
      for (const [index, want] of expected.entries()) {
        const got = actual[index]!;
        const mismatch = firstMismatch({
          ...Object.fromEntries((Object.keys(want) as Array<keyof Observation>).map(key => [key, { actual: got[key], expected: want[key] }])),
          invariants: { actual: got.violations, expected: null },
        });
        if (mismatch) return { step: index + 1, consumed: index + 1, message: `after ${ops[index]}: ${mismatch}` };
      }
      return null;
    });
    expect(counterexample && formatCounterexample(counterexample, op => op)).toBeNull();
  }, simTimeout(40_000));

  it('rejects self-targeted treaty proposals and peace requests without mutating state or emitting events', () => {
    const state = makeWarState();
    const bus = new EventBus();
    const events: string[] = [];
    bus.on('diplomacy:treaty-proposed', () => events.push('treaty'));
    bus.on('diplomacy:peace-requested', () => events.push('peace'));

    expect(published(bus, enqueueTreatyProposal(state, 'player', 'player', 'open_borders', 10))).toBe(state);
    expect(published(bus, enqueuePeaceRequest(state, 'player', 'player'))).toBe(state);
    expect(events).toEqual([]);
  });

  it('rejects eliminated civs in treaty/peace request queueing, self-treaty signing, and arms control queries', () => {
    const base = makeWarState();
    const eliminated = {
      ...base,
      superweaponsEnabled: true,
      builtNationalProjects: { 'player:arms_control_treaty': { civId: 'player', cityId: 'c1', eraBuilt: 9 } },
      civilizations: {
        ...base.civilizations,
        player: { ...fixtureValue(base.civilizations['player']), isEliminated: true },
      },
    };
    const bus = new EventBus();
    expect(published(bus, enqueueTreatyProposal(eliminated, 'player', 'ai-1', 'open_borders', 10))).toBe(eliminated);
    expect(published(bus, enqueueTreatyProposal(eliminated, 'ai-1', 'player', 'open_borders', 10))).toBe(eliminated);
    expect(published(bus, enqueuePeaceRequest(eliminated, 'player', 'ai-1'))).toBe(eliminated);
    expect(published(bus, enqueuePeaceRequest(eliminated, 'ai-1', 'player'))).toBe(eliminated);
    expect(hasArmsControlTreaty(eliminated, 'player')).toBe(false);

    const dip = createDiplomacyState(['player', 'ai-1'], 'player');
    expect(signTreaty(dip, 'player', 'player', 'open_borders', 10, 1)).toBe(dip);
  });

  it('prunes self-targeted or eliminated-civ diplomatic requests and ignores self-war pairs in checkLeagueDissolution', async () => {
    const { checkLeagueDissolution } = await import('@/domain/diplomacy/diplomacy-leagues.commands');
    const base = makeWarState();
    const withStaleRequests: GameState = {
      ...base,
      civilizations: {
        ...base.civilizations,
        'ai-1': { ...fixtureValue(base.civilizations['ai-1']), isEliminated: true },
      },
      pendingDiplomacyRequests: [
        { id: 'self-req', type: 'peace', fromCivId: 'player', toCivId: 'player', turnIssued: base.turn },
        { id: 'elim-req', type: 'peace', fromCivId: 'ai-1', toCivId: 'player', turnIssued: base.turn },
      ],
    };
    const pruned = pruneExpiredDiplomaticRequests(withStaleRequests);
    expect(pruned.pendingDiplomacyRequests).toEqual([]);

    const league = {
      id: 'league-1',
      name: 'Test League',
      members: ['player', 'ai-1'],
      formedTurn: 1,
      leaderCivId: 'player',
    };
    expect(checkLeagueDissolution([league as never], [{ civA: 'player', civB: 'player' }])).toHaveLength(1);
    expect(checkLeagueDissolution([league as never], [{ civA: 'player', civB: 'ai-1' }])).toHaveLength(0);
  });

  it('guards diplomacy treachery, war pairs, state mutations, and treaty queries against invalid or eliminated inputs', async () => {
    const { applyTreachery, broadcastTreacheryPenalty, decayTreachery } = await import('@/domain/diplomacy/diplomacy-treachery.commands');
    const { addWarPair } = await import('@/domain/diplomacy/diplomacy-war.commands');
    const { decayEvents, modifyRelationship } = await import('@/domain/diplomacy/diplomacy-state.commands');
    const { hasTreatyBetween } = await import('@/domain/civs/diplomacy.queries');

    const baseDip = createDiplomacyState(['player', 'ai-1'], 'player', Number.NaN);
    expect(baseDip.relationships['ai-1']).toBe(0);
    expect(modifyRelationship(baseDip, 'ai-1', Number.NaN)).toBe(baseDip);
    expect(decayEvents(baseDip, Number.NaN)).toBe(baseDip);

    const nanTreachery = { ...baseDip, treacheryScore: Number.NaN };
    expect(applyTreachery(nanTreachery, 'alliance').treacheryScore).toBe(30);
    expect(decayTreachery({ ...baseDip, treacheryScore: 10 }, 0).treacheryScore).toBe(10);
    const negTreachery = { ...baseDip, treacheryScore: -20 };
    const allDip = { player: negTreachery, 'ai-1': createDiplomacyState(['player', 'ai-1'], 'ai-1') };
    expect(broadcastTreacheryPenalty(allDip, 'player')).toBe(allDip);

    const warBase = makeWarState();
    const peaceElim: GameState = {
      ...warBase,
      civilizations: {
        ...warBase.civilizations,
        player: {
          ...fixtureValue(warBase.civilizations['player']),
          diplomacy: {
            ...fixtureValue(warBase.civilizations['player']).diplomacy,
            atWarWith: [],
            treaties: [{ type: 'alliance', civA: 'player', civB: 'ai-1', turnsRemaining: -1 }],
          },
        },
        'ai-1': {
          ...fixtureValue(warBase.civilizations['ai-1']),
          isEliminated: true,
          diplomacy: { ...fixtureValue(warBase.civilizations['ai-1']).diplomacy, atWarWith: [] },
        },
      },
    };
    expect(addWarPair(peaceElim, 'player', 'ai-1', true).state).toBe(peaceElim);
    expect(hasTreatyBetween(peaceElim, 'player', 'player', 'alliance')).toBe(false);

    const { tickTreaties } = await import('@/domain/diplomacy/diplomacy-treaties.commands');
    const infTreatyDip = {
      ...baseDip,
      treaties: [{ type: 'non_aggression_pact' as const, civA: 'player', civB: 'ai-1', turnsRemaining: Number.POSITIVE_INFINITY }],
    };
    expect(tickTreaties(infTreatyDip).treaties).toEqual([]);
    expect(hasArmsControlTreaty({
      ...warBase,
      settings: { ...warBase.settings, superweapons: 'on' },
      builtNationalProjects: { 'ghost-civ:arms_control_treaty': { civId: 'ghost-civ', cityId: 'c1', eraBuilt: 9 } },
    }, 'ghost-civ')).toBe(false);

    const { processRelationshipDrift } = await import('@/domain/diplomacy/diplomacy-state.commands');
    const { signTreaty } = await import('@/domain/diplomacy/diplomacy-treaties.commands');
    const { enqueueTreatyProposal, enqueuePeaceRequest } = await import('@/domain/diplomacy/diplomacy-requests.commands');
    const { getRelationship } = await import('@/domain/civs/diplomacy.queries');

    const nanRelDip = { ...baseDip, relationships: { 'ai-1': Number.NaN } };
    expect(getRelationship(nanRelDip, 'ai-1')).toBe(0);
    expect(processRelationshipDrift(nanRelDip, {}).relationships['ai-1']).toBe(1);

    expect(signTreaty(baseDip, 'player', 'ai-1', 'open_borders', Number.NaN, 1)).toBe(baseDip);
    expect(signTreaty(baseDip, 'player', 'ai-1', 'open_borders', 0, 1)).toBe(baseDip);
    expect(signTreaty(baseDip, 'player', 'ai-1', 'arms_control_pact', 10, 1, Number.NaN)).toBe(baseDip);

    const nanTurnState = { ...warBase, turn: Number.NaN };
    expect(enqueueTreatyProposal(nanTurnState, 'player', 'ai-1', 'open_borders', 10).state).toBe(nanTurnState);
    expect(enqueuePeaceRequest(nanTurnState, 'player', 'ai-1').state).toBe(nanTurnState);
  });
});
