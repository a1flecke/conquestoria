import { published } from '@/kernel/event-bus';
import { draftOf } from '@/kernel/immutability';
import type { GameState } from '@/core/types';
import { createUnit, removeUnits, resetUnitTurn } from '@/domain/units';
import { processPurposefulBarbarians } from '@/systems/barbarian-system';
import { getUnitCombatStrength } from '@/systems/combat-defense-strength';
import { dispatchEngineUnitAction, engineCombatCommandPort, engineMovementCommandPort } from '@/engine/commands';
import { resolveWorldActorAttack, walkNpcRoute } from '@/systems/npc-world-actions';
import { resolveCivilizationEra } from '@/domain/research';
import { createSimulationRng } from '@/kernel/simulation-rng';
import { resolveChallengeForCiv, withUnit } from '@/domain/civs';
import {
  applyCityHpRegeneration,
  expireCityBreaches,
  getCityCounterFireDamage,
  getCityGarrisonUnit,
  resolveCitySiegeDamage,
} from '@/systems/city-siege-system';
import { applyCitySiegeOutcome } from '@/systems/city-siege-outcome';
import type { RoundPhase, RoundPhaseContext } from './types';

/**
 * Barbarians. Their units get their movement back, `processPurposefulBarbarians` plans for every camp, raiders
 * spawn, then orders run in a fixed sequence: pillage-on-arrival BEFORE moves (an arriving raider's plan also
 * queues a withdrawal move; pillaging first spends its movement so the withdrawal fails and the raider retreats
 * next turn, #541), moves, unit attacks, and city attacks through the shared siege helper (#522: a garrison blocks
 * damage, walls and techs mitigate it, and a 0-HP result is sack-vs-destroy by era and the owner's difficulty).
 * City HP regeneration closes the phase so damage from a raid that did not destroy the city does not linger.
 */
