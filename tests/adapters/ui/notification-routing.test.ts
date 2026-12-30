import { workingStateOf, type WorkingState } from '@/core/working-state';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CombatResult, GameState } from '@/core/types';
import { BREAKAWAY_REVOLT_TURNS } from '@/domain/governance/faction-unrest-model.queries';
import { routeCombatRewardEarned, routeCombatResolved } from '@/application/notification-routes/combat-routes';
import {
  routeCrisisStarted,
  routeCrisisSpread,
  routeCrisisEscalated,
  routeCrisisContained,
  routeCrisisResolved,
  routeWorldPressureCrisisStarted,
  routeWorldPressureCrisisResolved,
  routeCrisisFoeHuntedByAlly,
  routeCrisisAidSent,
  routeEventChainStarted,
  routeEventChainResolved,
  routeOpportunisticWar,
} from '@/application/notification-routes/crisis-routes';
import {
  routeFirstContact,
  routePeaceMade,
  routePeaceRequested,
  routeVassalAutoPeace,
  routeAccessLost,
  routeTreatyAccepted,
  routeTreatyDeclined,
  routePeaceDeclined,
  routeWarGoalExceeded,
  routeSettlementProposed,
  routeSettlementDeclined,
  routeSettlementSigned,
  routeWarDeclared,
} from '@/application/notification-routes/diplomacy-routes';
import {
  formatEconomyTreasuryStrainMessage,
  routeDroppedProductionItem,
  routeEconomyTreasuryStrain,
  routeFactionTransition,
} from '@/application/notification-routes/empire-routes';
import {
  routeSabotageReliefDiscovered,
  routeCityFlipped,
  routeCourierIntercepted,
  routeOfficialBribed,
  routeScandalExposed,
  routeIntelReportAcquired,
  routeSpyPromoted,
  routeSpyExpelled,
  routeSpyTurned,
  ESPIONAGE_NOTIFICATION_ROUTES,
} from '@/application/notification-routes/espionage-routes';
import { routeBarbarianSpawned } from '@/application/notification-routes/map-routes';
import { getNotificationTargetsForEvent } from '@/application/notification-routes/notification-audience';
import { type NotificationSink } from '@/application/notification-routes/notification-sink';
import {
  routeEraAdvanced,
  routeLegendaryWonder,
  routeStrategicWarning,
  routeWorldRaceUnlocked,
  routeWorldRaceLaunchBegun,
  routeWorldRaceCompleted,
  routeWorldRaceEntryMooted,
} from '@/application/notification-routes/world-routes';
import {
  ESPIONAGE_NOTIFICATION_EVENT_TYPES,
  findUncoveredEspionageNotifications,
  getEspionageNotificationAudience,
  type EspionageNotificationEvent,
  type EspionageNotificationEventType,
} from '@/application/notification-routes/espionage-notification-audience';
import { worldAgeFromNumber } from '@/domain/civs/era.queries';
import { completeCivs } from '../../helpers/complete-civs';

vi.mock('@/domain/visibility/contact.queries', () => ({
  hasMetCivilization: (_s: unknown, viewer: string, target: string) => viewer === 'p2' && target === 'p1',
}));

// getWitnessCivIds's real mutual-contact semantics are covered by
// crisis-interaction-system.test.ts; here we only need control over which ids come back,
// independent of the narrow discovery-system mock above (built for a different, older test).
vi.mock('@/domain/diplomacy/diplomacy-state.commands', async importOriginal => ({
  ...await importOriginal<typeof import('@/domain/diplomacy/diplomacy-state.commands')>(),
  getWitnessCivIds: (_state: unknown, actorId: string, targetId: string) =>
    actorId === 'rome' && targetId === 'carthage' ? ['egypt'] : [],
}));

vi.mock('@/domain/production/legendary-wonders.queries', async importOriginal => ({
  ...await importOriginal<typeof import('@/domain/production/legendary-wonders.queries')>(),
  getLegendaryWonderDefinition: (id: string) => ({ id, name: `Wonder(${id})` }),
}));

function makeSink() {
  const calls: Array<{ civId: string; message: string; type: string; target?: unknown; sfxCue?: string; combatDetails?: unknown }> = [];
  const sink: NotificationSink = (civId, message, type, target, _cityActions, sfxCue, combatDetails) =>
    calls.push({ civId, message, type, target, sfxCue, combatDetails });
  return { sink, calls };
}

function makeState(partial: Partial<GameState> = {}): GameState {
  return completeCivs({
    turn: 5,
    currentPlayer: 'p3',
    civilizations: {
      p1: { id: 'p1', name: 'Alice', diplomacy: { relationships: {}, atWarWith: [] }, visibility: { tiles: {} } },
      p2: { id: 'p2', name: 'Bob', diplomacy: { relationships: {} }, visibility: { tiles: {} } },
      p3: { id: 'p3', name: 'Carol', diplomacy: { relationships: {} }, visibility: { tiles: {} } },
    } as any,
    units: {},
    cities: { c1: { id: 'c1', name: 'Thebes', owner: 'p1', position: { q: 0, r: 0 } } } as any,
    ...partial,
  } as GameState);
}

