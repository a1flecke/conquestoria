/**
 * `state` with `city` as the record for its own id, whether that adds a city or replaces one. Every other table, the
 * owner's roster and the map tiles included, stays the caller's job.
 */
export function withCity<S, C extends { readonly id: string }>(
  state: S & { readonly cities: Readonly<Record<string, C>> },
  city: NoInfer<C>,
): S {
  return { ...state, cities: { ...state.cities, [city.id]: city } };
}
