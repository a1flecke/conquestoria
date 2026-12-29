import type { GameState, Spy, SpyMissionType, SpyPromotion, InterrogationIntel } from '@/core/types';
import type { AdvisorType } from '@/core/types/council';
import {
  getAvailableMissions,
  getDebriefDenial,
  getEspionageModifierBreakdown,
  getGoPublicDenial,
  getMissionDuration,
  getSpySuccessChance,
  missionRequiresPlacedSpy,
} from '@/systems/espionage-presentation';

import { getProductionLabel } from '@/systems/economy-system';

export type { GameState, Spy, SpyMissionType, SpyPromotion, InterrogationIntel };

export interface MissionCatalogEntry {
  id: SpyMissionType;
  label: string;
  stage: 1 | 2 | 3 | 4 | 5;
  accessLabel: string;
  description: string;
  durationTurns: number;
}

export interface SpySummary {
  id: string;
  name: string;
  status: Spy['status'];
  targetCityId: string | null;
  targetCivId: string | null;
  infiltrationCityId?: string | null;
  experience: number;
  promotion?: SpyPromotion;
  promotionReady: boolean;
  currentMission: SpyMissionType | null;
  cooldownMode?: 'stay_low' | 'passive_observe';
  lastSweepTurn?: number;
  /** cyber-intelligence: full production queue of the infiltrated city, when stationed/embedded there. */
  revealedProductionQueue?: string[];
  /** Turns left in a debrief in progress. */
  debriefTurnsLeft?: number;
  /** Turn this spy was captured, when no debrief has run since: it may have been turned. Owner-known fact only. */
  capturedSinceDebriefTurn?: number;
}

export interface EspionagePanelData {
  spies: Spy[];
  spySummaries: SpySummary[];
  capturedEnemySpies: Array<{
    spyId: string;
    spyName: string;
    spyOwnerCivId: string;
    spyOwnerName: string;
    cityName: string;
  }>;
  maxSpies: number;
  activeSpyCount: number;
  availableMissions: string[];
  missionCatalog: MissionCatalogEntry[];
  defendingCityIds: string[];
  disabledAdvisors: AdvisorType[];
  threatBoard: Array<{ cityId: string; foreignCivId: string; confidence: 'detected' }>;
  recentDetections: ReadonlyArray<{ readonly position: { readonly q: number; readonly r: number }; readonly turn: number; readonly wasDisguised: boolean }>;
  missionSuccessChances?: Partial<Record<SpyMissionType, number>>;
  missionSuccessBreakdown?: Partial<Record<SpyMissionType, string>>;
  currentTurn: number;
  // #419 automation: hostile operations the viewer has traced to a named civ. Only
  // incidents with proof (tracedTurn) appear, so the actor's name is always earned.
  // Resolution is read-only: exposed, impossible (no partners), stale, or pending.
  tracedIncidents: Array<{
    incidentId: string;
    actorName: string;
    missionLabel: string;
    cityName: string;
    landedTurn: number;
    resolution: 'exposed' | 'no-partners' | 'expired' | 'pending';
    exposedTurn: number | null;
  }>;
  // #442 MR2 signals_intercept: the latest empire-wide troop snapshot per target civ this
  // player has intercepted. Without this, the computed data would never be rendered
  // (end-to-end-wiring.md "dead computed data is a bug").
  signalsIntelligence: Array<{ targetCivId: string; targetCivName: string; turn: number; unitCount: number }>;
  // Post-#442 audit fix: monitor_troops/gather_intel/identify_resources/monitor_diplomacy
  // reports, presented the same way as signalsIntelligence above — resolved to display
  // names here so the panel never needs to re-read live target state.
  troopReports: Array<{ targetCivId: string; targetCivName: string; cityId: string; cityName: string; turn: number; unitCount: number }>;
  intelReports: Array<{ targetCivId: string; targetCivName: string; turn: number; completedTechCount: number; currentResearch: string | null; treasury: number; treatyCount: number }>;
  resourceReports: Array<{ targetCivId: string; targetCivName: string; cityId: string; cityName: string; turn: number; resources: readonly string[] }>;
  diplomacyReports: Array<{ targetCivId: string; targetCivName: string; turn: number; relationships: Array<{ civId: string; civName: string; value: number }>; tradePartnerNames: string[] }>;
}

