import { workingStateOf } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect, vi } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { applyDiplomaticAction, acceptDiplomaticRequest, rejectDiplomaticRequest } from '@/systems/diplomacy-system';
import { processVassalageTribute } from '@/systems/diplomacy-vassal-rules';
import { makeVassalageFixture } from './helpers/vassalage-fixture';
import type { GameState } from '@/core/types';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

const offer = (state: GameState, bus = new EventBus()) => applyDiplomaticAction(state, 'vassal', 'overlord', 'offer_vassalage', bus).state;

describe('#910 live formation', () => {
  it.each([true, false])('queues for human recipient with proposer human=%s, without early effects', human => {
    const state = makeVassalageFixture(human, true);
    const before = structuredClone(state);
    const pending = offer(state);
    expect(pending.pendingDiplomacyRequests).toEqual([expect.objectContaining({ type: 'treaty', treatyType: 'vassalage', fromCivId: 'vassal', toCivId: 'overlord' })]);
    expect(pending.civilizations).toEqual(before.civilizations);
    expect(pending.defensiveLeagues).toEqual(before.defensiveLeagues);
    expect(state).toEqual(before);
  });

  it('commits both roles, permanent treaty and league departure exactly once after consent', () => {
    const bus = new EventBus();
    const acceptedEvent = vi.fn();
    bus.on('diplomacy:treaty-accepted', acceptedEvent);
    const pending = offer(makeVassalageFixture(), bus);
    const request = pending.pendingDiplomacyRequests![0];
    expect(request).toBeDefined();
    const accepted = acceptDiplomaticRequest(pending, 'overlord', fixtureValue(request).id, bus).state;
    expect(fixtureValue(accepted.civilizations.vassal).diplomacy.vassalage.overlord).toBe('overlord');
    expect(fixtureValue(accepted.civilizations.overlord).diplomacy.vassalage.vassals).toEqual(['vassal']);
    for (const id of ['vassal', 'overlord']) expect(fixtureValue(accepted.civilizations[id]).diplomacy.treaties.filter(t => t.type === 'vassalage')).toHaveLength(1);
    expect(accepted.defensiveLeagues).toEqual([]);
    expect(pending.defensiveLeagues).toHaveLength(1);
    expect(accepted.pendingDiplomacyRequests).toEqual([]);
    expect(acceptDiplomaticRequest(accepted, 'overlord', fixtureValue(request).id, bus).state).toBe(accepted);
    expect(acceptedEvent).toHaveBeenCalledTimes(1);
  });

  it('only recipient may decide, and decline changes no obligations', () => {
    const pending = offer(makeVassalageFixture());
    expect(pending.pendingDiplomacyRequests).toHaveLength(1);
    const id = fixtureValue(pending.pendingDiplomacyRequests![0]).id;
    for (const actor of ['vassal', 'third']) {
      expect(acceptDiplomaticRequest(pending, actor, id, new EventBus()).state).toBe(pending);
      expect(rejectDiplomaticRequest(pending, actor, id)).toBe(pending);
    }
    const declined = rejectDiplomaticRequest(pending, 'overlord', id);
    expect(declined.pendingDiplomacyRequests).toEqual([]);
    expect(declined.civilizations).toEqual(pending.civilizations);
    expect(declined.defensiveLeagues).toEqual(pending.defensiveLeagues);
  });

  it('deduplicates repeated offers', () => {
    const once = offer(makeVassalageFixture());
    expect(offer(once).pendingDiplomacyRequests).toHaveLength(1);
  });

  it.each(['expired', 'recovered', 'war', 'recipient-vassal', 'eliminated'] as const)('revalidates %s without partial commitment', invalidation => {
    const state = workingStateOf(offer(makeVassalageFixture()));
    expect(state.pendingDiplomacyRequests).toHaveLength(1);
    const id = fixtureValue(state.pendingDiplomacyRequests![0]).id;
    if (invalidation === 'expired') state.turn += 10;
    if (invalidation === 'recovered') {
      ownedDiplomacy(owned(state.civilizations, 'vassal')).vassalage.peakCities = 2;
      ownedDiplomacy(owned(state.civilizations, 'vassal')).vassalage.peakMilitary = 2;
    }
    if (invalidation === 'war') ownedDiplomacy(owned(state.civilizations, 'overlord')).atWarWith.push('vassal');
    if (invalidation === 'recipient-vassal') ownedDiplomacy(owned(state.civilizations, 'overlord')).vassalage.overlord = 'third';
    if (invalidation === 'eliminated') owned(state.civilizations, 'overlord').isEliminated = true;
    const outcome = acceptDiplomaticRequest(state, 'overlord', id, new EventBus());
    // #1221: a stale accept is a typed refusal that leaves the state exactly as it was (no partial commitment,
    // no quiet conversion into a decline). The stale request ages out via the per-turn prune or a player decline.
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('unreachable');
    expect(outcome.reason).toBe('request-no-longer-valid');
    expect(outcome.state).toBe(state);
    expect(outcome.state.civilizations).toEqual(state.civilizations);
    expect(outcome.state.defensiveLeagues).toEqual(state.defensiveLeagues);
  });

  it.each(['era', 'peak', 'loss', 'unmet', 'own-vassal', 'own-overlord', 'recipient-vassal', 'cityless'] as const)('blocks ineligible %s proposal', reason => {
    const state = makeVassalageFixture();
    const vassal = owned(state.civilizations, 'vassal');
    if (reason === 'era') owned(fixtureValue(vassal), 'techState').completed = [];
    if (reason === 'peak') ownedDiplomacy(fixtureValue(vassal)).vassalage.peakCities = 1;
    if (reason === 'loss') { ownedDiplomacy(fixtureValue(vassal)).vassalage.peakCities = 2; ownedDiplomacy(fixtureValue(vassal)).vassalage.peakMilitary = 2; }
    if (reason === 'unmet') { fixtureValue(vassal).knownCivilizations = []; owned(vassal, 'visibility').tiles = {}; owned(state.civilizations, 'overlord').knownCivilizations = []; }
    if (reason === 'own-vassal') ownedDiplomacy(fixtureValue(vassal)).vassalage.overlord = 'third';
    if (reason === 'own-overlord') ownedDiplomacy(fixtureValue(vassal)).vassalage.vassals = ['third'];
    if (reason === 'recipient-vassal') ownedDiplomacy(owned(state.civilizations, 'overlord')).vassalage.overlord = 'third';
    if (reason === 'cityless') {
      fixtureValue(vassal).cities = [];
      for (const [cityId, city] of Object.entries(state.cities)) {
        if (city.owner === 'vassal') delete state.cities[cityId];
      }
    }
    expect(offer(state).pendingDiplomacyRequests).toEqual([]);
  });

  it('never transfers negative income in reverse', () => {
    expect(processVassalageTribute(-7).tributeAmount).toBe(0);
    expect(processVassalageTribute(0).tributeAmount).toBe(0);
    expect(processVassalageTribute(7).tributeAmount).toBe(1);
  });
});

