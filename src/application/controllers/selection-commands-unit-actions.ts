/**
 * Unit action commands: network intent, propagandist, found city, worker, preach, rest, skip, delete, fortify, pillage, automation, stack, upgrade, outpost, route, improvement replacement (#1243), split out of `selection-unit-commands.ts`.
 * Callbacks are moved verbatim; each reaches selection through the `SelectionCore` handle.
 */
import { getWorkerReplacementOffer } from '@/domain/units';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { TRAINABLE_UNITS } from '@/domain/production';
import { handleFriendlyUnitStackTap } from '@/application/map-intents/unit-stack-selection';
import { canInspectCityForViewer } from '@/domain/visibility';
import { getPlayerPillageOffer, PILLAGE_BLOCKER_MESSAGES } from '@/systems/pillage-system';
import type { PropagandistActionDenial } from '@/systems/propagandist-system';
import { formatImprovementYieldLabel, getImprovementDisplayName, type OutpostFoundingDenial } from '@/domain/resources';
import { evaluateUnitUpgrade } from '@/systems/unit-upgrade-system';
import { hexKey } from '@/kernel/hex-utils';
import { entryOf } from '@/kernel/record-entry';
import { dispatchPlayerUnitActionCommand } from './command-unit-action-dispatch';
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
      const result = dispatchPlayerUnitActionCommand({ session, bus: deps.bus }, {
        action: { kind: 'propagandist', unitId: uid, action, cityId },
      });
      if (!result.ok) return result.reason as PropagandistActionDenial;
      deps.showNotification(result.outcome.message ?? '', action === 'rally' ? 'success' : 'warning');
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
      const nextFortified = !unit.isFortified;
      const result = dispatchPlayerUnitActionCommand({ session, bus: deps.bus }, {
        action: { kind: 'fortify', unitId: uid, fortified: nextFortified },
      });
      if (!result.ok) return;
      deps.showNotification(
        nextFortified ? 'Unit fortified. +25% defense until unfortified or moved.' : 'Unit unfortified.',
        'info',
      );
      core.selectUnit(uid);
    },
    onPillage: uid => {
      const before = session.getState();
      const offer = getPlayerPillageOffer(before, uid);
      if (!offer.ok) return;
      const expectedUnit = before.units[uid];
      const expectedTileKey = expectedUnit ? hexKey(expectedUnit.position) : undefined;
      const { gold: goldPreview, improvement } = offer;
      const targetLabel = improvement ? getImprovementDisplayName(improvement) : 'the road';
      const warWarning = !offer.requiresWar
        ? ''
        : '\n\nThis land belongs to someone you are at peace with: pillaging it declares war.';
      const preview = (goldPreview > 0
        ? `Pillage ${targetLabel}?\n\n+${goldPreview} gold, unit heals +25 HP.`
        : `Pillage ${targetLabel}?\n\nUnit heals +25 HP.`) + warWarning;
      if (!window.confirm(preview)) return;

      const target = offer.getWarTarget(session.getState());
      if (!target.ok) return;
      if (target.warTarget) deps.ensurePlayerWarState(target.warTarget);

      // Revalidate the bound offer terms before executing the command so a mid-dialog change refuses cleanly.
      const boundCheck = offer.getWarTarget(session.getState());
      if (!boundCheck.ok) return;

      const result = dispatchPlayerUnitActionCommand({ session, bus: deps.bus }, {
        action: { kind: 'pillage', unitId: uid, expectedTileKey },
      });
      if (!result.ok) {
        if (result.reason === 'confirmation-changed') return;
        // #1755: a refusal is typed and explained, never a silent no-op (the war may be impossible, e.g. a vassal).
        const msg = entryOf(PILLAGE_BLOCKER_MESSAGES, result.reason) ?? PILLAGE_BLOCKER_MESSAGES['nothing-to-pillage'];
        deps.showNotification(msg, 'warning');
        return;
      }
      const goldAwarded = result.outcome.goldAwarded ?? 0;
      deps.showNotification(
        goldAwarded > 0 ? `Pillaged ${targetLabel} for ${goldAwarded} gold.` : `Pillaged ${targetLabel}.`,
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
      const chosen = dispatchPlayerUnitActionCommand({ session, bus: deps.bus }, {
        action: { kind: 'choose-promotion', unitId: uid, promotionId },
      });
      if (!chosen.ok) return;
      deps.saves.autoSave(session.getState()).catch(() => {});
      core.selectUnit(uid);
    },
    onEstablishOutpost: (unitId) => {
      const state = session.getState();
      if (state.units[unitId]?.owner !== state.currentPlayer) return;
      const result = dispatchPlayerUnitActionCommand({ session, bus: deps.bus }, {
        action: { kind: 'establish-outpost', unitId },
      });
      if (!result.ok) {
        deps.showNotification(entryOf(OUTPOST_DENIAL_MESSAGES, result.reason) ?? OUTPOST_SITE_UNAVAILABLE, 'warning');
        return;
      }
      deps.saves.autoSave(session.getState()).catch(() => {});
      core.deselectUnit();
      deps.showNotification('Expedition planted a flag! Outpost completes in 2 turns.', 'success');
    },
    onEstablishRoute: deps.handleEstablishRoute,
    onReplaceImprovement: (action) => {
      if (selection.getSelectedUnitId() !== unitId) return;
      const openingState = session.getState();
      const openingUnit = openingState.units[unitId];
      const offer = getWorkerReplacementOffer(openingState, unitId, action);
      if (!offer.ok || !openingUnit) return;
      const expectedTileKey = hexKey(openingUnit.position);
      const expectedExistingImprovement = offer.existingImprovement;
      const existingName = getImprovementDisplayName(offer.existingImprovement);
      const newName = getImprovementDisplayName(action);
      const existingYield = formatImprovementYieldLabel(offer.existingImprovement) || undefined;
      const newYield = formatImprovementYieldLabel(action) || undefined;
      type ReplacementDecisionState = 'pending' | 'settled';
      let decisionState: ReplacementDecisionState = 'pending';
      deps.panelViews.mapEngagements.workerReplacementConfirm(deps.uiLayer, {
        existingName,
        newName,
        existingYield,
        newYield,
        onCancel: () => {
          if (decisionState !== 'pending') return;
          decisionState = 'settled';
          if (offer.isCurrent(session.getState())) core.selectUnit(unitId);
        },
        onConfirm: () => {
          if (decisionState !== 'pending') return;
          decisionState = 'settled';
          if (!offer.isCurrent(session.getState())) return;
          const result = dispatchPlayerUnitActionCommand({ session, bus: deps.bus }, {
            action: {
              kind: 'worker-action',
              unitId,
              action,
              allowReplacement: true,
              expectedTileKey,
              expectedExistingImprovement,
            },
          });
          if (!result.ok) return;
          if (result.outcome.unitConsumed || result.outcome.workerLost || !session.getState().units[unitId]) {
            core.deselectUnit();
          } else {
            core.selectUnit(unitId);
          }
          deps.showNotification(result.outcome.message ?? '', result.outcome.workerLost ? 'warning' : 'info');
        },
      });
    },
  };
}
