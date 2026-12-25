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
    const { currentPlayer, turn } = session.getState();
    return () => {
      const live = session.getState();
      return live.currentPlayer === currentPlayer && live.turn === turn && live.units[id]?.owner === currentPlayer;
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
      deps.panelViews.generalCommands.rally(
        deps.uiLayer,
        preview,
        () => {
          if (!stillInCommand()) return;
          const before = session.getState();
          const after = issueRally(before, generalUnitId);
          session.commit(after);
          const moment = describeGeneralAbilityMoment('rally', before, after, generalUnitId);
          if (moment) deps.bus.emit('general:command-used', { moment });
          core.selectUnit(generalUnitId); // refresh the panel so charges/cooldown reflect immediately
        },
        () => {},
        getGeneralIdentityForUnit(session.getState(), generalUnitId),
      );
    },
    onPrepareStrategicLaunch: (subUnitId: string) => {
      const unit = session.getState().units[subUnitId];
      if (!unit) return;
      deps.panelViews.city.strategicLaunch(deps.uiLayer, session.getState(), unit.owner, {
        onSetPreview: preview => deps.renderLoop.setStrategicLaunchPreview(preview),
        onConfirmLaunch: targetCityId => {
          const targetCivId = session.getState().cities[targetCityId]?.owner;
          const result = executeStrategicLaunch(session.getState(), unit.owner, targetCityId);
          if (result.ok && targetCivId) {
            session.commit(result.state);
            deps.showNotification('Strategic strike launched.', 'warning');
            deps.bus.emit('city:strategic-strike', { cityId: targetCityId, recipientCivId: targetCivId, actorCivId: unit.owner, goldLost: result.goldLost, garrisonHpLost: result.garrison?.hpLost, garrisonObservedByActor: result.garrison?.observedByActor });
          }
        },
        onClose: () => {},
      });
    },
    onOpenSeize: (generalUnitId: string) => {
      const stillInCommand = bindGeneral(generalUnitId);
      if (!stillInCommand()) return;
      const { eligible, capacity } = getSeizeTheMomentEligibleUnits(session.getState(), generalUnitId);
      deps.panelViews.generalCommands.seizeTheMoment(
        deps.uiLayer,
        generalUnitId,
        eligible,
        capacity,
        (selectedUnitIds) => {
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
        () => {},
        getGeneralIdentityForUnit(session.getState(), generalUnitId),
      );
    },
    onOpenBreach: (generalUnitId: string) => {
      const stillInCommand = bindGeneral(generalUnitId);
      if (!stillInCommand()) return;
      const previews = getBreachTargetCityIds(session.getState(), generalUnitId)
        .map(cityId => getBreachPreview(session.getState(), generalUnitId, cityId));
      deps.panelViews.generalCommands.breach(
        deps.uiLayer,
        previews,
        (cityId) => {
          if (!stillInCommand()) return;
          const before = session.getState();
          const after = issueBreach(before, generalUnitId, cityId);
          session.commit(after);
          const moment = describeGeneralAbilityMoment('breach', before, after, generalUnitId);
          if (moment) deps.bus.emit('general:command-used', { moment });
          else deps.showNotification('That city can no longer be breached.', 'warning');
          core.selectUnit(generalUnitId);
        },
        () => {},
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
