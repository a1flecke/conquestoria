/**
 * Combat and conquest actions (#1243), split out of `player-action-controller.ts`: attack,
 * bombard, hold siege, city / camp assault and city-state conquest. Every action still
 * routes through its canonical contract (#1219 attack, #966 city interaction); bodies
 * verbatim. `ensurePlayerWarState` is the unit-actions slice's, reached through `cross`.
 */
import { fireFirstBombardmentTip } from '@/application/advisor-system';
import type { CivBonusEffect, CombatResult, HexCoord } from '@/core/types';
import {
  buildUnitOccupancy,
  canSpendUnitAction,
  hasHostileUnitAtCoord,
} from '@/domain/units';
import { hexKey, parseHexKey } from '@/kernel/hex-utils';
import { canUnitAttackTarget, getEmbarkedAssaultTarget } from '@/systems/attack-targeting';
import { getCaptureNotificationLabel } from '@/systems/combat-reward-system';
import { BEAST_DEFINITIONS } from '@/systems/beast-definitions';
import { describeFailedCityAssault, shouldPromptForPlayerCityCapture } from '@/application/city-assault-flow';
import { canUnitOccupyCity, type MajorCityAssaultFailureReason } from '@/systems/city-capture-system';
import {
  dispatchPlayerAttackCommand,
  dispatchPlayerBombardCityCommand,
  dispatchPlayerMoveCommand,
} from './command-move-dispatch';
import { dispatchPlayerUnitActionCommand } from './command-unit-action-dispatch';
import { getCurrentCivDef } from '@/application/cross-cutting-helpers';
import type { PlayerActionController, PlayerActionControllerDeps } from './player-action-shared';

export interface PlayerCombatActions {
  executeMinorCivConquest: PlayerActionController['executeMinorCivConquest'];
  bombardCity: PlayerActionController['bombardCity'];
  holdSiege: PlayerActionController['holdSiege'];
  beginPlayerCityAssault: PlayerActionController['beginPlayerCityAssault'];
  beginPlayerCampAssault: PlayerActionController['beginPlayerCampAssault'];
  executeAttack: PlayerActionController['executeAttack'];
}

