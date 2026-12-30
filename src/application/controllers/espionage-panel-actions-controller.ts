import { entryOf, requireIndex } from '@/kernel/record-entry';
/**
 * Espionage panel opener (#1242), split out of the monolithic
 * `panel-actions-controller.ts`. The Espionage panel is its own player use
 * case (covert operations) and the largest single opener, so it is a peer
 * group rather than a member of the world-threat (pirates/network) group.
 *
 * No behaviour change: same panel, same publication (`session.commit`), same
 * copy. It needs no cross-use-case openers, so `cross` is accepted only for
 * factory symmetry.
 */
import type { GameState, HexCoord, SpyMissionType } from '@/core/types';
import { getSpyMissionLabel } from '@/application/view-models/espionage-panel-model';
import { getCapitalCityId } from '@/domain/civs';
import {
  SWEEP_DENIAL_MESSAGES, getAvailableMissions, getMissionStartDenial, missionRequiresPlacedSpy,
  START_MISSION_FAILURE_MESSAGES, DEBRIEF_DENIAL_MESSAGES, DEBRIEF_TURNS,
} from '@/systems/espionage-system';
import {
  getRemoteMissionTargetMode, getRemoteMissionTargetsForViewer,
} from '@/systems/espionage-remote-targets';
import { dispatchPlayerEspionageActionCommand } from './command-empire-action-dispatch';
import type { PanelActionsCommonDeps, PanelActionsCrossCalls } from './panel-actions-shared';

export interface EspionagePanelActionsController {
  openEspionagePanel(): void;
}

