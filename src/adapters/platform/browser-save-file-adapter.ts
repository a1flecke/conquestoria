import type { SaveFileAdapter, SaveFileExportOutcome, SaveFileReadResult } from '@/application/ports';

export function createBrowserSaveFileAdapter(documentRef: Document = document): SaveFileAdapter {
  return {
    async exportText(filename: string, text: string): Promise<SaveFileExportOutcome> {
      let url: string | null = null;
      try {
        const blob = new Blob([text], { type: 'application/json' });
        url = URL.createObjectURL(blob);
        const anchor = documentRef.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        anchor.click();
        // Defer revocation so Safari/WebKit can start streaming the blob download before the URL is freed.
        const createdUrl = url;
        setTimeout(() => URL.revokeObjectURL(createdUrl), 1000);
        return { status: 'success' };
      } catch {
        if (url) URL.revokeObjectURL(url);
        return { status: 'error', message: 'Save file could not be written.' };
      }
    },

    async importText(): Promise<SaveFileReadResult> {
      return new Promise(resolve => {
        const input = documentRef.createElement('input');
        input.type = 'file';
        input.accept = '.json,application/json';
        type ImportPickerState = 'pending' | 'settled';
        let pickerState: ImportPickerState = 'pending';
        let activeReader: FileReader | null = null;
        const finish = (result: SaveFileReadResult): void => {
          if (pickerState !== 'pending') return;
          pickerState = 'settled';
          if (activeReader) {
            activeReader.onload = null;
            activeReader.onabort = null;
            activeReader.onerror = null;
            activeReader = null;
          }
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
          activeReader = reader;
          reader.onload = event => {
            finish({ status: 'success', text: String(event.target?.result ?? '') });
          };
          reader.onabort = () => {
            finish({ status: 'cancelled' });
          };
          reader.onerror = () => {
            finish({ status: 'error', message: 'Save file could not be read.' });
          };
          try {
            reader.readAsText(file);
          } catch {
            finish({ status: 'error', message: 'Save file could not be read.' });
          }
        }, { once: true });
        try {
          input.click();
        } catch {
          finish({ status: 'error', message: 'Save file picker could not be opened.' });
        }
      });
    },
  };
}
