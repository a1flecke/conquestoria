/**
 * The Network panel's view model (#2056 B4): the plan catalog, capacity status and posture line that both the panel
 * and the HUD's network button read. DOM-free; the panel itself is `src/adapters/ui/network-panel.ts`.
 */
import type { NetworkPlanDefinitionId } from '@/core/autonomy-state';
import type { GameState } from '@/core/types';
import { getOwnedCities } from '@/domain/civs';
import {
  getAutonomyCapacity,
  getAutonomyLoad,
  getAutonomySurgeRules,
  getNetworkPlanDefinition,
  type NetworkPlanRequest,
  previewNetworkPlan,
} from '@/domain/networks';
import { mapDistance } from '@/kernel/hex-utils';
import { isMilitaryUnitType } from '@/domain/roster';

export interface NetworkPanelCandidate {
  label: string;
  request: NetworkPlanRequest;
  enabled: boolean;
  reason: string | null;
}

export interface NetworkPanelModel {
  active: boolean;
  statusText: string;
  posture: string;
  candidates: NetworkPanelCandidate[];
  activePlanIds: string[];
}

export interface NetworkPanelCallbacks {
  onAssign: (request: NetworkPlanRequest) => void;
  onCancel: (planId: string) => void;
  onSurge: (planId: string) => void;
  onPosture: (id: 'safeguarded' | 'integrated' | 'accelerated') => void;
  onClose: () => void;
}

const CITY_PLAN_IDS: readonly NetworkPlanDefinitionId[] = [
  'fabrication-sprint', 'research-mesh', 'logistics-routing', 'survey-grid',
];
const FORMATION_PLAN_IDS: readonly NetworkPlanDefinitionId[] = ['guardian-screen', 'swarm-strike'];

const LABELS: Readonly<Record<NetworkPlanDefinitionId, string>> = {
  harden: 'Harden', exploit: 'Exploit', 'fabrication-sprint': 'Fabrication Sprint',
  'research-mesh': 'Research Mesh', 'logistics-routing': 'Logistics Routing',
  'survey-grid': 'Survey Grid', 'guardian-screen': 'Guardian Screen', 'swarm-strike': 'Swarm Strike',
};

function reasonForPreview(preview: ReturnType<typeof previewNetworkPlan>): string | null {
  if (preview.validation.ok) return null;
  if (preview.validation.reason === 'ordinary-load-exceeds-capacity') {
    return `Need ${Math.max(1, preview.load - preview.remainingCapacity)} more Capacity`;
  }
  return preview.validation.reason.replaceAll('-', ' ');
}

/** A compact, all-actions-reachable catalog. It deliberately recommends nothing hidden or future-only. */
export function getNetworkPanelModel(state: GameState, civId: string): NetworkPanelModel {
  const capacity = getAutonomyCapacity(state, civId);
  if (capacity.unrestricted === 0) {
    return { active: false, statusText: 'Network unavailable until Era 13', posture: 'Integrated', candidates: [], activePlanIds: [] };
  }
  const autonomy = state.autonomyByCiv?.[civId];
  const load = getAutonomyLoad(state, civId);
  const candidates: NetworkPanelCandidate[] = [];
  const ownedCities = getOwnedCities(state, civId).slice().sort((a, b) => a.id.localeCompare(b.id));
  for (const city of ownedCities) {
    for (const definitionId of CITY_PLAN_IDS) {
      const request: NetworkPlanRequest = {
        ownerCivId: civId,
        source: { kind: 'city', cityId: city.id },
        definitionId,
        target: { kind: 'city', cityId: city.id },
        ...(definitionId === 'research-mesh' ? { linkedCityIds: ownedCities.filter(candidate => candidate.id !== city.id).slice(0, 1).map(candidate => candidate.id) } : {}),
        ...(definitionId === 'survey-grid' ? { linkedUnitIds: state.civilizations[civId]?.units.slice(0, 2) ?? [] } : {}),
      };
      const preview = previewNetworkPlan(state, request);
      candidates.push({
        label: `${LABELS[definitionId]} · ${city.name} (Load ${preview.load})`, request,
        enabled: preview.validation.ok, reason: reasonForPreview(preview),
      });
    }
  }
  const controllers = Object.values(state.units)
    .filter(unit => unit.owner === civId && unit.type === 'drone_controller'
      && !unit.transportId && !unit.airBase && Number.isFinite(unit.health) && unit.health > 0)
    .sort((left, right) => left.id.localeCompare(right.id));
  for (const controller of controllers) {
    const recipients = Object.values(state.units)
      .filter(unit => unit.owner === civId && unit.id !== controller.id && isMilitaryUnitType(unit.type)
        && !unit.transportId && !unit.airBase && Number.isFinite(unit.health) && unit.health > 0
        && mapDistance(state.map, controller.position, unit.position) <= getNetworkPlanDefinition('guardian-screen').range)
      .sort((left, right) => left.id.localeCompare(right.id))
      .slice(0, 3)
      .map(unit => unit.id);
    if (recipients.length === 0) continue;
    for (const definitionId of FORMATION_PLAN_IDS) {
      const request: NetworkPlanRequest = {
        ownerCivId: civId,
        sourceUnitId: controller.id,
        definitionId,
        target: { kind: 'formation', unitIds: recipients },
      };
      const preview = previewNetworkPlan(state, request);
      candidates.push({
        label: `${LABELS[definitionId]} · Drone Controller (Load ${preview.load})`,
        request,
        enabled: preview.validation.ok,
        reason: reasonForPreview(preview),
      });
    }
  }
  const posture = autonomy?.posture ?? 'integrated';
  const recovery = autonomy?.surgeRecoveryUntilTurn;
  const rules = getAutonomySurgeRules(posture, state.civilizations[civId]?.techState.completed ?? []);
  return {
    active: true,
    statusText: recovery !== null && recovery !== undefined && recovery > state.turn
      ? `Network: Recovering · ${load.unrestricted}/${capacity.unrestricted}`
      : `Network: Stable · ${load.unrestricted}/${capacity.unrestricted}`,
    posture: `${posture.charAt(0).toUpperCase()}${posture.slice(1)} · Surge ${rules.allowance}/${rules.recoveryRounds}`,
    candidates,
    activePlanIds: Object.values(autonomy?.plans ?? {}).filter(plan => plan.status === 'active').map(plan => plan.id).sort(),
  };
}
