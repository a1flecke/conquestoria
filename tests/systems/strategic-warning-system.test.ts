import { published } from '@/kernel/event-bus';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { draftOf, type Draft } from '@/kernel/immutability';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { withReportTurn } from '../helpers/domination-intel';
import { createEmptyMajorCivPlanPortfolio, createEmptyOpponentAIState } from '@/domain/civs/empty-opponent-ai-state.catalog';
import type { AIStrategicPlan, GameState, HexCoord } from '@/core/types';
import {
  applyStrategicWarningTransitions,
  deriveStrategicWarningTransitions,
} from '@/systems/strategic-warning-system';
import { EventBus } from '@/kernel/event-bus';
import { createEmptyPirateState } from '@/core/pirate-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { resolveBarbarianArchetype, type BarbarianArchetype } from '@/systems/barbarian-archetype';
import { presentStrategicWarning } from '@/application/notification-routes/strategic-warning-presentation';
import { createNotificationDelivery } from '@/application/notification-delivery';
import { routeStrategicWarning } from '@/application/notification-routes/world-routes';
import { generateSummary } from '@/engine/turn/hotseat-events';
import { createLastSeenTilePresentation } from '@/domain/visibility/last-seen.queries';
import { isUnitConcealedFrom } from '@/domain/visibility/concealment.queries';
import { hexKey } from '@/kernel/hex-utils';
import { expectHotSeatDifferential, expectViewerSafety, type ViewerSurface } from '../helpers/viewer-safety';
import {
  AI_A,
  AI_B,
  HUMAN_A,
  HUMAN_B,
  createTwoViewerWorld,
  makeMet,
  setNationalIntent,
  signTreatyForTest,
} from '../helpers/viewer-knowledge-fixtures';
import { owned, ownedFirst, ownedOpponentAI, ownedPirates } from '../helpers/owned-state';
import { aimAt } from '../helpers/ai-plan-fixture';

function makePlan(
  actorId: string,
  assignedUnitId: string,
  target: AIStrategicPlan['target'],
  phase: AIStrategicPlan['phase'] = 'mobilizing',
  objective: AIStrategicPlan['objective'] = target.kind === 'city' ? 'capture' : 'raid',
): Draft<AIStrategicPlan> {
  return {
    id: `plan:${actorId}:capture`,
    actorId,
    ...draftOf(aimAt(target, objective)),
    theaterId: 'test-theater',
    phase,
    reasonCodes: ['continue-active-war'],
    commitment: 0.8,
    createdTurn: 2,
    reconsiderAfterTurn: 4,
    expiresAfterTurn: 10,
    lastProgressTurn: 2,
    requiredRoles: { capture: 1 },
    assignedUnitIds: [assignedUnitId],
  };
}

function fixture(): { before: WorkingState; after: WorkingState; aiId: string; aiUnitId: string } {
  const before = createNewGame({
    civType: 'rome',
    mapSize: 'small',
    opponentCount: 1,
    gameTitle: 'Warning Test',
    seed: 'strategic-warning',
  });
  before.opponentAI = createEmptyOpponentAIState();
  ownedOpponentAI(before).pressureByCiv.player = {
    activeIndependentThreatIds: [],
    recoveryUntilTurn: 0,
    lastResolvedThreatTurn: null,
    lastWarningTurnByKey: {},
    lastStrategicAudioTurn: null,
  };
  const aiId = 'ai-1';
  const aiUnitId = fixtureValue(before.civilizations[aiId]).units[0]!;
  const playerPosition = before.units[fixtureValue(before.civilizations.player).units[0]!]!.position;
  const aiPosition = fixtureValue(before.units[aiUnitId]).position;
  const playerCity = foundCity('player', playerPosition, before.map, before.idCounters);
  const aiCity = foundCity(aiId, aiPosition, before.map, before.idCounters);
  before.cities = { [playerCity.id]: playerCity, [aiCity.id]: aiCity };
  owned(before.civilizations, 'player').cities = [playerCity.id];
  owned(before.civilizations, aiId).cities = [aiCity.id];
  ownedOpponentAI(before).majorCivs[aiId] = createEmptyMajorCivPlanPortfolio();
  const after = structuredClone(before);
  after.turn = before.turn + 1;
  return { before, after, aiId, aiUnitId };
}

function setVisibility(state: GameState, viewerId: string, coord: HexCoord, value: 'visible' | 'fog' | 'unexplored'): void {
  owned(owned(state.civilizations, viewerId), 'visibility').tiles[`${coord.q},${coord.r}`] = value;
}

function dominationWarningFixture(): { before: WorkingState; after: WorkingState } {
  const before = createNewGame({
    civType: 'rome', mapSize: 'small', opponentCount: 4, gameTitle: 'Domination warning', seed: 'domination-warning',
  });
  before.turn = 9;
  const after = structuredClone(before);
  after.turn = 10;
  after.dominationIntel = {
    player: {
      defeatsByCivId: {},
      reportsByContenderId: {
        'ai-1': {
          contenderId: 'ai-1', observedTurn: 10, contenderRole: 'independent',
          directVassalIds: ['ai-2', 'ai-3'], defeatedCivIds: ['ai-4'],
        },
      },
    },
  };
  return { before, after };
}

