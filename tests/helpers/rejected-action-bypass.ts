/**
 * #999 — the inverse of #998's `assertPreviewExecutable`: an action the canonical legality
 * check REJECTS must not succeed through any alternate executor capable of producing the same
 * state change. #970 (closed) was exactly this bug — airborne landing and transport unload each
 * implemented their own arrival rule and could place a unit where ordinary movement already
 * refused to. This is the parameterized-executor-list shape #999's own issue body proposes: one
 * denied scenario, every executor in the family attempted against it, every one must refuse.
 */

export interface RejectedActionExecutorAttempt {
  /** Names the executor in a failure message — the function/module that could bypass the rule. */
  executor: string;
  /** Attempts the SAME denied action through this executor. Must report `ok: false` to pass. */
  attempt: () => { ok: boolean; reason?: string };
}

/**
 * Collect all bypasses. For a shared blocker, an unrelated refusal also fails the proof.
 */
export function assertRejectedByEveryExecutor(
  familyLabel: string,
  attempts: ReadonlyArray<RejectedActionExecutorAttempt>,
  expectedReason?: string,
): void {
  if (!attempts.length) throw new Error(`${familyLabel}: no executors attempted`);
  const failures: string[] = [];
  for (const { executor, attempt } of attempts) {
    const result = attempt();
    if (result.ok) {
      failures.push(`${executor} accepted`);
    } else if (expectedReason !== undefined && result.reason !== expectedReason) {
      failures.push(`${executor} refused with ${result.reason ?? 'no reason'}, expected ${expectedReason}`);
    }
  }
  if (failures.length) throw new Error(`${familyLabel}: ${failures.join(', ')}`);
}
