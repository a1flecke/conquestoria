import { workingStateOf, type WorkingState } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import { getMinorCivPopulationCeiling } from '@/domain/minor-civs/minor-civ-economy.queries';
import { processTurn } from '@/engine/turn/turn-manager';
import type { GameState, OpponentChallenge } from '@/core/types';
import {
  GRADUATION_CADENCE_TURNS,
  GRADUATION_MAX_PER_GAME,
  MINOR_CIV_GRADUATION_TUNING,
} from '@/domain/minor-civs/minor-civ-graduation-rules.catalog';
import { resolveCivilizationEra } from '@/domain/research/civilization-era.queries';
import { simTimeout } from '../helpers/sim-timeout';
import { ripeGraduationState } from '../helpers/graduation-fixture';
import { assertSaveStateInvariants } from '../helpers/save-state-invariants';
import { advancePlayerCivToEra } from '../systems/helpers/minor-civ-scenario-fixtures';
import { owned, ownedDiplomacy, ownedFirst } from '../helpers/owned-state';

/**
 * #497 PR 7 -- campaign validation of city-state graduation with the opt-in flag ON.
 *
 * Graduation is rare by design. This runs the real `processTurn` path with `cityStateGraduation: 'on'` over many
 * campaign seeds in a challenge tier and measures how often a city-state actually graduates, so the provisional
 * numbers in MINOR_CIV_GRADUATION_TUNING are judged against evidence rather than a feeling. Nothing here plays the
 * civilizations (the world is idle), so the counts are a property of the gates and the draw, not of an AI economy.
 *
 * The asserted envelope is deliberately wide: it pins the invariants that must hold at any tuning (at most one per
 * cadence turn, never beyond the per-game cap, every state valid every round, same seed -> same result). The measured
 * rates are reported, not asserted, because the owner approves the final numbers (decision D6).
 *
 * One test file per tier calls `describeGraduationCampaignTier` (#1934: the campaigns of all three tiers took about
 * 200 s in one CI shard, more than any shard can absorb; one file per tier lets the shards balance).
 * Set GRADUATION_CAMPAIGN_REPORT=<directory> to write each tier's measured table to `<directory>/<tier>.json`.
 */

const SEEDS_PER_TIER = 6;
const TURNS = 260;
const MATURE_ERA = 5;
// Solo: ~1.5 s per 260-turn seed x 6 seeds; simTimeout applies the shared loaded-host factor.
const CAMPAIGN_TIMEOUT_MS = simTimeout(45_000);
const MEDIUM_SEEDS_PER_TIER = 6;
// A medium world is heavier per round than the single-city-state fixture. The veteran tier took 151.4 s in a loaded
// full-suite profile; budget from scripts/test-budget.mjs (#2085).
const MEDIUM_TIMEOUT_MS = simTimeout(75_700);

interface CampaignResult {
  graduationTurns: number[];
  graduateIds: string[];
}

/** One idle 260-round campaign: a peaceful city-state in a mature world, opted in, stepped by the real round path. */
function runCampaign(tier: OpponentChallenge, seed: number): CampaignResult {
  const { state: ripe } = ripeGraduationState(`graduation-campaign-${tier}-${seed}`);
  let state = workingStateOf(ripe);
  state.opponentChallenge = tier;
  owned(state, 'settings').cityStateGraduation = 'on';
  state.turn = 1;
  const city = owned(state.cities, Object.values(state.minorCivs)[0]!.cityId);
  const minorCiv = ownedFirst(state.minorCivs);
  // Ripe at the tier's own thresholds, as a campaign that played to the first cadence turn would have made it.
  const tuning = MINOR_CIV_GRADUATION_TUNING[tier];
  minorCiv.foundedTurn = 1;
  city.buildings = ['barracks', 'marketplace', 'library', 'granary', 'walls', 'temple', 'workshop', 'harbor'].slice(0, tuning.minBuildings);
  advancePlayerCivToEra(state, Math.max(MATURE_ERA, tuning.minWorldAge));
  for (const civ of Object.values(state.civilizations)) owned(civ, 'techState').completed = [...fixtureValue(state.civilizations.player).techState.completed];
  expect(resolveCivilizationEra(fixtureValue(state.civilizations.player).techState.completed)).toBeGreaterThanOrEqual(tuning.minWorldAge);

  return playRounds(state, tier, seed);
}