describe('strategic warning transition derivation', () => {
  it('emits one earned-intel Domination warning when a new report crosses the threshold', () => {
    const { before, after } = dominationWarningFixture();

    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([
      expect.objectContaining({
        viewerId: 'player', actorId: 'ai-1', kind: 'domination', evidence: 'earned-intel',
        warningKey: 'player:ai-1:domination', playAudio: true,
      }),
    ]);
  });

  it('emits a silent clear when earned intelligence no longer supports a Domination warning', () => {
    const { after: before } = dominationWarningFixture();
    const after = workingStateOf(before);
    after.turn++;
    after.dominationIntel!.player = { ...fixtureValue(after.dominationIntel!.player), reportsByContenderId: {} };

    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([
      expect.objectContaining({
        actorId: 'ai-1', kind: 'domination-eased', evidence: 'earned-intel', playAudio: false,
      }),
    ]);
  });

  it('uses the persisted Domination warning cooldown before repeating a report warning', () => {
    const { before, after } = dominationWarningFixture();
    after.opponentAI = createEmptyOpponentAIState();
    ownedOpponentAI(after).pressureByCiv.player = {
      activeIndependentThreatIds: [], recoveryUntilTurn: 0, lastResolvedThreatTurn: null,
      lastWarningTurnByKey: { 'player:ai-1:domination': 6 }, lastStrategicAudioTurn: null,
    };

    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([]);
    after.turn = 11;
    after.dominationIntel!.player = withReportTurn(fixtureValue(after.dominationIntel!.player), 'ai-1', 11);
    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([
      expect.objectContaining({ kind: 'domination', playAudio: true }),
    ]);

    ownedOpponentAI(after).pressureByCiv.player = {
      activeIndependentThreatIds: [], recoveryUntilTurn: 0, lastResolvedThreatTurn: null,
      lastWarningTurnByKey: { 'player:ai-1:domination': Number.NaN }, lastStrategicAudioTurn: null,
    };
    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([
      expect.objectContaining({ kind: 'domination', playAudio: true }),
    ]);
  });

  it('warns about a visible mobilization without leaking its hidden target', () => {
    const { before, after, aiId, aiUnitId } = fixture();
    const unit = after.units[aiUnitId];
    setVisibility(after, 'player', fixtureValue(unit).position, 'visible');
    fixtureValue(ownedOpponentAI(after).majorCivs[aiId]).primaryPlan = makePlan(aiId, aiUnitId, {
      kind: 'city',
      id: 'hidden-city',
      lastKnownPosition: { q: 99, r: 99 },
    });

    const [warning] = deriveStrategicWarningTransitions(before, after, 'player');

    expect(warning).toMatchObject({
      viewerId: 'player',
      actorId: aiId,
      actorName: fixtureValue(after.civilizations[aiId]).name,
      kind: 'mobilizing',
      evidence: 'visible',
      playAudio: true,
    });
    expect(fixtureValue(warning).target).toBeUndefined();
    expect(fixtureValue(warning).targetLabel).toBeUndefined();
  });

  it('warns once when a visible force is already advancing on one of our cities (#1693)', () => {
    // Found by the long-horizon matrix: a war-continuing capture plan starts in 'advancing' and never passes through
    // 'mobilizing', so the human lost a city to crossbowmen in plain view with no warning at all.
    const { before, after, aiId, aiUnitId } = fixture();
    const unit = after.units[aiUnitId];
    setVisibility(after, 'player', fixtureValue(unit).position, 'visible');
    const playerCity = Object.values(after.cities).find(city => city.owner === 'player')!;
    const target = { kind: 'city' as const, id: playerCity.id, lastKnownPosition: playerCity.position };
    fixtureValue(ownedOpponentAI(after).majorCivs[aiId]).primaryPlan = makePlan(aiId, aiUnitId, target, 'advancing');

    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([
      expect.objectContaining({ kind: 'advancing', evidence: 'visible', targetLabel: playerCity.name }),
    ]);
    expect(presentStrategicWarning(deriveStrategicWarningTransitions(before, after, 'player')[0]!).message)
      .toContain(`advancing on ${playerCity.name}`);

    // The next round the same visible advance (even re-planned under a new id) is old news.
    const later = workingStateOf(after);
    later.turn += 1;
    fixtureValue(ownedOpponentAI(later).majorCivs[aiId]).primaryPlan = { ...makePlan(aiId, aiUnitId, target, 'attacking'), id: 'replanned' };
    expect(deriveStrategicWarningTransitions(after, later, 'player')).toEqual([]);
  });

  it('warns once when an ongoing overseas advance first comes into view', () => {
    const { before, aiId, aiUnitId } = fixture();
    const ship = owned(before.units, aiUnitId);
    ship.type = 'galleon';
    const playerCity = Object.values(before.cities).find(city => city.owner === 'player')!;
    const target = { kind: 'city' as const, id: playerCity.id, lastKnownPosition: playerCity.position };
    fixtureValue(ownedOpponentAI(before).majorCivs[aiId]).primaryPlan = makePlan(aiId, aiUnitId, target, 'advancing');
    setVisibility(before, 'player', ship.position, 'unexplored');
    const after = workingStateOf(before);
    after.turn += 1;
    setVisibility(after, 'player', ship.position, 'visible');

    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([
      expect.objectContaining({ kind: 'advancing', evidence: 'visible', targetLabel: playerCity.name }),
    ]);
    expect(deriveStrategicWarningTransitions(after, structuredClone(after), 'player')).toEqual([]);
  });

  it('warns the first round an unchanged advance on our city comes into view (#1693)', () => {
    // Found by the long-horizon matrix: a capture plan set out unseen, came into view without changing phase, was then
    // re-planned and attacked as "old news", and the city fell with no warning at all.
    const { after, aiId, aiUnitId } = fixture();
    const playerCity = Object.values(after.cities).find(city => city.owner === 'player')!;
    const target = { kind: 'city' as const, id: playerCity.id, lastKnownPosition: playerCity.position };
    fixtureValue(ownedOpponentAI(after).majorCivs[aiId]).primaryPlan = makePlan(aiId, aiUnitId, target, 'advancing');
    setVisibility(after, 'player', fixtureValue(after.units[aiUnitId]).position, 'fog');
    const unseen = structuredClone(after);

    const seen = workingStateOf(after);
    seen.turn += 1;
    setVisibility(seen, 'player', fixtureValue(seen.units[aiUnitId]).position, 'visible');
    expect(deriveStrategicWarningTransitions(unseen, seen, 'player')).toEqual([
      expect.objectContaining({ kind: 'advancing', evidence: 'visible', targetLabel: playerCity.name }),
    ]);

    const stillSeen = workingStateOf(seen);
    stillSeen.turn += 1;
    expect(deriveStrategicWarningTransitions(seen, stillSeen, 'player')).toEqual([]);
  });

  it('does not warn about an advance aimed at someone else, or one the viewer cannot see', () => {
    const { before, after, aiId, aiUnitId } = fixture();
    const aiCity = Object.values(after.cities).find(city => city.owner === aiId)!;
    setVisibility(after, 'player', fixtureValue(after.units[aiUnitId]).position, 'visible');
    fixtureValue(ownedOpponentAI(after).majorCivs[aiId]).primaryPlan = makePlan(aiId, aiUnitId, {
      kind: 'city', id: aiCity.id, lastKnownPosition: aiCity.position,
    }, 'advancing');
    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([]);

    const playerCity = Object.values(after.cities).find(city => city.owner === 'player')!;
    setVisibility(after, 'player', fixtureValue(after.units[aiUnitId]).position, 'fog');
    fixtureValue(ownedOpponentAI(after).majorCivs[aiId]).primaryPlan = makePlan(aiId, aiUnitId, {
      kind: 'city', id: playerCity.id, lastKnownPosition: playerCity.position,
    }, 'advancing');
    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([]);
  });

  it('includes an exact target only when that target is viewer-safe', () => {
    const { before, after, aiId, aiUnitId } = fixture();
    const unit = after.units[aiUnitId];
    setVisibility(after, 'player', fixtureValue(unit).position, 'visible');
    const targetCity = Object.values(after.cities).find(city => city.owner === aiId)!;
    setVisibility(after, 'player', targetCity.position, 'visible');
    fixtureValue(ownedOpponentAI(after).majorCivs[aiId]).primaryPlan = makePlan(aiId, aiUnitId, {
      kind: 'city',
      id: targetCity.id,
      lastKnownPosition: targetCity.position,
    });

    const [warning] = deriveStrategicWarningTransitions(before, after, 'player');

    expect(fixtureValue(warning).targetLabel).toBe(targetCity.name);
    expect(fixtureValue(warning).target).toEqual({
      kind: 'map',
      coord: targetCity.position,
      label: targetCity.name,
    });
  });

  it('uses trusted remembered unit evidence and marks current position uncertain', () => {
    const { before, after, aiId, aiUnitId } = fixture();
    const unit = after.units[aiUnitId];
    setVisibility(after, 'player', fixtureValue(unit).position, 'fog');
    owned(owned(after.civilizations, 'player'), 'visibility').lastSeen = {
      [`${fixtureValue(unit).position.q},${fixtureValue(unit).position.r}`]: {
        coord: fixtureValue(unit).position,
        terrain: fixtureValue(after.map.tiles[`${fixtureValue(unit).position.q},${fixtureValue(unit).position.r}`]).terrain,
        elevation: 'lowland',
        resource: null,
        improvement: 'none',
        improvementTurnsLeft: 0,
        owner: null,
        hasRiver: false,
        wonder: null,
        observedTurn: before.turn,
        source: 'observed',
        units: [{ id: aiUnitId, owner: aiId, type: fixtureValue(unit).type, healthBand: 'healthy' }],
      },
    };
    fixtureValue(ownedOpponentAI(after).majorCivs[aiId]).primaryPlan = makePlan(aiId, aiUnitId, {
      kind: 'city',
      id: 'east',
      lastKnownPosition: { q: 8, r: 4 },
    });

    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([
      expect.objectContaining({ evidence: 'remembered', regionLabel: expect.any(String) }),
    ]);
  });

  it('does not turn a hidden internal plan or another viewer evidence into knowledge', () => {
    const { before, after, aiId, aiUnitId } = fixture();
    const unit = after.units[aiUnitId];
    setVisibility(after, 'player', fixtureValue(unit).position, 'fog');
    setVisibility(after, 'ai-1', fixtureValue(unit).position, 'visible');
    fixtureValue(ownedOpponentAI(after).majorCivs[aiId]).primaryPlan = makePlan(aiId, aiUnitId, {
      kind: 'city',
      id: 'hidden',
      lastKnownPosition: { q: 8, r: 8 },
    });

    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([]);
  });

  it('derives pirate behavior only from the viewer persisted intel snapshot', () => {
    const { before, after } = fixture();
    before.pirates = createEmptyPirateState();
    after.pirates = createEmptyPirateState();
    ownedPirates(after).factions['pirate-1'] = {
      id: 'pirate-1',
      name: 'Secret Richer Name',
      spawnedRound: 1,
      behavior: 'blockading',
      maritimeStage: 2,
      notoriety: 1,
      shipIds: [],
      headquarters: {
        kind: 'coastal-enclave',
        position: { q: 4, r: 4 },
        integrity: 100,
        maxIntegrity: 100,
      },
      tributeByCiv: {},
      demandByCiv: {},
      contract: null,
      intent: null,
      transitionGuards: { emittedEventKeys: [] },
    };
    ownedPirates(before).intelByCiv.player = {
      'pirate-1': {
        factionId: 'pirate-1',
        level: 'sighted',
        discoveredRound: 1,
        lastUpdatedRound: 1,
        knownBehavior: 'patrolling',
      },
    };
    ownedPirates(after).intelByCiv.player = draftOf(fixtureValue(before.pirates.intelByCiv.player));

    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([]);

    fixtureValue(fixtureValue(ownedPirates(after).intelByCiv.player)['pirate-1']).knownBehavior = 'blockading';
    const [warning] = deriveStrategicWarningTransitions(before, after, 'player');
    expect(warning).toMatchObject({
      actorId: 'pirate-1',
      actorName: 'Pirates',
      kind: 'blockade',
      evidence: 'earned-intel',
    });
    expect(fixtureValue(warning).actorName).not.toContain('Secret');
  });

  it('fires a blockade-kind warning when known intel escalates blockading -> besieging (#522)', () => {
    const { before, after } = fixture();
    before.pirates = createEmptyPirateState();
    after.pirates = createEmptyPirateState();
    ownedPirates(after).factions['pirate-1'] = {
      id: 'pirate-1',
      name: 'The Iron Reef',
      spawnedRound: 1,
      behavior: 'besieging',
      maritimeStage: 3,
      notoriety: 9,
      shipIds: [],
      headquarters: {
        kind: 'coastal-enclave',
        position: { q: 4, r: 4 },
        integrity: 100,
        maxIntegrity: 100,
      },
      tributeByCiv: {},
      demandByCiv: {},
      contract: null,
      intent: null,
      transitionGuards: { emittedEventKeys: [] },
    };
    ownedPirates(before).intelByCiv.player = {
      'pirate-1': {
        factionId: 'pirate-1',
        level: 'sighted',
        discoveredRound: 1,
        lastUpdatedRound: 1,
        knownBehavior: 'blockading',
      },
    };
    ownedPirates(after).intelByCiv.player = draftOf(fixtureValue(before.pirates.intelByCiv.player));
    fixtureValue(fixtureValue(ownedPirates(after).intelByCiv.player)['pirate-1']).knownBehavior = 'besieging';

    const [warning] = deriveStrategicWarningTransitions(before, after, 'player');

    // Escalating past blockading still warns (reusing the existing 'blockade' kind and
    // its accurate "review known pirate waters" message) rather than going silent --
    // the dedicated 'siege' pirate notification is the precise alert once HP damage
    // actually starts.
    expect(warning).toMatchObject({ actorId: 'pirate-1', kind: 'blockade', evidence: 'earned-intel' });
  });

  it('requires locally scouted raiders before exposing a barbarian resource warning', () => {
    const { before, after } = fixture();
    const resourceCoord = fixtureValue(after.cities[fixtureValue(after.civilizations.player).cities[0]!]).position;
    fixtureValue(owned(after, 'map').tiles[`${resourceCoord.q},${resourceCoord.r}`]).resource = 'iron';
    setVisibility(after, 'player', resourceCoord, 'visible');
    const raiderId = 'barbarian-raider';
    after.units[raiderId] = {
      id: raiderId,
      type: 'warrior',
      owner: 'barbarian',
      position: { q: resourceCoord.q + 1, r: resourceCoord.r },
      movementPointsLeft: 2,
      health: 100,
      experience: 0,
      hasMoved: false,
      hasActed: false,
      isResting: false,
    };
    setVisibility(after, 'player', after.units[raiderId].position, 'fog');
    const barbarianPlan = makePlan(
      'camp-1',
      raiderId,
      { kind: 'resource', resource: 'iron', position: resourceCoord },
      'advancing',
    );
    barbarianPlan.objective = 'raid';
    ownedOpponentAI(after).barbarianCamps['camp-1'] = barbarianPlan;

    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([]);

    setVisibility(after, 'player', after.units[raiderId].position, 'visible');
    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([
      expect.objectContaining({
        actorId: 'barbarian:camp-1',
        kind: 'raid',
        resource: 'iron',
      }),
    ]);
  });

  it('warns when raiders on an unchanged plan first come into view heading for our land (#1693)', () => {
    // A raid plan warned only when it started or changed phase; raiders that set out unseen and then came into view
    // never warned. They warn the first round they are seen, and not again while they stay in view.
    const { before, after } = fixture();
    const resourceCoord = fixtureValue(after.cities[fixtureValue(after.civilizations.player).cities[0]!]).position;
    fixtureValue(owned(after, 'map').tiles[`${resourceCoord.q},${resourceCoord.r}`]).resource = 'iron';
    fixtureValue(owned(after, 'map').tiles[`${resourceCoord.q},${resourceCoord.r}`]).owner = 'player';
    const raiderId = 'barbarian-raider';
    after.units[raiderId] = {
      id: raiderId, type: 'warrior', owner: 'barbarian', position: { q: resourceCoord.q + 1, r: resourceCoord.r },
      movementPointsLeft: 2, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    };
    const plan = makePlan('camp-1', raiderId, { kind: 'resource', resource: 'iron', position: resourceCoord }, 'advancing');
    plan.objective = 'raid';
    ownedOpponentAI(after).barbarianCamps['camp-1'] = plan;
    setVisibility(after, 'player', after.units[raiderId].position, 'fog');
    // The plan already existed, unseen, last round.
    const unseen = workingStateOf(after);
    unseen.turn = before.turn;

    const seen = workingStateOf(after);
    seen.turn = after.turn;
    setVisibility(seen, 'player', fixtureValue(seen.units[raiderId]).position, 'visible');
    expect(deriveStrategicWarningTransitions(unseen, seen, 'player')).toEqual([
      expect.objectContaining({ actorId: 'barbarian:camp-1', kind: 'raid', resource: 'iron' }),
    ]);

    const stillSeen = workingStateOf(seen);
    stillSeen.turn += 1;
    expect(deriveStrategicWarningTransitions(seen, stillSeen, 'player')).toEqual([]);
  });

  it('emits available-to-denied and denied-to-restored resource transitions exactly once', () => {
    const { before, after } = fixture();
    const city = Object.values(after.cities).find(candidate => candidate.owner === 'player')!;
    const coord = city.ownedTiles[0]!;
    const key = `${coord.q},${coord.r}`;
    for (const state of [before, after]) {
      owned(state, 'map').tiles[key] = {
        ...draftOf(fixtureValue(state.map.tiles[key])),
        resource: 'iron',
        improvement: 'mine',
        improvementTurnsLeft: 0,
        owner: 'player',
      };
      owned(owned(state.civilizations, 'player'), 'techState').completed.push('bronze-working');
    }
    after.units.raider = {
      id: 'raider',
      type: 'warrior',
      owner: 'barbarian',
      position: coord,
      movementPointsLeft: 0,
      health: 100,
      experience: 0,
      hasMoved: true,
      hasActed: false,
      isResting: false,
    };

    const denied = deriveStrategicWarningTransitions(before, after, 'player');
    expect(denied).toEqual([
      expect.objectContaining({
        kind: 'resource-denied',
        resource: 'iron',
        target: { kind: 'map', coord, label: expect.any(String) },
      }),
    ]);
    expect(deriveStrategicWarningTransitions(after, after, 'player')).toEqual([]);

    const restored = workingStateOf(after);
    delete restored.units.raider;
    restored.turn++;
    expect(deriveStrategicWarningTransitions(after, restored, 'player')).toEqual([
      expect.objectContaining({ kind: 'resource-restored', resource: 'iron' }),
    ]);
    expect(deriveStrategicWarningTransitions(restored, restored, 'player')).toEqual([]);
  });

  it('ignores non-hostile, transported, and second-occupier resource near misses', () => {
    const { before, after } = fixture();
    const city = Object.values(after.cities).find(candidate => candidate.owner === 'player')!;
    const coord = city.ownedTiles[0]!;
    const key = `${coord.q},${coord.r}`;
    for (const state of [before, after]) {
      owned(state, 'map').tiles[key] = {
        ...draftOf(fixtureValue(state.map.tiles[key])),
        resource: 'iron',
        improvement: 'mine',
        improvementTurnsLeft: 0,
        owner: 'player',
      };
      owned(owned(state.civilizations, 'player'), 'techState').completed.push('bronze-working');
    }
    after.units.cargo = {
      id: 'cargo',
      type: 'warrior',
      owner: 'barbarian',
      transportId: 'transport',
      position: coord,
    } as GameState['units'][string];
    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([]);

    delete after.units.cargo;
    after.units.neutral = {
      id: 'neutral',
      type: 'warrior',
      owner: 'ai-1',
      position: coord,
    } as GameState['units'][string];
    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([]);

    const deniedBefore = structuredClone(before);
    const deniedAfter = workingStateOf(after);
    delete deniedAfter.units.neutral;
    for (const state of [deniedBefore, deniedAfter]) {
      state.units.raider = {
        id: 'raider',
        type: 'warrior',
        owner: 'barbarian',
        position: coord,
      } as GameState['units'][string];
    }
    owned(deniedAfter.units, 'raider').id = 'replacement-raider';
    expect(deriveStrategicWarningTransitions(deniedBefore, deniedAfter, 'player')).toEqual([]);
  });

  it('emits recovery only from an explicit pressure-ledger resolution', () => {
    const { before, after } = fixture();
    fixtureValue(ownedOpponentAI(before).pressureByCiv.player).activeIndependentThreatIds = ['barbarian:camp-1'];
    ownedOpponentAI(after).pressureByCiv.player = {
      ...fixtureValue(after.opponentAI!.pressureByCiv.player),
      activeIndependentThreatIds: [],
      lastResolvedThreatTurn: after.turn,
      recoveryUntilTurn: after.turn + 2,
    };

    expect(deriveStrategicWarningTransitions(before, after, 'player'))
      .toEqual([expect.objectContaining({ kind: 'recovery' })]);
  });

  it('applies dedup ledger updates immutably and emits at most one audio request per viewer round', () => {
    const { before, after, aiId, aiUnitId } = fixture();
    setVisibility(after, 'player', fixtureValue(after.units[aiUnitId]).position, 'visible');
    fixtureValue(ownedOpponentAI(after).majorCivs[aiId]).primaryPlan = makePlan(aiId, aiUnitId, {
      kind: 'city',
      id: 'border',
      lastKnownPosition: { q: 4, r: 4 },
    });
    const snapshot = structuredClone(after);
    const bus = new EventBus();
    const warnings: unknown[] = [];
    bus.on('ai:strategic-warning', warning => warnings.push(warning));

    const applied = published(bus, applyStrategicWarningTransitions(before, after));

    expect(warnings).toHaveLength(1);
    expect(warnings.filter((warning: any) => warning.playAudio)).toHaveLength(1);
    expect(Object.keys(fixtureValue(applied.opponentAI!.pressureByCiv.player).lastWarningTurnByKey))
      .toHaveLength(1);
    expect(after).toEqual(snapshot);
    expect(deriveStrategicWarningTransitions(before, applied, 'player')).toEqual([]);
  });

  // #1090: barbarian archetype (#1089) and strategic posture (#1086) differentiation.
  function findCampIdForArchetype(state: GameState, archetype: BarbarianArchetype): string {
    for (let i = 0; i < 50; i++) {
      const candidate = `posture-camp-${i}`;
      if (resolveBarbarianArchetype(state, candidate) === archetype) return candidate;
    }
    throw new Error(`no camp id resolved to ${archetype} within search bound`);
  }

  it('#1090: a raid warning names the actual archetype, differing per camp', () => {
    const { before, after } = fixture();
    const raiderCampId = findCampIdForArchetype(after, 'raider');
    const predatorCampId = findCampIdForArchetype(after, 'predator');
    const raiderId = 'archetype-raider-unit';
    const predatorId = 'archetype-predator-unit';
    const targetCoord = fixtureValue(after.cities[fixtureValue(after.civilizations.player).cities[0]!]).position;
    for (const [unitId, campId] of [[raiderId, raiderCampId], [predatorId, predatorCampId]] as const) {
      after.units[unitId] = {
        id: unitId, type: 'warrior', owner: 'barbarian', position: targetCoord,
        movementPointsLeft: 2, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      };
      setVisibility(after, 'player', targetCoord, 'visible');
      const plan = makePlan(campId, unitId, { kind: 'unit', id: 'x', lastKnownPosition: targetCoord }, 'advancing');
      plan.objective = 'raid';
      ownedOpponentAI(after).barbarianCamps[campId] = plan;
    }

    const warnings = deriveStrategicWarningTransitions(before, after, 'player');
    const raiderWarning = warnings.find(w => w.actorId === `barbarian:${raiderCampId}`);
    const predatorWarning = warnings.find(w => w.actorId === `barbarian:${predatorCampId}`);
    expect(raiderWarning?.actorName).toBe('Raiders');
    expect(predatorWarning?.actorName).toBe('Predators');
    expect(raiderWarning?.actorName).not.toBe(predatorWarning?.actorName);
  });

  it('#1090: a Warlord camp mobilizing (not yet raiding) surfaces as kind:mobilizing, not kind:raid', () => {
    const { before, after } = fixture();
    const warlordCampId = findCampIdForArchetype(after, 'warlord');
    const unitId = 'archetype-warlord-unit';
    const targetCoord = fixtureValue(after.cities[fixtureValue(after.civilizations.player).cities[0]!]).position;
    after.units[unitId] = {
      id: unitId, type: 'warrior', owner: 'barbarian', position: targetCoord,
      movementPointsLeft: 2, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    };
    setVisibility(after, 'player', targetCoord, 'visible');
    const plan = makePlan(warlordCampId, unitId, { kind: 'city', id: 'town', lastKnownPosition: targetCoord }, 'mobilizing');
    plan.objective = 'raid'; // #1089: Warlord's mobilizing plan keeps objective 'raid'
    ownedOpponentAI(after).barbarianCamps[warlordCampId] = plan;

    const warnings = deriveStrategicWarningTransitions(before, after, 'player');
    expect(warnings).toEqual([
      expect.objectContaining({ actorId: `barbarian:${warlordCampId}`, actorName: 'Warlords', kind: 'mobilizing' }),
    ]);
  });

  it('#1090 differential privacy: an unseen camp\'s archetype identity never reaches the viewer, but the same camp seen legitimately does', () => {
    const { before, after } = fixture();
    const predatorCampId = findCampIdForArchetype(after, 'predator');
    const unitId = 'archetype-hidden-unit';
    // A distant, deliberately fogged tile -- not the player's own city, which is always
    // visible and would make this negative case vacuous.
    const targetCoord = { q: 25, r: 25 };
    after.units[unitId] = {
      id: unitId, type: 'warrior', owner: 'barbarian', position: targetCoord,
      movementPointsLeft: 2, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    };
    const plan = makePlan(predatorCampId, unitId, { kind: 'unit', id: 'x', lastKnownPosition: targetCoord }, 'advancing');
    plan.objective = 'raid';
    ownedOpponentAI(after).barbarianCamps[predatorCampId] = plan;
    setVisibility(after, 'player', targetCoord, 'fog');
    // The authoritative world has a real, differentiable archetype threat, but the viewer has
    // neither visible nor remembered evidence of it.
    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([]);

    // Positive control: the SAME camp/plan, but the viewer has legitimately scouted it.
    const seenAfter = structuredClone(after);
    setVisibility(seenAfter, 'player', targetCoord, 'visible');
    const seenWarnings = deriveStrategicWarningTransitions(before, seenAfter, 'player');
    expect(seenWarnings).toEqual([
      expect.objectContaining({ actorId: `barbarian:${predatorCampId}`, actorName: 'Predators' }),
    ]);
  });

  it('#1090: a major civ entering dominate posture surfaces a posture-shift warning when the viewer has met them', () => {
    const { before, after, aiId } = fixture();
    owned(before.civilizations, 'player').knownCivilizations = [aiId];
    owned(before.civilizations, aiId).knownCivilizations = ['player'];
    owned(after.civilizations, 'player').knownCivilizations = [aiId];
    owned(after.civilizations, aiId).knownCivilizations = ['player'];
    ownedOpponentAI(after).nationalIntentByCiv[aiId] = {
      current: 'dominate', previous: 'expand', selectedTurn: after.turn, reconsiderAfterTurn: after.turn + 15,
      shockActive: false, shockFreeStreak: 0, reasonCodes: ['intent-domination-pursuit'],
    };

    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([
      expect.objectContaining({ actorId: aiId, kind: 'posture-shift', posture: 'dominate', evidence: 'earned-intel' }),
    ]);
  });

  it('#1090: an unmet civ\'s dominate posture produces no warning at all (structural contact gate, not cosmetic)', () => {
    const { before, after, aiId } = fixture();
    // Deliberately no knownCivilizations / contact evidence set up for either side.
    ownedOpponentAI(after).nationalIntentByCiv[aiId] = {
      current: 'dominate', previous: 'expand', selectedTurn: after.turn, reconsiderAfterTurn: after.turn + 15,
      shockActive: false, shockFreeStreak: 0, reasonCodes: [],
    };

    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([]);
  });

  it('#1090: an unchanged posture (still dominate) does not re-fire', () => {
    const { before, after, aiId } = fixture();
    owned(before.civilizations, 'player').knownCivilizations = [aiId];
    owned(before.civilizations, aiId).knownCivilizations = ['player'];
    owned(after.civilizations, 'player').knownCivilizations = [aiId];
    owned(after.civilizations, aiId).knownCivilizations = ['player'];
    const intentState = {
      current: 'dominate' as const, previous: 'expand' as const, selectedTurn: before.turn, reconsiderAfterTurn: before.turn + 15,
      shockActive: false, shockFreeStreak: 0, reasonCodes: [],
    };
    ownedOpponentAI(before).nationalIntentByCiv[aiId] = intentState;
    ownedOpponentAI(after).nationalIntentByCiv[aiId] = intentState;

    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([]);
  });

  it('announces a dominate posture taken before contact once the viewer meets the civ (#1693)', () => {
    const { before, after, aiId } = fixture();
    const intentState = {
      current: 'dominate' as const, previous: 'expand' as const, selectedTurn: before.turn, reconsiderAfterTurn: before.turn + 15,
      shockActive: false, shockFreeStreak: 0, reasonCodes: [],
    };
    // Already dominating last round, but the viewer had not met it.
    ownedOpponentAI(before).nationalIntentByCiv[aiId] = intentState;
    ownedOpponentAI(after).nationalIntentByCiv[aiId] = intentState;
    owned(after.civilizations, 'player').knownCivilizations = [aiId];
    owned(after.civilizations, aiId).knownCivilizations = ['player'];

    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([
      expect.objectContaining({ actorId: aiId, kind: 'posture-shift', posture: 'dominate' }),
    ]);
  });

  it('#1090: expand/develop transitions never surface a posture-shift warning (spam guard)', () => {
    const { before, after, aiId } = fixture();
    owned(before.civilizations, 'player').knownCivilizations = [aiId];
    owned(before.civilizations, aiId).knownCivilizations = ['player'];
    owned(after.civilizations, 'player').knownCivilizations = [aiId];
    owned(after.civilizations, aiId).knownCivilizations = ['player'];
    ownedOpponentAI(before).nationalIntentByCiv[aiId] = {
      current: 'develop', previous: null, selectedTurn: before.turn, reconsiderAfterTurn: before.turn + 15,
      shockActive: false, shockFreeStreak: 0, reasonCodes: [],
    };
    ownedOpponentAI(after).nationalIntentByCiv[aiId] = {
      current: 'expand', previous: 'develop', selectedTurn: after.turn, reconsiderAfterTurn: after.turn + 15,
      shockActive: false, shockFreeStreak: 0, reasonCodes: [],
    };

    expect(deriveStrategicWarningTransitions(before, after, 'player')).toEqual([]);
  });

  it('#1090 differential privacy: an unmet civ\'s hidden posture change does not alter the viewer-facing warning set, while an identical CHANGE for a met civ does', () => {
    const { before, after, aiId } = fixture();
    // No contact set up -- the authoritative world differs (posture flips to dominate) but
    // the viewer's earned knowledge does not (still unmet).
    const hiddenAfter = structuredClone(after);
    ownedOpponentAI(hiddenAfter).nationalIntentByCiv[aiId] = {
      current: 'dominate', previous: 'expand', selectedTurn: hiddenAfter.turn, reconsiderAfterTurn: hiddenAfter.turn + 15,
      shockActive: false, shockFreeStreak: 0, reasonCodes: [],
    };
    const baseline = deriveStrategicWarningTransitions(before, after, 'player');
    const withHiddenChange = deriveStrategicWarningTransitions(before, hiddenAfter, 'player');
    expect(withHiddenChange).toEqual(baseline); // byte-identical -- the hidden change is invisible

    // Positive control: the SAME change, but the viewer has legitimately met the civ.
    const metBefore = structuredClone(before);
    const metAfter = structuredClone(hiddenAfter);
    owned(metBefore.civilizations, 'player').knownCivilizations = [aiId];
    owned(metBefore.civilizations, aiId).knownCivilizations = ['player'];
    owned(metAfter.civilizations, 'player').knownCivilizations = [aiId];
    owned(metAfter.civilizations, aiId).knownCivilizations = ['player'];
    const withMetChange = deriveStrategicWarningTransitions(metBefore, metAfter, 'player');
    expect(withMetChange).not.toEqual(baseline);
    expect(withMetChange).toEqual([
      expect.objectContaining({ actorId: aiId, kind: 'posture-shift', posture: 'dominate' }),
    ]);
  });
});

