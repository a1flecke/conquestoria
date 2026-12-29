import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { migrateSaveToCurrent, CURRENT_SAVE_SCHEMA_VERSION } from '@/engine/persistence/save-migrations';
import type { GameState } from '@/core/types';
import { SAVE_COMPAT_MATRIX } from './fixtures/save-compat/manifest';
import { unionPersistedShape } from './fixtures/save-compat/persisted-shape';

/**
 * #1023 — the persisted-save-shape ratchet.
 *
 * #1006's coverage meta-test fires when `CURRENT_SAVE_SCHEMA_VERSION` is bumped
 * without a compatibility-matrix case. It is blind to the opposite failure, and
 * that opposite failure is the whole reason #1023 exists:
 *
 *   A developer adds a persisted `GameState` field, does NOT bump the schema
 *   version, and instead quietly defaults it in the unconditional normalizer
 *   tail. The save loads, nothing throws, and the fact that a versioned
 *   migration was never written is invisible.
 *
 * This test makes that visible. The set of persisted field paths is snapshotted;
 * changing it fails until you do one of:
 *
 *   1. Bump `CURRENT_SAVE_SCHEMA_VERSION` and add the ordered migration —
 *      `save-compat-coverage.test.ts` then forces a matrix fixture too; or
 *   2. Add the path to `ADDITIVE_WITHOUT_MIGRATION` below **with a written
 *      reason** explaining why old saves need no migration for it.
 *
 * Regenerate the snapshot (only alongside one of the two above) with:
 *
 *   UPDATE_PERSISTED_SHAPE=1 yarn vitest run tests/storage/save-persisted-shape-ratchet.test.ts
 */

const SHAPE_PATH = resolve(process.cwd(), 'tests/storage/fixtures/save-compat/persisted-shape-snapshot.json');
const UPDATING = process.env.UPDATE_PERSISTED_SHAPE === '1';

/**
 * Paths deliberately introduced without a numbered migration, each with the
 * reason old saves need none. Adding an entry here is a review checkpoint, not
 * a formality: it is a claim that every reader tolerates the field's absence.
 *
 * Empty today — every persisted field currently in the snapshot predates this
 * ratchet. The first entry will be added by whoever first ships an additive
 * field under rule (2) of `.claude/rules/save-compatibility.md` → "A persistent
 * GameState shape change needs a migration or a proof it does not (#1006)".
 */
