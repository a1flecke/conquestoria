// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { InvariantJournalEntry } from '@/adapters/storage/save-manager';
import {
  buildInvariantJournalSection,
  formatInvariantJournalReport,
} from '@/adapters/ui/invariant-journal-section';
import type { InvariantJournalSectionDeps } from '@/application/game-shell-panel-views';

const ENTRIES: InvariantJournalEntry[] = [
  { turn: 12, recordedAt: Date.UTC(2026, 11, 1, 10, 0, 0), violations: [{ invariant: 'unit-rosters', count: 1 }] },
  {
    turn: 15,
    recordedAt: Date.UTC(2026, 11, 2, 11, 30, 0),
    violations: [{ invariant: 'city-rosters', count: 2 }, { invariant: 'bilateral-war', count: 1 }],
  },
];

function makeDeps(entries: InvariantJournalEntry[], overrides: Partial<InvariantJournalSectionDeps> = {}) {
  let stored = [...entries];
  const deps = {
    readJournal: vi.fn(async () => [...stored]),
    clearJournal: vi.fn(async () => { stored = []; }),
    copyText: vi.fn(async (_text: string) => {}),
    ...overrides,
  };
  return deps;
}

async function mount(deps: InvariantJournalSectionDeps): Promise<HTMLElement> {
  const section = buildInvariantJournalSection(deps);
  document.body.appendChild(section);
  await vi.waitFor(() => expect(section.textContent).not.toContain('Loading'));
  return section;
}

