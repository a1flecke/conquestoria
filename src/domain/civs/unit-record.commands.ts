/**
 * `state` with `unit` as the record for its own id, whether that adds a unit or replaces one. Every other table, the
 * owner's roster included, stays the caller's job.
 */
export function withUnit<S, U extends { readonly id: string }>(
  state: S & { readonly units: Readonly<Record<string, U>> },
  unit: NoInfer<U>,
): S {
  return { ...state, units: { ...state.units, [unit.id]: unit } };
}
