/**
 * Unit action commands: network intent, propagandist, found city, worker, preach, rest, skip, delete, fortify, pillage, automation, stack, upgrade, outpost, route, improvement replacement (#1243), split out of `selection-unit-commands.ts`.
 * Callbacks are moved verbatim; each reaches selection through the `SelectionCore` handle.
 */
import { publish } from '@/kernel/event-bus';
import { applyUnitPromotion } from '@/systems/unit-promotions';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { TRAINABLE_UNITS } from '@/domain/production';
import { hexKey } from '@/kernel/hex-utils';
import { handleFriendlyUnitStackTap } from '@/application/map-intents/unit-stack-selection';
import { usePropagandistAction } from '@/systems/propagandist-system';
import { canInspectCityForViewer } from '@/domain/visibility';
import { fortifyUnitInState, unfortifyUnitInState } from '@/systems/unit-lifecycle-system';
import { getPillagePreview, applyPillageToState, PILLAGE_BLOCKER_MESSAGES } from '@/systems/pillage-system';
import { formatImprovementYieldLabel, getImprovementDisplayName, type OutpostFoundingDenial } from '@/domain/resources';
import { evaluateUnitUpgrade } from '@/systems/unit-upgrade-system';
import { performEstablishOutpost } from '@/systems/worker-action-system';
import { applyWorkerAction } from '@/systems/worker-action-system';
import type { SelectionCommonDeps, SelectionCore, SelectedUnitCommands, SelectionCommandArgs } from './selection-shared';

// Site checks can depend on an unrevealed resource, so all site denials have the same copy.
const OUTPOST_SITE_UNAVAILABLE = 'An outpost cannot be established here.';
const OUTPOST_DENIAL_MESSAGES: Readonly<Record<OutpostFoundingDenial, string>> = {
  'unavailable-expedition': 'A deployed Expedition is required to establish an outpost.',
  'already-acted': 'This Expedition has already acted.',
  'unavailable-civ': 'This Expedition can no longer establish an outpost.',
  'missing-tile': 'There is no site here for an outpost.',
  'no-resource': OUTPOST_SITE_UNAVAILABLE,
  unresearched: OUTPOST_SITE_UNAVAILABLE,
  improved: OUTPOST_SITE_UNAVAILABLE,
  claimed: OUTPOST_SITE_UNAVAILABLE,
  'city-territory': OUTPOST_SITE_UNAVAILABLE,
};

