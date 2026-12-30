import type { AutonomyPostureId, NetworkPlanDefinitionId } from '@/core/autonomy-state';
import type { TradeRouteModeId } from '@/core/types/commerce';
import type { assignCityFocus } from '@/domain/cities';
import type { assignNetworkPlan } from '@/domain/networks';
import type { chooseCircularManufacturingMaterial } from '@/domain/production';
import type { setFuelConservationPolicy } from '@/domain/resources';
import type { HexCoord } from '@/kernel/hex';
import type { applyHoardChoice } from '@/systems/beast-system';
import type { setDisguise } from '@/systems/espionage-system';
import type { startMissionForCiv } from '@/systems/espionage-remote-targets';
import type { GovernancePolicyId } from '@/systems/governance-types';
import type { establishQuestAwareRoute } from '@/systems/quest-aware-trade-system';
import type { setCommerceResourcePolicy } from '@/systems/resource-market-offers';
import type { setRouteProcurement } from '@/systems/resource-procurement';
import type { RouteControlAction } from '@/systems/trade-route-lifecycle';
import type { setPendingOpponentChallenge } from '@/domain/civs';
import {
  cloneActor,
  cloneRevision,
  type CommandActor,
  type CommandRevision,
} from './command-core-types';

type FuelConservationPolicy = Parameters<typeof setFuelConservationPolicy>[2];
type AssignableCityFocus = Parameters<typeof assignCityFocus>[2];
type CommercePolicyArg = Parameters<typeof setCommerceResourcePolicy>[1];
type CircularMaterialArg = Parameters<typeof chooseCircularManufacturingMaterial>[2];
type HoardChoiceArg = Parameters<typeof applyHoardChoice>[3];
type ChallengeArg = Parameters<typeof setPendingOpponentChallenge>[1];
type NetworkAssignRequest = Parameters<typeof assignNetworkPlan>[1];
type RouteProcurementArg = NonNullable<Parameters<typeof establishQuestAwareRoute>[3]>['procurement'];
type RouteProcurementTermsArg = Parameters<typeof setRouteProcurement>[2];
type SpyDisguiseArg = Parameters<typeof setDisguise>[2];
type SpyMissionArg = Parameters<typeof startMissionForCiv>[3];

export interface MarketProcurementPolicyPatch {
  readonly roundBudget?: number | null;
  readonly treasuryFloor?: number;
}

/**
 * #2467 (M2.7): canonical serializable empire, governance, trade, wonder, network,
 * hoard, general-spawn, and event-chain intents routed through `dispatchCommand`.
 */
export type EmpireCommandAction =
  | Readonly<{ kind: 'set-governance-policy'; policyId: GovernancePolicyId; enabled: boolean }>
  | Readonly<{ kind: 'assign-governor'; cityId: string }>
  | Readonly<{ kind: 'remove-governor'; cityId: string }>
  | Readonly<{ kind: 'move-governor'; fromCityId: string; toCityId: string }>
  | Readonly<{ kind: 'set-federalism'; enabled: boolean }>
  | Readonly<{ kind: 'set-city-focus'; cityId: string; focus: AssignableCityFocus }>
  | Readonly<{ kind: 'toggle-worked-tile'; cityId: string; coord: Readonly<HexCoord>; worked: boolean }>
  | Readonly<{ kind: 'set-city-levy'; cityId: string; enabled: boolean }>
  | Readonly<{ kind: 'start-legendary-wonder'; cityId: string; wonderId: string }>
  | Readonly<{ kind: 'init-legendary-wonders'; cityId: string }>
  | Readonly<{ kind: 'choose-circular-manufacturing'; material: CircularMaterialArg }>
  | Readonly<{ kind: 'choose-event-chain'; chainId: string; optionId: string }>
  | Readonly<{ kind: 'apply-hoard-choice'; lairId: string; choice: HoardChoiceArg }>
  | Readonly<{ kind: 'spawn-general'; generalDefinitionId: string }>
  | Readonly<{ kind: 'set-pending-challenge'; scope: 'opponent' | 'personal'; challenge: ChallengeArg }>
  | Readonly<{ kind: 'set-superweapons-setting'; preference: 'on' | 'off' }>
  | Readonly<{ kind: 'record-assessment-digest' }>
  | Readonly<{
    kind: 'establish-trade-route';
    caravanId: string;
    toCityId: string;
    automated?: boolean;
    originCityId?: string;
    mode?: TradeRouteModeId;
    procurement?: RouteProcurementArg;
    marketPolicyPatch?: MarketProcurementPolicyPatch;
    postProcurementTerms?: RouteProcurementTermsArg;
    refreshOffersBeforeProcurement?: boolean;
  }>
  | Readonly<{ kind: 'control-trade-route'; routeId: string; control: RouteControlAction }>
  | Readonly<{ kind: 'set-commerce-policy'; policy: CommercePolicyArg }>
  | Readonly<{ kind: 'set-fuel-conservation'; policy: FuelConservationPolicy }>
  | Readonly<{ kind: 'donate-grand-contest'; amount: number }>
  | Readonly<{ kind: 'network-assign-unit'; sourceUnitId: string; definitionId: NetworkPlanDefinitionId; cityId: string }>
  | Readonly<{ kind: 'network-hold'; sourceUnitId: string }>
  | Readonly<{ kind: 'network-assign-plan'; request: NetworkAssignRequest }>
  | Readonly<{ kind: 'network-cancel-plan'; planId: string }>
  | Readonly<{ kind: 'network-surge'; planId: string }>
  | Readonly<{ kind: 'network-posture'; posture: AutonomyPostureId }>;

