import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { calculateProjectedCityYields } from '@/domain/cities/city-output.queries';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { hexKey } from '@/kernel/hex-utils';
import { estimateTurnsToComplete } from '@/domain/production/build-pacing.queries';
import { enqueueResearch } from '@/domain/cities/research-queue.commands';
import { calculateCivResearchOutput } from '@/domain/economy/research-output.queries';
import { getEffectiveTechCost, getTechById } from '@/domain/research/tech.queries';
import { startResearch } from '@/domain/research/research.commands';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { createTechPanel, formatTechNodeEta } from '@/adapters/ui/tech-panel';
import { simTimeout } from '../helpers/sim-timeout';
import { owned } from '../helpers/owned-state';

describe('tech-panel', () => {
  it('shows the complete Dreadnought Construction unlock in the live tech inspector', () => {
    const state = createNewGame(undefined, 'dreadnought-tech-panel');
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['naval-armor', 'bessemer-steel'];
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'dreadnought-construction';

    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {}, onMoveQueuedResearch: () => {}, onRemoveQueuedResearch: () => {}, onClose: () => {},
    });

    expect(panel.querySelector('[data-tech-id="dreadnought-construction"]')).toBeTruthy();
    expect(panel.textContent).toContain('Battleship');
  });

  it('shows canonical role facts and current-player prerequisite status in the inspector', () => {
    const state = createNewGame(undefined, 'tech-role-inspector');
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['archery'];
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'archery';
    const archer = TRAINABLE_UNITS.find(unit => unit.type === 'archer')!;
    const original = archer.requiredTechs;
    archer.requiredTechs = ['bronze-working'];
    try {
      const panel = createTechPanel(document.body, state, {
        onQueueResearch: () => {}, onMoveQueuedResearch: () => {}, onRemoveQueuedResearch: () => {}, onClose: () => {},
      });
      expect(panel.textContent).toContain('Safe early ranged support that punishes slow frontline units.');
      expect(panel.textContent).toContain('Strong against frontline units');
      expect(panel.textContent).toContain('Bronze Working · Missing');
    } finally {
      archer.requiredTechs = original;
    }
  });

  it('treats the inspected unlock technology as complete in its unit role facts', () => {
    const state = createNewGame(undefined, 'tech-role-unlock-projection');
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['stone-weapons'];
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'archery';

    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {}, onMoveQueuedResearch: () => {}, onRemoveQueuedResearch: () => {}, onClose: () => {},
    });

    expect(panel.textContent).toContain('Archery · Complete');
    expect(panel.textContent).not.toContain('Archery · Missing');
  });

  it('recomputes role prerequisites for the current hot-seat player', () => {
    const state = createNewGame(undefined, 'tech-role-hot-seat');
    state.civilizations['player-2'] = {
      ...structuredClone(fixtureValue(state.civilizations.player)),
      id: 'player-2',
      isHuman: true,
      techState: { ...fixtureValue(state.civilizations.player).techState, completed: ['archery'], currentResearch: 'archery' },
    };
    owned(state.civilizations, 'player').techState = draftOf({
      ...fixtureValue(state.civilizations.player).techState,
      completed: ['archery', 'bronze-working'],
      currentResearch: 'archery',
    });
    const archer = TRAINABLE_UNITS.find(unit => unit.type === 'archer')!;
    const original = archer.requiredTechs;
    archer.requiredTechs = ['bronze-working'];
    try {
      state.currentPlayer = 'player-2';
      expect(createTechPanel(document.body, state, {
        onQueueResearch: () => {}, onMoveQueuedResearch: () => {}, onRemoveQueuedResearch: () => {}, onClose: () => {},
      }).textContent).toContain('Bronze Working · Missing');

      state.currentPlayer = 'player';
      expect(createTechPanel(document.body, state, {
        onQueueResearch: () => {}, onMoveQueuedResearch: () => {}, onRemoveQueuedResearch: () => {}, onClose: () => {},
      }).textContent).toContain('Bronze Working · Complete');
    } finally {
      archer.requiredTechs = original;
    }
  });

  it('explains an unlocked unit\'s remaining conjunctive technology in the inspector', () => {
    const state = createNewGame(undefined, 'tech-conjunctive-inspector');
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['stone-weapons'];
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'archery';
    const archer = TRAINABLE_UNITS.find(unit => unit.type === 'archer')!;
    const original = archer.requiredTechs;
    archer.requiredTechs = ['bronze-working'];
    try {
      const panel = createTechPanel(document.body, state, {
        onQueueResearch: () => {}, onMoveQueuedResearch: () => {}, onRemoveQueuedResearch: () => {}, onClose: () => {},
      });
      expect(panel.querySelector('[data-tech-id="archery"]')).toBeTruthy();
      expect(panel.textContent).toContain('Archer (requires Archery ✓ + Bronze Working)');
    } finally {
      archer.requiredTechs = original;
    }
  });

  it('groups techs by readable tracks and emphasizes current / next relevant research', () => {
    const state = createNewGame(undefined, 'tech-panel-test');
    const firstAvailable = fixtureValue(state.civilizations.player).techState.completed.length === 0
      ? 'stone-weapons'
      : fixtureValue(state.civilizations.player).techState.completed[0];
    owned(state.civilizations, 'player').techState = draftOf(startResearch(fixtureValue(state.civilizations.player).techState, fixtureValue(firstAvailable)));

    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    expect(panel.textContent).toContain('Research');
    const visibleTracks = new Set(Array.from(panel.querySelectorAll('[data-track]')).map(el => (el as HTMLElement).dataset.track));
    expect(visibleTracks.size).toBeGreaterThan(3);
    expect(panel.querySelector('[data-state="current"]')).toBeTruthy();
    expect(panel.querySelector('[data-state="available"]')).toBeTruthy();
  });

  it('remains usable without horizontal-strip scanning', () => {
    const state = createNewGame(undefined, 'tech-panel-grid');
    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    expect(panel.querySelector('[data-layout="tech-dependency-map"]')).toBeTruthy();
  });

  it('groups late-era nodes into readable sections instead of appending a confusing tail', () => {
    const state = createNewGame(undefined, 'tech-panel-late-era');
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('printing', 'diplomats', 'trade-routes', 'banking', 'astronomy', 'medicine');

    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    expect(panel.querySelector('[data-era="5"]')).toBeTruthy();
    expect(panel.textContent).toContain('Early Modern');
  });

  it('shows ETA language for the active research summary', () => {
    const state = createNewGame(undefined, 'tech-eta-test');
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';

    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    expect(panel.textContent).toContain('Turns remaining');
  });

  describe('research penalty explanation (#419)', () => {
    function canonicalTurns(state: ReturnType<typeof createNewGame>): number {
      const civ = state.civilizations[state.currentPlayer];
      const tech = getTechById('bronze-working')!;
      return estimateTurnsToComplete({
        cost: Math.max(0, getEffectiveTechCost(tech, fixtureValue(civ).techState.completed) - fixtureValue(civ).techState.researchProgress),
        outputPerTurn: Math.max(1, calculateCivResearchOutput(state, fixtureValue(civ).id).finalScience),
      });
    }

    function render(state: ReturnType<typeof createNewGame>) {
      return createTechPanel(document.body, state, {
        onQueueResearch: () => {},
        onMoveQueuedResearch: () => {},
        onRemoveQueuedResearch: () => {},
        onClose: () => {},
      });
    }

    it('explains an active penalty with its canonical percentage, remaining turns, and reduced ETA', () => {
      const state = makeBronzeWorkingPanelState('idle-science');
      const civ = owned(state.civilizations, 'player');
      civ.researchPenaltyTurns = 6;
      civ.researchPenaltyMultiplier = 0.2;

      const reducedTurns = canonicalTurns(state);
      const control = structuredClone(state);
      owned(control.civilizations, 'player').researchPenaltyTurns = 0;
      owned(control.civilizations, 'player').researchPenaltyMultiplier = 0;

      expect(reducedTurns).toBeGreaterThan(canonicalTurns(control));

      const panel = render(state);
      const notice = panel.querySelector('[data-role="research-penalty-notice"]');

      expect(notice?.textContent).toBe(
        'Temporary research setback: 20% slower for 6 more turns. Completion estimates include this setback.',
      );
      expect(panel.textContent).toContain(`Turns remaining: ${reducedTurns}`);
    });

    it('does not show a disruption explanation when no research penalty is active', () => {
      const state = makeBronzeWorkingPanelState('idle-science');

      const panel = render(state);

      expect(panel.querySelector('[data-role="research-penalty-notice"]')).toBeNull();
      expect(panel.textContent).not.toContain('Temporary research setback');
    });

    it('hides the explanation and restores the normal ETA when the penalty counter is zero', () => {
      const state = makeBronzeWorkingPanelState('idle-science');
      const civ = owned(state.civilizations, 'player');
      civ.researchPenaltyTurns = 0;
      civ.researchPenaltyMultiplier = 0.2;

      const panel = render(state);

      expect(panel.querySelector('[data-role="research-penalty-notice"]')).toBeNull();
      expect(panel.textContent).toContain(`Turns remaining: ${canonicalTurns(state)}`);
    });

    it('uses the state multiplier instead of hardcoding the misinformation campaign value', () => {
      const state = makeBronzeWorkingPanelState('idle-science');
      const civ = owned(state.civilizations, 'player');
      civ.researchPenaltyTurns = 4;

      for (const [multiplier, percent] of [[0.25, 25], [0.35, 35]] as const) {
        civ.researchPenaltyMultiplier = multiplier;
        const panel = render(state);

        expect(panel.querySelector('[data-role="research-penalty-notice"]')?.textContent).toContain(
          `${percent}% slower for 4 more turns`,
        );
        expect(panel.textContent).not.toContain('20% slower');
        panel.remove();
      }
    });

    it('shows only the current hot-seat player\'s research penalty', () => {
      const state = createNewGame(undefined, 'tech-panel-penalty-hot-seat', 'small');
      owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';
      state.civilizations['player-2'] = {
        ...structuredClone(fixtureValue(state.civilizations.player)),
        id: 'player-2',
        name: 'Bob',
        isHuman: true,
        techState: { ...fixtureValue(state.civilizations.player).techState, currentResearch: 'writing' },
        researchPenaltyTurns: 10,
        researchPenaltyMultiplier: 0.2,
      };

      state.currentPlayer = 'player';
      let panel = render(state);
      expect(panel.querySelector('[data-role="research-penalty-notice"]')).toBeNull();

      panel.remove();
      state.currentPlayer = 'player-2';
      panel = render(state);
      expect(panel.querySelector('[data-role="research-penalty-notice"]')?.textContent).toContain(
        '20% slower for 10 more turns',
      );
    });

    it('reopening after a state change shows the current penalty rather than stale values', () => {
      const state = makeBronzeWorkingPanelState('idle-science');
      const civ = owned(state.civilizations, 'player');
      civ.researchPenaltyTurns = 10;
      civ.researchPenaltyMultiplier = 0.2;

      let panel = render(state);
      expect(panel.querySelector('[data-role="research-penalty-notice"]')?.textContent).toContain(
        '20% slower for 10 more turns',
      );

      panel.remove();
      civ.researchPenaltyTurns = 3;
      civ.researchPenaltyMultiplier = 0.35;
      panel = render(state);

      expect(panel.querySelector('[data-role="research-penalty-notice"]')?.textContent).toContain(
        '35% slower for 3 more turns',
      );
      expect(panel.textContent).not.toContain('20% slower for 10 more turns');
    });

    it('does not mutate GameState while rendering', () => {
      const state = makeBronzeWorkingPanelState('idle-science');
      owned(state.civilizations, 'player').researchPenaltyTurns = 6;
      owned(state.civilizations, 'player').researchPenaltyMultiplier = 0.2;
      const before = structuredClone(state);

      render(state).remove();

      expect(state).toEqual(before);
    });
  });

  // 2.4 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('shows the research frontier only after every authored technology is completed', () => {
    const state = createNewGame(undefined, 'tech-frontier-test');
    owned(owned(state.civilizations, 'player'), 'techState').completed = TECH_TREE.map(tech => tech.id);

    const frontierPanel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    expect(frontierPanel.textContent).toContain('Research frontier reached — your campaign continues');

    frontierPanel.remove();
    owned(owned(state.civilizations, 'player'), 'techState').completed = [];
    const lockedPanel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });
    expect(lockedPanel.textContent).not.toContain('Research frontier reached');
  }, simTimeout(1_223));

  it('does not show ETA unknown for the current research node when pacing is known', () => {
    const state = createNewGame(undefined, 'tech-current-node-eta-test');
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'stone-weapons';
    owned(owned(state.civilizations, 'player'), 'techState').researchProgress = 4;

    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    const currentNode = panel.querySelector('[data-tech-id="stone-weapons"]');
    expect(currentNode?.textContent).toContain('turns');
    expect(currentNode?.textContent).not.toContain('ETA unknown');
  });

  it('keeps deep locked items out of the default view while keeping zoom affordances', () => {
    const state = createNewGame(undefined, 'tech-layer-test');
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('gathering', 'pottery', 'fire', 'writing');
    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    expect(panel.querySelector('[data-zoom="focus"]')).toBeTruthy();
    expect(panel.querySelector('[data-zoom="known"]')).toBeTruthy();
    expect(panel.querySelector('[data-zoom="all"]')).toBeTruthy();
    expect(panel.querySelector('[data-tech-id="banking"]')).toBeFalsy();
  });

  it('renders a dependency map with visible edges between visible techs', () => {
    const state = createNewGame(undefined, 'tech-dependency-map-test');
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';

    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    expect(panel.querySelector('[data-layout="tech-dependency-map"]')).toBeTruthy();
    expect(panel.querySelector('[data-role="tech-dependency-edges"]')).toBeTruthy();
    expect(panel.querySelector('[data-edge-from="fire"][data-edge-to="writing"]')).toBeTruthy();
  });

  // The single intentional full-catalog jsdom proof; the remaining semantics use compact system tests.
  // 2.9 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('renders every authored technology after selecting complete catalog', () => {
    const state = createNewGame(undefined, 'tech-zoom-count-test');
    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    const focusedCount = panel.querySelectorAll('[data-tech-id]').length;
    const known = panel.querySelector<HTMLButtonElement>('[data-zoom="known"]');
    const all = panel.querySelector<HTMLButtonElement>('[data-zoom="all"]');
    expect(known).toBeTruthy();
    expect(all).toBeTruthy();

    known!.click();
    const knownCount = document.body.querySelectorAll('#tech-panel [data-tech-id]').length;
    all!.click();

    expect(document.body.querySelectorAll('#tech-panel [data-tech-id]').length).toBe(TECH_TREE.length);
    expect(knownCount).toBeGreaterThanOrEqual(focusedCount);
    expect(focusedCount).toBeLessThan(TECH_TREE.length);
  }, simTimeout(1_467));

  it('focuses current research in the rendered tree', () => {
    const state = createNewGame(undefined, 'tech-render-focus-test');
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('fire');
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'writing';

    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    expect(panel.querySelector('[data-tech-id="writing"]')?.getAttribute('data-focused')).toBe('true');
    expect(panel.querySelector('[data-tech-id="nuclear-theory"]')).toBeFalsy();
  });

  it('shows prerequisite status in the selected-tech inspector', () => {
    const state = createNewGame(undefined, 'tech-inspector-test');
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';

    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    panel.querySelector<HTMLElement>('[data-tech-id="writing"]')?.click();

    const inspector = document.body.querySelector('[data-role="tech-detail"]');
    expect(inspector?.textContent).toContain('Writing');
    expect(inspector?.textContent).toContain('Fire');
    expect(inspector?.textContent).toContain('Researching');
  });

  it('uses meaningful zoom labels in compact map controls', () => {
    const state = createNewGame(undefined, 'tech-a11y-test');
    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    expect(panel.querySelector<HTMLButtonElement>('[data-zoom="focus"]')?.textContent).toContain('Focus');
    expect(panel.querySelector<HTMLButtonElement>('[data-zoom="known"]')?.textContent).toContain('Known tree');
    expect(panel.querySelector<HTMLButtonElement>('[data-zoom="all"]')?.textContent).toContain('All techs');
    expect(panel.querySelector('[data-role="tech-detail"]')).toBeTruthy();
  });

  it('renders research queue controls', () => {
    const state = createNewGame(undefined, 'tech-queue-test');
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';
    owned(owned(state.civilizations, 'player'), 'techState').researchQueue = ['writing', 'wheel'];

    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    expect(panel.textContent).toContain('Research Queue');
    expect(panel.querySelector('[data-queue-action="remove"]')).toBeTruthy();
    expect(panel.textContent).toContain('Starts in');
  });

  it('keeps the active-research progress bar clamped when carried overflow exceeds the tech cost (MR4, #917)', () => {
    const state = createNewGame(undefined, 'tech-panel-overflow-clamp');
    const civ = owned(state.civilizations, 'player');
    const writingCost = getEffectiveTechCost(getTechById('writing')!, fixtureValue(civ).techState.completed);
    fixtureValue(civ).techState = {
      ...fixtureValue(civ).techState,
      currentResearch: 'writing',
      // Transient carried-overflow state: progress sits above the tech's own
      // effective cost until the next processResearch call completes it.
      researchProgress: writingCost + 500,
      researchQueue: ['wheel'],
    };

    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    // `currentProgress` is clamped at source (tech-panel.ts), so every rendered
    // percentage width — not just the bar's own inline Math.min — stays <= 100.
    const barWidths = Array.from(panel.querySelectorAll<HTMLElement>('div'))
      .map(el => el.style.width)
      .filter(width => width.endsWith('%'))
      .map(width => Number.parseFloat(width));
    expect(barWidths.length).toBeGreaterThan(0);
    for (const width of barWidths) {
      expect(width).toBeLessThanOrEqual(100);
    }

    // No surface renders a > 100% figure for the transient over-cost state.
    expect(panel.textContent).not.toMatch(/\b[1-9]\d\d+%/);
    // It reads as about to complete, never "500 turns".
    expect(panel.textContent).toContain('Turns remaining: 1');
  });

  it('keeps queued ETAs visible after queue reorder and remove actions', () => {
    const state = createNewGame(undefined, 'tech-queue-eta-refresh-test');
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';
    owned(owned(state.civilizations, 'player'), 'techState').researchQueue = ['writing', 'wheel'];

    createTechPanel(document.body, state, {
      onQueueResearch: vi.fn(),
      onMoveQueuedResearch: (fromIndex, toIndex) => {
        const queue = [...fixtureValue(state.civilizations.player).techState.researchQueue];
        const [moved] = queue.splice(fromIndex, 1);
        if (moved) {
          queue.splice(toIndex, 0, moved);
        }
        owned(state.civilizations, 'player').techState = draftOf({
          ...fixtureValue(state.civilizations.player).techState,
          researchQueue: queue,
        });
      },
      onRemoveQueuedResearch: (index) => {
        owned(state.civilizations, 'player').techState = draftOf({
          ...fixtureValue(state.civilizations.player).techState,
          researchQueue: fixtureValue(state.civilizations.player).techState.researchQueue.filter((_, queueIndex) => queueIndex !== index),
        });
      },
      onClose: () => {},
    });

    document.body.querySelector<HTMLButtonElement>('[data-queue-action="down"][data-queue-index="0"]')?.click();
    document.body.querySelector<HTMLButtonElement>('[data-queue-action="remove"][data-queue-index="0"]')?.click();

    const panelAfter = document.body.querySelector('#tech-panel');
    const remainingQueuedNode = panelAfter?.querySelector('[data-tech-id="writing"]');
    expect(fixtureValue(state.civilizations.player).techState.researchQueue).toEqual(['writing']);
    expect(panelAfter?.textContent).toContain('Queue slot 1');
    expect(remainingQueuedNode?.textContent).toContain('turns');
    expect(remainingQueuedNode?.textContent).not.toContain('ETA unknown');
  });

  it('styles queue control buttons consistently (not browser default)', () => {
    const state = createNewGame(undefined, 'tech-btn-style-test');
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';
    owned(owned(state.civilizations, 'player'), 'techState').researchQueue = ['writing'];

    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    const removeBtn = panel.querySelector('[data-queue-action="remove"]') as HTMLButtonElement | null;
    expect(removeBtn).toBeTruthy();
    expect(removeBtn?.style.background).toBeTruthy();
    expect(removeBtn?.style.borderRadius).toBeTruthy();
  });

  it('refreshes the visible research state after queue interactions', () => {
    const state = createNewGame(undefined, 'tech-refresh-test');
    const panel = createTechPanel(document.body, state, {
      onQueueResearch: (techId) => {
        owned(state.civilizations, 'player').techState = draftOf(enqueueResearch(fixtureValue(state.civilizations.player).techState, techId));
      },
      onMoveQueuedResearch: (fromIndex, toIndex) => {
        const queue = [...fixtureValue(state.civilizations.player).techState.researchQueue];
        const [moved] = queue.splice(fromIndex, 1);
        if (moved) {
          queue.splice(toIndex, 0, moved);
        }
        owned(state.civilizations, 'player').techState = draftOf({
          ...fixtureValue(state.civilizations.player).techState,
          researchQueue: queue,
        });
      },
      onRemoveQueuedResearch: (index) => {
        owned(state.civilizations, 'player').techState = draftOf({
          ...fixtureValue(state.civilizations.player).techState,
          researchQueue: fixtureValue(state.civilizations.player).techState.researchQueue.filter((_, queueIndex) => queueIndex !== index),
        });
      },
      onClose: () => {},
    });

    (panel.querySelector('[data-tech-id="fire"]') as HTMLDivElement | null)?.click();

    expect(document.body.querySelector('#tech-panel')?.textContent).toContain('Researching: Fire');
  });

  it('clicking remove on a queued follow-up removes it from the rendered panel', () => {
    const state = createNewGame(undefined, 'tech-remove-test');
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';
    owned(owned(state.civilizations, 'player'), 'techState').researchQueue = ['writing', 'wheel'];

    createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: (index) => {
        owned(state.civilizations, 'player').techState = draftOf({
          ...fixtureValue(state.civilizations.player).techState,
          researchQueue: fixtureValue(state.civilizations.player).techState.researchQueue.filter((_, i) => i !== index),
        });
      },
      onClose: () => {},
    });

    // writing is at index 0, wheel at index 1 — remove writing (index 0)
    const removeBtn = document.body.querySelector<HTMLButtonElement>('[data-queue-action="remove"][data-queue-index="0"]');
    expect(removeBtn).toBeTruthy();
    removeBtn!.click();

    // Panel rerenders — writing should be gone, wheel remains as slot 1
    const panelAfter = document.body.querySelector('#tech-panel');
    expect(panelAfter?.textContent).not.toContain('Queue slot 2');
    expect(panelAfter?.textContent).toContain('Queue slot 1');
  });

  it('#915: re-renders the queue from the fresh state a handler returns (immutable commit)', () => {
    // panel-actions-controller routes queue edits through session.commit(), which
    // installs a BRAND-NEW GameState object and leaves the previous one untouched.
    // The panel's internal reopen must render from the state the handler returns,
    // not the reference it captured when first created.
    const original = createNewGame(undefined, 'tech-panel-915-immutable');
    owned(owned(original.civilizations, 'player'), 'techState').currentResearch = 'fire';
    owned(owned(original.civilizations, 'player'), 'techState').researchQueue = ['writing', 'wheel'];

    let live = original;

    createTechPanel(document.body, original, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: (index) => {
        live = {
          ...live,
          civilizations: {
            ...live.civilizations,
            player: {
              ...fixtureValue(live.civilizations.player),
              techState: {
                ...fixtureValue(live.civilizations.player).techState,
                researchQueue: fixtureValue(live.civilizations.player).techState.researchQueue.filter((_, i) => i !== index),
              },
            },
          },
        };
        return live;
      },
      onClose: () => {},
    });

    document.body.querySelector<HTMLButtonElement>('[data-queue-action="remove"][data-queue-index="0"]')!.click();

    // Immutable commit: the captured object is never mutated.
    expect(fixtureValue(original.civilizations.player).techState.researchQueue).toEqual(['writing', 'wheel']);
    // ...but the reopened panel must still reflect the removal.
    const panelAfter = document.body.querySelector('#tech-panel');
    expect(panelAfter?.querySelectorAll('[data-queue-action="remove"]').length).toBe(1);
    expect(panelAfter?.textContent).toContain('Queue slot 1');
    expect(panelAfter?.textContent).not.toContain('Queue slot 2');
  });

  it('clicking ↓ on a queued follow-up moves it down in the rendered panel', () => {
    const state = createNewGame(undefined, 'tech-move-down-test');
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';
    owned(owned(state.civilizations, 'player'), 'techState').researchQueue = ['writing', 'wheel'];

    createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: (from, to) => {
        const queue = [...fixtureValue(state.civilizations.player).techState.researchQueue];
        const [moved] = queue.splice(from, 1);
        if (moved) queue.splice(to, 0, moved);
        owned(state.civilizations, 'player').techState = draftOf({
          ...fixtureValue(state.civilizations.player).techState,
          researchQueue: queue,
        });
      },
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    // writing is index 0; press ↓ to move it after wheel
    const downBtn = document.body.querySelector<HTMLButtonElement>('[data-queue-action="down"][data-queue-index="0"]');
    expect(downBtn).toBeTruthy();
    expect(downBtn!.disabled).toBe(false);
    downBtn!.click();

    expect(fixtureValue(state.civilizations.player).techState.researchQueue).toEqual(['wheel', 'writing']);
  });

  it('does not allow reordering a queued tech before its prerequisite', () => {
    const state = createNewGame(undefined, 'tech-invalid-reorder-test');
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';
    owned(owned(state.civilizations, 'player'), 'techState').researchQueue = ['writing', 'mathematics'];

    createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: (from, to) => {
        const queue = [...fixtureValue(state.civilizations.player).techState.researchQueue];
        const [moved] = queue.splice(from, 1);
        if (moved) queue.splice(to, 0, moved);
        owned(state.civilizations, 'player').techState = draftOf({
          ...fixtureValue(state.civilizations.player).techState,
          researchQueue: queue,
        });
      },
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    const upBtn = document.body.querySelector<HTMLButtonElement>('[data-queue-action="up"][data-queue-index="1"]');
    expect(upBtn).toBeTruthy();
    expect(upBtn!.disabled).toBe(true);
  });

  it('↑ button on the first research queue item (index 0) is disabled', () => {
    const state = createNewGame(undefined, 'tech-up-disabled-test');
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';
    owned(owned(state.civilizations, 'player'), 'techState').researchQueue = ['writing', 'wheel'];

    createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    const upBtn = document.body.querySelector<HTMLButtonElement>('[data-queue-action="up"][data-queue-index="0"]');
    expect(upBtn).toBeTruthy();
    expect(upBtn!.disabled).toBe(true);
  });

  // --- Phase 2: era cap ---

  it('Phase 2: focus zoom shows no nodes beyond era 2 with a fresh tech state', () => {
    const state = createNewGame(undefined, 'tech-phase2-era-cap');
    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });
    const cards = Array.from(panel.querySelectorAll('[data-tech-id]')) as HTMLElement[];
    expect(cards.length).toBeGreaterThan(0);
    for (const card of cards) {
      expect(Number(card.dataset.era)).toBeLessThanOrEqual(2);
    }
  });

  it('Phase 2: completing an era-2 tech opens era-3 nodes in focus zoom', () => {
    const state = createNewGame(undefined, 'tech-phase2-era-unlock');
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['stone-weapons', 'bronze-working'];

    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });
    // fortification (era 3) requires bronze-working — should be visible after completing era-2 tech
    expect(panel.querySelector('[data-tech-id="fortification"]')).toBeTruthy();
    // No locked node with era > 3 should appear in focus zoom
    const cards = Array.from(panel.querySelectorAll('[data-tech-id]')) as HTMLElement[];
    for (const card of cards) {
      const era = Number(card.dataset.era);
      const techState = card.dataset.techState;
      if (techState === 'locked') {
        expect(era).toBeLessThanOrEqual(3);
      }
    }
  });

  // --- Phase 3: DAG layout ---

  it('Phase 3: all visible cards have style.left set and no two share the same (left, top)', () => {
    const state = createNewGame(undefined, 'tech-dag-unique-pos');
    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });
    const cards = Array.from(panel.querySelectorAll('[data-tech-id]')) as HTMLElement[];
    expect(cards.length).toBeGreaterThan(0);
    const positions = new Set<string>();
    for (const card of cards) {
      expect(card.style.left).toBeTruthy();
      expect(card.style.top).toBeTruthy();
      const key = `${card.style.left},${card.style.top}`;
      expect(positions.has(key)).toBe(false);
      positions.add(key);
    }
  });

  it('Phase 3: a tech with two prerequisites lands at depth = max(prereqDepths) + 1', () => {
    // engineering: prerequisites [mathematics(depth=2), wheel(depth=1)] → expected depth=3
    const state = createNewGame(undefined, 'tech-dag-depth');
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('wheel', 'mathematics');
    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });
    const engineeringCard = panel.querySelector<HTMLElement>('[data-tech-id="engineering"]');
    expect(engineeringCard).toBeTruthy();
    expect(Number(engineeringCard!.dataset.depth)).toBe(3);
  });

  it('Phase 3: mapWrap uses absolute-positioned cards, not flex-wrap', () => {
    const state = createNewGame(undefined, 'tech-dag-nowrap');
    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });
    const mapWrap = panel.querySelector<HTMLElement>('[data-layout="tech-dependency-map"]');
    expect(mapWrap).toBeTruthy();
    expect(mapWrap!.style.flexWrap).not.toBe('wrap');
    expect(mapWrap!.style.position).toBe('relative');
  });

  it('Phase 3: for every visible edge the prerequisite card left < successor card left', () => {
    const state = createNewGame(undefined, 'tech-dag-edge-order');
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';
    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });
    const edges = Array.from(panel.querySelectorAll('[data-edge-from][data-edge-to]')) as HTMLElement[];
    expect(edges.length).toBeGreaterThan(0);
    for (const edge of edges) {
      const fromId = (edge as HTMLElement).dataset.edgeFrom!;
      const toId = (edge as HTMLElement).dataset.edgeTo!;
      const fromCard = panel.querySelector<HTMLElement>(`[data-tech-id="${fromId}"]`);
      const toCard = panel.querySelector<HTMLElement>(`[data-tech-id="${toId}"]`);
      if (!fromCard || !toCard) continue;
      const fromDepth = Number(fromCard.dataset.depth);
      const toDepth = Number(toCard.dataset.depth);
      expect(fromDepth).toBeLessThan(toDepth);
    }
  });

  it('Phase 3: sidebar icon count equals the number of distinct tracks among visible cards', () => {
    const state = createNewGame(undefined, 'tech-dag-sidebar-tracks');
    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });
    const visibleTrackSet = new Set(
      Array.from(panel.querySelectorAll('[data-tech-id]'))
        .map(el => (el as HTMLElement).dataset.track)
        .filter(Boolean),
    );
    const sidebar = panel.querySelector('#tech-track-sidebar');
    expect(sidebar).toBeTruthy();
    const sidebarIcons = Array.from(sidebar!.querySelectorAll('div'));
    expect(sidebarIcons.length).toBe(visibleTrackSet.size);
  });

  it('↓ button on the last research queue item is disabled', () => {
    const state = createNewGame(undefined, 'tech-down-disabled-test');
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';
    owned(owned(state.civilizations, 'player'), 'techState').researchQueue = ['writing', 'wheel'];

    createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    // wheel is the last item (index 1) — its ↓ button must be disabled
    const downBtn = document.body.querySelector<HTMLButtonElement>('[data-queue-action="down"][data-queue-index="1"]');
    expect(downBtn).toBeTruthy();
    expect(downBtn!.disabled).toBe(true);
  });

  function makeBronzeWorkingPanelState(scienceInvestment: 'baseline' | 'idle-science' = 'baseline') {
    const state = createNewGame(undefined, 'tech-panel-bronze-working-eta', 'small');
    const player = owned(state.civilizations, 'player');
    const settlerId = player.units.find(unitId => state.units[unitId]?.type === 'settler');
    expect(settlerId).toBeDefined();

    const city = foundCity('player', fixtureValue(state.units[settlerId!]).position, state.map, state.idCounters);
    state.cities[city.id] = {
      ...city,
      productionQueue: [],
      idleProduction: scienceInvestment === 'idle-science' ? 'science' : null,
    };
    player.cities.push(city.id);
    for (const coord of city.ownedTiles) {
      const key = hexKey(coord);
      owned(state, 'map').tiles[key] = {
        ...draftOf(fixtureValue(state.map.tiles[key])),
        terrain: 'grassland',
        resource: null,
        improvement: 'none',
        improvementTurnsLeft: 0,
        hasRiver: false,
        wonder: null,
        owner: 'player',
      };
    }

    owned(player, 'techState').completed = ['stone-weapons'];
    owned(player, 'techState').currentResearch = 'bronze-working';
    owned(player, 'techState').researchProgress = 0;
    owned(player, 'techState').researchQueue = [];

    expect(calculateProjectedCityYields(state, city.id).science).toBe(
      scienceInvestment === 'idle-science' ? 2 : 1,
    );

    return state;
  }

  it('shows live Bronze Working ETA from current science instead of audit-profile math', () => {
    const state = makeBronzeWorkingPanelState();

    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    expect(panel.textContent).toContain('Researching: Bronze Working');
    expect(panel.textContent).toContain('Turns remaining: 85');
    expect(panel.querySelector('[data-tech-id="bronze-working"]')?.textContent).not.toContain('50 turns');
    expect(panel.querySelector('[data-tech-id="bronze-working"]')?.textContent).toContain('85 turns');
  });

  it('updates visible Bronze Working ETA when opening production is invested into science', () => {
    const state = makeBronzeWorkingPanelState('idle-science');

    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    expect(panel.textContent).toContain('Researching: Bronze Working');
    expect(panel.textContent).toContain('Turns remaining: 43');
    expect(panel.textContent).not.toContain('Turns remaining: 85');
    expect(panel.querySelector('[data-tech-id="bronze-working"]')?.textContent).toContain('43 turns');
  });

  // --- MR-A: formatTechNodeEta and createTechNode detail text ---

  describe('formatTechNodeEta', () => {
    function makeNode(
      state: 'completed' | 'current' | 'queued' | 'available' | 'next-layer' | 'locked',
      turnsToResearch: number | null,
    ) {
      return {
        tech: {
          id: 'stone-weapons', name: 'Stone Weapons', cost: 10,
          unlocks: [], prerequisites: [], track: 'military' as const, era: 1,
        },
        state,
        track: 'military' as const,
        era: 1,
        visibleByDefault: true,
        prerequisiteIds: [],
        satisfiedPrerequisiteIds: [],
        missingPrerequisiteIds: [],
        turnsToResearch,
        revealed: true,
        visibleInFocus: true,
        visibleInKnown: true,
      };
    }

    it('returns empty string for completed nodes', () => {
      expect(formatTechNodeEta(makeNode('completed', null))).toBe('');
    });

    it('returns turn count when turnsToResearch is set (regardless of state)', () => {
      expect(formatTechNodeEta(makeNode('current', 3))).toBe('3 turns');
    });

    it('returns "ETA locked" for locked nodes with no turnsToResearch', () => {
      expect(formatTechNodeEta(makeNode('locked', null))).toBe('ETA locked');
    });

    it('returns "ETA pending" for available nodes with no turnsToResearch', () => {
      expect(formatTechNodeEta(makeNode('available', null))).toBe('ETA pending');
    });
  });

  describe('createTechNode detail text', () => {
    it('completed node detail has no ETA text and no double-separator', () => {
      const state = createNewGame(undefined, 'tech-eta-completed');
      owned(owned(state.civilizations, 'player'), 'techState').completed.push('stone-weapons');

      const panel = createTechPanel(document.body, state, {
        onQueueResearch: () => {},
        onMoveQueuedResearch: () => {},
        onRemoveQueuedResearch: () => {},
        onClose: () => {},
      });

      const completedItem = panel.querySelector('[data-state="completed"]') as HTMLElement | null;
      if (!completedItem) throw new Error('fixture precondition failed: completedItem');
      const detailDiv = completedItem.querySelectorAll('div')[2] as HTMLElement | undefined;
      if (!detailDiv) throw new Error('fixture precondition failed: detailDiv');
      expect(detailDiv.textContent).toMatch(/Cost: \d+/);
      expect(detailDiv.textContent).not.toContain('ETA pending');
      expect(detailDiv.textContent).not.toContain(' ·  ·');
    });

    it('in-progress node detail contains turn count between separators', () => {
      const state = createNewGame(undefined, 'tech-eta-inprogress');
      owned(state.civilizations, 'player').techState = draftOf(startResearch(fixtureValue(state.civilizations.player).techState, 'stone-weapons'));

      const panel = createTechPanel(document.body, state, {
        onQueueResearch: () => {},
        onMoveQueuedResearch: () => {},
        onRemoveQueuedResearch: () => {},
        onClose: () => {},
      });

      const currentItem = panel.querySelector('[data-state="current"]') as HTMLElement | null;
      expect(currentItem).toBeTruthy();
      const detailDiv = currentItem!.querySelectorAll('div')[2] as HTMLElement | undefined;
      expect(detailDiv?.textContent).toMatch(/· \d+ turns ·/);
    });
  });
});

