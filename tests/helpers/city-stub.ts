import type { City } from '@/core/types';

/** A city with only the fields the code under test reads, for tests of presentation code that takes a whole `City`. */
export function cityStub(fields: Partial<City>): City {
  return fields as City;
}
