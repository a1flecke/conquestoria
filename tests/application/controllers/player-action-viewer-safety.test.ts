import { fixtureValue } from '../../helpers/fixture-value';
import { makeSpyFixture, type SpyFixtureOverrides } from '../../helpers/espionage-mission';
// @vitest-environment jsdom
import { workingStateOf, type WorkingState } from '@/core/working-state';
import { describe, it, vi, afterEach } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import { createGameSession } from '@/application/game-session';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { createEspionageCivState, createSpyFromUnit, setDisguise } from '@/systems/espionage-system';
import { hexKey } from '@/kernel/hex-utils';
import type { GameState, HexCoord } from '@/core/types';
import {
  createPlayerActionController,
  type PlayerActionControllerDeps,
} from '@/application/controllers/player-action-controller';
import { panelViews } from '@/adapters/ui/panel-views';
import {
  expectViewerSafety,
  type ViewerSurface,
  type WorldMutation,
} from '../../helpers/viewer-safety';
import { owned, ownedAll, ownedDiplomacy } from '../../helpers/owned-state';

/**
 * #1002 differential cover for what the player-action controller tells a seat.
 *
 * `player-action-controller.test.ts` asserts the captured-spy dialog and the attack feedback with
 * `toHaveBeenCalledWith(...)`. Both are information: the dialog names a spy and whose it is, the attack toast says
 * what happened to a unit that may be a disguised spy. The projection for a seat is every toast and every dialog
 * (message and button labels) the controller showed it, plus the events the call emitted. A fact the seat has not
 * earned (what the captured spy was doing, what it was disguised as, a defender's true identity) must leave it
 * untouched; an earned one must move it.
 */

type Step =
  | { op: 'capture-dialog'; spyId: string; spyOwner: string }
  | { op: 'attack'; attackerId: string; targetKey: string };

interface World {
  state: WorkingState;
  script: Step[];
}

const AI = 'ai-1';

afterEach(() => {
  vi.restoreAllMocks();
});

const surface: ViewerSurface<World, unknown> = {
  name: 'player action controller',
  project(world, viewerId) {
    const state = workingStateOf(world.state);
    state.currentPlayer = viewerId;
    const bus = new EventBus();
    const events: unknown[] = [];
    const emit = bus.emit.bind(bus);
    vi.spyOn(bus, 'emit').mockImplementation(((name: string, payload: unknown) => {
      events.push(name);
      (emit as (n: string, p: unknown) => void)(name, payload);
    }) as typeof bus.emit);
    const toasts: unknown[] = [];
    const dialogs: unknown[] = [];
    const session = createGameSession(state);
    const deps = {
      session,
      bus,
      audio: { playCue: vi.fn() },
      uiLayer: document.createElement('div'),
      panelViews,
      selection: { getSelectedUnitId: () => null, setPendingIntent: vi.fn() },
      selectionController: {
        selectUnit: vi.fn(), deselectUnit: vi.fn(), selectNextUnit: vi.fn(), scheduleSelectNextUnit: vi.fn(), refreshCurrentPlayerVisibility: vi.fn(),
        executeAnimatedUnitMove: vi.fn(), refreshSelectedUnitAfterCombat: vi.fn(),
      },
      turnFlow: { endTurn: vi.fn(), finalizePendingCityCaptureChoice: vi.fn() },
      hud: { update: vi.fn() },
      renderLoop: { camera: { centerOn: vi.fn() }, setRenderView: vi.fn(), playEffect: vi.fn() },
      showNotification: (message: string, type?: string) => { toasts.push([type ?? 'info', message]); },
      setBlockingOverlay: vi.fn(),
      currentCiv: () => session.getState().civilizations[session.getState().currentPlayer],
      notifier: {
        choice: (message: string, actions: Array<{ label: string }>) => {
          dialogs.push({ message, labels: actions.map(action => action.label) });
        },
      },
      advisorSystem: { resetMessage: vi.fn(), check: vi.fn() },
      maybeShowPendingHoardChoice: vi.fn(),
    } as unknown as PlayerActionControllerDeps;
    const controller = createPlayerActionController(deps);
    for (const step of world.script) {
      if (step.op === 'capture-dialog') controller.showEspionageCaptureChoice(step.spyId, step.spyOwner);
      else controller.executeAttack(step.attackerId, step.targetKey);
    }
    return { toasts, dialogs, events };
  },
};

const edit = (label: string, apply: (world: World) => void): WorldMutation<World> => ({ label, apply });

function placeUnit(state: WorkingState, type: Parameters<typeof createUnit>[0], owner: string, id: string, position: HexCoord): void {
  const counters = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };
  state.units[id] = { ...createUnit(type, owner, position, counters), id };
  owned(state.civilizations, owner).units.push(id);
}

function placeSpy(state: WorkingState, owner: string, id: string, overrides: SpyFixtureOverrides = {}): void {
  const spy = makeSpyFixture(id, owner, { status: 'stationed', ...overrides });
  const existing = state.espionage?.[owner] ?? createEspionageCivState();
  state.espionage = { ...state.espionage, [owner]: { ...existing, spies: { ...existing.spies, [id]: spy } } };
}

function bilateralWar(state: GameState, a: string, b: string): void {
  ownedDiplomacy(owned(state.civilizations, a)).atWarWith = [...new Set([...state.civilizations[a]!.diplomacy.atWarWith, b])];
  ownedDiplomacy(owned(state.civilizations, b)).atWarWith = [...new Set([...state.civilizations[b]!.diplomacy.atWarWith, a])];
}

