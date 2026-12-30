/**
 * Espionage capture choice dialog (#1243), split out of `player-action-controller.ts`:
 * expel / execute / interrogate a captured spy routed through `dispatchCommand`.
 */
import { getSpyCaptureRelationshipPenalty } from '@/systems/espionage-system';
import { dispatchPlayerEspionageActionCommand } from './command-empire-action-dispatch';
import type { PlayerActionController, PlayerActionControllerDeps } from './player-action-shared';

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
    const isCaptureStillCurrent = (): boolean => {
      const liveState = deps.session.getState();
      if (liveState.currentPlayer !== openedViewerId || liveState.playthroughId !== openingPlaythroughId) return false;
      return Boolean(liveState.espionage?.[openedViewerId] && liveState.espionage[spyOwner]?.spies[spyId]);
    };

    deps.notifier.choice(captureMessage, [
      {
        label: `Expel (${relPenalty} relations)`,
        onClick: () => {
          if (!claimVerdict() || !isCaptureStillCurrent()) return;
          const result = dispatchPlayerEspionageActionCommand(deps, {
            action: { kind: 'capture-verdict', spyId, spyOwner, verdict: 'expel' },
          });
          if (!result.ok) return;
          deps.showNotification(`${spy.name} expelled. Will return to their capital after 15 turns.`, 'info');
        },
      },
      {
        label: 'Execute',
        danger: true,
        onClick: () => {
          if (!claimVerdict() || !isCaptureStillCurrent()) return;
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
                  if (!claimConfirm() || !isCaptureStillCurrent()) return;
                  showEspionageCaptureChoice(spyId, spyOwner);
                },
              },
              {
                label: 'Confirm Execute',
                danger: true,
                onClick: () => {
                  if (!claimConfirm() || !isCaptureStillCurrent()) return;
                  const result = dispatchPlayerEspionageActionCommand(deps, {
                    action: { kind: 'capture-verdict', spyId, spyOwner, verdict: 'execute' },
                  });
                  if (!result.ok) return;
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
          if (!claimVerdict() || !isCaptureStillCurrent()) return;
          const result = dispatchPlayerEspionageActionCommand(deps, {
            action: { kind: 'capture-verdict', spyId, spyOwner, verdict: 'interrogate' },
          });
          if (!result.ok) return;
          deps.showNotification(`${spy.name} is being interrogated. Check the Intel panel for results.`, 'info');
        },
      },
    ]);
  }

  return { showEspionageCaptureChoice };
}
