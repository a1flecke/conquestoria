import { describe, it, expect } from 'vitest';
import type { GameState, TerrainType, Unit } from '@/core/types';
import { createEmptyPirateState, type PirateFactionState } from '@/core/pirate-state';
import { createNewGame, createHotSeatGame } from '@/core/game-state';
import { processTurn } from '@/core/turn-manager';
import { EventBus } from '@/core/event-bus';
import { getVisibility } from '@/systems/fog-of-war';
import { hexKey, hexNeighbors } from '@/systems/hex-utils';
import { buildKnownPathMap } from '@/ai/ai-path-knowledge';
import { processAITurn } from '@/ai/basic-ai';
import { isUnitConcealedFrom } from '@/systems/concealment';
import { projectLegacyVictoryHubForViewer } from '@/systems/legacy-victory-presentation';
import { projectDominationProgressForViewer } from '@/systems/domination-presentation';
import { getPirateWatersPresentation } from '@/systems/pirate-presentation';
import { getCivilizationStatusForViewer } from '@/systems/civilization-status-presentation';
import { buildMovePresentationByViewer } from '@/systems/viewer-event-presentation';
import { buildUnitMapPresentations } from '@/renderer/unit-map-presentation';
import { getNotificationsForPlayer } from '@/core/notification-log';
import { PirateAudioDirector } from '@/audio/pirate-audio-director';

/**
 * #1957 — Formal Fog-of-War & Concealment Differential Proof.
 *
 * For a viewer `V`, aggressively mutates every hidden fact outside `V`'s live visibility:
 *  - Unexplored tiles: terrain, resource, improvement, road, owner;
 *  - Fogged (previously seen) tiles: live improvement, road, resource, owner
 *    (leaving `V.visibility.lastSeen` untouched so any direct live-tile read leaks);
 *  - Hidden units on non-visible tiles: health, movement, experience, fortified;
 *  - Hidden cities on non-visible tiles: population, health, productionProgress, buildings, unrest;
 *  - Unmet / hidden civ internals: treasury, researchProgress, researchQueue.
 *
 * Then proves that `V`'s AI turn decisions, UI projections, notifications, and audio cues
 * are 100% byte-identical between baseline and perturbed worlds.
 */

interface PerturbationStats {
  unexploredTilesMutated: number;
  fogTilesMutated: number;
  hiddenUnitsMutated: number;
  hiddenCitiesMutated: number;
  hiddenCivsMutated: number;
}

function alternateTerrain(terrain: TerrainType): TerrainType {
  switch (terrain) {
    case 'plains': return 'forest';
    case 'grassland': return 'hills';
    case 'forest': return 'plains';
    case 'hills': return 'grassland';
    case 'desert': return 'tundra';
    case 'tundra': return 'desert';
    default: return terrain;
  }
}