function buildState(): WorkingState {
  const state = createNewGame(undefined, 'player-action-viewer-safety', 'small');
  state.currentPlayer = 'player';
  // A third civilization neither seat has anything to do with, so a fact about it is a fact the seat has not earned.
  state.civilizations['ai-third'] = {
    ...structuredClone(state.civilizations[AI]!), id: 'ai-third', name: 'Thirdfolk', cities: [], units: [],
  };
  for (const civ of Object.values(state.civilizations)) ownedDiplomacy(civ).relationships['ai-third'] = 0;
  const counters = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };
  const survivalSettlers = ['player', AI, 'ai-third'].map((owner, index) => (
    { ...createUnit('settler', owner, { q: index, r: 3 }, counters), id: `${owner}-settler`, hasActed: true, movementPointsLeft: 0 }
  ));
  state.units = Object.fromEntries(survivalSettlers.map(unit => [unit.id, unit]));
  for (const civ of ownedAll(state.civilizations)) civ.units = [];
  for (const unit of survivalSettlers) owned(state.civilizations, unit.owner).units.push(unit.id);
  state.espionage = {};
  return state;
}

describe('what the player-action controller tells a seat is viewer-safe (differential)', () => {
  it('the captured-spy dialog shows the captor what it captured and nothing else about the spy', () => {
    const state = buildState();
    placeSpy(state, 'player', 'captor-seed');
    placeSpy(state, AI, 'spy-1', { targetCivId: 'player', targetCityId: 'somewhere', experience: 40 });
    expectViewerSafety(surface, {
      world: { state, script: [{ op: 'capture-dialog', spyId: 'spy-1', spyOwner: AI }] },
      viewerId: 'player',
      hidden: [
        edit('the spy was on a different mission', w => {
          const espionage = owned(w.state.espionage, AI);
          espionage.spies['spy-1'] = {
            ...fixtureValue(espionage.spies['spy-1']), status: 'on_mission',
            currentMission: { type: 'steal_tech', turnsRemaining: 3, turnsTotal: 4, targetCivId: 'player', targetCityId: 'somewhere' },
          };
        }),
        edit('the spy was more experienced', w => { owned(w.state.espionage, AI).spies['spy-1']!.experience = 90; }),
        edit('the spy was aimed at a different city', w => { owned(w.state.espionage, AI).spies['spy-1']!.targetCityId = 'elsewhere'; }),
        edit('the spy was feeding false intelligence', w => { owned(w.state.espionage, AI).spies['spy-1']!.feedsFalseIntel = true; }),
        edit('the spy was disguised', w => {
          const record = w.state.espionage![AI]!;
          const idle = { ...record, spies: { ...record.spies, 'spy-1': { ...record.spies['spy-1']!, status: 'idle' as const, currentMission: null } } };
          const disguised = setDisguise(idle, 'spy-1', 'archer');
          w.state.espionage![AI] = { ...disguised, spies: { ...disguised.spies, 'spy-1': { ...disguised.spies['spy-1']!, status: 'stationed' as const, currentMission: null } } };
        }),
        edit('the spy owner has a private grudge against a third civ', w => {
          ownedDiplomacy(owned(w.state.civilizations, AI)).relationships.player = w.state.civilizations[AI]!.diplomacy.relationships.player ?? 0;
          for (const civ of Object.values(w.state.civilizations)) {
            if (civ.id !== 'player' && civ.id !== AI) ownedDiplomacy(civ).relationships[AI] = -90;
          }
        }),
      ],
      earned: [
        edit('the captured spy has a different name', w => { owned(w.state.espionage, AI).spies['spy-1']!.name = 'Agent Zed'; }),
        edit('the spy was caught inside a city', w => { owned(w.state.espionage, AI).spies['spy-1']!.infiltrationCityId = 'a-city'; }),
      ],
    });
  });

  it('an attack tells the seat what happened to its own unit and nothing about the target beyond that', () => {
    const state = buildState();
    placeUnit(state, 'warrior', 'player', 'attacker-1', { q: 0, r: 0 });
    placeUnit(state, 'warrior', AI, 'defender-1', { q: 1, r: 0 });
    owned(state.units, 'defender-1').health = 1;
    bilateralWar(state, 'player', AI);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey({ q: 1, r: 0 })] = 'visible';
    expectViewerSafety(surface, {
      world: { state, script: [{ op: 'attack', attackerId: 'attacker-1', targetKey: hexKey({ q: 1, r: 0 }) }] },
      viewerId: 'player',
      hidden: [
        edit('the defender is secretly a disguised spy', w => {
          owned(w.state.units, 'defender-1').type = 'spy_scout';
          owned(w.state.units, 'defender-1').health = 1;
          const defender = w.state.units['defender-1']!;
          const record = createSpyFromUnit(createEspionageCivState(), defender.id, defender.owner, defender.type, w.state.gameId ?? 'viewer-safety');
          w.state.espionage = { ...w.state.espionage, [AI]: setDisguise(record.state, defender.id, 'warrior') };
        }),
        edit('the defender had a different history', w => {
          owned(w.state.units, 'defender-1').experience = 50;
        }),
        edit('another civ has a private war elsewhere', w => {
          for (const civ of Object.values(w.state.civilizations)) {
            if (civ.id !== 'player' && civ.id !== AI) bilateralWar(w.state, civ.id, AI);
          }
        }),
      ],
      earned: [
        edit('the seat\'s own unit is the one that falls', w => {
          owned(w.state.units, 'attacker-1').health = 1;
          owned(w.state.units, 'defender-1').health = 100;
        }),
      ],
    });
  });
});
