import { draftOf } from '@/kernel/immutability';
import { withCollectedEvent } from '@/engine/turn/hotseat-events';
import type { BeastLair, GameState, HexCoord } from '@/core/types';
import { BEAST_DEFINITIONS, computeBeastCombatStrength, getEffectiveBeastLeashRadius, UNIT_DEFINITIONS } from '@/domain/roster';
import { createUnit, getBlockingMapEntityKeysForOwner } from '@/domain/units';
import {
  applyBeastRampage,
  collectThreatenedCivIdsForLair,
  LAIR_GROWTH_CAP,
  LAIR_GROWTH_EXPERIENCE,
  LAIR_GROWTH_INTERVAL_TURNS,
  placeBeastLairs,
  processBeasts,
  tryRespawnWildBeastLair,
} from '@/systems/beast-system';
import { createNpcWorldSenses } from '@/systems/npc-world-senses';
import { PIRATE_OWNER } from '@/systems/threat-pressure-system';
import { createSimulationRng } from '@/kernel/simulation-rng';
import { resolveNeutralPressureEra } from '@/domain/research';
import { BEAST_OWNER, classifyOwner } from '@/kernel/owner-kind';
import type { RoundPhase, RoundPhaseContext } from './types';
import { dispatchEngineAttackTarget, dispatchEngineBeastMove } from '@/engine/commands';
import { withUnit } from '@/domain/civs';

/**
 * Legendary beasts, when the mode is on: legacy saves get their lairs placed on the first tick, beasts get their
 * movement back, then lairs spawn, awaken and grow, beasts move and regenerate, and attack. A beast's position is
 * written directly (#994: `processBeasts` already filtered every candidate step against the blocking-entity keys).
 */
