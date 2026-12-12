/**
 * #1922: the first `want` items of `ranked`, in rank order, that pass `isFeasible`, testing at most `maxChecks` of
 * them. A shortlist bounds the work spent on a costly test such as a path search; cutting the ranked list first and
 * testing afterwards instead bounds the candidates, so when the best few all fail, a feasible one further down is
 * never seen. Pure and deterministic: the same ranked list and test give the same result.
 */
export function takeFeasible<T>(
  ranked: Iterable<T>,
  options: { want: number; maxChecks: number; isFeasible: (item: T) => boolean },
): T[] {
  const taken: T[] = [];
  if (options.want <= 0) return taken;
  let checks = 0;
  for (const item of ranked) {
    if (checks >= options.maxChecks) break;
    checks += 1;
    if (!options.isFeasible(item)) continue;
    taken.push(item);
    if (taken.length >= options.want) break;
  }
  return taken;
}
