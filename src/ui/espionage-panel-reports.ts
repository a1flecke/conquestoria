import type {
  EspionagePanelCallbacks,
  EspionagePanelData,
  GameState,
  InterrogationIntel,
} from '@/application/view-models/espionage-panel-model';

export function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  return el;
}

export function appendChip(parent: HTMLElement, label: string): void {
  const chip = createEl('span', label);
  chip.style.cssText = 'display:inline-flex;align-items:center;padding:3px 8px;border-radius:999px;background:rgba(255,255,255,0.08);font-size:11px;color:#e8eef8;';
  parent.appendChild(chip);
}

export function appendSectionHeader(parent: HTMLElement, title: string, subtitle: string): void {
  const header = createEl('div');
  header.style.cssText = 'display:flex;flex-direction:column;gap:2px;margin-bottom:10px;';

  const titleEl = createEl('div', title);
  titleEl.style.cssText = 'font-size:13px;font-weight:700;color:#e8c170;';
  header.appendChild(titleEl);

  const subtitleEl = createEl('div', subtitle);
  subtitleEl.style.cssText = 'font-size:11px;opacity:0.7;line-height:1.35;';
  header.appendChild(subtitleEl);

  parent.appendChild(header);
}

export function appendActionButton(
  parent: HTMLElement,
  label: string,
  action: string,
  onClick: () => void,
): void {
  const button = createEl('button', label);
  button.type = 'button';
  button.dataset.action = action;
  button.style.cssText = 'min-height:44px;padding:6px 12px;border:1px solid rgba(255,255,255,0.16);border-radius:8px;background:rgba(255,255,255,0.06);color:#f5f7fb;font-size:11px;cursor:pointer;';
  button.addEventListener('click', onClick);
  parent.appendChild(button);
}

export function appendCapturedEnemySpies(
  parent: HTMLElement,
  agents: EspionagePanelData['capturedEnemySpies'],
  callbacks: EspionagePanelCallbacks,
): void {
  if (agents.length === 0) return;

  const block = createEl('section');
  block.dataset.section = 'captured-agents';
  appendSectionHeader(block, 'Captured Agents', 'Enemy agents caught in your territory, awaiting your verdict.');

  for (const agent of agents) {
    const row = createEl('div');
    row.dataset.capturedSpyId = agent.spyId;
    row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:10px;padding:7px 0;border-top:1px solid rgba(255,255,255,0.06);font-size:11px;';
    const label = createEl('div', `${agent.spyName} · ${agent.spyOwnerName} · captured in ${agent.cityName}`);
    label.style.cssText = 'line-height:1.35;';
    row.appendChild(label);
    if (callbacks.onShowCaptureChoice) {
      appendActionButton(row, 'Decide fate', 'decide-captured-spy', () => {
        callbacks.onShowCaptureChoice?.(agent.spyId, agent.spyOwnerCivId);
      });
    }
    block.appendChild(row);
  }

  parent.appendChild(block);
}

export function appendBulletList(parent: HTMLElement, items: string[], emptyText: string): void {
  if (items.length === 0) {
    const empty = createEl('div', emptyText);
    empty.style.cssText = 'font-size:11px;opacity:0.55;';
    parent.appendChild(empty);
    return;
  }

  const list = createEl('div');
  list.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;';
  for (const item of items) appendChip(list, item);
  parent.appendChild(list);
}

export function appendThreatBoard(
  parent: HTMLElement,
  threats: Array<{ cityId: string; foreignCivId: string; confidence: 'detected' }>,
): void {
  const threatBlock = createEl('section');
  threatBlock.dataset.section = 'threat-board';
  appendSectionHeader(threatBlock, 'Threat Board', 'Detected foreign spy activity in your cities.');

  if (threats.length === 0) {
    const empty = createEl('div', 'No foreign spy activity detected.');
    empty.style.cssText = 'font-size:11px;opacity:0.55;';
    threatBlock.appendChild(empty);
    parent.appendChild(threatBlock);
    return;
  }

  for (const threat of threats) {
    const row = createEl('div', `${threat.cityId} · ${threat.foreignCivId} · ${threat.confidence}`);
    row.style.cssText = 'font-size:11px;opacity:0.8;padding:4px 0;';
    threatBlock.appendChild(row);
  }

  parent.appendChild(threatBlock);
}

