import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { buildPlayerView } from '@/engine/views';
import { buildObserverView } from '@/engine/views/observer-view';
import {
  buildMajorCivPerception,
  buildMajorCivPerceptionFromView,
} from '@/engine/ai/ai-perception';
import { buildKnownPathMap } from '@/engine/ai/ai-path-knowledge';
import { getExpansionCitySoftCap, getKnownExpansionSites } from '@/engine/ai/ai-expansion-sites';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import { createOperationalRouting } from '@/engine/ai/ai-operational-routing';
import { createThreatMap } from '@/engine/ai/ai-threat-map';
import { chooseTacticalSequence, rankUnitTacticalActions } from '@/engine/ai/ai-tactics';
import { generateAIProductionCandidates } from '@/engine/ai/ai-production';
import { perceiveLocally } from '@/domain/visibility/actor-perception.queries';
import { dispatchEngineMove } from '@/engine/commands';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { declareMajorWar } from '@/domain/diplomacy/diplomacy-war.commands';
import { resolveCivDefinition } from '@/domain/civs';
import { EventBus } from '@/kernel/event-bus';
import type { HexCoord } from '@/kernel/hex';
import type { AIStrategicPlan } from '@/core/types/ai';
import type { WorkingState } from '@/core/working-state';
import { owned, ownedAll, ownedDiplomacy } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';

const AI = 'ai-1';
const HUMAN = 'player';
type ChallengeTier = 'explorer' | 'standard' | 'veteran';

function createCleanSeatWorld(challenge: ChallengeTier = 'standard'): WorkingState {
  const state = createNewGame({
    civType: 'egypt',
    mapSize: 'small',
    opponentCount: 1,
    gameTitle: 'Seat Isolation',
    seed: 'm3-2-seat-isolation',
    opponentChallenge: challenge,
  });
  state.playthroughId = 'm3-2-seat-isolation-playthrough';
  state.turn = 12;
  state.era = 1;
  state.currentPlayer = HUMAN;
  state.units = {};
  state.cities = {};
  state.barbarianCamps = {};
  state.patrolReveals = [];
  owned(state, 'map').wrapsHorizontally = false;

  for (const tile of Object.values(owned(state, 'map').tiles)) {
    tile.terrain = 'grassland';
    tile.elevation = 'lowland';
    tile.owner = null;
    tile.resource = null;
    tile.improvement = 'none';
    tile.improvementTurnsLeft = 0;
    tile.hasRoad = false;
    tile.hasRiver = false;
    tile.wonder = null;
  }

  for (const civ of ownedAll(state.civilizations)) {
    civ.units = [];
    civ.cities = [];
    civ.knownCivilizations = [];
    civ.techState.completed = [];
    civ.visibility.tiles = {};
    civ.visibility.lastSeen = {};
    ownedDiplomacy(civ).atWarWith = [];
  }

  // Own city + own units for AI in the west (q=1..3, r=2).
  const aiCity = foundCity(AI, { q: 1, r: 2 }, state.map, state.idCounters);
  state.cities[aiCity.id] = aiCity;
  owned(state.civilizations, AI).cities.push(aiCity.id);
  owned(state, 'map').tiles['1,2']!.owner = AI;

  const aiWarrior = { ...createUnit('warrior', AI, { q: 2, r: 2 }, state.idCounters), id: 'ai-warrior-1' };
  const aiSettler = { ...createUnit('settler', AI, { q: 2, r: 3 }, state.idCounters), id: 'ai-settler-1' };
  state.units[aiWarrior.id] = aiWarrior;
  state.units[aiSettler.id] = aiSettler;
  owned(state.civilizations, AI).units.push(aiWarrior.id, aiSettler.id);

  // Human capital far away in the unexplored east (q=10, r=2).
  const humanCity = foundCity(HUMAN, { q: 10, r: 2 }, state.map, state.idCounters);
  state.cities[humanCity.id] = humanCity;
  owned(state.civilizations, HUMAN).cities.push(humanCity.id);
  owned(state, 'map').tiles['10,2']!.owner = HUMAN;

  // Visible patch for AI: q=0..4, r=0..5.
  const aiVis = owned(owned(state.civilizations, AI), 'visibility');
  for (let q = 0; q <= 4; q++) {
    for (let r = 0; r <= 5; r++) {
      aiVis.tiles[`${q},${r}`] = 'visible';
    }
  }
  // Trusted fogged strip for AI: q=5..6, r=1..4 (remembered clean grassland with no road, no owner, no units).
  for (let q = 5; q <= 6; q++) {
    for (let r = 1; r <= 4; r++) {
      const key = `${q},${r}`;
      aiVis.tiles[key] = 'fog';
      aiVis.lastSeen![key] = {
        coord: { q, r },
        terrain: 'grassland',
        elevation: 'lowland',
        resource: null,
        improvement: 'none',
        improvementTurnsLeft: 0,
        owner: null,
        hasRiver: false,
        wonder: null,
        hasRoad: false,
        observedTurn: state.turn - 2,
        source: 'observed',
      };
    }
  }
  // Mark (5,2) fogged snapshot as having an unrevealed strategic deposit ('oil') that AI has NOT unlocked.
  aiVis.lastSeen!['5,2']!.resource = 'oil';

  return state;
}