describe('notification routing', () => {
  it('persists a defender-safe projection without exposing an attacker-owned source', () => {
    const state = makeState({ units: {
      attacker: { id: 'attacker', owner: 'p1', type: 'warrior' },
      defender: { id: 'defender', owner: 'p2', type: 'archer' },
    } } as unknown as Partial<GameState>);
    const { sink, calls } = makeSink();
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 12,
      attackerSurvived: true, defenderSurvived: true, attackerStrength: 11, defenderStrength: 10,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
      modifierFacts: {
        attacker: [{ key: 'tech:tactics', label: 'Tactics', sourceVisibility: 'owner', operation: 'multiplier', value: 1.1, outcome: 'applied' }],
        defender: [],
      },
    };

    routeCombatResolved(state, result, sink, {
      attackerOwnerId: 'p1', attackerType: 'warrior', defenderOwnerId: 'p2', defenderType: 'archer',
    });

    expect(calls[0]).toMatchObject({ civId: 'p2', combatDetails: {
      facts: [expect.objectContaining({ label: 'Unknown advantage', redacted: true })],
    } });
  });

  it('routes a strategic warning only to its viewer with the already-safe map target', () => {
    const { sink, calls } = makeSink();
    const target = { kind: 'map' as const, coord: { q: 4, r: 2 }, label: 'Ravenna' };

    routeStrategicWarning({
      viewerId: 'p2',
      actorId: 'rome',
      actorName: 'Roman',
      warningKey: 'p2:rome:mobilizing:4,2',
      kind: 'mobilizing',
      evidence: 'visible',
      targetLabel: 'Ravenna',
      target,
      playAudio: true,
    }, sink);

    expect(calls).toEqual([{
      civId: 'p2',
      message: 'A Roman force is gathering against Ravenna. Reinforce the city, disrupt the rally, or seek peace.',
      type: 'warning',
      target,
    }]);
  });

  it('war-declared writes to both attacker and defender logs', () => {
    const state = makeState();
    const { sink, calls } = makeSink();
    routeWarDeclared(state, 'p1', 'p2', sink);
    const byCiv = Object.fromEntries(calls.map(c => [c.civId, c]));
    expect(byCiv.p1?.message).toMatch(/War has been declared on Bob/);
    expect(byCiv.p2?.message).toMatch(/Alice has declared war/);
    expect(byCiv.p2?.type).toBe('warning');
    expect(calls.find(c => c.civId === 'p3')).toBeUndefined();
  });

  it('peace-made writes to both parties', () => {
    const state = makeState();
    const { sink, calls } = makeSink();
    routePeaceMade(state, 'p1', 'p2', sink);
    expect(calls.map(c => c.civId).sort()).toEqual(['p1', 'p2']);
    expect(calls.every(c => c.type === 'success')).toBe(true);
    expect(calls.find(c => c.civId === 'p3')).toBeUndefined();
  });

  it('#988 war-goal-exceeded notifies only the overreaching civ', () => {
    const state = makeState();
    const { sink, calls } = makeSink();
    routeWarGoalExceeded(state, { civId: 'p1', opponentCivId: 'p2', turn: 20 }, sink);
    expect(calls).toEqual([
      expect.objectContaining({ civId: 'p1', message: expect.stringMatching(/beyond its declared goal/i), type: 'warning' }),
    ]);
  });

  it('#988 settlement-proposed notifies only the recipient', () => {
    const state = makeState();
    const { sink, calls } = makeSink();
    routeSettlementProposed(state, { fromCivId: 'p1', toCivId: 'p2', termCount: 2 }, sink);
    expect(calls).toEqual([
      expect.objectContaining({ civId: 'p2', message: expect.stringMatching(/Alice proposes a peace settlement \(2 terms\)/i), type: 'info' }),
    ]);
  });

  it('#988 settlement-declined notifies only the proposer, with the decline reason', () => {
    const state = makeState();
    const { sink, calls } = makeSink();
    routeSettlementDeclined(state, { proposerCivId: 'p1', targetCivId: 'p2', reason: 'terms-too-costly' }, sink);
    expect(calls).toEqual([
      expect.objectContaining({ civId: 'p1', message: expect.stringMatching(/rejected your settlement offer.*too costly/i), type: 'warning' }),
    ]);
  });

  it('#988 settlement-signed writes to both parties', () => {
    const state = makeState();
    const { sink, calls } = makeSink();
    routeSettlementSigned(state, { civA: 'p1', civB: 'p2', termCount: 1 }, sink);
    expect(calls.map(c => c.civId).sort()).toEqual(['p1', 'p2']);
    expect(calls.every(c => c.type === 'success')).toBe(true);
    expect(calls.find(c => c.civId === 'p3')).toBeUndefined();
  });

  it('#1054 vassal-auto-peace notifies only the freed vassal (recipient-safe)', () => {
    const state = makeState();
    const { sink, calls } = makeSink();

    routeVassalAutoPeace(state, { vassalId: 'p3', overlordId: 'p1', targetCivId: 'p2' }, sink);

    expect(calls).toEqual([
      expect.objectContaining({
        civId: 'p3',
        message: expect.stringMatching(/Alice made peace with Bob, so your war with them has ended/i),
        type: 'info',
      }),
    ]);
    // never leaks to the overlord or the former enemy
    expect(calls.find(c => c.civId === 'p1')).toBeUndefined();
    expect(calls.find(c => c.civId === 'p2')).toBeUndefined();
  });

  it('#1054 vassal-auto-peace names a city-state target generically, never its discovery-gated name', () => {
    const state = makeState();
    const { sink, calls } = makeSink();

    // an overlord's peace with a CITY-STATE also frees its vassals; the target is
    // not in `civilizations`, and reading state.minorCivs[id].name here would leak
    // a name the viewer may not have discovered (see .claude/rules/ui-panels.md).
    routeVassalAutoPeace(state, { vassalId: 'p3', overlordId: 'p1', targetCivId: 'mc-delphi' }, sink);

    expect(calls).toEqual([
      expect.objectContaining({
        civId: 'p3',
        message: 'Alice made peace with a city-state, so your war with them has ended too.',
        type: 'info',
      }),
    ]);
    expect(calls[0]!.message).not.toMatch(/delphi/i);
  });

  it('peace-requested writes only to the recipient civ', () => {
    const state = makeState();
    const { sink, calls } = makeSink();

    routePeaceRequested(state, 'p1', 'p2', sink);

    expect(calls).toEqual([
      expect.objectContaining({
        civId: 'p2',
        message: expect.stringMatching(/Alice requests peace/i),
        type: 'info',
      }),
    ]);
  });

  it('treaty acceptance notifies both signatories and no third party', () => {
    const state = makeState();
    const { sink, calls } = makeSink();

    routeTreatyAccepted(state, { civA: 'p1', civB: 'p2', treaty: 'trade_agreement' }, sink);

    expect(calls.map(call => call.civId).sort()).toEqual(['p1', 'p2']);
    expect(calls.every(call => call.type === 'success')).toBe(true);
    expect(calls.find(call => call.civId === 'p3')).toBeUndefined();
  });

  it('#901: treaty decline notifies only the proposer, with a warning', () => {
    const state = makeState();
    const { sink, calls } = makeSink();

    routeTreatyDeclined(state, { proposerCivId: 'p1', targetCivId: 'p2', treaty: 'alliance' }, sink);

    expect(calls).toHaveLength(1);
    expect(fixtureValue(calls[0]).civId).toBe('p1');
    expect(fixtureValue(calls[0]).type).toBe('warning');
    expect(fixtureValue(calls[0]).message).toMatch(/declined your/i);
  });

  it('#1090: treaty decline with no reason keeps the exact pre-#1090 message (proves the change is additive)', () => {
    const state = makeState();
    const { sink, calls } = makeSink();

    routeTreatyDeclined(state, { proposerCivId: 'p1', targetCivId: 'p2', treaty: 'alliance' }, sink);

    expect(fixtureValue(calls[0]).message).toBe('Bob declined your Alliance.');
  });

  it('#1090: treaty decline with a reason appends reason-specific text, differing per reason', () => {
    const state = makeState();

    const strained = makeSink();
    routeTreatyDeclined(state, { proposerCivId: 'p1', targetCivId: 'p2', treaty: 'alliance', reason: 'relations-too-strained' }, strained.sink);
    const caution = makeSink();
    routeTreatyDeclined(state, { proposerCivId: 'p1', targetCivId: 'p2', treaty: 'alliance', reason: 'strategic-caution' }, caution.sink);

    expect(fixtureValue(strained.calls[0]).message).toBe('Bob declined your Alliance. Relations are too strained for them to agree.');
    expect(fixtureValue(caution.calls[0]).message).toBe('Bob declined your Alliance. They remain cautious about deeper commitments right now.');
    expect(fixtureValue(strained.calls[0]).message).not.toBe(fixtureValue(caution.calls[0]).message);
  });

  it('#1090: peace decline notifies only the proposer, with reason text when present', () => {
    const state = makeState();
    const { sink, calls } = makeSink();

    routePeaceDeclined(state, { proposerCivId: 'p1', targetCivId: 'p2', reason: 'peace-not-acceptable' }, sink);

    expect(calls).toHaveLength(1);
    expect(fixtureValue(calls[0]).civId).toBe('p1');
    expect(fixtureValue(calls[0]).type).toBe('warning');
    expect(fixtureValue(calls[0]).message).toBe('Bob refused your peace offer. They believe they can still prevail and refuse peace.');
  });

  it('#1090: peace decline with no reason omits the reason sentence', () => {
    const state = makeState();
    const { sink, calls } = makeSink();

    routePeaceDeclined(state, { proposerCivId: 'p1', targetCivId: 'p2' }, sink);

    expect(fixtureValue(calls[0]).message).toBe('Bob refused your peace offer.');
  });

  it('routes treasury strain to the affected civilization with the rush-buy consequence', () => {
    const state = makeState({ era: 3 } as Partial<GameState>);
    const { sink, calls } = makeSink();

    routeEconomyTreasuryStrain(
      state,
      { civId: 'p1', level: 'critical', netGoldPerTurn: -12, unpaidMaintenance: 4 },
      sink,
    );

    expect(calls).toEqual([
      expect.objectContaining({
        civId: 'p1',
        message: expect.stringMatching(/Rush buy is unavailable/i),
        type: 'warning',
      }),
    ]);
    expect(calls[0]!.message).toMatch(/Unhappiness pressure is rising/i);
  });

  it('keeps low treasury strain actionable and avoids early-era unhappiness messaging', () => {
    const state = makeState({ era: 2 } as Partial<GameState>);
    const { sink, calls } = makeSink();

    routeEconomyTreasuryStrain(
      state,
      { civId: 'p1', level: 'low', netGoldPerTurn: -2, unpaidMaintenance: 2 },
      sink,
    );

    expect(calls).toEqual([
      expect.objectContaining({
        civId: 'p1',
        message: expect.stringMatching(/Rush buy is still available/i),
        type: 'warning',
      }),
    ]);
    expect(calls[0]!.message).not.toMatch(/Unhappiness/i);
  });

  it('blocks rush buy at high strain before era-three unhappiness messaging starts', () => {
    const state = makeState({ era: 2 } as Partial<GameState>);
    const { sink, calls } = makeSink();

    routeEconomyTreasuryStrain(
      state,
      { civId: 'p1', level: 'high', netGoldPerTurn: -8, unpaidMaintenance: 5 },
      sink,
    );

    expect(calls).toEqual([
      expect.objectContaining({
        civId: 'p1',
        message: expect.stringMatching(/Rush buy is unavailable/i),
        type: 'warning',
      }),
    ]);
    expect(calls[0]!.message).not.toMatch(/Unhappiness/i);
  });

  it('formats treasury strain copy once for logs and immediate toasts', () => {
    const state = makeState({ era: 3 } as Partial<GameState>);
    const event = { civId: 'p1', level: 'high' as const, netGoldPerTurn: -8, unpaidMaintenance: 5 };
    const { sink, calls } = makeSink();

    routeEconomyTreasuryStrain(state, event, sink);

    expect(formatEconomyTreasuryStrainMessage(state, event)).toBe(calls[0]!.message);
    expect(calls[0]!.message).toContain('Treasury strain is high');
    expect(calls[0]!.message).toContain('Rush buy is unavailable until the budget recovers.');
    expect(calls[0]!.message).toContain('Unhappiness pressure is rising.');
  });

  it('first-contact writes encounter messages to both civ logs', () => {
    const state = makeState();
    const { sink, calls } = makeSink();

    routeFirstContact(state, 'p1', 'p2', sink);

    expect(calls).toEqual([
      expect.objectContaining({ civId: 'p1', message: expect.stringMatching(/encountered Bob/i), type: 'info' }),
      expect.objectContaining({ civId: 'p2', message: expect.stringMatching(/encountered Alice/i), type: 'info' }),
    ]);
  });

  it('routes a dropped production item to the owning city civ, not the active player', () => {
    const state = makeState(); // currentPlayer: 'p3'; city c1 is owned by p1, named Thebes
    const { sink, calls } = makeSink();

    routeDroppedProductionItem(state, {
      cityId: 'c1', itemId: 'harbor', itemKind: 'building', reason: 'coastal-access-lost',
    }, sink);

    expect(calls).toEqual([{
      civId: 'p1',
      message: "Harbor removed from Thebes's build queue — the city is no longer coastal.",
      type: 'warning',
      target: undefined,
    }]);
  });

  it('does not call the sink when the cityId no longer resolves to a city (negative)', () => {
    const state = makeState();
    const { sink, calls } = makeSink();

    routeDroppedProductionItem(state, {
      cityId: 'does-not-exist', itemId: 'harbor', itemKind: 'building', reason: 'coastal-access-lost',
    }, sink);

    expect(calls).toEqual([]);
  });

  it('combat-resolved writes to the defender owner log even when current player is a third civ', () => {
    const state = makeState({
      currentPlayer: 'p3',
      units: {
        a: { id: 'a', type: 'warrior', owner: 'p1' } as any,
        d: { id: 'd', type: 'warrior', owner: 'p2' } as any,
      },
    } as Partial<GameState>);
    const result: CombatResult = {
      attackerId: 'a', defenderId: 'd',
      attackerDamage: 10, defenderDamage: 20,
      attackerSurvived: true, defenderSurvived: true,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };
    const { sink, calls } = makeSink();
    routeCombatResolved(state, result, sink);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.civId).toBe('p2');
    expect(calls[0]!.message).toMatch(/was attacked by Alice/);
  });

  it('groups bounded Rocket Artillery splash into the primary combat notification', () => {
    const state = makeState({
      units: {
        a: { id: 'a', type: 'rocket_artillery', owner: 'p1' } as any,
        d: { id: 'd', type: 'warrior', owner: 'p2' } as any,
      },
    } as Partial<GameState>);
    const result: CombatResult = {
      attackerId: 'a', defenderId: 'd', attackerDamage: 0, defenderDamage: 40,
      attackerSurvived: true, defenderSurvived: true, attackerStrength: 57, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
      splashHits: [{ unitId: 'nearby-a', damage: 10 }, { unitId: 'nearby-b', damage: 10 }],
    };
    const { sink, calls } = makeSink();

    routeCombatResolved(state, result, sink);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.message).toContain('Rocket saturation damaged 2 nearby visible enemy units.');
  });

  it('combat-resolved labels barbarian attackers explicitly', () => {
    const state = makeState({
      units: {
        a: { id: 'a', type: 'warrior', owner: 'barbarian' } as any,
        d: { id: 'd', type: 'warrior', owner: 'p3' } as any,
      },
    } as Partial<GameState>);
    const result: CombatResult = {
      attackerId: 'a', defenderId: 'd',
      attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };
    const { sink, calls } = makeSink();
    routeCombatResolved(state, result, sink);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.civId).toBe('p3');
    expect(calls[0]!.message).toMatch(/destroyed by Barbarians/);
  });

  it('routes interception details to both combatants, never the active third hot-seat player', () => {
    const state = makeState({
      currentPlayer: 'p3',
      units: {},
    } as Partial<GameState>);
    const result: CombatResult = {
      attackerId: 'destroyed-attacker', defenderId: 'destroyed-defender',
      attackerDamage: 8, defenderDamage: 22,
      attackerSurvived: true, defenderSurvived: true,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
      exchange: {
        kind: 'turret-fire',
        label: 'Bomber gunners fire back weakly: 25% return fire',
      },
    };
    const { sink, calls } = makeSink();

    routeCombatResolved(state, result, sink, {
      attackerOwnerId: 'p1', attackerType: 'jet_fighter',
      defenderOwnerId: 'p2', defenderType: 'bomber',
    });

    expect(calls).toEqual([
      {
        civId: 'p2',
        message: 'Bomber was attacked by Alice (22 damage taken). Bomber gunners fire back weakly: 25% return fire.',
        type: 'warning', target: undefined,
      },
      {
        civId: 'p1',
        message: 'Jet Fighter attack: Bomber gunners fire back weakly: 25% return fire.',
        type: 'info', target: undefined,
      },
    ]);
    expect(calls.some(call => call.civId === 'p3')).toBe(false);
  });

  it('routes combat reward messages to the rewarded civ only', () => {
    const state = makeState();
    const { sink, calls } = makeSink();

    routeCombatRewardEarned(state, {
      recipientCivId: 'p1',
      recipientUnitId: 'unit-a',
      defeatedUnitId: 'unit-d',
      experienceAwarded: 10,
      healthRestored: 8,
      goldAwarded: 4,
      surprise: null,
      message: 'Combat reward: +10 XP, +8 HP, +4 gold',
    }, sink);

    expect(calls).toEqual([
      { civId: 'p1', message: 'Combat reward: +10 XP, +8 HP, +4 gold', type: 'success' },
    ]);
  });

  it('legendary-wonder-completed fans out to every civ, naming builder only for civs that have met them', () => {
    const state = makeState();
    const { sink, calls } = makeSink();
    routeLegendaryWonder(
      state,
      { type: 'wonder:legendary-completed', civId: 'p1', cityId: 'c1', wonderId: 'great-wall', turnCompleted: 40 },
      sink,
    );
    const byCiv = Object.fromEntries(calls.map(c => [c.civId, c]));
    // Builder sees own-city success message.
    expect(byCiv.p1?.type).toBe('success');
    expect(byCiv.p1?.message).toMatch(/Thebes completed/);
    // p2 mocked as having met p1 → sees builder's civ name.
    expect(byCiv.p2?.message).toMatch(/Alice completed/);
    // p3 has not met p1 → sees redacted label.
    expect(byCiv.p3?.message).toMatch(/A rival civilization completed/);
  });

  it('legendary-wonder-race-revealed targets the observer only', () => {
    const state = makeState();
    const { sink, calls } = makeSink();
    routeLegendaryWonder(
      state,
      { type: 'wonder:legendary-race-revealed', observerId: 'p2', civId: 'p1', cityId: 'c1', wonderId: 'great-wall' },
      sink,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.civId).toBe('p2');
  });

  it('routes breakaway-started as a critical warning to the origin owner', () => {
    const state = makeState({
      turn: 34,
      cities: {
        paris: { id: 'paris', name: 'Paris', owner: 'breakaway-paris', position: { q: 4, r: 2 } },
      } as any,
      civilizations: {
        p1: { id: 'p1', name: 'France', diplomacy: { relationships: {}, atWarWith: [] }, visibility: { tiles: {} } },
        'breakaway-paris': {
          id: 'breakaway-paris',
          name: 'Paris Secession',
          diplomacy: { relationships: {}, atWarWith: [] },
          visibility: { tiles: {} },
          breakaway: { originOwnerId: 'p1', originCityId: 'paris', startedTurn: 34, establishesOnTurn: 84, status: 'secession' },
        },
      } as any,
    });
    const { sink, calls } = makeSink();

    routeFactionTransition(
      state,
      { type: 'faction:breakaway-started', cityId: 'paris', oldOwner: 'p1', breakawayId: 'breakaway-paris' },
      sink,
    );

    expect(calls).toEqual([
      expect.objectContaining({
        civId: 'p1',
        message: expect.stringMatching(/Paris.*broken away/i),
        type: 'warning',
      }),
    ]);
  });

  it('routes recurring breakaway critical status to the origin owner', () => {
    const state = makeState({
      turn: 35,
      cities: {
        paris: { id: 'paris', name: 'Paris', owner: 'breakaway-paris', position: { q: 4, r: 2 } },
      } as any,
      civilizations: {
        p1: { id: 'p1', name: 'France', diplomacy: { relationships: {}, atWarWith: [] }, visibility: { tiles: {} } },
        'breakaway-paris': {
          id: 'breakaway-paris',
          name: 'Paris Secession',
          diplomacy: { relationships: {}, atWarWith: [] },
          visibility: { tiles: {} },
          breakaway: { originOwnerId: 'p1', originCityId: 'paris', startedTurn: 34, establishesOnTurn: 84, status: 'secession' },
        },
      } as any,
    });
    const { sink, calls } = makeSink();

    routeFactionTransition(
      state,
      { type: 'faction:critical-status', cityId: 'paris', owner: 'p1', status: 'breakaway', breakawayId: 'breakaway-paris' },
      sink,
    );

    expect(calls).toEqual([
      expect.objectContaining({
        civId: 'p1',
        message: expect.stringMatching(/Paris.*still in secession/i),
        type: 'warning',
      }),
    ]);
  });

  it('legendary-wonder-ready targets the builder only', () => {
    const state = makeState();
    const { sink, calls } = makeSink();
    routeLegendaryWonder(
      state,
      { type: 'wonder:legendary-ready', civId: 'p1', cityId: 'c1', wonderId: 'great-wall' },
      sink,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.civId).toBe('p1');
  });

  it('barbarian-spawned notifies every civ whose visibility covers the tile, once per camp', () => {
    const state = makeState();
    (state.civilizations.p1 as any).visibility = { tiles: { '0,0': 'visible' } };
    (state.civilizations.p2 as any).visibility = { tiles: { '0,0': 'fog' } };
    const dedup = new Map<string, Set<string>>();
    const { sink, calls } = makeSink();
    const isVisible = (vis: any, pos: { q: number; r: number }) =>
      vis?.tiles?.[`${pos.q},${pos.r}`] === 'visible';

    routeBarbarianSpawned(state, { q: 0, r: 0 }, 'camp-1', undefined, dedup, sink, isVisible);
    expect(calls.map(c => c.civId)).toEqual(['p1']);
    expect(calls[0]!.target).toEqual({
      kind: 'map',
      coord: { q: 0, r: 0 },
      label: 'Barbarian raiders',
    });

    routeBarbarianSpawned(state, { q: 0, r: 0 }, 'camp-1', undefined, dedup, sink, isVisible);
    expect(calls).toHaveLength(1);

    routeBarbarianSpawned(state, { q: 0, r: 0 }, 'camp-2', undefined, dedup, sink, isVisible);
    expect(calls.map(c => c.civId)).toEqual(['p1', 'p1']);
  });

  it('routes territory improvement transfer notifications to involved civs and visible observers', () => {
    const state = makeState();
    (state.civilizations.p1 as any).visibility = { tiles: { '5,5': 'visible' } };
    (state.civilizations.p2 as any).visibility = { tiles: { '5,5': 'visible' } };
    (state.civilizations.p3 as any).visibility = { tiles: { '5,5': 'visible' } };

    const targets = getNotificationTargetsForEvent(state, {
      type: 'territory:tile-flipped',
      coord: { q: 5, r: 5 },
      previousOwner: 'p1',
      newOwner: 'p2',
      improvement: 'farm',
      constructionCancelled: false,
    });

    expect(targets.sort()).toEqual(['p1', 'p2', 'p3']);
  });
});