// #1002 — the shared viewer-safety harness over the LIVE presentation (copy, type, map-focus
// target, audio flag), not just the derived DTO: a hidden fact must not reach any of them.
describe('#1002 strategic warnings through the shared viewer-safety harness', () => {
  interface RoundWorld { before: WorkingState; after: WorkingState }
  const presentedWarnings: ViewerSurface<RoundWorld, unknown[]> = {
    name: 'strategic warnings (presented)',
    project: ({ before, after }, viewerId) => deriveStrategicWarningTransitions(before, after, viewerId)
      .map(warning => ({ ...presentStrategicWarning(warning), playAudio: warning.playAudio })),
  };

  function roundWorld(): RoundWorld {
    const before = createTwoViewerWorld('viewer-safety-strategic');
    const after = workingStateOf(before);
    after.turn = before.turn + 1;
    return { before, after };
  }

  function assignPlan(after: WorkingState, id: string, barbarian = false): void {
    const targetUnit = after.units[fixtureValue(fixtureValue(after.civilizations[HUMAN_A]).units[0])];
    const target = { kind: 'unit' as const, id: fixtureValue(targetUnit).id, lastKnownPosition: fixtureValue(targetUnit).position };
    if (barbarian) {
      ownedOpponentAI(after).barbarianCamps.camp = makePlan('camp', id, target);
    } else {
      ownedOpponentAI(after).majorCivs[AI_A] = { ...createEmptyMajorCivPlanPortfolio(), primaryPlan: makePlan(AI_A, id, target) };
    }
  }

  it.each(['submarine', 'forest'] as const)('only the seat detecting the %s unit sees mobilization', kind => {
    const world = roundWorld();
    const { after } = world;
    const unit = ownedFirst(after.units, u => u.owner === AI_A && u.type !== 'settler');
    unit.type = kind === 'forest' ? 'swordsman' : 'submarine';
    owned(after.civilizations, AI_A).civType = 'lothlorien';
    fixtureValue(owned(after, 'map').tiles[hexKey(unit.position)]).terrain = kind === 'forest' ? 'forest' : 'ocean';
    const observer = ownedFirst(after.units, u => u.owner === HUMAN_B && u.type !== 'settler');
    observer.type = kind === 'forest' ? 'scout' : 'destroyer';
    observer.position = { q: unit.position.q + 1, r: unit.position.r };
    for (const viewer of [HUMAN_A, HUMAN_B]) setVisibility(after, viewer, unit.position, 'visible');
    expect(isUnitConcealedFrom(after, unit, HUMAN_A)).toBe(true);
    expect(isUnitConcealedFrom(after, unit, HUMAN_B)).toBe(false);
    expectHotSeatDifferential(presentedWarnings, {
      world, viewers: [HUMAN_A, HUMAN_B], knownOnlyTo: HUMAN_B,
      mutation: { label: 'the detected unit mobilizes', apply: w => assignPlan(w.after, unit.id) },
    });

    assignPlan(after, unit.id);
    const bus = new EventBus();
    const toasts: string[] = [];
    const delivery = createNotificationDelivery({
      getState: () => after, recordBookkeeping: next => Object.assign(after, next),
      isSuppressed: () => false, toast: message => toasts.push(message),
    });
    bus.on('ai:strategic-warning', event => routeStrategicWarning(event, delivery.deliver));
    published(bus, applyStrategicWarningTransitions(world.before, after));
    // The handoff queue lives in the state the delivery recorded, not in the round's result (#1996).
    expect(toasts).toEqual([]);
    expect(generateSummary(after, HUMAN_A).events).toEqual([]);
    expect(generateSummary(after, HUMAN_B).events).toEqual([expect.objectContaining({
      message: expect.stringContaining(fixtureValue(after.civilizations[AI_A]).name),
    })]);
  });

  it('cannot infer mobilization from the cargo of a visible ship', () => {
    const world = roundWorld();
    const unit = ownedFirst(world.after.units, u => u.owner === AI_A && u.type !== 'settler');
    unit.type = 'infantry';
    const ship = { ...unit, id: 'transport', type: 'transport' as const, cargoUnitIds: [unit.id] };
    fixtureValue(owned(world.after, 'map').tiles[hexKey(ship.position)]).terrain = 'coast';
    world.after.units[ship.id] = ship;
    owned(world.after.civilizations, AI_A).units.push(ship.id);
    unit.transportId = ship.id;
    setVisibility(world.after, HUMAN_A, ship.position, 'visible');
    expectViewerSafety(presentedWarnings, {
      world, viewerId: HUMAN_A,
      hidden: [{ label: 'the embarked unit mobilizes', apply: w => assignPlan(w.after, unit.id) }],
      earned: [{ label: 'the visible ship mobilizes', apply: w => assignPlan(w.after, ship.id) }],
    });
  });

  it.each([false, true])('only fresh fogged sightings support plan warnings (barbarian %s)', barbarian => {
    const world = roundWorld();
    const { after } = world;
    world.before.turn = 9;
    after.turn = 10;
    const unit = ownedFirst(after.units, u => u.owner === AI_A && u.type !== 'settler');
    if (barbarian) unit.owner = 'barbarian';
    setVisibility(after, HUMAN_A, fixtureValue(after.units[fixtureValue(fixtureValue(after.civilizations[HUMAN_A]).units[0])]).position, 'visible');
    const key = hexKey(unit.position);
    setVisibility(after, HUMAN_A, unit.position, 'visible');
    const sighting = createLastSeenTilePresentation(after, HUMAN_A, fixtureValue(after.map.tiles[key]));
    expect(sighting.units?.map(u => u.id)).toContain(unit.id);
    setVisibility(after, HUMAN_A, unit.position, 'fog');
    owned(owned(after.civilizations, HUMAN_A), 'visibility').lastSeen = { [key]: { ...draftOf(sighting), observedTurn: 4 } };
    expectViewerSafety(presentedWarnings, {
      world, viewerId: HUMAN_A,
      hidden: [{ label: 'a unit last seen six turns ago mobilizes', apply: w => assignPlan(w.after, unit.id, barbarian) }],
      earned: [{ label: 'the same unit was scouted five turns ago', apply: w => {
        owned(fixtureValue(w.after.civilizations[HUMAN_A]).visibility.lastSeen, key).observedTurn = 5;
        assignPlan(w.after, unit.id, barbarian);
      } }],
    });
  });

  it('an unmet civ\'s posture, its treaties with third parties, and an anonymised count never reach the viewer', () => {
    expectViewerSafety(presentedWarnings, {
      world: roundWorld(),
      viewerId: HUMAN_A,
      hidden: [
        { label: `unmet ${AI_B} turns to open conquest`, apply: w => setNationalIntent(w.after, AI_B, 'dominate') },
        { label: `unmet ${AI_B} recovers from a setback`, apply: w => setNationalIntent(w.after, AI_B, 'recover') },
        {
          label: `unmet ${AI_B} signs an alliance with ${AI_A} (the #435 treaty shape) and turns to conquest`,
          apply: w => {
            signTreatyForTest(w.after, AI_A, AI_B, 'alliance');
            setNationalIntent(w.after, AI_B, 'dominate');
          },
        },
      ],
      earned: [{
        label: `${HUMAN_A} has met ${AI_B}, who turns to open conquest`,
        apply: w => {
          makeMet(w.before, HUMAN_A, AI_B);
          makeMet(w.after, HUMAN_A, AI_B);
          setNationalIntent(w.after, AI_B, 'dominate');
        },
      }],
    });
  });

  it('hot seat: one world, a posture shift only Bob has earned reaches Bob and never Alice', () => {
    const world = roundWorld();
    // Asymmetric knowledge on ONE shared world: Alice knows AI_A, Bob knows AI_B.
    for (const state of [world.before, world.after]) {
      makeMet(state, HUMAN_A, AI_A);
      makeMet(state, HUMAN_B, AI_B);
    }
    expectHotSeatDifferential(presentedWarnings, {
      world,
      viewers: [HUMAN_A, HUMAN_B],
      knownOnlyTo: HUMAN_B,
      mutation: { label: `${AI_B} turns to open conquest`, apply: w => setNationalIntent(w.after, AI_B, 'dominate') },
    });
    expectHotSeatDifferential(presentedWarnings, {
      world,
      viewers: [HUMAN_A, HUMAN_B],
      knownOnlyTo: HUMAN_A,
      mutation: { label: `${AI_A} turns to open conquest`, apply: w => setNationalIntent(w.after, AI_A, 'dominate') },
    });
  });
});
