import { workingStateOf } from '@/core/working-state';
import { describe, it, expect } from 'vitest';
import type { Civilization, GameState } from '@/core/types';
import type { NotificationEntry } from '@/core/notification-log';
import { processTurn } from '@/engine/turn/turn-manager';
import { EventBus, published } from '@/kernel/event-bus';
import { runCompletedRound } from '@/engine/turn/completed-round-orchestrator';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { processImprovementTurns } from '@/domain/units/improvements.turn';
import { registerFactionCrisisPresentation } from '@/application/presentation/register-faction-crisis-presentation';
import { registerDiplomacyPresentation } from '@/application/presentation/register-diplomacy-presentation';
import { registerEspionagePresentation } from '@/application/presentation/register-espionage-presentation';
import { makePresentationContext } from '../helpers/presentation-context';
import { initializeScenario } from '../simulation/ai-playability-fixture';

const SEEDS = ['fairness-seed-1', 'fairness-seed-2', 'fairness-seed-3'];
const TURNS = 60;

interface RecordedDelivery {
  readonly civId: string;
  readonly message: string;
  readonly type: NotificationEntry['type'];
  readonly target: NotificationEntry['target'];
}

interface ExpectedViewerDelivery {
  readonly messageContains: string;
  readonly type: NotificationEntry['type'];
  readonly expectMapTarget?: boolean;
}

/**
 * #2449: strict delivery verifier for direct world-pressure routing tests.
 * Fails loudly if:
 *  - zero qualifying deliveries occurred (prevents vacuous/zero-activity passes),
 *  - any eligible viewer's notification was suppressed (count === 0),
 *  - any viewer received duplicate deliveries for one event (count > 1),
 *  - any hidden/unrelated/forbidden viewer received a delivery,
 *  - or any message/severity/target drifted from the expected viewer-facing contract.
 */
function assertExactDeliveries(
  deliveries: readonly RecordedDelivery[],
  expectedByViewer: Readonly<Record<string, ExpectedViewerDelivery>>,
  forbiddenViewers: readonly string[],
): void {
  const expectedViewerIds = Object.keys(expectedByViewer);
  if (expectedViewerIds.length === 0) {
    throw new Error('assertExactDeliveries requires at least one expected positive delivery so zero activity cannot pass');
  }

  const byViewer = new Map<string, RecordedDelivery[]>();
  for (const delivery of deliveries) {
    const existing = byViewer.get(delivery.civId) ?? [];
    existing.push(delivery);
    byViewer.set(delivery.civId, existing);
  }

  for (const forbidden of forbiddenViewers) {
    const leaked = byViewer.get(forbidden) ?? [];
    if (leaked.length > 0) {
      throw new Error(
        `hidden/forbidden viewer "${forbidden}" received ${leaked.length} unexpected notification(s): ${leaked.map(d => d.message).join(' | ')}`,
      );
    }
  }

  for (const [viewerId, spec] of Object.entries(expectedByViewer)) {
    const received = byViewer.get(viewerId) ?? [];
    if (received.length === 0) {
      throw new Error(`eligible viewer "${viewerId}" had its notification suppressed (expected 1 matching "${spec.messageContains}")`);
    }
    if (received.length > 1) {
      throw new Error(
        `viewer "${viewerId}" received ${received.length} duplicate deliveries (expected 1): ${received.map(d => d.message).join(' | ')}`,
      );
    }
    const only = received[0]!;
    if (!only.message.includes(spec.messageContains)) {
      throw new Error(`viewer "${viewerId}" message "${only.message}" did not include "${spec.messageContains}"`);
    }
    if (only.type !== spec.type) {
      throw new Error(`viewer "${viewerId}" notification type was "${only.type}", expected "${spec.type}"`);
    }
    if (spec.expectMapTarget && only.target?.kind !== 'map') {
      throw new Error(`viewer "${viewerId}" expected a map target, got ${String(only.target?.kind)}`);
    }
  }

  const unexpectedViewers = [...byViewer.keys()].filter(id => !(id in expectedByViewer));
  if (unexpectedViewers.length > 0) {
    throw new Error(`unexpected viewer(s) received notifications: ${unexpectedViewers.join(', ')}`);
  }
}

