import { requireIndex } from '@/kernel/record-entry';
// src/adapters/ui/espionage-panel.ts
import { DEBRIEF_TURNS, PROMOTION_XP_THRESHOLD } from '@/systems/espionage-presentation';
import {
  SPY_PROMOTION_PRESENTATION,
  getEspionagePanelViewModel,
  getSpyActions,
  type EspionagePanelCallbacks,
  type GameState,
  type MissionStageGroup,
  type SpyMissionType,
  type SpySummary,
} from '@/application/view-models/espionage-panel-model';
import {
  appendActionButton,
  appendBulletList,
  appendCapturedEnemySpies,
  appendChip,
  appendIntelligenceReportsGroup,
  appendInterrogationProgress,
  appendRecentDetections,
  appendSectionHeader,
  appendThreatBoard,
  appendTracedIncidents,
  createEl,
} from './espionage-panel-reports';

export {
  type EspionagePanelCallbacks,
  getEspionagePanelViewModel,
  getEspionagePanelData,
  getSpyActions,
} from '@/application/view-models/espionage-panel-model';

function appendMissionStage(
  parent: HTMLElement,
  group: MissionStageGroup,
  successChances?: Partial<Record<SpyMissionType, number>>,
  successBreakdown?: Partial<Record<SpyMissionType, string>>,
): void {
  const section = createEl('section');
  section.dataset.stage = String(group.stage);
  section.style.cssText = 'padding:10px 0;border-top:1px solid rgba(255,255,255,0.08);';

  appendSectionHeader(section, group.title, group.description);

  if (group.missions.length === 0) {
    const empty = createEl('div', 'No missions unlocked.');
    empty.style.cssText = 'font-size:11px;opacity:0.55;';
    section.appendChild(empty);
  } else {
    const list = createEl('div');
    list.style.cssText = 'display:flex;flex-direction:column;gap:6px;';
    for (const mission of group.missions) {
      const item = createEl('div');
      item.dataset.missionId = mission.id;
      item.style.cssText = 'display:flex;flex-direction:column;gap:3px;padding:6px 10px;border-radius:8px;background:rgba(255,255,255,0.06);font-size:11px;';

      const topRow = createEl('div');
      topRow.style.cssText = 'display:flex;align-items:center;flex-wrap:wrap;gap:6px;';
      topRow.appendChild(createEl('span', mission.label));
      const stageTag = createEl('span', `S${mission.stage}`);
      stageTag.style.cssText = 'color:#e8c170;font-size:10px;font-weight:700;';
      topRow.appendChild(stageTag);
      const accessTag = createEl('span', mission.accessLabel);
      accessTag.style.cssText = 'color:#9dd1ff;font-size:10px;';
      topRow.appendChild(accessTag);
      const durationTag = createEl('span', `${mission.durationTurns} turn${mission.durationTurns === 1 ? '' : 's'}`);
      durationTag.style.cssText = 'color:#b8bfd0;font-size:10px;';
      topRow.appendChild(durationTag);
      if (successChances && successChances[mission.id] !== undefined) {
        const pct = Math.round((requireIndex(successChances, mission.id)) * 100);
        const pctTag = createEl('span', `${pct}%`);
        pctTag.style.cssText = 'color:#7cff8a;font-size:10px;font-weight:700;';
        const breakdown = successBreakdown?.[mission.id];
        if (breakdown) pctTag.title = `Modifiers: ${breakdown}`;
        topRow.appendChild(pctTag);
      }
      item.appendChild(topRow);

      const descriptionEl = createEl('div', mission.description);
      descriptionEl.dataset.missionDescription = 'true';
      descriptionEl.style.cssText = 'font-size:10px;opacity:0.75;line-height:1.3;';
      item.appendChild(descriptionEl);

      list.appendChild(item);
    }
    section.appendChild(list);
  }

  parent.appendChild(section);
}