function runBarbarians(state: GameState, context: RoundPhaseContext): GameState {
  let newState = state;
  const { bus } = context;
  // --- Process barbarians ---
  // Reset barbarian unit movement each turn (they are not in any civ's units array)
  newState = {
    ...newState,
    units: Object.fromEntries(Object.entries(newState.units).map(
      ([unitId, unit]) => [unitId, unit.owner === 'barbarian' ? resetUnitTurn(unit) : unit],
    )),
  };
  const barbResult = processPurposefulBarbarians(newState);
  newState = {
    ...newState,
    opponentAI: barbResult.opponentAI,
    barbarianCampPressure: barbResult.barbarianCampPressure,
    barbarianCamps: Object.fromEntries(barbResult.updatedCamps.map(camp => [camp.id, camp])),
  };

  // Spawn barbarian raiders
  for (const spawn of barbResult.spawnedUnits) {
    const idCounters = draftOf(newState.idCounters);
    const raider = createUnit(spawn.unitType ?? 'warrior', 'barbarian', spawn.position, idCounters);
    newState = {
      ...withUnit(newState, raider),
      idCounters,
      opponentAI: newState.opponentAI && {
        ...newState.opponentAI,
        barbarianHomeCampByUnitId: { ...newState.opponentAI.barbarianHomeCampByUnitId, [raider.id]: spawn.campId },
      },
    };
    bus.emit('barbarian:spawned', { campId: spawn.campId, unitId: raider.id });
  }

  // Barbarian pillage-on-arrival. Runs before moves; an arriving raider that
  // queues a pillageOrder spends its turn pillaging and waits until next turn
  // to emit its withdrawal moveOrder (#541, #2251).
  for (const order of barbResult.pillageOrders) {
    const result = dispatchEngineUnitAction(newState, {
      actor: { kind: 'world' },
      action: { kind: 'pillage', unitId: order.unitId },
      bus,
    });
    if (result.ok) newState = result.state;
  }

  // Move barbarian units (skipping raiders whose movement/action was just spent pillaging, #2251)
  for (const order of barbResult.moveOrders) {
    newState = walkNpcRoute(
      newState,
      order.unitId,
      barbResult.marchRoutes[order.unitId] ?? [order.toCoord],
      bus,
      engineMovementCommandPort,
    );
  }

  // Barbarian attacks
  for (const attack of barbResult.attackOrders) {
    newState = resolveWorldActorAttack(newState, attack.attackerUnitId, attack.defenderUnitId, bus, engineCombatCommandPort);
  }

  // Barbarian city attacks — routed through the shared siege helper (#522): a
  // garrisoned city fully blocks damage, walls/techs mitigate it, and the 0-HP
  // outcome is sack-vs-destroy gated by era + the owner's resolved difficulty.
  for (const order of barbResult.cityAttackOrders) {
    const city = newState.cities[order.cityId];
    if (!city) continue;
    const currentHp = city.hp ?? 100;
    if (currentHp <= 0) continue; // already at zero (shouldn't persist, but guard against legacy saves)
    const ownerCiv = newState.civilizations[city.owner];
    if (!ownerCiv) continue;

    const result = resolveCitySiegeDamage({
      city,
      ownerCiv,
      rawDamage: order.damage,
      attackerDomain: 'land',
      hasGarrison: getCityGarrisonUnit(newState.units, city) !== undefined,
      isOwnersLastCity: ownerCiv.cities.length <= 1,
      era: resolveCivilizationEra(ownerCiv.techState.completed),
      challenge: resolveChallengeForCiv(newState, city.owner),
    });
    newState = published(bus, applyCitySiegeOutcome(newState, order.cityId, result));
    if (result.outcome === 'blocked') continue;

    // Counter-fire (#522): a walled, ungarrisoned city fights back against the raider
    // that's damaging it. #982: same 'city-counter-fire' domain tag as
    // city-bombardment-system.ts/pirate-system.ts's own counter-fire rolls.
    // Was `barbSeed ^ attackerUnitId.charCodeAt(0)`, where barbSeed itself
    // (`turn*31337 + camp count`) had no gameId and no per-attack identity,
    // shared by every barbarian counter-fire event in the game this turn.
    const attackerUnit = newState.units[order.attackerUnitId];
    if (attackerUnit) {
      const attackerStrength = getUnitCombatStrength(attackerUnit) * (attackerUnit.health / 100);
      const counterFireSeed = Math.floor(createSimulationRng(newState, { domain: 'city-counter-fire', actorId: order.attackerUnitId, targetId: order.cityId })() * 2147483647);
      const counterFireDamage = getCityCounterFireDamage(
        city, ownerCiv, 'land', attackerStrength, false, counterFireSeed,
      );
      if (counterFireDamage > 0) {
        const healthAfter = attackerUnit.health - counterFireDamage;
        const attackerDied = healthAfter <= 0;
        if (attackerDied) {
          newState = published(bus, removeUnits(newState, [order.attackerUnitId], { reason: 'destroyed' }));
          // barbarianHomeCampByUnitId self-prunes stale entries for dead units on the
          // next processing pass (barbarian-system.ts) -- no further cleanup needed here.
        } else {
          newState = withUnit(newState, { ...attackerUnit, health: healthAfter });
        }
        bus.emit('city:counter-fire', {
          cityId: order.cityId,
          attackerUnitId: order.attackerUnitId,
          source: 'barbarian',
          damage: counterFireDamage,
          attackerDied,
        });
      }
    }

    bus.emit('barbarian:city-attacked', { attackerUnitId: order.attackerUnitId, cityId: order.cityId, hpLost: result.hpLost });
    if (newState.opponentAI) {
      const campId = newState.opponentAI.barbarianHomeCampByUnitId[order.attackerUnitId];
      const plan = campId ? newState.opponentAI.barbarianCamps[campId] : undefined;
      if (campId && plan?.target.kind === 'city' && plan.target.id === order.cityId) {
        newState = {
          ...newState,
          opponentAI: {
            ...newState.opponentAI,
            barbarianCamps: {
              ...newState.opponentAI.barbarianCamps,
              [campId]: { ...plan, phase: 'withdrawing', lastProgressTurn: newState.turn },
            },
          },
        };
      }
    }

    if (result.outcome === 'sacked') {
      bus.emit('city:sacked', { cityId: order.cityId, source: 'barbarian', goldLost: result.goldLost });
    } else if (result.outcome === 'destroyed') {
      bus.emit('barbarian:city-destroyed', { attackerUnitId: order.attackerUnitId, cityId: order.cityId, ownerId: city.owner });
    }
  }

  // City HP regeneration (#522) — +5/turn for any city below max HP with no hostile
  // unit adjacent, so damage from a raid that didn't destroy the city doesn't linger
  // forever.
  newState = applyCityHpRegeneration(newState);
  // #939: a Siegemaster's breach ends with the round whose turn is its last.
  newState = expireCityBreaches(newState);
  return newState;
}

export const barbariansPhase: RoundPhase = { id: 'barbarians', run: runBarbarians };
