import type { HexCoord } from '@/kernel/hex';
import type { DiplomaticAction, SettlementTerm, TreatyType, WarGoalKind } from '@/core/types/diplomacy';
import type { SendAidFailureReason } from '@/systems/crisis-interaction-system';
import type { DiplomaticActionDenialReason, DiplomaticRequestDenialReason } from '@/systems/diplomacy-system';
import type { PirateActionEvent } from '@/systems/pirate-actions';
import {
  cloneActor,
  cloneRevision,
  type CommandActor,
  type CommandRevision,
} from './command-core-types';

export type CommandReligionBoon = 'serenity' | 'tithes' | 'fervor';

/**
 * #2466 (M2.6): canonical serializable variants for `RESOLVE_CRISIS_CHOICE` (`crisis:resolve-choice`),
 * covering crisis aid, outbreak/famine interventions, faction appeasement & concessions,
 * pirate tribute & contracts, and required choices (religion boon, homeland selection).
 */
export type CrisisChoiceAction =
  | Readonly<{ kind: 'send-aid'; crisisId: string }>
  | Readonly<{ kind: 'quarantine-city'; crisisId: string; cityId: string }>
  | Readonly<{ kind: 'fund-remedy'; crisisId: string; cityId: string }>
  | Readonly<{ kind: 'empire-contain'; crisisId: string }>
  | Readonly<{ kind: 'appease-faction'; cityId: string }>
  | Readonly<{ kind: 'concede-movement'; cityId: string }>
  | Readonly<{ kind: 'pay-pirate-tribute'; factionId: string }>
  | Readonly<{ kind: 'hire-pirate-flotilla'; factionId: string; targetCivId: string }>
  | Readonly<{ kind: 'choose-religion-boon'; religionId: string; boon: CommandReligionBoon }>
  | Readonly<{ kind: 'confirm-homeland'; optionIndex: number }>;

export interface ResolveCrisisChoiceCommand {
  readonly type: 'crisis:resolve-choice';
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly choice: CrisisChoiceAction;
}

export interface ResolveCrisisChoiceOutcome {
  readonly kind: 'crisis:resolve-choice';
  readonly choiceKind: CrisisChoiceAction['kind'];
  readonly message: string;
  readonly goldCost?: number;
  readonly pirateEvents?: readonly PirateActionEvent[];
  readonly homelandOptionCoord?: Readonly<HexCoord>;
}

export type CrisisChoiceFailureReason =
  | SendAidFailureReason
  | 'no-city'
  | 'not-city-owner'
  | 'no-unrest'
  | 'already-appeased'
  | 'already-quarantined'
  | 'already-remedied'
  | 'sabotaged'
  | 'not-outbreak'
  | 'pirate-unavailable'
  | 'religion-unavailable'
  | 'homeland-unavailable'
  | 'invalid-timing';

export interface CrisisChoiceCommandRejection {
  readonly choiceKind: CrisisChoiceAction['kind'];
  readonly reason: CrisisChoiceFailureReason;
  readonly message: string;
  readonly goldCost?: number;
  readonly techId?: string;
}

function cloneCrisisChoice(choice: CrisisChoiceAction): CrisisChoiceAction {
  switch (choice.kind) {
    case 'send-aid':
      return { kind: 'send-aid', crisisId: choice.crisisId };
    case 'quarantine-city':
      return { kind: 'quarantine-city', crisisId: choice.crisisId, cityId: choice.cityId };
    case 'fund-remedy':
      return { kind: 'fund-remedy', crisisId: choice.crisisId, cityId: choice.cityId };
    case 'empire-contain':
      return { kind: 'empire-contain', crisisId: choice.crisisId };
    case 'appease-faction':
      return { kind: 'appease-faction', cityId: choice.cityId };
    case 'concede-movement':
      return { kind: 'concede-movement', cityId: choice.cityId };
    case 'pay-pirate-tribute':
      return { kind: 'pay-pirate-tribute', factionId: choice.factionId };
    case 'hire-pirate-flotilla':
      return { kind: 'hire-pirate-flotilla', factionId: choice.factionId, targetCivId: choice.targetCivId };
    case 'choose-religion-boon':
      return { kind: 'choose-religion-boon', religionId: choice.religionId, boon: choice.boon };
    case 'confirm-homeland':
      return { kind: 'confirm-homeland', optionIndex: choice.optionIndex };
  }
}

export function createResolveCrisisChoiceCommand(params: {
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly choice: CrisisChoiceAction;
}): ResolveCrisisChoiceCommand {
  return {
    type: 'crisis:resolve-choice',
    actor: cloneActor(params.actor),
    expectedRevision: cloneRevision(params.expectedRevision),
    choice: cloneCrisisChoice(params.choice),
  };
}

export interface SettlementConsentContext {
  readonly relationship: number;
  readonly targetVisibleStrength?: number;
  readonly proposerVisibleStrength?: number;
}

/**
 * #2466 (M2.6): canonical serializable variants for `DIPLOMACY_ACTION` (`diplomacy:action`),
 * covering bilateral treaties, war, peace, vassalage, tribute/border demands, pending request
 * responses, war goals, negotiated settlements, embargoes/leagues, and city-state diplomacy.
 */
