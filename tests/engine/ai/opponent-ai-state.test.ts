import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { draftOf, type Draft } from '@/kernel/immutability';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { createEmptyMajorCivPlanPortfolio, createEmptyOpponentAIState } from '@/domain/civs/empty-opponent-ai-state.catalog';
import { normalizeOpponentAIState } from '@/engine/ai/opponent-ai-state';
import type { AIStrategicPlan, GameState, NationalIntentState } from '@/core/types';
import { owned, ownedOpponentAI } from '../../helpers/owned-state';
import type { AIStrategicPlanDetails, AITarget } from '@/core/types/ai';
import { aimAt, type PlanOverrides } from '../../helpers/ai-plan-fixture';

const FOREIGN_CITY: AITarget = { kind: 'city', id: 'foreign-city', lastKnownPosition: { q: 8, r: 4 } };

function makePlan(overrides: PlanOverrides<Draft<AIStrategicPlanDetails>> = {}): Draft<AIStrategicPlan> {
  const { objective, target = FOREIGN_CITY, ...details } = overrides;
  return {
    id: 'ai-plan:ai-1:capture:city:foreign-city:1',
    actorId: 'ai-1',
    ...draftOf(aimAt(target, objective)),
    theaterId: 'region:8:4',
    phase: 'mobilizing',
    reasonCodes: ['nearby-opportunity'],
    commitment: 0.5,
    createdTurn: 1,
    reconsiderAfterTurn: 3,
    expiresAfterTurn: 8,
    lastProgressTurn: 1,
    requiredRoles: { capture: 1 },
    assignedUnitIds: [],
    ...details,
  };
}

function makeState(): WorkingState {
  const state = createNewGame({
    civType: 'rome',
    mapSize: 'small',
    opponentCount: 1,
    gameTitle: 'Normalization',
    seed: 'opponent-ai-normalization',
  });
  const aiUnitIds = fixtureValue(state.civilizations['ai-1']).units;
  state.opponentAI = createEmptyOpponentAIState();
  ownedOpponentAI(state).majorCivs['ai-1'] = {
    primaryPlan: makePlan({ assignedUnitIds: [aiUnitIds[0]!, 'missing', fixtureValue(state.civilizations.player).units[0]!] }),
    defensePlansByCityId: {},
    upgradeRoutesByUnitId: {
      [aiUnitIds[1]!]: { cityId: 'missing-city', createdTurn: 1 },
      missing: { cityId: 'missing-city', createdTurn: 1 },
    },
    modernizationDemand: 0,
    researchTargetTechId: null,
    lastPlannedTurn: 1,
    lastExecutedTurn: 0,
  };
  return state;
}