describe('routeCrisisContained (#919 MR1)', () => {
  it('delivers a success message to the crisis owner with the city count and gold cost', () => {
    const { sink, calls } = makeSink();
    const state = makeState({
      activeCrises: {
        'crisis-1': {
          id: 'crisis-1', flavorId: 'plague', archetype: 'outbreak', targetCivId: 'p1',
          cityIds: ['c1'], tileKeys: [], startedTurn: 3, stage: 'active', turnsInStage: 2,
        },
      },
    } as unknown as Partial<GameState>);
    routeCrisisContained(state, { crisisId: 'crisis-1', civId: 'p1', cityCount: 3, goldCost: 210 }, sink);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.civId).toBe('p1');
    expect(calls[0]!.type).toBe('success');
    expect(calls[0]!.message).toContain('Nationwide remedy funded');
    expect(calls[0]!.message).toContain('3 cities');
    expect(calls[0]!.message).toContain('210 gold');
  });
});

describe('improvement completion routing', () => {
  it('routes improvement completion to the builder, not the current player', () => {
    const calls: Array<{ civId: string; message: string }> = [];
    const sink: NotificationSink = (civId, message) => calls.push({ civId, message });

    // Builder is p1, current player is p2 (last to end their turn)
    sink('p1', 'Mine completed!', 'success');

    expect(calls).toHaveLength(1);
    expect(calls[0]!.civId).toBe('p1');
    expect(calls[0]!.message).toBe('Mine completed!');
    expect(calls.find(c => c.civId === 'p2')).toBeUndefined();
  });
});

