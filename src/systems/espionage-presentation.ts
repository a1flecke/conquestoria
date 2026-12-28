/**
 * Viewer-facing espionage read surface (#1009).
 *
 * The espionage UI may only ask these questions of the subsystem: which
 * missions exist for a completed-tech set, how long each takes, whether it
 * needs a placed spy, and what the success / infiltration odds are. This module
 * is the whitelist of that surface -- it re-exports the readable queries from
 * `espionage-catalog.ts` and `espionage-probability.ts` and nothing else.
 *
 * It deliberately exposes no mutation, no turn processing and no authoritative
 * hidden state. The viewer projection itself is the current player's own
 * `state.espionage[state.currentPlayer]` record, which the panel's view model
 * already reads viewer-scoped; no richer object is handed to the UI.
 *
 * `tests/application/architecture-boundaries.test.ts` asserts that files under
 * `src/adapters/ui/**` import this surface (or `@/domain/roster`) rather than the
 * mutation, mission, counterintelligence or turn modules.
 */
export {
  DEBRIEF_TURNS,
  getAvailableMissions,
  getDebriefDenial,
  getMissionDuration,
  missionRequiresPlacedSpy,
  PROMOTION_XP_THRESHOLD,
} from './espionage-catalog';
export {
  getEspionageModifierBreakdown,
  getSpySuccessChance,
} from './espionage-probability';
// #419: what a viewer has earned about who ran a hostile operation. Takes the viewer id and returns only a tier
// (unknown / suspected / confirmed); the actor is named only by the caller, and only at "confirmed".
export { getOperationAttribution, getGoPublicDenial } from './espionage-counterintel';