export function createEspionagePanelActionsController(
  deps: PanelActionsCommonDeps,
  cross: PanelActionsCrossCalls,
): EspionagePanelActionsController {
  const views = deps.panelViews.espionage;
  let espionageGeneration = 0;

  function openEspionagePanel(): void {
    deps.hud.closeDrawer();
    const opening = deps.session.getState();
    const viewerId = opening.currentPlayer;
    const playthroughId = opening.playthroughId;
    const generation = ++espionageGeneration;
    const closeIfCurrent = (): void => {
      if (espionageGeneration !== generation) return;
      espionageGeneration++;
      deps.getElementById('espionage-panel')?.remove();
    };
    const isSessionCurrent = (): boolean => {
      if (espionageGeneration !== generation) return false;
      const live = deps.session.getState();
      return live.currentPlayer === viewerId && live.playthroughId === playthroughId;
    };
    const guardSession = (): boolean => {
      if (isSessionCurrent()) return true;
      closeIfCurrent();
      return false;
    };
    const chooseFriendlyCityTarget = (): { cityId: string; position: HexCoord } | null => {
      const choices = deps.currentCiv().cities
        .map(cityId => deps.session.getState().cities[cityId])
        .filter((city): city is NonNullable<GameState['cities'][string]> => city !== undefined);
      if (choices.length === 0) {
        deps.showNotification('No cities available for defensive espionage.', 'info');
        return null;
      }
      const selection = window.prompt(
        `Choose friendly city by id:\n${choices.map(city => city.id).join('\n')}`,
        requireIndex(choices, 0).id,
      );
      if (!selection || !guardSession()) return null;
      const city = deps.session.getState().cities[selection];
      if (!city || city.owner !== deps.session.getState().currentPlayer) {
        deps.showNotification('Invalid defensive target.', 'warning');
        return null;
      }
      return { cityId: city.id, position: city.position };
    };

    const chooseMission = (spyId: string): SpyMissionType | null => {
      const spy = deps.session.getState().espionage?.[deps.session.getState().currentPlayer]?.spies[spyId];
      const completedTechs = deps.currentCiv().techState.completed;
      // #524 MR2a review fix: flip_loyalty can never succeed against a capital (see
      // resolveMissionResult's guard in espionage-system.ts) -- don't offer it as a
      // choice when the spy's current target already is one. Without this, a spy
      // stationed in an enemy capital could "succeed" an 8-turn flip_loyalty mission
      // that silently does nothing, with no explanation.
      const spyTargetsCapital = Boolean(
        spy?.targetCivId && spy.targetCityId
          && getCapitalCityId(deps.session.getState(), spy.targetCivId) === spy.targetCityId,
      );
      const candidates = getAvailableMissions(completedTechs)
        .filter(mission => mission !== 'flip_loyalty' || !spyTargetsCapital);
      // The same eligibility source `startMission` revalidates with (#1222): what we offer is
      // exactly what can start. A remote mission's target is chosen after the offer.
      const esp = deps.session.getState().espionage?.[deps.session.getState().currentPlayer];
      const denials = candidates.map(mission => esp
        ? getMissionStartDenial(esp, spyId, mission, undefined, undefined, { targetToBeChosen: !missionRequiresPlacedSpy(mission) })
        : 'spy-not-found' as const);
      const missions = candidates.filter((_, index) => denials[index] === null);
      if (missions.length === 0) {
        const denial = denials.find(reason => reason !== null);
        if (denial) deps.showNotification(START_MISSION_FAILURE_MESSAGES[denial], 'warning');
        else deps.showNotification('No missions available for this spy.', 'info');
        return null;
      }
      // `window.prompt` always returns a plain string -- cast once here to the real
      // union type instead of casting at each downstream use site with `as any`.
      return window.prompt(`Choose mission:\n${missions.join('\n')}`, missions[0]) as SpyMissionType | null;
    };

    deps.uiLayer.appendChild(views.panel(opening, {
      onClose: closeIfCurrent,
      onShowCaptureChoice: (spyId, spyOwner) => {
        if (!guardSession()) return;
        // The verdict dialog is the decision surface; close the panel rather than leave a stale
        // captured-agent row behind after the player chooses expel/execute/interrogate.
        closeIfCurrent();
        deps.showEspionageCaptureChoice(spyId, spyOwner);
      },
      onAssignDefensive: (spyId) => {
        if (!guardSession()) return;
        const target = chooseFriendlyCityTarget();
        if (!target || !guardSession()) return;
        const result = dispatchPlayerEspionageActionCommand(deps, {
          action: { kind: 'embed', spyId, cityId: target.cityId },
        });
        if (!result.ok) return;
        deps.router.open('espionage');
        const cityName = result.outcome.cityName ?? target.cityId;
        deps.showNotification(`Spy embedded in ${cityName}. Counter-intelligence boosted.`, 'info');
      },
      onStartMission: (spyId) => {
        if (!guardSession()) return;
        const spy = deps.session.getState().espionage?.[deps.session.getState().currentPlayer]?.spies[spyId];
        if (!spy) {
          deps.showNotification(START_MISSION_FAILURE_MESSAGES['spy-not-found'], 'warning');
          return;
        }
        const mission = chooseMission(spyId);
        if (!mission || !guardSession()) return;
        const finishStart = (targetCivId: string | undefined, targetCityId: string | undefined): void => {
          const live = deps.session.getState();
          if (live.currentPlayer !== viewerId || live.playthroughId !== playthroughId) return;
          // Revalidate against the live state inside the canonical reducer (#1222, #1780).
          const started = dispatchPlayerEspionageActionCommand(deps, {
            action: {
              kind: 'start-mission',
              spyId,
              mission,
              ...(targetCivId !== undefined ? { targetCivId } : {}),
              ...(targetCityId !== undefined ? { targetCityId } : {}),
            },
          });
          if (!started.ok) {
            const msg = entryOf(START_MISSION_FAILURE_MESSAGES, started.reason)
              ?? started.message
              ?? 'Cannot start mission.';
            deps.showNotification(msg, 'warning');
            return;
          }
          deps.router.open('espionage');
          deps.showNotification(`Mission ${mission} started.`, 'info');
        };
        if (missionRequiresPlacedSpy(mission)) {
          const liveSpy = deps.session.getState().espionage?.[viewerId]?.spies[spyId];
          finishStart(liveSpy?.targetCivId ?? undefined, liveSpy?.targetCityId ?? undefined);
          return;
        }
        // #1780: a remote mission may only be aimed at what this player has earned: met empires
        // with a found city (or, for a city strike, the found cities themselves).
        const state = deps.session.getState();
        const pickerViewerId = state.currentPlayer;
        const pickerTurn = state.turn;
        const pickerPlaythroughId = state.playthroughId;
        let pickerState: 'active' | 'resolved' = 'active';
        const claimPicker = (): boolean => {
          if (pickerState !== 'active') return false;
          pickerState = 'resolved';
          return true;
        };
        views.targetPicker(deps.uiLayer, {
          missionLabel: getSpyMissionLabel(mission),
          mode: getRemoteMissionTargetMode(mission),
          targets: getRemoteMissionTargetsForViewer(state, pickerViewerId, mission),
          onChoose: target => {
            if (!claimPicker()) return;
            const live = deps.session.getState();
            if (
              live.currentPlayer !== pickerViewerId
              || live.turn !== pickerTurn
              || live.playthroughId !== pickerPlaythroughId
            ) return;
            finishStart(target.civId, target.cityId);
          },
          onCancel: () => {
            claimPicker();
          },
        });
      },
      onRecall: (spyId) => {
        if (!guardSession()) return;
        const result = dispatchPlayerEspionageActionCommand(deps, {
          action: { kind: 'recall', spyId },
        });
        if (!result.ok) return;
        deps.router.open('espionage');
        deps.showNotification('Spy recalled.', 'info');
      },
      onDebriefAgent: (spyId) => {
        if (!guardSession()) return;
        const result = dispatchPlayerEspionageActionCommand(deps, {
          action: { kind: 'debrief', spyId },
        });
        if (!result.ok) {
          const msg = entryOf(DEBRIEF_DENIAL_MESSAGES, result.reason)
            ?? result.message
            ?? 'Debrief unavailable.';
          deps.showNotification(msg, 'warning');
          return;
        }
        deps.router.open('espionage');
        deps.showNotification(`Debrief started. The spy will stand down for ${DEBRIEF_TURNS} turns while it is checked.`, 'info');
      },
      onExfiltrate: (spyId) => {
        if (!guardSession()) return;
        const result = dispatchPlayerEspionageActionCommand(deps, {
          action: { kind: 'exfiltrate', spyId },
        });
        if (!result.ok) {
          if (result.reason === 'no-capital' || result.reason === 'no-spawn-tile') {
            deps.showNotification(result.message ?? 'Cannot exfiltrate spy.', 'warning');
          }
          return;
        }
        // Refresh panel in place
        deps.getElementById('espionage-panel')?.remove();
        deps.router.open('espionage');
        deps.showNotification('Spy exfiltrated. Available again in 8 turns.', 'info');
      },
      onToggleCooldownMode: (spyId) => {
        if (!guardSession()) return;
        const result = dispatchPlayerEspionageActionCommand(deps, {
          action: { kind: 'toggle-cooldown-mode', spyId },
        });
        if (!result.ok) return;
        deps.getElementById('espionage-panel')?.remove();
        deps.router.open('espionage');
      },
      onUnembed: (spyId) => {
        if (!guardSession()) return;
        const result = dispatchPlayerEspionageActionCommand(deps, {
          action: { kind: 'unembed', spyId },
        });
        if (!result.ok) {
          if (result.reason === 'no-spawn-tile' && result.message) {
            deps.showNotification(result.message, 'warning');
          }
          return;
        }
        deps.getElementById('espionage-panel')?.remove();
        deps.router.open('espionage');
        deps.showNotification(`Spy recalled from ${result.outcome.cityName ?? 'city'}. Available in 5 turns.`, 'info');
      },
      onSweep: (spyId) => {
        if (!guardSession()) return;
        const result = dispatchPlayerEspionageActionCommand(deps, {
          action: { kind: 'sweep', spyId },
        });
        if (!result.ok) {
          const msg = entryOf(SWEEP_DENIAL_MESSAGES, result.reason)
            ?? result.message
            ?? 'Sweep unavailable.';
          deps.showNotification(msg, 'warning');
          return;
        }
        const count = result.outcome.expelledSpyIds?.length ?? 0;
        deps.showNotification(
          count > 0
            ? `Sweep caught ${count} enemy ${count === 1 ? 'spy' : 'spies'} and expelled them from the city.`
            : 'Sweep complete — no enemy spies detected.',
          count > 0 ? 'warning' : 'info',
        );
        deps.getElementById('espionage-panel')?.remove();
        deps.router.open('espionage');
      },
    }));
  }

  void cross; // symmetry with the other group factories (no peer cross-calls)

  return { openEspionagePanel };
}