function makeCiv(overrides: {
  id: string;
  name: string;
  isHuman: boolean;
  knownCivilizations: string[];
  isEliminated?: boolean;
}): Civilization {
  return {
    id: overrides.id,
    name: overrides.name,
    isHuman: overrides.isHuman,
    isEliminated: overrides.isEliminated ?? false,
    knownCivilizations: overrides.knownCivilizations,
    diplomacy: { atWarWith: [], treaties: [], relations: {}, pendingProposals: [] },
    techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [] },
    cities: [],
    units: [],
  } as unknown as Civilization;
}

function makeWorldPressureRoutingHarness(settingsOverrides: Partial<GameState['settings']> = {}) {
  const deliveries: RecordedDelivery[] = [];
  const state = {
    turn: 12,
    currentPlayer: 'human-both',
    units: {},
    map: { tiles: {} },
    settings: {
      aiPressure: 'full',
      aiPressureVisibility: true,
      aiCrisisInteractions: 'full',
      ...settingsOverrides,
    },
    activeCrises: {
      'c-1': {
        id: 'c-1',
        flavorId: 'plague',
        targetCivId: 'ai-target',
        cityIds: ['city-carthage'],
      },
    },
    civilizations: {
      'ai-target': makeCiv({
        id: 'ai-target',
        name: 'Carthage',
        isHuman: false,
        knownCivilizations: ['ai-actor', 'human-both', 'human-target-only'],
      }),
      'ai-actor': makeCiv({
        id: 'ai-actor',
        name: 'Rome',
        isHuman: false,
        knownCivilizations: ['ai-target', 'human-both', 'human-actor-only'],
      }),
      'human-both': makeCiv({
        id: 'human-both',
        name: 'Greece',
        isHuman: true,
        knownCivilizations: ['ai-actor', 'ai-target', 'human-target-only'],
      }),
      'human-target-only': makeCiv({
        id: 'human-target-only',
        name: 'Egypt',
        isHuman: true,
        knownCivilizations: ['ai-target', 'human-both'],
      }),
      'human-actor-only': makeCiv({
        id: 'human-actor-only',
        name: 'Persia',
        isHuman: true,
        knownCivilizations: ['ai-actor'],
      }),
      'human-unmet': makeCiv({
        id: 'human-unmet',
        name: 'China',
        isHuman: true,
        knownCivilizations: [],
      }),
      'human-eliminated': makeCiv({
        id: 'human-eliminated',
        name: 'Babylon',
        isHuman: true,
        isEliminated: true,
        knownCivilizations: ['ai-target'],
      }),
    },
    cities: {
      'city-carthage': {
        id: 'city-carthage',
        name: 'Carthage',
        owner: 'ai-target',
        population: 6,
        position: { q: 2, r: 1 },
      },
      'city-utica': {
        id: 'city-utica',
        name: 'Utica',
        owner: 'ai-target',
        population: 4,
        position: { q: 3, r: 1 },
      },
      'city-athens': {
        id: 'city-athens',
        name: 'Athens',
        owner: 'human-both',
        population: 5,
        position: { q: -1, r: 2 },
      },
    },
  } as unknown as GameState;

  const bus = new EventBus();
  const ctx = makePresentationContext({ state });
  ctx.deliver.mockImplementation((civId, message, type, target) => {
    deliveries.push({ civId, message, type, target });
  });

  // Wire the real live presentation registrars — no hand-rolled route stubs.
  registerFactionCrisisPresentation(bus, ctx);
  registerDiplomacyPresentation(bus, ctx);
  registerEspionagePresentation(bus, ctx);

  return { bus, deliveries, state };
}