function mutateHiddenWorld(state: WorkingState): WorkingState {
  // 1. Advance global state.era and give the unseen human civ late-game techs.
  state.era = 10;
  owned(owned(state.civilizations, HUMAN), 'techState').completed = [
    'bronze-working',
    'steam-power',
    'petroleum-industry',
    'nuclear-physics',
    'cyber-warfare',
    'jet-aviation',
  ];

  // 2. Place unrevealed strategic resources on BOTH visible and fogged tiles (AI lacks reveal techs).
  fixtureValue(owned(state, 'map').tiles['3,2']).resource = 'iron';
  fixtureValue(owned(state, 'map').tiles['3,3']).resource = 'coal';
  fixtureValue(owned(state, 'map').tiles['4,2']).resource = 'uranium';
  fixtureValue(owned(state, 'map').tiles['5,2']).resource = 'oil';

  // 3. Mutate fogged tile (6,2) out of sight: add road, change owner, found a hidden rival city, park hidden army.
  const fogTile = fixtureValue(owned(state, 'map').tiles['6,2']);
  fogTile.hasRoad = true;
  fogTile.owner = HUMAN;

  const hiddenFogCity = foundCity(HUMAN, { q: 6, r: 3 }, state.map, state.idCounters);
  state.cities[hiddenFogCity.id] = hiddenFogCity;
  owned(state.civilizations, HUMAN).cities.push(hiddenFogCity.id);

  const hiddenTank = { ...createUnit('tank', HUMAN, { q: 6, r: 2 }, state.idCounters), id: 'hidden-fog-tank' };
  const hiddenArtillery = { ...createUnit('artillery', HUMAN, { q: 9, r: 2 }, state.idCounters), id: 'hidden-unexplored-artillery' };
  state.units[hiddenTank.id] = hiddenTank;
  state.units[hiddenArtillery.id] = hiddenArtillery;
  owned(state.civilizations, HUMAN).units.push(hiddenTank.id, hiddenArtillery.id);

  return state;
}

