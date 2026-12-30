import type { PromotionId } from '@/core/types/combat';
import type { ImprovementType, WorkerActionType } from '@/core/types/resources';
import type { UnitType } from '@/core/types/unit-type';
import type { rebaseAircraft } from '@/systems/air-operations-system';
import type { HexCoord } from '@/kernel/hex';
import type {
  beginMajorCityAssault,
  MajorCityAssaultFailureReason,
  MajorCityCaptureDisposition,
  PendingMajorCityCapture,
} from '@/systems/city-capture-system';
import type { PropagandistAction } from '@/systems/propagandist-system';

type AirBaseRef = Parameters<typeof rebaseAircraft>[2];
type AssaultPrecedingCombat = NonNullable<Parameters<typeof beginMajorCityAssault>[3]['precedingCombat']>;
import {
  cloneActor,
  cloneRevision,
  type CommandActor,
  type CommandRevision,
} from './command-core-types';

export type UnitAutomationIntent =
  | Readonly<{ mode: 'none' }>
  | Readonly<{ mode: 'auto-explore'; executeImmediately?: boolean }>
  | Readonly<{ mode: 'journey'; destination: Readonly<HexCoord> }>
  | Readonly<{ mode: 'hold-siege'; cityId: string }>;

export type GeneralAbilityIntent =
  | Readonly<{ kind: 'general-ability'; generalUnitId: string; ability: 'rally' }>
  | Readonly<{ kind: 'general-ability'; generalUnitId: string; ability: 'seize'; targetUnitIds: readonly string[] }>
  | Readonly<{ kind: 'general-ability'; generalUnitId: string; ability: 'breach'; targetCityId: string }>
  | Readonly<{ kind: 'general-ability'; generalUnitId: string; ability: 'last-stand'; targetCoord: Readonly<HexCoord> }>;

export type AirOperationIntent =
  | Readonly<{ kind: 'air-operation'; unitId: string; op: 'intercept' }>
  | Readonly<{ kind: 'air-operation'; unitId: string; op: 'rebase'; base: AirBaseRef }>
  | Readonly<{ kind: 'air-operation'; unitId: string; op: 'strike' | 'recon' | 'patrol' | 'paradrop' | 'air-assault'; target: Readonly<HexCoord> }>;

/**
 * #2467 (M2.7): canonical serializable unit, air, general, automation, and assault commands
 * routed through `dispatchCommand` for human, AI, and world actors.
 */
export type UnitCommandAction =
  | Readonly<{ kind: 'upgrade'; unitId: string; targetType: UnitType }>
  | Readonly<{ kind: 'disband'; unitId: string }>
  | Readonly<{ kind: 'skip'; unitId: string }>
  | Readonly<{ kind: 'fortify'; unitId: string; fortified: boolean }>
  | Readonly<{ kind: 'rest'; unitId: string; allowPostMove?: boolean }>
  | Readonly<{
    kind: 'worker-action';
    unitId: string;
    action: WorkerActionType;
    allowReplacement?: boolean;
    expectedTileKey?: string;
    expectedExistingImprovement?: ImprovementType;
  }>
  | Readonly<{ kind: 'pillage'; unitId: string; expectedTileKey?: string }>
  | Readonly<{ kind: 'establish-outpost'; unitId: string }>
  | Readonly<{ kind: 'choose-promotion'; unitId: string; promotionId: PromotionId }>
  | Readonly<{ kind: 'preach'; unitId: string; cityId: string }>
  | Readonly<{ kind: 'propagandist'; unitId: string; action: PropagandistAction; cityId: string }>
  | Readonly<{ kind: 'set-automation'; unitId: string; automation: UnitAutomationIntent }>
  | GeneralAbilityIntent
  | AirOperationIntent
  | Readonly<{ kind: 'strategic-launch'; targetCityId: string }>
  | Readonly<{ kind: 'assault-camp'; attackerId: string; campId: string }>
  | Readonly<{ kind: 'conquer-minor-civ'; minorCivId: string; unitId?: string }>
  | Readonly<{
    kind: 'begin-city-assault';
    attackerId: string;
    cityId: string;
    embarkedAssault?: boolean;
    precedingCombat?: AssaultPrecedingCombat;
    attackerMultiplier?: number;
  }>
  | Readonly<{
    kind: 'finalize-city-capture';
    pending: PendingMajorCityCapture;
    disposition: MajorCityCaptureDisposition;
    navalRaidingBonus?: boolean;
  }>
  | Readonly<{ kind: 'assault-pirate-hq'; factionId: string; unitId: string }>;

export interface UnitActionCommand {
  readonly type: 'unit:action';
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly action: UnitCommandAction;
}

export interface UnitActionOutcome {
  readonly kind: 'unit:action';
  readonly actionKind: UnitCommandAction['kind'];
  readonly message?: string;
  readonly goldAwarded?: number;
  readonly unitConsumed?: boolean;
  readonly workerLost?: boolean;
  readonly converted?: boolean;
  readonly destroyed?: boolean;
  readonly damageToHeadquarters?: number;
  readonly bountyAwarded?: number;
  readonly flak?: Readonly<{ damage: number; providerLabel: string }>;
  readonly interception?: boolean;
  readonly pendingCityCapture?: PendingMajorCityCapture;
  readonly captureDisposition?: 'occupied' | 'razed';
  readonly campId?: string | null;
  readonly conquered?: boolean;
  readonly targetCivId?: string;
  readonly goldLost?: number;
  readonly garrisonHpLost?: number;
  readonly garrisonObservedByActor?: boolean;
  readonly assaultFailureReason?: MajorCityAssaultFailureReason;
  readonly attackerHpLost?: number;
}

export interface UnitActionCommandRejection {
  readonly actionKind: UnitCommandAction['kind'];
  readonly reason: string;
  readonly message?: string;
}

