// src/systems/detection-system.ts
import type { GameState, Unit } from '@/core/types';
import type { CommandOutcome, PendingEvent } from '@/kernel/event-bus';
import { isSpyUnitType, UNIT_DEFINITIONS } from '@/domain/roster';
import { mapDistance } from '@/kernel/hex-utils';
import { createSimulationRng } from '@/kernel/simulation-rng';

export function getPassiveDetectionChance(cityPopulation: number): number {
  const population = Number.isFinite(cityPopulation) ? Math.max(0, cityPopulation) : 0;
  return Math.min(0.20, 0.033 + population * 0.017);
}

export function processDetection(state: GameState): CommandOutcome<GameState> {
  const rng = createSimulationRng(state, {
    domain: 'spy-detection',
    eventId: 'detection-turn',
  });
  let nextState = state;
  const events: PendingEvent[] = [];

  for (const [spyUnitId, spyUnit] of Object.entries(state.units)) {
    if (!isSpyUnitType(spyUnit.type)) continue;
    if (!Number.isFinite(spyUnit.health) || spyUnit.health <= 0 || spyUnit.transportId || spyUnit.airBase) continue;
    if (state.civilizations[spyUnit.owner]?.isEliminated) continue;

    // Only idle (on-map, traveling) spies can be detected
    const spyRecord = state.espionage?.[spyUnit.owner]?.spies[spyUnitId];
    if (!spyRecord || spyRecord.status !== 'idle') continue;
    const detectedByCivIds = new Set<string>();
    const registerOnce = (detectingCivId: string, wasDisguised: boolean): void => {
      if (state.civilizations[detectingCivId]?.isEliminated) return;
      if (detectedByCivIds.has(detectingCivId)) return;
      detectedByCivIds.add(detectingCivId);
      nextState = registerDetection(nextState, detectingCivId, spyUnit, wasDisguised, events);
    };

    // 1. Scout Hound detection
    for (const detectUnit of Object.values(state.units)) {
      if (detectUnit.owner === spyUnit.owner) continue;
      if (!Number.isFinite(detectUnit.health) || detectUnit.health <= 0 || detectUnit.transportId || detectUnit.airBase) continue;
      if (state.civilizations[detectUnit.owner]?.isEliminated) continue;
      const def = UNIT_DEFINITIONS[detectUnit.type];
      if (!def.spyDetectionChance) continue;
      const dist = mapDistance(state.map, detectUnit.position, spyUnit.position);
      if (dist > def.visionRange) continue;
      if (rng() < def.spyDetectionChance) {
        registerOnce(detectUnit.owner, false);
      }
    }

    // 2. Passive baseline detection — a spy next to an enemy city (spies never enter one)
    for (const city of Object.values(state.cities)) {
      if (city.owner === spyUnit.owner) continue;
      if (state.civilizations[city.owner]?.isEliminated) continue;
      if (mapDistance(state.map, city.position, spyUnit.position) > 1) continue;
      const chance = getPassiveDetectionChance(city.population);
      if (rng() < chance) {
        registerOnce(city.owner, spyRecord.disguiseAs != null);
      }
    }
  }

  return { state: nextState, events };
}

function registerDetection(
  state: GameState,
  detectingCivId: string,
  spyUnit: Unit,
  wasDisguised: boolean,
  events: PendingEvent[],
): GameState {
  const civEsp = state.espionage?.[detectingCivId];
  if (!civEsp || !Number.isFinite(state.turn)) return state;

  events.push({
    type: 'espionage:spy-detected-traveling',
    data: {
      detectingCivId,
      spyOwner: spyUnit.owner,
      spyUnitId: spyUnit.id,
      position: spyUnit.position,
      wasDisguised,
    },
  });

  const detection = {
    position: { ...spyUnit.position },
    turn: state.turn,
    wasDisguised,
  };

  return {
    ...state,
    espionage: {
      ...state.espionage,
      [detectingCivId]: {
        ...civEsp,
        recentDetections: [...(civEsp.recentDetections ?? []), detection].slice(-20),
      },
    },
  };
}
