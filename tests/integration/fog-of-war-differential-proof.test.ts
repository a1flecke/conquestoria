import { workingStateOf } from '@/core/working-state';
import { owned, ownedPirates } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import type { GameState, Unit } from '@/core/types';
import type { Draft } from '@/kernel/immutability';
import { createEmptyPirateState, type PirateFactionState } from '@/core/pirate-state';
import { createNewGame, createHotSeatGame } from '@/engine/setup/game-state';
import { processTurn } from '@/engine/turn/turn-manager';
import { EventBus } from '@/kernel/event-bus';
import { getVisibility } from '@/domain/visibility/visibility-map.queries';
import { hexKey } from '@/kernel/hex-utils';
import { hexNeighbors } from '@/kernel/deterministic-hex-plane';
import { buildKnownPathMap } from '@/engine/ai/ai-path-knowledge';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import { getCrisisDispatchCandidates } from '@/engine/ai/ai-crisis-response';
import { personalitySafe } from '@/engine/ai/ai-pirate-response';
import { generateAIProductionCandidates } from '@/engine/ai/ai-production';
import { rankUnitTacticalActions } from '@/engine/ai/ai-tactics';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { processPreparedAITurn } from '@/engine/ai/basic-ai';
import { isUnitConcealedFrom } from '@/domain/visibility/concealment.queries';
import { projectLegacyVictoryHubForViewer } from '@/systems/legacy-victory-presentation';
import { projectDominationProgressForViewer } from '@/systems/domination-presentation';
import { getPirateWatersPresentation } from '@/systems/pirate-presentation';
import { getCivilizationStatusForViewer } from '@/domain/civs/civilization-status.view';
import { buildMovePresentationByViewer } from '@/domain/visibility/viewer-events.view';
import { buildUnitMapPresentations } from '@/adapters/renderer/unit-map-presentation';
import { projectMapRenderView } from '@/application/view-models/map-render-view';
import { getNotificationsForPlayer } from '@/core/notification-log';
import { perturbHiddenStateForViewer } from '../helpers/hidden-state';
import { PirateAudioDirector } from '@/adapters/audio/pirate-audio-director';
import type { AIStrategicPlan } from '@/core/types/ai';

/**
 * #1957 — Formal Fog-of-War & Concealment Differential Proof.
 *
 * For a viewer `V`, aggressively mutates every hidden fact outside `V`'s live visibility:
 *  - Unexplored tiles: terrain, improvement, road;
 *  - Fogged (previously seen) tiles: live improvement, road
 *    (leaving `V.visibility.lastSeen` untouched so any direct live-tile read leaks);
 *  - Hidden units on non-visible tiles: health, movement, experience, fortified;
 *  - Hidden cities on non-visible tiles: productionProgress, unrest;
 *  - Unmet / hidden civ internals: treasury, researchProgress.
 *
 * Then proves that `V`'s AI turn decisions, UI projections, notifications, and audio cues
 * are 100% byte-identical between baseline and perturbed worlds.
 */

function advanceCampaign(seed: string, turns: number): GameState {
  const bus = new EventBus();
  let state = createNewGame(undefined, seed, 'small');
  for (let i = 0; i < turns; i += 1) {
    state = workingStateOf(processTurn(state, bus));
  }
  return state;
}

function extractActorProjection(state: GameState, civId: string) {
  const civ = state.civilizations[civId];
  const ownUnits = Object.values(state.units)
    .filter(u => u.owner === civId)
    .sort((a, b) => a.id.localeCompare(b.id));
  const ownCities = Object.values(state.cities)
    .filter(c => c.owner === civId)
    .sort((a, b) => a.id.localeCompare(b.id));
  return {
    gold: fixtureValue(civ).gold,
    techState: fixtureValue(civ).techState,
    diplomacy: fixtureValue(civ).diplomacy,
    ownUnits,
    ownCities,
    portfolio: state.opponentAI?.majorCivs?.[civId] ?? null,
  };
}

