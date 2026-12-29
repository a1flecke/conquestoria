---
paths:
  - "src/adapters/storage/**"
  - "src/application/save-repository.ts"
  - "src/engine/persistence/**"
  - "src/engine/setup/game-state.ts"
  - "src/domain/cities/territory*.ts"
  - "src/domain/cities/city.types.ts"
  - "src/systems/pirate-presentation.ts"
  - "tests/storage/**"
  - "tests/adapters/storage/**"
  - "src/engine/state-invariants/**"
---

# Save Compatibility Rules

Split out of `game-systems.md` (#2005). Why each rule exists: `docs/rules-rationale/game-systems.md` → "Save
compatibility".

## Storage only stores; the orchestrator repairs (#2056)

- `src/adapters/storage` reads and writes what it is given and imports no repair. `src/application/save-repository.ts` repairs before
  every write and after every read, sanitizes imported files, and retires the pre-slot autosave only after a newer one
  has repaired. A new save path goes through it. Tests of real save behaviour use `tests/helpers/saves.ts`.

## Game creation must produce load-canonical state

- When you add a field that a load-path normalizer derives or defaults, set it in `createNewGame` /
  `createHotSeatGame` too, or prove in a test that leaving it absent behaves identically. Auto-save runs on creation
  and `normalizeLoadedState` runs on save and load, so a gap makes the game play differently before its first reload.
- Both creation functions stamp `CURRENT_SAVE_SCHEMA_VERSION`, tag `regionKey` and normalise
  `opponentAI.pressureByCiv`. `regionKey` floods across the horizontal wrap, so comparing two tiles' tags is a valid
  "same landmass?" check.
- `normalizeLandmassKeys` re-tags only a missing key, so a wrong creation-time tag is never repaired: tag only from
  data that cannot change afterwards (terrain).
- Enforced by `tests/storage/new-game-completeness.test.ts`: the ratchet of fields load still adds to a fresh game,
  plus per-field defaults. A new entry there needs a written justification.

## Save schema version and the migration registry move together

- `CURRENT_SAVE_SCHEMA_VERSION` lives in the leaf `src/engine/persistence/save-schema-version.ts` and is re-exported from
  `save-migrations.ts`. Adding `SAVE_MIGRATIONS[N]` bumps it in the same change.
- Enforced by `tests/engine/persistence/save-migrations.test.ts` → "save migration registry integrity (#1004)" (coupling, no gaps
  in `1..CURRENT`, both modules export the same value).

## A persistent `GameState` shape change needs a migration or a proof it does not (#1006)

Adding, removing, renaming, retyping, or changing the optionality of any serialized `GameState` field ships with one of:

1. **An ordered migration and a migration test:** a numbered `SAVE_MIGRATIONS[N]` entry, the version bump, and a
   well-formed case for source version `N-1` in `tests/storage/fixtures/save-compat/manifest.ts` (plus a
   `malformed-repair` case if the migration only scrubs hand-edited corruption). `save-compat-coverage.test.ts` fails
   on a bump without the manifest entry.
2. **A tested proof the change is additive:** the field is optional, every reader tolerates its absence, and a test
   shows a save that predates the field loads and plays a turn unchanged. Extend `new-game-completeness.test.ts` and
   the matrix's field-stripping coverage rather than asserting it in a comment.

## Save compatibility is three registries, not one pile (#1023)

`src/engine/persistence/save-migrations.ts` is composition only; the mechanisms live in `src/engine/persistence/migrations/`:

| Registry | Admission criterion | Runs |
|---|---|---|
| `ordered.ts` → `ORDERED_MIGRATIONS` | The persisted shape changed at schema N and a save below N cannot be read correctly without it. | Once each, ascending, only below current. |
| `compatibility.ts` → `COMPATIBILITY_NORMALIZERS` | A safe default or idempotent conversion for a field legal to be absent at every version. | Every load. |
| `repair.ts` → `CORRUPTION_REPAIRS` | Repairs structurally impossible data the game never writes. | Every load. |

- Never use one registry in place of another. `save-persisted-shape-ratchet.test.ts` fails on a persisted field with
  no version bump and no written exemption.
- A corruption repair that fires on a save the game wrote is a bug in the writer; fix the writer.
- A pass in two registries needs `alsoOrderedMigration: { version, why }`; `save-migration-registries.test.ts` detects
  undeclared dual registration by function identity.
- The unconditional pass order is `migrations/pipeline.ts`; add a new pass to it deliberately, never regroup it.
- `docs/save-compatibility.md` is generated (`UPDATE_SAVE_COMPAT_DOC=1 yarn vitest run
  tests/storage/save-migration-registries.test.ts`) and test-enforced. Never hand-edit it.
- `tests/storage/save-migration-equivalence.test.ts` pins per-key digests of `migrateSaveToCurrent` for every matrix
  fixture. A refactor never needs `UPDATE_MIGRATION_GOLDEN=1`; a deliberate change justifies every moved digest in the PR.
- `tests/storage/save-compat-matrix.test.ts` (intensive selection) runs migrate → normalize → play → save → reload →
  the shared validators in `src/engine/state-invariants/` (re-exported for tests by `tests/helpers/save-state-invariants.ts`). Never stop at asserting
  `migrated.saveSchemaVersion === CURRENT`: that proves the migration ran, not that the save is playable.

## Load-time territory recompute must match live attrition (#1092)

- `normalizeLoadedState` calls `recalculateTerritory` with `reason: 'load'`, and the result must equal the ownership a
  never-reloaded run has at that point.
- `preserveForeignHolders` stays unconditional for `reason: 'founding'` (a new city never takes claimed foreign land).
  For `reason: 'load'` it is narrowed to the tiles `findContradictedForeignHolderTiles` reports; every other tile
  resolves exactly like the live `'turn'` recompute. Never widen the load case back to unconditional.
- Enforced by the `#1092` block in `tests/domain/cities/territory.commands.test.ts`.

## A pirate intel record can be valid with no observed headquarters (#1099)

- `normalizePirateIntel` (`pirate-state-normalization.ts`) drops an entry only when it has neither a valid headquarters nor a
  non-empty `observedUnitIds` (`'rumor'` keeps its `approximateRegion` requirement). Any new validation must accept
  every shape `refreshPirateIntel` can produce.
- Enforced by "preserves a ship-only pirate sighting ... (#1099)" in `tests/adapters/storage/save-manager.test.ts`, across two
  save/reload cycles.