export interface EmpireActionCommand {
  readonly type: 'empire:action';
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly action: EmpireCommandAction;
}

export interface EmpireActionOutcome {
  readonly kind: 'empire:action';
  readonly actionKind: EmpireCommandAction['kind'];
  readonly message?: string;
  readonly changed?: boolean;
  readonly reason?: string;
  readonly routeId?: string;
}

export interface EmpireActionCommandRejection {
  readonly actionKind: EmpireCommandAction['kind'];
  readonly reason: string;
  readonly message?: string;
}

export type EspionageCommandAction =
  | Readonly<{ kind: 'set-disguise'; spyId: string; disguise: SpyDisguiseArg }>
  | Readonly<{ kind: 'infiltrate'; spyId: string }>
  | Readonly<{ kind: 'embed'; spyId: string; cityId?: string }>
  | Readonly<{
    kind: 'start-mission';
    spyId: string;
    mission: SpyMissionArg;
    targetCivId?: string;
    targetCityId?: string;
  }>
  | Readonly<{ kind: 'recall'; spyId: string }>
  | Readonly<{ kind: 'debrief'; spyId: string }>
  | Readonly<{ kind: 'exfiltrate'; spyId: string }>
  | Readonly<{ kind: 'toggle-cooldown-mode'; spyId: string }>
  | Readonly<{ kind: 'unembed'; spyId: string }>
  | Readonly<{ kind: 'sweep'; spyId: string }>
  | Readonly<{ kind: 'go-public'; incidentId: string }>
  | Readonly<{ kind: 'capture-verdict'; spyId: string; spyOwner: string; verdict: 'expel' | 'execute' | 'interrogate' }>;

export interface EspionageActionCommand {
  readonly type: 'espionage:action';
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly action: EspionageCommandAction;
}

export interface EspionageActionOutcome {
  readonly kind: 'espionage:action';
  readonly actionKind: EspionageCommandAction['kind'];
  readonly message?: string;
  readonly infiltrated?: boolean;
  readonly caught?: boolean;
  readonly scoutedCount?: number;
  readonly cooldownTurns?: number;
  readonly cityName?: string;
  readonly expelledSpyIds?: readonly string[];
  readonly spyName?: string;
}

export interface EspionageActionCommandRejection {
  readonly actionKind: EspionageCommandAction['kind'];
  readonly reason: string;
  readonly message?: string;
}

export interface RoundAdvanceCommand {
  readonly type: 'round:advance';
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
}

export interface RoundAdvanceOutcome {
  readonly kind: 'round:advance';
  readonly fromTurn: number;
  readonly toTurn: number;
}

export function createEmpireActionCommand(params: {
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly action: EmpireCommandAction;
}): EmpireActionCommand {
  return {
    type: 'empire:action',
    actor: cloneActor(params.actor),
    expectedRevision: cloneRevision(params.expectedRevision),
    action: structuredClone(params.action),
  };
}

export function createEspionageActionCommand(params: {
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly action: EspionageCommandAction;
}): EspionageActionCommand {
  return {
    type: 'espionage:action',
    actor: cloneActor(params.actor),
    expectedRevision: cloneRevision(params.expectedRevision),
    action: structuredClone(params.action),
  };
}

export function createRoundAdvanceCommand(params: {
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
}): RoundAdvanceCommand {
  return {
    type: 'round:advance',
    actor: cloneActor(params.actor),
    expectedRevision: cloneRevision(params.expectedRevision),
  };
}