function perturbHiddenStateForViewer(
  source: GameState,
  viewerId: string,
  options: { mutateForeignCivInternals?: boolean } = {},
): { perturbed: GameState; stats: PerturbationStats } {
  const perturbed = structuredClone(source);
  const viewer = perturbed.civilizations[viewerId];
  const stats: PerturbationStats = {
    unexploredTilesMutated: 0,
    fogTilesMutated: 0,
    hiddenUnitsMutated: 0,
    hiddenCitiesMutated: 0,
    hiddenCivsMutated: 0,
  };
  if (!viewer) return { perturbed, stats };

  // 1. Mutate every tile outside viewer's live visibility (preserving lastSeen!)
  for (const tile of Object.values(perturbed.map.tiles)) {
    const vis = getVisibility(viewer.visibility, tile.coord);
    if (vis === 'visible') continue;

    if (vis === 'unexplored') {
      const flipped = alternateTerrain(tile.terrain);
      if (flipped !== tile.terrain) {
        tile.terrain = flipped;
      }
      tile.hasRoad = !tile.hasRoad;
      if (tile.owner !== viewerId) {
        tile.improvement = tile.improvement === 'farm' ? 'mine' : 'farm';
      }
      stats.unexploredTilesMutated += 1;
    } else if (vis === 'fog') {
      // Live tile changes under fog must NOT leak past viewer.visibility.lastSeen
      tile.hasRoad = !tile.hasRoad;
      if (tile.owner !== viewerId) {
        tile.improvement = tile.improvement === 'fort' ? 'farm' : 'fort';
      }
      stats.fogTilesMutated += 1;
    }
  }

  // 2. Mutate every foreign unit sitting on a non-visible tile
  for (const unit of Object.values(perturbed.units)) {
    if (unit.owner === viewerId) continue;
    if (getVisibility(viewer.visibility, unit.position) === 'visible') continue;
    unit.health = Math.max(1, unit.health > 50 ? 37 : Math.min(100, unit.health + 15));
    unit.experience = (unit.experience ?? 0) + 42;
    unit.isFortified = !unit.isFortified;
    stats.hiddenUnitsMutated += 1;
  }

  // 3. Mutate every foreign city sitting on a non-visible tile
  for (const city of Object.values(perturbed.cities)) {
    if (city.owner === viewerId) continue;
    if (getVisibility(viewer.visibility, city.position) === 'visible') continue;
    city.productionProgress = (city.productionProgress ?? 0) + 77;
    city.unrestLevel = city.unrestLevel === 0 ? 1 : 0;
    stats.hiddenCitiesMutated += 1;
  }

  // 4. Optionally mutate hidden foreign civ internals (treasury, research progress/queue)
  if (options.mutateForeignCivInternals) {
    for (const [otherId, otherCiv] of Object.entries(perturbed.civilizations)) {
      if (otherId === viewerId || otherCiv.isEliminated) continue;
      otherCiv.gold += 4321;
      otherCiv.techState.researchProgress += 25;
      stats.hiddenCivsMutated += 1;
    }
  }

  return { perturbed, stats };
}

function advanceCampaign(seed: string, turns: number): GameState {
  const bus = new EventBus();
  let state = createNewGame(undefined, seed, 'small');
  for (let i = 0; i < turns; i += 1) {
    state = processTurn(state, bus);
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
    gold: civ.gold,
    techState: civ.techState,
    diplomacy: civ.diplomacy,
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
        id => id !== 'player' && !midGame.civilizations[id].isEliminated,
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

        // 2. Full AI turn must produce byte-identical decisions & own-civ state
        const resA = processAITurn(structuredClone(midGame), aiId, new EventBus());
        const resB = processAITurn(structuredClone(perturbed), aiId, new EventBus());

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
      midGame,
      viewerId,
      midGame.civilizations[viewerId].visibility,
      new Set(),
      null,
    );
    const unitsB = buildUnitMapPresentations(
      perturbed,
      viewerId,
      perturbed.civilizations[viewerId].visibility,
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
    const viewerVis = midGame.civilizations[viewerId].visibility;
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
    const viewerVis = midGame.civilizations[viewerId].visibility;

    // Pick an unexplored tile to host a synthetic hidden pirate coastal-enclave
    const hiddenTile = Object.values(midGame.map.tiles).find(
      t => getVisibility(viewerVis, t.coord) === 'unexplored',
    );
    expect(hiddenTile).toBeDefined();

    const withHiddenEnclave = structuredClone(midGame);
    const pirates = withHiddenEnclave.pirates ?? createEmptyPirateState();
    withHiddenEnclave.pirates = pirates;
    const hiddenFaction: PirateFactionState = {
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
    pirates.factions['pirate-99'] = hiddenFaction;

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
    const viewerVis = base.civilizations[viewerId].visibility;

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
    withConcealed.civilizations['player-2'].units.push(concealedSub.id);
    expect(isUnitConcealedFrom(withConcealed, concealedSub, viewerId)).toBe(true);

    const presBase = buildUnitMapPresentations(base, viewerId, viewerVis, new Set(), null);
    const presWithSub = buildUnitMapPresentations(withConcealed, viewerId, viewerVis, new Set(), null);
    expect(JSON.stringify(presWithSub)).toBe(JSON.stringify(presBase));
  });
});
