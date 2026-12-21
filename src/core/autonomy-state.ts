import type { HexCoord } from './types/hex';

export type NetworkPlanTarget =
  | { kind: 'city'; cityId: string }
  | { kind: 'unit'; unitId: string }
  | { kind: 'formation'; unitIds: string[] }
  | { kind: 'route'; routeId: string }
  | { kind: 'zone'; center: HexCoord; radius: number };

export type NetworkPlanStatus =
  | 'preparing'
  | 'active'
  | 'paused'
  | 'recovering'
  | 'completed'
  | 'canceled';

export type NetworkPlanDefinitionId =
  | 'harden'
  | 'exploit'
  | 'fabrication-sprint'
  | 'research-mesh'
  | 'logistics-routing'
  | 'survey-grid'
  | 'guardian-screen'
  | 'swarm-strike';

export type NetworkPlanSource =
  | { kind: 'unit'; unitId: string }
  | { kind: 'city'; cityId: string };

export type AutonomyPostureId = 'safeguarded' | 'integrated' | 'accelerated';

export interface NetworkPlan {
  id: string;
  ownerCivId: string;
  definitionId: NetworkPlanDefinitionId;
  sourceUnitId?: string;
  /** MR4 source form; sourceUnitId remains for schema-3 compatibility until migration normalizes it. */
  source?: NetworkPlanSource;
  target: NetworkPlanTarget;
  /** Stable, explicit recipients for plans that affect more than their primary target. */
  linkedUnitIds?: string[];
  linkedCityIds?: string[];
  surgeResolutionTurn?: number | null;
  status: NetworkPlanStatus;
  createdTurn: number;
  nextResolutionTurn: number;
  warnedTurn: number | null;
  effectState?: {
    cdcDelayApplied?: boolean;
    hardenCharges?: number;
    surged?: boolean;
    openIntelligenceCommonsFreeLoad?: boolean;
  };
}

export interface NetworkViewerDetection {
  planId: string;
  detectedTurn: number;
  sourceIdentityKnown: boolean;
  sourcePositionKnown: boolean;
}

export interface AutonomyCivState {
  plans: Record<string, NetworkPlan>;
  detections: Record<string, NetworkViewerDetection>;
  posture: AutonomyPostureId;
  pendingPosture: { id: AutonomyPostureId; appliesOnTurn: number } | null;
  surgeRecoveryUntilTurn: number | null;
  surgeCooldownUntilTurn: number | null;
  postureChangedTurn?: number | null;
}

/** Keep one independent network per civilization, including dormant ones.
 * Existing plans survive roster changes. Removed identities lose their slot. */
export function autonomyForCivilizations(
  civilizations: Readonly<Record<string, unknown>> | null | undefined,
  current?: Readonly<Record<string, AutonomyCivState>>,
): Record<string, AutonomyCivState> {
  return Object.fromEntries(Object.keys(civilizations ?? {}).map(id => [id, current?.[id] ?? createEmptyAutonomyCivState()]));
}

export function createEmptyAutonomyCivState(): AutonomyCivState {
  return {
    plans: {},
    detections: {},
    posture: 'integrated',
    pendingPosture: null,
    surgeRecoveryUntilTurn: null,
    surgeCooldownUntilTurn: null,
    postureChangedTurn: null,
  };
}
