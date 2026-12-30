import { published, announced } from '@/kernel/event-bus';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import type { AIDecisionTrace } from '@/engine/ai/ai-decision-trace';
import { runCompletedRound } from '@/engine/turn/completed-round-orchestrator';
import { EventBus } from '@/kernel/event-bus';
import { createHotSeatGame } from '@/engine/setup/game-state';
import type { GameState, HexCoord, HotSeatConfig } from '@/core/types';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { acceptDiplomaticRequest, applyDiplomaticAction } from '@/domain/diplomacy/diplomacy.commands';
import { recordDominationPoliticalReport } from '@/domain/victory/domination-intel.commands';
import { projectDominationProgressForViewer } from '@/domain/victory/domination.view';
import { hexKey } from '@/kernel/hex-utils';
import { hexDistance } from '@/kernel/deterministic-hex-plane';
import { processImprovementTurns } from '@/domain/units/improvements.turn';
import { updateAndRefreshVisibility } from '@/domain/units/vision-refresh.commands';
import { applyStrategicWarningTransitions } from '@/systems/strategic-warning-system';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { processTurn } from '@/engine/turn/turn-manager';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { checkDominationVictory } from '@/domain/victory/victory.queries';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { parseSaveFile, serializeSaveFile } from '@/adapters/storage/save-file-transfer';
import { assertSimulationEquivalent } from '../helpers/deterministic-state';
import { assertBilateralWar } from '../helpers/save-state-invariants';
import { withoutOwnedAssets } from '../systems/helpers/civilization-liveness-fixture';
import { makeVassalageFixture } from '../systems/helpers/vassalage-fixture';
import { simTimeout } from '../helpers/sim-timeout';
import { owned, ownedAll } from '../helpers/owned-state';

const SEED = 'domination-ai-campaign-standard-v1';
const SAVE_ROUND = 3;
// The campaign is deterministic work, but how many rounds it needs to reach domination depends on the economy: a single
// food row moved it from 21 to 55 rounds (#1318 trial), which tripled the runtime past the old 90 s wall-clock limit on
// CI and showed up as a flaky-looking timeout. Bound it by ROUNDS instead, fail with an explanation when the trajectory
// moves, and derive the timeout from that budget: two campaigns x ROUND_BUDGET rounds x ~0.45 s solo per round.
// Re-measured for #1692: wiring the civilization bonuses that used to do nothing (here Mongolia's mounted movement
// on newly built cavalry, and the rest of the economy reading each owner's bonus) moved this trajectory from a win
// at turn ~21 to a win at turn 51. Rome still falls on turn 8; Greece holds out longer. The outcome is unchanged
// (domination, both rivals eliminated, save/reload-equivalent), so the budget moves with it, with headroom.
const ROUND_BUDGET = 80;
const SOLO_MS_PER_ROUND = 450;
const CAMPAIGN_TIMEOUT_MS = simTimeout(2 * ROUND_BUDGET * SOLO_MS_PER_ROUND);

const CAMPAIGN_CONFIG: HotSeatConfig = {
  playerCount: 3,
  mapSize: 'small',
  mapScript: 'balanced',
  players: [
    { slotId: 'player-1', name: 'North', civType: 'rome', isHuman: true },
    { slotId: 'player-2', name: 'South', civType: 'greece', isHuman: true },
    { slotId: 'ai-1', name: 'Mongolia', civType: 'mongolia', isHuman: false },
  ],
};

function lane(state: GameState): [HexCoord, HexCoord, HexCoord] {
  const tiles = Object.values(state.map.tiles)
    .map(tile => tile.coord)
    .sort((left, right) => left.r - right.r || left.q - right.q);
  for (const left of tiles) {
    const center = { q: left.q + 2, r: left.r };
    const right = { q: left.q + 4, r: left.r };
    if (state.map.tiles[hexKey(center)] && state.map.tiles[hexKey(right)]) {
      return [left, center, right];
    }
  }
  throw new Error(`${SEED}: no five-hex plains lane on generated map`);
}

function establishOccupiedCity(state: WorkingState, civId: string, position: HexCoord): void {
  const civ = owned(state.civilizations, civId);
  for (const unitId of fixtureValue(civ).units) delete state.units[unitId];
  fixtureValue(civ).units = [];
  const city = foundCity(civId, position, state.map, state.idCounters, { civType: fixtureValue(civ).civType });
  state.cities[city.id] = city;
  fixtureValue(civ).cities = [city.id];
  owned(state, 'map').tiles[hexKey(position)]!.owner = civId;
}

