import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import {
  getMinorCivLeagueForMember,
  getMinorCivLeaguePreference,
  processMinorCivLeagueTurn,
  reconcileMinorCivLeagues,
} from '@/domain/minor-civs/minor-civ-league.queries';
import { conquestMinorCiv, peacefullyAbsorbMinorCiv, processMinorCivTurn as rawProcessMinorCivTurn } from '@/domain/minor-civs/minor-civ.turn';
import { fallbackCombatCommandPort } from '@/systems/combat-command-fallback';
const processMinorCivTurn = (
  state: Parameters<typeof rawProcessMinorCivTurn>[0],
  bus: Parameters<typeof rawProcessMinorCivTurn>[1],
) => rawProcessMinorCivTurn(state, bus, undefined, fallbackCombatCommandPort);
import { chooseMinorCivQueueItem, evaluateMinorCivEconomyPosture } from '@/domain/minor-civs/minor-civ-economy.queries';
import { MINOR_CIV_LEAGUE_RULES } from '@/domain/minor-civs/minor-civ-league.catalog';
import { setMinorCivWarState } from '@/domain/minor-civs/minor-civ-actions.commands';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

function makeEligiblePairState(seed: string) {
  const state = createNewGame(undefined, seed, 'medium');
  const [first, second, ...others] = Object.values(state.minorCivs);
  owned(state.cities, fixtureValue(first).cityId).position = { q: 8, r: 8 };
  owned(state.cities, fixtureValue(second).cityId).position = { q: 10, r: 8 };
  for (const minorCiv of others) owned(state.minorCivs, minorCiv.id).isDestroyed = true;
  state.turn = 20;
  owned(state, 'minorCivLeagues').nextCheckTurn = 20;
  owned(state, 'minorCivLeagues').eligibleAfterTurnByMinorCiv = Object.fromEntries(
    Object.keys(state.minorCivs).map(minorCivId => [minorCivId, 0]),
  );
  return { state, first, second };
}