describe('world-pressure notification direct routing (#2449)', () => {
  it('routes AI crisis start and resolution only to non-eliminated viewers who met the AI, once each', () => {
    const { bus, deliveries } = makeWorldPressureRoutingHarness();

    bus.emit('crisis:started', {
      crisisId: 'c-1',
      flavorId: 'plague',
      civId: 'ai-target',
      cityIds: ['city-carthage'],
    });
    assertExactDeliveries(
      deliveries,
      {
        'ai-target': { messageContains: 'Carthage', type: 'warning' },
        'ai-actor': { messageContains: 'reported in Carthage', type: 'info', expectMapTarget: true },
        'human-both': { messageContains: 'reported in Carthage', type: 'info', expectMapTarget: true },
        'human-target-only': { messageContains: 'reported in Carthage', type: 'info', expectMapTarget: true },
      },
      ['human-actor-only', 'human-unmet', 'human-eliminated'],
    );

    deliveries.length = 0;
    bus.emit('crisis:resolved', {
      crisisId: 'c-1',
      flavorId: 'plague',
      civId: 'ai-target',
      outcome: 'contained',
    });
    assertExactDeliveries(
      deliveries,
      {
        'ai-target': { messageContains: 'contained', type: 'success' },
        'ai-actor': { messageContains: 'Carthage has contained', type: 'success' },
        'human-both': { messageContains: 'Carthage has contained', type: 'success' },
        'human-target-only': { messageContains: 'Carthage has contained', type: 'success' },
      },
      ['human-actor-only', 'human-unmet', 'human-eliminated'],
    );
  });

  it('routes hunt-their-foe to third-party viewers who met either party without double-notifying killer or target', () => {
    const { bus, deliveries } = makeWorldPressureRoutingHarness();

    bus.emit('crisis:foe-hunted-by-ally', {
      crisisId: 'c-2',
      killerCivId: 'ai-actor',
      targetCivId: 'ai-target',
      foeName: 'The Ash Wyrm',
    });
    assertExactDeliveries(
      deliveries,
      {
        'human-both': { messageContains: 'Rome slew The Ash Wyrm menacing Carthage!', type: 'success' },
        'human-target-only': { messageContains: 'Rome slew The Ash Wyrm menacing Carthage!', type: 'success' },
        'human-actor-only': { messageContains: 'Rome slew The Ash Wyrm menacing Carthage!', type: 'success' },
        'human-eliminated': { messageContains: 'Rome slew The Ash Wyrm menacing Carthage!', type: 'success' },
      },
      ['ai-actor', 'ai-target', 'human-unmet'],
    );
  });

  it('routes send-aid to the aided target and mutual witnesses only, excluding actor and partial/unmet viewers', () => {
    const { bus, deliveries } = makeWorldPressureRoutingHarness();

    bus.emit('crisis:aid-sent', {
      crisisId: 'c-3',
      actorCivId: 'ai-actor',
      targetCivId: 'ai-target',
      goldCost: 50,
    });
    assertExactDeliveries(
      deliveries,
      {
        'ai-target': { messageContains: 'Rome sent aid to Carthage!', type: 'success' },
        'human-both': { messageContains: 'Rome sent aid to Carthage!', type: 'success' },
      },
      ['ai-actor', 'human-target-only', 'human-actor-only', 'human-unmet', 'human-eliminated'],
    );
  });

  it('routes opportunistic-war only to mutual witnesses, excluding actor, target, partial, and unmet viewers', () => {
    const { bus, deliveries } = makeWorldPressureRoutingHarness();

    bus.emit('diplomacy:opportunistic-war', {
      crisisId: 'c-4',
      actorId: 'ai-actor',
      targetCivId: 'ai-target',
    });
    assertExactDeliveries(
      deliveries,
      {
        'human-both': {
          messageContains: 'Rome declared war on Carthage while they were struggling with a crisis!',
          type: 'warning',
        },
      },
      ['ai-actor', 'ai-target', 'human-target-only', 'human-actor-only', 'human-unmet', 'human-eliminated'],
    );
  });

  it('routes discovered sabotage relief only to target and mutual witnesses, excluding actor and partial/unmet viewers', () => {
    const { bus, deliveries } = makeWorldPressureRoutingHarness();

    bus.emit('espionage:sabotage-relief-discovered', {
      crisisId: 'c-5',
      actorCivId: 'ai-actor',
      targetCivId: 'ai-target',
    });
    assertExactDeliveries(
      deliveries,
      {
        'ai-target': { messageContains: "Rome's spies were caught sabotaging Carthage's relief!", type: 'warning' },
        'human-both': { messageContains: "Rome's spies were caught sabotaging Carthage's relief!", type: 'warning' },
      },
      ['ai-actor', 'human-target-only', 'human-actor-only', 'human-unmet', 'human-eliminated'],
    );
  });

  it('never fans out a human actor own crisis, crisis spread/escalation, or disabled visibility settings to third-party viewers', () => {
    // 1. Human actor's own crisis: notifies ONLY that human, never other hot-seat viewers who met them.
    const own = makeWorldPressureRoutingHarness();
    own.bus.emit('crisis:started', {
      crisisId: 'c-human',
      flavorId: 'plague',
      civId: 'human-both',
      cityIds: ['city-athens'],
    });
    assertExactDeliveries(
      own.deliveries,
      { 'human-both': { messageContains: 'Athens', type: 'warning' } },
      ['human-target-only', 'human-actor-only', 'human-unmet', 'ai-actor', 'ai-target'],
    );

    own.deliveries.length = 0;
    own.bus.emit('crisis:resolved', {
      crisisId: 'c-human',
      flavorId: 'plague',
      civId: 'human-both',
      outcome: 'contained',
    });
    assertExactDeliveries(
      own.deliveries,
      { 'human-both': { messageContains: 'contained', type: 'success' } },
      ['human-target-only', 'human-actor-only', 'human-unmet', 'ai-actor', 'ai-target'],
    );

    // 2. Spread and escalation exclusions: AI crisis:spread and crisis:escalated never fan out to third parties.
    const antiSpam = makeWorldPressureRoutingHarness();
    antiSpam.bus.emit('crisis:spread', {
      crisisId: 'c-1',
      fromCityId: 'city-carthage',
      toCityId: 'city-utica',
    });
    assertExactDeliveries(
      antiSpam.deliveries,
      { 'ai-target': { messageContains: 'has spread to Utica!', type: 'warning', expectMapTarget: true } },
      ['human-both', 'human-target-only', 'human-actor-only', 'human-unmet', 'ai-actor'],
    );

    antiSpam.deliveries.length = 0;
    antiSpam.bus.emit('crisis:escalated', {
      crisisId: 'c-1',
      civId: 'ai-target',
      foeName: 'The Ash Wyrm',
      stage: 'assaulting',
    });
    assertExactDeliveries(
      antiSpam.deliveries,
      { 'ai-target': { messageContains: 'The Ash Wyrm now assaults Carthage!', type: 'warning', expectMapTarget: true } },
      ['human-both', 'human-target-only', 'human-actor-only', 'human-unmet', 'ai-actor'],
    );

    // 3. Disabled settings: aiPressureVisibility=false suppresses third-party world-pressure crisis fan-out.
    for (const disabledSettings of [
      { aiPressureVisibility: false },
      { aiPressure: 'off' as const, aiPressureVisibility: false },
    ]) {
      const disabled = makeWorldPressureRoutingHarness(disabledSettings);
      disabled.bus.emit('crisis:started', {
        crisisId: 'c-off',
        flavorId: 'plague',
        civId: 'ai-target',
        cityIds: ['city-carthage'],
      });
      assertExactDeliveries(
        disabled.deliveries,
        { 'ai-target': { messageContains: 'Carthage', type: 'warning' } },
        ['human-both', 'human-target-only', 'human-actor-only', 'human-unmet', 'ai-actor'],
      );

      disabled.deliveries.length = 0;
      disabled.bus.emit('crisis:resolved', {
        crisisId: 'c-off',
        flavorId: 'plague',
        civId: 'ai-target',
        outcome: 'expired',
      });
      assertExactDeliveries(
        disabled.deliveries,
        { 'ai-target': { messageContains: 'has run its course.', type: 'info' } },
        ['human-both', 'human-target-only', 'human-actor-only', 'human-unmet', 'ai-actor'],
      );
    }
  });

  it('detects suppressed notifications, zero activity, duplicate fan-out, and hidden-viewer leaks', () => {
    const expected = {
      'human-both': { messageContains: 'Carthage', type: 'info' as const },
    };
    const forbidden = ['human-unmet'];

    // Suppressed / zero activity must fail.
    expect(() => assertExactDeliveries([], expected, forbidden)).toThrow(/suppressed/i);

    // Duplicate delivery to an eligible viewer must fail.
    const dup: RecordedDelivery = { civId: 'human-both', message: 'Plague reported in Carthage.', type: 'info', target: undefined };
    expect(() => assertExactDeliveries([dup, dup], expected, forbidden)).toThrow(/duplicate/i);

    // Hidden-viewer leak must fail.
    const leak: RecordedDelivery = { civId: 'human-unmet', message: 'Plague reported in Carthage.', type: 'info', target: undefined };
    expect(() => assertExactDeliveries([dup, leak], expected, forbidden)).toThrow(/hidden\/forbidden viewer "human-unmet"/i);
  });
});

