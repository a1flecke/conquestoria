import type { GameState, HexCoord } from '@/core/types';
import { TERRITORY_PRESSURE_BALANCE } from '@/domain/cities';
import { buildPlayerView, getPlayerViewTile, type PlayerView } from '@/engine/views';
import { hexKey, wrapHexCoord } from '@/kernel/hex-utils';
import { entryOf } from '@/kernel/record-entry';
import { buildPlayerTileInspectionLines } from '@/application/view-models/player-tile-summary';
import { getCompletedLegendaryLandmarksForCity } from '@/application/view-models/wonders/legendary-wonder-landmark-presentation';
import { renderTerritoryFrontierInfo } from '@/adapters/ui/territory-frontier-info';
import { createGameButton } from '@/adapters/ui/ui-kit';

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

export function createTerritoryInspectionPanel(
  state: GameState,
  coord: HexCoord,
  viewerId: string,
  onClose?: () => void,
  playerView?: PlayerView,
): HTMLElement {
  const view = playerView && playerView.viewerId === viewerId ? playerView : buildPlayerView(state, viewerId);
  const tileView = getPlayerViewTile(view, coord);
  const visibility = view.viewerExists ? tileView.visibility : 'unexplored';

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

  if (!view.viewerExists || tileView.visibility === 'unexplored') {
    const hidden = document.createElement('p');
    hidden.style.cssText = 'margin:0;color:rgba(244,241,232,0.75);font-size:13px;';
    hidden.textContent = 'Unexplored territory';
    panel.appendChild(hidden);
    return panel;
  }

  const lines = buildPlayerTileInspectionLines(view, coord);
  for (const line of lines) {
    if (line.label === 'Known rival legendary landmark') continue;
    addLine(panel, line.label, line.value);
  }

  const rivalLandmarkLine = lines.find(line => line.label === 'Known rival legendary landmark');

  if (tileView.visibility === 'fog') {
    if (rivalLandmarkLine) {
      addLine(panel, rivalLandmarkLine.label, rivalLandmarkLine.value);
    }

    const fogNotice = document.createElement('p');
    fogNotice.style.cssText = 'margin:12px 0 0;color:rgba(244,241,232,0.7);font-size:13px;line-height:1.35;';
    fogNotice.textContent = tileView.trusted && tileView.observation
      ? 'Last seen information only. Current border pressure is unknown.'
      : 'Last seen information only — tile details unavailable. Current border pressure is unknown.';
    panel.appendChild(fogNotice);
    return panel;
  }

  if (tileView.cityId) {
    const completedInCity = getCompletedLegendaryLandmarksForCity(state, viewerId, tileView.cityId).map(entry => entry.label);
    if (completedInCity.length > 0) {
      addLine(panel, 'Completed legendary wonders', completedInCity.join(', '));
    }
  }

  if (rivalLandmarkLine) {
    addLine(panel, rivalLandmarkLine.label, rivalLandmarkLine.value);
  }

  const canonical = view.map.wrapsHorizontally ? wrapHexCoord(coord, view.map.width) : coord;
  const frontier = entryOf(view.visibleFrontiers, hexKey(canonical));
  if (frontier) {
    addLine(panel, 'Held by', frontier.holderLabel);
    addLine(panel, 'Challenger', frontier.challengerLabel);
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