export type DiplomacyCommandAction =
  | Readonly<{ kind: 'diplomatic-action'; targetCivId: string; action: DiplomaticAction }>
  | Readonly<{ kind: 'accept-request'; requestId: string }>
  | Readonly<{ kind: 'reject-request'; requestId: string; explicit?: boolean }>
  | Readonly<{ kind: 'break-treaty'; targetCivId: string; treatyType: TreatyType }>
  | Readonly<{ kind: 'declare-war-goal'; targetCivId: string; goalKind: WarGoalKind; targetCityId?: string }>
  | Readonly<{
      kind: 'propose-settlement';
      targetCivId: string;
      terms: readonly SettlementTerm[];
      aiConsentContext?: SettlementConsentContext;
    }>
  | Readonly<{ kind: 'accept-settlement'; requestId: string }>
  | Readonly<{ kind: 'join-embargo'; embargoId: string }>
  | Readonly<{ kind: 'join-league'; leagueId: string }>
  | Readonly<{ kind: 'minor-civ-gift'; minorCivId: string }>
  | Readonly<{ kind: 'minor-civ-festival'; minorCivId: string }>
  | Readonly<{ kind: 'minor-civ-reparations'; minorCivId: string }>
  | Readonly<{ kind: 'minor-civ-war-peace'; minorCivId: string; atWar: boolean }>;

export interface DiplomacyActionCommand {
  readonly type: 'diplomacy:action';
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly action: DiplomacyCommandAction;
}

export interface DiplomacyActionOutcome {
  readonly kind: 'diplomacy:action';
  readonly actionKind: DiplomacyCommandAction['kind'];
  /** True when the underlying game state mutated (false when an AI legally declined a proposal). */
  readonly resolved: boolean;
}

export type DiplomacyCommandFailureReason =
  | DiplomaticActionDenialReason
  | DiplomaticRequestDenialReason
  | 'treaty-not-breakable'
  | 'war-goal-unavailable'
  | 'settlement-invalid'
  | 'embargo-unavailable'
  | 'league-unavailable'
  | 'minor-civ-unavailable';

export interface DiplomacyCommandRejection {
  readonly actionKind: DiplomacyCommandAction['kind'];
  readonly reason: DiplomacyCommandFailureReason;
  readonly message: string;
}

function cloneSettlementTerm(term: SettlementTerm): SettlementTerm {
  return { ...term };
}

function cloneDiplomacyAction(action: DiplomacyCommandAction): DiplomacyCommandAction {
  switch (action.kind) {
    case 'diplomatic-action':
      return { kind: 'diplomatic-action', targetCivId: action.targetCivId, action: action.action };
    case 'accept-request':
      return { kind: 'accept-request', requestId: action.requestId };
    case 'reject-request':
      return {
        kind: 'reject-request',
        requestId: action.requestId,
        ...(action.explicit !== undefined ? { explicit: action.explicit } : {}),
      };
    case 'break-treaty':
      return { kind: 'break-treaty', targetCivId: action.targetCivId, treatyType: action.treatyType };
    case 'declare-war-goal':
      return {
        kind: 'declare-war-goal',
        targetCivId: action.targetCivId,
        goalKind: action.goalKind,
        ...(action.targetCityId !== undefined ? { targetCityId: action.targetCityId } : {}),
      };
    case 'propose-settlement':
      return {
        kind: 'propose-settlement',
        targetCivId: action.targetCivId,
        terms: action.terms.map(cloneSettlementTerm),
        ...(action.aiConsentContext !== undefined
          ? {
              aiConsentContext: {
                relationship: action.aiConsentContext.relationship,
                ...(action.aiConsentContext.targetVisibleStrength !== undefined
                  ? { targetVisibleStrength: action.aiConsentContext.targetVisibleStrength }
                  : {}),
                ...(action.aiConsentContext.proposerVisibleStrength !== undefined
                  ? { proposerVisibleStrength: action.aiConsentContext.proposerVisibleStrength }
                  : {}),
              },
            }
          : {}),
      };
    case 'accept-settlement':
      return { kind: 'accept-settlement', requestId: action.requestId };
    case 'join-embargo':
      return { kind: 'join-embargo', embargoId: action.embargoId };
    case 'join-league':
      return { kind: 'join-league', leagueId: action.leagueId };
    case 'minor-civ-gift':
      return { kind: 'minor-civ-gift', minorCivId: action.minorCivId };
    case 'minor-civ-festival':
      return { kind: 'minor-civ-festival', minorCivId: action.minorCivId };
    case 'minor-civ-reparations':
      return { kind: 'minor-civ-reparations', minorCivId: action.minorCivId };
    case 'minor-civ-war-peace':
      return { kind: 'minor-civ-war-peace', minorCivId: action.minorCivId, atWar: action.atWar };
  }
}

export function createDiplomacyActionCommand(params: {
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly action: DiplomacyCommandAction;
}): DiplomacyActionCommand {
  return {
    type: 'diplomacy:action',
    actor: cloneActor(params.actor),
    expectedRevision: cloneRevision(params.expectedRevision),
    action: cloneDiplomacyAction(params.action),
  };
}