function action(section: HTMLElement, name: string): HTMLButtonElement {
  const button = section.querySelector<HTMLButtonElement>(`[data-invariant-journal-action="${name}"]`);
  if (!button) throw new Error(`no ${name} button`);
  return button;
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('formatInvariantJournalReport (#1995)', () => {
  it('lists turn, time and invariant counts, newest first', () => {
    const text = formatInvariantJournalReport(ENTRIES);
    const lines = text.split('\n');
    expect(lines[0]).toBe('Conquestoria save-check log (kept on this device only)');
    expect(lines[1]).toBe('2 autosave check(s) found problems, newest first:');
    expect(lines[2]).toBe('Turn 15 · 2026-12-02T11:30:00.000Z · city-rosters ×2, bilateral-war ×1');
    expect(lines[3]).toBe('Turn 12 · 2026-12-01T10:00:00.000Z · unit-rosters ×1');
    expect(lines).toHaveLength(4);
  });

  it('says so when the journal is empty', () => {
    expect(formatInvariantJournalReport([])).toBe('Conquestoria save-check log (kept on this device only)\nNo problems recorded.');
  });

  it('carries nothing but the entry fields, so no ids or names reach a bug report', () => {
    // A stray field on an entry (as an old or hand-edited journal might hold) is never formatted.
    const withExtras = ENTRIES.map(entry => ({ ...entry, unitId: 'unit-42', civName: 'Private Player Text' }));
    const text = formatInvariantJournalReport(withExtras);
    expect(text).not.toContain('unit-42');
    expect(text).not.toContain('Private Player Text');
    expect(text).toBe(formatInvariantJournalReport(ENTRIES));
  });
});

describe('buildInvariantJournalSection (#1995)', () => {
  it('explains an empty journal and offers no copy or clear action', async () => {
    const section = await mount(makeDeps([]));
    expect(section.textContent).toContain('No problems recorded');
    expect(section.querySelector('[data-invariant-journal-action]')).toBeNull();
  });

  it('lists recent entries newest first with turn and invariant counts', async () => {
    const section = await mount(makeDeps(ENTRIES));
    const items = Array.from(section.querySelectorAll('[data-invariant-journal-entries] li')).map(li => li.textContent);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatch(/^Turn 15 \(.+\): city-rosters ×2, bilateral-war ×1$/);
    expect(items[1]).toMatch(/^Turn 12 \(.+\): unit-rosters ×1$/);
    expect(section.getAttribute('role')).toBe('group');
    expect(section.textContent).toContain('never sent anywhere');
  });

  it('copies the report text and confirms it', async () => {
    const deps = makeDeps(ENTRIES);
    const section = await mount(deps);

    action(section, 'copy').click();
    await flush();

    expect(deps.copyText).toHaveBeenCalledWith(formatInvariantJournalReport(ENTRIES));
    expect(section.querySelector('[data-invariant-journal-status]')?.textContent).toContain('Copied');
  });

  it('shows selectable text when the browser blocks copying', async () => {
    const deps = makeDeps(ENTRIES, { copyText: vi.fn(async () => { throw new Error('denied'); }) });
    const section = await mount(deps);

    action(section, 'copy').click();
    await flush();

    const fallback = section.querySelector<HTMLTextAreaElement>('[data-invariant-journal-fallback]');
    expect(fallback?.value).toBe(formatInvariantJournalReport(ENTRIES));
    expect(fallback?.readOnly).toBe(true);
    expect(section.querySelector('[data-invariant-journal-status]')?.textContent).toContain('blocked');
  });

  it('clears only after confirmation and then shows the empty journal', async () => {
    const deps = makeDeps(ENTRIES);
    const section = await mount(deps);

    action(section, 'copy').click();
    await flush();
    action(section, 'clear').click();
    // An earlier copy message does not linger under the confirmation.
    expect(section.querySelector('[data-invariant-journal-status]')?.textContent).toBe('');
    expect(deps.clearJournal).not.toHaveBeenCalled();
    expect(section.textContent).toContain('Delete all 2 recorded check result(s)? This cannot be undone.');
    expect(document.activeElement).toBe(action(section, 'cancel-clear'));

    action(section, 'confirm-clear').click();
    await flush();

    expect(deps.clearJournal).toHaveBeenCalledTimes(1);
    expect(section.textContent).toContain('No problems recorded');
    expect(section.querySelector('[data-invariant-journal-status]')?.textContent).toBe('Save-check log cleared.');
  });

  it('cancelling the confirmation keeps every entry', async () => {
    const deps = makeDeps(ENTRIES);
    const section = await mount(deps);

    action(section, 'clear').click();
    action(section, 'cancel-clear').click();

    expect(deps.clearJournal).not.toHaveBeenCalled();
    expect(section.querySelectorAll('[data-invariant-journal-entries] li')).toHaveLength(2);
  });

  it('keeps the entries and says so when clearing fails', async () => {
    const deps = makeDeps(ENTRIES, { clearJournal: vi.fn(async () => { throw new Error('blocked'); }) });
    const section = await mount(deps);

    action(section, 'clear').click();
    action(section, 'confirm-clear').click();
    await flush();

    expect(section.querySelectorAll('[data-invariant-journal-entries] li')).toHaveLength(2);
    expect(section.querySelector('[data-invariant-journal-status]')?.textContent).toContain('Could not clear');
  });

  it('ignores stale copyText rejections after navigating to clear confirmation and deduplicates clear clicks', async () => {
    let rejectCopy!: (error: Error) => void;
    let resolveClear!: () => void;
    const deps = makeDeps(ENTRIES, {
      copyText: vi.fn(() => new Promise<void>((_res, rej) => { rejectCopy = rej; })),
      clearJournal: vi.fn(() => new Promise<void>(res => { resolveClear = res; })),
    });
    const section = await mount(deps);

    action(section, 'copy').click();
    action(section, 'clear').click();
    rejectCopy(new Error('denied'));
    await flush();

    // Late copy failure must not corrupt the active clear confirmation view.
    expect(section.querySelector('[data-invariant-journal-fallback]')).toBeNull();
    expect(section.querySelector('[data-invariant-journal-status]')?.textContent).toBe('');

    const confirmBtn = action(section, 'confirm-clear');
    confirmBtn.click();
    confirmBtn.disabled = false;
    confirmBtn.click();
    expect(deps.clearJournal).toHaveBeenCalledTimes(1);

    resolveClear();
    await flush();
    expect(section.querySelector('[data-invariant-journal-status]')?.textContent).toBe('Save-check log cleared.');
  });

  it('skips async DOM updates and fallback textarea focus after the section is detached', async () => {
    let rejectCopy!: (error: Error) => void;
    const copyText = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectCopy = reject; }));
    const deps = makeDeps(ENTRIES, {
      copyText,
    });
    const section = await mount(deps);

    const copyBtn = section.querySelector<HTMLButtonElement>('[data-invariant-journal-action="copy"]')!;
    copyBtn.click();
    section.remove();

    rejectCopy(new Error('denied'));
    await flush();

    expect(section.querySelector('[data-invariant-journal-fallback]')).toBeNull();
    expect(section.querySelector('[data-invariant-journal-status]')?.textContent).toBe('');
  });
});