// #1604: the dependency layout looked a tech up with TECH_TREE.find once per technology (twice: the
// topological walk and the depth pass), and the era scan did it once per completed technology, so a render
// was catalogue x catalogue. This pins the shape, not a time: a full render may not scan the catalogue.
describe('tech panel catalogue lookups (#1604)', () => {
  // 2.2 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('does not run a full-catalogue scan per rendered technology', () => {
    const state = createNewGame(undefined, 'tech-panel-lookup-shape');
    owned(owned(state.civilizations, 'player'), 'techState').completed = TECH_TREE.map(tech => tech.id);
    const callbacks = {
      onQueueResearch: () => {}, onMoveQueuedResearch: () => {}, onRemoveQueuedResearch: () => {}, onClose: () => {},
    };
    const original = TECH_TREE.find;
    const originalUnitFind = TRAINABLE_UNITS.find;
    let scans = 0;
    let unitScans = 0;
    TECH_TREE.find = function patched(this: typeof TECH_TREE, ...args: Parameters<typeof original>) {
      scans++;
      return original.apply(this, args);
    } as typeof original;
    TRAINABLE_UNITS.find = function patchedUnits(this: typeof TRAINABLE_UNITS, ...args: Parameters<typeof originalUnitFind>) {
      unitScans++;
      return originalUnitFind.apply(this, args);
    } as typeof originalUnitFind;
    try {
      createTechPanel(document.body, state, callbacks).remove();
    } finally {
      TECH_TREE.find = original;
      TRAINABLE_UNITS.find = originalUnitFind;
    }
    // A genuine single lookup or two is fine; a per-tech scan would be at least TECH_TREE.length.
    expect(scans).toBeLessThan(TECH_TREE.length / 4);
    // The unlock hint is rendered per node, so a catalogue scan there would grow with node x catalogue.
    expect(unitScans).toBeLessThan(TRAINABLE_UNITS.length / 4);
  }, simTimeout(1_113));
});

