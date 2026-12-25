/**
 * #2305: the merge gate runs the long sweeps short; `yarn test:deep-sweeps` (also in the manual diagnostics workflow)
 * runs them at full length. One flag for all of them, read only here.
 */
export const DEEP_SWEEPS = process.env.DEEP_SWEEPS === '1';