export interface MissionStageGroup {
  stage: 1 | 2 | 3 | 4 | 5;
  title: string;
  description: string;
  missions: MissionCatalogEntry[];
}

export interface EspionagePanelViewModel extends EspionagePanelData {
  missionStages: MissionStageGroup[];
}

export type SpyAction = 'assign' | 'assign_defensive' | 'start_mission' | 'recall' | 'debrief_agent';

export interface EspionagePanelCallbacks {
  onClose: () => void;
  onAssignDefensive?: (spyId: string) => void;
  onStartMission?: (spyId: string) => void;
  onRecall?: (spyId: string) => void;
  onDebriefAgent?: (spyId: string) => void;
  onExfiltrate?: (spyId: string) => void;
  onToggleCooldownMode?: (spyId: string) => void;
  onUnembed?: (spyId: string) => void;
  onSweep?: (spyId: string) => void;
  onShowCaptureChoice?: (spyId: string, spyOwner: string) => void;
}

const MISSION_LABELS: Record<SpyMissionType, string> = {
  scout_area: 'Scout Area',
  monitor_troops: 'Monitor Troops',
  gather_intel: 'Gather Intel',
  identify_resources: 'Identify Resources',
  monitor_diplomacy: 'Monitor Diplomacy',
  steal_tech: 'Steal Tech',
  sabotage_production: 'Sabotage Production',
  incite_unrest: 'Incite Unrest',
  counter_espionage: 'Counter-Espionage',
  assassinate_advisor: 'Assassinate Advisor',
  forge_documents: 'Forge Documents',
  fund_rebels: 'Fund Rebels',
  arms_smuggling: 'Arms Smuggling',
  flip_loyalty: 'Flip Loyalty',
  cyber_attack: 'Cyber Attack',
  misinformation_campaign: 'Misinformation Campaign',
  election_interference: 'Election Interference',
  satellite_surveillance: 'Satellite Surveillance',
  sabotage_relief: 'Sabotage Relief',
  intercept_courier: 'Intercept Courier',
  bribe_official: 'Bribe Official',
  expose_scandal: 'Expose Scandal',
  signals_intercept: 'Signals Intercept',
};

export function getSpyMissionLabel(mission: SpyMissionType): string {
  return MISSION_LABELS[mission];
}

// #442 MR1 review: the mission catalog previously showed only a label, stage tag, and
// access tag — no plain-language effect text anywhere, for any mission (not just the two
// added here). That fails CLAUDE.md's "all UI elements must be self-explanatory" rule and
// the precedent set by world-pressure interactions ("cost, effect, and risk inline at the
// point of choice" — docs/superpowers/specs/2026-07-11-world-pressure-symmetry-design.md).
// Fixed for the whole catalog rather than just the two new missions, so descriptions don't
// appear inconsistently between old and new entries.
export const SPY_PROMOTION_PRESENTATION: Record<SpyPromotion, { label: string; effect: string }> = {
  infiltrator: { label: 'Infiltrator', effect: '+10% success on covert missions' },
  handler: { label: 'Handler', effect: '+10% success on political missions' },
  sentinel: { label: 'Sentinel', effect: '+5% success on intelligence missions' },
};