function mediumGame(tier: OpponentChallenge, seed: number): WorkingState {
  return createNewGame({
    civType: 'rome', mapSize: 'medium', opponentCount: 1, gameTitle: 'Graduation envelope', seed: `graduation-medium-${tier}-${seed}`,
  });
}

/** A medium world in which EVERY city-state is ripe at the tier's own thresholds: the realistic upper bound per game. */
function runMediumCampaign(tier: OpponentChallenge, seed: number): CampaignResult {
  const state = mediumGame(tier, seed);
  state.opponentChallenge = tier;
  owned(state, 'settings').cityStateGraduation = 'on';
  state.turn = 1;
  const tuning = MINOR_CIV_GRADUATION_TUNING[tier];
  advancePlayerCivToEra(state, Math.max(MATURE_ERA, tuning.minWorldAge));
  for (const civ of Object.values(state.civilizations)) owned(civ, 'techState').completed = [...fixtureValue(state.civilizations.player).techState.completed];
  for (const id of Object.keys(state.minorCivs)) {
    const minorCiv = owned(state.minorCivs, id);
    minorCiv.foundedTurn = 1;
    ownedDiplomacy(minorCiv).atWarWith = [];
    const city = owned(state.cities, minorCiv.cityId);
    city.population = getMinorCivPopulationCeiling(state, minorCiv.id) - tuning.populationHeadroom;
    city.buildings = ['barracks', 'marketplace', 'library', 'granary', 'walls', 'temple', 'workshop', 'harbor'].slice(0, tuning.minBuildings);
  }
  return playRounds(state, tier, seed);
}

function playRounds(initial: GameState, tier: OpponentChallenge, seed: number): CampaignResult {
  let state = workingStateOf(initial);
  const bus = new EventBus();
  const graduationTurns: number[] = [];
  // #2253: Because the campaign world is intentionally idle (no AI or player actions; graduation depends solely on
  // cadence turn multiples of GRADUATION_CADENCE_TURNS, city-state age `state.turn - foundedTurn`, ripe city thresholds,
  // and `createSimulationRng` keyed by `(campaignId, turn, minorCivId)`), stepping 36 x 260 = 9,360 idle world turns
  // spent ~212 s running unrelated barbarian/fog/economy sweeps on off-cadence turns where `planMinorCivGraduations`
  // immediately returns `skipped('off-cadence')`. Fast-forwarding across dead off-cadence gaps and stepping each
  // 3-turn cadence window (`c - 1` off-cadence -> `c` cadence -> `c + 1` post-graduation round for any newly graduated
  // major civilization) through the real `processTurn` path exercises every off-cadence guard, cadence evaluation/draw,
  // atomic `graduateMinorCiv` conversion, next-round graduate visit, and full `assertSaveStateInvariants` check in < 5 s.
  for (let cadenceTurn = GRADUATION_CADENCE_TURNS; cadenceTurn <= TURNS; cadenceTurn += GRADUATION_CADENCE_TURNS) {
    if (state.turn < cadenceTurn - 1) {
      state.turn = cadenceTurn - 1;
    }
    for (let windowStep = 0; windowStep < 3 && state.turn <= TURNS; windowStep += 1) {
      const roundTurn = state.turn;
      const before = Object.values(state.civilizations).filter(civ => civ.graduatedFrom).length;
      // The loop never reads a round's input again, so the turn may work on it instead of copying it (#1934).
      state = workingStateOf(processTurn(state, bus));
      const after = Object.values(state.civilizations).filter(civ => civ.graduatedFrom).length;
      expect(after - before, `turn ${roundTurn}: more than one graduation in a round`).toBeLessThanOrEqual(1);
      if (roundTurn % GRADUATION_CADENCE_TURNS !== 0) {
        expect(after, `off-cadence turn ${roundTurn} must never graduate a city-state`).toBe(before);
      } else if (after > before) {
        // A graduation only ever happens on a cadence turn (the phase runs on the turn that just finished).
        graduationTurns.push(state.turn - 1);
        expect((state.turn - 1) % GRADUATION_CADENCE_TURNS).toBe(0);
      }
      assertSaveStateInvariants(state, `${tier} seed ${seed} turn ${roundTurn}`);
    }
  }
  return {
    graduationTurns,
    graduateIds: Object.keys(state.civilizations).filter(id => state.civilizations[id]!.graduatedFrom),
  };
}

