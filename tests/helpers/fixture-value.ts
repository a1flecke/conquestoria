/** Assert a fixture precondition at the point of use. A missing entry is a test failure. */
export function fixtureValue<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected a fixture entry, received undefined');
  return value;
}
