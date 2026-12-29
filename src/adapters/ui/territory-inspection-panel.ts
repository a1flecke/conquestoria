import type { GameState, HexCoord } from '@/core/types';
import { getVisibility } from '@/domain/visibility';
import { hexKey } from '@/kernel/hex-utils';
import { getImprovementDisplayName, RESOURCE_DEFINITIONS } from '@/domain/resources';
import { TERRITORY_PRESSURE_BALANCE } from '@/domain/cities';
import { getWonderDefinition } from '@/domain/world';
import { getLegendaryWonderDefinition } from '@/domain/production';
import { getLegendaryWonderIntelForViewer } from '@/systems/legendary-wonder-intel';
import { getCompletedLegendaryLandmarksForCity } from '@/application/view-models/wonders/legendary-wonder-landmark-presentation';
import { getLegendaryWonderHostLocationIntelForViewer } from '@/systems/legendary-wonder-intel-presentation';
import { renderTerritoryFrontierInfo } from '@/adapters/ui/territory-frontier-info';
import { createGameButton } from '@/adapters/ui/ui-kit';

function titleCase(value: string): string {
  return value
    .replace(/_/g, ' ')
    .replace(/\b\w/g, char => char.toUpperCase());
}

function addLine(parent: HTMLElement, label: string, value: string): void {
  const line = document.createElement('div');
  line.dataset.territoryInspectionLine = label.toLowerCase().replace(/\s+/g, '-');
  line.style.cssText = 'display:flex;justify-content:space-between;gap:16px;padding:4px 0;font-size:13px;';

  const labelNode = document.createElement('span');
  labelNode.style.cssText = 'color:rgba(244,241,232,0.65);';
  labelNode.textContent = `${label}: `;

  const valueNode = document.createElement('span');
  valueNode.style.cssText = 'color:#f4f1e8;text-align:right;';
  valueNode.textContent = value;

  line.appendChild(labelNode);
  line.appendChild(valueNode);
  parent.appendChild(line);
}

function getKnownRivalLegendaryLandmarkLines(state: GameState, coord: HexCoord, viewerId: string): string[] {
  const key = hexKey(coord);
  const completedRivalKeys = new Set(
    getLegendaryWonderIntelForViewer(state, viewerId)
      .filter(entry => entry.kind === 'completed')
      .map(entry => `${entry.wonderId}:${entry.civId}`),
  );
  return getLegendaryWonderHostLocationIntelForViewer(state, viewerId)
    .filter(entry => completedRivalKeys.has(`${entry.wonderId}:${entry.civId}`))
    .filter(entry => hexKey(entry.coord) === key)
    .map(entry => {
      const definition = getLegendaryWonderDefinition(entry.wonderId);
      return `${definition?.name ?? entry.wonderId} in ${entry.cityName}`;
    });
}