function runBeasts(state: GameState, context: RoundPhaseContext): GameState {
  let newState = state;
  const { bus } = context;
  // --- Process legendary beasts ---
  if (newState.beasts && newState.beasts.mode !== 'off') {
    // Legacy save migration: place lairs on the first turn after the flag is set by migrateLegacySave.
    // Deferred from load time so 🐾 markers don't appear until the player takes their first action.
    if (newState.beasts.migrationPending) {
      const mapSize = newState.settings.mapSize;
      const cityPositions = Object.values(newState.cities).map(c => c.position);
      const migrationSeed = (newState.gameId ?? 'legacy') + '-beasts-migration';
      const lairs = placeBeastLairs(newState.map, cityPositions, mapSize, migrationSeed);
      newState = { ...newState, beasts: { ...newState.beasts, lairs, migrationPending: undefined } };
      let pendingEvents = newState.pendingEvents ?? {};
      for (const civId of Object.keys(newState.civilizations)) {
        pendingEvents = withCollectedEvent(pendingEvents, civId, {
          type: 'info',
          message: 'Ancient legends are stirring in the wilderness. Legendary beasts now roam forgotten lairs across the land.',
          turn: newState.turn,
        });
      }
      newState = { ...newState, pendingEvents };
    }

    newState = {
      ...newState,
      units: Object.fromEntries(Object.entries(newState.units).map(([unitId, unit]) => [unitId, unit.owner === BEAST_OWNER
        ? { ...unit, movementPointsLeft: UNIT_DEFINITIONS[unit.type].movementPoints, hasMoved: false }
        : unit])),
    };
    const beastUnits = Object.values(newState.units).filter(u => u.owner === BEAST_OWNER);
    const intruders = Object.values(newState.units).filter(unit => {
      const kind = classifyOwner(unit.owner);
      return kind !== 'beast' && kind !== 'barbarian' && unit.owner !== PIRATE_OWNER;
    });
    // #982: one shared stream drives every lair/beast this turn (processBeasts'
    // own Lehmer stream advances sequentially per lair) -- was `turn*7919 + 13`,
    // no gameId. The +13 offset existed only to decorrelate from other
    // turn*7919-seeded sites (city-bombardment-system.ts, crisis-system.ts),
    // which is now handled by the 'beast-tick' domain tag instead.
    const beastSeed = Math.floor(createSimulationRng(newState, { domain: 'beast-tick', eventId: 'beast-tick' })() * 2147483647);
    // #994: beasts have no live Unit until a lair actually spawns one, so this is keyed by the
    // fixed BEAST_OWNER constant rather than a specific beast instance — every beast/lair shares
    // the same blocking rules regardless.
    const beastBlockedHexKeys = getBlockingMapEntityKeysForOwner(newState, BEAST_OWNER);
    const beastResult = processBeasts(
      Object.values(newState.beasts!.lairs),
      newState.map,
      intruders,
      beastUnits,
      lair => resolveNeutralPressureEra(newState, lair.position) ?? 1,
      newState.beasts!.mode,
      beastSeed,
      createNpcWorldSenses(newState, BEAST_OWNER),
      beastBlockedHexKeys,
      Object.values(newState.units),
      newState.opponentChallenge,
    );
    // Rebuild lairs map from updated results (immutable)
    let updatedLairs: Record<string, import('@/core/types').BeastLair> = {};
    for (const lair of beastResult.updatedLairs) updatedLairs[lair.id] = lair;

    // Apply spawn orders — create beast units with local-era scaled strength and wire them into lairs
    for (const spawn of beastResult.spawnOrders) {
      const def = BEAST_DEFINITIONS[spawn.beastId];
      const idCounters = draftOf(newState.idCounters);
      const lair = updatedLairs[spawn.lairId];
      const localEra = resolveNeutralPressureEra(newState, lair?.position ?? spawn.position) ?? 1;
      const scaledStrength = computeBeastCombatStrength(spawn.beastId, localEra, lair?.strength ?? 0);
      const created = createUnit(def.unitType, BEAST_OWNER, spawn.position, idCounters);
      const beast = scaledStrength !== UNIT_DEFINITIONS[def.unitType].strength
        ? { ...created, combatStrengthOverride: scaledStrength }
        : created;
      newState = { ...withUnit(newState, beast), idCounters };
      bus.emit('unit:created', { unit: beast }); // register with SfxDirector's unitTypeCache
      if (lair) updatedLairs = { ...updatedLairs, [spawn.lairId]: { ...lair, unitIds: [...lair.unitIds, beast.id] } };
    }

    // Stamp awakenedTurn onto awoken lairs
    for (const awakening of beastResult.awakenings) {
      const lair = updatedLairs[awakening.lairId];
      if (lair) updatedLairs = { ...updatedLairs, [awakening.lairId]: { ...lair, awakenedTurn: newState.turn } };
      bus.emit('beast:awakened', awakening);
    }

    // Growth while ignored: every N turns an awake lair hardens and its beasts gain veterancy.
    // Every growth step (1..5) also raises combatStrengthOverride via computeBeastCombatStrength (#2333 F7)
    // and may widen hunting territory (#2333 F8), emitting a clear fog-safe warning when it does.
    const territoryExpansions: Array<{ lairId: string; beastId: BeastLair['beastId']; position: HexCoord; radius: number; threatenedCivIds: string[] }> = [];
    if (newState.turn % LAIR_GROWTH_INTERVAL_TURNS === 0) {
      for (const lair of Object.values(updatedLairs)) {
        if (lair.status !== 'awake' || lair.strength >= LAIR_GROWTH_CAP) continue;
        const prevRadius = getEffectiveBeastLeashRadius(lair.beastId, lair.strength, newState.opponentChallenge);
        const grownLair = { ...lair, strength: lair.strength + 1 };
        const nextRadius = getEffectiveBeastLeashRadius(grownLair.beastId, grownLair.strength, newState.opponentChallenge);
        updatedLairs = { ...updatedLairs, [lair.id]: grownLair };
        for (const unitId of lair.unitIds) {
          const beast = newState.units[unitId];
          if (beast) newState = withUnit(newState, { ...beast, experience: beast.experience + LAIR_GROWTH_EXPERIENCE });
        }
        if (nextRadius > prevRadius && newState.beasts!.mode !== 'calm') {
          territoryExpansions.push({
            lairId: grownLair.id,
            beastId: grownLair.beastId,
            position: { ...grownLair.position },
            radius: nextRadius,
            threatenedCivIds: collectThreatenedCivIdsForLair(newState, grownLair, nextRadius),
          });
        }
      }
    }

    // Keep awake beasts scaled to their local era and lair growth (monotonic: never weakens a beast).
    for (const lair of Object.values(updatedLairs)) {
      if (lair.status !== 'awake' || lair.unitIds.length === 0) continue;
      const localEra = resolveNeutralPressureEra(newState, lair.position) ?? 1;
      const targetStrength = computeBeastCombatStrength(lair.beastId, localEra, lair.strength);
      for (const unitId of lair.unitIds) {
        const beast = newState.units[unitId];
        if (!beast) continue;
        const currentStrength = beast.combatStrengthOverride ?? UNIT_DEFINITIONS[beast.type].strength;
        if (targetStrength > currentStrength) {
          newState = withUnit(newState, { ...beast, combatStrengthOverride: targetStrength });
        }
      }
    }

    // Commit final lairs into state
    newState = { ...newState, beasts: { ...newState.beasts!, lairs: updatedLairs } };

    for (const expansion of territoryExpansions) {
      bus.emit('beast:territory-expanded', expansion);
    }

    // #2461 (M2.2): every beast movement routes through the typed `unit:beast-move` command
    // instead of a raw position write, validating blockers/occupancy/MP and advancing sequence.
    for (const move of beastResult.moveOrders) {
      newState = dispatchEngineBeastMove(newState, {
        unitId: move.unitId,
        to: move.toCoord,
        movementCost: move.movementCost,
        stoppedByZoneOfControl: move.stoppedByZoneOfControl,
      });
    }

    // #2333 F8: ignored grown beasts standing on unguarded civ improvements or roads can pillage them.
    const sortedLairsForRampage = Object.values(newState.beasts!.lairs).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const lair of sortedLairsForRampage) {
      const rampageResult = applyBeastRampage(newState, lair, newState.beasts!.mode);
      newState = rampageResult.state;
      if (rampageResult.rampage) {
        bus.emit('beast:rampage', rampageResult.rampage);
      }
    }

    for (const regen of beastResult.regenOrders) {
      const beast = newState.units[regen.unitId];
      if (beast) {
        newState = withUnit(newState, { ...beast, health: Math.min(100, beast.health + regen.amount) });
      }
    }

    for (const order of beastResult.attackOrders) {
      const attack = dispatchEngineAttackTarget(newState, {
        actor: { kind: 'world' },
        attackerId: order.attackerUnitId,
        targetUnitId: order.defenderUnitId,
        worldRule: 'beast',
        bus,
      });
      if (attack.ok) newState = attack.state;
    }

    // #2333 F8: wilderness lair respawn after a long gap within the era-aware active cap.
    const respawned = tryRespawnWildBeastLair(newState, beastSeed, beastBlockedHexKeys);
    if (respawned && newState.beasts) {
      newState = {
        ...newState,
        beasts: {
          ...newState.beasts,
          lairs: { ...newState.beasts.lairs, [respawned.id]: respawned },
          lastRespawnTurn: newState.turn,
        },
      };
    }
  }
  return newState;
}

export const beastsPhase: RoundPhase = { id: 'beasts', run: runBeasts };
