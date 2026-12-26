/**
 * General-ability and panel-chrome commands: close, tutorials, hall of fame, rally, seize the moment, last stand, strategic launch (#1243), split out of `selection-unit-commands.ts`.
 * Callbacks are moved verbatim; each reaches selection through the `SelectionCore` handle.
 */
import { hexKey, mapHexesInRange } from '@/kernel/hex-utils';
import { getRallyPreview, issueRally, getSeizeTheMomentEligibleUnits, issueSeizeTheMoment, getBreachPreview, getBreachTargetCityIds, issueBreach } from '@/systems/great-general-abilities';
import { getGeneralIdentityForUnit } from '@/systems/great-general-presentation';
import { describeGeneralAbilityMoment } from '@/systems/great-general-ability-presentation';
import { executeStrategicLaunch } from '@/systems/strategic-launch-execution-system';
import { resolveGeneralDefinition } from '@/systems/great-general-definitions';
import { getEffectiveCommandStats } from '@/systems/great-general-system';
import type { SelectionCommonDeps, SelectionCore, SelectedUnitCommands, SelectionCommandArgs } from './selection-shared';

export function createGeneralCommands(
  deps: SelectionCommonDeps,
  core: SelectionCore,
  _args: SelectionCommandArgs,
): Pick<SelectedUnitCommands, 'onClose' | 'onReopenSupplyTutorial' | 'onReopenGeneralTutorial' | 'onOpenHallOfFame' | 'onOpenRally' | 'onPrepareStrategicLaunch' | 'onOpenSeize' | 'onOpenBreach' | 'onStartLastStandTargeting'> {
  const { session, selection } = deps;
  function bindGeneral(id: string) {
    const { currentPlayer, turn, playthroughId } = session.getState();
    return () => {
      const live = session.getState();
      return live.currentPlayer === currentPlayer
        && live.turn === turn
        && live.playthroughId === playthroughId
        && live.units[id]?.owner === currentPlayer;
    };
  }

  return {
    onClose: () => core.deselectUnit(),
    onReopenSupplyTutorial: () => {
      deps.advisorSystem.resetMessage('supply_intro');
      deps.advisorSystem.check(session.getState());
    },
    onReopenGeneralTutorial: () => {
      deps.advisorSystem.resetMessage('general_command_intro');
      deps.advisorSystem.check(session.getState());
    },
    onOpenHallOfFame: deps.openHallOfFame,
    onOpenRally: (generalUnitId: string) => {
      const stillInCommand = bindGeneral(generalUnitId);
      if (!stillInCommand()) return;
      const preview = getRallyPreview(session.getState(), generalUnitId);
      type CommandDecisionState = 'pending' | 'settled';
      let decisionState: CommandDecisionState = 'pending';
      deps.panelViews.generalCommands.rally(
        deps.uiLayer,
        preview,
        () => {
          if (decisionState !== 'pending') return;
          decisionState = 'settled';
          if (!stillInCommand()) return;
          const before = session.getState();
          const after = issueRally(before, generalUnitId);
          session.commit(after);
          const moment = describeGeneralAbilityMoment('rally', before, after, generalUnitId);
          if (moment) deps.bus.emit('general:command-used', { moment });
          core.selectUnit(generalUnitId); // refresh the panel so charges/cooldown reflect immediately
        },
        () => {
          decisionState = 'settled';
        },
        getGeneralIdentityForUnit(session.getState(), generalUnitId),
      );
    },
    onPrepareStrategicLaunch: (subUnitId: string) => {
      const opened = session.getState();
      const unit = opened.units[subUnitId];
      if (!unit || unit.owner !== opened.currentPlayer) return;
      const openingViewerId = opened.currentPlayer;
      const openingTurn = opened.turn;
      const openingPlaythroughId = opened.playthroughId;
      type LaunchDecisionState = 'pending' | 'settled';
      let launchState: LaunchDecisionState = 'pending';
      const stillCurrent = (): boolean => {
        const live = session.getState();
        return live.currentPlayer === openingViewerId
          && live.turn === openingTurn
          && live.playthroughId === openingPlaythroughId
          && live.units[subUnitId]?.owner === openingViewerId;
      };
      deps.panelViews.city.strategicLaunch(deps.uiLayer, opened, openingViewerId, {
        onSetPreview: preview => {
          if (preview === null) {
            deps.renderLoop.setStrategicLaunchPreview(null);
            return;
          }
          if (launchState !== 'pending' || !stillCurrent()) return;
          deps.renderLoop.setStrategicLaunchPreview(preview);
        },
        onConfirmLaunch: targetCityId => {
          if (launchState !== 'pending') return;
          launchState = 'settled';
          if (!stillCurrent()) return;
          const live = session.getState();
          const targetCivId = live.cities[targetCityId]?.owner;
          const result = executeStrategicLaunch(live, openingViewerId, targetCityId);
          if (result.ok && targetCivId) {
            session.commit(result.state);
            deps.showNotification('Strategic strike launched.', 'warning');
            deps.bus.emit('city:strategic-strike', { cityId: targetCityId, recipientCivId: targetCivId, actorCivId: openingViewerId, goldLost: result.goldLost, garrisonHpLost: result.garrison?.hpLost, garrisonObservedByActor: result.garrison?.observedByActor });
          }
        },
        onClose: () => {},
      });
    },
    onOpenSeize: (generalUnitId: string) => {
      const stillInCommand = bindGeneral(generalUnitId);
      if (!stillInCommand()) return;
      const { eligible, capacity } = getSeizeTheMomentEligibleUnits(session.getState(), generalUnitId);
      type CommandDecisionState = 'pending' | 'settled';
      let decisionState: CommandDecisionState = 'pending';
      deps.panelViews.generalCommands.seizeTheMoment(
        deps.uiLayer,
        generalUnitId,
        eligible,
        capacity,
        (selectedUnitIds) => {
          if (decisionState !== 'pending') return;
          decisionState = 'settled';
          if (!stillInCommand()) return;
          const before = session.getState();
          const after = issueSeizeTheMoment(before, generalUnitId, selectedUnitIds);
          session.commit(after);
          const moment = describeGeneralAbilityMoment('seize', before, after, generalUnitId);
          if (moment) deps.bus.emit('general:command-used', { moment });
          // #1807: the issuance drops candidates the grant cannot serve and refuses to
          // burn the charge when none can — a stale picker callback (state changed since
          // the pool was listed) must tell the player why nothing happened, not pass
          // silently (the same refusal-copy pattern as Breach's panel above).
          else deps.showNotification('None of the selected units can act on the Moment.', 'warning');
          core.selectUnit(generalUnitId);
        },
        () => {
          decisionState = 'settled';
        },
        getGeneralIdentityForUnit(session.getState(), generalUnitId),
      );
    },
    onOpenBreach: (generalUnitId: string) => {
      const stillInCommand = bindGeneral(generalUnitId);
      if (!stillInCommand()) return;
      const previews = getBreachTargetCityIds(session.getState(), generalUnitId)
        .map(cityId => getBreachPreview(session.getState(), generalUnitId, cityId));
      type CommandDecisionState = 'pending' | 'settled';
      let decisionState: CommandDecisionState = 'pending';
      deps.panelViews.generalCommands.breach(
        deps.uiLayer,
        previews,
        (cityId) => {
          if (decisionState !== 'pending') return;
          decisionState = 'settled';
          if (!stillInCommand()) return;
          const before = session.getState();
          const after = issueBreach(before, generalUnitId, cityId);
          session.commit(after);
          const moment = describeGeneralAbilityMoment('breach', before, after, generalUnitId);
          if (moment) deps.bus.emit('general:command-used', { moment });
          else deps.showNotification('That city can no longer be breached.', 'warning');
          core.selectUnit(generalUnitId);
        },
        () => {
          decisionState = 'settled';
        },
        getGeneralIdentityForUnit(session.getState(), generalUnitId),
      );
    },
    onStartLastStandTargeting: (generalUnitId: string) => {
      const state = session.getState();
      const general = state.units[generalUnitId];
      const definition = general ? resolveGeneralDefinition(state, general.generalDefinitionId) : undefined;
      if (!general || general.owner !== state.currentPlayer || !definition) return;
      const { commandRange } = getEffectiveCommandStats(general, definition);
      const range = mapHexesInRange(state.map, general.position, commandRange)
        .filter(coord => Boolean(state.map.tiles[hexKey(coord)]));
      selection.setPendingIntent({ kind: 'last-stand-target', unitId: generalUnitId, range });
      deps.showNotification('Choose a hex to hold, within your General\'s command range.', 'info');
    },
  };
}