describe('formal fog-of-war & concealment differential proof (#1957)', () => {
  it('AI path knowledge and strategic turn decisions are 100% invariant to hidden-state perturbation', () => {
    for (const seed of ['fog-proof-ai-seed-1', 'fog-proof-ai-seed-2', 'fog-proof-ai-seed-3']) {
      const midGame = advanceCampaign(seed, 10);
      const livingAIs = Object.keys(midGame.civilizations).filter(
        id => id !== 'player' && !fixtureValue(midGame.civilizations[id]).isEliminated,
      );
      expect(livingAIs.length).toBeGreaterThan(0);

      for (const aiId of livingAIs) {
        const { perturbed, stats } = perturbHiddenStateForViewer(midGame, aiId, {
          mutateForeignCivInternals: true,
        });
        expect(stats.unexploredTilesMutated).toBeGreaterThan(0);

        // 1. Known path map must be byte-identical
        const knownA = buildKnownPathMap(midGame, aiId);
        const knownB = buildKnownPathMap(perturbed, aiId);
        expect(JSON.stringify(knownB)).toBe(JSON.stringify(knownA));

        // 2. Full AI turn through the production prepare + execute path must produce byte-identical decisions & own-civ state
        const runPrepared = (snapshot: typeof midGame) => {
          const working = structuredClone(snapshot);
          const prepared = prepareMajorCivStrategicPlan(structuredClone(working), aiId);
          return processPreparedAITurn(working, prepared, new EventBus()).state;
        };
        const resA = runPrepared(midGame);
        const resB = runPrepared(perturbed);

        expect(JSON.stringify(extractActorProjection(resB, aiId))).toBe(
          JSON.stringify(extractActorProjection(resA, aiId)),
        );
      }
    }
  }, 45_000);

  it('UI and map projections for a human viewer are 100% invariant to hidden-state perturbation', () => {
    const midGame = advanceCampaign('fog-proof-ui-seed-1', 8);
    const viewerId = 'player';
    const { perturbed, stats } = perturbHiddenStateForViewer(midGame, viewerId, {
      mutateForeignCivInternals: true,
    });
    expect(stats.unexploredTilesMutated).toBeGreaterThan(0);

    // Victory & domination projections
    expect(JSON.stringify(projectLegacyVictoryHubForViewer(perturbed, viewerId))).toBe(
      JSON.stringify(projectLegacyVictoryHubForViewer(midGame, viewerId)),
    );
    expect(JSON.stringify(projectDominationProgressForViewer(perturbed, viewerId))).toBe(
      JSON.stringify(projectDominationProgressForViewer(midGame, viewerId)),
    );

    // Pirate waters presentation
    expect(JSON.stringify(getPirateWatersPresentation(perturbed, viewerId))).toBe(
      JSON.stringify(getPirateWatersPresentation(midGame, viewerId)),
    );

    // Map unit presentations (zero hidden units, byte-identical visible stacks)
    const unitsA = buildUnitMapPresentations(
      projectMapRenderView(midGame, undefined, { viewerId }),
      new Set(),
      null,
    );
    const unitsB = buildUnitMapPresentations(
      projectMapRenderView(perturbed, undefined, { viewerId }),
      new Set(),
      null,
    );
    expect(JSON.stringify(unitsB)).toBe(JSON.stringify(unitsA));

    // Viewer status projection
    expect(JSON.stringify(getCivilizationStatusForViewer(perturbed, viewerId))).toBe(
      JSON.stringify(getCivilizationStatusForViewer(midGame, viewerId)),
    );
  }, 20_000);

  it('notifications and move presentations never leak hidden enemy activity to viewer', () => {
    const midGame = advanceCampaign('fog-proof-notif-seed-1', 6);
    const viewerId = 'player';
    const { perturbed } = perturbHiddenStateForViewer(midGame, viewerId, {
      mutateForeignCivInternals: true,
    });

    // Viewer notification log is byte-identical
    if (midGame.notificationLog && perturbed.notificationLog) {
      expect(JSON.stringify(getNotificationsForPlayer(perturbed.notificationLog, viewerId))).toBe(
        JSON.stringify(getNotificationsForPlayer(midGame.notificationLog, viewerId)),
      );
    }

    // A hidden foreign unit moving between two non-visible tiles produces no presentation for viewer
    const viewerVis = fixtureValue(midGame.civilizations[viewerId]).visibility;
    const hiddenUnit = Object.values(midGame.units).find(
      u => u.owner !== viewerId && getVisibility(viewerVis, u.position) !== 'visible',
    );
    expect(hiddenUnit).toBeDefined();
    const hiddenNeighbor = hexNeighbors(hiddenUnit!.position).find(
      coord => midGame.map.tiles[hexKey(coord)] && getVisibility(viewerVis, coord) !== 'visible',
    );
    expect(hiddenNeighbor).toBeDefined();

    const movePres = buildMovePresentationByViewer(
      midGame,
      hiddenUnit!,
      [hiddenUnit!.position, hiddenNeighbor!],
    );
    expect(movePres[viewerId]).toBeUndefined();
  });

  it('audio cues (PirateAudioDirector) reject hidden enclaves and stay invariant to hidden perturbations', async () => {
    const midGame = advanceCampaign('fog-proof-audio-seed-1', 6);
    const viewerId = 'player';
    const viewerVis = fixtureValue(midGame.civilizations[viewerId]).visibility;

    // Pick an unexplored tile to host a synthetic hidden pirate coastal-enclave
    const hiddenTile = Object.values(midGame.map.tiles).find(
      t => getVisibility(viewerVis, t.coord) === 'unexplored',
    );
    expect(hiddenTile).toBeDefined();

    const withHiddenEnclave = workingStateOf(midGame);
    withHiddenEnclave.pirates ??= createEmptyPirateState();
    const hiddenFaction: Draft<PirateFactionState> = {
      id: 'pirate-99',
      name: 'Hidden Corsairs',
      spawnedRound: 1,
      behavior: 'patrolling',
      maritimeStage: 1,
      notoriety: 10,
      shipIds: [],
      headquarters: { kind: 'coastal-enclave', position: hiddenTile!.coord, integrity: 100, maxIntegrity: 100 },
      tributeByCiv: {},
      demandByCiv: {},
      contract: null,
      intent: null,
      transitionGuards: { emittedEventKeys: [] },
      blockadeStreakByCity: {},
    };
    ownedPirates(withHiddenEnclave).factions['pirate-99'] = hiddenFaction;

    const playedStingers: string[] = [];
    const ambienceCalls: string[] = [];
    const director = new PirateAudioDirector(
      {
        setAmbienceLoop: () => { ambienceCalls.push('start'); },
        stopAmbience: () => { ambienceCalls.push('stop'); },
      },
      { get: async () => ({} as AudioBuffer) },
      async (path) => { playedStingers.push(path); },
      () => withHiddenEnclave,
    );
    const bus = new EventBus();
    director.start(bus);

    // Hidden enclave ambience must be rejected
    const started = await director.startHeadquartersAmbience('pirate-99');
    expect(started).toBe(false);
    expect(ambienceCalls).toEqual([]);

    // Audio cue scoped to another civ must NOT play for viewer
    bus.emit('pirate:audio-cue', { cue: 'raid_spotted', viewerIds: ['ai-1'] } as never);
    expect(playedStingers).toEqual([]);
  });

  it('concealed enemy unit on a visible tile does not leak into viewer unit map presentations', () => {
    const base = createHotSeatGame(
      {
        playerCount: 2,
        players: [
          { slotId: 'player-1', name: 'Alice', civType: 'rome', isHuman: true },
          { slotId: 'player-2', name: 'Bob', civType: 'egypt', isHuman: true },
        ],
        mapSize: 'small',
      },
      'fog-proof-concealment-1',
    );
    const viewerId = 'player-1';
    const viewerVis = fixtureValue(base.civilizations[viewerId]).visibility;

    // Place a concealed enemy submarine on a visible tile at distance >= 2 from player-1 units
    const viewerUnits = Object.values(base.units).filter(u => u.owner === viewerId);
    const visibleTile = Object.values(base.map.tiles).find(
      t =>
        getVisibility(viewerVis, t.coord) === 'visible'
        && viewerUnits.every(u => Math.max(Math.abs(u.position.q - t.coord.q), Math.abs(u.position.r - t.coord.r)) >= 2),
    );
    expect(visibleTile).toBeDefined();

    const withConcealed = structuredClone(base);
    const concealedSub: Unit = {
      id: 'unit-concealed-sub-test',
      type: 'submarine',
      owner: 'player-2',
      position: { ...visibleTile!.coord },
      health: 100,
      movementPointsLeft: 3,
      hasMoved: false,
      hasActed: false,
      isResting: false,
      experience: 0,
    };
    withConcealed.units[concealedSub.id] = concealedSub;
    owned(withConcealed.civilizations, 'player-2').units.push(concealedSub.id);
    expect(isUnitConcealedFrom(withConcealed, concealedSub, viewerId)).toBe(true);

    const presBase = buildUnitMapPresentations(projectMapRenderView(base, undefined, { viewerId }), new Set(), null);
    const presWithSub = buildUnitMapPresentations(projectMapRenderView(withConcealed, undefined, { viewerId }), new Set(), null);
    expect(JSON.stringify(presWithSub)).toBe(JSON.stringify(presBase));
  });

  it('AI strategic planning, crisis dispatch, production scoring, and tactical ranking are 100% invariant to concealed enemies on visible tiles and hidden blockers under fog (#2251)', () => {
    const base = createNewGame(undefined, 'wave1-ai-fog-concealment-oracle', 'small');
    const aiId = 'ai-1';
    const aiCiv = owned(base.civilizations, aiId);
    const aiUnit = fixtureValue(
      Object.values(base.units).find(u => u.owner === aiId && u.movementPointsLeft > 0),
    );
    const aiPos = aiUnit.position;

    // Carve a deterministic local test arena around aiUnit:
    // - distance 2 visible water tile for a concealed enemy submarine + concealed pirate sub/raider crisis
    // - distance 2 visible forest tile for a concealed forest scout/beast
    // - distance 1 fogged plains tile for a hidden enemy blocker inside aiUnit's 2-MP movement envelope
    const ring1 = hexNeighbors(aiPos).filter(c => Boolean(base.map.tiles[hexKey(c)]));
    expect(ring1.length).toBeGreaterThanOrEqual(2);
    const fogBlockerCoord = fixtureValue(ring1[0]);
    const visibleBridgeCoord = fixtureValue(ring1[1]);
    const ring2Candidates = hexNeighbors(visibleBridgeCoord).filter(
      c =>
        Boolean(base.map.tiles[hexKey(c)])
        && hexKey(c) !== hexKey(aiPos)
        && !ring1.some(n => hexKey(n) === hexKey(c)),
    );
    expect(ring2Candidates.length).toBeGreaterThanOrEqual(2);
    const visibleWaterCoord = fixtureValue(ring2Candidates[0]);
    const visibleForestCoord = fixtureValue(ring2Candidates[1]);

    // Ensure no other AI units sit adjacent to visibleWaterCoord or visibleForestCoord (so concealment holds)
    for (const unit of Object.values(base.units)) {
      if (unit.owner === aiId && unit.id !== aiUnit.id) {
        delete base.units[unit.id];
      }
    }
    aiCiv.units = [aiUnit.id];
    aiCiv.diplomacy.atWarWith = ['player'];
    owned(base.civilizations, 'player').diplomacy.atWarWith = [aiId];

    const baseMap = owned(base, 'map');
    fixtureValue(baseMap.tiles[hexKey(aiPos)]).terrain = 'plains';
    fixtureValue(baseMap.tiles[hexKey(visibleBridgeCoord)]).terrain = 'plains';
    fixtureValue(baseMap.tiles[hexKey(fogBlockerCoord)]).terrain = 'plains';
    fixtureValue(baseMap.tiles[hexKey(visibleWaterCoord)]).terrain = 'ocean';
    fixtureValue(baseMap.tiles[hexKey(visibleForestCoord)]).terrain = 'jungle';

    if (aiCiv.cities.length === 0) {
      const city = foundCity(aiId, aiPos, base.map, base.idCounters);
      base.cities[city.id] = city;
      aiCiv.cities = [city.id];
    }

    const aiVisibility = owned(aiCiv, 'visibility');
    aiVisibility.tiles[hexKey(aiPos)] = 'visible';
    aiVisibility.tiles[hexKey(visibleBridgeCoord)] = 'visible';
    aiVisibility.tiles[hexKey(visibleWaterCoord)] = 'visible';
    aiVisibility.tiles[hexKey(visibleForestCoord)] = 'visible';
    aiVisibility.tiles[hexKey(fogBlockerCoord)] = 'fog';

    // Active beast-hunt crisis referencing a beast that will be concealed in jungle habitat in the perturbed world
    base.activeCrises = {
      'crisis-hunt': {
        id: 'crisis-hunt',
        flavorId: 'elder-beast',
        archetype: 'hunt',
        targetCivId: aiId,
        cityIds: [...aiCiv.cities],
        tileKeys: [hexKey(visibleForestCoord)],
        startedTurn: base.turn,
        stage: 'menacing',
        turnsInStage: 1,
        huntEntityId: 'concealed-hunt-beast',
      },
    };
    base.beasts = {
      mode: 'wild',
      lairs: {
        'lair-concealed': {
          id: 'lair-concealed',
          beastId: 'emerald_basilisk',
          position: visibleForestCoord,
          status: 'awake',
          strength: 12,
          unitIds: ['concealed-hunt-beast'],
        },
      },
      sightingsByCiv: {},
    };

    const perturbed = structuredClone(base);
    const concealedSub = {
      ...createUnit('submarine', 'player', visibleWaterCoord, perturbed.idCounters),
      id: 'concealed-enemy-sub',
    };
    const concealedBeast = {
      ...createUnit('beast_basilisk', 'beasts', visibleForestCoord, perturbed.idCounters),
      id: 'concealed-hunt-beast',
    };
    const hiddenFogTank = {
      ...createUnit('tank', 'player', fogBlockerCoord, perturbed.idCounters),
      id: 'hidden-fog-blocker',
    };
    perturbed.units[concealedSub.id] = concealedSub;
    perturbed.units[concealedBeast.id] = concealedBeast;
    perturbed.units[hiddenFogTank.id] = hiddenFogTank;
    owned(perturbed.civilizations, 'player').units.push(concealedSub.id, hiddenFogTank.id);

    expect(isUnitConcealedFrom(perturbed, concealedSub, aiId)).toBe(true);
    expect(isUnitConcealedFrom(perturbed, concealedBeast, aiId)).toBe(true);
    expect(getVisibility(aiCiv.visibility, fogBlockerCoord)).toBe('fog');

    // 1. Crisis dispatch candidates must not leak the concealed hunt beast
    expect(JSON.stringify(getCrisisDispatchCandidates(perturbed, aiId))).toBe(
      JSON.stringify(getCrisisDispatchCandidates(base, aiId)),
    );

    // 2. Strategic planning & production candidate scoring must be byte-identical
    const planBase = prepareMajorCivStrategicPlan(base, aiId);
    const planPerturbed = prepareMajorCivStrategicPlan(perturbed, aiId);
    expect(JSON.stringify(planPerturbed)).toBe(JSON.stringify(planBase));

    const aiCityId = fixtureValue(aiCiv.cities[0]);
    const personality = personalitySafe(base, aiId);
    expect(JSON.stringify(generateAIProductionCandidates(perturbed, aiId, aiCityId, planPerturbed.forceDemands, personality))).toBe(
      JSON.stringify(generateAIProductionCandidates(base, aiId, aiCityId, planBase.forceDemands, personality)),
    );

    // 3. Tactical action ranking must not leak the hidden fogged blocker or concealed visible enemies
    const syntheticPlan: AIStrategicPlan = planBase.portfolio.primaryPlan ?? {
      id: 'patrol',
      actorId: aiId,
      objective: 'defend',
      target: { kind: 'region', id: 'front', anchor: visibleBridgeCoord },
      theaterId: 'front',
      phase: 'advancing' as const,
      reasonCodes: ['continue-active-war'] as const,
      commitment: 0.5,
      requiredRoles: {},
      assignedUnitIds: [aiUnit.id],
      createdTurn: base.turn,
      reconsiderAfterTurn: base.turn + 1,
      lastProgressTurn: base.turn,
      expiresAfterTurn: base.turn + 3,
    };
    const rankedBase = rankUnitTacticalActions(
      { state: base, actorId: aiId, plan: syntheticPlan, assignedUnitIds: [aiUnit.id] },
      aiUnit.id,
    );
    const rankedPerturbed = rankUnitTacticalActions(
      { state: perturbed, actorId: aiId, plan: syntheticPlan, assignedUnitIds: [aiUnit.id] },
      aiUnit.id,
    );
    expect(JSON.stringify(rankedPerturbed)).toBe(JSON.stringify(rankedBase));
  });
});