export function appendTracedIncidents(
  parent: HTMLElement,
  incidents: EspionagePanelData['tracedIncidents'],
): void {
  if (incidents.length === 0) return;
  const block = createEl('section');
  block.dataset.section = 'traced-incidents';
  appendSectionHeader(block, 'Caught in the Act', 'Attacks your agents traced to a named civilization. Confirmed evidence is handled automatically.');
  for (const incident of incidents) {
    const row = createEl('div');
    row.dataset.incident = incident.incidentId;
    row.style.cssText = 'display:flex;flex-direction:column;gap:6px;padding:6px 0;font-size:11px;';
    row.appendChild(createEl('div', `${incident.actorName} · ${incident.missionLabel} · ${incident.cityName} · turn ${incident.landedTurn}`));
    const noteText = incident.resolution === 'exposed'
      ? `Exposed automatically on turn ${incident.exposedTurn}.`
      : incident.resolution === 'no-partners'
        ? 'No treaty partners could be swayed.'
        : incident.resolution === 'expired'
          ? 'The moment has passed; the story is old news.'
          : 'Automatic exposure pending.';
    const note = createEl('div', noteText);
    note.style.cssText = 'opacity:0.72;';
    row.appendChild(note);
    block.appendChild(row);
  }
  parent.appendChild(block);
}

export function appendRecentDetections(
  parent: HTMLElement,
  detections: ReadonlyArray<{ readonly position: { q: number; r: number }; readonly turn: number; readonly wasDisguised: boolean }>,
): void {
  const block = createEl('section');
  block.dataset.section = 'recent-detections';
  appendSectionHeader(block, 'Recent Detections', 'Spy units spotted near your territory this game.');

  if (detections.length === 0) {
    const empty = createEl('div', 'No spy sightings recorded.');
    empty.style.cssText = 'font-size:11px;opacity:0.55;';
    block.appendChild(empty);
    parent.appendChild(block);
    return;
  }

  for (const d of [...detections].reverse().slice(0, 5)) {
    const label = d.wasDisguised ? 'disguised unit' : 'spy unit';
    const row = createEl('div', `Turn ${d.turn} · ${label} at (${d.position.q}, ${d.position.r})`);
    row.style.cssText = 'font-size:11px;opacity:0.8;padding:4px 0;';
    block.appendChild(row);
  }

  parent.appendChild(block);
}

// #442 MR2 signals_intercept: renders the persisted snapshot from
// EspionagePanelData.signalsIntelligence — see that field's doc comment for why this
// exists (dead-computed-data avoidance).
function appendSignalsIntelligence(
  parent: HTMLElement,
  snapshots: Array<{ targetCivId: string; targetCivName: string; turn: number; unitCount: number }>,
  currentTurn: number,
): void {
  const block = createEl('section');
  block.dataset.section = 'signals-intelligence';
  appendSectionHeader(block, 'Signals Intelligence', 'Latest intercepted troop snapshots. Ages fast — positions may have changed.');

  if (snapshots.length === 0) {
    const empty = createEl('div', 'No signals intelligence gathered yet.');
    empty.style.cssText = 'font-size:11px;opacity:0.55;';
    block.appendChild(empty);
    parent.appendChild(block);
    return;
  }

  for (const snapshot of [...snapshots].sort((a, b) => b.turn - a.turn)) {
    const age = currentTurn - snapshot.turn;
    const row = createEl(
      'div',
      `${snapshot.targetCivName}: ${snapshot.unitCount} unit${snapshot.unitCount === 1 ? '' : 's'} spotted (turn ${snapshot.turn}, ${age === 0 ? 'this turn' : `${age} turn${age === 1 ? '' : 's'} ago`})`,
    );
    row.dataset.signalsTarget = snapshot.targetCivId;
    row.style.cssText = 'font-size:11px;opacity:0.8;padding:4px 0;';
    block.appendChild(row);
  }

  parent.appendChild(block);
}

// UX review finding: the espionage panel already had 8 top-level sections before this
// fix; appending 4 more independent top-level sections (5 counting Signals Intelligence)
// would mean 12 stacked sections, most showing an empty placeholder in the common
// early-game case -- real scroll fatigue on a mobile-first panel. Groups every intel
// snapshot type under one coherent parent section instead (this is what fully commits
// to "expand Signals Intelligence into a general Intelligence Reports section" rather
// than leaving it as a sibling). Each sub-block keeps its own `data-section` for DOM
// testability -- findAll() recurses through children regardless of nesting depth, so
// existing signals-intelligence tests are unaffected by the move. The append* helpers
// already accept any HTMLElement as their parent, so this only changes what gets passed
// in -- no change to how any individual sub-block is built or styled.
export function appendIntelligenceReportsGroup(panel: HTMLElement, data: EspionagePanelData): void {
  const group = createEl('section');
  group.dataset.section = 'intelligence-reports';
  group.style.cssText = 'display:flex;flex-direction:column;gap:10px;padding:10px 0;border-top:1px solid rgba(255,255,255,0.08);';
  appendSectionHeader(
    group,
    'Intelligence Reports',
    'Everything your spies have learned about rivals, grouped by source. Snapshots only — they age fast and do not track live enemy state.',
  );

  appendSignalsIntelligence(group, data.signalsIntelligence, data.currentTurn);
  appendTroopReports(group, data.troopReports, data.currentTurn);
  appendIntelReports(group, data.intelReports, data.currentTurn);
  appendResourceReports(group, data.resourceReports, data.currentTurn);
  appendDiplomacyReports(group, data.diplomacyReports, data.currentTurn);

  panel.appendChild(group);
}