const MISSION_DESCRIPTIONS: Record<SpyMissionType, string> = {
  scout_area: 'Reveals the fog of war around the target city.',
  monitor_troops: 'Reveals enemy unit positions and strength near the target city.',
  gather_intel: "Reveals the target's tech progress, treasury, and treaties.",
  identify_resources: "Reveals strategic resources in the target city's territory.",
  monitor_diplomacy: "Reveals the target's relationships and trade partners.",
  steal_tech: "Copies one technology the target has that you don't.",
  sabotage_production: "Destroys several turns of the target city's production progress.",
  incite_unrest: 'Increases unrest in the target city.',
  counter_espionage: 'Passively strengthens counter-intelligence in the defending city.',
  assassinate_advisor: 'Disables one of the target empire\'s advisors for 10 turns.',
  forge_documents: 'Frames the target, damaging their relationship with another civilization.',
  fund_rebels: 'Escalates unrest further in an already-unstable city.',
  arms_smuggling: 'Spawns a hostile armed group near the target city.',
  flip_loyalty: 'Peacefully defects a non-capital foreign city to your empire.',
  cyber_attack: "Disables the target city's production for several turns.",
  misinformation_campaign: "Slows the target empire's research for several turns.",
  election_interference: 'Injects unrest and political instability into the target city.',
  satellite_surveillance: "Grants ongoing vision of the target empire's territory.",
  sabotage_relief: "Delays a rival's crisis relief; witnessed civilizations notice if discovered.",
  intercept_courier: "Severs the target city's most valuable active trade route.",
  bribe_official: "Steals a capped share of the target empire's treasury.",
  expose_scandal: 'Exposes the target\'s secret dealings, damaging their relationship with up to 4 of their treaty partners.',
  signals_intercept: "One-time snapshot of the target empire's unit positions and strength, empire-wide.",
};

const MISSION_STAGE: Record<SpyMissionType, 1 | 2 | 3 | 4 | 5> = {
  scout_area: 1,
  monitor_troops: 1,
  gather_intel: 2,
  identify_resources: 2,
  monitor_diplomacy: 2,
  steal_tech: 3,
  sabotage_production: 3,
  incite_unrest: 3,
  counter_espionage: 3,
  assassinate_advisor: 4,
  forge_documents: 4,
  fund_rebels: 4,
  arms_smuggling: 4,
  flip_loyalty: 4, // propaganda is era 6, same "Shadow Operations" UI bucket as the other era 5-6 Stage 4 missions
  cyber_attack: 5,
  misinformation_campaign: 5,
  election_interference: 5,
  satellite_surveillance: 5,
  sabotage_relief: 5, // covert-operations is era 7, same UI bucket as the other era 5-7 missions
  intercept_courier: 4, // #442 MR1: black-chambers is era 5, same "Shadow Operations" UI bucket as flip_loyalty/other era 5-6 Stage 4 missions
  bribe_official: 4, // #442 MR1: diplomatic-networks is era 5, same UI bucket as above
  expose_scandal: 5, // #442 MR2: disinformation-bureau is era 8, same "higher stakes" bucket as sabotage_relief (era 7)
  signals_intercept: 5, // #442 MR2: counterintelligence is era 9, same bucket as above
};

function toMissionCatalog(missions: SpyMissionType[]): MissionCatalogEntry[] {
  return missions.map((mission) => ({
    id: mission,
    label: MISSION_LABELS[mission],
    stage: MISSION_STAGE[mission],
    accessLabel: missionRequiresPlacedSpy(mission) ? 'Requires placed spy' : 'Remote-capable',
    description: MISSION_DESCRIPTIONS[mission],
    durationTurns: getMissionDuration(mission),
  }));
}

function buildMissionStageGroups(missionCatalog: MissionCatalogEntry[]): MissionStageGroup[] {
  const stages: Record<1 | 2 | 3 | 4 | 5, { title: string; description: string; missions: MissionCatalogEntry[] }> = {
    1: { title: 'Stage 1: Scouts', description: 'Passive intelligence and city perimeter awareness.', missions: [] },
    2: { title: 'Stage 2: Informants', description: 'Active reconnaissance and diplomatic spying.', missions: [] },
    3: { title: 'Stage 3: Spy Rings', description: 'Disruption, theft, and covert pressure.', missions: [] },
    4: { title: 'Stage 4: Shadow Operations', description: 'High-risk operations that shape empires.', missions: [] },
    5: { title: 'Stage 5: Digital Warfare', description: 'Remote disruption and global surveillance. Higher stakes, higher diplomatic fallout.', missions: [] },
  };

  for (const mission of missionCatalog) {
    stages[mission.stage].missions.push(mission);
  }

  const stageOrder: Array<1 | 2 | 3 | 4 | 5> = [1, 2, 3, 4, 5];
  return stageOrder.map(stage => ({
    stage,
    title: stages[stage].title,
    description: stages[stage].description,
    missions: stages[stage].missions,
  }));
}

