// @vitest-environment jsdom
import { owned } from '../../helpers/owned-state';
import { describe, it, expect, vi } from 'vitest';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
import { projectDominationProgressForViewer } from '@/systems/domination-presentation';
import {
  projectLegacyVictoryHubForViewer,
  projectLegacyVictoryOutcome,
} from '@/systems/legacy-victory-presentation';
import { createVictoryProgressPanel } from '@/adapters/ui/victory-progress-panel';
import { showVictoryPanel } from '@/adapters/ui/victory-panel';
import { routeLegacyStageReached } from '@/application/notification-routes/world-routes';

describe('Unified 5-Path Goals Hub & Viewer Safety (#1125)', () => {
  it('renders all 5 victory paths and dispatches action callbacks on click', () => {
    const state = createNewGame('rome', 'hub-ui-test', 'small');
    const viewerId = state.currentPlayer;
    const domModel = projectDominationProgressForViewer(state, viewerId);
    const legacyHub = projectLegacyVictoryHubForViewer(state, viewerId);

    const onClose = vi.fn();
    const onOpenDiplomacy = vi.fn();
    const onOpenCity = vi.fn();
    const onOpenEspionage = vi.fn();
    const onOpenTech = vi.fn();
    const onOpenLegacyRoute = vi.fn();

    const panel = createVictoryProgressPanel(
      domModel,
      { onClose, onOpenDiplomacy, onOpenCity, onOpenEspionage, onOpenTech, onOpenLegacyRoute },
      undefined,
      legacyHub,
    );

    expect(panel.textContent).toContain('Victory Goals');
    expect(panel.textContent).toContain('Golden Trade Empire');
    expect(panel.textContent).toContain('Age of Wonders');
    expect(panel.textContent).toContain('World Accord');
    expect(panel.textContent).toContain('Science — Interstellar Colony');
    expect(panel.textContent).toContain('Domination');

    const econBtn = panel.querySelector<HTMLButtonElement>('[data-legacy-action="economic"]');
    const cultBtn = panel.querySelector<HTMLButtonElement>('[data-legacy-action="cultural"]');
    expect(econBtn).toBeTruthy();
    expect(cultBtn).toBeTruthy();

    econBtn!.click();
    expect(onOpenLegacyRoute).toHaveBeenCalledWith('diplomacy');
    cultBtn!.click();
    expect(onOpenLegacyRoute).toHaveBeenCalledWith('wonders');
  });

  it('redacts unmet Stage-2 rivals in both Goals Hub and notifications (hot-seat differential safety)', () => {
    const state = createHotSeatGame({
      playerCount: 2,
      mapSize: 'small',
      players: [
        { name: 'Alice', slotId: 'player-1', civType: 'rome', isHuman: true },
        { name: 'Bob', slotId: 'player-2', civType: 'egypt', isHuman: true },
        { name: 'AI Rival', slotId: 'ai-1', civType: 'greece', isHuman: false },
      ],
    }, 'hotseat-legacy-privacy');

    // Only player-1 has met ai-1; player-2 has NOT met ai-1.
    owned(state.civilizations, 'player-1').knownCivilizations = ['ai-1'];
    owned(state.civilizations, 'player-2').knownCivilizations = [];
    owned(state.civilizations, 'ai-1').knownCivilizations = ['player-1'];
    state.legacyVictory = {
      milestonesByCiv: {
        'ai-1': { economic: { highestStage: 2, stage1Turn: 20, stage2Turn: 45 } },
      },
    };

    const hubP1 = projectLegacyVictoryHubForViewer(state, 'player-1');
    const hubP2 = projectLegacyVictoryHubForViewer(state, 'player-2');

    const econP1 = hubP1.legacyPaths.find(p => p.pathId === 'economic')!;
    const econP2 = hubP2.legacyPaths.find(p => p.pathId === 'economic')!;

    expect(econP1.knownRivalContenders).toHaveLength(1);
    expect(econP1.knownRivalContenders[0]!.civId).toBe('ai-1');
    expect(econP2.knownRivalContenders).toHaveLength(0);

    // Notification routing: ai-1 gets its own celebration, player-1 gets warning, player-2 gets NOTHING.
    const delivered: Array<{ civId: string; message: string; type: string }> = [];
    routeLegacyStageReached(
      state,
      { civId: 'ai-1', pathId: 'economic', stage: 2, turn: 45 },
      (civId, message, type) => delivered.push({ civId, message, type }),
    );
    expect(delivered.some(d => d.civId === 'ai-1' && d.type === 'success')).toBe(true);
    expect(delivered.some(d => d.civId === 'player-1' && d.type === 'warning')).toBe(true);
    expect(delivered.some(d => d.civId === 'player-2')).toBe(false);
  });

  it('renders themed Victory Panel for Legacy solo and hot-seat Shared Co-Victory', () => {
    const state = createHotSeatGame({
      playerCount: 2,
      mapSize: 'small',
      players: [
        { name: 'Parent', slotId: 'player-1', civType: 'rome', isHuman: true },
        { name: 'Kid', slotId: 'player-2', civType: 'egypt', isHuman: true },
        { name: 'Rival', slotId: 'ai-1', civType: 'greece', isHuman: false },
      ],
    }, 'hotseat-legacy-covin');
    state.gameOver = true;
    state.winner = 'player-1';
    state.winners = ['player-1', 'player-2'];
    state.gameOverReason = 'cultural';

    const outcome = projectLegacyVictoryOutcome(state, null);
    expect(outcome.sharedResult).toBe(true);
    expect(outcome.victoryType).toBe('Shared Age of Wonders Victory');
    expect(outcome.standings).toEqual(['Parent: Co-Winner', 'Kid: Co-Winner']);

    const container = document.createElement('div');
    showVictoryPanel(container, {
      winnerName: outcome.winnerName,
      victoryType: outcome.victoryType,
      outcome: outcome.outcome,
      reason: 'cultural',
      sharedResult: outcome.sharedResult,
      summary: outcome.summary,
      standings: outcome.standings,
      turn: 120,
      onNewGame: vi.fn(),
    });
    expect(container.textContent).toContain('🏛️');
    expect(container.textContent).toContain('Shared Age of Wonders Victory');
    expect(container.textContent).toContain('Parent: Co-Winner');
    expect(container.textContent).toContain('Kid: Co-Winner');
  });
});
