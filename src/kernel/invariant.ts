/**
 * Runtime invariant contracts and exhaustiveness checks (#1994).
 *
 * Typed denials cover expected refusals (`{ ok: false, reason }`); `invariant()` covers
 * "this must never happen" postconditions and internal consistency contracts:
 *   - In development, tests, and e2e, a broken invariant throws `InvariantError` immediately
 *     so regressions surface at the exact line. Under Node (Vitest, `tsx`, Playwright fixtures)
 *     that is the default unless `NODE_ENV === 'production'`; in the browser the composition
 *     root installs it from `import.meta.env.DEV` (`installInvariantThrowDefault`).
 *   - In production builds, it records the violation to a bounded in-memory buffer and
 *     notifies any registered diagnostics sink (wiring point for #1997) without crashing
 *     a player's campaign.
 */

export class InvariantError extends Error {
  readonly context?: Readonly<Record<string, unknown>>;

  constructor(message: string, context?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = 'InvariantError';
    this.context = context;
  }
}

export interface InvariantViolationRecord {
  readonly message: string;
  readonly context?: Readonly<Record<string, unknown>>;
}

export type InvariantViolationSink = (record: InvariantViolationRecord) => void;

// No `import.meta` here: Playwright e2e specs import `game-state` (and transitively `unit-removal.commands`)
// under Node's CommonJS loader, where `import.meta` is a SyntaxError (see `geo-map-asset-fetcher.ts`).
// Under Node the default is to throw unless `NODE_ENV === 'production'`. In the browser there is no
// `process`, so the default is to record until `bootstrap` installs the Vite build's DEV flag.
const nodeEnv = (globalThis as { readonly process?: { readonly env?: { readonly NODE_ENV?: string } } }).process?.env;
let defaultThrowOnInvariant = nodeEnv !== undefined && nodeEnv.NODE_ENV !== 'production';

const MAX_RECORDED_VIOLATIONS = 64;
const recordedViolations: InvariantViolationRecord[] = [];
let violationSink: InvariantViolationSink | null = null;
let throwOverride: boolean | null = null;

/** Registers a sink (e.g. diagnostics journal #1997) notified when a production invariant fails. */
export function setInvariantViolationSink(sink: InvariantViolationSink | null): void {
  violationSink = sink;
}

/** Installed by the composition root: throw in dev/e2e browser builds, record in production builds. */
export function installInvariantThrowDefault(throwOnViolation: boolean): void {
  defaultThrowOnInvariant = throwOnViolation;
}

/** Test hook to exercise both throw (dev/test) and record (prod) behavior deterministically. */
export function setInvariantThrowOverride(override: boolean | null): void {
  throwOverride = override;
}

export function getRecordedInvariantViolations(): readonly InvariantViolationRecord[] {
  return recordedViolations;
}

export function clearRecordedInvariantViolations(): void {
  recordedViolations.length = 0;
}

/**
 * Asserts a contract that must always hold. Throws `InvariantError` in dev/test/e2e;
 * records the violation in production builds.
 */
export function invariant(
  condition: unknown,
  message: string,
  context?: Readonly<Record<string, unknown>>,
): asserts condition {
  if (condition) return;
  const shouldThrow = throwOverride ?? defaultThrowOnInvariant;
  if (shouldThrow) {
    throw new InvariantError(message, context);
  }
  const record: InvariantViolationRecord = context ? { message, context } : { message };
  if (recordedViolations.length >= MAX_RECORDED_VIOLATIONS) {
    recordedViolations.shift();
  }
  recordedViolations.push(record);
  violationSink?.(record);
}

/** Exhaustiveness helper for discriminated unions; unreachable at compile time and throws if reached at runtime. */
export function assertNever(value: never, message?: string): never {
  throw new InvariantError(message ?? `Unexpected exhaustive branch value: ${String(value)}`);
}

/** Own-key membership check for plain-object state tables (safe under strict no-unnecessary-condition). */
export function hasOwnKey<T extends object>(record: T, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}