export function getEspionagePanelViewModel(state: GameState): EspionagePanelViewModel {
  const base = getEspionagePanelData(state);
  return {
    ...base,
    missionStages: buildMissionStageGroups(base.missionCatalog),
  };
}


export function getEspionagePanelData(state: GameState): EspionagePanelData {
  const civEsp = state.espionage?.[state.currentPlayer];
  if (!civEsp) {
    return {
      spies: [],
      spySummaries: [],
      capturedEnemySpies: [],
      maxSpies: 0,
      activeSpyCount: 0,
      availableMissions: [],
      missionCatalog: [],
      defendingCityIds: [],
      disabledAdvisors: [],
      threatBoard: [],
      recentDetections: [],
      currentTurn: state.turn,
      tracedIncidents: [],
      signalsIntelligence: [],
      troopReports: [],
      intelReports: [],
      resourceReports: [],
      diplomacyReports: [],
    };
  }

  const spies = Object.values(civEsp.spies).filter(s => s.owner === state.currentPlayer);
  const capturedEnemySpies = Object.values(state.espionage ?? {})
    .flatMap(ownerEsp => Object.values(ownerEsp.spies))
    .filter(spy => spy.status === 'captured' && spy.targetCivId === state.currentPlayer)
    .map(spy => ({
      spyId: spy.id,
      spyName: spy.name,
      spyOwnerCivId: spy.owner,
      spyOwnerName: state.civilizations[spy.owner]?.name ?? spy.owner,
      cityName: (spy.targetCityId ? state.cities[spy.targetCityId]?.name : undefined) ?? 'your territory',
    }))
    .sort((a, b) => a.spyName.localeCompare(b.spyName) || a.spyId.localeCompare(b.spyId));
  const activeSpyCount = spies.filter(s => s.status !== 'captured').length;
  const completedTechs = state.civilizations[state.currentPlayer]?.techState.completed ?? [];
  const availableMissions = getAvailableMissions(completedTechs);
  const disabledAdvisors = Object.entries(
    state.civilizations[state.currentPlayer]?.advisorDisabledUntil ?? {},
  )
    .filter(([, disabledUntil]) => disabledUntil >= state.turn)
    .map(([advisor]) => advisor as AdvisorType);
  const defendingCityIds = spies
    .filter(s => (s.status === 'stationed' || s.status === 'embedded') && s.targetCivId === null && s.targetCityId !== null)
    .map(s => s.targetCityId!)
    .sort();
  const playerTechs = state.civilizations[state.currentPlayer]?.techState.completed ?? [];
  const canDetectThreats = playerTechs.includes('digital-surveillance') || playerTechs.includes('counter-intelligence');
  const threatBoard = canDetectThreats
    ? Object.values(civEsp.detectedThreats ?? {})
      .filter(threat => threat.expiresOnTurn >= state.turn)
      .map(threat => ({
        cityId: threat.cityId,
        foreignCivId: threat.foreignCivId,
        confidence: 'detected' as const,
      }))
    : [];
  const hasCyberIntelligence = playerTechs.includes('cyber-intelligence');
  const spySummaries = spies.map((spy) => {
    const canRevealQueue = hasCyberIntelligence
      && (spy.status === 'stationed' || spy.status === 'embedded')
      && Boolean(spy.infiltrationCityId);
    const revealedProductionQueue = canRevealQueue
      ? (state.cities[spy.infiltrationCityId!]?.productionQueue ?? []).map(getProductionLabel)
      : undefined;
    return {
      id: spy.id,
      name: spy.name,
      status: spy.status,
      targetCityId: spy.targetCityId,
      targetCivId: spy.targetCivId,
      infiltrationCityId: spy.infiltrationCityId ?? null,
      experience: spy.experience,
      promotion: spy.promotion,
      promotionReady: spy.promotionAvailable || (spy.experience >= 60 && spy.promotion === undefined),
      currentMission: spy.currentMission?.type ?? null,
      cooldownMode: spy.cooldownMode,
      lastSweepTurn: spy.lastSweepTurn,
      ...(revealedProductionQueue !== undefined ? { revealedProductionQueue } : {}),
      ...(spy.debriefUntilTurn !== undefined ? { debriefTurnsLeft: Math.max(1, spy.debriefUntilTurn - state.turn) } : {}),
      ...(spy.capturedOnTurn !== undefined && spy.capturedOnTurn > (spy.lastDebriefTurn ?? -1)
        ? { capturedSinceDebriefTurn: spy.capturedOnTurn }
        : {}),
    };
  });

  const stationedSpy = spies.find(
    s => (s.status === 'stationed' || s.status === 'on_mission') && s.infiltrationCityId && s.targetCivId,
  );
  let missionSuccessChances: Partial<Record<SpyMissionType, number>> | undefined;
  let missionSuccessBreakdown: Partial<Record<SpyMissionType, string>> | undefined;
  if (stationedSpy) {
    const enemyCIMap = state.espionage[stationedSpy.targetCivId!]?.counterIntelligence ?? {};
    const ci = enemyCIMap[stationedSpy.infiltrationCityId!] ?? 0;
    const chances: Partial<Record<SpyMissionType, number>> = {};
    const breakdowns: Partial<Record<SpyMissionType, string>> = {};
    for (const mission of availableMissions as SpyMissionType[]) {
      // #1335: the modifier breakdown is mission-scoped, so it must be recomputed per
      // mission — a single shared delta would show stale odds for scoped defenses
      // (preview/execution drift).
      const modifiers = getEspionageModifierBreakdown(state, {
        actingCivId: state.currentPlayer,
        targetCivId: stationedSpy.targetCivId!,
        targetCityId: stationedSpy.infiltrationCityId!,
        missionType: mission,
      });
      chances[mission] = getSpySuccessChance(
        stationedSpy.experience, ci, mission, stationedSpy.promotion, modifiers.missionSuccessDelta,
      );
      const breakdownText = modifiers.parts.length > 0
        ? modifiers.parts.map(part => `${part.label} ${part.delta >= 0 ? '+' : ''}${Math.round(part.delta * 100)}%`).join(', ')
        : undefined;
      if (breakdownText) breakdowns[mission] = breakdownText;
    }
    missionSuccessChances = chances;
    if (Object.keys(breakdowns).length > 0) missionSuccessBreakdown = breakdowns;
  }

  const signalsIntelligence = Object.entries(civEsp.signalsIntelligence ?? {}).map(
    ([targetCivId, snapshot]) => ({
      targetCivId,
      targetCivName: state.civilizations[targetCivId]?.name ?? targetCivId,
      turn: snapshot.turn,
      unitCount: snapshot.units.length,
    }),
  );

  // Post-#442 audit fix: resolve viewer-safe display names here, once, from the
  // acting civ's own persisted reports — never from live target-civ state (ui-panels.md
  // "Persistent intel UI must render from viewer-safe snapshots, not from the richer
  // source object if the player did not earn that detail").
  const troopReports = Object.entries(civEsp.troopObservations ?? {}).map(
    ([cityId, snapshot]) => ({
      targetCivId: snapshot.targetCivId,
      targetCivName: state.civilizations[snapshot.targetCivId]?.name ?? snapshot.targetCivId,
      cityId,
      cityName: state.cities[cityId]?.name ?? cityId,
      turn: snapshot.turn,
      unitCount: snapshot.units.length,
    }),
  );

  const intelReports = Object.entries(civEsp.intelReports ?? {}).map(
    ([targetCivId, snapshot]) => ({
      targetCivId,
      targetCivName: state.civilizations[targetCivId]?.name ?? targetCivId,
      turn: snapshot.turn,
      completedTechCount: snapshot.completedTechCount,
      currentResearch: snapshot.currentResearch,
      treasury: snapshot.treasury,
      treatyCount: snapshot.treaties.length,
    }),
  );

  const resourceReports = Object.entries(civEsp.resourceReports ?? {}).map(
    ([cityId, snapshot]) => ({
      targetCivId: snapshot.targetCivId,
      targetCivName: state.civilizations[snapshot.targetCivId]?.name ?? snapshot.targetCivId,
      cityId,
      cityName: state.cities[cityId]?.name ?? cityId,
      turn: snapshot.turn,
      resources: snapshot.resources,
    }),
  );

  const diplomacyReports = Object.entries(civEsp.diplomacyReports ?? {}).map(
    ([targetCivId, snapshot]) => ({
      targetCivId,
      targetCivName: state.civilizations[targetCivId]?.name ?? targetCivId,
      turn: snapshot.turn,
      relationships: Object.entries(snapshot.relationships).map(([relCivId, value]) => ({
        civId: relCivId,
        civName: state.civilizations[relCivId]?.name ?? relCivId,
        value,
      })),
      tradePartnerNames: snapshot.tradePartners.map(id => state.civilizations[id]?.name ?? id),
    }),
  );

  return {
    spies,
    spySummaries,
    capturedEnemySpies,
    maxSpies: civEsp.maxSpies,
    activeSpyCount,
    availableMissions,
    missionCatalog: toMissionCatalog(availableMissions),
    defendingCityIds,
    disabledAdvisors,
    threatBoard,
    recentDetections: civEsp.recentDetections ?? [],
    currentTurn: state.turn,
    tracedIncidents: Object.values(civEsp.attributedIncidents ?? {})
      .filter(incident => incident.tracedTurn !== undefined)
      .sort((a, b) => {
        const aTurn = Number.isFinite(a.landedTurn) ? a.landedTurn : -Number.MAX_VALUE;
        const bTurn = Number.isFinite(b.landedTurn) ? b.landedTurn : -Number.MAX_VALUE;
        return bTurn - aTurn || a.id.localeCompare(b.id);
      })
      .map(incident => {
        const used = incident.usedTurn !== undefined;
        const denial = used ? null : getGoPublicDenial(state, state.currentPlayer, incident.id);
        return {
          incidentId: incident.id,
          actorName: state.civilizations[incident.actorCivId]?.name ?? incident.actorCivId,
          missionLabel: MISSION_LABELS[incident.missionType],
          cityName: (incident.cityId ? state.cities[incident.cityId]?.name : undefined) ?? 'your empire',
          landedTurn: incident.landedTurn,
          resolution: used ? 'exposed' as const : denial === 'no-partners' ? 'no-partners' as const : denial === 'expired' ? 'expired' as const : 'pending' as const,
          exposedTurn: incident.usedTurn ?? null,
        };
      }),
    signalsIntelligence,
    troopReports,
    intelReports,
    resourceReports,
    diplomacyReports,
    ...(missionSuccessChances !== undefined ? { missionSuccessChances } : {}),
    ...(missionSuccessBreakdown !== undefined ? { missionSuccessBreakdown } : {}),
  };
}

