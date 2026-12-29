import type {
  EmergencyCapsuleTextWriteResult,
  EmergencyRecoveryNotice,
} from '@/application/ports';

/**
 * Raw synchronous `localStorage` adapter for compressed emergency save capsules (#2458 M1.4).
 *
 * Storage-only boundary (#2056): this adapter reads and writes raw encoded strings without
 * parsing or repairing `GameState`. Encoding, decoding, validation, and boot promotion live
 * in `src/engine/persistence/emergency-save-capsule.ts` and `src/application/save-repository.ts`.
 */

export const EMERGENCY_AUTOSAVE_KEY = 'conquestoria-emergency-autosave';
const LEGACY_LOCALSTORAGE_AUTOSAVE_KEY = 'conquestoria-autosave';

let pendingRecoveryNotice: EmergencyRecoveryNotice | null = null;

function getLocalStorageOrNull(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

function isQuotaError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = 'name' in error ? String(error.name) : '';
  const code = 'code' in error ? Number(error.code) : -1;
  return name === 'QuotaExceededError'
    || name === 'NS_ERROR_DOM_QUOTA_REACHED'
    || code === 22
    || code === 1014;
}

export function readEmergencyCapsuleTextSync(): string | null {
  const storage = getLocalStorageOrNull();
  if (!storage) return null;
  try {
    return storage.getItem(EMERGENCY_AUTOSAVE_KEY);
  } catch {
    return null;
  }
}

export function writeEmergencyCapsuleTextSync(capsuleText: string): EmergencyCapsuleTextWriteResult {
  const storage = getLocalStorageOrNull();
  if (!storage) {
    return {
      ok: false,
      code: 'storage-unavailable',
      message: 'Browser localStorage is unavailable for emergency backup.',
    };
  }

  try {
    if (storage.getItem(EMERGENCY_AUTOSAVE_KEY) === capsuleText) {
      return { ok: true, status: 'unchanged' };
    }
  } catch {
    return {
      ok: false,
      code: 'storage-unavailable',
      message: 'Browser localStorage could not be read for emergency backup.',
    };
  }

  try {
    storage.setItem(EMERGENCY_AUTOSAVE_KEY, capsuleText);
    return { ok: true, status: 'written' };
  } catch (firstError) {
    if (isQuotaError(firstError)) {
      // Free space occupied by the redundant uncompressed legacy mirror and retry once.
      // IndexedDB durable saves and any prior emergency capsule are never deleted before retry.
      let evictedLegacy = false;
      try {
        if (storage.getItem(LEGACY_LOCALSTORAGE_AUTOSAVE_KEY) !== null) {
          storage.removeItem(LEGACY_LOCALSTORAGE_AUTOSAVE_KEY);
          evictedLegacy = true;
        }
      } catch {
        // Ignore cleanup failure; fall through to quota error reporting.
      }
      if (evictedLegacy) {
        try {
          storage.setItem(EMERGENCY_AUTOSAVE_KEY, capsuleText);
          return { ok: true, status: 'written' };
        } catch (retryError) {
          console.warn(
            '[save] emergency capsule write exceeded storage quota after evicting legacy mirror:',
            retryError instanceof Error ? retryError.message : retryError,
          );
          return {
            ok: false,
            code: 'quota-exceeded',
            message: 'Browser storage quota prevented saving the emergency backup.',
          };
        }
      }
      console.warn(
        '[save] emergency capsule write exceeded storage quota:',
        firstError instanceof Error ? firstError.message : firstError,
      );
      return {
        ok: false,
        code: 'quota-exceeded',
        message: 'Browser storage quota prevented saving the emergency backup.',
      };
    }

    console.warn(
      '[save] emergency capsule write failed:',
      firstError instanceof Error ? firstError.message : firstError,
    );
    return {
      ok: false,
      code: 'storage-unavailable',
      message: firstError instanceof Error ? firstError.message : 'Emergency backup storage write failed.',
    };
  }
}

export function clearEmergencyCapsuleTextSync(): void {
  const storage = getLocalStorageOrNull();
  if (!storage) return;
  try {
    storage.removeItem(EMERGENCY_AUTOSAVE_KEY);
  } catch {
    console.warn('[save] emergency capsule could not be cleared');
  }
}

export function recordEmergencyRecoveryNotice(notice: EmergencyRecoveryNotice): void {
  pendingRecoveryNotice = notice;
}

export function consumeEmergencyRecoveryNotice(): EmergencyRecoveryNotice | null {
  const current = pendingRecoveryNotice;
  pendingRecoveryNotice = null;
  return current;
}
