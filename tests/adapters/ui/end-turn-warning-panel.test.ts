// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { createEndTurnWarningPanel } from '@/adapters/ui/end-turn-warning-panel';

function clickButtonWithText(container: ParentNode, text: string): void {
  const button = Array.from(container.querySelectorAll('button')).find(candidate => candidate.textContent === text);
  expect(button).toBeDefined();
  button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

describe('end-turn-warning-panel', () => {
  it('shows the unmoved unit count and unit list', () => {
    const panel = createEndTurnWarningPanel(document.body, {
      unmovedUnits: [
        { unitId: 'unit-1', label: 'Scout', positionLabel: '2, 3' },
        { unitId: 'unit-2', label: 'Warrior', positionLabel: '4, 1' },
      ],
      onGoToUnit: vi.fn(),
      onEndTurnAnyway: vi.fn(),
      onCancel: vi.fn(),
    });

    expect(panel.textContent).toContain('2 units are idle. Unit orders are optional.');
    expect(panel.textContent).toContain('Scout at 2, 3');
    expect(panel.textContent).toContain('Warrior at 4, 1');
  });

  it('routes every idle unit row to its own unit, including units beyond the first six', () => {
    const onGoToUnit = vi.fn();
    const unmovedUnits = Array.from({ length: 8 }, (_, i) => ({
      unitId: `unit-${i}`, label: 'Scout', positionLabel: `${i}, 3`,
    }));

    const panel = createEndTurnWarningPanel(document.body, {
      unmovedUnits,
      onGoToUnit,
      onEndTurnAnyway: vi.fn(),
      onCancel: vi.fn(),
    });

    expect(panel.querySelectorAll('li button')).toHaveLength(8);
    clickButtonWithText(panel, 'Scout at 1, 3');
    clickButtonWithText(panel, 'Scout at 7, 3');

    expect(onGoToUnit.mock.calls).toEqual([['unit-1'], ['unit-7']]);
  });

  it('calls onEndTurnAnyway only when the bypass button is clicked', () => {
    const onEndTurnAnyway = vi.fn();

    createEndTurnWarningPanel(document.body, {
      unmovedUnits: [{ unitId: 'unit-1', label: 'Scout', positionLabel: '2, 3' }],
      onGoToUnit: vi.fn(),
      onEndTurnAnyway,
      onCancel: vi.fn(),
    });

    clickButtonWithText(document.body, 'End Turn Anyway');

    expect(onEndTurnAnyway).toHaveBeenCalledTimes(1);
  });

  it('calls onCancel when Cancel is clicked', () => {
    const onCancel = vi.fn();

    createEndTurnWarningPanel(document.body, {
      unmovedUnits: [{ unitId: 'unit-1', label: 'Scout', positionLabel: '2, 3' }],
      onGoToUnit: vi.fn(),
      onEndTurnAnyway: vi.fn(),
      onCancel,
    });

    clickButtonWithText(document.body, 'Cancel');

    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('replaces a stale warning panel when recreated', () => {
    createEndTurnWarningPanel(document.body, {
      unmovedUnits: [{ unitId: 'unit-1', label: 'Scout', positionLabel: '2, 3' }],
      onGoToUnit: vi.fn(),
      onEndTurnAnyway: vi.fn(),
      onCancel: vi.fn(),
    });
    createEndTurnWarningPanel(document.body, {
      unmovedUnits: [{ unitId: 'unit-2', label: 'Worker', positionLabel: '5, 5' }],
      onGoToUnit: vi.fn(),
      onEndTurnAnyway: vi.fn(),
      onCancel: vi.fn(),
    });

    expect(document.querySelectorAll('#end-turn-warning-panel')).toHaveLength(1);
    expect(document.body.textContent).toContain('Worker at 5, 5');
    expect(document.body.textContent).not.toContain('Scout at 2, 3');
  });

  it('keeps Cancel and End Turn Anyway single-shot and ignores retained buttons after resolution or replacement', () => {
    const onGoToUnit = vi.fn();
    const onEndTurnAnyway = vi.fn();
    const onCancel = vi.fn();

    const panel = createEndTurnWarningPanel(document.body, {
      unmovedUnits: [{ unitId: 'unit-1', label: 'Scout', positionLabel: '2, 3' }],
      onGoToUnit,
      onEndTurnAnyway,
      onCancel,
    });

    clickButtonWithText(panel, 'End Turn Anyway');
    clickButtonWithText(panel, 'End Turn Anyway');
    clickButtonWithText(panel, 'Cancel');
    clickButtonWithText(panel, 'Scout at 2, 3');

    expect(onEndTurnAnyway).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    expect(onGoToUnit).not.toHaveBeenCalled();

    const staleCallbacks = {
      onGoToUnit: vi.fn(),
      onEndTurnAnyway: vi.fn(),
      onCancel: vi.fn(),
    };
    const stalePanel = createEndTurnWarningPanel(document.body, {
      unmovedUnits: [{ unitId: 'unit-1', label: 'Scout', positionLabel: '2, 3' }],
      ...staleCallbacks,
    });
    createEndTurnWarningPanel(document.body, {
      unmovedUnits: [{ unitId: 'unit-2', label: 'Worker', positionLabel: '5, 5' }],
      onGoToUnit: vi.fn(),
      onEndTurnAnyway: vi.fn(),
      onCancel: vi.fn(),
    });

    clickButtonWithText(stalePanel, 'Scout at 2, 3');
    clickButtonWithText(stalePanel, 'Cancel');
    clickButtonWithText(stalePanel, 'End Turn Anyway');
    expect(staleCallbacks.onGoToUnit).not.toHaveBeenCalled();
    expect(staleCallbacks.onCancel).not.toHaveBeenCalled();
    expect(staleCallbacks.onEndTurnAnyway).not.toHaveBeenCalled();
  });
});