interface SeedVolumeObservation {
  readonly seed: string;
  readonly rawQualifyingEvents: number;
  readonly byEvent: Readonly<Record<string, number>>;
  readonly routedByHumanViewer: Readonly<Record<string, number>>;
}

// Every event kind that can produce a world-pressure notification to a hot-seat
// viewer (#526 MR5/MR6/MR7's routers in notification-routing.ts): AI-targeted
// crisis:started/resolved (routeWorldPressureCrisisStarted/Resolved), the three
// interaction hooks (hunt-their-foe, exploit-weakness, sabotage-relief-discovered),
// and send-aid. Deliberately excludes crisis:spread and crisis:escalated -- MR5's
// anti-spam discipline is that those never get a world-pressure router at all (see
// routeWorldPressureCrisisStarted's doc comment), and a human's OWN crisis routes
// through the pre-existing routeCrisisStarted/routeCrisisResolved, which sink only
// to that civ's own owner (never fanned out to other hot-seat viewers), so it isn't
// "world-pressure" notification volume in the sense MR8's play-check cares about.
function countWorldPressureNotifications(seed: string): SeedVolumeObservation {
  let state = initializeScenario({
    seed, challenge: 'standard', turns: TURNS, mapSize: 'small',
    humanCount: 2, aiCount: 1, personalitySet: ['aggressive'],
  });
  state = {
    ...state,
    settings: { ...state.settings, aiPressure: 'full', aiPressureVisibility: true, aiCrisisInteractions: 'full' },
  };

  let count = 0;
  const byEvent: Record<string, number> = {
    'crisis:started(ai)': 0,
    'crisis:resolved(ai)': 0,
    'crisis:foe-hunted-by-ally': 0,
    'crisis:aid-sent': 0,
    'diplomacy:opportunistic-war': 0,
    'espionage:sabotage-relief-discovered': 0,
  };
  const bus = new EventBus();
  const aiIds = new Set(Object.values(state.civilizations).filter(c => !c.isHuman).map(c => c.id));
  const humanIds = new Set(Object.values(state.civilizations).filter(c => c.isHuman).map(c => c.id));
  const routedByHumanViewer: Record<string, number> = Object.fromEntries([...humanIds].sort().map(id => [id, 0]));

  bus.on('crisis:started', ({ civId }) => {
    if (aiIds.has(civId)) {
      count++;
      byEvent['crisis:started(ai)'] = (byEvent['crisis:started(ai)'] ?? 0) + 1;
    }
  });
  bus.on('crisis:resolved', ({ civId }) => {
    if (aiIds.has(civId)) {
      count++;
      byEvent['crisis:resolved(ai)'] = (byEvent['crisis:resolved(ai)'] ?? 0) + 1;
    }
  });
  bus.on('crisis:foe-hunted-by-ally', () => {
    count++;
    byEvent['crisis:foe-hunted-by-ally'] = (byEvent['crisis:foe-hunted-by-ally'] ?? 0) + 1;
  });
  bus.on('crisis:aid-sent', () => {
    count++;
    byEvent['crisis:aid-sent'] = (byEvent['crisis:aid-sent'] ?? 0) + 1;
  });
  bus.on('diplomacy:opportunistic-war', () => {
    count++;
    byEvent['diplomacy:opportunistic-war'] = (byEvent['diplomacy:opportunistic-war'] ?? 0) + 1;
  });
  bus.on('espionage:sabotage-relief-discovered', () => {
    count++;
    byEvent['espionage:sabotage-relief-discovered'] = (byEvent['espionage:sabotage-relief-discovered'] ?? 0) + 1;
  });

  // Also observe real routed world-pressure deliveries per human viewer without altering the
  // unmodified raw qualifying-event numerator/denominator formula below.
  let currentRef: GameState = state;
  const routeCtx = makePresentationContext({ state });
  routeCtx.session.getState = () => currentRef;
  routeCtx.deliver.mockImplementation((civId, message) => {
    if (!humanIds.has(civId)) return;
    if (
      message.includes('reported in ')
      || message.includes(' has contained ')
      || message.includes(' has weathered ')
      || message.includes(' has fended off ')
      || message.includes(' has recovered from ')
      || message.includes(' no longer faces ')
      || message.includes(' slew ')
      || message.includes(' sent aid to ')
      || message.includes(' while they were struggling with a crisis!')
      || message.includes(' caught sabotaging ')
    ) {
      routedByHumanViewer[civId] = (routedByHumanViewer[civId] ?? 0) + 1;
    }
  });
  registerFactionCrisisPresentation(bus, routeCtx);
  registerDiplomacyPresentation(bus, routeCtx);
  registerEspionagePresentation(bus, routeCtx);

  for (let round = 0; round < TURNS; round++) {
    // As in the campaign round (`runCampaignRound`): each step works on the copy `runCompletedRound` made (#1934).
    const completed = runCompletedRound(state, bus, {
      improvements: (current, eventBus) => published(eventBus, processImprovementTurns(current)),
      majors: (current, eventBus) => processNonHumanMajorRound(current, eventBus).state,
      world: (current, eventBus) => processTurn(current, eventBus),
    });
    if (!completed.ok) {
      throw new Error(`${seed}: round ${round + 1} failed`, { cause: completed.error });
    }
    state = workingStateOf(completed.state);
    currentRef = state;
    const commitErrors = completed.events.commitTo(bus);
    if (commitErrors.length > 0) {
      throw new Error(`${seed}: event commit failed`, { cause: commitErrors[0] });
    }
  }

  return {
    seed,
    rawQualifyingEvents: count,
    byEvent,
    routedByHumanViewer,
  };
}

