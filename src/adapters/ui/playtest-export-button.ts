// #1244: the one visible trace of the playtest recorder -- a small "Export playtest log" button that
// exists only while `?playtest=1` is on. It reports its own result inline (textContent) instead of
// through the game's notification pipeline, so exporting never shows up in the notification
// metrics the recorder is measuring.
import { createGameButton } from '@/adapters/ui/ui-kit';
import type { PlaytestExportButtonCallbacks } from '@/application/panel-views-port';

export type { PlaytestExportButtonCallbacks, PlaytestExportResult } from '@/application/panel-views-port';

export function createPlaytestExportButton(
  container: HTMLElement,
  callbacks: PlaytestExportButtonCallbacks,
): HTMLElement {
  container.querySelector('[data-role="playtest-export"]')?.remove();

  const wrapper = document.createElement('div');
  wrapper.dataset.role = 'playtest-export';
  wrapper.style.cssText = 'position:absolute;left:8px;bottom:84px;z-index:25;display:flex;flex-direction:column;gap:4px;align-items:flex-start;';

  const button = createGameButton('Export playtest log', 'secondary');
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  status.style.cssText = 'font-size:12px;color:#f4f1e8;background:rgba(15,15,25,0.85);padding:2px 6px;border-radius:4px;';
  status.hidden = true;

  type ExportButtonState = 'idle' | 'exporting';
  let exportState: ExportButtonState = 'idle';

  button.addEventListener('click', () => {
    if (exportState !== 'idle' || wrapper.parentNode !== container) return;
    exportState = 'exporting';
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    let exportPromise: ReturnType<PlaytestExportButtonCallbacks['onExport']>;
    try {
      exportPromise = Promise.resolve(callbacks.onExport());
    } catch (err) {
      exportPromise = Promise.reject(err);
    }
    void exportPromise
      .then(result => {
        if (wrapper.parentNode !== container) return;
        status.hidden = false;
        status.textContent = result.status === 'success'
          ? 'Playtest log saved on this device.'
          : result.status === 'cancelled'
            ? 'Export cancelled.'
            : `Export failed: ${result.message}`;
      })
      .catch(() => {
        if (wrapper.parentNode !== container) return;
        status.hidden = false;
        status.textContent = 'Export failed: could not save playtest log.';
      })
      .finally(() => {
        exportState = 'idle';
        if (wrapper.parentNode === container) {
          button.disabled = false;
          button.removeAttribute('aria-busy');
        }
      });
  });

  wrapper.appendChild(button);
  wrapper.appendChild(status);
  container.appendChild(wrapper);
  return wrapper;
}