const ADDITIVE_WITHOUT_MIGRATION: Readonly<Record<string, string>> = {
  // #1507 MR10 — the frozen soft-material snapshot is optional. An old save has no soft term;
  // every reader (production-cost context, projection, release/spend) treats absence as "normal
  // cost", and the next head activation writes the field. No old data needs reinterpretation.
  'cities.*.productionMaterials.softTerms': '#1507 MR10 — additive optional frozen soft term; absent means normal cost, every reader tolerates absence.',
  // #1508 MR11 — both are optional. A save with no seller policy has no offer source, and a save
  // with no market snapshot simply refreshes on the next round; every reader uses `?? []`/optional
  // chaining and the engine treats absence as "no offers". `save-persistence.test.ts` round-trips a
  // populated policy/snapshot/cursor/procurement state through the real save-file path.
  'commercePermissions.resourcePolicies': '#1508 MR11 — additive optional good-keyed seller policies; absent means no seller policy, every reader tolerates absence.',
  'commerceMarket': '#1508 MR11 — additive optional once-per-round offer snapshot; absent means no snapshot, the engine refreshes on the next round.',
  // #1509 MR12 — route terms and the paid in-transit manifest are optional. A pre-MR12 route has
  // neither, so it simply buys nothing; every reader uses optional chaining. The manifest items are
  // persisted claims, and `save-persistence.test.ts` round-trips a populated route through the real
  // save-file path.
  'marketplace.tradeRoutes[].procurement': '#1509 MR12 — optional standing import orders; absent means no imports.',
  'marketplace.tradeRoutes[].manifest': '#1509 MR12 — optional owned in-transit cargo; absent means no manifest.',
  'marketplace.tradeRoutes[].manifest.items': '#1509 MR12 — optional manifest item list; absent with no manifest.',
  // #1125 — the shipment regression round-trips an older manifest and settles its stock normally.
  // Only newly loaded freight stock can acquire a marker, and only home settlement adds a receipt.
  'marketplace.tradeRoutes[].manifest.freightVoyage': '#1125 — optional provenance captured at loading; absent means delivery can proceed without historical evidence.',
  'freightVoyageReceipts': '#1125 — optional settled freight history; absent means no passage voyages recorded.',
  'winners': '#1125 — optional co-winner list for Legacy Pact victories; absent on solo victories and old saves.',
  'legacyVictory': '#1125 — optional Legacy Victory milestone chronicle; absent before any civ reaches Stage 1, every reader tolerates absence.',
  'legacyVictory.milestonesByCiv': '#1125 — optional per-civ Legacy Victory milestone map; absent means stage 0.',
  'commerceMarket.procurementByCiv.*.roundBudget': '#1509 MR12 — optional shared budget; absent means no route budget cap.',
  'commerceMarket.procurementByCiv.*.spentThisTurn': '#1509 MR12 — optional spend counter; absent means zero spent.',
  // #1511 MR14 — delivered luxury coverage and its optional service metadata. A pre-MR14 save has
  // none; every reader treats absence as no delivered coverage. `save-persistence.test.ts`
  // round-trips a populated coverage record and a service manifest item.
  'luxuryServiceByCiv': '#1511 MR14 — optional delivered luxury coverage; absent means no coverage.',
  'marketplace.tradeRoutes[].manifest.items[].serviceTurns': '#1511 MR14 — optional service-bundle duration; absent means a stored-goods manifest item.',
  'marketplace.tradeRoutes[].procurement.detourRounds': '#1513 MR16 — optional per-route detour allowance; absent means the existing maximum.',
  'commercePermissions.resourcePolicies[].serviceAllotments': '#1511 MR14 — optional luxury export service allotment; absent means no foreign service.',
  // #1512 MR15 — fuel posture, one-time startup marker and per-round fallback list are optional.
  // Absence means balanced posture, no startup grant yet, and no fallback (the normal allocation path
  // writes all three). `save-persistence.test.ts` proves the startup allowance is granted once only.
  'fuelConservationByCiv': '#1512 MR15 — optional national fuel posture; absent means balanced.',
  'fuelStartupGrantedByCiv': '#1512 MR15 — optional one-time startup marker; absent means the load grants once, then marks it.',
  'cities.*.fuelFallbackBuildingIds': '#1512 MR15 — optional per-round fallback list; absent means no fallback recorded.',
  // Long-pre-existing optional `Unit` fields (the naval transport ⇔ land cargo
  // dual reference). They predate this ratchet; no matrix fixture had a loaded
  // transport until #1000's `cargo-reciprocity` malformed-repair case, which is
  // the first to populate them. A save with no loaded transport simply has
  // neither key, and every reader guards with `?? []` / `!unit.transportId`
  // (~80 sites) — so an old save needs no migration for them.
  'units.*.cargoUnitIds': '#1000 — pre-existing optional Unit field; absent on any save with no loaded transport; all readers tolerate absence.',
  'units.*.transportId': '#1000 — pre-existing optional Unit field; absent on any save with no embarked land unit; all readers tolerate absence.',
  // #1098 — createNewGame/createHotSeatGame now stamp five previously-absent
  // fields at `{}` directly, matching what their own unconditional load-time
  // normalizers already defaulted them to (normalizeThreatPressureDefaults,
  // normalizeGeneratedGenerals, migrateCircularManufacturingChoices), so a fresh
  // game's first autosave-then-reload is no longer a real state change. Three of
  // the five (nationalProjectChoices, generatedGenerals,
  // resurgentCampCooldownByCivLandmass) were already present in the checked-in
  // snapshot from an existing matrix fixture that reaches a non-empty value, so
  // only these two are genuinely new paths here. Every reader already tolerates
  // absence via `?? {}` optional chaining (unchanged by this fix) — old saves
  // need no migration, since the existing unconditional normalizers keep
  // defaulting them exactly as before.
  'pirateFleets': '#1098 — now stamped at {} by both creation functions; every reader already tolerates absence via `?? {}`.',
  'pirateFleetCooldownByCivLandmass': '#1098 — now stamped at {} by both creation functions; every reader already tolerates absence via `?? {}`.',
  // #1086 — a new sibling map on OpponentAIState (`nationalIntentByCiv`), added the
  // identical way `pressureByCiv`/`majorCivs` themselves were: `createEmptyOpponentAIState`
  // defaults it to `{}`, `normalizeOpponentAIState` (which already runs unconditionally on
  // every load, per game-state.ts's own doc comment) rebuilds it entry-by-entry with full
  // validation, and every downstream reader already goes through optional chaining
  // (`state.opponentAI?.nationalIntentByCiv[civId]?.current ?? 'develop'` in
  // ai-production.ts; `state.opponentAI?.nationalIntentByCiv[civId] ?? null` in
  // ai-prepared-turn.ts). A pre-#1086 save has no key at all, normalizes to `{}`, and the
  // very next AI round populates every living AI major's entry exactly like `majorCivs`
  // already does for a civ with no portfolio yet — old saves need no migration for it.
  'opponentAI.nationalIntentByCiv': '#1086 — new OpponentAIState sibling map, self-normalizing exactly like majorCivs/pressureByCiv; every reader tolerates absence via optional chaining and a sensible default.',
  // #988 — a civ's own declared war goal against a specific opponent. Absent
  // means "no declared goal" (a pre-existing war loads exactly as before);
  // every reader (war-goal-system.ts, city-capture-system.ts,
  // civilization-elimination-system.ts, basic-ai.ts, diplomacy-panel.ts) goes
  // through `?.` optional chaining. `makePeace` and civilization elimination
  // both already clear it, so it can never persist stale across a war ending
  // or a civ dying — old saves need no migration to introduce it.
  'civilizations.*.diplomacy.warGoals': '#988 — new optional DiplomacyState field; absent means no declared goal; every reader tolerates absence via optional chaining.',
  // #991 — a new optional IdCounters field, following the exact established
  // pattern of nextRouteId/nextPirateFactionId/nextNotificationId/
  // nextNetworkPlanId (all pre-date this ratchet, so none needed a written
  // exemption; this is the first NEW counter added since). ID_COUNTER_SPECS's
  // own `scanMax`/`initial` entry (src/kernel/id-counters.ts) makes
  // normalizeIdCounters -- the existing unconditional load-time pass every
  // counter already goes through -- backfill it for any pre-#991 save with no
  // reconstruction gap: no war record can exist on a save older than this
  // field, so scanning finds no `war-*` ids and the counter correctly starts
  // at 1, identical to a fresh game.
  // #883 — a ship's accumulated operating-away-from-port history. Absent means "fully ready",
  // which is exactly what every pre-#883 ship is: every reader goes through `readAwayTurns`
  // (naval-endurance.queries.ts), which also treats a negative / NaN / non-numeric value as ready, so
  // neither an old save nor a hand-edited one can strand a navy depleted.
  // `tests/domain/units/naval-operations.test.ts` proves an old save loads and processes a turn unchanged.
  'units.*.navalOps': '#883 — new optional Unit field; absent means ready; a tolerant reader treats malformed values as ready.',
  // #884 — an aircraft's accumulated mission strain. Absent means "fully ready", which is exactly
  // what every pre-#884 aircraft is; every reader goes through `readStrain` (air-readiness.queries.ts),
  // which treats negative / NaN / non-numeric values as ready. `tests/domain/units/air-readiness.test.ts`
  // pins the malformed-value case and the fresh-aircraft default.
  'units.*.airStrain': '#884 — new optional Unit field; absent means ready; a tolerant reader treats malformed values as ready.',
  // #1238 — the Council's "Since your last turn" baseline: a per-civ digest of the viewer's own
  // last assessment, written only when a human ends their turn (`recordAssessmentDigest`, called
  // from `turn-flow-controller.ts`'s `endTurn`). Absent means "no previous assessment", which is
  // exactly what every pre-#1238 save is: the only readers go through `readAssessmentDigest`
  // (assessment-history.ts), which validates the shape and treats a missing, malformed or
  // future-turn digest as no history, so the section simply stays hidden until the first end of
  // turn writes one. No round phase, AI or other system reads or writes it. It is a teardown area
  // for civ elimination (`ELIMINATED_CIV_AREAS`). `tests/storage/assessment-digest-save.test.ts`
  // proves an old save loads, hides the section and processes a turn unchanged, that the digest
  // round-trips through the real saveGame/loadGame path, and that malformed values are ignored.
  // No fixture contains the field (the matrix runs rounds, not the app's end-turn), exactly like
  // `councilMemory`, so this entry is the written proof rather than a snapshot path.
  'assessmentDigestByCiv': '#1238 — new optional per-civ digest; absent means no history; a validating reader treats malformed values as no history; only a human ending their turn writes it.',
  'idCounters.nextWarId':'#991 — new optional IdCounters field; self-normalizing via the existing ID_COUNTER_SPECS/normalizeIdCounters mechanism, same as every other optional counter.',
  // #1338 — the light-only Imperial Levy. Both fields are optional and absent by
  // default; every reader goes through city-levy-system (getCityLevyGoldBonus /
  // getCityLevyUnrestAmount / isCityHeldByRecentConquest), which treat absence as
  // "no levy" / "never changed". The only writer is setCityLevy, and normalizeCityLevies
  // / the capture path clear them. No fixture sets them (the matrix runs rounds, not
  // the city-panel command), so these entries are the written proof rather than a
  // snapshot path. tests/systems/faction-system.test.ts and economy-system.test.ts
  // prove an absent-field city loads and processes turns unchanged, that the exact
  // gold/unrest deltas apply, and that capture/expiry clear the state.
  'cities.*.levy': '#1338 — new optional per-city light levy; absent means none; every reader treats absence as no levy; only setCityLevy writes it.',
  'cities.*.levyChangedTurn': '#1338 — new optional per-city levy lock turn; absent means never changed; every reader tolerates absence.',
  // #1766 — answered border confrontations (promises and their outcomes). The field is optional and stamped at []
  // by both creation functions; every reader goes through `getBorderConfrontations(state)` which uses `?? []`, so a
  // pre-#1766 save simply has no confrontation history. A pending demand already lived in the existing
  // `pendingDiplomacyRequests` queue (new kind `withdrawal`, validated by the load-time table), and no old data needs
  // reinterpretation. `tests/systems/border-confrontation.test.ts` proves an absent field loads and processes turns.
  'borderConfrontations': '#1766 — additive optional confrontation history; absent means none; every reader uses ?? [].',
  // #1693 — Grand Contests. Both fields are optional and every reader tolerates absence: the flag reads absent as
  // off, and processGrandContestsTurn creates the empty calendar on the first turn the flag is on (an old save simply
  // starts the calendar then). No old data needs reinterpretation. No fixture enables the flag, so these entries are
  // the written proof; tests/storage/grand-contest-save-continuity.test.ts plays an old save with the flag on, round-trips
  // a mid-window contest through the real save-file path, and checks N+M continuity.
  'grandContests': '#1693 — additive optional contest calendar; absent means none yet; created on the first flag-on turn.',
  'settings.grandContests': '#1693 — additive optional feature flag; absent reads as off.',
  // #2254 — multi-theater operational slots alongside `primaryPlan` on MajorCivPlanPortfolio.
  // Optional and omitted when empty; every reader uses `?? []`, and `normalizeOpponentAIState`
  // validates each entry with the identical `normalizePlan` rules as `primaryPlan`. An old save
  // has no `secondaryPlans` key, loads unchanged, and populates concurrent theaters on its next
  // AI planning round.
  'opponentAI.majorCivs.*.secondaryPlans': '#2254 — additive optional concurrent theater plans; absent means single primaryPlan only; every reader uses ?? [].',
};

