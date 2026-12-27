import type { SaveFileAdapter } from '@/application/ports';
import { isTauriDistribution } from './distribution';
import { createBrowserSaveFileAdapter } from './browser-save-file-adapter';

export async function getSaveFileAdapter(): Promise<SaveFileAdapter> {
  if (isTauriDistribution()) {
    const { createTauriSaveFileAdapter } = await import('./tauri-save-file-adapter');
    return createTauriSaveFileAdapter();
  }

  return createBrowserSaveFileAdapter();
}