function addCampaignTank(state: WorkingState, position: HexCoord): void {
  const tank = createUnit('tank', 'ai-1', position, state.idCounters);
  state.units[tank.id] = tank;
  owned(state.civilizations, 'ai-1').units.push(tank.id);
}

/**
 * Starts three living, independent major empires with lawful late-era units
 * and a prepared operational front. No role, winner, elimination, capture,
 * treaty, or AI executor is faked after this setup.
 */
function campaignStart(): GameState {
  let state = createHotSeatGame(CAMPAIGN_CONFIG, SEED, 'Domination AI campaign', 'standard');
  const [left, center, right] = lane(state);
  for (const tile of Object.values(owned(state, 'map').tiles)) {
    if (hexDistance(tile.coord, center) <= 6) {
      tile.terrain = 'plains';
      tile.elevation = 'lowland';
      tile.resource = null;
      tile.improvement = 'none';
      tile.improvementTurnsLeft = 0;
      tile.owner = null;
    }
  }
  establishOccupiedCity(state, 'player-1', left);
  establishOccupiedCity(state, 'ai-1', center);
  establishOccupiedCity(state, 'player-2', right);
  state.turn = 6;
  state.era = 9;
  for (const civ of ownedAll(state.civilizations)) {
    owned(civ, 'techState').completed = TECH_TREE.map(tech => tech.id);
    owned(civ, 'techState').currentResearch = null;
    owned(civ, 'techState').researchQueue = [];
    owned(civ, 'techState').researchProgress = 0;
    civ.gold = 1_000;
  }
  addCampaignTank(state, { q: center.q - 1, r: center.r });
  addCampaignTank(state, { q: center.q - 1, r: center.r });
  addCampaignTank(state, { q: center.q + 1, r: center.r });
  addCampaignTank(state, { q: center.q + 1, r: center.r });

  const ai = owned(state.civilizations, 'ai-1');
  fixtureValue(ai).knownCivilizations = ['player-1', 'player-2'];
  owned(state.civilizations, 'player-1').knownCivilizations = ['ai-1'];
  owned(state.civilizations, 'player-2').knownCivilizations = ['ai-1'];
  state = workingStateOf(updateAndRefreshVisibility(state, 'ai-1'));
  let reported = recordDominationPoliticalReport(state, 'ai-1', 'player-1');
  reported = recordDominationPoliticalReport(reported, 'ai-1', 'player-2');
  // The real load path canonicalizes legacy-balanced-map region metadata.
  // Start both trajectories from that canonical current-schema form so this
  // campaign's equality check isolates the fixed mid-campaign save boundary.
  return normalizeLoadedState(reported);
}

function saveAndReload(state: GameState): GameState {
  const parsed = parseSaveFile(serializeSaveFile(state));
  if (parsed.status !== 'success') throw new Error(`${SEED}: save round trip failed: ${parsed.message}`);
  return normalizeLoadedState(parsed.state);
}

interface CampaignResult {
  state: GameState;
  traces: AIDecisionTrace[];
  rivalStatusChanges: string[];
}

