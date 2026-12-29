import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import { createEmptyPirateState, type PirateFactionState } from '@/core/pirate-state';
import type { GameState } from '@/core/types';
import { finalizationPhase } from '@/engine/turn/round-phases/finalization';
import { createRoundPhaseContext } from '@/engine/turn/round-phases';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { createUnit } from '@/domain/units/unit-creation.commands';

// #1985: a pirate contract, tribute protection and pressure suppression lapse by turn. The pirate round dropped them
// against the turn it was closing, so one ending as the turn advanced stayed a whole round: hiring that flotilla was
// refused ("already under contract") and the AI still read the old employer's contract, while a reload dropped it.
function withAgreements(seed: string, lapsesAt: (turn: number) => number): GameState {
  const state = createNewGame(undefined, seed, 'small');
  const [employerId, targetId] = Object.keys(state.civilizations).sort();
  const at = lapsesAt(state.turn);
  const sea = Object.values(state.map.tiles).find(tile => tile.terrain === 'ocean' && !Object.values(state.units).some(unit => unit.position.q === tile.coord.q && unit.position.r === tile.coord.r))!;
  state.units.flag = { ...createUnit('pirate_frigate', 'pirate-1', sea.coord, { nextUnitId: 9000, nextCityId: 1, nextCampId: 1, nextQuestId: 1 }), id: 'flag' };
  const faction: PirateFactionState = {
    id: 'pirate-1', name: 'The Red Wake', spawnedRound: 1, behavior: 'raiding', maritimeStage: 5, notoriety: 5,
    shipIds: ['flag'], headquarters: { kind: 'deep-sea-flotilla', flagshipUnitId: 'flag', relocation: { planned: null, lastRelocatedRound: null } },
    tributeByCiv: { [targetId!]: { paidRound: 1, protectedUntilRound: at } },
    demandByCiv: {}, intent: null, transitionGuards: { emittedEventKeys: [] },
    contract: {
      employerId: employerId!, targetId: targetId!, startedRound: 1, expiresAfterRound: at,
      successfulRaidCount: 0, exposed: false, exposureResolvedRaidKeys: [],
    },
  };
  state.pirates = {
    ...createEmptyPirateState(),
    factions: { [faction.id]: faction },
    pressure: { ...createEmptyPirateState().pressure, suppression: [{ regionKey: '3,4', amount: 2, expiresAfterRound: at }] },
  };
  return state;
}

function finalize(state: GameState): GameState {
  return finalizationPhase.run(structuredClone(state), createRoundPhaseContext(state, new EventBus()));
}

describe('pirate agreements lapse as the turn advances (#1985)', () => {
  it('drops an agreement that ends with the new turn, as a reload of that turn does', () => {
    const next = finalize(withAgreements('pirate-lapse-ends', turn => turn + 1));
    const faction = next.pirates!.factions['pirate-1']!;

    expect(faction.contract).toBeNull();
    expect(faction.tributeByCiv).toEqual({});
    expect(next.pirates!.pressure.suppression).toEqual([]);
    const loaded = normalizeLoadedState(JSON.parse(JSON.stringify(next)));
    expect(loaded.pirates!.factions['pirate-1']!.contract).toEqual(faction.contract);
    expect(loaded.pirates!.factions['pirate-1']!.tributeByCiv).toEqual(faction.tributeByCiv);
    expect(loaded.pirates!.pressure.suppression).toEqual(next.pirates!.pressure.suppression);
  });

  it('keeps an agreement still in force in the new turn', () => {
    const state = withAgreements('pirate-lapse-holds', turn => turn + 2);
    const next = finalize(state);
    const faction = next.pirates!.factions['pirate-1']!;

    expect(faction.contract).toEqual(state.pirates!.factions['pirate-1']!.contract);
    expect(faction.tributeByCiv).toEqual(state.pirates!.factions['pirate-1']!.tributeByCiv);
    expect(next.pirates!.pressure.suppression).toEqual(state.pirates!.pressure.suppression);
  });

  it('drops pirate agreements with non-finite expiry rounds', async () => {
    const { isPirateContractInForce, isPirateTributeInForce, isPirateSuppressionInForce } = await import('@/systems/pirate-lapse');
    expect(isPirateContractInForce({ expiresAfterRound: Number.POSITIVE_INFINITY }, 10)).toBe(false);
    expect(isPirateTributeInForce({ protectedUntilRound: Number.POSITIVE_INFINITY }, 10)).toBe(false);
    expect(isPirateSuppressionInForce({ expiresAfterRound: Number.POSITIVE_INFINITY }, 10)).toBe(false);
    expect(isPirateContractInForce({ expiresAfterRound: 20 }, Number.NEGATIVE_INFINITY)).toBe(false);
  });
});
