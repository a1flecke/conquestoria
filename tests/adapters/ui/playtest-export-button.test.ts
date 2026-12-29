// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { createPlaytestExportButton, type PlaytestExportResult } from '@/adapters/ui/playtest-export-button';

const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

function mount(result: PlaytestExportResult) {
  const container = document.createElement('div');
  const onExport = vi.fn(async () => result);
  createPlaytestExportButton(container, { onExport });
  const button = container.querySelector('button')!;
  const status = container.querySelector('[role="status"]') as HTMLElement;
  return { container, onExport, button, status };
}

describe('createPlaytestExportButton (#1244)', () => {
  it('renders one labelled, touch-sized button and a hidden status line', () => {
    const { container, button, status } = mount({ status: 'success' });

    expect(container.querySelectorAll('[data-role="playtest-export"]')).toHaveLength(1);
    expect(button.textContent).toBe('Export playtest log');
    expect(button.style.minHeight).toBe('44px');
    expect(status.hidden).toBe(true);
  });

  it('exports on click and says so, in plain text', async () => {
    const { onExport, button, status } = mount({ status: 'success' });

    button.click();
    await flush();

    expect(onExport).toHaveBeenCalledTimes(1);
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe('Playtest log saved on this device.');
  });

  it('reports a cancelled export', async () => {
    const { button, status } = mount({ status: 'cancelled' });

    button.click();
    await flush();

    expect(status.textContent).toBe('Export cancelled.');
  });

  it('reports a failed export and never renders the message as markup', async () => {
    const { container, button, status } = mount({ status: 'error', message: '<img src=x onerror="alert(1)">' });

    button.click();
    await flush();

    expect(status.textContent).toBe('Export failed: <img src=x onerror="alert(1)">');
    expect(container.querySelector('img')).toBeNull();
  });

  it('replaces a previous button instead of stacking a second one', () => {
    const container = document.createElement('div');
    createPlaytestExportButton(container, { onExport: async () => ({ status: 'success' }) });
    createPlaytestExportButton(container, { onExport: async () => ({ status: 'success' }) });

    expect(container.querySelectorAll('[data-role="playtest-export"]')).toHaveLength(1);
  });

  it('locks against duplicate clicks while exporting and recovers inline on rejection', async () => {
    const container = document.createElement('div');
    let rejectExport!: (err: Error) => void;
    const onExport = vi.fn(() => new Promise<PlaytestExportResult>((_res, rej) => { rejectExport = rej; }));
    createPlaytestExportButton(container, { onExport });
    const button = container.querySelector('button')!;
    const status = container.querySelector('[role="status"]') as HTMLElement;

    button.click();
    button.disabled = false;
    button.click();
    expect(onExport).toHaveBeenCalledTimes(1);
    expect(button.getAttribute('aria-busy')).toBe('true');

    rejectExport(new Error('disk full'));
    await flush();

    expect(button.disabled).toBe(false);
    expect(button.getAttribute('aria-busy')).toBeNull();
    expect(status.hidden).toBe(false);
    expect(status.textContent).toContain('Export failed');
  });

  it('recovers inline and unlocks the button when onExport throws synchronously', async () => {
    const container = document.createElement('div');
    const onExport = vi.fn(() => { throw new Error('sync storage failure'); });
    createPlaytestExportButton(container, { onExport });
    const button = container.querySelector('button')!;
    const status = container.querySelector('[role="status"]') as HTMLElement;

    expect(() => button.click()).not.toThrow();
    await flush();

    expect(onExport).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(false);
    expect(button.getAttribute('aria-busy')).toBeNull();
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe('Export failed: could not save playtest log.');
  });

  it('skips status DOM updates when the button was replaced while an export was in flight', async () => {
    const container = document.createElement('div');
    let resolveFirst!: (res: PlaytestExportResult) => void;
    createPlaytestExportButton(container, {
      onExport: () => new Promise<PlaytestExportResult>(resolve => { resolveFirst = resolve; }),
    });
    const firstButton = container.querySelector('button')!;
    const firstStatus = container.querySelector('[role="status"]') as HTMLElement;

    firstButton.click();
    createPlaytestExportButton(container, { onExport: async () => ({ status: 'success' }) });
    resolveFirst({ status: 'success' });
    await flush();

    expect(firstStatus.hidden).toBe(true);
    expect(firstStatus.textContent).toBe('');
  });

  it('ignores clicks on a replaced or detached export button without invoking onExport', () => {
    const container = document.createElement('div');
    const staleExport = vi.fn(async () => ({ status: 'success' as const }));
    createPlaytestExportButton(container, { onExport: staleExport });
    const staleButton = container.querySelector('button')!;

    createPlaytestExportButton(container, { onExport: async () => ({ status: 'success' }) });
    staleButton.click();

    expect(staleExport).not.toHaveBeenCalled();
  });
});
