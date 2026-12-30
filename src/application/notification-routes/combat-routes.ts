// src/application/notification-routes/combat-routes.ts
// #1250: combat results and rewards, routed to the combatants' owners regardless of who is acting. The
// modifier-fact projection redacts what the recipient has not earned.
import type { CombatResult, GameEvents, GameState, UnitType } from '@/core/types';
import type { CombatModifierFact, CombatRewardNotification } from '@/core/types/combat';
import type { CombatNotificationDetails } from '@/core/notification-log';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { getCombatPresentationForViewer, hasMetCivilization } from '@/domain/visibility';
import type { NotificationSink } from './notification-sink';

function projectCombatFacts(
  result: CombatResult,
  recipient: 'attacker' | 'defender',
): CombatNotificationDetails | undefined {
  const facts = result.modifierFacts;
  if (!facts) return undefined;
  const own = recipient === 'attacker' ? facts.attacker : facts.defender;
  const rival = recipient === 'attacker' ? facts.defender : facts.attacker;
  const project = (fact: CombatModifierFact, ownFact: boolean) => ({
    label: ownFact || fact.sourceVisibility === 'public' ? fact.label : 'Unknown advantage',
    operation: fact.operation,
    value: fact.value,
    outcome: fact.outcome,
    redacted: !ownFact && fact.sourceVisibility !== 'public',
  });
  const projected = [...own.map(fact => project(fact, true)), ...rival.map(fact => project(fact, false))];
  return projected.length > 0 ? { facts: projected } : undefined;
}

function describeCombatSpyIdentification(unitType: UnitType): string {
  return `Combat identified a disguised ${UNIT_DEFINITIONS[unitType].name}.`;
}

export function routeCombatSpyIdentified(report: GameEvents['combat:spy-identified'], sink: NotificationSink): void {
  sink(report.recipientCivId, describeCombatSpyIdentification(report.unitType), 'info');
}

// Routes to the combatants' owners regardless of who is currently acting.
export function routeCombatResolved(
  state: GameState,
  result: CombatResult,
  sink: NotificationSink,
  facts?: Pick<
    GameEvents['combat:resolved'],
    'attackerOwnerId' | 'attackerType' | 'defenderOwnerId' | 'defenderType' | 'spyIdentifications' | 'presentationByViewer'
  >,
): void {
  const defender = state.units[result.defenderId];
  const attacker = state.units[result.attackerId];
  const defenderOwner = facts?.defenderOwnerId ?? defender?.owner;
  if (!defenderOwner) return;
  const attackerOwner = facts?.attackerOwnerId ?? attacker?.owner;
  const defenderPresentation = facts ? getCombatPresentationForViewer(facts, defenderOwner) : null;
  const apparentOwner = facts?.spyIdentifications?.attackerApparentOwnerId;
  const disguisedWithoutId = Boolean(
    !apparentOwner
    && defenderPresentation?.attackerVisible
    && defenderPresentation.attacker.ownerId
    && defenderPresentation.attacker.ownerId !== attackerOwner,
  );
  const attackerHiddenFromDefender = defenderPresentation !== null
    && !defenderPresentation.attackerVisible
    && attackerOwner !== 'barbarian'
    && attackerOwner !== defenderOwner
    && (!attackerOwner || !hasMetCivilization(state, defenderOwner, attackerOwner));
  const attackerLabel = (apparentOwner && apparentOwner !== attackerOwner) || disguisedWithoutId
    ? 'a disguised unit'
    : attackerHiddenFromDefender
      ? 'an unseen force'
      : attackerOwner === 'barbarian'
        ? 'Barbarians'
        : (state.civilizations[attackerOwner ?? '']?.name ?? attackerOwner ?? 'Unknown');
  const attackerTypeId = facts?.attackerType ?? attacker?.type;
  const defenderTypeId = facts?.defenderType ?? defender?.type;
  if (!defenderTypeId) return;
  const defenderType = UNIT_DEFINITIONS[defenderTypeId].name;
  const exchangeSuffix = result.exchange ? `. ${result.exchange.label}.` : '';
  const splashSuffix = result.splashHits?.length
    ? ` Rocket saturation damaged ${result.splashHits.length} nearby visible enemy unit${result.splashHits.length === 1 ? '' : 's'}.`
    : '';
  const msg = result.defenderSurvived
    ? `${defenderType} was attacked by ${attackerLabel} (${result.defenderDamage} damage taken)`
    : `${defenderType} was destroyed by ${attackerLabel}!`;
  const combatDetails = projectCombatFacts(result, 'defender');
  let defenderMessage = `${msg}${exchangeSuffix}${splashSuffix}`;
  if (apparentOwner && attackerTypeId) {
    const separator = result.defenderSurvived && !exchangeSuffix && !splashSuffix ? '. ' : ' ';
    defenderMessage += separator + describeCombatSpyIdentification(attackerTypeId);
  }
  if (combatDetails) {
    sink(defenderOwner, defenderMessage, 'warning', undefined, undefined, undefined, combatDetails);
  } else {
    sink(defenderOwner, defenderMessage, 'warning');
  }

  if (!attackerOwner || attackerOwner === 'barbarian') return;
  const message = [];
  if (result.exchange && attackerTypeId) {
    const attackerType = UNIT_DEFINITIONS[attackerTypeId].name;
    message.push(`${attackerType} attack: ${result.exchange.label}.`);
  }
  if (facts?.spyIdentifications?.defenderIdentified) message.push(describeCombatSpyIdentification(defenderTypeId));
  if (message.length) sink(attackerOwner, message.join(' '), 'info');
}

export function routeCombatRewardEarned(
  _state: GameState,
  reward: CombatRewardNotification,
  sink: NotificationSink,
): void {
  sink(reward.recipientCivId, reward.message, 'success');
}
