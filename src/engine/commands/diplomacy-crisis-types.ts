import type { HexCoord } from '@/kernel/hex';
import type { SendAidFailureReason } from '@/systems/crisis-interaction-system';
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
  | Readonly<{ kind: 'quarantine'; crisisId: string; cityId: string }>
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
    case 'quarantine':
      return { kind: 'quarantine', crisisId: choice.crisisId, cityId: choice.cityId };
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
