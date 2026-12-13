import type { GameOverReason } from '@/core/types';
import { markModal } from '@/ui/modal-contract';
import { createGameButton } from '@/ui/ui-kit';

export interface VictoryPanelOptions {
  winnerName: string;
  victoryType: string;
  outcome?: 'victory' | 'defeat';
  reason?: GameOverReason;
  /** A hot-seat conclusion is public, but must not disclose a private winner. */
  sharedResult?: boolean;
  /** Already recipient-safe explanation from the outcome projection. */
  summary?: string;
  /** Configured human standings for a shared hot-seat result. */
  standings?: string[];
  turn: number;
  onNewGame: () => void;
}

export function showVictoryPanel(container: HTMLElement, options: VictoryPanelOptions): void {
  container.querySelector('#victory-panel')?.remove();

  const overlay = document.createElement('div');
  overlay.id = 'victory-panel';
  overlay.style.cssText = [
    'position:absolute;top:0;left:0;right:0;bottom:0;',
    'background:rgba(10,10,30,0.97);z-index:100;',
    'display:flex;flex-direction:column;align-items:center;',
    'justify-content:center;padding:32px;text-align:center;',
  ].join('');

  const trophy = document.createElement('div');
  const isSharedResult = options.sharedResult === true;
  const isDefeat = !isSharedResult && options.outcome === 'defeat';
  const reasonIcon = options.reason === 'economic'
    ? '🪙'
    : options.reason === 'cultural'
      ? '🏛️'
      : options.reason === 'diplomatic'
        ? '🕊️'
        : options.reason === 'science'
          ? '🚀'
          : '🏆';
  trophy.textContent = isDefeat ? '⚔️' : reasonIcon;
  trophy.style.cssText = 'font-size:64px;margin-bottom:16px;';

  const title = document.createElement('h1');
  title.id = 'victory-panel-title';
  title.textContent = isSharedResult ? 'Campaign Finished' : isDefeat ? 'Defeat' : 'Victory!';
  title.style.cssText = 'font-size:32px;color:#e8c170;margin:0 0 8px;';
  overlay.setAttribute('aria-labelledby', title.id);

  const type = document.createElement('h2');
  type.style.cssText = 'font-size:18px;color:#aaa;margin:0 0 24px;';
  type.textContent = options.victoryType;

  const winner = document.createElement('p');
  winner.style.cssText = 'font-size:22px;color:white;margin:0 0 8px;';
  winner.textContent = isSharedResult
    ? options.summary ? options.winnerName : ''
    : options.reason === 'all-humans-eliminated'
    ? 'No human civilizations remain.'
    : options.winnerName;

  const rule = document.createElement('p');
  rule.style.cssText = 'font-size:14px;color:#ccc;margin:0 0 12px;max-width:420px;line-height:1.5;';
  rule.textContent = options.reason === 'science'
    ? 'A Science Victory is won by completing humanity\'s first interstellar colony mission before any rival.'
    : options.reason === 'economic'
      ? 'A Golden Trade Empire Victory is won by linking the world in active trade while sustaining unmatched commercial wealth.'
      : options.reason === 'cultural'
        ? 'An Age of Wonders Victory is won by constructing enduring Legendary Wonders across eras while leading a thriving, open civilization.'
        : options.reason === 'diplomatic'
          ? 'A World Accord Victory is won by uniting major empires and minor kingdoms in lasting, trustworthy peace.'
          : options.reason === 'all-humans-eliminated'
            ? 'The campaign ends when every human-controlled empire has been eliminated.'
            : 'Domination means becoming the last independent empire: defeat other empires or make them your vassals.';

  const summary = document.createElement('p');
  summary.style.cssText = 'font-size:16px;color:white;margin:0 0 12px;max-width:420px;line-height:1.5;';
  summary.textContent = options.summary ?? '';

  const standings = document.createElement('ul');
  standings.style.cssText = 'list-style:none;padding:0;margin:0 0 16px;color:#ddd;font-size:15px;line-height:1.5;';
  for (const standing of options.standings ?? []) {
    const row = document.createElement('li');
    row.textContent = standing;
    standings.appendChild(row);
  }

  const turnLine = document.createElement('p');
  turnLine.style.cssText = 'font-size:14px;color:#aaa;margin:0 0 32px;';
  turnLine.textContent = `Turn ${options.turn}`;

  const btn = createGameButton('New Game', 'primary');
  btn.id = 'victory-new-game-btn';
  btn.type = 'button';
  btn.style.padding = '14px 40px';
  btn.addEventListener('click', options.onNewGame);

  overlay.appendChild(trophy);
  overlay.appendChild(title);
  overlay.appendChild(type);
  overlay.appendChild(winner);
  overlay.appendChild(rule);
  overlay.appendChild(summary);
  overlay.appendChild(standings);
  overlay.appendChild(turnLine);
  overlay.appendChild(btn);
  markModal(overlay, { initialFocus: btn });

  container.appendChild(overlay);
}
