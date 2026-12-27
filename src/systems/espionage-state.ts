import type { EspionageCivState, GameState } from '@/core/types';
import type { Draft } from '@/kernel/immutability';
import { ESPIONAGE_TECH_MAX_SPIES } from './espionage-catalog';
import { requireMajorCiv } from '@/systems/civilization-liveness';

/**
 * Espionage state factory and initialization (#1009). Plain serializable
 * objects -- the record shape itself is defined in `@/core/types`.
 */
// --- State creation ---

export function createEspionageCivState(): Draft<EspionageCivState> {
  return {
    spies: {},
    maxSpies: 0,
    counterIntelligence: {},
    detectedThreats: {},
    activeInterrogations: {},
    recentDetections: [],
    signalsIntelligence: {},
    troopObservations: {},
    intelReports: {},
    resourceReports: {},
    diplomacyReports: {},
  };
}

export function initializeEspionage(state: GameState): Record<string, EspionageCivState> {
  const espionage: Record<string, EspionageCivState> = {};
  for (const civId of Object.keys(state.civilizations)) {
    const civState = createEspionageCivState();
    // Calculate max spies based on completed espionage techs
    let maxSpies = 0;
    for (const [techId, spyCount] of Object.entries(ESPIONAGE_TECH_MAX_SPIES)) {
      if (requireMajorCiv(state.civilizations, civId, 'initializeEspionage').techState.completed.includes(techId)) {
        maxSpies = Math.max(maxSpies, spyCount);
      }
    }
    civState.maxSpies = maxSpies;
    espionage[civId] = civState;
  }
  return espionage;
}