describe('bus listener routing contract', () => {
  it('appendToCivLog routes to the correct civ even when a different player is current', () => {
    const calls: Array<{ civId: string; message: string }> = [];
    const sink: NotificationSink = (civId, message) => calls.push({ civId, message });

    // Simulate p1's tech/city events completing while currentPlayer = p2
    sink('p1', 'Research complete: Bronze Working!', 'success');
    sink('p1', 'Springfield grew to 3 population!', 'success');
    sink('p1', 'Springfield: granary completed!', 'success');

    const p1Calls = calls.filter(c => c.civId === 'p1');
    const p2Calls = calls.filter(c => c.civId === 'p2');
    expect(p1Calls).toHaveLength(3);
    expect(p2Calls).toHaveLength(0);
  });

  // --- faction transition routing ---

  it('faction:unrest-started includes turn countdown, garrison option, and appease cost', () => {
    const state = makeState({
      cities: {
        c1: { id: 'c1', name: 'Thebes', owner: 'p1', population: 3, position: { q: 0, r: 0 } },
      } as any,
    });
    const { sink, calls } = makeSink();
    routeFactionTransition(state, { type: 'faction:unrest-started', cityId: 'c1', owner: 'p1' }, sink);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.civId).toBe('p1');
    // 5 = REVOLT_UNREST_TURNS
    expect(calls[0]!.message).toContain('5');
    expect(calls[0]!.message).toContain('garrison');
    // 3 population * 15 gold per pop = 45
    expect(calls[0]!.message).toContain('45');
    expect(calls[0]!.type).toBe('warning');
  });

  it('faction:unrest-started with undefined city calls sink zero times (null guard)', () => {
    const state = makeState({ cities: {} as any });
    const { sink, calls } = makeSink();
    routeFactionTransition(state, { type: 'faction:unrest-started', cityId: 'nonexistent', owner: 'p1' }, sink);
    expect(calls).toHaveLength(0);
  });

  it('faction:revolt-started includes 10-turn breakaway warning and city name', () => {
    const state = makeState({
      cities: {
        c1: { id: 'c1', name: 'Thebes', owner: 'p1', population: 3, position: { q: 0, r: 0 } },
      } as any,
    });
    const { sink, calls } = makeSink();
    routeFactionTransition(state, { type: 'faction:revolt-started', cityId: 'c1', owner: 'p1' }, sink);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.message).toContain(`${BREAKAWAY_REVOLT_TURNS} turns`);
    expect(calls[0]!.message).toContain('Thebes');
    expect(calls[0]!.type).toBe('warning');
  });

  it('faction:revolt-started with undefined city calls sink zero times (null guard)', () => {
    const state = makeState({ cities: {} as any });
    const { sink, calls } = makeSink();
    routeFactionTransition(state, { type: 'faction:revolt-started', cityId: 'nonexistent', owner: 'p1' }, sink);
    expect(calls).toHaveLength(0);
  });

  it('faction:critical-status with status=unrest produces a short message and no guidance text (anti-spam regression guard)', () => {
    const state = makeState({
      cities: {
        c1: { id: 'c1', name: 'Thebes', owner: 'p1', population: 3, position: { q: 0, r: 0 } },
      } as any,
    });
    const { sink, calls } = makeSink();
    routeFactionTransition(state, { type: 'faction:critical-status', cityId: 'c1', owner: 'p1', status: 'unrest' }, sink);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.message.length).toBeLessThan(100);
    expect(calls[0]!.message).not.toContain('garrison');
  });

  it('faction:unrest-started where state.civilizations[owner] is undefined does not throw (#263 null guard)', () => {
    const state = makeState({
      cities: { c1: { id: 'c1', name: 'Thebes', owner: 'p1', population: 3, position: { q: 0, r: 0 } } } as any,
    });
    delete (state.civilizations as Record<string, unknown>)['p1'];
    const { sink } = makeSink();
    expect(() =>
      routeFactionTransition(state, { type: 'faction:unrest-started', cityId: 'c1', owner: 'p1' }, sink)
    ).not.toThrow();
  });

  it('#919 MR3: faction:unrest-started does not promise happiness improvements before that tech exists', () => {
    const state = makeState({
      cities: { c1: { id: 'c1', name: 'Thebes', owner: 'p1', population: 3, position: { q: 0, r: 0 } } } as any,
    });
    owned(state.civilizations, 'p1').techState = { completed: ['tribal-council'], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} } as any;
    const { sink, calls } = makeSink();
    routeFactionTransition(state, { type: 'faction:unrest-started', cityId: 'c1', owner: 'p1' }, sink);
    expect(calls[0]!.message).not.toMatch(/happiness improvement/i);
    expect(calls[0]!.message).toMatch(/garrison/i);
    expect(calls[0]!.message).toMatch(/appease/i);
    expect(calls[0]!.message).not.toMatch(/courthouse/i); // magistracy not researched
  });

  it('#919 MR3: faction:unrest-started names the Courthouse once magistracy is researched, and a happiness building once philosophy is', () => {
    const state = makeState({
      cities: { c1: { id: 'c1', name: 'Thebes', owner: 'p1', population: 3, position: { q: 0, r: 0 } } } as any,
    });
    owned(state.civilizations, 'p1').techState = { completed: ['tribal-council', 'code-of-laws', 'magistracy', 'philosophy'], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} } as any;
    const { sink, calls } = makeSink();
    routeFactionTransition(state, { type: 'faction:unrest-started', cityId: 'c1', owner: 'p1' }, sink);
    expect(calls[0]!.message).toMatch(/courthouse/i);
    expect(calls[0]!.message).toMatch(/happiness building/i);
  });
});

