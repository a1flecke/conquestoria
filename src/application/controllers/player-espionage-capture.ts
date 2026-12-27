import { draftOf } from '@/kernel/immutability';
import { requireIndex } from '@/systems/record-entry';
/**
 * Espionage capture choice dialog (#1243), split out of `player-action-controller.ts`:
 * expel / execute / interrogate a captured spy. Body verbatim.
 */
import { findSpyReturnTile } from '@/systems/unit-spawn-placement';
import { createUnit } from '@/systems/unit-lifecycle';
import { modifyRelationship, recordSpyCaught } from '@/systems/diplomacy-state';
import { getSpyCaptureRelationshipPenalty, expelSpy, executeSpy, startInterrogation } from '@/systems/espionage-system';
import { getCapitalCity } from '@/systems/capital-system';
import type { PlayerActionController, PlayerActionControllerDeps } from './player-action-shared';
import { withUnit } from '@/systems/unit-record';
import { withMajorCiv, requireMajorCiv } from '@/systems/civilization-liveness';

export interface PlayerEspionageCapture {
  showEspionageCaptureChoice: PlayerActionController['showEspionageCaptureChoice'];
}

type VerdictDecisionState = 'active' | 'resolved';

export function createPlayerEspionageCapture(deps: PlayerActionControllerDeps): PlayerEspionageCapture {
  function showEspionageCaptureChoice(spyId: string, spyOwner: string): void {
    const initialState = deps.session.getState();
    const openedViewerId = initialState.currentPlayer;
    const initialCaptorEsp = initialState.espionage?.[openedViewerId];
    const spy = initialState.espionage?.[spyOwner]?.spies[spyId];
    if (!initialCaptorEsp || !spy) return;
    const spyOwnerName = initialState.civilizations[spyOwner]?.name ?? spyOwner;

    // D1: always reveal true identity to captor regardless of disguise
    const captureMessage = `You have captured ${spy.name}, a ${spy.unitType} belonging to ${spyOwnerName}.`;

    // infiltrated spies are inside the city (distance 0); otherwise use boundary penalty
    const distanceToCity = spy.infiltrationCityId ? 0 : 1;
    const relPenalty = getSpyCaptureRelationshipPenalty(distanceToCity);

    let verdictState: VerdictDecisionState = 'active';
    const claimVerdict = (): boolean => {
      if (verdictState !== 'active') return false;
      verdictState = 'resolved';
      return true;
    };
    const openingPlaythroughId = initialState.playthroughId;
    const getLiveCaptureContext = () => {
      const liveState = deps.session.getState();
      if (liveState.currentPlayer !== openedViewerId || liveState.playthroughId !== openingPlaythroughId) return null;
      const liveCaptorEsp = liveState.espionage?.[openedViewerId];
      const liveOwnerEsp = liveState.espionage?.[spyOwner];
      const liveSpy = liveOwnerEsp?.spies[spyId];
      if (!liveCaptorEsp || !liveOwnerEsp || !liveSpy) return null;
      return { liveState, captorId: openedViewerId, liveCaptorEsp, liveOwnerEsp, liveSpy };
    };

    deps.notifier.choice(captureMessage, [
      {
        label: `Expel (${relPenalty} relations)`,
        onClick: () => {
          if (!claimVerdict()) return;
          const live = getLiveCaptureContext();
          if (!live) return;
          const { captorId } = live;
          let expelledSpyId = spyId;
          // Three writes, one publication (#1015).
          deps.session.batch(() => {
            const updatedOwnerEsp = expelSpy(requireIndex(deps.session.getState().espionage!, spyOwner), spyId, 15);
            const capital = getCapitalCity(deps.session.getState(), spyOwner);
            // The expelled spy walks home into its capital, or beside it if a foreign unit holds it.
            const homeTile = capital
              ? findSpyReturnTile(deps.session.getState(), spyOwner, spy.unitType, capital.position)
              : null;
            if (homeTile) {
              const idCounters = draftOf(deps.session.getState().idCounters);
              const newUnit = createUnit(spy.unitType, spyOwner, homeTile, idCounters);
              deps.session.commit({
                ...withMajorCiv(withUnit(deps.session.getState(), newUnit), spyOwner, current => ({
                  ...current,
                  units: [...current.units, newUnit.id],
                })),
                idCounters,
              });
              const { [spyId]: _old, ...rest } = updatedOwnerEsp.spies;
              deps.session.commit({
                ...deps.session.getState(),
                espionage: {
                  ...deps.session.getState().espionage,
                  [spyOwner]: {
                    ...updatedOwnerEsp,
                    spies: { ...rest, [newUnit.id]: { ...requireIndex(updatedOwnerEsp.spies, spyId), id: newUnit.id } },
                  },
                },
              });
              expelledSpyId = newUnit.id;
            } else {
              deps.session.commit({ ...deps.session.getState(), espionage: { ...deps.session.getState().espionage, [spyOwner]: updatedOwnerEsp } });
            }
            // Bilateral: captor's view of spy owner AND spy owner's view of captor
            const expelTurn = deps.session.getState().turn;
            deps.session.commit({
              ...deps.session.getState(),
              civilizations: {
                ...deps.session.getState().civilizations,
                [captorId]: {
                  ...requireMajorCiv(deps.session.getState().civilizations, captorId, 'expel captured spy'),
                  diplomacy: recordSpyCaught(modifyRelationship(
                    requireMajorCiv(deps.session.getState().civilizations, captorId, 'expel captured spy').diplomacy, spyOwner, relPenalty,
                  ), spyOwner, expelTurn),
                },
                [spyOwner]: {
                  ...requireMajorCiv(deps.session.getState().civilizations, spyOwner, 'expel captured spy'),
                  diplomacy: recordSpyCaught(modifyRelationship(
                    requireMajorCiv(deps.session.getState().civilizations, spyOwner, 'expel captured spy').diplomacy, captorId, relPenalty,
                  ), captorId, expelTurn),
                },
              },
            });
            deps.showNotification(`${spy.name} expelled. Will return to their capital after 15 turns.`, 'info');
          });
          // The spy owner gets the same setback notice the turn/AI expulsion paths emit (#419 Shadows & Secrets).
          deps.bus.emit('espionage:spy-expelled', {
            civId: spyOwner,
            spyId: expelledSpyId,
            spyName: spy.name,
            fromCivId: captorId,
            cooldownTurns: 15,
          });
        },
      },
      {
        label: 'Execute',
        danger: true,
        onClick: () => {
          if (!claimVerdict()) return;
          if (!getLiveCaptureContext()) return;
          let confirmState: VerdictDecisionState = 'active';
          const claimConfirm = (): boolean => {
            if (confirmState !== 'active') return false;
            confirmState = 'resolved';
            return true;
          };
          // Second in-panel confirmation -- no window.confirm on mobile
          deps.notifier.choice(
            `Execute ${spy.name}? This cannot be undone and will severely damage relations with ${spyOwnerName}.`,
            [
              {
                label: 'Cancel',
                onClick: () => {
                  if (!claimConfirm()) return;
                  if (!getLiveCaptureContext()) return;
                  showEspionageCaptureChoice(spyId, spyOwner);
                },
              },
              {
                label: 'Confirm Execute',
                danger: true,
                onClick: () => {
                  if (!claimConfirm()) return;
                  const live = getLiveCaptureContext();
                  if (!live) return;
                  const { captorId, liveState, liveOwnerEsp } = live;
                  const executeTurn = liveState.turn;
                  deps.session.commit({
                    ...liveState,
                    espionage: {
                      ...liveState.espionage,
                      [spyOwner]: executeSpy(liveOwnerEsp, spyId),
                    },
                    // Bilateral: captor's view AND spy owner's view
                    civilizations: {
                      ...liveState.civilizations,
                      [captorId]: {
                        ...requireMajorCiv(liveState.civilizations, captorId, 'execute captured spy'),
                        diplomacy: recordSpyCaught(modifyRelationship(
                          requireMajorCiv(liveState.civilizations, captorId, 'execute captured spy').diplomacy, spyOwner, relPenalty * 2,
                        ), spyOwner, executeTurn),
                      },
                      [spyOwner]: {
                        ...requireMajorCiv(liveState.civilizations, spyOwner, 'execute captured spy'),
                        diplomacy: recordSpyCaught(modifyRelationship(
                          requireMajorCiv(liveState.civilizations, spyOwner, 'execute captured spy').diplomacy, captorId, relPenalty * 2,
                        ), captorId, executeTurn),
                      },
                    },
                  });
                  deps.bus.emit('espionage:spy-executed', {
                    executingCivId: captorId, spyOwner, spyId, spyName: spy.name,
                  });
                  deps.showNotification(`${spy.name} has been executed.`, 'warning');
                },
              },
            ],
          );
        },
      },
      {
        label: 'Interrogate (4 turns)',
        onClick: () => {
          if (!claimVerdict()) return;
          const live = getLiveCaptureContext();
          if (!live) return;
          const { captorId, liveState, liveCaptorEsp, liveOwnerEsp, liveSpy } = live;
          deps.session.commit({
            ...liveState,
            espionage: {
              ...liveState.espionage,
              [captorId]: startInterrogation(liveCaptorEsp, spyId, spyOwner),
              // Set spy status to 'interrogated' on the spy owner's record
              [spyOwner]: {
                ...liveOwnerEsp,
                spies: {
                  ...liveOwnerEsp.spies,
                  [spyId]: { ...liveSpy, status: 'interrogated', currentMission: null },
                },
              },
            },
          });
          deps.showNotification(`${spy.name} is being interrogated. Check the Intel panel for results.`, 'info');
        },
      },
    ]);
  }

  return { showEspionageCaptureChoice };
}
