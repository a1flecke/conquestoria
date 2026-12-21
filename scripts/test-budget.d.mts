export interface TestBudgetLedger {
  readonly schemaVersion: 1;
  /** `shardTimingsDigest`: `shardTimingsDigest(ci-test-shards.json files)` as the same profile wrote them. */
  readonly source: { readonly commit: string; readonly timingSource: string; readonly shardTimingsDigest: string };
  /** file (repo-relative) -> test key (`suite > … > test`) -> profiled duration in ms */
  readonly tests: Readonly<Record<string, Readonly<Record<string, number>>>>;
}

export interface CollectedTest {
  readonly key: string;
  readonly timeout: number;
}

export interface ProfiledTest {
  readonly file: string;
  readonly names: readonly string[];
  readonly duration: number;
  readonly timeout: number;
  readonly state: string | undefined;
}

export declare const VITEST_DEFAULT_TIMEOUT_MS: number;
export declare const PROFILE_HEADROOM: number;
export declare const BUDGET_FLOOR_MS: number;
export declare function requiredTimeoutMs(profiledMs: number): number;
export declare function needsExplicitBudget(profiledMs: number): boolean;
export declare function testBudgetKey(names: readonly string[]): string;
export declare function suggestedSimTimeoutArgument(profiledMs: number): number;
export declare function findTestBudgetViolations(
  file: string,
  collected: readonly CollectedTest[],
  ledgerForFile: Readonly<Record<string, number>> | undefined,
): string[];
export declare function buildTestBudgetLedger(
  rows: readonly ProfiledTest[],
  source: TestBudgetLedger['source'],
): TestBudgetLedger;
export declare function findProfileBudgetViolations(rows: readonly ProfiledTest[], ledger: TestBudgetLedger): string[];
export declare function shardTimingsDigest(files: Readonly<Record<string, number>>): string;