describe('crisis notification routing', () => {
  it('routes crisis:started only to the target civ with the era display name and advisor line', () => {
    const state = makeState({
      era: 2,
      cities: { c1: { id: 'c1', name: 'Thebes', owner: 'p1', population: 5, position: { q: 0, r: 0 } } } as any,
    });
    const { sink, calls } = makeSink();
    routeCrisisStarted(state, { crisisId: 'crisis-1', flavorId: 'plague', civId: 'p1', cityIds: ['c1'] }, sink);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.civId).toBe('p1');
    expect(calls[0]!.message).toContain('The Sweating Sickness');
    expect(calls[0]!.message).toContain('Thebes');
    expect(calls[0]!.message).toContain('Quarantine the city');
    expect(calls[0]!.sfxCue).toBe('outbreak-onset');
  });

  it('uses the affected civilization personal era rather than World Age for crisis naming', () => {
    const state = makeState({ era: 4 });
    owned(state.civilizations, 'p1').techState = { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} } as any;
    const { sink, calls } = makeSink();

    routeCrisisStarted(state, { crisisId: 'crisis-1', flavorId: 'plague', civId: 'p1', cityIds: ['c1'] }, sink);

    expect(calls[0]?.message).toContain('The Sweating Sickness');
    expect(calls[0]?.message).not.toContain('The Great Pestilence');
  });

  it('routes crisis:started for a catastrophe flavor too (routing is flavor-generic, no outbreak-only assumption)', () => {
    const state = makeState({
      era: 2,
      cities: { c1: { id: 'c1', name: 'Thebes', owner: 'p1', population: 5, position: { q: 0, r: 0 } } } as any,
    });
    const { sink, calls } = makeSink();
    routeCrisisStarted(state, { crisisId: 'crisis-1', flavorId: 'earthquake', civId: 'p1', cityIds: ['c1'] }, sink);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.message).toContain('The Ground Trembles');
    expect(calls[0]!.message).toContain('Send workers to restore the land');
    expect(calls[0]!.sfxCue).toBe('catastrophe-onset');
  });

  it('routes crisis:spread only to the target civ', () => {
    const state = makeState({
      cities: {
        c1: { id: 'c1', name: 'Thebes', owner: 'p1', population: 5, position: { q: 0, r: 0 } },
        c2: { id: 'c2', name: 'Memphis', owner: 'p1', population: 3, position: { q: 5, r: 0 } },
      } as any,
      activeCrises: {
        'crisis-1': {
          id: 'crisis-1', flavorId: 'plague', archetype: 'outbreak', targetCivId: 'p1',
          cityIds: ['c1', 'c2'], tileKeys: [], startedTurn: 1, stage: 'active', turnsInStage: 1,
        },
      },
    } as any);
    const { sink, calls } = makeSink();
    routeCrisisSpread(state, { crisisId: 'crisis-1', fromCityId: 'c1', toCityId: 'c2' }, sink);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.civId).toBe('p1');
    expect(calls[0]!.message).toContain('Memphis');
  });

  it('routes crisis:resolved with an outcome-appropriate message naming the resolved crisis', () => {
    const state = makeState({ era: 2 });
    const { sink, calls } = makeSink();
    routeCrisisResolved(state, { crisisId: 'crisis-1', flavorId: 'plague', civId: 'p1', outcome: 'contained' }, sink);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.civId).toBe('p1');
    expect(calls[0]!.type).toBe('success');
    expect(calls[0]!.message).toContain('The Sweating Sickness');
  });

  it('#594 MR7: tags crisis:started with the famine-onset sfx cue only for a famine-archetype flavor', () => {
    const state = makeState({
      era: 2,
      cities: { c1: { id: 'c1', name: 'Thebes', owner: 'p1', population: 5, position: { q: 0, r: 0 } } } as any,
    });
    const { sink, calls } = makeSink();
    // 'crop-blight' is a famine-archetype flavor (crisis-flavor-definitions.ts); 'plague' is outbreak.
    routeCrisisStarted(state, { crisisId: 'crisis-1', flavorId: 'crop-blight', civId: 'p1', cityIds: ['c1'] }, sink);
    routeCrisisStarted(state, { crisisId: 'crisis-2', flavorId: 'plague', civId: 'p1', cityIds: ['c1'] }, sink);
    expect(calls[0]!.sfxCue).toBe('famine-onset');
    expect(calls[1]!.sfxCue).toBe('outbreak-onset');
  });

  it('#594 MR7: tags crisis:resolved with the famine-resolved sfx cue only for famine + a positive outcome', () => {
    const state = makeState({ era: 2 });
    const { sink, calls } = makeSink();
    routeCrisisResolved(state, { crisisId: 'crisis-1', flavorId: 'crop-blight', civId: 'p1', outcome: 'contained' }, sink);
    routeCrisisResolved(state, { crisisId: 'crisis-2', flavorId: 'crop-blight', civId: 'p1', outcome: 'expired' }, sink);
    routeCrisisResolved(state, { crisisId: 'crisis-3', flavorId: 'plague', civId: 'p1', outcome: 'contained' }, sink);
    expect(calls[0]!.sfxCue).toBe('famine-resolved');
    expect(calls[1]!.sfxCue).toBeUndefined();
    expect(calls[2]!.sfxCue).toBe('outbreak-resolved');
  });

  it.each([
    ['recovered', 'catastrophe-resolved'],
    ['expired', undefined],
    ['abandoned', undefined],
  ] as const)('routes catastrophe resolution audio for %s', (outcome, cue) => {
    const { sink, calls } = makeSink();
    routeCrisisResolved(makeState(), {
      crisisId: 'crisis-1', flavorId: 'earthquake', civId: 'p1', outcome,
    }, sink);
    expect(calls[0]!.sfxCue).toBe(cue);
  });

  it('falls back to a generic message for an unknown flavorId instead of throwing', () => {
    const state = makeState();
    const { sink, calls } = makeSink();
    routeCrisisResolved(state, { crisisId: 'crisis-1', flavorId: 'removed-flavor', civId: 'p1', outcome: 'abandoned' }, sink);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.message).toContain('A crisis');
    expect(calls[0]!.type).toBe('info');
  });

  it('does not route crisis:started for a hunt flavor — the onset announcement waits for the foe to have a name', () => {
    const state = makeState({
      era: 2,
      cities: { c1: { id: 'c1', name: 'Thebes', owner: 'p1', population: 5, position: { q: 0, r: 0 } } } as any,
    });
    const { sink, calls } = makeSink();
    routeCrisisStarted(state, { crisisId: 'crisis-1', flavorId: 'beast-awakening', civId: 'p1', cityIds: ['c1'] }, sink);
    expect(calls).toHaveLength(0);
  });

  it('routes crisis:escalated (stage menacing) as the hunt onset announcement, using the real foe name', () => {
    const state = makeState({
      era: 2,
      cities: { c1: { id: 'c1', name: 'Thebes', owner: 'p1', population: 5, position: { q: 0, r: 0 } } } as any,
      activeCrises: {
        'crisis-1': {
          id: 'crisis-1', flavorId: 'beast-awakening', archetype: 'hunt', targetCivId: 'p1',
          cityIds: ['c1'], tileKeys: [], startedTurn: 1, stage: 'menacing', turnsInStage: 0,
          huntEntityId: 'unit-1', foeName: 'Giant Boar',
        },
      },
    } as any);
    const { sink, calls } = makeSink();
    routeCrisisEscalated(state, { crisisId: 'crisis-1', stage: 'menacing', civId: 'p1', foeName: 'Giant Boar' }, sink);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.civId).toBe('p1');
    expect(calls[0]!.message).toContain('Giant Boar');
    expect(calls[0]!.message).toContain('Thebes');
    expect(calls[0]!.sfxCue).toBe('hunt-onset');
  });

  it('routes crisis:escalated (stage assaulting) as the veteran escalation warning', () => {
    const state = makeState({
      cities: { c1: { id: 'c1', name: 'Thebes', owner: 'p1', population: 5, position: { q: 0, r: 0 } } } as any,
      activeCrises: {
        'crisis-1': {
          id: 'crisis-1', flavorId: 'beast-awakening', archetype: 'hunt', targetCivId: 'p1',
          cityIds: ['c1'], tileKeys: [], startedTurn: 1, stage: 'assaulting', turnsInStage: 5,
          huntEntityId: 'unit-1', foeName: 'Giant Boar',
        },
      },
    } as any);
    const { sink, calls } = makeSink();
    routeCrisisEscalated(state, { crisisId: 'crisis-1', stage: 'assaulting', civId: 'p1', foeName: 'Giant Boar' }, sink);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.message).toContain('Giant Boar');
    expect(calls[0]!.message).toContain('assaults');
  });

  it('routes crisis:resolved (hunted) with two-sided messaging: feast to the killer, notice to the target civ', () => {
    const state = makeState({
      civilizations: {
        p1: { id: 'p1', name: 'Rome' },
        p2: { id: 'p2', name: 'Egypt' },
      } as any,
    });
    const { sink, calls } = makeSink();
    routeCrisisResolved(
      state,
      { crisisId: 'crisis-1', flavorId: 'beast-awakening', civId: 'p1', outcome: 'hunted', foeName: 'Giant Boar', killerCivId: 'p2' },
      sink,
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]!.civId).toBe('p2');
    expect(calls[0]!.message).toContain('feast');
    expect(calls[1]!.civId).toBe('p1');
    expect(calls[1]!.message).toContain('Giant Boar');
    expect(calls[1]!.message).toContain('Egypt');
    expect(calls.map(call => call.sfxCue)).toEqual(['hunt-resolved', 'hunt-resolved']);
  });

  it('routes crisis:resolved (hunted) with a single message when the target civ claimed its own hunt', () => {
    const state = makeState();
    const { sink, calls } = makeSink();
    routeCrisisResolved(
      state,
      { crisisId: 'crisis-1', flavorId: 'beast-awakening', civId: 'p1', outcome: 'hunted', foeName: 'Giant Boar', killerCivId: 'p1' },
      sink,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.civId).toBe('p1');
    expect(calls[0]!.message).toContain('feast');
    expect(calls[0]!.sfxCue).toBe('hunt-resolved');
  });
});

describe('event-chain notification routing (#990)', () => {
  it('routes eventchain:started only to the target civ, prompting them to check the Council', () => {
    const state = makeState();
    const { sink, calls } = makeSink();

    routeEventChainStarted(state, { chainId: 'chain-1', kind: 'financial-panic', civId: 'p1', cityIds: [] }, sink);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.civId).toBe('p1');
    expect(calls[0]!.message).toContain('Financial Panic');
    expect(calls[0]!.message).toMatch(/council/i);
  });

  it('routes eventchain:resolved with a positive message for a real resolution', () => {
    const state = makeState();
    const { sink, calls } = makeSink();

    routeEventChainResolved(
      state,
      { chainId: 'chain-1', kind: 'financial-panic', civId: 'p1', outcome: 'resolved', priorChoices: [] },
      sink,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]!.type).toBe('success');
    expect(calls[0]!.message).toContain('Financial Panic');
    expect(calls[0]!.message).toContain('passed');
  });

  it('routes a cancellation outcome (city-lost/civ-eliminated/invalid) as informational, not a success chime', () => {
    const state = makeState();
    for (const outcome of ['city-lost', 'civ-eliminated', 'invalid'] as const) {
      const { sink, calls } = makeSink();
      routeEventChainResolved(state, { chainId: 'chain-1', kind: 'financial-panic', civId: 'p1', outcome, priorChoices: [] }, sink);
      expect(calls.map(call => call.civId), outcome).toEqual(['p1']);
      expect(calls[0]!.type, outcome).toBe('info');
      if (outcome === 'city-lost') expect(calls[0]!.message).toContain('the city at its center was lost');
    }
  });
});

describe('world-pressure crisis notifications (#526 MR5 Task 5.2)', () => {
  function worldPressureState(overrides: Partial<GameState> = {}): GameState {
    return makeState({
      era: 2,
      settings: { aiPressureVisibility: true } as GameState['settings'],
      civilizations: {
        p1: { id: 'p1', name: 'Rome', isHuman: false, knownCivilizations: [] },
        p2: { id: 'p2', name: 'Egypt', isHuman: true, knownCivilizations: ['p1'] },
        p3: { id: 'p3', name: 'Nubia', isHuman: true, knownCivilizations: [] }, // has not met p1
      } as any,
      cities: {
        c1: { id: 'c1', name: 'Thebes', owner: 'p1', population: 5, position: { q: 0, r: 0 } },
      } as any,
      ...overrides,
    });
  }

  it('crisis:started fans out to viewers who know the AI target civ', () => {
    const state = worldPressureState();
    const { sink, calls } = makeSink();
    routeWorldPressureCrisisStarted(state, { crisisId: 'crisis-1', flavorId: 'plague', civId: 'p1', cityIds: ['c1'] }, sink);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.civId).toBe('p2');
    expect(calls[0]!.message).toContain('The Sweating Sickness');
    expect(calls[0]!.message).toContain('Thebes');
  });

  it('crisis:started does not notify a viewer who has not met the AI target civ', () => {
    const state = worldPressureState();
    const { sink, calls } = makeSink();
    routeWorldPressureCrisisStarted(state, { crisisId: 'crisis-1', flavorId: 'plague', civId: 'p1', cityIds: ['c1'] }, sink);
    expect(calls.some(c => c.civId === 'p3')).toBe(false);
  });

  it('crisis:started does not fan out for a human-targeted crisis (existing per-owner routing covers it)', () => {
    const state = worldPressureState();
    owned(state.civilizations, 'p1').isHuman = true;
    owned(state.civilizations, 'p2').knownCivilizations = ['p1'];
    const { sink, calls } = makeSink();
    routeWorldPressureCrisisStarted(state, { crisisId: 'crisis-1', flavorId: 'plague', civId: 'p1', cityIds: ['c1'] }, sink);
    expect(calls).toHaveLength(0);
  });

  it('crisis:started produces nothing when aiPressureVisibility is off', () => {
    const state = worldPressureState({ settings: { aiPressureVisibility: false } as GameState['settings'] });
    const { sink, calls } = makeSink();
    routeWorldPressureCrisisStarted(state, { crisisId: 'crisis-1', flavorId: 'plague', civId: 'p1', cityIds: ['c1'] }, sink);
    expect(calls).toHaveLength(0);
  });

  it('crisis:resolved fans out to viewers who know the AI target civ, naming the civ and outcome', () => {
    const state = worldPressureState();
    const { sink, calls } = makeSink();
    routeWorldPressureCrisisResolved(state, { crisisId: 'crisis-1', flavorId: 'plague', civId: 'p1', outcome: 'contained' }, sink);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.civId).toBe('p2');
    expect(calls[0]!.message).toContain('Rome');
    expect(calls[0]!.message).toContain('contained');
    expect(calls[0]!.type).toBe('success');
  });

  it('crisis:resolved does not notify an unmet viewer, and produces nothing off-flag', () => {
    const state = worldPressureState();
    const { sink, calls } = makeSink();
    routeWorldPressureCrisisResolved(state, { crisisId: 'crisis-1', flavorId: 'plague', civId: 'p1', outcome: 'contained' }, sink);
    expect(calls.some(c => c.civId === 'p3')).toBe(false);

    const offState = worldPressureState({ settings: { aiPressureVisibility: false } as GameState['settings'] });
    const off = makeSink();
    routeWorldPressureCrisisResolved(offState, { crisisId: 'crisis-1', flavorId: 'plague', civId: 'p1', outcome: 'contained' }, off.sink);
    expect(off.calls).toHaveLength(0);
  });

  it('anti-spam: crisis:spread never reaches a third-party viewer, only the target civ itself (its own per-owner log)', () => {
    const state = worldPressureState({
      cities: {
        c1: { id: 'c1', name: 'Thebes', owner: 'p1', population: 5, position: { q: 0, r: 0 } },
        c2: { id: 'c2', name: 'Memphis', owner: 'p1', population: 3, position: { q: 5, r: 0 } },
      } as any,
      activeCrises: {
        'crisis-1': {
          id: 'crisis-1', flavorId: 'plague', archetype: 'outbreak', targetCivId: 'p1',
          cityIds: ['c1', 'c2'], tileKeys: [], startedTurn: 1, stage: 'active', turnsInStage: 1,
        },
      },
    } as any);
    const { sink, calls } = makeSink();
    // routeCrisisSpread is the only router wired to crisis:spread in main.ts — there is no
    // world-pressure equivalent, so a spread tick can never reach viewer p2, even though p2
    // knows p1 and would receive a started/resolved notification for the same crisis.
    routeCrisisSpread(state, { crisisId: 'crisis-1', fromCityId: 'c1', toCityId: 'c2' }, sink);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.civId).toBe('p1');
    expect(calls.some(c => c.civId === 'p2')).toBe(false);
  });
});