describe('opponent AI state normalization', () => {
  it('creates a serializable empty versioned state', () => {
    expect(createEmptyOpponentAIState()).toEqual({
      version: 1,
      migrationGraceRoundsRemaining: 0,
      majorCivs: {},
      barbarianCamps: {},
      barbarianHomeCampByUnitId: {},
      minorCivs: {},
      pressureByCiv: {},
      nationalIntentByCiv: {},
      lastPlannedRound: null,
      lastProcessedRound: null,
      lastFinalizedRound: null,
    });
  });

  it('creates compact portfolio state without transient planner data', () => {
    const portfolio = createEmptyMajorCivPlanPortfolio();

    expect(portfolio).toEqual({
      primaryPlan: null,
      defensePlansByCityId: {},
      upgradeRoutesByUnitId: {},
      modernizationDemand: 0,
      researchTargetTechId: null,
      lastPlannedTurn: -1,
      lastExecutedTurn: -1,
    });
    expect((portfolio as typeof portfolio & { traces?: unknown }).traces).toBeUndefined();
  });

  it('removes dead or wrong-owner assignments without mutating the loaded object', () => {
    const legacy = makeState();
    const snapshot = structuredClone(legacy);

    const normalized = normalizeOpponentAIState(legacy);

    expect(fixtureValue(normalized.opponentAI!.majorCivs['ai-1']).primaryPlan!.assignedUnitIds)
      .toEqual([fixtureValue(legacy.civilizations['ai-1']).units[0]]);
    expect(fixtureValue(normalized.opponentAI!.majorCivs['ai-1']).upgradeRoutesByUnitId).toEqual({});
    expect(legacy).toEqual(snapshot);
    expect(normalizeOpponentAIState(normalized)).toEqual(normalized);
  });

  it('keeps a remembered foreign target when the live city is absent', () => {
    const state = makeState();

    const normalized = normalizeOpponentAIState(state);

    expect(fixtureValue(normalized.opponentAI!.majorCivs['ai-1']).primaryPlan?.target)
      .toEqual(expect.objectContaining({ kind: 'city', id: 'foreign-city' }));
  });

  it('removes stale barbarian home mappings and eliminated actor portfolios', () => {
    const state = makeState();
    const aiUnitId = fixtureValue(state.civilizations['ai-1']).units[0]!;
    ownedOpponentAI(state).barbarianHomeCampByUnitId = {
      missing: 'missing-camp',
      [aiUnitId]: 'missing-camp',
    };
    owned(state.civilizations, 'ai-1').isEliminated = true;

    const normalized = normalizeOpponentAIState(state);

    expect(normalized.opponentAI!.barbarianHomeCampByUnitId).toEqual({});
    expect(normalized.opponentAI!.majorCivs['ai-1']).toBeUndefined();
  });

  it('preserves live barbarian assignments owned through a camp mapping', () => {
    const state = makeState();
    const unitId = fixtureValue(state.civilizations.player).units[0]!;
    owned(state.units, unitId).owner = 'barbarian';
    state.barbarianCamps['camp-purposeful'] = {
      id: 'camp-purposeful',
      position: fixtureValue(state.units[unitId]).position,
      strength: 5,
      spawnCooldown: 3,
    };
    ownedOpponentAI(state).barbarianHomeCampByUnitId[unitId] = 'camp-purposeful';
    ownedOpponentAI(state).barbarianCamps['camp-purposeful'] = makePlan({
      id: 'barbarian-plan:camp-purposeful',
      actorId: 'camp-purposeful',
      objective: 'raid',
      target: {
        kind: 'resource',
        resource: 'iron',
        position: { q: 3, r: 3 },
      },
      assignedUnitIds: [unitId],
    });

    const normalized = normalizeOpponentAIState(state);

    expect(fixtureValue(normalized.opponentAI!.barbarianCamps['camp-purposeful']).assignedUnitIds)
      .toEqual([unitId]);
  });

  it('rebuilds unknown versions while retaining the campaign challenge', () => {
    const state = makeState();
    state.opponentChallenge = 'explorer';
    state.opponentAI = { ...state.opponentAI!, version: 999 as 1 };

    const normalized = normalizeOpponentAIState(state);

    expect(normalized.opponentChallenge).toBe('explorer');
    const empty = normalizeOpponentAIState({ ...state, opponentAI: createEmptyOpponentAIState() });
    expect(normalized.opponentAI).toEqual(empty.opponentAI);
    expect(normalized.opponentAI!.pressureByCiv.player).toBeDefined();
    expect(normalizeOpponentAIState(normalized).opponentAI).toEqual(normalized.opponentAI);
  });

  it('fills living human pressure on the first load without opponent AI (#1986)', () => {
    const state = makeState();
    delete state.opponentAI;
    const first = normalizeOpponentAIState(state);
    expect(first.opponentAI!.pressureByCiv.player).toBeDefined();
    expect(normalizeOpponentAIState(first).opponentAI).toEqual(first.opponentAI);
  });

  it('rejects malformed plan enums and unsafe upgrade-route records', () => {
    const state = makeState();
    fixtureValue(ownedOpponentAI(state).majorCivs['ai-1']).primaryPlan = {
      ...makePlan(),
      objective: 'teleport',
    } as unknown as Draft<AIStrategicPlan>;
    (fixtureValue(state.opponentAI!.majorCivs['ai-1']).upgradeRoutesByUnitId as Record<string, unknown>)
      .broken = null;
    ownedOpponentAI(state).migrationGraceRoundsRemaining = 999;

    expect(() => normalizeOpponentAIState(state)).not.toThrow();
    const normalized = normalizeOpponentAIState(state);
    expect(fixtureValue(normalized.opponentAI!.majorCivs['ai-1']).primaryPlan).toBeNull();
    expect(fixtureValue(normalized.opponentAI!.majorCivs['ai-1']).upgradeRoutesByUnitId).toEqual({});
    expect(normalized.opponentAI!.migrationGraceRoundsRemaining).toBe(2);
  });

  it('normalizes persisted portfolio turn markers while preserving the never-run sentinel', () => {
    const state = makeState();
    fixtureValue(ownedOpponentAI(state).majorCivs['ai-1']).lastPlannedTurn = -4.8;
    fixtureValue(ownedOpponentAI(state).majorCivs['ai-1']).lastExecutedTurn = 7.9;

    const portfolio = normalizeOpponentAIState(state).opponentAI!.majorCivs['ai-1'];

    expect(fixtureValue(portfolio).lastPlannedTurn).toBe(-1);
    expect(fixtureValue(portfolio).lastExecutedTurn).toBe(7);
  });

  it('defaults missing saved turn markers to the never-run sentinel', () => {
    const state = makeState();
    const saved = state.opponentAI!.majorCivs['ai-1'] as unknown as Record<string, unknown>;
    delete saved.lastPlannedTurn;
    delete saved.lastExecutedTurn;

    const portfolio = normalizeOpponentAIState(state).opponentAI!.majorCivs['ai-1'];

    expect(fixtureValue(portfolio).lastPlannedTurn).toBe(-1);
    expect(fixtureValue(portfolio).lastExecutedTurn).toBe(-1);
  });

  it('bounds saved role demand and rejects mislabeled defense plans', () => {
    const state = makeState();
    const aiUnitId = fixtureValue(state.civilizations['ai-1']).units[0]!;
    const ownCity = draftOf(fixtureValue(Object.values(state.cities)[0]));
    ownCity.id = 'ai-owned-city';
    ownCity.owner = 'ai-1';
    state.cities[ownCity.id] = ownCity;
    owned(state.civilizations, 'ai-1').cities.push(ownCity.id);
    fixtureValue(ownedOpponentAI(state).majorCivs['ai-1']).primaryPlan = makePlan({
      requiredRoles: { frontline: Number.MAX_SAFE_INTEGER },
      assignedUnitIds: [aiUnitId, 7 as unknown as string],
    });
    // A save can hold what the type cannot: a capture in a defense slot.
    fixtureValue(ownedOpponentAI(state).majorCivs['ai-1']).defensePlansByCityId[fixtureValue(ownCity).id] = makePlan({
      objective: 'capture',
      target: {
        kind: 'city',
        id: fixtureValue(ownCity).id,
        lastKnownPosition: fixtureValue(ownCity).position,
      },
    }) as unknown as Draft<AIStrategicPlan<'defend'>>;

    const portfolio = normalizeOpponentAIState(state).opponentAI!.majorCivs['ai-1'];

    expect(fixtureValue(portfolio).primaryPlan?.requiredRoles.frontline).toBeLessThanOrEqual(32);
    expect(fixtureValue(portfolio).primaryPlan?.assignedUnitIds).toEqual([aiUnitId]);
    expect(fixtureValue(portfolio).defensePlansByCityId).toEqual({});
  });

  it('drops a loaded plan whose objective cannot aim at its target, and keeps the pair that can (#2299)', () => {
    const loaded = (objective: string, target: AITarget) => {
      const state = makeState();
      fixtureValue(ownedOpponentAI(state).majorCivs['ai-1']).primaryPlan = {
        ...makePlan(), objective, target,
      } as unknown as Draft<AIStrategicPlan>;
      return fixtureValue(normalizeOpponentAIState(state).opponentAI!.majorCivs['ai-1']).primaryPlan;
    };
    const region: AITarget = { kind: 'region', id: 'settle:1,1', anchor: { q: 1, r: 1 } };

    expect(loaded('capture', region)).toBeNull();
    expect(loaded('expand', FOREIGN_CITY)).toBeNull();
    // An inherited name of the lookup table is not an objective.
    expect(loaded('toString', region)).toBeNull();
    expect(loaded('expand', region)).toMatchObject({ objective: 'expand', target: region });
    expect(loaded('capture', FOREIGN_CITY)).toMatchObject({ objective: 'capture', target: FOREIGN_CITY });
  });

  it('preserves valid optional support demand but treats legacy or malformed support data as empty', () => {
    const valid = makeState();
    fixtureValue(ownedOpponentAI(valid).majorCivs['ai-1']).primaryPlan = makePlan({
      supportRoles: { siege: 1 },
    });
    expect(fixtureValue(normalizeOpponentAIState(valid).opponentAI!.majorCivs['ai-1']).primaryPlan?.supportRoles)
      .toEqual({ siege: 1 });

    const legacy = makeState();
    const malformed = makeState();
    fixtureValue(ownedOpponentAI(malformed).majorCivs['ai-1']).primaryPlan = makePlan({
      supportRoles: {
        siege: -1,
        capture: Number.POSITIVE_INFINITY,
        nonsense: 3,
      } as unknown as AIStrategicPlan['supportRoles'],
    });

    expect(fixtureValue(normalizeOpponentAIState(legacy).opponentAI!.majorCivs['ai-1']).primaryPlan?.supportRoles)
      .toBeUndefined();
    expect(fixtureValue(normalizeOpponentAIState(malformed).opponentAI!.majorCivs['ai-1']).primaryPlan?.supportRoles)
      .toBeUndefined();
  });

  it('strips transient and unknown fields from normalized saved plans', () => {
    const state = makeState();
    const savedPlan = fixtureValue(state.opponentAI!.majorCivs['ai-1']).primaryPlan as
      AIStrategicPlan & { traces?: unknown; cachedPath?: unknown };
    savedPlan.traces = [{ selectedId: 'private-debug-data' }];
    savedPlan.cachedPath = [{ q: 1, r: 1 }];

    const plan = fixtureValue(normalizeOpponentAIState(state).opponentAI!.majorCivs['ai-1']).primaryPlan as
      AIStrategicPlan & { traces?: unknown; cachedPath?: unknown };

    expect(plan.traces).toBeUndefined();
    expect(plan.cachedPath).toBeUndefined();
  });

  it('normalizes living-human ledger owners while preserving valid threat IDs for resolution', () => {
    const state = makeState();
    const player = owned(state.civilizations, 'player');
    state.civilizations['player-2'] = {
      ...structuredClone(fixtureValue(player)),
      id: 'player-2',
      name: 'Second Player',
      cities: [],
      units: [],
    };
    const player2Settler = createUnit('settler', 'player-2', { q: 1, r: 1 }, state.idCounters);
    state.units[player2Settler.id] = player2Settler;
    owned(state.civilizations, 'player-2').units = [player2Settler.id];
    state.civilizations['dead-human'] = {
      ...structuredClone(fixtureValue(player)),
      id: 'dead-human',
      name: 'Dead Player',
      cities: [],
      units: [],
      isEliminated: true,
    };
    state.barbarianCamps.live = {
      id: 'live',
      position: { q: 1, r: 1 },
      strength: 5,
      spawnCooldown: 1,
    };
    ownedOpponentAI(state).pressureByCiv = {
      player: {
        activeIndependentThreatIds: [
          'barbarian:missing',
          'barbarian:live',
          'pirate:missing',
          'beast:missing',
          'major:ai-1',
          'barbarian:live',
        ],
        recoveryUntilTurn: Number.NaN,
        lastResolvedThreatTurn: Number.NaN,
        lastWarningTurnByKey: { valid: 3, invalid: Number.NaN },
        lastStrategicAudioTurn: Number.NaN,
      },
      'dead-human': {
        activeIndependentThreatIds: [],
        recoveryUntilTurn: 0,
        lastResolvedThreatTurn: null,
        lastWarningTurnByKey: {},
        lastStrategicAudioTurn: null,
      },
    };
    const snapshot = structuredClone(state);

    const normalized = normalizeOpponentAIState(state);

    expect(Object.keys(normalized.opponentAI!.pressureByCiv)).toEqual(['player', 'player-2']);
    expect(normalized.opponentAI!.pressureByCiv.player).toEqual({
      activeIndependentThreatIds: [
        'barbarian:live',
        'barbarian:missing',
        'beast:missing',
        'pirate:missing',
      ],
      recoveryUntilTurn: 0,
      lastResolvedThreatTurn: null,
      lastWarningTurnByKey: { valid: 3 },
      lastStrategicAudioTurn: null,
    });
    expect(fixtureValue(normalized.opponentAI!.pressureByCiv['player-2']).activeIndependentThreatIds)
      .toEqual([]);
    expect(state).toEqual(snapshot);
  });

  it('migrates legacy pressureByHuman key on normalize', () => {
    // Deviation from the plan's literal fixture (civilizations: {}): the
    // ledger loop is gated on living-human civ ids (unchanged in this MR —
    // that gating is Task 1.5's eligibility-helper job, not this task's key
    // rename), so a ledger entry for an id with no matching civ can never
    // surface regardless of the legacy-key fallback. Use a real living human
    // so the test actually exercises the `pressureByCiv ?? pressureByHuman`
    // fallback under the gating that exists today. Also uses a valid
    // `barbarian:`-prefixed threat id (the plan's literal 't1' fails
    // isIndependentThreatId's format check and would be filtered regardless
    // of the key migration).
    const opponentAI = { ...createEmptyOpponentAIState() } as any;
    delete opponentAI.pressureByCiv;
    opponentAI.pressureByHuman = { h1: { activeIndependentThreatIds: ['barbarian:t1'], recoveryUntilTurn: 5, lastResolvedThreatTurn: 3, lastWarningTurnByKey: {}, lastStrategicAudioTurn: null } };
    const state = {
      opponentAI,
      civilizations: { h1: { id: 'h1', isHuman: true, isEliminated: false } },
      cities: {},
      units: { settler: { id: 'settler', type: 'settler', owner: 'h1', health: 100 } },
    } as unknown as GameState;
    const normalized = normalizeOpponentAIState(state);
    expect(fixtureValue(normalized.opponentAI!.pressureByCiv.h1).activeIndependentThreatIds).toEqual(['barbarian:t1']);
  });

  it('keeps valid legacy pressure fields and discards array indices as warning keys', () => {
    const state = makeState();
    const ledger = {
      activeIndependentThreatIds: ['barbarian:t1'],
      recoveryUntilTurn: 5,
      lastResolvedThreatTurn: 3,
      lastWarningTurnByKey: [7],
      lastStrategicAudioTurn: null,
    };
    const opponentAI = Object.assign(state.opponentAI!, { pressureByHuman: { player: ledger } });
    expect(opponentAI.pressureByCiv).toEqual({});
    expect(fixtureValue(state.civilizations.player).units.length).toBeGreaterThan(0);

    const normalized = normalizeOpponentAIState(state);

    expect(normalized.opponentAI!.pressureByCiv.player).toEqual({
      ...ledger,
      lastWarningTurnByKey: {},
    });
    expect(opponentAI.pressureByHuman.player.lastWarningTurnByKey).toEqual([7]);
    expect(normalizeOpponentAIState(normalized)).toEqual(normalized);
  });

  describe('#1086 nationalIntentByCiv normalization', () => {
    function validIntentState(): Draft<NationalIntentState> {
      return {
        current: 'expand',
        previous: 'develop',
        selectedTurn: 5,
        reconsiderAfterTurn: 20,
        shockActive: false,
        shockFreeStreak: 0,
        reasonCodes: ['intent-sustained-evidence'],
      };
    }

    it('normalizes a valid entry for a living AI major civ', () => {
      const state = makeState();
      ownedOpponentAI(state).nationalIntentByCiv['ai-1'] = validIntentState();
      const normalized = normalizeOpponentAIState(state);
      expect(normalized.opponentAI!.nationalIntentByCiv['ai-1']).toEqual(validIntentState());
    });

    it('a pre-#1086 save with no nationalIntentByCiv key normalizes to an empty map', () => {
      const state = makeState();
      const { nationalIntentByCiv: _removed, ...withoutIntent } = state.opponentAI!;
      state.opponentAI = withoutIntent as never;
      const normalized = normalizeOpponentAIState(state);
      expect(normalized.opponentAI!.nationalIntentByCiv).toEqual({});
    });

    it('drops a malformed entry (unknown intent, non-finite turn) rather than crashing', () => {
      const state = makeState();
      ownedOpponentAI(state).nationalIntentByCiv['ai-1'] = {
        ...validIntentState(),
        current: 'invalid-intent' as never,
      };
      expect(normalizeOpponentAIState(state).opponentAI!.nationalIntentByCiv['ai-1']).toBeUndefined();

      ownedOpponentAI(state).nationalIntentByCiv['ai-1'] = {
        ...validIntentState(),
        selectedTurn: Number.NaN,
      };
      expect(normalizeOpponentAIState(state).opponentAI!.nationalIntentByCiv['ai-1']).toBeUndefined();
    });

    it('filters unrecognized reason codes but keeps the rest of a valid entry', () => {
      const state = makeState();
      ownedOpponentAI(state).nationalIntentByCiv['ai-1'] = {
        ...validIntentState(),
        reasonCodes: ['intent-sustained-evidence', 'not-a-real-reason'] as never,
      };
      expect(normalizeOpponentAIState(state).opponentAI!.nationalIntentByCiv['ai-1']!.reasonCodes)
        .toEqual(['intent-sustained-evidence']);
    });

    it('never has an entry for a human civ, mirroring majorCivs', () => {
      const state = makeState();
      (state.opponentAI as { nationalIntentByCiv: Record<string, unknown> }).nationalIntentByCiv.player
        = validIntentState();
      const normalized = normalizeOpponentAIState(state);
      expect(normalized.opponentAI!.nationalIntentByCiv.player).toBeUndefined();
    });

    it('scrubs an entry for a civ that no longer exists', () => {
      const state = makeState();
      ownedOpponentAI(state).nationalIntentByCiv['ghost-civ'] = validIntentState();
      const normalized = normalizeOpponentAIState(state);
      expect(normalized.opponentAI!.nationalIntentByCiv['ghost-civ']).toBeUndefined();
    });
  });
});
