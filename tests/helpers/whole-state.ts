/** True for a value that is a whole game state, so a `structuredClone` spy can count whole-state copies. */
export function isWholeState(value: unknown): boolean {
  return Boolean(value && typeof value === 'object' && 'civilizations' in value && 'map' in value && 'units' in value);
}
