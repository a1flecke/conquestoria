// Persisted per-game id counters (#1361). Leaf: imports nothing. The runtime scan/normalize logic lives in src/kernel/id-counters.ts.

// --- ID Counters ---

export interface IdCounters {
  /**
   * Never set. Every other member is a number, and TypeScript lets a readonly number through as a writable one; this
   * readonly list is what makes published counters unassignable to the `Draft<IdCounters>` an allocator takes (#1976).
   */
  readonly published?: readonly never[];
  readonly nextUnitId:  number;
  readonly nextCityId:  number;
  readonly nextCampId:  number;
  readonly nextQuestId: number;
  readonly nextRouteId?: number;  // defaults to 1 on old saves (optional for back-compat)
  readonly nextPirateFactionId?: number;
  readonly nextNotificationId?: number;
  readonly nextNetworkPlanId?: number;
  readonly nextWarId?: number;
}
