import type { SaveFileAdapter, SaveFileReadResult, SaveFileWriteResult } from './save-file-adapter';

export function createBrowserSaveFileAdapter(documentRef: Document = document): SaveFileAdapter {
  return {
    async exportText(filename: string, text: string): Promise<SaveFileWriteResult> {
      const blob = new Blob([text], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = documentRef.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      // Defer revocation so Safari/WebKit can start streaming the blob download before the URL is freed.
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return { status: 'success' };
    },

    async importText(): Promise<SaveFileReadResult> {
      return new Promise(resolve => {
        const input = documentRef.createElement('input');
        input.type = 'file';
        input.accept = '.json,application/json';
        let settled = false;
        const finish = (result: SaveFileReadResult): void => {
          if (settled) return;
          settled = true;
          resolve(result);
        };
        input.addEventListener('cancel', () => {
          finish({ status: 'cancelled' });
        }, { once: true });
        input.addEventListener('change', () => {
          const file = input.files?.[0];
          if (!file) {
            finish({ status: 'cancelled' });
            return;
          }

          const reader = new FileReader();
          reader.onload = event => {
            finish({ status: 'success', text: String(event.target?.result ?? '') });
          };
          reader.onerror = () => {
            finish({ status: 'error', message: 'Save file could not be read.' });
          };
          reader.readAsText(file);
        }, { once: true });
        input.click();
      });
    },
  };
}