describe('banked research overflow banner (#1942)', () => {
  it('displays banked overflow science when no tech is active', () => {
    const state = createNewGame(undefined, 'tech-panel-banked-overflow');
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = null;
    owned(owned(state.civilizations, 'player'), 'techState').researchProgress = 14;
    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });
    const banner = panel.querySelector('[data-role="banked-research-overflow"]');
    expect(banner?.textContent).toContain('+14 science');
    panel.remove();
  });
});

describe('Research panel search, zoom pressed state, and queue aria labels (#1932)', () => {
  it('filters visible technologies by name or unlock, shows match count, and supports clearing search', () => {
    const state = createNewGame(undefined, 'tech-panel-search-1932');
    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    const initialCount = panel.querySelectorAll('[data-tech-id]').length;
    expect(initialCount).toBeGreaterThan(3);

    const search = panel.querySelector<HTMLInputElement>('[data-tech-search="true"]')!;
    expect(search).not.toBeNull();

    search.value = 'bronze';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    const filteredIds = Array.from(panel.querySelectorAll<HTMLElement>('[data-tech-id]')).map(el => el.dataset.techId);
    expect(filteredIds).toContain('bronze-working');
    expect(filteredIds.length).toBeLessThan(initialCount);
    expect(panel.querySelector('[data-tech-search-count="true"]')?.textContent).toContain(String(filteredIds.length));

    search.value = 'zzznomatchzzz';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    expect(panel.querySelectorAll('[data-tech-id]')).toHaveLength(0);
    const clearBtn = panel.querySelector<HTMLButtonElement>('[data-clear-tech-search="true"]')!;
    expect(clearBtn).not.toBeNull();
    clearBtn.click();
    expect(search.value).toBe('');
    expect(panel.querySelectorAll('[data-tech-id]').length).toBe(initialCount);
    panel.remove();
  });

  // 2.5 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('sets aria-pressed on zoom buttons and descriptive aria-labels on queue reorder/remove buttons', () => {
    const state = createNewGame(undefined, 'tech-panel-a11y-1932');
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';
    owned(owned(state.civilizations, 'player'), 'techState').researchQueue = ['writing', 'wheel'];

    const panel = createTechPanel(document.body, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: () => {},
      onClose: () => {},
    });

    const focusBtn = panel.querySelector<HTMLButtonElement>('[data-zoom="focus"]')!;
    const allBtn = panel.querySelector<HTMLButtonElement>('[data-zoom="all"]')!;
    expect(focusBtn.getAttribute('aria-pressed')).toBe('true');
    expect(allBtn.getAttribute('aria-pressed')).toBe('false');
    allBtn.click();
    expect(panel.querySelector('[data-zoom="all"]')?.getAttribute('aria-pressed')).toBe('true');

    const upBtn = panel.querySelector<HTMLButtonElement>('[data-queue-action="up"][data-queue-index="1"]')!;
    const downBtn = panel.querySelector<HTMLButtonElement>('[data-queue-action="down"][data-queue-index="0"]')!;
    const removeBtn = panel.querySelector<HTMLButtonElement>('[data-queue-action="remove"][data-queue-index="0"]')!;
    expect(upBtn.getAttribute('aria-label')).toContain('earlier');
    expect(downBtn.getAttribute('aria-label')).toContain('later');
    expect(removeBtn.getAttribute('aria-label')).toContain('Remove');
    panel.remove();
  }, simTimeout(1_245));

  it('cancels a pending geometry requestAnimationFrame when re-rendering or closing', () => {
    const state = createNewGame(undefined, 'tech-panel-raf-cancel');
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(cb => {
      const id = nextId++;
      rafCallbacks.set(id, cb);
      return id;
    });
    const cafSpy = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(id => {
      rafCallbacks.delete(id);
    });
    try {
      const panel = createTechPanel(document.body, state, {
        onQueueResearch: () => {},
        onMoveQueuedResearch: () => {},
        onRemoveQueuedResearch: () => {},
        onClose: () => {},
      });
      expect(rafSpy).toHaveBeenCalledTimes(1);

      // Re-rendering via zoom button must cancel the first pending RAF before scheduling the second.
      panel.querySelector<HTMLButtonElement>('[data-zoom="all"]')!.click();
      expect(cafSpy).toHaveBeenCalledWith(1);
      expect(rafSpy).toHaveBeenCalledTimes(2);

      // Closing the panel must cancel the second pending RAF.
      panel.querySelector<HTMLButtonElement>('#tech-close')!.click();
      expect(cafSpy).toHaveBeenCalledWith(2);
      expect(rafCallbacks.size).toBe(0);
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }
  });

  it('deduplicates across containers and ignores retained close, queue, and zoom clicks after external detachment', () => {
    const state = createNewGame(undefined, 'tech-panel-detach-guard');
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';
    owned(owned(state.civilizations, 'player'), 'techState').researchQueue = ['writing', 'wheel'];

    const containerA = document.createElement('div');
    const containerB = document.createElement('div');
    document.body.append(containerA, containerB);

    const onCloseA = vi.fn();
    const onRemoveA = vi.fn();
    const panelA = createTechPanel(containerA, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: onRemoveA,
      onClose: onCloseA,
    });
    const staleClose = panelA.querySelector<HTMLButtonElement>('#tech-close')!;
    const staleRemove = panelA.querySelector<HTMLButtonElement>('[data-queue-action="remove"]')!;

    const onCloseB = vi.fn();
    const onRemoveB = vi.fn();
    const panelB = createTechPanel(containerB, state, {
      onQueueResearch: () => {},
      onMoveQueuedResearch: () => {},
      onRemoveQueuedResearch: onRemoveB,
      onClose: onCloseB,
    });

    expect(document.querySelectorAll('#tech-panel')).toHaveLength(1);
    staleClose.click();
    staleRemove.click();
    expect(onCloseA).not.toHaveBeenCalled();
    expect(onRemoveA).not.toHaveBeenCalled();

    const activeClose = panelB.querySelector<HTMLButtonElement>('#tech-close')!;
    const activeRemove = panelB.querySelector<HTMLButtonElement>('[data-queue-action="remove"]')!;
    const activeAllZoom = panelB.querySelector<HTMLButtonElement>('[data-zoom="all"]')!;
    panelB.remove();
    activeClose.click();
    activeRemove.click();
    activeAllZoom.click();

    expect(onCloseB).not.toHaveBeenCalled();
    expect(onRemoveB).not.toHaveBeenCalled();
    expect(activeAllZoom.getAttribute('aria-pressed')).toBe('false');
  });
});