export function createTerritoryInspectionPanel(
  state: GameState,
  coord: HexCoord,
  viewerId: string,
  onClose?: () => void,
): HTMLElement {
  const key = hexKey(coord);
  const tile = state.map.tiles[key];
  const viewer = state.civilizations[viewerId];
  const viewerTechs = new Set(viewer?.techState.completed ?? []);
  const visibility = viewer?.visibility
    ? getVisibility(viewer.visibility, coord)
    : 'unexplored';

  const panel = document.createElement('section');
  panel.id = 'territory-inspection-panel';
  panel.setAttribute('role', 'region');
  panel.setAttribute('aria-label', 'Territory inspection');
  panel.dataset.territoryInspection = visibility;
  panel.style.cssText = [
    'position:absolute',
    'left:16px',
    'bottom:16px',
    'z-index:45',
    'width:min(360px,calc(100vw - 32px))',
    'max-height:calc(100vh - 32px)',
    'overflow:auto',
    'background:rgba(23,27,33,0.96)',
    'border:1px solid rgba(232,193,112,0.35)',
    'border-radius:8px',
    'box-shadow:0 18px 46px rgba(0,0,0,0.38)',
    'color:#f4f1e8',
    'padding:14px',
  ].join(';');

  const header = document.createElement('div');
  header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:10px;';

  const title = document.createElement('h2');
  title.style.cssText = 'margin:0;font-size:16px;line-height:1.2;color:#e8c170;';
  title.textContent = `${visibility === 'fog' ? 'Last seen territory' : 'Territory'} · ${coord.q},${coord.r}`;
  header.appendChild(title);

  if (onClose) {
    type InspectionPanelState = 'active' | 'closed';
    let panelState: InspectionPanelState = 'active';
    const close = createGameButton('Close', 'ghost');
    close.dataset.action = 'close-territory-inspection';
    close.style.padding = '8px 12px';
    close.addEventListener('click', () => {
      if (panelState !== 'active') return;
      panelState = 'closed';
      onClose();
    });
    header.appendChild(close);
  }

  panel.appendChild(header);

  if (!tile || visibility === 'unexplored') {
    const hidden = document.createElement('p');
    hidden.style.cssText = 'margin:0;color:rgba(244,241,232,0.75);font-size:13px;';
    hidden.textContent = 'Unexplored territory';
    panel.appendChild(hidden);
    return panel;
  }

  addLine(panel, 'Terrain', titleCase(tile.terrain));
  addLine(panel, 'Elevation', titleCase(tile.elevation));
  const resDef = tile.resource
    ? RESOURCE_DEFINITIONS.find(r => r.id === tile.resource)
    : null;
  if (resDef && viewerTechs.has(resDef.tech)) {
    addLine(panel, 'Resource', `${resDef.name} (${resDef.type})`);

    // Acquisition status — only shown for tiles the viewer owns.
    // tile.owner !== viewerId covers foreign-owned (other civ) and unclaimed (null) tiles.
    const isForeignTile = tile.owner !== viewerId;
    if (!isForeignTile) {
      const tileKey = hexKey(coord);
      const viewerCiv = state.civilizations[viewerId];
      const isCityCenter = (viewerCiv?.cities ?? []).some(cityId => {
        const city = state.cities[cityId];
        return city && hexKey(city.position) === tileKey;
      });

      let statusText: string;
      if (isCityCenter) {
        statusText = '✓ Available — city tile, tech researched';
      } else {
        const reqImprov = resDef.requiredImprovement;
        const improvName = getImprovementDisplayName(reqImprov);

        if (tile.improvement === reqImprov && tile.improvementTurnsLeft === 0) {
          statusText = `✓ Available — ${improvName} built`;
        } else if (tile.improvement === reqImprov && tile.improvementTurnsLeft > 0) {
          statusText = `⏳ ${improvName} in progress (${tile.improvementTurnsLeft} turns)`;
        } else {
          statusText = `✗ Needs ${improvName} to harvest`;
        }
      }
      addLine(panel, 'Harvest', statusText);
    }
  }
  if (tile.improvement !== 'none') addLine(panel, 'Improvement', getImprovementDisplayName(tile.improvement));
  if (tile.hasRoad) addLine(panel, 'Road', 'Built');
  else if ((tile.roadTurnsLeft ?? 0) > 0) addLine(panel, 'Road', `In progress (${tile.roadTurnsLeft} turns)`);
  if (tile.wonder) addLine(panel, 'Wonder', getWonderDefinition(tile.wonder)?.name ?? tile.wonder);

  if (visibility === 'fog') {
    const knownRivalAtCoord = getKnownRivalLegendaryLandmarkLines(state, coord, viewerId);
    if (knownRivalAtCoord.length > 0) {
      addLine(panel, 'Known rival legendary landmark', knownRivalAtCoord.join(', '));
    }

    const fogNotice = document.createElement('p');
    fogNotice.style.cssText = 'margin:12px 0 0;color:rgba(244,241,232,0.7);font-size:13px;line-height:1.35;';
    fogNotice.textContent = 'Last seen information only. Current border pressure is unknown.';
    panel.appendChild(fogNotice);
    return panel;
  }

  const owner = tile.owner ? state.civilizations[tile.owner] : undefined;
  addLine(panel, 'Owner', owner?.name ?? tile.owner ?? 'Unclaimed');

  const cityAtCoord = Object.values(state.cities).find(candidate => hexKey(candidate.position) === key);
  const completedInCity = cityAtCoord
    ? getCompletedLegendaryLandmarksForCity(state, viewerId, cityAtCoord.id).map(entry => entry.label)
    : [];
  if (completedInCity.length > 0) {
    addLine(panel, 'Completed legendary wonders', completedInCity.join(', '));
  }

  const knownRivalAtCoord = getKnownRivalLegendaryLandmarkLines(state, coord, viewerId);
  if (knownRivalAtCoord.length > 0) {
    addLine(panel, 'Known rival legendary landmark', knownRivalAtCoord.join(', '));
  }

  const frontier = state.territoryFrontiers?.[key];
  if (frontier) {
    const holderCity = state.cities[frontier.holderCityId];
    const challengerCity = state.cities[frontier.challengerCityId];
    addLine(panel, 'Held by', holderCity?.name ?? state.civilizations[frontier.holderCivId]?.name ?? frontier.holderCivId);
    addLine(panel, 'Challenger', challengerCity?.name ?? state.civilizations[frontier.challengerCivId]?.name ?? frontier.challengerCivId);
    addLine(panel, 'Progress', `${frontier.progress}/${TERRITORY_PRESSURE_BALANCE.frontierFlipProgress}`);
    const pct = Math.min(100, Math.round((frontier.progress / TERRITORY_PRESSURE_BALANCE.frontierFlipProgress) * 100));
    const progressBar = document.createElement('div');
    progressBar.setAttribute('role', 'progressbar');
    progressBar.setAttribute('aria-label', 'Frontier flip progress');
    progressBar.setAttribute('aria-valuemin', '0');
    progressBar.setAttribute('aria-valuemax', String(TERRITORY_PRESSURE_BALANCE.frontierFlipProgress));
    progressBar.setAttribute('aria-valuenow', String(frontier.progress));
    progressBar.style.cssText = 'height:6px;border-radius:999px;background:rgba(255,255,255,0.12);overflow:hidden;margin:4px 0 8px;';
    const progressFill = document.createElement('div');
    progressFill.style.cssText = `height:100%;width:${pct}%;background:#e8c170;`;
    progressBar.appendChild(progressFill);
    panel.appendChild(progressBar);
    panel.appendChild(renderTerritoryFrontierInfo(frontier));
  }

  return panel;
}
