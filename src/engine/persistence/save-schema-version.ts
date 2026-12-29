/**
 * The schema and envelope versions a save written by the current build carries.
 *
 * Extracted to its own zero-dependency leaf module (#1004) so that
 * `createNewGame` can stamp a fresh game with it without importing the whole
 * `save-migrations` graph (which pulls in most of `src/systems`). A brand-new
 * game is, by definition, already at the current schema — leaving
 * `saveSchemaVersion` undefined made `readSchemaVersion()` fall back to 0 and
 * run the entire historical migration chain over it on the first save.
 *
 * Bump `CURRENT_SAVE_SCHEMA_VERSION` in the same change that adds
 * `SAVE_MIGRATIONS[<this value>]`.
 */
export const CURRENT_SAVE_SCHEMA_VERSION = 44;

/** Outer persistence envelope format version (#2455 M1.1). */
export const CURRENT_SAVE_ENVELOPE_VERSION = 1;

/** Hard upper bound on serialized save text length before JSON.parse (#2455 M1.1). */
export const MAX_SAVE_PAYLOAD_CHARS = 32_000_000;