function cloneCoord(coord: Readonly<HexCoord>): HexCoord {
  return { q: coord.q, r: coord.r };
}

function cloneUnitCommandAction(action: UnitCommandAction): UnitCommandAction {
  switch (action.kind) {
    case 'upgrade':
      return { kind: 'upgrade', unitId: action.unitId, targetType: action.targetType };
    case 'disband':
      return { kind: 'disband', unitId: action.unitId };
    case 'skip':
      return { kind: 'skip', unitId: action.unitId };
    case 'fortify':
      return { kind: 'fortify', unitId: action.unitId, fortified: action.fortified };
    case 'rest':
      return {
        kind: 'rest',
        unitId: action.unitId,
        ...(action.allowPostMove !== undefined ? { allowPostMove: action.allowPostMove } : {}),
      };
    case 'worker-action':
      return {
        kind: 'worker-action',
        unitId: action.unitId,
        action: action.action,
        ...(action.allowReplacement !== undefined ? { allowReplacement: action.allowReplacement } : {}),
        ...(action.expectedTileKey !== undefined ? { expectedTileKey: action.expectedTileKey } : {}),
        ...(action.expectedExistingImprovement !== undefined ? { expectedExistingImprovement: action.expectedExistingImprovement } : {}),
      };
    case 'pillage':
      return {
        kind: 'pillage',
        unitId: action.unitId,
        ...(action.expectedTileKey !== undefined ? { expectedTileKey: action.expectedTileKey } : {}),
      };
    case 'establish-outpost':
      return { kind: 'establish-outpost', unitId: action.unitId };
    case 'choose-promotion':
      return { kind: 'choose-promotion', unitId: action.unitId, promotionId: action.promotionId };
    case 'preach':
      return { kind: 'preach', unitId: action.unitId, cityId: action.cityId };
    case 'propagandist':
      return { kind: 'propagandist', unitId: action.unitId, action: action.action, cityId: action.cityId };
    case 'set-automation': {
      const auto = action.automation;
      if (auto.mode === 'journey') {
        return { kind: 'set-automation', unitId: action.unitId, automation: { mode: 'journey', destination: cloneCoord(auto.destination) } };
      }
      if (auto.mode === 'auto-explore') {
        return {
          kind: 'set-automation',
          unitId: action.unitId,
          automation: {
            mode: 'auto-explore',
            ...(auto.executeImmediately !== undefined ? { executeImmediately: auto.executeImmediately } : {}),
          },
        };
      }
      if (auto.mode === 'hold-siege') {
        return { kind: 'set-automation', unitId: action.unitId, automation: { mode: 'hold-siege', cityId: auto.cityId } };
      }
      return { kind: 'set-automation', unitId: action.unitId, automation: { mode: 'none' } };
    }
    case 'general-ability': {
      if (action.ability === 'rally') {
        return { kind: 'general-ability', generalUnitId: action.generalUnitId, ability: 'rally' };
      }
      if (action.ability === 'seize') {
        return { kind: 'general-ability', generalUnitId: action.generalUnitId, ability: 'seize', targetUnitIds: [...action.targetUnitIds] };
      }
      if (action.ability === 'breach') {
        return { kind: 'general-ability', generalUnitId: action.generalUnitId, ability: 'breach', targetCityId: action.targetCityId };
      }
      return { kind: 'general-ability', generalUnitId: action.generalUnitId, ability: 'last-stand', targetCoord: cloneCoord(action.targetCoord) };
    }
    case 'air-operation': {
      if (action.op === 'intercept') {
        return { kind: 'air-operation', unitId: action.unitId, op: 'intercept' };
      }
      if (action.op === 'rebase') {
        return {
          kind: 'air-operation',
          unitId: action.unitId,
          op: 'rebase',
          base: action.base.kind === 'city'
            ? { kind: 'city', cityId: action.base.cityId }
            : { kind: 'carrier', unitId: action.base.unitId },
        };
      }
      return { kind: 'air-operation', unitId: action.unitId, op: action.op, target: cloneCoord(action.target) };
    }
    case 'strategic-launch':
      return { kind: 'strategic-launch', targetCityId: action.targetCityId };
    case 'assault-camp':
      return { kind: 'assault-camp', attackerId: action.attackerId, campId: action.campId };
    case 'conquer-minor-civ':
      return {
        kind: 'conquer-minor-civ',
        minorCivId: action.minorCivId,
        ...(action.unitId !== undefined ? { unitId: action.unitId } : {}),
      };
    case 'begin-city-assault':
      return {
        kind: 'begin-city-assault',
        attackerId: action.attackerId,
        cityId: action.cityId,
        ...(action.embarkedAssault !== undefined ? { embarkedAssault: action.embarkedAssault } : {}),
        ...(action.precedingCombat !== undefined ? { precedingCombat: structuredClone(action.precedingCombat) } : {}),
        ...(action.attackerMultiplier !== undefined ? { attackerMultiplier: action.attackerMultiplier } : {}),
      };
    case 'finalize-city-capture':
      return {
        kind: 'finalize-city-capture',
        pending: { ...action.pending },
        disposition: action.disposition,
        ...(action.navalRaidingBonus !== undefined ? { navalRaidingBonus: action.navalRaidingBonus } : {}),
      };
    case 'assault-pirate-hq':
      return { kind: 'assault-pirate-hq', factionId: action.factionId, unitId: action.unitId };
  }
}

export function createUnitActionCommand(params: {
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly action: UnitCommandAction;
}): UnitActionCommand {
  return {
    type: 'unit:action',
    actor: cloneActor(params.actor),
    expectedRevision: cloneRevision(params.expectedRevision),
    action: cloneUnitCommandAction(params.action),
  };
}