function appendSpyCard(
  parent: HTMLElement,
  state: GameState,
  spy: SpySummary,
  callbacks: EspionagePanelCallbacks,
): void {
  const card = createEl('article');
  card.dataset.spyId = spy.id;
  card.style.cssText = 'padding:10px;border-radius:10px;background:rgba(255,255,255,0.06);display:flex;flex-direction:column;gap:8px;';

  const top = createEl('div');
  top.style.cssText = 'display:flex;justify-content:space-between;gap:10px;';

  const nameBlock = createEl('div');
  nameBlock.style.cssText = 'display:flex;flex-direction:column;gap:2px;';
  const nameEl = createEl('div', spy.name);
  nameEl.style.cssText = 'font-size:13px;font-weight:700;';
  nameBlock.appendChild(nameEl);
  const xpLabel = spy.promotion
    ? `XP ${spy.experience}`
    : `XP ${Math.min(spy.experience, PROMOTION_XP_THRESHOLD)}/${PROMOTION_XP_THRESHOLD}`;
  const status = createEl('div', `${spy.status} · ${xpLabel}`);
  status.style.cssText = 'font-size:11px;opacity:0.75;';
  nameBlock.appendChild(status);
  top.appendChild(nameBlock);

  const promotion = spy.promotion ? SPY_PROMOTION_PRESENTATION[spy.promotion] : null;
  const promoText = promotion
    ? `${promotion.label} · ${promotion.effect}`
    : spy.promotionReady
      ? 'Promotion ready · next mission success earns a title'
      : `${Math.max(0, PROMOTION_XP_THRESHOLD - spy.experience)} XP to promotion`;
  const promo = createEl('div', promoText);
  promo.dataset.spyPromotion = spy.promotion ?? '';
  promo.style.cssText = 'font-size:11px;color:#e8c170;text-align:right;';
  top.appendChild(promo);
  card.appendChild(top);

  const target = createEl('div', spy.targetCivId ? `Target: ${spy.targetCivId} / ${spy.targetCityId ?? 'unknown city'}` : 'No target assigned');
  target.style.cssText = 'font-size:11px;opacity:0.7;';
  card.appendChild(target);

  if (spy.revealedProductionQueue !== undefined) {
    const queueLabel = spy.revealedProductionQueue.length > 0
      ? `Production queue: ${spy.revealedProductionQueue.join(', ')}`
      : 'Production queue: empty';
    const queueEl = createEl('div', queueLabel);
    queueEl.dataset.spyRevealedQueue = 'true';
    queueEl.style.cssText = 'font-size:11px;color:#e8c170;opacity:0.85;';
    card.appendChild(queueEl);
  }

  const actions = getSpyActions(state, spy.id);
  if (spy.debriefTurnsLeft !== undefined) {
    const debriefEl = createEl('div', `Being debriefed: ${spy.debriefTurnsLeft} turn${spy.debriefTurnsLeft === 1 ? '' : 's'} left. No missions until it ends.`);
    debriefEl.dataset.spyDebrief = 'active';
    debriefEl.style.cssText = 'font-size:11px;color:#9ecbff;';
    card.appendChild(debriefEl);
  } else if (spy.capturedSinceDebriefTurn !== undefined && spy.status === 'stationed') {
    const cueEl = createEl('div', `Captured on turn ${spy.capturedSinceDebriefTurn} and back at work. A captor may have turned this spy; a debrief can tell.`);
    cueEl.dataset.spyDebrief = 'suggested';
    cueEl.style.cssText = 'font-size:11px;color:#ff9966;';
    card.appendChild(cueEl);
  }
  if (spy.status === 'stationed' && spy.debriefTurnsLeft === undefined && actions.includes('debrief_agent')) {
    const helpEl = createEl('div', `Debrief: the spy stands down for ${DEBRIEF_TURNS} turns while you check whether a rival turned it. A turned spy sends home false reports.`);
    helpEl.style.cssText = 'font-size:10px;opacity:0.6;';
    card.appendChild(helpEl);
  }
  if (spy.status === 'captured') {
    const capturedDiv = createEl('div', `${spy.name} has been captured! Awaiting the captor's verdict.`);
    capturedDiv.className = 'spy-captured-notice';
    capturedDiv.style.cssText = 'font-size:11px;color:#ff9966;padding:4px 0;';
    card.appendChild(capturedDiv);
  }

  if (actions.length > 0) {
    const actionRow = createEl('div');
    actionRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;';
    for (const action of actions) {
      const actionLabel = action.replace(/_/g, ' ');
      if (action === 'assign_defensive' && callbacks.onAssignDefensive) {
        appendActionButton(actionRow, actionLabel, action, () => callbacks.onAssignDefensive?.(spy.id));
      } else if (action === 'start_mission' && callbacks.onStartMission) {
        appendActionButton(actionRow, actionLabel, action, () => callbacks.onStartMission?.(spy.id));
      } else if (action === 'recall' && callbacks.onRecall) {
        appendActionButton(actionRow, action, action, () => callbacks.onRecall?.(spy.id));
      } else if (action === 'debrief_agent' && callbacks.onDebriefAgent) {
        appendActionButton(actionRow, `debrief (${DEBRIEF_TURNS} turns)`, action, () => callbacks.onDebriefAgent?.(spy.id));
      } else {
        appendChip(actionRow, actionLabel);
      }
    }
    if (spy.status === 'stationed' && spy.infiltrationCityId && callbacks.onExfiltrate) {
      appendActionButton(actionRow, 'exfiltrate (8 turn cooldown)', 'exfiltrate', () => callbacks.onExfiltrate?.(spy.id));
    }
    if (spy.status === 'embedded' && spy.targetCityId) {
      if (callbacks.onUnembed) {
        appendActionButton(actionRow, 'Unembed (5 turn cooldown)', 'unembed', () => callbacks.onUnembed!(spy.id));
      }
      if (callbacks.onSweep) {
        const alreadySwept = spy.lastSweepTurn === state.turn;
        if (!alreadySwept) {
          appendActionButton(actionRow, 'Run Sweep', 'sweep', () => callbacks.onSweep!(spy.id));
        } else {
          appendChip(actionRow, 'Sweep done this turn');
        }
      }
    }
    if (spy.status === 'cooldown' && spy.infiltrationCityId && callbacks.onToggleCooldownMode) {
      const current = spy.cooldownMode ?? 'stay_low';
      const label = current === 'passive_observe' ? 'Passive Observe (higher risk)' : 'Stay Low (safer)';
      const btn = createEl('button', `Mode: ${label}`);
      btn.type = 'button';
      btn.dataset.action = 'toggle-mode';
      btn.style.cssText = 'min-height:44px;padding:6px 12px;border:1px solid rgba(255,255,255,0.16);border-radius:8px;background:rgba(255,255,255,0.06);color:#f5f7fb;font-size:11px;cursor:pointer;';
      btn.title = 'Stay Low: 2% detection risk per turn. Passive Observe: 4% but grants basic intel at cooldown end.';
      btn.addEventListener('click', () => callbacks.onToggleCooldownMode?.(spy.id));
      actionRow.appendChild(btn);
    }
    card.appendChild(actionRow);
  }

  parent.appendChild(card);
}

