import { isRecord } from '@/kernel/guards';
import { sanitizeHexColor } from '@/kernel/html-safety';
import type { GameState } from './save-state-normalization';

type Civilization = GameState['civilizations'][string];

/** An imported file is untrusted: clean every color before it can reach markup (#1830). */
export function sanitizeImportedSave(state: GameState): GameState {
  const civilizations = Object.fromEntries(Object.entries(state.civilizations).map(([civId, civ]) => {
    // An imported file is not proof of the type: a record may lack its color, or not be a record at all.
    const imported: Partial<Civilization> = civ;
    return [civId, isRecord(imported) && imported.color !== undefined ? { ...civ, color: sanitizeHexColor(imported.color) } : civ];
  }));
  const customCivs = state.settings?.customCivilizations;
  if (!Array.isArray(customCivs)) return { ...state, civilizations };
  const customCivilizations = customCivs.map(def => (
    isRecord(def) && 'color' in def ? { ...def, color: sanitizeHexColor(def.color) } : def
  ));
  return { ...state, civilizations, settings: { ...state.settings, customCivilizations } };
}