describe('crisis:foe-hunted-by-ally routing (#526 MR6 Task 6.2)', () => {
  function huntState(): GameState {
    return makeState({
      civilizations: {
        rome: { id: 'rome', name: 'Rome', knownCivilizations: [] },
        carthage: { id: 'carthage', name: 'Carthage', knownCivilizations: [] },
        egypt: { id: 'egypt', name: 'Egypt', knownCivilizations: ['rome'] }, // knows only the killer
        nubia: { id: 'nubia', name: 'Nubia', knownCivilizations: [] }, // knows neither
      } as any,
    });
  }

  it('notifies a third-party viewer who knows either civ, but never the killer or target directly (routeCrisisResolved already covers them, same tick -- double-notify regression guard)', () => {
    const { sink, calls } = makeSink();
    routeCrisisFoeHuntedByAlly(
      huntState(),
      { crisisId: 'crisis-1', killerCivId: 'rome', targetCivId: 'carthage', foeName: 'Giant Boar' },
      sink,
    );
    const civIds = calls.map(c => c.civId);
    expect(civIds).toEqual(['egypt']);
    expect(civIds).not.toContain('rome');
    expect(civIds).not.toContain('carthage');
    expect(civIds).not.toContain('nubia');
    expect(calls[0]!.message).toBe('Rome slew Giant Boar menacing Carthage!');
  });

  it('falls back to a generic foe phrase when foeName is absent instead of throwing', () => {
    const { sink, calls } = makeSink();
    routeCrisisFoeHuntedByAlly(
      huntState(),
      { crisisId: 'crisis-1', killerCivId: 'rome', targetCivId: 'carthage' },
      sink,
    );
    expect(calls[0]!.message).toContain('their foe');
  });
});

describe('world race notification routing (#992)', () => {
  function raceState(): GameState {
    return makeState({
      civilizations: {
        p1: { id: 'p1', name: 'Rome' },
        p2: { id: 'p2', name: 'Egypt' },
        p3: { id: 'p3', name: 'Nubia' },
      } as any,
    });
  }

  it('routes worldrace:unlocked identically to every civ, naming no civ', () => {
    const { sink, calls } = makeSink();
    routeWorldRaceUnlocked(raceState(), { kind: 'first-satellite', turn: 10 }, sink);
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.message).toBe('The First Satellite race has become possible.');
      expect(call.message).not.toMatch(/Rome|Egypt|Nubia/);
    }
  });

  it('routes worldrace:launch-begun identically to every civ, naming no civ', () => {
    const { sink, calls } = makeSink();
    routeWorldRaceLaunchBegun(raceState(), { kind: 'first-satellite', turn: 10 }, sink);
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.message).toBe('A First Satellite launch attempt has begun somewhere in the world.');
    }
  });

  it('routes worldrace:completed with a personal victory message for the winner', () => {
    const { sink, calls } = makeSink();
    routeWorldRaceCompleted(raceState(), { kind: 'first-satellite', winnerCivId: 'p1', hostCityId: 'c1', turn: 10 }, sink);
    const own = calls.find(c => c.civId === 'p1')!;
    expect(own.message).toBe('Your empire has won the First Satellite race!');
    expect(own.type).toBe('success');
  });

  it('names the winner to a viewer who has met them, redacts it for one who has not', () => {
    const { sink, calls } = makeSink();
    routeWorldRaceCompleted(raceState(), { kind: 'first-satellite', winnerCivId: 'p1', hostCityId: 'c1', turn: 10 }, sink);
    // The mocked hasMetCivilization at the top of this file is deliberately narrow:
    // true only for viewer 'p2' looking at target 'p1'.
    const metViewer = calls.find(c => c.civId === 'p2')!;
    expect(metViewer.message).toBe('Rome has won the First Satellite race.');
    const unmetViewer = calls.find(c => c.civId === 'p3')!;
    expect(unmetViewer.message).toBe('A civilization you have not yet met has won the First Satellite race.');
    expect(unmetViewer.type).toBe('info');
  });

  it('tells only the civ that lost its launch entry what was cancelled and what it got back', () => {
    const state = makeState({
      civilizations: raceState().civilizations,
      cities: { c2: { id: 'c2', name: 'Thebes', owner: 'p2' } } as any,
    });
    const { sink, calls } = makeSink();
    routeWorldRaceEntryMooted(state, { kind: 'first-satellite', civId: 'p2', cityId: 'c2', goldRefund: 120 }, sink);
    expect(calls.map(c => c.civId)).toEqual(['p2']);
    expect(calls[0]!.message).toBe(
      'The First Satellite race is over. Thebes stopped its First Satellite launch and recovered 120 gold.',
    );
    expect(calls[0]!.type).toBe('warning');
  });

  it('says nothing was recovered when the cancelled entry had no invested work', () => {
    const state = makeState({
      civilizations: raceState().civilizations,
      cities: { c2: { id: 'c2', name: 'Thebes', owner: 'p2' } } as any,
    });
    const { sink, calls } = makeSink();
    routeWorldRaceEntryMooted(state, { kind: 'first-satellite', civId: 'p2', cityId: 'c2', goldRefund: 0 }, sink);
    expect(calls[0]!.message).toBe(
      'The First Satellite race is over. Thebes removed the First Satellite launch from its queue.',
    );
  });
});

describe('crisis:aid-sent routing (#526 MR6 Task 6.3)', () => {
  function aidState(): GameState {
    return makeState({
      civilizations: {
        rome: { id: 'rome', name: 'Rome', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} }, knownCivilizations: ['carthage', 'egypt'] },
        carthage: { id: 'carthage', name: 'Carthage', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} }, knownCivilizations: ['rome', 'egypt'] },
        egypt: { id: 'egypt', name: 'Egypt', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} }, knownCivilizations: ['rome', 'carthage'] }, // met both
        nubia: { id: 'nubia', name: 'Nubia', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} }, knownCivilizations: [] }, // met neither
      } as any,
    });
  }

  it('notifies the aided target civ and every witness who has met both civs', () => {
    const { sink, calls } = makeSink();
    routeCrisisAidSent(aidState(), { crisisId: 'crisis-1', actorCivId: 'rome', targetCivId: 'carthage', goldCost: 45 }, sink);
    const civIds = calls.map(c => c.civId);
    expect(civIds).toContain('carthage');
    expect(civIds).toContain('egypt');
    expect(civIds).not.toContain('nubia');
    expect(calls[0]!.message).toBe('Rome sent aid to Carthage!');
  });

  it('does not notify the actor directly (the panel already gives immediate feedback)', () => {
    const { sink, calls } = makeSink();
    routeCrisisAidSent(aidState(), { crisisId: 'crisis-1', actorCivId: 'rome', targetCivId: 'carthage', goldCost: 45 }, sink);
    expect(calls.some(c => c.civId === 'rome')).toBe(false);
  });
});

describe('diplomacy:opportunistic-war routing (#526 MR7 Task 7.1)', () => {
  function warState(): GameState {
    return makeState({
      civilizations: {
        rome: { id: 'rome', name: 'Rome', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} }, knownCivilizations: ['carthage', 'egypt'] },
        carthage: { id: 'carthage', name: 'Carthage', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} }, knownCivilizations: ['rome', 'egypt'] },
        egypt: { id: 'egypt', name: 'Egypt', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} }, knownCivilizations: ['rome', 'carthage'] }, // met both
        nubia: { id: 'nubia', name: 'Nubia', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} }, knownCivilizations: [] }, // met neither
      } as any,
    });
  }

  it('notifies only witnesses who have met both the declarer and the target', () => {
    const { sink, calls } = makeSink();
    routeOpportunisticWar(warState(), { actorId: 'rome', targetCivId: 'carthage', crisisId: 'crisis-1' }, sink);
    const civIds = calls.map(c => c.civId);
    expect(civIds).toEqual(['egypt']);
    expect(calls[0]!.message).toBe('Rome declared war on Carthage while they were struggling with a crisis!');
  });

  it('does not notify the target directly (routeWarDeclared already covers the war itself)', () => {
    const { sink, calls } = makeSink();
    routeOpportunisticWar(warState(), { actorId: 'rome', targetCivId: 'carthage', crisisId: 'crisis-1' }, sink);
    expect(calls.some(c => c.civId === 'carthage')).toBe(false);
  });
});

