// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { createVictoryProgressPanel } from '@/adapters/ui/victory-progress-panel';

describe('victory progress panel', () => {
  it('shows the win condition before the separate regional project', () => {
    const panel = createVictoryProgressPanel({
      viewerId: 'player', ruleText: 'To win, be the last independent empire.',
      ownStatusText: 'Your empire is independent.', ownVassalCount: 0,
      ownEarnedDefeatCount: 0, rows: [], uncertaintyText: 'unknown',
      guidance: { kind: 'text', text: 'Continue.' },
    }, { onClose: vi.fn(), onOpenDiplomacy: vi.fn(), onOpenCity: vi.fn(), onOpenEspionage: vi.fn() }, {
      title: 'Regional freight project', subtitle: 'Supply Westport’s Factory with coal.', rows: [],
    });

    const content = panel.textContent!;
    expect(content.indexOf('To win')).toBeGreaterThan(-1);
    expect(content.indexOf('Regional freight project')).toBeGreaterThan(content.indexOf('To win'));
    const milestoneBadge = panel.querySelector('[data-milestone-badge="true"]');
    expect(milestoneBadge?.textContent).toContain('does not end the game');
  });

  it('renders safe known rows in a scrollable panel and closes', () => {
    const onClose = vi.fn();
    const panel = createVictoryProgressPanel({
      viewerId: 'player',
      ruleText: 'To win, be the last independent empire.',
      ownStatusText: 'Your empire is independent.',
      ownVassalCount: 1,
      ownEarnedDefeatCount: 2,
      rows: [{
        civId: 'rome', civName: '<Rome>', evidence: 'reported', reportTurn: 8,
        text: '<Rome> was reported independent on turn 8.', warning: false,
      }],
      uncertaintyText: 'Other empires or changes may be unknown.',
      guidance: { kind: 'espionage', text: 'Gather intelligence.' },
    }, {
      onClose,
      onOpenDiplomacy: vi.fn(),
      onOpenCity: vi.fn(),
      onOpenEspionage: vi.fn(),
    });

    document.body.appendChild(panel);

    expect((panel.querySelector<HTMLElement>('[aria-label="Known empire reports"]'))?.style.overflowY).toBe('auto');
    expect(panel.textContent).toContain('<Rome> was reported independent on turn 8.');
    expect(panel.querySelector('script')).toBeNull();
    const close = [...panel.querySelectorAll('button')].find(button => button.textContent === 'Close');
    close?.click();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('routes an entitled city guidance button without exposing strategic actions', () => {
    const onOpenCity = vi.fn();
    const panel = createVictoryProgressPanel({
      viewerId: 'player', ruleText: 'rule', ownStatusText: 'status', ownVassalCount: 0,
      ownEarnedDefeatCount: 0, rows: [], uncertaintyText: 'unknown',
      guidance: { kind: 'owned-city', text: 'Open Alexandria', cityId: 'city-1' },
    }, { onClose: vi.fn(), onOpenDiplomacy: vi.fn(), onOpenCity, onOpenEspionage: vi.fn() });

    [...panel.querySelectorAll('button')].find(button => button.textContent === 'Open Alexandria')?.click();

    expect(onOpenCity).toHaveBeenCalledWith('city-1');
  });

  it('marks a reported near-Domination contender without revealing new facts', () => {
    const panel = createVictoryProgressPanel({
      viewerId: 'player', ruleText: 'rule', ownStatusText: 'status', ownVassalCount: 0,
      ownEarnedDefeatCount: 0,
      rows: [{
        civId: 'rome', civName: 'Rome', evidence: 'reported', reportTurn: 8,
        text: 'Rome was reported independent on turn 8.', warning: true,
      }],
      uncertaintyText: 'unknown', guidance: { kind: 'text', text: 'Continue.' },
    }, { onClose: vi.fn(), onOpenDiplomacy: vi.fn(), onOpenCity: vi.fn(), onOpenEspionage: vi.fn() });

    const row = panel.querySelector<HTMLElement>('[data-civ-id="rome"]');

    expect(row?.dataset.warning).toBe('true');
    expect(row?.textContent).toContain('Near Domination victory');
    expect(row?.textContent).not.toContain('unreported');
  });

  it('fires onClose once and ignores navigation buttons after close', () => {
    const onClose = vi.fn();
    const onOpenCity = vi.fn();
    const panel = createVictoryProgressPanel({
      viewerId: 'player', ruleText: 'rule', ownStatusText: 'status', ownVassalCount: 0,
      ownEarnedDefeatCount: 0, rows: [], uncertaintyText: 'unknown',
      guidance: { kind: 'owned-city', text: 'Open Alexandria', cityId: 'city-1' },
    }, { onClose, onOpenDiplomacy: vi.fn(), onOpenCity, onOpenEspionage: vi.fn() });

    const buttons = [...panel.querySelectorAll('button')];
    const closeBtn = buttons.find(b => b.textContent === 'Close')!;
    const cityBtn = buttons.find(b => b.textContent === 'Open Alexandria')!;

    closeBtn.click();
    closeBtn.click();
    cityBtn.click();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenCity).not.toHaveBeenCalled();
  });
});