describe('#910 AI recipient consent', () => {
  it.each([true, false])('evaluates and commits immediately for proposer human=%s', human => {
    const state = makeVassalageFixture(human, false);
    const accepted = offer(state);
    expect(accepted.pendingDiplomacyRequests).toEqual([]);
    expect(fixtureValue(accepted.civilizations.vassal).diplomacy.vassalage.overlord).toBe('overlord');
  });
  it('declines a hostile or overburdened offer without hidden-state evaluation', () => {
    const state = makeVassalageFixture(true, false);
    ownedDiplomacy(owned(state.civilizations, 'overlord')).relationships.vassal = -1;
    expect(offer(state)).toBe(state);
    ownedDiplomacy(owned(state.civilizations, 'overlord')).relationships.vassal = 30;
    owned(state.civilizations, 'overlord').units = [];
    expect(offer(state)).toBe(state);
  });
});


it.each(['explorer', 'standard', 'veteran'] as const)('AI consent is stable across difficulty and hidden foreign military: %s', difficulty => {
  const state = makeVassalageFixture(true, false); state.opponentChallenge = difficulty;
  const baseline = offer(state);
  const hidden = workingStateOf(state);
  for (const id of fixtureValue(hidden.civilizations.vassal).units) delete hidden.units[id];
  owned(hidden.civilizations, 'vassal').units = [];
  owned(owned(hidden.civilizations, 'overlord'), 'visibility').tiles = {};
  const changed = offer(hidden);
  expect(fixtureValue(changed.civilizations.overlord).diplomacy.vassalage).toEqual(fixtureValue(baseline.civilizations.overlord).diplomacy.vassalage);
  expect(fixtureValue(changed.civilizations.vassal).diplomacy.vassalage.overlord).toBe('overlord');
});

it('allows separate independent vassals under one overlord without nesting or duplicate treaties', () => {
  let state = offer(makeVassalageFixture());
  state = workingStateOf(acceptDiplomaticRequest(state, 'overlord', fixtureValue(state.pendingDiplomacyRequests![0]).id, new EventBus()).state);
  ownedDiplomacy(owned(state.civilizations, 'third')).vassalage.peakCities = 3;
  const pending = applyDiplomaticAction(state, 'third', 'overlord', 'offer_vassalage', new EventBus()).state;
  const after = acceptDiplomaticRequest(pending, 'overlord', fixtureValue(pending.pendingDiplomacyRequests![0]).id, new EventBus()).state;
  expect(fixtureValue(after.civilizations.overlord).diplomacy.vassalage.vassals).toEqual(['vassal', 'third']);
  expect(fixtureValue(after.civilizations.overlord).diplomacy.vassalage.overlord).toBeNull();
  expect(fixtureValue(after.civilizations.overlord).diplomacy.treaties.filter(t => t.type === 'vassalage')).toHaveLength(2);
});

it('getVassalageMilitaryCount returns 0 for eliminated civs and excludes dead units', async () => {
  const { getVassalageMilitaryCount } = await import('@/systems/diplomacy-vassal-rules');
  const state = makeVassalageFixture();
  const baseCount = getVassalageMilitaryCount(state, 'overlord');
  expect(baseCount).toBeGreaterThan(0);

  const firstCombatUnitId = fixtureValue(state.civilizations.overlord).units.find(id => state.units[id]?.owner === 'overlord')!;
  const withDeadUnit: GameState = {
    ...state,
    units: { ...state.units, [firstCombatUnitId]: { ...fixtureValue(state.units[firstCombatUnitId]), health: 0 } },
  };
  expect(getVassalageMilitaryCount(withDeadUnit, 'overlord')).toBe(baseCount - 1);

  const eliminated: GameState = {
    ...state,
    civilizations: { ...state.civilizations, overlord: { ...fixtureValue(state.civilizations.overlord), isEliminated: true } },
  };
  expect(getVassalageMilitaryCount(eliminated, 'overlord')).toBe(0);
});
