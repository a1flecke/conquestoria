import type { WorkingState } from '@/core/working-state';
import { owned } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { draftOf } from '@/kernel/immutability';
import { describe, expect, it } from 'vitest';
import type { GameState } from '@/core/types';
import { foundCity } from '@/domain/cities/city-founding.commands';
import {
  ageCouncilMemoryOutcomes,
  evictObsoleteCouncilMemory,
  formatCouncilMemoryEntry,
  getCouncilMemoryEntries,
  getNextCouncilCallback,
  markCouncilCallbackDelivered,
  recordCouncilDisagreement,
  recordCouncilOutcome,
  rememberCouncilDecision,
  shouldEmitCouncilCallback,
} from '@/systems/council-memory';
import { makeCouncilFixture } from '../adapters/ui/helpers/council-fixture';
import { deepFreeze } from '@/kernel/published-state-freeze';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

function ensurePlayerCity(state: WorkingState): string {
  const existing = fixtureValue(state.civilizations.player).cities[0];
  if (existing) {
    return existing;
  }
  const settler = Object.values(state.units).find(unit => unit.owner === 'player' && unit.type === 'settler');
  if (!settler) {
    throw new Error('expected player settler for council memory fixture');
  }
  const city = foundCity('player', settler.position, state.map, mkC());
  state.cities[city.id] = city;
  owned(state.civilizations, 'player').cities.push(city.id);
  return city.id;
}