describe('AI seat isolation and PlayerView consumption (#2469 / M3.2)', () => {
  it('produces identical perception, known map, expansion rankings, strategic plan, threat map, and production candidates across paired hidden-world changes while human holds currentPlayer', () => {
    const worldA = createCleanSeatWorld('standard');
    const worldB = mutateHiddenWorld(createCleanSeatWorld('standard'));

    expect(worldA.currentPlayer).toBe(HUMAN);
    expect(worldB.currentPlayer).toBe(HUMAN);

    const viewA = buildPlayerView(worldA, AI);
    const viewB = buildPlayerView(worldB, AI);
    expect(viewB).toStrictEqual(viewA);

    const perceptionA = buildMajorCivPerception(worldA, AI);
    const perceptionB = buildMajorCivPerception(worldB, AI);
    expect(perceptionB).toStrictEqual(perceptionA);
    expect(perceptionB.knownResources).toEqual([]);

    const mapA = buildKnownPathMap(worldA, AI, viewA);
    const mapB = buildKnownPathMap(worldB, AI, viewB);
    expect(mapB).toStrictEqual(mapA);
    expect(mapB.tiles['3,2']?.resource).toBeNull();
    expect(mapB.tiles['5,2']?.resource).toBeNull();
    expect(mapB.tiles['6,2']?.hasRoad).toBe(false);
    expect(mapB.tiles['6,2']?.owner).toBeNull();

    const aiCityPos = fixtureValue(worldA.cities[fixtureValue(worldA.civilizations[AI]!.cities[0])]).position;
    const sitesA = getKnownExpansionSites(mapA, [aiCityPos], [aiCityPos], 5);
    const sitesB = getKnownExpansionSites(mapB, [aiCityPos], [aiCityPos], 5);
    expect(sitesB).toStrictEqual(sitesA);

    const planA = prepareMajorCivStrategicPlan(worldA, AI);
    const planB = prepareMajorCivStrategicPlan(worldB, AI);
    expect(planB.portfolio).toStrictEqual(planA.portfolio);
    expect(planB.nationalIntent).toStrictEqual(planA.nationalIntent);
    expect(planB.traces).toStrictEqual(planA.traces);

    const threatsA = createThreatMap(worldA, AI, createOperationalRouting()).at(worldA);
    const threatsB = createThreatMap(worldB, AI, createOperationalRouting()).at(worldB);
    const warriorA = fixtureValue(worldA.units['ai-warrior-1']);
    const warriorB = fixtureValue(worldB.units['ai-warrior-1']);
    expect(threatsB.danger({ q: 4, r: 2 }, warriorB)).toStrictEqual(threatsA.danger({ q: 4, r: 2 }, warriorA));

    const aiCityId = fixtureValue(worldA.civilizations[AI]!.cities[0]);
    const aiPersonality = fixtureValue(resolveCivDefinition(worldA, worldA.civilizations[AI]!.civType)).personality;
    const prodA = generateAIProductionCandidates(worldA, AI, aiCityId, planA.forceDemands, aiPersonality);
    const prodB = generateAIProductionCandidates(worldB, AI, aiCityId, planB.forceDemands, aiPersonality);
    expect(prodB).toStrictEqual(prodA);

    // Changing state.currentPlayer between HUMAN and AI never changes AI's perception or strategic plan.
    const asActiveSeat = createCleanSeatWorld('standard');
    asActiveSeat.currentPlayer = AI;
    const planActive = prepareMajorCivStrategicPlan(asActiveSeat, AI);
    expect(planActive.portfolio).toStrictEqual(planA.portfolio);
    expect(planActive.nationalIntent).toStrictEqual(planA.nationalIntent);
  });

  it('keeps submarine stealth positioning blind to hidden enemy destroyers and patrol reveals in fog, and responds positively once revealed', () => {
    const buildSubWorld = (options: {
      hasHiddenDetector: boolean;
      detectorVisibility: 'fog' | 'visible';
    }) => {
      const state = createCleanSeatWorld('standard');
      // Turn rows 1..4, cols 1..7 into ocean for naval positioning.
      for (let q = 1; q <= 7; q++) {
        for (let r = 1; r <= 4; r++) {
          fixtureValue(owned(state, 'map').tiles[`${q},${r}`]).terrain = 'ocean';
        }
      }
      const warState = declareMajorWar(state, AI, HUMAN).state as WorkingState;
      const sub = { ...createUnit('submarine', AI, { q: 3, r: 2 }, warState.idCounters), id: 'ai-sub' };
      warState.units[sub.id] = sub;
      owned(warState.civilizations, AI).units.push(sub.id);

      const vis = owned(owned(warState.civilizations, AI), 'visibility');
      vis.tiles['5,2'] = options.detectorVisibility;
      if (options.hasHiddenDetector) {
        const destroyer = { ...createUnit('destroyer', HUMAN, { q: 5, r: 2 }, warState.idCounters), id: 'enemy-dd' };
        warState.units[destroyer.id] = destroyer;
        owned(warState.civilizations, HUMAN).units.push(destroyer.id);
        warState.patrolReveals = [{
          ownerCivId: HUMAN,
          center: { q: 5, r: 2 },
          range: 2,
          expiresAtTurn: warState.turn,
        }];
      }

      const plan: AIStrategicPlan = {
        id: 'sub-patrol',
        actorId: AI,
        objective: 'expand',
        target: { kind: 'region', id: 'sea-lane', anchor: { q: 4, r: 2 } },
        theaterId: 'theater:sea-lane',
        phase: 'advancing',
        assignedUnitIds: [sub.id],
        requiredRoles: { frontline: 1 },
        reasonCodes: [],
        commitment: 1,
        createdTurn: warState.turn,
        reconsiderAfterTurn: warState.turn + 3,
        expiresAfterTurn: warState.turn + 10,
        lastProgressTurn: warState.turn,
      };
      return { state: warState, sub, plan };
    };

    const baseline = buildSubWorld({ hasHiddenDetector: false, detectorVisibility: 'fog' });
    const hiddenDetector = buildSubWorld({ hasHiddenDetector: true, detectorVisibility: 'fog' });
    const visibleDetector = buildSubWorld({ hasHiddenDetector: true, detectorVisibility: 'visible' });

    const baselineSeq = chooseTacticalSequence({
      state: baseline.state,
      actorId: AI,
      plan: baseline.plan,
      assignedUnitIds: [baseline.sub.id],
    });
    const hiddenSeq = chooseTacticalSequence({
      state: hiddenDetector.state,
      actorId: AI,
      plan: hiddenDetector.plan,
      assignedUnitIds: [hiddenDetector.sub.id],
    });

    // Hidden enemy destroyer + patrol reveal in fog MUST produce the exact same submarine decision as no destroyer at all.
    expect(hiddenSeq).toStrictEqual(baselineSeq);

    // Positive control: once the enemy destroyer at (5,2) is visible, destination (4,2) (adjacent to detector)
    // loses its stealth positioning bonus compared to when the destroyer is hidden in fog.
    const hiddenRanks = rankUnitTacticalActions({
      state: hiddenDetector.state,
      actorId: AI,
      plan: hiddenDetector.plan,
      assignedUnitIds: [hiddenDetector.sub.id],
    }, hiddenDetector.sub.id);
    const visibleRanks = rankUnitTacticalActions({
      state: visibleDetector.state,
      actorId: AI,
      plan: visibleDetector.plan,
      assignedUnitIds: [visibleDetector.sub.id],
    }, visibleDetector.sub.id);
    const scoreAt42 = (ranks: typeof hiddenRanks) => ranks.find(
      entry => entry.action.kind === 'move'
        && entry.action.destination.q === 4
        && entry.action.destination.r === 2,
    )?.score;
    expect(scoreAt42(visibleRanks)).toBeLessThan(scoreAt42(hiddenRanks)!);
  });

  it('reveals strategic resources positively once the evaluating seat researches their reveal techs', () => {
    const world = mutateHiddenWorld(createCleanSeatWorld('standard'));
    expect(buildMajorCivPerception(world, AI).knownResources).toEqual([]);

    owned(owned(world.civilizations, AI), 'techState').completed = [
      'bronze-working',
      'petroleum-industry',
      'nuclear-physics',
    ];
    const perception = buildMajorCivPerception(world, AI);
    const knownTypes = perception.knownResources.map(entry => `${entry.resource}:${entry.confidence}`).sort();
    expect(knownTypes).toEqual([
      'iron:visible',
      'oil:remembered',
      'uranium:visible',
    ]);
    // Coal (requires steam-power) remains hidden until researched.
    expect(perception.knownResources.some(entry => entry.resource === 'coal')).toBe(false);
    const knownMap = buildKnownPathMap(world, AI);
    expect(knownMap.tiles['3,2']?.resource).toBe('iron');
    expect(knownMap.tiles['3,3']?.resource).toBeNull();
    expect(knownMap.tiles['5,2']?.resource).toBe('oil');
  });

  it('gives human and AI seats symmetric perception, known maps, and settlement rankings under equal knowledge', () => {
    const state = createCleanSeatWorld('standard');
    // Give HUMAN the exact same explored visibility, tech, and city-free patch as AI.
    const aiVis = owned(owned(state.civilizations, AI), 'visibility');
    const humanVis = owned(owned(state.civilizations, HUMAN), 'visibility');
    humanVis.tiles = structuredClone(aiVis.tiles);
    humanVis.lastSeen = structuredClone(aiVis.lastSeen);
    // Remove own cities/units so both seats evaluate the same shared neutral map knowledge identically.
    state.cities = {};
    state.units = {};
    owned(state.civilizations, AI).cities = [];
    owned(state.civilizations, AI).units = [];
    owned(state.civilizations, HUMAN).cities = [];
    owned(state.civilizations, HUMAN).units = [];

    const ironTile = fixtureValue(owned(state, 'map').tiles['3,2']);
    ironTile.resource = 'iron';
    owned(owned(state.civilizations, AI), 'techState').completed = ['bronze-working'];
    owned(owned(state.civilizations, HUMAN), 'techState').completed = ['bronze-working'];

    const humanView = buildPlayerView(state, HUMAN);
    const aiView = buildPlayerView(state, AI);
    expect(humanView.knownResources).toStrictEqual(aiView.knownResources);
    expect(humanView.visibleTileKeys).toStrictEqual(aiView.visibleTileKeys);
    expect(humanView.fogTileKeys).toStrictEqual(aiView.fogTileKeys);

    const humanPerception = buildMajorCivPerception(state, HUMAN);
    const aiPerception = buildMajorCivPerception(state, AI);
    expect(humanPerception.knownResources).toStrictEqual(aiPerception.knownResources);

    const humanMap = buildKnownPathMap(state, HUMAN, humanView);
    const aiMap = buildKnownPathMap(state, AI, aiView);
    expect(humanMap).toStrictEqual(aiMap);

    const anchor: HexCoord = { q: 2, r: 2 };
    const humanSites = getKnownExpansionSites(humanMap, [], [anchor], 5);
    const aiSites = getKnownExpansionSites(aiMap, [], [anchor], 5);
    expect(humanSites).toStrictEqual(aiSites);
  });

  it('grants zero hidden-information omniscience on any difficulty tier while preserving documented behavioral caps', () => {
    const tiers: readonly ChallengeTier[] = ['explorer', 'standard', 'veteran'];
    for (const tier of tiers) {
      const worldA = createCleanSeatWorld(tier);
      const worldB = mutateHiddenWorld(createCleanSeatWorld(tier));

      const viewA = buildPlayerView(worldA, AI);
      const viewB = buildPlayerView(worldB, AI);
      expect(viewB).toStrictEqual(viewA);

      const perceptionA = buildMajorCivPerceptionFromView(worldA, viewA);
      const perceptionB = buildMajorCivPerceptionFromView(worldB, viewB);
      expect(perceptionB).toStrictEqual(perceptionA);

      const planA = prepareMajorCivStrategicPlan(worldA, AI);
      const planB = prepareMajorCivStrategicPlan(worldB, AI);
      expect(planB.portfolio).toStrictEqual(planA.portfolio);
      expect(planB.nationalIntent).toStrictEqual(planA.nationalIntent);
    }

    // Documented narrow difficulty knob: expansion city soft cap scales without unlocking hidden information.
    expect(getExpansionCitySoftCap(0.5, 'veteran')).toBe(getExpansionCitySoftCap(0.5, 'explorer') + 1);
  });

  it('enforces local perception radius bounds for non-major NPC actors and compile-time view boundaries', () => {
    const state = createCleanSeatWorld('standard');
    const origin: HexCoord = { q: 2, r: 2 };
    const withinRadius = { ...createUnit('warrior', HUMAN, { q: 4, r: 2 }, state.idCounters), id: 'npc-near' };
    const beyondRadius = { ...createUnit('warrior', HUMAN, { q: 5, r: 2 }, state.idCounters), id: 'npc-far' };
    state.units[withinRadius.id] = withinRadius;
    state.units[beyondRadius.id] = beyondRadius;
    const allUnits = Object.values(state.units);

    for (const actorKind of ['barbarian', 'pirate', 'beast', 'rebel', 'minor'] as const) {
      const localView = perceiveLocally(actorKind, state.map, allUnits, {
        actorId: `${actorKind}-actor`,
        origins: [origin],
        radius: 2,
        isOwn: owner => owner === `${actorKind}-actor`,
      });
      const seenIds = localView.foreignUnits.map(unit => unit.id);
      expect(seenIds).toContain('npc-near');
      expect(seenIds).not.toContain('npc-far');
    }

    // Compile-time counterexamples: raw GameState, ObserverView, and wrong actor kinds are rejected by TypeScript.
    const observerView = buildObserverView(state);
    const checkTypeBoundaries = (run: boolean) => {
      if (!run) return;
      // @ts-expect-error raw GameState is not a PlayerView
      buildMajorCivPerceptionFromView(state, state);
      // @ts-expect-error ObserverView is never assignable to PlayerView
      buildMajorCivPerceptionFromView(state, observerView);
      // @ts-expect-error raw GameMap is not a branded KnownMap
      getKnownExpansionSites(state.map, [], [origin], 5);
      // @ts-expect-error 'major' is not a valid LocalActorKind
      perceiveLocally('major', state.map, allUnits, { actorId: AI, origins: [origin], radius: 2, isOwn: () => false });
    };
    checkTypeBoundaries(false);
  });

  it('lets canonical dispatch reject an action proposed from stale fog belief without leaking hidden state', () => {
    const state = createCleanSeatWorld('standard');
    // Move AI's settler adjacent to trusted fogged tile (5,2), which AI remembers as clear open grassland.
    const settler = fixtureValue(owned(state, 'units')['ai-settler-1']);
    settler.position = { q: 4, r: 2 };
    // Secretly place a blocking rival unit on fogged tile (5,2) out of sight.
    const hiddenBlocker = { ...createUnit('warrior', HUMAN, { q: 5, r: 2 }, state.idCounters), id: 'hidden-blocker' };
    state.units[hiddenBlocker.id] = hiddenBlocker;
    owned(state.civilizations, HUMAN).units.push(hiddenBlocker.id);
    // Keep (5,2) fogged so AI still believes it is open grassland.
    owned(owned(state.civilizations, AI), 'visibility').tiles['5,2'] = 'fog';

    const knownMap = buildKnownPathMap(state, AI);
    expect(knownMap.tiles['5,2']?.owner).toBeNull();

    // When AI proposes moving into (5,2) based on stale belief, canonical dispatch validates authoritative state and rejects cleanly.
    const beforePos = { ...settler.position };
    const result = dispatchEngineMove(state, {
      actor: { kind: 'ai', civId: AI },
      unitId: settler.id,
      to: { q: 5, r: 2 },
      bus: new EventBus(),
    });
    expect(result.ok).toBe(false);
    expect(state.units[settler.id]?.position).toEqual(beforePos);
  });
});
