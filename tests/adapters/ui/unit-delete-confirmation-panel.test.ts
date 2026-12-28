// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { createUnitDeleteConfirmationPanel } from '@/adapters/ui/unit-delete-confirmation-panel';

function clickButtonWithText(container: ParentNode, text: string): void {
  const button = Array.from(container.querySelectorAll('button')).find(candidate => candidate.textContent === text);
  expect(button).toBeDefined();
  button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

describe('unit-delete-confirmation-panel', () => {
  it('shows the target unit and waits for explicit confirmation', () => {
    const onConfirm = vi.fn();

    const panel = createUnitDeleteConfirmationPanel(document.body, {
      unitName: 'Scout',
      onConfirm,
      onCancel: vi.fn(),
    });

    expect(panel.textContent).toContain('Delete Scout?');
    expect(panel.textContent).toContain('This removes the unit permanently.');
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('calls onConfirm only when the confirmation delete button is clicked', () => {
    const onConfirm = vi.fn();

    const onCancel = vi.fn();
    createUnitDeleteConfirmationPanel(document.body, {
      unitName: 'Warrior',
      onConfirm,
      onCancel,
    });

    clickButtonWithText(document.body, 'Delete Unit');
    clickButtonWithText(document.body, 'Delete Unit');
    clickButtonWithText(document.body, 'Cancel');

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('calls onCancel when Cancel is clicked', () => {
    const onCancel = vi.fn();

    createUnitDeleteConfirmationPanel(document.body, {
      unitName: 'Worker',
      onConfirm: vi.fn(),
      onCancel,
    });

    clickButtonWithText(document.body, 'Cancel');

    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('replaces a stale confirmation panel when reopened', () => {
    createUnitDeleteConfirmationPanel(document.body, {
      unitName: 'Scout',
      onConfirm: vi.fn(),
      onCancel: vi.fn(),
    });
    createUnitDeleteConfirmationPanel(document.body, {
      unitName: 'Warrior',
      onConfirm: vi.fn(),
      onCancel: vi.fn(),
    });

    expect(document.querySelectorAll('#unit-delete-confirmation-panel')).toHaveLength(1);
    expect(document.body.textContent).toContain('Delete Warrior?');
    expect(document.body.textContent).not.toContain('Delete Scout?');
  });

  it('#1932: enforces 44px touch targets on Cancel and Confirm buttons', () => {
    const panel = createUnitDeleteConfirmationPanel(document.body, {
      unitName: 'Warrior',
      onConfirm: vi.fn(),
      onCancel: vi.fn(),
    });
    const buttons = Array.from(panel.querySelectorAll<HTMLButtonElement>('button'));
    expect(buttons).toHaveLength(2);
    for (const btn of buttons) {
      expect(btn.type).toBe('button');
      expect(btn.style.minHeight).toBe('44px');
    }
  });

  it('ignores stale clicks from a replaced or detached confirmation panel and deduplicates across containers', () => {
    document.body.innerHTML = '';
    const firstContainer = document.createElement('div');
    const secondContainer = document.createElement('div');
    document.body.append(firstContainer, secondContainer);

    const firstConfirm = vi.fn();
    const firstPanel = createUnitDeleteConfirmationPanel(firstContainer, {
      unitName: 'Scout', onConfirm: firstConfirm, onCancel: vi.fn(),
    });
    const staleDeleteBtn = Array.from(firstPanel.querySelectorAll('button')).find(b => b.textContent === 'Delete Unit')!;

    createUnitDeleteConfirmationPanel(secondContainer, {
      unitName: 'Warrior', onConfirm: vi.fn(), onCancel: vi.fn(),
    });

    expect(document.querySelectorAll('#unit-delete-confirmation-panel')).toHaveLength(1);
    staleDeleteBtn.click();
    expect(firstConfirm).not.toHaveBeenCalled();
  });
});