describe('minor-civ league lifecycle', () => {
  it.each([
    ['explorer', 3],
    ['standard', 2],
    ['veteran', 1],
  ] as const)('keeps the full %s preparation warning delay', (challenge, delay) => {
    const { state, first, second } = makeEligiblePairState(`minor-civ-league-delay-${challenge}`);
    state.turn = 40;
    state.opponentChallenge = challenge;
    owned(owned(state.civilizations, 'player'), 'techState').completed = TECH_TREE.filter(tech => tech.era === 2).map(tech => tech.id);
    owned(state, 'minorCivLeagues').leagues = {
      'minor-compact-1': {
        id: 'minor-compact-1', nameKey: 'amber', charter: 'commerce',
        memberIds: [fixtureValue(first).id, fixtureValue(second).id].sort(), formedTurn: 30, readiness: { kind: 'quiet' },
      },
    };
    const concerned = setMinorCivWarState(state, 'player', fixtureValue(first).id, true).state;

    expect(getMinorCivLeaguePreference({ ...concerned, turn: concerned.turn + delay - 1 }, fixtureValue(second).id, 'settled'))
      .toEqual({ kind: 'none', reason: 'warning' });
    expect(getMinorCivLeaguePreference({ ...concerned, turn: concerned.turn + delay }, fixtureValue(second).id, 'settled'))
      .toEqual({ kind: 'defense', reason: 'preparation' });
  });

  it('records concern from a member war with a mature major and withholds preparation through the warning delay', () => {
    const { state, first, second } = makeEligiblePairState('minor-civ-league-concern');
    state.turn = 40;
    owned(owned(state.civilizations, 'player'), 'techState').completed = TECH_TREE.filter(tech => tech.era === 2).map(tech => tech.id);
    owned(state, 'minorCivLeagues').leagues = {
      'minor-compact-1': {
        id: 'minor-compact-1', nameKey: 'amber', charter: 'commerce',
        memberIds: [fixtureValue(first).id, fixtureValue(second).id].sort(), formedTurn: 30, readiness: { kind: 'quiet' },
      },
    };

    const result = setMinorCivWarState(state, 'player', fixtureValue(first).id, true).state;

    expect(result.minorCivLeagues!.leagues['minor-compact-1']!.readiness)
      .toEqual({ kind: 'concern', sinceTurn: 40 });
    expect(getMinorCivLeaguePreference(result, fixtureValue(second).id, 'settled'))
      .toEqual({ kind: 'none', reason: 'warning' });
    const preparationReady = { ...result, turn: 42 };
    expect(getMinorCivLeaguePreference(preparationReady, fixtureValue(second).id, 'settled'))
      .toEqual({ kind: 'defense', reason: 'preparation' });
  });

  it('moves to cooling immediately when the last mature concern source makes peace', () => {
    const { state, first, second } = makeEligiblePairState('minor-civ-league-cooling');
    state.turn = 40;
    owned(owned(state.civilizations, 'player'), 'techState').completed = TECH_TREE.filter(tech => tech.era === 2).map(tech => tech.id);
    owned(state, 'minorCivLeagues').leagues = {
      'minor-compact-1': {
        id: 'minor-compact-1', nameKey: 'amber', charter: 'commerce',
        memberIds: [fixtureValue(first).id, fixtureValue(second).id].sort(), formedTurn: 30, readiness: { kind: 'quiet' },
      },
    };
    const concerned = setMinorCivWarState(state, 'player', fixtureValue(first).id, true).state;

    const result = setMinorCivWarState(concerned, 'player', fixtureValue(first).id, false).state;

    expect(result.minorCivLeagues!.leagues['minor-compact-1']!.readiness)
      .toEqual({ kind: 'cooling', sinceTurn: 40 });
    expect(getMinorCivLeaguePreference(result, fixtureValue(second).id, 'settled'))
      .toEqual({ kind: 'commerce', reason: 'charter' });
  });

  it('forms a compact for two eligible nearby independent minor civilizations at the first due check', () => {
    const { state, first, second } = makeEligiblePairState('minor-civ-league-formation');

    const result = processMinorCivLeagueTurn(state);

    expect(Object.values(result.minorCivLeagues!.leagues)).toEqual([
      expect.objectContaining({
        id: 'minor-compact-1',
        memberIds: [fixtureValue(first).id, fixtureValue(second).id].sort(),
        formedTurn: 20,
        readiness: { kind: 'quiet' },
      }),
    ]);
    expect(result.minorCivLeagues).toMatchObject({
      nextId: 2,
      nextCheckTurn: 24,
      lastProcessedTurn: 20,
    });
  });

  it('does not admit a new minor before its grace deadline, but records the due check once', () => {
    const { state } = makeEligiblePairState('minor-civ-league-grace');
    for (const minorCivId of Object.keys(state.minorCivs)) {
      owned(state, 'minorCivLeagues').eligibleAfterTurnByMinorCiv[minorCivId] = state.turn + 1;
    }

    const first = processMinorCivLeagueTurn(state);
    const second = processMinorCivLeagueTurn(first);

    expect(first.minorCivLeagues).toMatchObject({
      leagues: {},
      lastProcessedTurn: 20,
      nextCheckTurn: 24,
    });
    expect(second).toEqual(first);
  });

  it('runs the compact scheduler through the canonical minor-civilization turn', () => {
    const { state, first, second } = makeEligiblePairState('minor-civ-league-turn-integration');

    const result = processMinorCivTurn(state, new EventBus());

    expect(Object.values(result.minorCivLeagues!.leagues)).toEqual([
      expect.objectContaining({ memberIds: [fixtureValue(first).id, fixtureValue(second).id].sort() }),
    ]);
  });

  it('requires every member pair to be within the compact radius', () => {
    const { state, first, second } = makeEligiblePairState('minor-civ-league-clique');
    const third = Object.values(state.minorCivs).find(minorCiv => (
      minorCiv.id !== fixtureValue(first).id && minorCiv.id !== fixtureValue(second).id
    ))!;
    owned(state.minorCivs, third.id).isDestroyed = false;
    owned(state.cities, third.cityId).owner = third.id;
    owned(state.cities, third.cityId).position = { q: 20, r: 8 };
    owned(state.minorCivs, fixtureValue(first).id).definitionId = 'carthage';
    owned(state.minorCivs, fixtureValue(second).id).definitionId = 'zanzibar';
    owned(state.minorCivs, third.id).definitionId = 'sparta';
    owned(state, 'minorCivLeagues').eligibleAfterTurnByMinorCiv[third.id] = 0;

    const result = processMinorCivLeagueTurn(state);

    expect(Object.values(result.minorCivLeagues!.leagues)[0]!.memberIds).toEqual([fixtureValue(first).id, fixtureValue(second).id].sort());
  });

  it('dissolves an incompatible compact and gives each surviving member a fresh rejoin grace period', () => {
    const { state, first, second } = makeEligiblePairState('minor-civ-league-reconcile');
    owned(state, 'minorCivLeagues').leagues = {
      'minor-compact-1': {
        id: 'minor-compact-1',
        nameKey: 'amber',
        charter: 'cooperation',
        memberIds: [fixtureValue(first).id, fixtureValue(second).id].sort(),
        formedTurn: 19,
        readiness: { kind: 'quiet' },
      },
    };
    ownedDiplomacy(fixtureValue(state.minorCivs[fixtureValue(first).id])).atWarWith.push(fixtureValue(second).id);

    const result = reconcileMinorCivLeagues(state);

    expect(result.minorCivLeagues!.leagues).toEqual({});
    expect(result.minorCivLeagues!.eligibleAfterTurnByMinorCiv).toMatchObject({
      [fixtureValue(first).id]: state.turn + MINOR_CIV_LEAGUE_RULES.admissionGraceTurns,
      [fixtureValue(second).id]: state.turn + MINOR_CIV_LEAGUE_RULES.admissionGraceTurns,
    });
  });

  it('reconciles immediately through both canonical conquest and peaceful absorption paths', () => {
    const makeCompactedState = (seed: string) => {
      const fixture = makeEligiblePairState(seed);
      owned(fixture.state, 'minorCivLeagues').leagues = {
        'minor-compact-1': {
          id: 'minor-compact-1', nameKey: 'amber', charter: 'cooperation',
          memberIds: [fixtureValue(fixture.first).id, fixtureValue(fixture.second).id].sort(), formedTurn: 19,
          readiness: { kind: 'quiet' },
        },
      };
      return fixture;
    };
    const conquered = makeCompactedState('minor-civ-league-conquest');
    const absorbed = makeCompactedState('minor-civ-league-absorption');
    ownedDiplomacy(owned(conquered.state.civilizations, 'player')).atWarWith = [fixtureValue(conquered.first).id];

    const afterConquest = conquestMinorCiv(conquered.state, fixtureValue(conquered.first).id, 'player').state;
    const afterAbsorption = peacefullyAbsorbMinorCiv(absorbed.state, fixtureValue(absorbed.first).id, 'player').state;

    expect(afterConquest.minorCivLeagues!.leagues).toEqual({});
    expect(afterConquest.minorCivLeagues!.eligibleAfterTurnByMinorCiv[fixtureValue(conquered.second).id])
      .toBe(afterConquest.turn + 10);
    expect(afterAbsorption.minorCivLeagues!.leagues).toEqual({});
    expect(afterAbsorption.minorCivLeagues!.eligibleAfterTurnByMinorCiv[fixtureValue(absorbed.second).id])
      .toBe(afterAbsorption.turn + 10);
  });

  it('uses a strict majority for the founding charter and exposes only settled compact preferences', () => {
    const { state, first, second } = makeEligiblePairState('minor-civ-league-charter');
    owned(state.minorCivs, fixtureValue(first).id).definitionId = 'carthage';
    owned(state.minorCivs, fixtureValue(second).id).definitionId = 'zanzibar';

    const result = processMinorCivLeagueTurn(state);

    expect(Object.values(result.minorCivLeagues!.leagues)[0]).toMatchObject({ charter: 'commerce' });
    expect(getMinorCivLeaguePreference(result, fixtureValue(first).id, 'settled')).toEqual({
      kind: 'commerce', reason: 'charter',
    });
    expect(getMinorCivLeaguePreference(result, fixtureValue(first).id, 'fortifying')).toEqual({
      kind: 'none', reason: 'own-needs',
    });
  });

  it('raises a legal charter-matching building above the ordinary production choice without changing legality', () => {
    const { state, first, second } = makeEligiblePairState('minor-civ-league-learning-production');
    owned(state.minorCivs, fixtureValue(first).id).definitionId = 'sparta';
    owned(state.minorCivs, fixtureValue(second).id).definitionId = 'carthage';
    owned(state.cities, fixtureValue(first).cityId).buildings = ['walls', 'barracks'];
    const existingUnitId = fixtureValue(state.minorCivs[fixtureValue(first).id]).units[0]!;
    state.units['compact-test-extra-unit'] = {
      ...state.units[existingUnitId]!,
      id: 'compact-test-extra-unit',
    };
    owned(state.minorCivs, fixtureValue(first).id).units.push('compact-test-extra-unit');
    owned(state, 'minorCivLeagues').leagues = {
      'minor-compact-1': {
        id: 'minor-compact-1',
        nameKey: 'amber',
        charter: 'commerce',
        memberIds: [fixtureValue(first).id, fixtureValue(second).id].sort(),
        formedTurn: 20,
        readiness: { kind: 'quiet' },
      },
    };
    const baseline = structuredClone(state);
    owned(baseline, 'minorCivLeagues').leagues = {};

    expect(chooseMinorCivQueueItem(baseline, fixtureValue(first).id)).toBe('workshop');
    expect(chooseMinorCivQueueItem(state, fixtureValue(first).id)).toBe('monument');
  });

  it('changes a settled peer to a legal defensive production choice only after the full warning', () => {
    const { state, first, second } = makeEligiblePairState('minor-civ-league-defense-production');
    state.turn = 42;
    owned(owned(state.civilizations, 'player'), 'techState').completed = TECH_TREE.filter(tech => tech.era === 2).map(tech => tech.id);
    owned(state, 'minorCivLeagues').leagues = {
      'minor-compact-1': {
        id: 'minor-compact-1', nameKey: 'amber', charter: 'commerce',
        memberIds: [fixtureValue(first).id, fixtureValue(second).id].sort(), formedTurn: 30, readiness: { kind: 'concern', sinceTurn: 40 },
      },
    };
    ownedDiplomacy(fixtureValue(state.minorCivs[fixtureValue(first).id])).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [fixtureValue(first).id];
    owned(state.cities, fixtureValue(second).cityId).buildings = ['dock', 'monument', 'temple', 'library'];
    const firstUnit = state.units[fixtureValue(state.minorCivs[fixtureValue(first).id]).units[0]!];
    state.units['compact-peer-unit'] = {
      ...fixtureValue(firstUnit),
      id: 'compact-peer-unit',
      owner: fixtureValue(second).id,
      position: { ...state.cities[fixtureValue(second).cityId]!.position },
    };
    owned(state.minorCivs, fixtureValue(second).id).units = ['compact-peer-unit'];
    const baseline = structuredClone(state);
    owned(baseline, 'minorCivLeagues').leagues['minor-compact-1']!.readiness = { kind: 'quiet' };

    const preparedChoice = chooseMinorCivQueueItem(state, fixtureValue(second).id);

    expect(evaluateMinorCivEconomyPosture(state, fixtureValue(second).id)).toBe('settled');
    expect(getMinorCivLeaguePreference(state, fixtureValue(second).id, 'settled')).toEqual({ kind: 'defense', reason: 'preparation' });
    expect(preparedChoice).not.toBe(chooseMinorCivQueueItem(baseline, fixtureValue(second).id));
    expect(['walls', 'barracks', 'warrior', 'archer', 'spearman']).toContain(preparedChoice);
  });

  it('reconciles readiness using deduplicated living members rather than a stale removed member', () => {
    const { state, first, second } = makeEligiblePairState('minor-civ-league-dedup-readiness');
    const extras = Object.values(state.minorCivs).filter(m => m.id !== fixtureValue(first).id && m.id !== fixtureValue(second).id);
    const third = fixtureValue(extras[0]);
    const fourth = fixtureValue(extras[1]);
    owned(state.minorCivs, third.id).isDestroyed = false;
    owned(state.cities, third.cityId).owner = third.id;
    owned(state.cities, third.cityId).position = { q: 11, r: 8 };
    owned(state.minorCivs, fourth.id).isDestroyed = false;
    owned(state.cities, fourth.cityId).owner = fourth.id;
    owned(state.cities, fourth.cityId).position = { q: 12, r: 8 };
    state.turn = 40;
    owned(owned(state.civilizations, 'player'), 'techState').completed = TECH_TREE.filter(tech => tech.era === 2).map(tech => tech.id);
    // `first` is at war with mature `player` and listed in both compacts; compact-1 claims `first`
    // first, so compact-2 is deduplicated down to [third, fourth] (neither at war) and must stay quiet.
    ownedDiplomacy(fixtureValue(state.minorCivs[fixtureValue(first).id])).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [fixtureValue(first).id];
    owned(state, 'minorCivLeagues').leagues = {
      'minor-compact-1': {
        id: 'minor-compact-1', nameKey: 'amber', charter: 'commerce',
        memberIds: [fixtureValue(first).id, fixtureValue(second).id].sort(), formedTurn: 20, readiness: { kind: 'quiet' },
      },
      'minor-compact-2': {
        id: 'minor-compact-2', nameKey: 'cedar', charter: 'commerce',
        memberIds: [fixtureValue(first).id, third.id, fourth.id].sort(), formedTurn: 25, readiness: { kind: 'quiet' },
      },
    };

    const reconciled = reconcileMinorCivLeagues(state);

    expect(reconciled.minorCivLeagues!.leagues['minor-compact-1']!.readiness).toEqual({ kind: 'concern', sinceTurn: 40 });
    expect(reconciled.minorCivLeagues!.leagues['minor-compact-2']!.memberIds).toEqual([third.id, fourth.id].sort());
    expect(reconciled.minorCivLeagues!.leagues['minor-compact-2']!.readiness).toEqual({ kind: 'quiet' });
  });

  it('recovers from non-finite cooling sinceTurn and hides destroyed minor civs from getMinorCivLeagueForMember', async () => {
    const { state, first, second } = makeEligiblePairState('minor-civ-league-nan-cooling');
    state.turn = 20;
    owned(state, 'minorCivLeagues').leagues = {
      'minor-compact-1': {
        id: 'minor-compact-1',
        nameKey: 'amber',
        charter: 'commerce',
        memberIds: [fixtureValue(first).id, fixtureValue(second).id].sort(),
        formedTurn: 10,
        readiness: { kind: 'cooling', sinceTurn: Number.NaN },
      },
    };

    const reconciled = reconcileMinorCivLeagues(state);
    expect(reconciled.minorCivLeagues!.leagues['minor-compact-1']!.readiness).toEqual({ kind: 'quiet' });

    owned(owned(state.civilizations, 'player'), 'techState').completed = TECH_TREE.filter(tech => tech.era === 2).map(tech => tech.id);
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [fixtureValue(first).id];
    const bilateralConcern = reconcileMinorCivLeagues(reconciled);
    expect(bilateralConcern.minorCivLeagues!.leagues['minor-compact-1']!.readiness).toEqual({ kind: 'concern', sinceTurn: 20 });

    owned(state.minorCivs, fixtureValue(first).id).isDestroyed = true;
    expect(getMinorCivLeagueForMember(state, fixtureValue(first).id)).toBeNull();

    const { createMinorCivLeagueState } = await import('@/domain/minor-civs/minor-civ-league.queries');
    const nanTurnState = { ...state, turn: Number.NaN };
    const created = createMinorCivLeagueState(nanTurnState);
    expect(Number.isFinite(created.nextCheckTurn)).toBe(true);

    owned(state.minorCivs, fixtureValue(first).id).isDestroyed = false;
    owned(state, 'minorCivLeagues').leagues['minor-compact-1']!.readiness = { kind: 'concern', sinceTurn: Number.NaN };
    expect(getMinorCivLeaguePreference(state, fixtureValue(first).id, 'settled')).toEqual({ kind: 'none', reason: 'warning' });
  });
});