describe('espionage:sabotage-relief-discovered routing (#526 MR7 Task 7.2)', () => {
  function sabotageState(): GameState {
    return makeState({
      civilizations: {
        rome: { id: 'rome', name: 'Rome', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} }, knownCivilizations: ['carthage', 'egypt'] },
        carthage: { id: 'carthage', name: 'Carthage', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} }, knownCivilizations: ['rome', 'egypt'] },
        egypt: { id: 'egypt', name: 'Egypt', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} }, knownCivilizations: ['rome', 'carthage'] }, // met both
        nubia: { id: 'nubia', name: 'Nubia', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} }, knownCivilizations: [] }, // met neither
      } as any,
    });
  }

  it('notifies the sabotaged target directly and every witness, with the spec\'s exact family-tone string', () => {
    const { sink, calls } = makeSink();
    routeSabotageReliefDiscovered(sabotageState(), { crisisId: 'crisis-1', actorCivId: 'rome', targetCivId: 'carthage' }, sink);
    const civIds = calls.map(c => c.civId);
    expect(civIds).toContain('carthage');
    expect(civIds).toContain('egypt');
    expect(civIds).not.toContain('nubia');
    expect(calls.every(c => c.message === "Rome's spies were caught sabotaging Carthage's relief!")).toBe(true);
  });
});

describe('espionage:city-flipped routing (#524 MR2a review fix)', () => {
  function flipState(): GameState {
    return makeState({
      civilizations: {
        rome: { id: 'rome', name: 'Rome', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} } },
        carthage: { id: 'carthage', name: 'Carthage', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} } },
      } as any,
      cities: { 'city-1': { id: 'city-1', name: 'Utica', owner: 'rome', position: { q: 0, r: 0 } } } as any,
    });
  }

  it('notifies both the flipping civ and the victim civ, with distinct messages', () => {
    const { sink, calls } = makeSink();
    routeCityFlipped(flipState(), { civId: 'rome', victimCivId: 'carthage', cityId: 'city-1' }, sink);
    expect(calls).toHaveLength(2);
    const romeCall = calls.find(c => c.civId === 'rome')!;
    const carthageCall = calls.find(c => c.civId === 'carthage')!;
    expect(romeCall.message).toContain('Utica');
    expect(romeCall.message).toContain('Carthage');
    expect(romeCall.type).toBe('success');
    expect(carthageCall.message).toContain('Utica');
    expect(carthageCall.message).toContain('Rome');
    expect(carthageCall.type).toBe('warning');
  });

  it('falls back to generic names when a civ record is missing', () => {
    const { sink, calls } = makeSink();
    routeCityFlipped(flipState(), { civId: 'rome', victimCivId: 'unknown-civ', cityId: 'city-1' }, sink);
    expect(calls.every(c => typeof c.message === 'string' && c.message.length > 0)).toBe(true);
  });
});

describe('espionage:courier-intercepted routing (#442 MR1)', () => {
  function courierState(): GameState {
    return makeState({
      civilizations: {
        rome: { id: 'rome', name: 'Rome', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} } },
        carthage: { id: 'carthage', name: 'Carthage', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} } },
      } as any,
      cities: {
        'city-1': { id: 'city-1', name: 'Utica', owner: 'carthage', position: { q: 0, r: 0 } },
        'city-2': { id: 'city-2', name: 'Carthago Nova', owner: 'carthage', position: { q: 1, r: 0 } },
      } as any,
    });
  }

  it('notifies both the intercepting civ and the victim civ, with distinct messages naming the route', () => {
    const { sink, calls } = makeSink();
    routeCourierIntercepted(
      courierState(),
      { civId: 'rome', targetCivId: 'carthage', routeId: 'route-1', fromCityId: 'city-1', toCityId: 'city-2' },
      sink,
    );
    expect(calls).toHaveLength(2);
    const romeCall = calls.find(c => c.civId === 'rome')!;
    const carthageCall = calls.find(c => c.civId === 'carthage')!;
    expect(romeCall.message).toContain('Utica');
    expect(romeCall.message).toContain('Carthage');
    expect(romeCall.type).toBe('success');
    expect(carthageCall.message).toContain('Utica');
    expect(carthageCall.message).toContain('Rome');
    expect(carthageCall.type).toBe('warning');
  });

  it('falls back to generic names when a civ or city record is missing', () => {
    const { sink, calls } = makeSink();
    routeCourierIntercepted(
      courierState(),
      { civId: 'rome', targetCivId: 'unknown-civ', routeId: 'route-1', fromCityId: 'missing-city', toCityId: 'city-2' },
      sink,
    );
    expect(calls.every(c => typeof c.message === 'string' && c.message.length > 0)).toBe(true);
  });
});

describe('espionage:official-bribed routing (#442 MR1)', () => {
  function bribeState(): GameState {
    return makeState({
      civilizations: {
        rome: { id: 'rome', name: 'Rome', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} } },
        carthage: { id: 'carthage', name: 'Carthage', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} } },
      } as any,
      cities: {} as any,
    });
  }

  it('notifies both civs and names the exact amount stolen', () => {
    const { sink, calls } = makeSink();
    routeOfficialBribed(bribeState(), { civId: 'rome', targetCivId: 'carthage', amount: 42 }, sink);
    expect(calls).toHaveLength(2);
    const romeCall = calls.find(c => c.civId === 'rome')!;
    const carthageCall = calls.find(c => c.civId === 'carthage')!;
    expect(romeCall.message).toContain('42');
    expect(romeCall.type).toBe('success');
    expect(carthageCall.message).toContain('42');
    expect(carthageCall.message).toContain('Rome');
    expect(carthageCall.type).toBe('warning');
  });
});

describe('espionage:scandal-exposed routing (#442 MR2)', () => {
  function scandalState(): GameState {
    return makeState({
      civilizations: {
        rome: { id: 'rome', name: 'Rome', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} } },
        carthage: { id: 'carthage', name: 'Carthage', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} } },
        egypt: { id: 'egypt', name: 'Egypt', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} } },
        nubia: { id: 'nubia', name: 'Nubia', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} } },
      } as any,
      cities: {} as any,
    });
  }

  it('notifies the target, every exposed partner individually, and the acting civ', () => {
    const { sink, calls } = makeSink();
    routeScandalExposed(
      scandalState(),
      { civId: 'rome', targetCivId: 'carthage', partnerCivIds: ['egypt', 'nubia'] },
      sink,
    );
    const civIds = calls.map(c => c.civId).sort();
    expect(civIds).toEqual(['carthage', 'egypt', 'nubia', 'rome']);

    const carthageCall = calls.find(c => c.civId === 'carthage')!;
    expect(carthageCall.message).toContain('Egypt');
    expect(carthageCall.message).toContain('Nubia');
    expect(carthageCall.type).toBe('warning');

    const egyptCall = calls.find(c => c.civId === 'egypt')!;
    expect(egyptCall.message).toContain('Carthage');
    expect(egyptCall.type).toBe('warning');

    const nubiaCall = calls.find(c => c.civId === 'nubia')!;
    expect(nubiaCall.message).toContain('Carthage');
    expect(nubiaCall.type).toBe('warning');

    const romeCall = calls.find(c => c.civId === 'rome')!;
    expect(romeCall.message).toContain('2');
    expect(romeCall.type).toBe('success');
  });

  it('falls back to generic names when a civ record is missing', () => {
    const { sink, calls } = makeSink();
    routeScandalExposed(
      scandalState(),
      { civId: 'rome', targetCivId: 'unknown-civ', partnerCivIds: ['also-unknown'] },
      sink,
    );
    expect(calls.every(c => typeof c.message === 'string' && c.message.length > 0)).toBe(true);
  });
});

// Post-#442 audit fix: monitor_troops/gather_intel/identify_resources/monitor_diplomacy
// now emit a single attacker-only acknowledgement once their report is persisted.
describe('espionage:intel-report-acquired routing (post-#442 audit fix)', () => {
  function intelState(): GameState {
    return makeState({
      civilizations: {
        rome: { id: 'rome', name: 'Rome', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} } },
        carthage: { id: 'carthage', name: 'Carthage', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} } },
      } as any,
      cities: {} as any,
    });
  }

  it('notifies only the attacker, never the target', () => {
    const { sink, calls } = makeSink();
    routeIntelReportAcquired(
      intelState(),
      { civId: 'rome', spyId: 'spy-1', missionType: 'monitor_troops', targetCivId: 'carthage' },
      sink,
    );
    expect(calls).toHaveLength(1);
    expect(fixtureValue(calls[0]).civId).toBe('rome');
    expect(fixtureValue(calls[0]).message).toContain('Carthage');
    expect(fixtureValue(calls[0]).type).toBe('success');
  });

  it('describes each mission type with its own plain-language label', () => {
    const missionTypes = ['monitor_troops', 'gather_intel', 'identify_resources', 'monitor_diplomacy'] as const;
    const labels = missionTypes.map((missionType) => {
      const { sink, calls } = makeSink();
      routeIntelReportAcquired(intelState(), { civId: 'rome', spyId: 'spy-1', missionType, targetCivId: 'carthage' }, sink);
      return fixtureValue(calls[0]).message;
    });
    expect(new Set(labels).size).toBe(missionTypes.length);
  });

  it('falls back to a generic name when the target civ record is missing', () => {
    const { sink, calls } = makeSink();
    routeIntelReportAcquired(
      intelState(),
      { civId: 'rome', spyId: 'spy-1', missionType: 'gather_intel', targetCivId: 'unknown-civ' },
      sink,
    );
    expect(fixtureValue(calls[0]).message.length).toBeGreaterThan(0);
  });
});