export function createEspionagePanel(
  state: GameState,
  callbacks: EspionagePanelCallbacks = { onClose: () => {} },
): HTMLDivElement {
  type EspionagePanelState = 'active' | 'closed';
  let panelState: EspionagePanelState = 'active';
  const guardedCallbacks: EspionagePanelCallbacks = {
    onClose: () => {
      if (panelState !== 'active') return;
      panelState = 'closed';
      callbacks.onClose();
    },
    ...(callbacks.onAssignDefensive ? {
      onAssignDefensive: spyId => {
        if (panelState !== 'active') return;
        callbacks.onAssignDefensive?.(spyId);
      },
    } : {}),
    ...(callbacks.onStartMission ? {
      onStartMission: spyId => {
        if (panelState !== 'active') return;
        callbacks.onStartMission?.(spyId);
      },
    } : {}),
    ...(callbacks.onRecall ? {
      onRecall: spyId => {
        if (panelState !== 'active') return;
        callbacks.onRecall?.(spyId);
      },
    } : {}),
    ...(callbacks.onDebriefAgent ? {
      onDebriefAgent: spyId => {
        if (panelState !== 'active') return;
        callbacks.onDebriefAgent?.(spyId);
      },
    } : {}),
    ...(callbacks.onExfiltrate ? {
      onExfiltrate: spyId => {
        if (panelState !== 'active') return;
        callbacks.onExfiltrate?.(spyId);
      },
    } : {}),
    ...(callbacks.onToggleCooldownMode ? {
      onToggleCooldownMode: spyId => {
        if (panelState !== 'active') return;
        callbacks.onToggleCooldownMode?.(spyId);
      },
    } : {}),
    ...(callbacks.onUnembed ? {
      onUnembed: spyId => {
        if (panelState !== 'active') return;
        callbacks.onUnembed?.(spyId);
      },
    } : {}),
    ...(callbacks.onSweep ? {
      onSweep: spyId => {
        if (panelState !== 'active') return;
        callbacks.onSweep?.(spyId);
      },
    } : {}),
    ...(callbacks.onShowCaptureChoice ? {
      onShowCaptureChoice: (spyId, spyOwner) => {
        if (panelState !== 'active') return;
        callbacks.onShowCaptureChoice?.(spyId, spyOwner);
      },
    } : {}),
  };

  const data = getEspionagePanelViewModel(state);
  const panel = createEl('div');
  panel.id = 'espionage-panel';
  panel.style.cssText = 'display:flex;flex-direction:column;gap:14px;padding:14px;border-radius:14px;background:rgba(12,16,28,0.96);color:#f5f7fb;';
  panel.dataset.panel = 'espionage';
  // The shared focus manager names a dialog from its first h1-h3; this panel's header is not a heading element.
  panel.setAttribute('aria-label', 'Espionage');

  const headerRow = createEl('div');
  headerRow.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:10px;';
  const titleWrap = createEl('div');
  titleWrap.style.cssText = 'flex:1;';
  appendSectionHeader(
    titleWrap,
    'Espionage',
    `Spies ${data.activeSpyCount}/${data.maxSpies}`,
  );
  headerRow.appendChild(titleWrap);
  const headerActions = createEl('div');
  headerActions.style.cssText = 'display:flex;gap:8px;align-items:center;';
  appendActionButton(headerActions, 'Close', 'close-panel', guardedCallbacks.onClose);
  headerRow.appendChild(headerActions);
  panel.appendChild(headerRow);

  const filterBar = createEl('div');
  filterBar.dataset.espionageFilters = 'true';
  filterBar.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;';
  panel.appendChild(filterBar);

  const missionBlock = createEl('section');
  missionBlock.dataset.section = 'missions';
  appendSectionHeader(missionBlock, 'Mission Tiers', 'Available operations grouped by stage.');
  for (const group of data.missionStages) appendMissionStage(missionBlock, group, data.missionSuccessChances, data.missionSuccessBreakdown);
  panel.appendChild(missionBlock);

  const spiesBlock = createEl('section');
  spiesBlock.dataset.section = 'spies';
  appendSectionHeader(spiesBlock, 'Spy Roster', 'Current assignments, promotion state, and mission posture.');
  if (data.spySummaries.length === 0) {
    const empty = createEl('div', 'No active spies.');
    empty.style.cssText = 'font-size:11px;opacity:0.55;';
    spiesBlock.appendChild(empty);
  } else {
    for (const spy of data.spySummaries) appendSpyCard(spiesBlock, state, spy, guardedCallbacks);
  }
  panel.appendChild(spiesBlock);

  appendCapturedEnemySpies(panel, data.capturedEnemySpies, guardedCallbacks);

  const defenseBlock = createEl('section');
  defenseBlock.dataset.section = 'defense';
  appendSectionHeader(defenseBlock, 'Defensive Coverage', 'Cities currently receiving stationed spy coverage.');
  appendBulletList(defenseBlock, data.defendingCityIds, 'No cities are being defended by spies.');
  panel.appendChild(defenseBlock);

  const advisorBlock = createEl('section');
  advisorBlock.dataset.section = 'disabled-advisors';
  appendSectionHeader(advisorBlock, 'Disabled Advisors', 'Advisor systems currently shut down by sabotage.');
  appendBulletList(advisorBlock, data.disabledAdvisors, 'No advisors are disabled.');
  panel.appendChild(advisorBlock);

  appendTracedIncidents(panel, data.tracedIncidents);
  appendThreatBoard(panel, data.threatBoard);
  appendRecentDetections(panel, data.recentDetections);
  appendIntelligenceReportsGroup(panel, data);
  appendInterrogationProgress(panel, state);

  const sectionGroupFor = (sectionId: string | undefined): 'spies' | 'missions' | 'intel' | null => {
    if (sectionId === 'missions') return 'missions';
    if (sectionId === 'spies' || sectionId === 'captured-agents' || sectionId === 'defense') return 'spies';
    if (sectionId) return 'intel';
    return null;
  };
  const filterDefs: Array<{ id: 'all' | 'spies' | 'missions' | 'intel'; label: string }> = [
    { id: 'all', label: 'All' },
    { id: 'spies', label: `Spies (${data.activeSpyCount})` },
    { id: 'missions', label: 'Missions' },
    { id: 'intel', label: 'Intel & Threats' },
  ];
  const filterButtons: HTMLButtonElement[] = [];
  const applyFilter = (selected: 'all' | 'spies' | 'missions' | 'intel') => {
    if (panelState !== 'active') return;
    for (const btn of filterButtons) {
      const pressed = btn.dataset.espionageFilter === selected;
      btn.setAttribute('aria-pressed', String(pressed));
      btn.style.background = pressed ? 'rgba(232,193,112,0.22)' : 'rgba(255,255,255,0.06)';
      btn.style.borderColor = pressed ? 'rgba(232,193,112,0.55)' : 'rgba(255,255,255,0.16)';
      btn.style.color = pressed ? '#f6d88b' : '#f5f7fb';
    }
    for (const child of Array.from(panel.children) as HTMLElement[]) {
      const group = sectionGroupFor(child.dataset.section);
      if (!group) continue;
      child.hidden = selected !== 'all' && group !== selected;
    }
  };
  for (const def of filterDefs) {
    const btn = createEl('button', def.label);
    btn.type = 'button';
    btn.dataset.espionageFilter = def.id;
    btn.style.cssText = 'min-height:44px;padding:6px 12px;border:1px solid rgba(255,255,255,0.16);border-radius:8px;background:rgba(255,255,255,0.06);color:#f5f7fb;font-size:11px;cursor:pointer;';
    btn.addEventListener('click', () => applyFilter(def.id));
    filterButtons.push(btn);
    filterBar.appendChild(btn);
  }
  applyFilter('all');

  return panel;
}
