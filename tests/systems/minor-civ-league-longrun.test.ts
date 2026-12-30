import { describe, expect, it } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { setMinorCivWarState } from '@/domain/minor-civs/minor-civ-actions.commands';
import { MINOR_CIV_LEAGUE_RULES } from '@/domain/minor-civs/minor-civ-league.catalog';
import { assertNoRunaway, runMinorCivLongRun } from './helpers/minor-civ-scenario-fixtures';
import { addAuditCompact, makeMinorCivLeagueAuditFixture } from './helpers/minor-civ-league-audit-fixture';
import { simTimeout } from '../helpers/sim-timeout';
import { DEEP_SWEEPS } from '../helpers/deep-sweeps';

// #2305: one tier plays all 120 turns in CI as the integration campaign; DEEP_SWEEPS plays every case that long.
const TURNS = 120;
const SHORT_TURNS = DEEP_SWEEPS ? TURNS : 40;

function makeScenario(challenge: 'explorer' | 'standard' | 'veteran', concern: boolean) {
  const fixture = makeMinorCivLeagueAuditFixture(`mc-496-longrun-${challenge}-${concern ? 'concern' : 'peaceful'}`, challenge);
  const compacted = addAuditCompact(fixture.state, fixture.firstId, fixture.secondId);
  return {
    ...fixture,
    state: concern ? setMinorCivWarState(compacted, 'player', fixture.firstId, true).state : compacted,
  };
}

function assertLeagueBounds(
  trace: ReturnType<typeof runMinorCivLongRun>,
  memberId: string,
): void {
  assertNoRunaway(trace);
  const leagues = Object.values(trace.finalState.minorCivLeagues!.leagues);
  expect(leagues.some(league => league.memberIds.includes(memberId))).toBe(true);
  expect(leagues.length).toBeLessThanOrEqual(MINOR_CIV_LEAGUE_RULES.maxLeagues);
  expect(leagues.every(league => (
    league.memberIds.length >= MINOR_CIV_LEAGUE_RULES.minMembers
    && league.memberIds.length <= MINOR_CIV_LEAGUE_RULES.maxMembers
  ))).toBe(true);
}

describe('#496 final arc — compact long-run envelope', () => {
  // #2447: standard / false bounds are asserted directly on one of the two independent
  // peaceful determinism traces below so standard/peaceful plays twice rather than three times.
  it.each([
    ['explorer', false], ['explorer', true],
    ['standard', true],
    ['veteran', false], ['veteran', true],
  ] as const)('%s / %s: preserves compact and economy bounds over canonical turns', (challenge, concern) => {
    const scenario = makeScenario(challenge, concern);
    const turns = challenge === 'standard' && concern ? TURNS : SHORT_TURNS;
    const trace = runMinorCivLongRun(scenario.state, scenario.secondId, turns, new EventBus());

    assertLeagueBounds(trace, scenario.secondId);
  }, simTimeout(6500)); // solo worst case ~6.5 s per 120-turn run (#1133 measured up to 12 s contended)

  it('replays the same peaceful compact trace from an identical seed', () => {
    const first = makeScenario('standard', false);
    const second = makeScenario('standard', false);

    const traceA = runMinorCivLongRun(first.state, first.secondId, SHORT_TURNS, new EventBus());
    const traceB = runMinorCivLongRun(second.state, second.secondId, SHORT_TURNS, new EventBus());

    assertLeagueBounds(traceA, first.secondId);
    expect(traceA.samples).toEqual(traceB.samples);
    expect(traceA.finalState.minorCivLeagues).toEqual(traceB.finalState.minorCivLeagues);
    // This test runs the full 120-turn simulation TWICE (determinism check), unlike the
    // single-run `it.each` cases above which share this file's 20000ms budget for one run.
    // Under real host contention (#1133's own benchmark matrix reproduced this 4/4 times: a
    // raw 4-way-concurrent `yarn test` run consistently took 23.5-24.8s here, vs the six
    // single-run siblings averaging ~12.3s each well inside 20000ms) the doubled workload
    // needs a doubled budget, not the same one. See #1133 (verification orchestration benchmark).
  }, simTimeout(13000)); // two full runs
});