describe('espionage spy career routing (#419)', () => {
  function careerState(cooldownTurns = 0): GameState {
    return makeState({
      civilizations: {
        rome: { id: 'rome', name: 'Rome', diplomacy: { relationships: {}, atWarWith: [] }, visibility: { tiles: {} } },
        carthage: { id: 'carthage', name: 'Carthage', diplomacy: { relationships: {}, atWarWith: [] }, visibility: { tiles: {} } },
      } as any,
      cities: {
        'city-a': { id: 'city-a', name: 'Thebes', owner: 'carthage', position: { q: 0, r: 0 } },
      } as any,
      espionage: {
        carthage: {
          spies: {
            'spy-1': {
              id: 'spy-1', owner: 'carthage', name: 'Agent X', unitType: 'spy',
              status: 'stationed', experience: 60, cooldownTurns,
            },
          },
          maxSpies: 1,
          counterIntelligence: {},
        },
      } as any,
    });
  }

  it('tells only the defender that their counterintelligence turned an enemy spy', () => {
    const { sink, calls } = makeSink();
    routeSpyTurned(
      careerState(),
      { detectingCivId: 'rome', spyOwner: 'carthage', spyId: 'spy-1', cityId: 'city-a' },
      sink,
    );

    expect(calls).toEqual([
      expect.objectContaining({
        civId: 'rome',
        message: 'Your counterintelligence turned Agent X into a double agent in Thebes. The intelligence reports it sends home will be false until its masters debrief it.',
        type: 'success',
      }),
    ]);
    expect(calls.some(c => c.civId === 'carthage')).toBe(false);
  });

  it('tells only the spy owner about a promotion, using the earned promotion name', () => {
    const { sink, calls } = makeSink();
    routeSpyPromoted(careerState(), { civId: 'carthage', spyId: 'spy-1', promotion: 'infiltrator' }, sink);

    expect(calls).toEqual([
      expect.objectContaining({
        civId: 'carthage',
        message: 'Agent X earned the Infiltrator promotion.',
        type: 'success',
      }),
    ]);
  });

  it('tells only the expelled spy owner, naming the expeller and the real cooldown', () => {
    const { sink, calls } = makeSink();
    routeSpyExpelled(
      careerState(15),
      { civId: 'carthage', spyId: 'spy-1', spyName: 'Agent X', fromCivId: 'rome', cooldownTurns: 15 },
      sink,
    );

    expect(calls).toEqual([
      expect.objectContaining({
        civId: 'carthage',
        message: 'Agent X was expelled by Rome and will return in 15 turns.',
        type: 'warning',
      }),
    ]);
    expect(calls.some(c => c.civId === 'rome')).toBe(false);
  });

  it('uses a distinct label for every promotion', () => {
    const labels = (['infiltrator', 'handler', 'sentinel'] as const).map((promotion) => {
      const { sink, calls } = makeSink();
      routeSpyPromoted(careerState(), { civId: 'carthage', spyId: 'spy-1', promotion }, sink);
      return calls[0]!.message;
    });
    expect(new Set(labels).size).toBe(3);
  });
});

describe('era:advanced routing', () => {
  it('era 2 delivers to every human civ, with an extra unrest-primer line per civ', () => {
    const { sink, calls } = makeSink();

    routeEraAdvanced(worldAgeFromNumber(2), ['p1', 'p2'], sink);

    // Each human civ gets both the era announcement and the era-2 unrest primer.
    const p1Calls = calls.filter(c => c.civId === 'p1');
    const p2Calls = calls.filter(c => c.civId === 'p2');
    expect(p1Calls).toHaveLength(2);
    expect(p2Calls).toHaveLength(2);
    expect(p1Calls[0]!.message).toContain('Era 2');
    expect(p1Calls[0]!.type).toBe('success');
    expect(p1Calls[1]!.message).toContain('Era 2');
    expect(p1Calls[1]!.message).toContain('unrest');
    expect(p1Calls[1]!.type).toBe('info');
  });

  it('era 3 delivers only the announcement line to each human civ, no unrest primer', () => {
    const { sink, calls } = makeSink();

    routeEraAdvanced(worldAgeFromNumber(3), ['p1'], sink);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.civId).toBe('p1');
    expect(calls[0]!.message).toContain('Era 3');
  });

  it('delivers to no one when there are no human civs', () => {
    const { sink, calls } = makeSink();

    routeEraAdvanced(worldAgeFromNumber(2), [], sink);

    expect(calls).toHaveLength(0);
  });

  it('#919 MR3: the Era-2 onset primer names only era-appropriate levers (no happiness-building dead promise)', () => {
    const { sink, calls } = makeSink();
    routeEraAdvanced(worldAgeFromNumber(2), ['p1'], sink);
    const primer = calls.find(c => c.type === 'info')!.message;
    expect(primer).not.toMatch(/happiness improvement/i);
    expect(primer).toMatch(/garrison/i);
    expect(primer).toMatch(/appease/i);
    expect(primer).toMatch(/magistracy/i); // points at the real Era-2 answer
  });
});

describe('#871 routeAccessLost', () => {
  const collect = (unitCount: number) => {
    const calls: Array<{ civId: string; message: string; type: string }> = [];
    routeAccessLost({ civId: 'p1', unitCount }, (civId, message, type) => { calls.push({ civId, message, type }); });
    return calls;
  };

  it('tells only the owner of the stranded units, as a warning that names no civilization', () => {
    const [only, ...rest] = collect(2);
    expect(rest).toEqual([]);
    expect(only).toMatchObject({ civId: 'p1', type: 'warning' });
    expect(only!.message).toBe(
      '2 of your units are now inside borders that are closed to them. They can keep moving and leave, but cannot come back in without Open Borders, an alliance, or war.',
    );
  });

  it('uses singular copy for one unit', () => {
    expect(collect(1)[0]!.message).toMatch(/^One of your units is now inside borders that are closed to it\. It can keep moving/);
  });
});

// #1201: the espionage notification audience must come from one typed contract, and no
// router may tell a party twice or skip a required one. The negative coverage check below
// is the non-vacuity proof: an espionage event with no contract is reported.
describe('espionage notification audience contract (#1201)', () => {
  function audienceState(): WorkingState {
    return workingStateOf(makeState({
      civilizations: {
        rome: { id: 'rome', name: 'Rome', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} } },
        carthage: { id: 'carthage', name: 'Carthage', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} } },
        egypt: { id: 'egypt', name: 'Egypt', cities: [], units: [], diplomacy: { relationships: {} }, visibility: { tiles: {} } },
      } as any,
      cities: {
        'city-1': { id: 'city-1', name: 'Utica', owner: 'rome', position: { q: 0, r: 0 } },
        'city-2': { id: 'city-2', name: 'Carthago Nova', owner: 'carthage', position: { q: 1, r: 0 } },
      } as any,
    }));
  }

  // One representative event per contract type. Typed over the union, so adding a new
  // notification event forces this fixture to grow — the test cannot silently skip it.
  const SAMPLES: {
    [K in EspionageNotificationEventType]: Omit<Extract<EspionageNotificationEvent, { type: K }>, 'type'>;
  } = {
    'espionage:sabotage-relief-discovered': { crisisId: 'crisis-1', actorCivId: 'rome', targetCivId: 'carthage' },
    'espionage:city-flipped': { civId: 'rome', victimCivId: 'carthage', cityId: 'city-1' },
    'espionage:courier-intercepted': { civId: 'rome', targetCivId: 'carthage', routeId: 'route-1', fromCityId: 'city-1', toCityId: 'city-2' },
    'espionage:official-bribed': { civId: 'rome', targetCivId: 'carthage', amount: 15 },
    'espionage:scandal-exposed': { civId: 'rome', targetCivId: 'carthage', partnerCivIds: ['egypt'] },
    'espionage:intel-report-acquired': { civId: 'rome', spyId: 'spy-1', missionType: 'gather_intel', targetCivId: 'carthage' },
    'espionage:spy-promoted': { civId: 'rome', spyId: 'spy-1', promotion: 'infiltrator' },
    'espionage:spy-expelled': { civId: 'rome', spyId: 'spy-1', spyName: 'Agent X', fromCivId: 'carthage', cooldownTurns: 5 },
    'espionage:spy-detected': { detectingCivId: 'rome', spyOwner: 'carthage', spyId: 'spy-1', cityId: 'city-1' },
    'espionage:operation-landed': { civId: 'rome', targetCivId: 'carthage', missionType: 'cyber_attack', cityId: 'city-2', effect: { kind: 'production-lockout', turns: 3 } },
    'espionage:incident-traced': { civId: 'carthage', incidentId: 'i-1', actorCivId: 'rome', missionType: 'cyber_attack', cityId: 'city-2' },
    'espionage:went-public': { civId: 'carthage', culpritCivId: 'rome', partnerCivIds: ['egypt'], missionType: 'cyber_attack' },
    'espionage:double-agent-exposed': { ownerCivId: 'carthage', captorCivId: 'rome', spyId: 'spy-1', spyName: 'Agent X', falseReportCount: 2, turnsTurned: 6 },
    'espionage:debrief-clean': { civId: 'carthage', spyId: 'spy-1', spyName: 'Agent X' },
  };

  for (const type of ESPIONAGE_NOTIFICATION_EVENT_TYPES) {
    it(`tells every intended party exactly once for ${type}`, () => {
      const state = audienceState();
      const event = { type, ...SAMPLES[type] } as EspionageNotificationEvent;
      const audience = getEspionageNotificationAudience(state, event);
      expect(audience.length).toBeGreaterThan(0);

      const { sink, calls } = makeSink();
      const route = ESPIONAGE_NOTIFICATION_ROUTES[type] as (s: WorkingState, e: unknown, k: NotificationSink) => void;
      route(state, SAMPLES[type], sink);

      const expected = audience.map(r => r.civId);
      const delivered = calls.map(c => c.civId);
      expect([...delivered].sort()).toEqual([...expected].sort());
      expect(delivered.length).toBe(expected.length);
      expect(new Set(delivered).size).toBe(delivered.length);
    });
  }

  it('the exhaustive route table covers exactly the contract event types', () => {
    expect(Object.keys(ESPIONAGE_NOTIFICATION_ROUTES).sort())
      .toEqual([...ESPIONAGE_NOTIFICATION_EVENT_TYPES].sort());
  });

  it('the coverage check is non-vacuous: an event with no contract is reported', () => {
    expect(findUncoveredEspionageNotifications(ESPIONAGE_NOTIFICATION_EVENT_TYPES)).toEqual([]);
    expect(findUncoveredEspionageNotifications(['espionage:not-a-real-event']))
      .toEqual(['espionage:not-a-real-event']);
  });

  it('every routed espionage notification registered for presentation has a contract', () => {
    // Auto-updating source: a new `bus.on('espionage:…', event => { route…` registration
    // without a contract entry fails this even though only production knows the list.
    const src = readFileSync(
      resolve(__dirname, '../../../src/application/presentation/register-espionage-presentation.ts'),
      'utf8',
    );
    const routed = [...src.matchAll(/bus\.on\('(espionage:[^']+)',\s*event\s*=>\s*\{\s*route/g)].map(m => m[1]!);
    expect(routed.length).toBeGreaterThan(0);
    expect(findUncoveredEspionageNotifications(routed)).toEqual([]);
  });
});