function formatAge(currentTurn: number, reportTurn: number): string {
  const age = currentTurn - reportTurn;
  return age === 0 ? 'this turn' : `${age} turn${age === 1 ? '' : 's'} ago`;
}

// Post-#442 audit fix: monitor_troops was computing nearbyUnits (city-radius troop
// observation) and discarding it — same dead-computed-data bug signals_intercept fixed
// for the empire-wide case above, now fixed for the city-scoped case.
function appendTroopReports(
  parent: HTMLElement,
  reports: EspionagePanelData['troopReports'],
  currentTurn: number,
): void {
  const block = createEl('section');
  block.dataset.section = 'troop-reports';
  appendSectionHeader(block, 'Troop Reports', 'Latest observed enemy unit counts near watched cities. Ages fast.');

  if (reports.length === 0) {
    const empty = createEl('div', 'No troop reports gathered yet.');
    empty.style.cssText = 'font-size:11px;opacity:0.55;';
    block.appendChild(empty);
    parent.appendChild(block);
    return;
  }

  for (const report of [...reports].sort((a, b) => b.turn - a.turn)) {
    const row = createEl(
      'div',
      `${report.cityName} (${report.targetCivName}): ${report.unitCount} unit${report.unitCount === 1 ? '' : 's'} observed (turn ${report.turn}, ${formatAge(currentTurn, report.turn)})`,
    );
    row.dataset.troopReportCity = report.cityId;
    row.style.cssText = 'font-size:11px;opacity:0.8;padding:4px 0;';
    block.appendChild(row);
  }

  parent.appendChild(block);
}

function appendIntelReports(
  parent: HTMLElement,
  reports: EspionagePanelData['intelReports'],
  currentTurn: number,
): void {
  const block = createEl('section');
  block.dataset.section = 'intel-reports';
  appendSectionHeader(block, 'Civ Intelligence', 'Latest tech, treasury, and treaty snapshots gathered on rival civilizations.');

  if (reports.length === 0) {
    const empty = createEl('div', 'No civ intelligence gathered yet.');
    empty.style.cssText = 'font-size:11px;opacity:0.55;';
    block.appendChild(empty);
    parent.appendChild(block);
    return;
  }

  for (const report of [...reports].sort((a, b) => b.turn - a.turn)) {
    const researchLabel = report.currentResearch ?? 'nothing';
    const row = createEl(
      'div',
      `${report.targetCivName}: ${report.completedTechCount} techs completed, researching ${researchLabel}, ~${report.treasury}🪙 treasury, ${report.treatyCount} active treat${report.treatyCount === 1 ? 'y' : 'ies'} (turn ${report.turn}, ${formatAge(currentTurn, report.turn)})`,
    );
    row.dataset.intelReportTarget = report.targetCivId;
    row.style.cssText = 'font-size:11px;opacity:0.8;padding:4px 0;';
    block.appendChild(row);
  }

  parent.appendChild(block);
}

function appendResourceReports(
  parent: HTMLElement,
  reports: EspionagePanelData['resourceReports'],
  currentTurn: number,
): void {
  const block = createEl('section');
  block.dataset.section = 'resource-reports';
  appendSectionHeader(block, 'Resource Intelligence', 'Latest strategic resources identified in watched cities\' territory.');

  if (reports.length === 0) {
    const empty = createEl('div', 'No resource intelligence gathered yet.');
    empty.style.cssText = 'font-size:11px;opacity:0.55;';
    block.appendChild(empty);
    parent.appendChild(block);
    return;
  }

  for (const report of [...reports].sort((a, b) => b.turn - a.turn)) {
    const resourceLabel = report.resources.length > 0 ? report.resources.join(', ') : 'none found';
    const row = createEl(
      'div',
      `${report.cityName} (${report.targetCivName}): ${resourceLabel} (turn ${report.turn}, ${formatAge(currentTurn, report.turn)})`,
    );
    row.dataset.resourceReportCity = report.cityId;
    row.style.cssText = 'font-size:11px;opacity:0.8;padding:4px 0;';
    block.appendChild(row);
  }

  parent.appendChild(block);
}

