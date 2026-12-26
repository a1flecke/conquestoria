import type { EspionageCivState, Spy } from '@/core/types';
import { startMission } from '@/systems/espionage-system';

/**
 * Start a mission that the test expects to be legal and return the new state.
 * `startMission` returns a typed result (#1222); a test that only wants the started state asserts
 * `ok` here instead of unwrapping by hand at every call site.
 */
export function startMissionState(...args: Parameters<typeof startMission>): EspionageCivState {
  const result = startMission(...args);
  if (!result.ok) throw new Error(`startMission refused a command the test expected to be legal: ${result.reason}`);
  return result.state;
}

type MissionSpy = Extract<Spy, { status: 'on_mission' }>;
export type InactiveSpy = Exclude<Spy, MissionSpy>;

export type SpyFixtureOverrides = Partial<Omit<Spy, 'status' | 'currentMission'>> & (
  | Pick<MissionSpy, 'status' | 'currentMission'>
  | Partial<Pick<InactiveSpy, 'status' | 'currentMission'>>
);

export function makeSpyFixture(id: string, owner: string, overrides: SpyFixtureOverrides = {}): Spy {
  const base = {
    id, owner, name: `Agent ${id}`, unitType: 'spy_scout' as const,
    targetCivId: null, targetCityId: null, position: null, experience: 0,
    cooldownTurns: 0, promotion: undefined, promotionAvailable: false, feedsFalseIntel: false,
  };
  if (overrides.status === 'on_mission') return { ...base, ...overrides };
  return { ...base, ...overrides, status: overrides.status ?? 'idle', currentMission: null };
}