describe('#1023 persisted-save-shape ratchet', () => {
  // Union across every matrix fixture: one save never exercises every optional
  // branch (a game with no crises contributes no `activeCrises.*` paths).
  const migrated: GameState[] = SAVE_COMPAT_MATRIX.map(testCase => migrateSaveToCurrent(testCase.build()));
  const actual = unionPersistedShape(migrated);

  if (UPDATING) {
    it('regenerates the persisted-shape snapshot (UPDATE_PERSISTED_SHAPE=1)', () => {
      writeFileSync(SHAPE_PATH, `${JSON.stringify({ schemaVersion: CURRENT_SAVE_SCHEMA_VERSION, paths: actual }, null, 2)}\n`);
      expect(existsSync(SHAPE_PATH)).toBe(true);
    });
    return;
  }

  const snapshot = JSON.parse(readFileSync(SHAPE_PATH, 'utf8')) as { schemaVersion: number; paths: string[] };

  it('the snapshot was taken at the current schema version', () => {
    // If these diverge, the schema moved without the shape being re-checked.
    expect(snapshot.schemaVersion).toBe(CURRENT_SAVE_SCHEMA_VERSION);
  });

  it('no persisted field appeared without a migration or a written additive exemption', () => {
    const known = new Set([...snapshot.paths, ...Object.keys(ADDITIVE_WITHOUT_MIGRATION)]);
    const added = actual.filter(path => !known.has(path));

    expect(added, added.length === 0 ? '' : [
      'New persisted GameState field(s) with no ordered migration and no written exemption:',
      ...added.map(path => `  + ${path}`),
      '',
      'Do ONE of:',
      `  1. Add the ordered migration and bump CURRENT_SAVE_SCHEMA_VERSION (currently ${CURRENT_SAVE_SCHEMA_VERSION}),`,
      '     then regenerate with UPDATE_PERSISTED_SHAPE=1. save-compat-coverage.test.ts will',
      '     then require a matrix fixture for the new version too.',
      '  2. If old saves genuinely need no migration, add each path to',
      '     ADDITIVE_WITHOUT_MIGRATION in this file with the reason, and regenerate.',
      '',
      'Defaulting the field in the unconditional normalizer tail INSTEAD of doing one of',
      'those is the exact substitution #1023 exists to prevent.',
    ].join('\n')).toEqual([]);
  });

  it('no persisted field vanished without the snapshot being updated', () => {
    const present = new Set(actual);
    const removed = snapshot.paths.filter(path => !present.has(path));

    expect(removed, removed.length === 0 ? '' : [
      'Persisted GameState field(s) disappeared from every fixture:',
      ...removed.map(path => `  - ${path}`),
      '',
      'Removing a persisted field is also a save-compatibility change. Either it is',
      'a fixture-coverage regression (the field still exists but nothing exercises it',
      'any more — fix the fixture), or it is a real removal that needs a migration and',
      'a regenerated snapshot.',
    ].join('\n')).toEqual([]);
  });
});