function runCampaign(start: GameState, reloadAtSaveRound: boolean): CampaignResult {
  let state = start;
  const traces: AIDecisionTrace[] = [];
  const rivalStatusChanges: string[] = [];
  for (let round = 1; round <= ROUND_BUDGET && !state.gameOver; round += 1) {
    // #1088: `recordDominationPoliticalReport`'s disposition fact decays to 'unknown'
    // after 5 turns without a fresh report (`domination-knowledge.ts`'s `staleRole`) --
    // a real, working-as-designed "earned knowledge" mechanic, unrelated to #1088. This
    // fixture originally called the report exactly once, at round 0, which happened to
    // stay just inside that 5-turn window purely by the coincidental timing of the
    // PRE-#1088-fix consolidation bug (which re-rolled ai-1's objective every single
    // round instead of correctly holding during consolidation, giving it many chances
    // to catch the target while still fresh). #1088's fix makes ai-1 correctly hold a
    // captured city for ~2 quiet rounds before reconsidering -- a real behavior
    // improvement -- which was enough to push past that narrow window and leave
    // player-2 permanently unknown to ai-1's domination doctrine. Refreshing the report
    // every round here simulates the ongoing diplomatic/espionage awareness a real,
    // long-running campaign would provide (ai-1 already has standing contact with both
    // rivals from the start) rather than a single stale snapshot -- it does not touch,
    // weaken, or omniscience-leak into any AI decision path; `recordDominationPoliticalReport`
    // is itself a no-op once a civ is eliminated.
    state = recordDominationPoliticalReport(state, 'ai-1', 'player-1');
    state = recordDominationPoliticalReport(state, 'ai-1', 'player-2');
    const beforeOwners = Object.fromEntries(
      ['player-1', 'player-2'].map(civId => [civId, [...fixtureValue(state.civilizations[civId]).cities]]),
    );
    let roundTraces: AIDecisionTrace[] = [];
    // As in the campaign round (`runCampaignRound`): each step works on the copy `runCompletedRound` made (#1934).
    const completed = runCompletedRound(state, new EventBus(), {
      improvements: (current, bus) => published(bus, processImprovementTurns(current)),
      majors: (current, bus) => {
        const result = processNonHumanMajorRound(current, bus);
        if (result.planningErrors.length > 0) {
          throw new Error(`${SEED}: planning failed: ${JSON.stringify(result.planningErrors)}`);
        }
        roundTraces = result.traces;
        return result.state;
      },
      world: (current, bus) => processTurn(current, bus),
      postprocess: (beforeRound, current, bus) => published(bus, applyStrategicWarningTransitions(beforeRound, current)),
    });
    if (!completed.ok) throw completed.error;
    state = completed.state;
    traces.push(...roundTraces);
    assertBilateralWar(state);
    for (const civId of ['player-1', 'player-2']) {
      if (fixtureValue(beforeOwners[civId]).length > 0 && fixtureValue(state.civilizations[civId]).cities.length === 0) {
        rivalStatusChanges.push(`${civId}:eliminated@${state.turn}`);
      }
    }
    if (round === SAVE_ROUND && reloadAtSaveRound) state = saveAndReload(state);
  }
  if (!state.gameOver) {
    throw new Error(`${SEED}: no domination win within ${ROUND_BUDGET} rounds (it won at turn 51 when this budget was set). An economy, AI or tech change moved the campaign trajectory; investigate it, then re-measure and update ROUND_BUDGET deliberately.`);
  }
  return { state, traces, rivalStatusChanges };
}

describe('Domination AI campaign', () => {
  it('wins a real three-empire campaign and preserves it through a fixed save/reload boundary', () => {
    const uninterrupted = runCampaign(campaignStart(), false);
    const reloaded = runCampaign(campaignStart(), true);

    expect(uninterrupted.state.gameOverReason).toBe('domination');
    expect(uninterrupted.state.winner).toBe('ai-1');
    expect(uninterrupted.rivalStatusChanges).toHaveLength(2);
    expect(uninterrupted.traces.some(trace =>
      trace.candidates.some(candidate => candidate.reasonCodes?.includes('domination-pursuit')),
    )).toBe(true);
    expect(uninterrupted.state.turn).toBeLessThanOrEqual(ROUND_BUDGET + 1);
    expect(reloaded.state.turn).toBe(uninterrupted.state.turn);
    expect(reloaded.traces).toEqual(uninterrupted.traces);
    expect(reloaded.rivalStatusChanges).toEqual(uninterrupted.rivalStatusChanges);
    for (const viewerId of ['player-1', 'player-2']) {
      expect(projectDominationProgressForViewer(reloaded.state, viewerId))
        .toEqual(projectDominationProgressForViewer(uninterrupted.state, viewerId));
      expect(reloaded.state.pendingEvents?.[viewerId])
        .toEqual(uninterrupted.state.pendingEvents?.[viewerId]);
    }
    assertSimulationEquivalent(
      saveAndReload(reloaded.state),
      saveAndReload(uninterrupted.state),
      'Domination campaign save/reload',
    );
  }, CAMPAIGN_TIMEOUT_MS);

  it('reverses a near-win through the canonical vassal release before finalization', () => {
    const bus = new EventBus();
    const offered = announced(bus, applyDiplomaticAction(makeVassalageFixture(), 'vassal', 'overlord', 'offer_vassalage')).state;
    const accepted = announced(bus, acceptDiplomaticRequest(offered, 'overlord', offered.pendingDiplomacyRequests![0]!.id)).state;
    const nearWin = withoutOwnedAssets(accepted, 'third');
    expect(checkDominationVictory(nearWin)).toBe('overlord');

    const reversed = announced(bus, applyDiplomaticAction(nearWin, 'overlord', 'vassal', 'release_vassal')).state;
    expect(checkDominationVictory(reversed)).toBeNull();
    assertBilateralWar(reversed);

    const completed = runCompletedRound(reversed, bus, {
      improvements: state => state,
      majors: state => state,
      world: processTurn,
    });
    expect(completed.ok).toBe(true);
    if (!completed.ok) throw completed.error;
    expect(completed.state.gameOver).toBe(false);
  });
});