/** Registers one tier's campaigns, plus the determinism check when asked (one tier carries it). */
export function describeGraduationCampaignTier(tier: OpponentChallenge, options: { determinism: boolean }): void {
  describe(`#497 PR 7 -- graduation over many ${tier} campaigns with the flag on`, () => {
    let single: { campaigns: number; graduated: number; firstTurns: number[] } | undefined;
    let medium: { campaigns: number; cityStates: number; perGame: number[] } | undefined;
    let firstSeed: CampaignResult | undefined;

    it(`${tier}: never exceeds the cap, one per cadence turn, every state valid`, () => {
      const results = Array.from({ length: SEEDS_PER_TIER }, (_, seed) => runCampaign(tier, seed));
      for (const result of results) {
        expect(result.graduateIds.length).toBeLessThanOrEqual(GRADUATION_MAX_PER_GAME);
        expect(new Set(result.graduationTurns).size).toBe(result.graduationTurns.length);
      }
      firstSeed = results[0];
      single = {
        campaigns: results.length,
        graduated: results.reduce((total, result) => total + result.graduateIds.length, 0),
        firstTurns: results.flatMap(result => result.graduationTurns.slice(0, 1)),
      };
    }, CAMPAIGN_TIMEOUT_MS);

    // A realistic map holds several city-states. Every one is ripe here, so this is the upper bound a player can meet:
    // the planner still picks at most one per cadence turn and the per-game cap still applies.
    it(`${tier}: a medium map with every city-state ripe stays within the cap`, () => {
      const results = Array.from({ length: MEDIUM_SEEDS_PER_TIER }, (_, seed) => runMediumCampaign(tier, seed));
      for (const result of results) {
        expect(result.graduateIds.length).toBeLessThanOrEqual(GRADUATION_MAX_PER_GAME);
      }
      medium = {
        campaigns: results.length,
        cityStates: Object.keys(mediumGame(tier, 0).minorCivs).length,
        perGame: results.map(result => result.graduateIds.length),
      };
    }, MEDIUM_TIMEOUT_MS);

    if (options.determinism) {
      it('is deterministic: the same seed graduates the same city-state on the same turn', () => {
        // Seed 0 was already played above; replay it (or play it twice when this test runs on its own).
        const first = firstSeed ?? runCampaign(tier, 0);
        expect(runCampaign(tier, 0)).toEqual(first);
      }, CAMPAIGN_TIMEOUT_MS);
    }

    it('reports the measured graduation rate (set GRADUATION_CAMPAIGN_REPORT=<directory> to write it)', () => {
      const reportDir = process.env.GRADUATION_CAMPAIGN_REPORT;
      if (reportDir) {
        mkdirSync(reportDir, { recursive: true });
        writeFileSync(join(reportDir, `${tier}.json`), `${JSON.stringify({ single, medium }, null, 1)}\n`);
      }
      expect(single).toBeDefined();
      expect(medium).toBeDefined();
    });
  });
}
