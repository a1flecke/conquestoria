import { MISSION_BASE_SUCCESS } from '@/systems/espionage-catalog';
import { returnSpyHome } from '@/systems/espionage-record';
import type { SaveMigration } from '../types';

type EspionageCivState = NonNullable<Parameters<SaveMigration>[0]['espionage']>[string];
type Spy = EspionageCivState['spies'][string];

function hasMissionPayload(mission: unknown): boolean {
  return typeof mission === 'object' && mission !== null
    && 'type' in mission && typeof mission.type === 'string'
    && (mission.type === 'counter_espionage' || Object.hasOwn(MISSION_BASE_SUCCESS, mission.type))
    && 'targetCivId' in mission && typeof mission.targetCivId === 'string' && mission.targetCivId.length > 0
    && 'targetCityId' in mission && typeof mission.targetCityId === 'string' && mission.targetCityId.length > 0
    && 'turnsRemaining' in mission && Number.isSafeInteger(mission.turnsRemaining)
    && 'turnsTotal' in mission && Number.isSafeInteger(mission.turnsTotal);
}

function repairSpyMission(spy: Spy): Spy {
  const mission: unknown = spy.currentMission;
  if (spy.status === 'on_mission') return hasMissionPayload(mission) ? spy : returnSpyHome(spy);
  return mission === null ? spy : { ...spy, currentMission: null };
}

/** Bridge loose records from disk to the status/payload pairing enforced by Spy. */
export const repairSpyMissions: SaveMigration = state => {
  if (!state.espionage) return state;
  let espionage: Record<string, EspionageCivState> | undefined;
  for (const [civId, civ] of Object.entries(state.espionage)) {
    let spies: Record<string, Spy> | undefined;
    for (const [spyId, spy] of Object.entries(civ.spies)) {
      const repaired = repairSpyMission(spy);
      if (spy === repaired) continue;
      spies ??= { ...civ.spies };
      spies[spyId] = repaired;
    }
    if (!spies) continue;
    espionage ??= { ...state.espionage };
    espionage[civId] = { ...civ, spies };
  }
  return espionage ? { ...state, espionage } : state;
};