describe('council-memory', () => {
  it('stores structured council memory facts instead of rendered summary strings', () => {
    const { state } = makeCouncilFixture();

    const next = rememberCouncilDecision(state, 'player', {
      key: 'expand-west',
      advisor: 'chancellor',
      kind: 'frontier-expansion',
      turn: 40,
      subjects: {
        cityId: 'city-west',
        regionKey: 'frontier-west',
      },
    });

    expect(fixtureValue(next.player).entries[0]).toMatchObject({
      key: 'expand-west',
      advisor: 'chancellor',
      kind: 'frontier-expansion',
      subjects: { cityId: 'city-west', regionKey: 'frontier-west' },
    });
    expect('summary' in fixtureValue(fixtureValue(next.player).entries[0])).toBe(false);
  });

  it('formats recalled council memory from current viewer knowledge instead of persisted prose', () => {
    const { state } = makeCouncilFixture({ metForeignCiv: true, discoveredForeignCity: false });
    state.cities['city-rival'] = {
      ...fixtureValue(state.cities['city-rome']),
      id: 'city-rival',
      name: 'Atlantis Harbor',
      owner: 'ai-1',
      position: { q: 9, r: 9 },
    };

    const memory = rememberCouncilDecision(state, 'player', {
      key: 'watch-rival-harbor',
      advisor: 'spymaster',
      kind: 'watch-rival-city',
      turn: 41,
      subjects: {
        civId: 'ai-1',
        cityId: 'city-rival',
      },
    });

    const formatted = formatCouncilMemoryEntry(fixtureValue(fixtureValue(memory.player).entries[0]), state, 'player');
    expect(formatted).not.toContain('city-rival');
    expect(formatted).toContain('an undiscovered foreign city');
  });

  // #1004: procedural maps now carry landmass regionKeys from turn 1 rather
  // than only after a reload, so this prose (which interpolates the raw
  // zero-indexed `continent-N` / `island-N` key) went from rarely-seen to the
  // normal wording. Advisor text is player-facing and read by kids.
  describe('frontier-expansion region wording', () => {
    function expansionProse(regionKey: string | undefined): string {
      const { state } = makeCouncilFixture();
      const memory = rememberCouncilDecision(state, 'player', {
        key: `expand-${regionKey ?? 'none'}`,
        advisor: 'explorer',
        kind: 'frontier-expansion',
        turn: 12,
        subjects: regionKey ? { regionKey } : {},
      });
      return formatCouncilMemoryEntry(fixtureValue(fixtureValue(memory.player).entries[0]), state, 'player');
    }

    it('names a continent in words, never as a zero-indexed internal key', () => {
      const prose = expansionProse('continent-0');
      expect(prose).toContain('the first continent');
      expect(prose).not.toContain('continent 0');
      expect(prose).not.toContain('continent-0');
    });

    it('names an island the same way', () => {
      expect(expansionProse('island-2')).toContain('the third island');
    });

    it('falls back to a 1-based number past the ordinal words rather than saying "0"', () => {
      const prose = expansionProse('continent-12');
      expect(prose).toContain('continent 13');
      expect(prose).not.toContain('continent 12');
    });

    it('still says "the frontier" when no region is known', () => {
      expect(expansionProse(undefined)).toContain('the frontier');
    });

    it('leaves an unrecognized region key readable rather than dropping it', () => {
      expect(expansionProse('northern-reach')).toContain('northern reach');
    });
  });

  it('preserves council memory through save round-trip without changing viewer-safe formatting rules', () => {
    const { state } = makeCouncilFixture();

    const remembered = rememberCouncilDecision(state, 'player', {
      key: 'build-archive',
      advisor: 'scholar',
      kind: 'wonder-plan',
      turn: 52,
      subjects: {
        wonderId: 'world-archive',
        cityId: 'city-river',
      },
    });

    const roundTrip = JSON.parse(JSON.stringify(remembered)) as GameState['councilMemory'];
    expect(fixtureValue(fixtureValue(roundTrip?.player).entries[0]).subjects.wonderId).toBe('world-archive');
  });

  it('caps callback frequency: at most one callback per entry per 10 turns', () => {
    const { state } = makeCouncilFixture();
    const remembered = rememberCouncilDecision(state, 'player', {
      key: 'fortify-border',
      advisor: 'warchief',
      kind: 'frontier-expansion',
      turn: 20,
      subjects: { regionKey: 'frontier-east' },
    });
    const memory = draftOf(remembered);
    fixtureValue(fixtureValue(memory.player).entries[0]).lastCallbackTurn = 25;
    state.councilMemory = memory;
    state.turn = 30;

    expect(shouldEmitCouncilCallback(state, 'player')).toBe(false);

    state.turn = 36;
    expect(shouldEmitCouncilCallback(state, 'player')).toBe(true);
  });

  it('caps callback frequency: at most 2 callbacks per era across all entries', () => {
    const { state } = makeCouncilFixture();
    const remembered = rememberCouncilDecision(state, 'player', {
      key: 'build-walls',
      advisor: 'warchief',
      kind: 'city-development',
      turn: 20,
      subjects: { cityId: 'city-center' },
    });
    const memory = draftOf(remembered);
    fixtureValue(fixtureValue(memory.player).entries[0]).lastCallbackTurn = 15;
    fixtureValue(memory.player).eraCallbackCount = 2;
    state.councilMemory = memory;
    state.turn = 40;

    expect(shouldEmitCouncilCallback(state, 'player')).toBe(false);
  });

  it('evicts memory entries for cities that were captured and does not produce callbacks from them', () => {
    const { state } = makeCouncilFixture();
    const cityId = ensurePlayerCity(state);
    const remembered = rememberCouncilDecision(state, 'player', {
      key: 'fortify-rome',
      advisor: 'warchief',
      kind: 'city-development',
      turn: 30,
      subjects: { cityId },
    });
    state.councilMemory = remembered;
    owned(state.cities, cityId).owner = 'ai-1';

    const evicted = evictObsoleteCouncilMemory(state, 'player');
    expect(fixtureValue(evicted.player).entries.find(e => e.key === 'fortify-rome')?.outcome).toBe('obsolete');
    expect(shouldEmitCouncilCallback(state, 'player')).toBe(false);
  });

  it('uses current city labels in callbacks even if the city was renamed after the memory was stored', () => {
    const { state } = makeCouncilFixture();
    const cityId = ensurePlayerCity(state);
    const remembered = rememberCouncilDecision(state, 'player', {
      key: 'expand-harbor',
      advisor: 'treasurer',
      kind: 'city-development',
      turn: 35,
      subjects: { cityId },
    });
    state.councilMemory = remembered;
    owned(state.cities, cityId).name = 'New Harbor';

    const formatted = formatCouncilMemoryEntry(fixtureValue(fixtureValue(remembered.player).entries[0]), state, 'player');
    expect(formatted).toContain('New Harbor');
    expect(formatted).not.toContain(cityId);
  });

  it('initializes cleanly from a legacy save that has no councilMemory field', () => {
    const { state } = makeCouncilFixture();
    const legacyState = { ...state };
    delete legacyState.councilMemory;

    const next = rememberCouncilDecision(legacyState, 'player', {
      key: 'first-memory',
      advisor: 'chancellor',
      kind: 'frontier-expansion',
      turn: 1,
      subjects: { regionKey: 'frontier-south' },
    });

    expect(fixtureValue(next.player).entries).toHaveLength(1);
    expect(fixtureValue(fixtureValue(next.player).entries[0]).key).toBe('first-memory');
  });

  it('transitions a memory entry from pending to followed when the player acts on the recommendation', () => {
    const { state } = makeCouncilFixture();
    const remembered = rememberCouncilDecision(state, 'player', {
      key: 'build-archive',
      advisor: 'scholar',
      kind: 'wonder-plan',
      turn: 20,
      subjects: { wonderId: 'world-archive', cityId: 'city-river' },
    });
    state.councilMemory = remembered;

    const updated = recordCouncilOutcome(state, 'player', 'build-archive', 'followed');
    expect(fixtureValue(updated.player).entries.find(e => e.key === 'build-archive')?.outcome).toBe('followed');
  });

  it('transitions a memory entry to ignored after 15 turns with no matching player action', () => {
    const { state } = makeCouncilFixture();
    const remembered = rememberCouncilDecision(state, 'player', {
      key: 'expand-west',
      advisor: 'chancellor',
      kind: 'frontier-expansion',
      turn: 10,
      subjects: { regionKey: 'frontier-west' },
    });
    state.councilMemory = remembered;
    state.turn = 26;

    const aged = ageCouncilMemoryOutcomes(state, 'player');
    expect(fixtureValue(aged.player).entries.find(e => e.key === 'expand-west')?.outcome).toBe('ignored');
  });

  it('produces an "I told you so" callback when a followed recommendation succeeds', () => {
    const { state } = makeCouncilFixture();
    const remembered = rememberCouncilDecision(state, 'player', {
      key: 'build-archive',
      advisor: 'scholar',
      kind: 'wonder-plan',
      turn: 20,
      subjects: { wonderId: 'world-archive', cityId: 'city-river' },
    });
    const memory = draftOf(remembered);
    fixtureValue(fixtureValue(memory.player).entries[0]).outcome = 'followed';
    state.councilMemory = memory;

    recordCouncilOutcome(state, 'player', 'build-archive', 'succeeded');
    const callback = getNextCouncilCallback(state, 'player');

    expect(callback?.advisor).toBe('scholar');
    expect(callback?.tone).toBe('smug');
  });

  it('produces a resentful callback when an ignored recommendation would have succeeded', () => {
    const { state } = makeCouncilFixture();
    const remembered = rememberCouncilDecision(state, 'player', {
      key: 'fortify-border',
      advisor: 'warchief',
      kind: 'frontier-expansion',
      turn: 10,
      subjects: { regionKey: 'frontier-east' },
    });
    const memory = draftOf(remembered);
    fixtureValue(fixtureValue(memory.player).entries[0]).outcome = 'ignored';
    state.councilMemory = memory;

    recordCouncilOutcome(state, 'player', 'fortify-border', 'failed');
    const callback = getNextCouncilCallback(state, 'player');

    expect(callback?.advisor).toBe('warchief');
    expect(callback?.tone).toBe('resentful');
  });

  it('records a disagreement when two advisors recommend conflicting actions on the same subject', () => {
    const { state } = makeCouncilFixture();

    const next = recordCouncilDisagreement(state, 'player', {
      key: 'war-vs-trade-rival',
      turn: 30,
      subjects: { civId: 'ai-1' },
      advisorFor: 'warchief',
      advisorAgainst: 'treasurer',
      forAction: 'Declare war on the rival',
      againstAction: 'Open a trade route instead',
    });

    const entry = fixtureValue(next.player).entries.find(e => e.key === 'war-vs-trade-rival');
    expect(entry?.kind).toBe('advisor-disagreement');
    expect(entry?.subjects.advisorFor).toBe('warchief');
    expect(entry?.subjects.advisorAgainst).toBe('treasurer');
  });

  it('reads and delivers callbacks without writing the published (frozen) state (#1996)', () => {
    const { state } = makeCouncilFixture();
    delete state.councilMemory;
    const frozen = deepFreeze(state);
    expect(getCouncilMemoryEntries(frozen, 'player')).toEqual([]);
    expect(getNextCouncilCallback(frozen, 'player')).toBeNull();

    const remembered = structuredClone(state);
    rememberCouncilDecision(remembered, 'player', {
      key: 'build-archive', advisor: 'scholar', kind: 'wonder-plan', turn: remembered.turn - 20,
      subjects: { wonderId: 'world-archive' },
    });
    const published = deepFreeze(remembered);
    const callback = getNextCouncilCallback(published, 'player');
    expect(callback?.key).toBe('build-archive');
    // The query ages the entry only in its projection; the delivery persists it.
    expect(fixtureValue(fixtureValue(published.councilMemory!.player).entries[0]).outcome).toBe('pending');
    const delivered = markCouncilCallbackDelivered(published, 'player', 'build-archive');
    expect(fixtureValue(delivered.councilMemory!.player).entries[0]).toMatchObject({ outcome: 'ignored', lastCallbackTurn: published.turn });
    expect(fixtureValue(delivered.councilMemory!.player).eraCallbackCount).toBe(1);
  });

  it('does not block callbacks forever when lastCallbackTurn is non-finite', () => {
    const { state } = makeCouncilFixture();
    rememberCouncilDecision(state, 'player', {
      key: 'inf-callback', advisor: 'scholar', kind: 'wonder-plan', turn: state.turn - 20,
      subjects: { wonderId: 'world-archive' },
    });
    const playerMem = fixtureValue(state.councilMemory!.player);
    const entry = fixtureValue(playerMem.entries[0]);
    const nextState = {
      ...state,
      councilMemory: {
        ...state.councilMemory,
        player: {
          ...playerMem,
          entries: [{ ...entry, lastCallbackTurn: Number.POSITIVE_INFINITY }, ...playerMem.entries.slice(1)],
        },
      },
    };
    const callback = getNextCouncilCallback(nextState, 'player');
    expect(callback?.key).toBe('inf-callback');

    const nanTurnState = { ...state, turn: Number.NaN };
    expect(markCouncilCallbackDelivered(nanTurnState, 'player', 'inf-callback')).toBe(nanTurnState);

    const elimState = {
      ...state,
      civilizations: {
        ...state.civilizations,
        player: { ...fixtureValue(state.civilizations.player), isEliminated: true },
      },
    };
    expect(markCouncilCallbackDelivered(elimState, 'player', 'inf-callback')).toBe(elimState);
    expect(getNextCouncilCallback(elimState, 'player')).toBeNull();
  });
});