export function createPlayerCombatActions(deps: PlayerActionControllerDeps, cross: { ensurePlayerWarState(targetCivId: string): void }): PlayerCombatActions {
  function executeMinorCivConquest(unitId: string, target: HexCoord, minorCivId: string, cityId: string): void {
    const cityName = deps.session.getState().cities[cityId]?.name ?? 'City-State';
    const movement = deps.selectionController.executeAnimatedUnitMove(unitId, () =>
      dispatchPlayerMoveCommand({ session: deps.session, bus: deps.bus }, {
        unitId,
        to: target,
        foreignCityEntryId: cityId,
      }));
    if (!movement.ok) return;
    dispatchPlayerUnitActionCommand({ session: deps.session, bus: deps.bus }, {
      action: { kind: 'conquer-minor-civ', minorCivId, unitId },
    });
    deps.showNotification(`${cityName} has been conquered!`, 'success');
    deps.audio.playCue('tap');
  }

  /**
   * #974, #2464: a unit spends its action shelling a hostile city through the unified
   * `unit:attack-target` (`mode: 'ranged'`, `target: { kind: 'city', cityId }`) command.
   * Never captures or razes — ownership changes only through `beginPlayerCityAssault`.
   * War declaration is authorized atomically inside the reducer and rolled back if the
   * bombardment itself fails validation.
   */
  function runBombardCity(attackerId: string, cityId: string): boolean {
    const city = deps.session.getState().cities[cityId];
    if (!city) return false;

    const bombardment = dispatchPlayerBombardCityCommand({ session: deps.session, bus: deps.bus }, {
      attackerId,
      cityId,
      authorizeWarDeclaration: true,
    });
    if (!bombardment.ok) {
      deps.showNotification('That bombardment is no longer possible.', 'warning');
      const currentlySelected = deps.selection.getSelectedUnitId();
      if (currentlySelected) deps.selectionController.selectUnit(currentlySelected);
      return false;
    }

    // Bombardment gets its own duller cue, distinct from a unit-vs-unit exchange (#974).
    deps.audio.playCue('bombard');
    fireFirstBombardmentTip(deps.session.getState(), deps.bus);

    const after = deps.session.getState();
    deps.showNotification(
      bombardment.attackerDied
        ? `${city.name}'s defenses destroyed your unit!`
        : `${city.name} took ${bombardment.hpLost} damage (${after.cities[cityId]?.hp ?? 0}/100).`,
      bombardment.attackerDied ? 'warning' : 'info',
    );

    deps.selectionController.refreshSelectedUnitAfterCombat();
    deps.selectionController.selectNextUnit();
    return true;
  }

  function bombardCity(attackerId: string, cityId: string): void {
    runBombardCity(attackerId, cityId);
  }

  /**
   * #974: bombard now, then keep bombarding this city each turn. The order re-checks
   * legality every turn through the same resolver a manual tap uses, and clears itself with
   * a reason the moment bombarding stops being possible.
   */
  function holdSiege(attackerId: string, cityId: string): void {
    if (!runBombardCity(attackerId, cityId)) return;
    const state = deps.session.getState();
    const unit = state.units[attackerId];
    const city = state.cities[cityId];
    // The unit may have died to counter-fire, or the city may already be gone.
    if (!unit || !city || unit.owner !== state.currentPlayer) return;

    dispatchPlayerUnitActionCommand({ session: deps.session, bus: deps.bus }, {
      action: { kind: 'set-automation', unitId: attackerId, automation: { mode: 'hold-siege', cityId } },
    });
    deps.showNotification(`Your unit will keep bombarding ${city.name}.`, 'info');
  }

  function beginPlayerCityAssault(
    attackerId: string,
    cityId: string,
    attackerBonus?: CivBonusEffect,
    precedingCombat?: CombatResult,
    embarkedAssault = false,
  ): 'pending' | 'resolved' {
    const city = deps.session.getState().cities[cityId];
    if (!city) return 'resolved';
    const attacker = deps.session.getState().units[attackerId];
    if (!attacker || !canUnitOccupyCity(attacker)) return 'resolved';

    cross.ensurePlayerWarState(city.owner);
    const begun = dispatchPlayerUnitActionCommand({ session: deps.session, bus: deps.bus }, {
      action: {
        kind: 'begin-city-assault',
        attackerId,
        cityId,
        embarkedAssault,
        ...(precedingCombat !== undefined ? { precedingCombat } : {}),
      },
    });
    if (!begun.ok) {
      if (begun.reason === 'coastal-assault-unavailable') {
        deps.showNotification('That coastal assault is no longer possible.', 'warning');
      } else {
        deps.showNotification(
          describeFailedCityAssault({ reason: begun.reason as MajorCityAssaultFailureReason }),
          'warning',
        );
      }
      return 'resolved';
    }
    const pending = begun.outcome.pendingCityCapture;
    if (!pending) {
      deps.showNotification(
        describeFailedCityAssault({
          reason: begun.outcome.assaultFailureReason ?? 'repelled-by-city-defense',
          attackerHpLost: begun.outcome.attackerHpLost,
        }),
        'warning',
      );
      return 'resolved';
    }

    deps.selection.setPendingIntent({ kind: 'city-capture', choice: pending });
    if (!shouldPromptForPlayerCityCapture(city)) {
      deps.turnFlow.finalizePendingCityCaptureChoice('raze', attackerBonus);
      return 'resolved';
    }

    const openingState = deps.session.getState();
    const openingViewerId = openingState.currentPlayer;
    const openingTurn = openingState.turn;
    const openingPlaythroughId = openingState.playthroughId;
    type CaptureDecisionState = 'pending' | 'settled';
    let captureState: CaptureDecisionState = 'pending';
    const resolveCapture = (disposition: 'occupy' | 'raze'): void => {
      if (captureState !== 'pending') return;
      captureState = 'settled';
      const live = deps.session.getState();
      if (
        live.currentPlayer !== openingViewerId
        || live.turn !== openingTurn
        || live.playthroughId !== openingPlaythroughId
      ) {
        return;
      }
      deps.turnFlow.finalizePendingCityCaptureChoice(disposition, attackerBonus);
    };
    deps.panelViews.mapEngagements.cityCapture(deps.uiLayer, {
      cityName: city.name,
      occupiedPopulation: pending.occupiedPopulation,
      razeGold: pending.razeGold,
      onOccupy: () => resolveCapture('occupy'),
      onRaze: () => resolveCapture('raze'),
    });
    return 'pending';
  }

  function beginPlayerCampAssault(attackerId: string, campId: string): void {
    const state = deps.session.getState();
    const attacker = state.units[attackerId];
    const camp = state.barbarianCamps[campId];
    if (!attacker || !camp) return;

    const banditLordName = camp.banditLordName;
    const assaulted = dispatchPlayerUnitActionCommand({ session: deps.session, bus: deps.bus }, {
      action: { kind: 'assault-camp', attackerId, campId },
    });
    if (!assaulted.ok) {
      deps.showNotification(assaulted.message ?? 'That camp is no longer within reach.', 'warning');
      return;
    }

    if (assaulted.outcome.campId) {
      const label = banditLordName ? `${banditLordName}'s camp` : 'Barbarian camp';
      deps.showNotification(`${label} destroyed! +${assaulted.outcome.goldAwarded ?? 0} gold`, 'success');
      deps.advisorSystem.resetMessage('treasurer_camp_reward');
      deps.advisorSystem.check(deps.session.getState());
    }

    deps.audio.playCue('combat');
  }

  function executeAttack(attackerId: string, targetKey: string): void {
    const initialAttacker = deps.session.getState().units[attackerId];
    const targetCoord = parseHexKey(targetKey);
    const amphibiousAssault = Boolean(initialAttacker?.transportId);
    const legality = amphibiousAssault
      ? getEmbarkedAssaultTarget(deps.session.getState(), attackerId, targetCoord, { viewerId: deps.session.getState().currentPlayer })
      : canUnitAttackTarget(deps.session.getState(), initialAttacker, targetCoord, { viewerId: deps.session.getState().currentPlayer });
    // Action-points guard: enforce "no spendable action budget" at the execution layer,
    // not just the highlight layer (getAttackTargets). Prevents double-action if
    // executeAttack is ever called outside the normal tap → highlight → confirm flow.
    // #1807: canSpendUnitAction is the one gate (unused movement, or an unspent same-turn
    // Seize grant), so the executor accepts exactly what the highlight offered.
    if (!initialAttacker || !canSpendUnitAction(initialAttacker, deps.session.getState().turn) || !legality.ok) {
      deps.showNotification('That target is no longer attackable.', 'warning');
      const currentlySelected = deps.selection.getSelectedUnitId();
      if (currentlySelected) deps.selectionController.selectUnit(currentlySelected);
      return;
    }

    if (!amphibiousAssault && legality.targetType === 'city') {
      runBombardCity(initialAttacker.id, legality.cityId);
      return;
    }

    if (legality.targetType !== 'unit') {
      deps.showNotification('That target is no longer attackable.', 'warning');
      return;
    }

    const defenderId = legality.targetUnitId;
    const defender = deps.session.getState().units[defenderId];
    if (!defender) return;

    const attackerBonus = getCurrentCivDef(deps.session)?.bonusEffect;
    const attackerCoordBefore = { ...initialAttacker.position };
    const attackerTypeBefore = initialAttacker.type;
    const defenderTypeBefore = defender.type;

    // Every state write of the fight, its consequences and any city assault it triggers is one
    // publication (#1015, #2462): the attack command validates, detaches embarked cargo if
    // needed, declares authorized war if needed, resolves combat, and commits atomically.
    const batchOutcome = deps.session.batch((): { accepted: boolean; assaultStatus?: 'pending' | 'resolved' } => {
      const applied = dispatchPlayerAttackCommand({ session: deps.session, bus: deps.bus }, {
        attackerId,
        targetUnitId: defenderId,
        authorizeWarDeclaration: true,
        embarkedAssault: amphibiousAssault,
      });
      if (!applied.ok) {
        deps.showNotification(
          amphibiousAssault ? 'That coastal assault is no longer possible.' : 'That target is no longer attackable.',
          'warning',
        );
        return { accepted: false };
      }
      const result = applied.combatResult;

      if (applied.attackerDefeated) {
        deps.showNotification('Our unit was destroyed!', 'warning');
      } else if (applied.attackerCaptured) {
        deps.showNotification(`Our ${getCaptureNotificationLabel(attackerTypeBefore)}`, 'warning');
      }

      if (applied.defenderDefeated) {
        deps.showNotification('Enemy unit destroyed!', 'success');

        // The slay itself (lair, hoard, victor heal, `beast:slain`) already happened inside
        // applyCombatOutcomeToState for whichever executor made the kill (#1014).
        // Tier 3+ beasts use the slay ceremony (beast:slain listener); ceremony calls
        // maybeShowPendingHoardChoice via onContinue so the choice panel appears after
        // the ceremony is dismissed rather than racing with it.
        const slain = applied.beastsSlain[0];
        if (!slain || BEAST_DEFINITIONS[slain.beastId].tier < 3) {
          deps.maybeShowPendingHoardChoice();
        }

        // The camp itself (reward, quests, event) was destroyed inside applyCombatOutcomeToState (#1200);
        // this is only its player-facing presentation.
        if (applied.campDestroyed) {
          deps.showNotification(`Barbarian camp destroyed! +${applied.campDestroyed.reward} gold`, 'success');
          deps.advisorSystem.resetMessage('treasurer_camp_reward');
          deps.advisorSystem.check(deps.session.getState());
        }

        const cityAtTarget = Object.values(deps.session.getState().cities).find(c => hexKey(c.position) === targetKey);
        if (cityAtTarget) {
          const occupancy = buildUnitOccupancy(deps.session.getState().units);
          const remainingHostileDefenders = hasHostileUnitAtCoord(occupancy, cityAtTarget.position, deps.session.getState().currentPlayer);
          if (!remainingHostileDefenders) {
            if (cityAtTarget.owner.startsWith('mc-')) {
              const conqueredCityName = cityAtTarget.name;
              dispatchPlayerUnitActionCommand({ session: deps.session, bus: deps.bus }, {
                action: { kind: 'conquer-minor-civ', minorCivId: cityAtTarget.owner },
              });
              deps.showNotification(`${conqueredCityName} has been conquered!`, 'success');
            }
            if (!cityAtTarget.owner.startsWith('mc-') && cityAtTarget.owner !== deps.session.getState().currentPlayer) {
              const assaultStatus = beginPlayerCityAssault(
                attackerId,
                cityAtTarget.id,
                attackerBonus,
                result,
                amphibiousAssault,
              );
              return { accepted: true, assaultStatus };
            }
          }
        }
      } else if (applied.defenderCaptured) {
        deps.showNotification(getCaptureNotificationLabel(defenderTypeBefore), 'success');
      }
      return { accepted: true };
    });

    if (!batchOutcome.accepted) {
      const currentlySelected = deps.selection.getSelectedUnitId();
      if (currentlySelected) deps.selectionController.selectUnit(currentlySelected);
      return;
    }

    deps.audio.playCue('combat');
    deps.selectionController.refreshSelectedUnitAfterCombat();
    if (batchOutcome.assaultStatus) {
      if (batchOutcome.assaultStatus === 'resolved') {
        deps.selectionController.scheduleSelectNextUnit();
      }
      return;
    }

    const postCombatState = deps.session.getState();
    const flashContext = {
      currentPlayer: postCombatState.currentPlayer,
      turn: postCombatState.turn,
      playthroughId: postCombatState.playthroughId,
    };
    // `attackerCoordBefore` was captured before dispatch — safe even if attacker was destroyed
    deps.renderLoop.playEffect('combat-flash', 400, { coord: attackerCoordBefore }, () => {
      const live = deps.session.getState();
      if (
        live.currentPlayer !== flashContext.currentPlayer
        || live.turn !== flashContext.turn
        || live.playthroughId !== flashContext.playthroughId
      ) return;
      deps.selectionController.selectNextUnit();
    });
  }

  return { executeMinorCivConquest, bombardCity, holdSiege, beginPlayerCityAssault, beginPlayerCampAssault, executeAttack };
}
