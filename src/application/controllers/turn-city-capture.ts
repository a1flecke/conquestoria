/** Occupy / raze resolution after a player assault. */
import type { CivBonusEffect } from '@/domain/civs';
import { dispatchPlayerUnitActionCommand } from './command-unit-action-dispatch';
import type { TurnFlowController, TurnFlowControllerDeps } from './turn-flow-shared';

export interface TurnCityCapture {
  finalizePendingCityCaptureChoice: TurnFlowController['finalizePendingCityCaptureChoice'];
}

export function createTurnCityCapture(deps: TurnFlowControllerDeps): TurnCityCapture {
  const { session, selection, bus } = deps;

  function finalizePendingCityCaptureChoice(
    disposition: 'occupy' | 'raze',
    attackerBonus?: CivBonusEffect,
  ): void {
    const captureIntent = selection.getPendingIntent();
    if (captureIntent.kind !== 'city-capture') return;

    const pending = captureIntent.choice;
    const cityBeforeResolution = session.getState().cities[pending.cityId];
    const cityName = cityBeforeResolution?.name ?? pending.cityId;

    selection.setPendingIntent({ kind: 'none' });
    deps.getElementById('city-capture-panel')?.remove();
    session.batch(() => {
      const result = dispatchPlayerUnitActionCommand({ session, bus }, {
        action: {
          kind: 'finalize-city-capture',
          pending,
          disposition,
          navalRaidingBonus: attackerBonus?.type === 'naval_raiding',
        },
      });
      if (!result.ok) return;
      deps.refreshVictoryProgressPanel();

      if (result.outcome.captureDisposition === 'occupied') {
        if (attackerBonus?.type === 'naval_raiding') {
          deps.showNotification('Viking raid spoils! +30 gold', 'success');
        }
        deps.showNotification(`We have captured ${cityName}!`, 'success');
      } else {
        deps.showNotification(`${cityName} was razed! +${result.outcome.goldAwarded ?? 0} gold`, 'success');
      }
    });
    if (deps.scheduleSelectNextUnit) {
      deps.scheduleSelectNextUnit();
    } else {
      deps.selectNextUnit();
    }
  }

  return { finalizePendingCityCaptureChoice };
}