// #526 MR8 play-check: a hot-seat viewer should see roughly <= 3 world-pressure log
// entries per turn on average, or the routers need further batching/coalescing (see
// the plan's MR8 acceptance criteria). This is a per-viewer UPPER BOUND: each router
// sinks at most once per viewer per qualifying event (never per-tick spam -- see the
// event list's doc comment above), so raw qualifying-event count across the run,
// divided by turns, is >= what any single hot-seat viewer actually sees.
describe('world pressure notification volume (#526 MR8)', () => {
  it('averages <= 3 world-pressure notifications per turn, pooled across seeds', () => {
    const observations = SEEDS.map(seed => countWorldPressureNotifications(seed));
    const totalCount = observations.reduce((sum, obs) => sum + obs.rawQualifyingEvents, 0);
    const denominator = SEEDS.length * TURNS;
    const perTurn = totalCount / denominator;

    // Verify the per-viewer routed upper-bound property on every seed.
    for (const obs of observations) {
      for (const viewerCount of Object.values(obs.routedByHumanViewer)) {
        expect(viewerCount).toBeLessThanOrEqual(obs.rawQualifyingEvents);
      }
    }

    console.log(JSON.stringify({
      check: 'world-pressure-notification-volume',
      numerator: totalCount,
      denominator,
      perTurn: Math.round(perTurn * 10000) / 10000,
      ceiling: 3,
      perSeed: observations,
    }));

    expect(denominator).toBe(180);
    expect(perTurn).toBeLessThanOrEqual(3);
  }, 180_000);
});
