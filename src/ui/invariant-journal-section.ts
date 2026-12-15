import { createGameButton } from '@/ui/ui-kit';

/** One journal entry as the section shows it: the shape `readInvariantJournal` (`save-manager.ts`) returns. */
export interface InvariantJournalEntryView {
  readonly turn: number;
  readonly recordedAt: number;
  readonly violations: readonly { readonly invariant: string; readonly count: number }[];
}

/**
 * #1995: the pause menu's "Save Health" section. It shows the device-local invariant journal (what each autosave
 * check found wrong), lets the player copy it as plain text for a bug report, and clear it after a confirmation.
 * It renders only what the journal holds -- invariant names, counts, turns and times -- and sends nothing anywhere.
 */
export interface InvariantJournalSectionDeps {
  readJournal: () => Promise<readonly InvariantJournalEntryView[]>;
  clearJournal: () => Promise<void>;
  /** Put text on the clipboard; rejects when the browser refuses. Defaults to the Clipboard API. */
  copyText?: (text: string) => Promise<void>;
}

function copyWithClipboardApi(text: string): Promise<void> {
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (!clipboard?.writeText) return Promise.reject(new Error('clipboard unavailable'));
  return clipboard.writeText(text);
}

function describeViolations(entry: InvariantJournalEntryView): string {
  return entry.violations.map(violation => `${violation.invariant} ×${violation.count}`).join(', ');
}

/**
 * The bug-report text: newest entry first, one line each. Built only from the journal's own fields, so it cannot
 * carry an entity id, a problem description or anything a player typed.
 */
export function formatInvariantJournalReport(entries: readonly InvariantJournalEntryView[]): string {
  const header = 'Conquestoria save-check log (kept on this device only)';
  if (entries.length === 0) return `${header}\nNo problems recorded.`;
  const lines = [...entries].reverse().map(entry =>
    `Turn ${entry.turn} · ${new Date(entry.recordedAt).toISOString()} · ${describeViolations(entry)}`);
  return [header, `${entries.length} autosave check(s) found problems, newest first:`, ...lines].join('\n');
}

function styledText(tag: 'p' | 'li', text: string, css: string): HTMLElement {
  const element = document.createElement(tag);
  element.textContent = text;
  element.style.cssText = css;
  return element;
}

const HELP_TEXT = 'Each autosave checks your game for internal inconsistencies. Problems found are listed here, kept '
  + 'only on this device, and never sent anywhere. If you report a bug, copy this log into your report: it holds only '
  + 'check names, counts, turns and times.';

let headingSequence = 0;

export function buildInvariantJournalSection(
  deps: InvariantJournalSectionDeps,
): HTMLElement {
  const copyText = deps.copyText ?? copyWithClipboardApi;
  const section = document.createElement('section');
  section.dataset.invariantJournal = '';
  section.style.cssText = 'border-top:1px solid rgba(255,255,255,0.1);padding-top:12px;margin-top:12px;';

  const heading = document.createElement('p');
  heading.id = `invariant-journal-heading-${++headingSequence}`;
  heading.textContent = 'Save Health';
  heading.style.cssText = 'margin:0 0 8px;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;opacity:0.65;';
  section.setAttribute('role', 'group');
  section.setAttribute('aria-labelledby', heading.id);
  section.appendChild(heading);
  section.appendChild(styledText('p', HELP_TEXT, 'margin:0 0 8px;font-size:11px;opacity:0.7;line-height:1.4;'));

  const content = document.createElement('div');
  section.appendChild(content);

  const status = document.createElement('p');
  status.dataset.invariantJournalStatus = '';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.style.cssText = 'min-height:1.3em;margin:8px 0 0;font-size:12px;color:#d9c58b;';
  section.appendChild(status);

  let entries: readonly InvariantJournalEntryView[] = [];

  const showFallbackText = (text: string): void => {
    content.querySelector('[data-invariant-journal-fallback]')?.remove();
    const area = document.createElement('textarea');
    area.dataset.invariantJournalFallback = '';
    area.readOnly = true;
    area.value = text;
    area.rows = Math.min(8, text.split('\n').length);
    area.setAttribute('aria-label', 'Save-check log text');
    area.style.cssText = 'width:100%;box-sizing:border-box;margin-top:8px;font:12px monospace;'
      + 'background:rgba(0,0,0,0.3);color:#f4f1e8;border:1px solid rgba(255,255,255,0.2);';
    content.appendChild(area);
    area.focus();
    area.select();
  };

  const renderList = (): void => {
    content.textContent = '';
    if (entries.length === 0) {
      content.appendChild(styledText('p', 'No problems recorded. Your autosaves passed every check.',
        'margin:0;font-size:13px;color:#9fd39f;'));
      return;
    }
    const list = document.createElement('ul');
    list.dataset.invariantJournalEntries = '';
    list.style.cssText = 'margin:0 0 8px;padding-left:18px;font-size:12px;line-height:1.5;';
    for (const entry of [...entries].reverse()) {
      const time = new Date(entry.recordedAt).toLocaleString();
      list.appendChild(styledText('li', `Turn ${entry.turn} (${time}): ${describeViolations(entry)}`, ''));
    }
    content.appendChild(list);

    const row = document.createElement('div');
    row.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;';
    const copyBtn = createGameButton('Copy log for bug report', 'secondary');
    copyBtn.dataset.invariantJournalAction = 'copy';
    copyBtn.addEventListener('click', () => {
      const text = formatInvariantJournalReport(entries);
      copyText(text).then(
        () => { status.textContent = 'Copied. Paste it into your bug report.'; },
        () => {
          status.textContent = 'Your browser blocked copying. Select the text below and copy it yourself.';
          showFallbackText(text);
        },
      );
    });
    const clearBtn = createGameButton('Clear log…', 'ghost');
    clearBtn.dataset.invariantJournalAction = 'clear';
    clearBtn.addEventListener('click', renderClearConfirmation);
    row.append(copyBtn, clearBtn);
    content.appendChild(row);
  };

  function renderClearConfirmation(): void {
    content.textContent = '';
    status.textContent = '';
    content.appendChild(styledText('p',
      `Delete all ${entries.length} recorded check result(s)? This cannot be undone. Your saved games are not affected.`,
      'margin:0 0 8px;font-size:13px;'));
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;';
    const confirmBtn = createGameButton('Clear log', 'danger');
    confirmBtn.dataset.invariantJournalAction = 'confirm-clear';
    const cancelBtn = createGameButton('Cancel', 'ghost');
    cancelBtn.dataset.invariantJournalAction = 'cancel-clear';
    cancelBtn.addEventListener('click', () => {
      renderList();
      status.textContent = '';
    });
    confirmBtn.addEventListener('click', () => {
      confirmBtn.disabled = true;
      cancelBtn.disabled = true;
      deps.clearJournal().then(
        () => {
          entries = [];
          renderList();
          status.textContent = 'Save-check log cleared.';
        },
        () => {
          renderList();
          status.textContent = 'Could not clear the log. Try again.';
        },
      );
    });
    row.append(confirmBtn, cancelBtn);
    content.appendChild(row);
    cancelBtn.focus();
  }

  content.appendChild(styledText('p', 'Loading…', 'margin:0;font-size:12px;opacity:0.7;'));
  deps.readJournal().then(
    loaded => {
      entries = loaded;
      renderList();
    },
    () => {
      content.textContent = '';
      content.appendChild(styledText('p', 'Could not read the save-check log on this device.',
        'margin:0;font-size:12px;color:#f0a060;'));
    },
  );

  return section;
}