export function getSpyActions(state: GameState, spyId: string): SpyAction[] {
  const civEsp = state.espionage?.[state.currentPlayer];
  if (!civEsp) return [];
  const spy = civEsp.spies[spyId];
  if (!spy) return [];

  const actions: SpyAction[] = [];
  const completedTechs = state.civilizations[state.currentPlayer]?.techState.completed ?? [];
  const hasRemoteMission = getAvailableMissions(completedTechs).some(mission => !missionRequiresPlacedSpy(mission));

  switch (spy.status) {
    case 'idle':
      actions.push('assign', 'assign_defensive');
      if (hasRemoteMission) {
        actions.push('start_mission');
      }
      break;
    case 'stationed':
      // Offered on every stationed spy alike, so the button never gives away which spy was turned.
      if (getDebriefDenial(civEsp, spyId) === null) {
        actions.push('debrief_agent');
      }
      if (spy.debriefUntilTurn === undefined && (spy.targetCivId || hasRemoteMission)) {
        actions.push('start_mission');
      }
      actions.push('recall');
      break;
    case 'embedded':
      // Unembed and Sweep are rendered directly in renderSpyCard, not via getSpyActions
      break;
    case 'interrogated':
    case 'captured':
    case 'cooldown':
    case 'on_mission':
      // No actions available
      break;
  }

  return actions;
}
