import { workingStateOf } from '@/core/working-state';
import { owned } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame, createHotSeatGame } from '@/engine/setup/game-state';
import { processTurn } from '@/engine/turn/turn-manager';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { CURRENT_SAVE_SCHEMA_VERSION } from '@/engine/persistence/save-migrations';
import type { GameState, HotSeatConfig } from '@/core/types';
import { buildDevScenario as buildScenario } from '@/engine/setup/dev-scenario-builder';
import { SCENARIOS } from '@/engine/setup/scenarios';

/**
 * main.ts's migrateLegacySave() ran on brand-new HOT-SEAT games (createHotSeatGame
 * -> enterCampaign -> migrate) but not on brand-new SOLO games, which called
 * startGame() directly. So the two new-game paths did not provably produce the
 * same state shape, and nothing tested that they did. #787 phase 1 deleted that
 * function; these tests are what replaces the guarantee.
 *
 * #1004: createNewGame / createHotSeatGame now stamp `saveSchemaVersion` with
 * CURRENT_SAVE_SCHEMA_VERSION. Previously they left it undefined, so a fresh
 * state read as version 0 and `normalizeLoadedState` replayed the ENTIRE 1..N
 * historical migration chain over a brand-new current-schema game — which is
 * exactly what broke same-seed save/reload determinism (a fresh game's first
 * autosave silently ran placeLateResources, the v24 research-cost retime, etc.).
 * A new game IS current, so now only the unconditional normalizers touch it on
 * load. The ratchet below pins that (now much smaller) set.
 */

const SOLO = (): GameState => createNewGame({
  civType: 'generic',
  mapSize: 'small',
  opponentCount: 2,
  gameTitle: 'solo completeness',
  seed: 'new-game-completeness-solo',
});

const HOT_SEAT_CONFIG: HotSeatConfig = {
  playerCount: 2,
  mapSize: 'small',
  players: [
    { slotId: 'player-1', name: 'A', civType: 'generic', isHuman: true },
    { slotId: 'player-2', name: 'B', civType: 'generic', isHuman: true },
  ],
};

const HOT_SEAT = (): GameState => createHotSeatGame(HOT_SEAT_CONFIG, undefined, 'hot seat completeness', 'standard');