function appendDiplomacyReports(
  parent: HTMLElement,
  reports: EspionagePanelData['diplomacyReports'],
  currentTurn: number,
): void {
  const block = createEl('section');
  block.dataset.section = 'diplomacy-reports';
  appendSectionHeader(block, 'Diplomatic Intelligence', 'Latest known relationships and trade partners for watched civilizations.');

  if (reports.length === 0) {
    const empty = createEl('div', 'No diplomatic intelligence gathered yet.');
    empty.style.cssText = 'font-size:11px;opacity:0.55;';
    block.appendChild(empty);
    parent.appendChild(block);
    return;
  }

  for (const report of [...reports].sort((a, b) => b.turn - a.turn)) {
    const relLabel = report.relationships.length > 0
      ? report.relationships.map(r => `${r.civName} ${r.value >= 0 ? '+' : ''}${r.value}`).join(', ')
      : 'no known relationships';
    const tradeLabel = report.tradePartnerNames.length > 0 ? report.tradePartnerNames.join(', ') : 'none';
    const row = createEl(
      'div',
      `${report.targetCivName}: relations — ${relLabel}; trade partners — ${tradeLabel} (turn ${report.turn}, ${formatAge(currentTurn, report.turn)})`,
    );
    row.dataset.diplomacyReportTarget = report.targetCivId;
    row.style.cssText = 'font-size:11px;opacity:0.8;padding:4px 0;';
    block.appendChild(row);
  }

  parent.appendChild(block);
}

function formatIntelItem(item: InterrogationIntel): string {
  switch (item.type) {
    case 'spy_identity': return `Enemy spy ${item.data.spyName as string} is currently ${item.data.status as string}${item.data.location ? ` in ${item.data.location as string}` : ''}`;
    case 'city_location': return `Revealed city ${item.data.cityName as string} at position ${JSON.stringify(item.data.position)}`;
    case 'production_queue': return `${item.data.cityName as string} is producing: ${(item.data.queue as string[]).join(', ')}`;
    case 'wonder_in_progress': return `${item.data.cityId as string} is building wonder ${item.data.wonderId as string}`;
    case 'map_area': return `Received map data for ${(item.data.tiles as unknown[]).length} tiles (may be outdated)`;
    case 'tech_hint': return `Research hint: ${item.data.techId as string} (+5% progress)`;
    default: return 'Unknown intel';
  }
}

function showIntelModal(intel: readonly InterrogationIntel[]): void {
  const existing = document.getElementById('intel-modal');
  if (existing) existing.remove();

  const modal = createEl('div');
  modal.id = 'intel-modal';
  modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.7);display:flex;align-items:center;justify-content:center;z-index:1000;';

  const inner = createEl('div');
  inner.style.cssText = 'background:#1a1e2e;border-radius:12px;padding:20px;max-width:400px;width:90%;display:flex;flex-direction:column;gap:10px;color:#f5f7fb;';

  const title = createEl('h3', 'Extracted Intel');
  title.style.cssText = 'margin:0;font-size:14px;color:#e8c170;';
  inner.appendChild(title);

  if (intel.length === 0) {
    inner.appendChild(createEl('p', 'No intel extracted yet.'));
  } else {
    for (const item of intel) {
      const p = createEl('p', formatIntelItem(item));
      p.style.cssText = 'margin:0;font-size:12px;opacity:0.85;';
      inner.appendChild(p);
    }
  }

  const closeBtn = createEl('button', 'Close');
  closeBtn.style.cssText = 'padding:8px 14px;border-radius:8px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);color:#f5f7fb;cursor:pointer;';
  closeBtn.addEventListener('click', () => modal.remove());
  inner.appendChild(closeBtn);

  modal.appendChild(inner);
  document.body.appendChild(modal);
}

export function appendInterrogationProgress(parent: HTMLElement, state: GameState): void {
  const captorEsp = state.espionage?.[state.currentPlayer];
  const records = Object.values(captorEsp?.activeInterrogations ?? {});
  if (records.length === 0) return;

  const section = createEl('section');
  section.dataset.section = 'interrogations';
  appendSectionHeader(section, 'Active Interrogations', 'Captured spies being questioned for intel.');

  for (const record of records) {
    const div = createEl('div');
    div.style.cssText = 'padding:8px;border-radius:8px;background:rgba(255,255,255,0.06);display:flex;flex-direction:column;gap:6px;font-size:11px;';

    const spyName = state.espionage?.[record.spyOwner]?.spies[record.spyId]?.name ?? record.spyId;
    const ownerName = state.civilizations[record.spyOwner]?.name ?? record.spyOwner;
    const summary = document.createTextNode(
      `Interrogating: ${spyName} (owner: ${ownerName}) — ${record.turnsRemaining} turns remaining | Intel: ${record.extractedIntel.length} items`,
    );
    div.appendChild(summary);

    if (record.extractedIntel.length > 0) {
      const btn = createEl('button', 'View Intel');
      btn.style.cssText = 'padding:5px 10px;border-radius:6px;background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.16);color:#9dd1ff;font-size:11px;cursor:pointer;';
      btn.addEventListener('click', () => showIntelModal(record.extractedIntel));
      div.appendChild(btn);
    }

    section.appendChild(div);
  }

  parent.appendChild(section);
}