export function createUnitActionCommands(
  deps: SelectionCommonDeps,
  core: SelectionCore,
  args: SelectionCommandArgs,
): Pick<SelectedUnitCommands, 'onOpenNetworkIntent' | 'onUsePropagandistAction' | 'onFoundCity' | 'onWorkerAction' | 'onPreach' | 'onRest' | 'onSkipTurn' | 'onDeleteUnit' | 'onFortify' | 'onPillage' | 'onStartAutoExplore' | 'onCancelAutoExplore' | 'onCancelJourney' | 'onOpenStack' | 'onUpgradeUnit' | 'onChoosePromotion' | 'onEstablishOutpost' | 'onEstablishRoute' | 'onReplaceImprovement'> {
  const { session, selection } = deps;
  const { unitId } = args;

  return {
    onOpenNetworkIntent: uid => deps.openNetworkIntentPanel(uid),
    onUsePropagandistAction: (uid, action, cityId) => {
      const state = session.getState();
      if (state.units[uid]?.owner !== state.currentPlayer || !canInspectCityForViewer(state, state.currentPlayer, cityId)) {
        return 'unavailable-to-viewer';
      }
      const result = usePropagandistAction(state, uid, action, cityId);
      if (!result.ok) return result.reason;
      session.commit(result.state);
      deps.showNotification(result.message, action === 'rally' ? 'success' : 'warning');
      core.selectUnit(uid);
    },
    onFoundCity: () => deps.foundCityAction(),
    onWorkerAction: action => deps.performWorkerAction(action),
    onPreach: (unitId, cityId) => deps.performPreach(unitId, cityId),
    onRest: () => deps.restAction(),
    onSkipTurn: uid => deps.getUnitTurnFlow().skipUnitAction(uid),
    onDeleteUnit: uid => deps.getUnitTurnFlow().showDeleteUnitConfirmation(uid),
    onFortify: uid => {
      const unit = session.getState().units[uid];
      if (!unit || unit.owner !== session.getState().currentPlayer) return;
      if (unit.isFortified) {
        session.commit(unfortifyUnitInState(session.getState(), session.getState().currentPlayer, uid));
        deps.showNotification('Unit unfortified.', 'info');
      } else {
        session.commit(fortifyUnitInState(session.getState(), session.getState().currentPlayer, uid));
        deps.showNotification('Unit fortified. +25% defense until unfortified or moved.', 'info');
      }
      core.selectUnit(uid);
    },
    onPillage: uid => {
      const state = session.getState();
      const offer = getPillagePreview(state, uid);
      if (!offer.ok || offer.unit.owner !== state.currentPlayer) return;
      const { gold: goldPreview, improvement } = offer;
      const openingViewerId = state.currentPlayer;
      const openingTurn = state.turn;
      const openingPlaythroughId = state.playthroughId;
      const targetLabel = improvement ? getImprovementDisplayName(improvement) : 'the road';
      const warWarning = !offer.requiresWar
        ? ''
        : '\n\nThis land belongs to someone you are at peace with: pillaging it declares war.';
      const preview = (goldPreview > 0
        ? `Pillage ${targetLabel}?\n\n+${goldPreview} gold, unit heals +25 HP.`
        : `Pillage ${targetLabel}?\n\nUnit heals +25 HP.`) + warWarning;
      if (!window.confirm(preview)) return;

      const liveState = session.getState();
      if (
        liveState.currentPlayer !== openingViewerId
        || liveState.turn !== openingTurn
        || liveState.playthroughId !== openingPlaythroughId
      ) {
        return;
      }
      const liveOffer = getPillagePreview(liveState, uid);
      if (!liveOffer.ok || liveOffer.unit.owner !== liveState.currentPlayer) return;

      if (liveOffer.requiresWar && liveOffer.tile.owner) {
        deps.ensurePlayerWarState(liveOffer.tile.owner);
      }

      const result = applyPillageToState(session.getState(), uid);
      if (!result.ok) {
        // #1755: a refusal is typed and explained, never a silent no-op (the war may be impossible, e.g. a vassal).
        deps.showNotification(PILLAGE_BLOCKER_MESSAGES[result.reason ?? 'nothing-to-pillage'], 'warning');
        return;
      }
      publish(deps.bus, result.events);
      session.commit(result.state);
      deps.showNotification(
        result.goldAwarded! > 0 ? `Pillaged ${targetLabel} for ${result.goldAwarded} gold.` : `Pillaged ${targetLabel}.`,
        'success',
      );
      core.selectUnit(uid);
    },
    onStartAutoExplore: uid => core.startAutoExplore(uid),
    onCancelAutoExplore: () => core.cancelAutoExplore(unitId),
    onCancelJourney: () => core.cancelJourney(unitId),
    onOpenStack: (coord) => {
      handleFriendlyUnitStackTap(session.getState(), coord, selection.getSelectedUnitId(), {
        onSelectUnit: core.selectUnit,
        onOpenStackPicker: deps.openUnitStackPicker,
      });
    },
    onUpgradeUnit: (uid) => {
      const unit = session.getState().units[uid];
      if (!unit || unit.owner !== session.getState().currentPlayer) return;
      const targetType = TRAINABLE_UNITS.find(entry => entry.type === unit.type)?.upgradesTo;
      if (!targetType) return;
      const upgrade = evaluateUnitUpgrade(session.getState(), uid, targetType);
      if (!upgrade.canUpgrade || !upgrade.targetType) return;
      if (deps.executeUpgrade(uid, upgrade.targetType)) {
        core.selectUnit(uid);
        deps.showNotification(`Upgraded to ${UNIT_DEFINITIONS[upgrade.targetType].name}!`, 'success');
      }
    },
    onChoosePromotion: (uid, promotionId) => {
      const state = session.getState();
      const unit = state.units[uid];
      if (!unit || unit.owner !== state.currentPlayer) return;
      const chosen = applyUnitPromotion(state, uid, promotionId);
      if (!chosen.ok) return;
      session.commit(chosen.state);
      deps.saves.autoSave(session.getState()).catch(() => {});
      core.selectUnit(uid);
    },
    onEstablishOutpost: (unitId) => {
      const state = session.getState();
      if (state.units[unitId]?.owner !== state.currentPlayer) return;
      const result = performEstablishOutpost(state, { civId: state.currentPlayer, unitId });
      if (!result.ok) {
        deps.showNotification(OUTPOST_DENIAL_MESSAGES[result.reason], 'warning');
        return;
      }
      session.commit(result.state);
      deps.saves.autoSave(session.getState()).catch(() => {});
      core.deselectUnit();
      deps.showNotification('Expedition planted a flag! Outpost completes in 2 turns.', 'success');
    },
    onEstablishRoute: deps.handleEstablishRoute,
    onReplaceImprovement: (action) => {
      const selectedUnitId = selection.getSelectedUnitId();
      if (!selectedUnitId) return;
      const opened = session.getState();
      const unit = opened.units[selectedUnitId];
      if (!unit || unit.owner !== opened.currentPlayer) return;
      const tileKey = hexKey(unit.position);
      const currentTile = opened.map.tiles[tileKey];
      if (!currentTile || currentTile.improvement === 'none') return;
      const existingName = getImprovementDisplayName(currentTile.improvement);
      const newName = getImprovementDisplayName(action);
      const existingYield = formatImprovementYieldLabel(currentTile.improvement) || undefined;
      const newYield = formatImprovementYieldLabel(action) || undefined;
      const uid = selectedUnitId;
      const openingViewerId = opened.currentPlayer;
      const openingTurn = opened.turn;
      const openingPlaythroughId = opened.playthroughId;
      type ReplacementDecisionState = 'pending' | 'settled';
      let decisionState: ReplacementDecisionState = 'pending';
      const stillCurrent = (): boolean => {
        const live = session.getState();
        return live.currentPlayer === openingViewerId
          && live.turn === openingTurn
          && live.playthroughId === openingPlaythroughId
          && live.units[uid]?.owner === openingViewerId;
      };
      deps.panelViews.mapEngagements.workerReplacementConfirm(deps.uiLayer, {
        existingName,
        newName,
        existingYield,
        newYield,
        onCancel: () => {
          if (decisionState !== 'pending') return;
          decisionState = 'settled';
          if (!stillCurrent()) return;
          core.selectUnit(uid);
        },
        onConfirm: () => {
          if (decisionState !== 'pending') return;
          decisionState = 'settled';
          if (!stillCurrent()) return;
          const result = applyWorkerAction(session.getState(), uid, action, { allowReplacement: true });
          if (!result.ok) return;
          session.commit(result.state);
          for (const event of result.events) {
            if (event.type === 'improvement:started') {
              deps.bus.emit('improvement:started', event.payload);
            } else if (event.type === 'road:started') {
              deps.bus.emit('road:started', event.payload);
            } else {
              deps.bus.emit('unit:destroyed', event.payload);
            }
          }
          if (result.workerConsumed || result.workerLost || !session.getState().units[uid]) {
            core.deselectUnit();
          } else {
            core.selectUnit(uid);
          }
          deps.showNotification(result.message, result.workerLost ? 'warning' : 'info');
        },
      });
    },
  };
}
