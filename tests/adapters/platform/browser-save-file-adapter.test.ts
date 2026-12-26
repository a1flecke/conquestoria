// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createBrowserSaveFileAdapter } from '@/adapters/platform/browser-save-file-adapter';

describe('createBrowserSaveFileAdapter', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('downloads exported text with the requested filename and defers blob URL revocation (#1899)', async () => {
    vi.useFakeTimers();
    try {
      const adapter = createBrowserSaveFileAdapter();
      const click = vi.fn();
      const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:save');
      const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      const createElement = vi.spyOn(document, 'createElement');
      createElement.mockImplementation(((tagName: string) => {
        const element = Document.prototype.createElement.call(document, tagName);
        if (tagName === 'a') {
          element.click = click;
        }
        return element;
      }) as typeof document.createElement);

      await expect(adapter.exportText('save.json', '{"turn":1}')).resolves.toEqual({ status: 'success' });

      expect(createObjectURL).toHaveBeenCalled();
      expect(click).toHaveBeenCalled();
      expect(revokeObjectURL).not.toHaveBeenCalled();

      vi.runAllTimers();
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:save');
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns an error outcome and immediately revokes the blob URL if anchor.click throws', async () => {
    const adapter = createBrowserSaveFileAdapter();
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:save-fail');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
      const element = Document.prototype.createElement.call(document, tagName);
      if (tagName === 'a') {
        element.click = () => {
          throw new Error('download blocked');
        };
      }
      return element;
    }) as typeof document.createElement);

    await expect(adapter.exportText('save.json', '{"turn":1}')).resolves.toEqual({
      status: 'error',
      message: 'Save file could not be written.',
    });
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:save-fail');
  });

  it('reports browser picker cancellation', async () => {
    const adapter = createBrowserSaveFileAdapter();
    const inputs: HTMLInputElement[] = [];
    vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
      const element = Document.prototype.createElement.call(document, tagName);
      if (tagName === 'input') {
        inputs.push(element as HTMLInputElement);
        element.click = () => {
          element.dispatchEvent(new Event('cancel'));
        };
      }
      return element;
    }) as typeof document.createElement);

    await expect(adapter.importText()).resolves.toEqual({ status: 'cancelled' });
    expect(inputs[0]?.type).toBe('file');
  });

  it('settles as cancelled when FileReader aborts instead of hanging', async () => {
    const adapter = createBrowserSaveFileAdapter();
    class AbortingFileReader {
      onload: ((event: ProgressEvent<FileReader>) => void) | null = null;
      onabort: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsText(): void {
        this.onabort?.();
      }
    }
    vi.stubGlobal('FileReader', AbortingFileReader);
    try {
      vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
        const element = Document.prototype.createElement.call(document, tagName);
        if (tagName === 'input') {
          const input = element as HTMLInputElement;
          Object.defineProperty(input, 'files', {
            value: [new File(['{}'], 'save.json', { type: 'application/json' })],
          });
          input.click = () => {
            input.dispatchEvent(new Event('change'));
          };
        }
        return element;
      }) as typeof document.createElement);

      await expect(adapter.importText()).resolves.toEqual({ status: 'cancelled' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('settles with an error and detaches handlers when FileReader.readAsText throws synchronously', async () => {
    const adapter = createBrowserSaveFileAdapter();
    const createdReaders: Array<{ onload: unknown; onabort: unknown; onerror: unknown }> = [];
    class ThrowingFileReader {
      onload: ((event: ProgressEvent<FileReader>) => void) | null = null;
      onabort: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        createdReaders.push(this);
      }
      readAsText(): void {
        throw new Error('disk unreadable');
      }
    }
    vi.stubGlobal('FileReader', ThrowingFileReader);
    try {
      vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
        const element = Document.prototype.createElement.call(document, tagName);
        if (tagName === 'input') {
          const input = element as HTMLInputElement;
          Object.defineProperty(input, 'files', {
            value: [new File(['{}'], 'save.json', { type: 'application/json' })],
          });
          input.click = () => {
            input.dispatchEvent(new Event('change'));
          };
        }
        return element;
      }) as typeof document.createElement);

      await expect(adapter.importText()).resolves.toEqual({
        status: 'error',
        message: 'Save file could not be read.',
      });
      const createdReader = createdReaders[0];
      expect(createdReader?.onload).toBeNull();
      expect(createdReader?.onabort).toBeNull();
      expect(createdReader?.onerror).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