describe('freshly created games need no legacy fixups', () => {
  it('keeps an older freight receipt without a recorded city build through reload and a round', () => {
    const state = workingStateOf(buildScenario(fixtureValue(SCENARIOS['freight-strait-a'])));
    const project = {
      ...state.freightProject!,
      firstDelivery: { round: 8, quantity: 5, supplierCityId: 'strait-supplier' },
      firstFueledRound: 9,
    };
    state.freightProject = project;
    const loaded = normalizeLoadedState(JSON.parse(JSON.stringify(state)) as GameState);
    expect(loaded.freightProject).toEqual(project);
    expect(processTurn(loaded, new EventBus()).freightProject).toEqual(project);
  });

  for (const [label, make] of [['solo', SOLO], ['hot seat', HOT_SEAT]] as const) {
    it(`${label}: is stamped at the current schema, so load runs no numbered migration`, () => {
      const state = make();
      expect(state.saveSchemaVersion).toBe(CURRENT_SAVE_SCHEMA_VERSION);

      const normalized = normalizeLoadedState(structuredClone(state));
      expect(normalized.saveSchemaVersion).toBe(CURRENT_SAVE_SCHEMA_VERSION);
    });

    it(`${label}: no unconditional normalizer overwrites anything a fresh game already set`, () => {
      const state = make();
      const normalized = normalizeLoadedState(structuredClone(state));

      // Beasts: a fresh game already has its lairs placed, so the legacy
      // migrationPending flag must NOT be set -- setting it would make
      // processTurn re-place lairs on the first tick of a brand-new game.
      expect(normalized.beasts!.migrationPending).toBeUndefined();
      expect(normalized.beasts!.lairs).toEqual(state.beasts!.lairs);
      expect(normalized.beasts!.mode).toBe(state.beasts!.mode);

      expect(normalized.marketplace!.tradeRoutes).toEqual(state.marketplace!.tradeRoutes);
      expect(normalized.legendaryWonderHistory!.destroyedStrongholds)
        .toEqual(state.legendaryWonderHistory!.destroyedStrongholds);
      expect(normalized.legendaryWonderHistory!.discoveredSites)
        .toEqual(state.legendaryWonderHistory!.discoveredSites);
      expect(normalized.legendaryWonderIntel).toEqual(state.legendaryWonderIntel);
      expect(normalized.tribalVillages).toEqual(state.tribalVillages);
      expect(normalized.discoveredWonders).toEqual(state.discoveredWonders);
      expect(normalized.wonderDiscoverers).toEqual(state.wonderDiscoverers);
      expect(normalized.settings.advisorsEnabled).toEqual(state.settings.advisorsEnabled);

      // Founding must publish the same economy that a first autosave would restore.
      expect(Object.keys(normalized.minorCivs).sort()).toEqual(Object.keys(state.minorCivs).sort());
      for (const minor of Object.values(state.minorCivs)) {
        expect(minor.economy).toBeDefined();
        expect(fixtureValue(normalized.minorCivs[minor.id]).economy).toEqual(minor.economy);
      }

      for (const [civId, civ] of Object.entries(normalized.civilizations)) {
        const original = state.civilizations[civId];
        expect(civ.civType, civId).toBe(fixtureValue(original).civType);
        expect(civ.diplomacy, civId).toEqual(fixtureValue(original).diplomacy);
        expect(civ.techState.trackPriorities, civId).toEqual(fixtureValue(original).techState.trackPriorities);
        expect(civ.knownCivilizations, civId).toEqual(fixtureValue(original).knownCivilizations);
      }
    });

    it(`${label}: fields a fresh game genuinely omits get their documented default`, () => {
      // Kept (and re-pinned) from before #1004 for the reason its original
      // comment gave: `{}` vs `undefined` decides whether downstream readers
      // need `?? {}`. That mattered MORE after #1004, not less — stamping the
      // current schema stopped migration 12 from running on a fresh game, so
      // several of these flipped from `{}`/`[]` to `undefined` and every
      // reader now has to tolerate that.
      //
      // resurgentCampCooldownByCivLandmass, pirateFleets, and
      // pirateFleetCooldownByCivLandmass used to be documented here as "still
      // defaulted by the unconditional normalizeThreatPressureDefaults" (i.e.
      // genuinely absent at creation, fine because every reader tolerates it).
      // #1098 found that "fine because readers tolerate it" is a WEAKER bar
      // than the full save/reload structural equivalence
      // firstSimulationDivergence enforces (used by campaign-continuity.test.ts,
      // now strict since #1065): a save taken before vs. after the very first
      // load differed by these three fields' mere presence, which
      // firstSimulationDivergence treats as a real divergence even though every
      // reader is functionally indifferent to it. They are covered by their own
      // dedicated `${label}: the pirate/threat-pressure defaults are already {}
      // at creation` test above now instead.
      const normalized = normalizeLoadedState(structuredClone(make()));

      // No longer defaulted (migration 12 no longer runs on a current-schema
      // fresh game). Every reader of these is optional-chained or `?? {}`:
      //   legendaryWonderHistory.networkPlanResolutions -- wonder-history.commands.ts,
      //     quest-progress.queries.ts, turn-manager.ts all use `?? []`
      //   civ.lastCombatTurnByLandmass -- threat-pressure-system.ts uses `?.[id] ??`
      //   reconReveals -- optional in types.ts
      expect(normalized.legendaryWonderHistory!.networkPlanResolutions).toBeUndefined();
      expect(normalized.reconReveals).toBeUndefined();
      for (const [civId, civ] of Object.entries(normalized.civilizations)) {
        expect(civ.lastCombatTurnByLandmass, civId).toBeUndefined();
      }
    });

    it(`${label}: a loaded fresh game processes a turn without a reader tripping on those undefined defaults`, () => {
      // The assertions above pin the shape; this proves the shape is actually
      // safe. Before #1004 the load path backfilled these containers, so no
      // production reader was ever exercised against `undefined` on turn 1.
      const normalized = normalizeLoadedState(structuredClone(make()));

      expect(() => processTurn(normalized, new EventBus())).not.toThrow();
    });
  }

  it('both new-game paths agree on the fields the deleted migrateLegacySave used to backfill', () => {
    // The actual defect migrateLegacySave was hiding: solo and hot seat took
    // different routes into a campaign, so only one of them got these fixups.
    const solo = normalizeLoadedState(structuredClone(SOLO()));
    const hotSeat = normalizeLoadedState(structuredClone(HOT_SEAT()));

    for (const state of [solo, hotSeat]) {
      expect(Object.keys(state.settings.advisorsEnabled!).sort()).toEqual([
        'artisan', 'builder', 'chancellor', 'explorer',
        'scholar', 'spymaster', 'treasurer', 'warchief',
      ]);
      expect(state.beasts!.migrationPending).toBeUndefined();
      expect(state.saveSchemaVersion).toBe(CURRENT_SAVE_SCHEMA_VERSION);
      for (const civ of Object.values(state.civilizations)) {
        expect(civ.civType).toBeDefined();
        expect(civ.diplomacy).toBeDefined();
      }
    }
  });

  // #1004: these two are gameplay-bearing, not cosmetic — see the MR notes.
  // Without them a future refactor could drop either call and only a
  // whole-trajectory determinism test would (eventually) notice.
  describe('#1004 — a fresh game is already in the shape the load path expects', () => {
    for (const [label, make] of [['solo', SOLO], ['hot seat', HOT_SEAT]] as const) {
      it(`${label}: every land tile of a procedural map is landmass-tagged at creation`, () => {
        // generateMap (the 'procedural' default) does not tag regions, unlike
        // the balanced/single-continent generators. Until #1004, a procedural
        // game therefore had NO regionKey until its first load — which
        // silently disabled `colonial-charter`'s foreign-landmass founding
        // bonus (city-founding-system.ts) and the whole land-resurgence threat
        // system (threat-pressure-system.ts derives landmassIds from city
        // regionKeys), so the game literally played differently before vs
        // after a reload.
        const state = make();
        const untagged = Object.entries(state.map.tiles).filter(([, tile]) =>
          tile.terrain !== 'ocean' && tile.terrain !== 'coast' && !tile.regionKey);

        expect(untagged.map(([key]) => key)).toEqual([]);
      });

      it(`${label}: creation-time landmass tags match what the load path would compute`, () => {
        // Tagging happens right after generateMap, before wonders/resources/
        // villages/lairs/minor civs are placed. That is only safe because
        // terrain is immutable after generation (verified: no `.terrain =`
        // write exists outside the generators). If that ever changes, the
        // creation-time tags would go stale AND normalizeLandmassKeys would
        // not fix them, because it only re-tags when a key is *missing*.
        const state = make();
        const stripped = structuredClone(state);
        for (const tile of Object.values(owned(stripped, 'map').tiles)) delete tile.regionKey;

        const retagged = normalizeLoadedState(stripped);

        for (const [key, tile] of Object.entries(state.map.tiles)) {
          expect(fixtureValue(retagged.map.tiles[key]).regionKey, key).toBe(tile.regionKey);
        }
      });

      it(`${label}: opponentAI is already normalized, so the first save does not rewrite it`, () => {
        const state = make();
        const normalized = normalizeLoadedState(structuredClone(state));

        expect(normalized.opponentAI).toEqual(state.opponentAI);
        // The concrete thing normalizeOpponentAIState adds: a pressure ledger
        // per living human. Hot seat has two, so this also pins that the
        // canonicalisation is viewer-count aware rather than player-only.
        const humanIds = Object.values(state.civilizations)
          .filter(civ => civ.isHuman && !civ.isEliminated).map(civ => civ.id).sort();
        expect(Object.keys(state.opponentAI!.pressureByCiv).sort()).toEqual(humanIds);
      });

      it(`${label}: nationalProjectChoices is already {} at creation, so a load/reload does not create it fresh (#1098)`, () => {
        // Before #1098, this field was absent until the first load (the
        // circular-manufacturing-choices compatibility normalizer materializes it
        // unconditionally), so a fresh game's very first autosave-then-reload was a
        // real state change: firstSimulationDivergence flagged
        // `nationalProjectChoices` as present-after but absent-before. Present-and-
        // empty at creation makes the two states genuinely identical.
        const state = make();
        expect(state.nationalProjectChoices).toEqual({});
        const normalized = normalizeLoadedState(structuredClone(state));
        expect(normalized.nationalProjectChoices).toEqual(state.nationalProjectChoices);
      });

      it(`${label}: generatedGenerals is already {} at creation, so a load/reload does not create it fresh (#1098)`, () => {
        // Same bug class as nationalProjectChoices above, found immediately after
        // fixing it: normalizeGeneratedGenerals also unconditionally materializes {}
        // when this is undefined.
        const state = make();
        expect(state.generatedGenerals).toEqual({});
        const normalized = normalizeLoadedState(structuredClone(state));
        expect(normalized.generatedGenerals).toEqual(state.generatedGenerals);
      });

      it(`${label}: the pirate/threat-pressure defaults are already {} at creation (#1098)`, () => {
        // Same bug class again: normalizeThreatPressureDefaults unconditionally
        // materializes all three of these as {} whenever any one of them is
        // undefined, so a fresh game never having them made its first
        // autosave-then-reload a real state change for all three at once.
        const state = make();
        expect(state.pirateFleets).toEqual({});
        expect(state.pirateFleetCooldownByCivLandmass).toEqual({});
        expect(state.resurgentCampCooldownByCivLandmass).toEqual({});
        const normalized = normalizeLoadedState(structuredClone(state));
        expect(normalized.pirateFleets).toEqual(state.pirateFleets);
        expect(normalized.pirateFleetCooldownByCivLandmass).toEqual(state.pirateFleetCooldownByCivLandmass);
        expect(normalized.resurgentCampCooldownByCivLandmass).toEqual(state.resurgentCampCooldownByCivLandmass);
      });
    }
  });

  it('#1693: a fresh game has no grandContests, the load path does not create one, and absence plays like a fresh calendar', () => {
    // The calendar is additive: absent at creation and left absent by every normalizer, so a first autosave-then-reload
    // changes nothing. The first turn creates it (contests are on unless 'off'), identically with or without a reload.
    const state = SOLO();
    expect(state.grandContests).toBeUndefined();
    expect(normalizeLoadedState(structuredClone(state)).grandContests).toBeUndefined();

    const flagOn: GameState = { ...state, settings: { ...state.settings, grandContests: 'on' } };
    const direct = processTurn(structuredClone(flagOn), new EventBus());
    const reloaded = processTurn(normalizeLoadedState(structuredClone(flagOn)), new EventBus());
    expect(direct.grandContests).toEqual({ active: {}, history: {}, awards: [], nextOpenAfterTurn: 0 });
    expect(reloaded.grandContests).toEqual(direct.grandContests);

    // Always on: an absent setting (every save from before the feature) plays exactly like 'on'.
    expect(processTurn(structuredClone(state), new EventBus()).grandContests).toEqual(direct.grandContests);
    const flagOff: GameState = { ...state, settings: { ...state.settings, grandContests: 'off' } };
    expect(processTurn(structuredClone(flagOff), new EventBus()).grandContests).toBeUndefined();
  });

  it('ratchet: the load pipeline adds exactly these fields to a fresh game, and no others', () => {
    // A fresh game is now stamped at the current schema (#1004), so
    // normalizeLoadedState runs ZERO numbered migrations over it — only the
    // unconditional normalizers. What it still adds:
    //   legendaryWonderAvailability    -- key assigned by its normalizer once a
    //                                     wonder becomes eligible; genuinely
    //                                     progressive, not a load-canonical-state
    //                                     bug (its normalizer returns `undefined`
    //                                     unchanged when the input is `undefined`,
    //                                     it never materializes `{}`).
    // nationalProjectChoices, generatedGenerals, pirateFleets,
    // pirateFleetCooldownByCivLandmass, and resurgentCampCooldownByCivLandmass used
    // to be in this list (each added unconditionally by its own normalizer) until
    // #1098: a fresh game never having them made its own first
    // autosave-then-reload a real state change. Both creation functions now stamp
    // them at {} directly (see game-state.ts), matching the load-canonical-state
    // rule this ratchet exists to enforce.
    // This pins the set so a future change that starts adding something new has
    // to update it here (and, ideally, set it at creation instead).
    const state = SOLO();
    const normalized = normalizeLoadedState(structuredClone(state)) as unknown as Record<string, unknown>;
    const before = state as unknown as Record<string, unknown>;

    expect(Object.keys(normalized).filter(key => !(key in before)).sort()).toEqual([
      'legendaryWonderAvailability',
    ]);
    expect(Object.keys(before).filter(key => !(key in normalized))).toEqual([]);
  });
});
