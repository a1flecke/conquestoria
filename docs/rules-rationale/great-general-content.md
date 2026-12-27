# Great General presentation: the long forms

Moved out of `.claude/rules/great-general-content.md` (#2005); the rule keeps the instructions. A snapshot: code and
tests are authoritative. The portrait provenance notes (per-image generator, licence review status) are kept here
verbatim because the rule points at them; `design/general-portraits/*.provenance.json` is the record per image.

## Presentation identity: one resolver, original crest art (#889)

A General's *look* is a third layer, separate from `descriptor` and `GeneralProfile`:

| Layer | File | Purpose |
|---|---|---|
| presentation identity | `src/systems/great-general-presentation.ts` (`getGeneralPresentation`, `getGeneralIdentityForUnit`) | Which crest (emblem, field shape, two colours, era pips) a General is drawn with. Pure data derived from the definition, never persisted. |
| crest art | `src/adapters/ui/general-portrait-glyphs.ts` + `src/adapters/ui/general-portrait.ts` (`createGeneralPortrait`) | Original geometric vector emblems drawn for this game, rendered with `createElementNS` (never `innerHTML`). |

- **Every surface asks the one resolver.** The candidate chooser, the selected-unit panel, the command previews (Rally / Seize / Last
  Stand, incl. the Final Command notice) and the Hall of Fame (view-model `presentation`, then the card) all render
  `getGeneralPresentation(definition)`. Do not read `portraitIcon` for display any more; it survives only as `fallbackIcon`, shown if a
  crest cannot be drawn, and in saves.
- **A new authored General needs one `AUTHORED_CRESTS` row.** `great-general-presentation.test.ts` fails when a roster id has no row, when a
  row is stale, and when two Generals share `(motif, shape, primary colour)`. A new motif is one entry in `GENERAL_GLYPHS`.
- **Generated officers (#888)** take their emblem and colours from their culture family and their era tier from `era`; they never carry an
  authored crest (`source: 'generated'`).
- **Honesty.** These are heraldic crests, not portraits or likenesses, and nothing player-facing or in the docs may call them historical
  imagery or hand-painted art. A real painted portrait set replaces the resolver's output, not the four surfaces.
- **Retirement moment.** `general:retired` carries `generalDefinitionId`; the registrar queues one `GeneralRetirementMomentItem` for the
  *viewing* owner through `CeremonyCoordinator.enqueueGeneralRetirement` (queued behind other ceremonies, deduped, dropped on a hot-seat
  handoff, no-op after victory). The ceremony has no animation and no audio of its own, so reduced motion and mute need no special case.

## Ability moments (#889)

Rally, Seize the Moment and Last Stand are visible moments, not silent state changes. The whole thing is presentation: nothing
here changes a mechanic, a charge, a cooldown or a save.

| Piece | Where | Rule |
|---|---|---|
| What happened | `describeGeneralAbilityMoment(kind, before, after, generalUnitId)` (`src/systems/great-general-ability-presentation.ts`, contract in `src/core/types/general-presentation.ts`) | Derived from the markers the command itself wrote on units (`rallyProtectedThisRound`, `seizeGrantedBy` — the #1807 grant: `SEIZE_GRANT_MOVEMENT_POINTS` movement point(s) while the marker is same-turn and unspent, gated by `canSpendUnitAction`, never a `hasActed` clear, `lastStandHold`), so a command that changed nothing is `null` and is never celebrated. Colours come from the one presentation resolver. |
| Announced | `general:command-used` on the bus, emitted by the controller **after** `session.commit` (`selection-commands-general.ts`, `map-pending-intent.ts`) | Only the viewing owner's moment is shown (`register-general-presentation.ts`); a hot-seat handoff drops the map effect (`isPresentationSuppressed`); the toast is own-input feedback. |
| Observed | `general:ai-command-used` on the AI round bus, emitted by `processAIGeneralCommand` after a command changed the state | The AI path is feedback only: the effect is shown only where the viewing seat can see the General's hex, affected hexes are filtered to those currently visible, and no toast, name or summary is shown. A hot-seat handoff drops it. An ineffective or refused command emits nothing. |
| Drawn | `RenderLoop.playGeneralAbility` -> `playEffect` -> `src/adapters/renderer/general-ability-effects.ts` | Each ability has its own shape (rally rings and a plus mark, seize rays, last-stand closing ring and hex shield, final command gold double ring). Reduced motion draws one steady ring. The timeline owns time; the drawing reads only `progress`. |
| Held | `drawLastStandHoldMarkers` | A steady outline under every **visible** stack holding a live `lastStandHold`. State-derived (no new data), so it vanishes on expiry or the one survival save. A rival's hold appears only where its units are already visible. |
| Survival save | `general:last-stand-held`, emitted by `applyCombatOutcomeToState` when a bus is given | Every executor, human or AI. The owner is told in words; a rival's save is an effect only where the viewer can see the hex, with no name or text. |
| Breach (#939) | `breach` kind in `describeGeneralAbilityMoment` (derived from the `City.breach` the command wrote, so the moment's hex is the city); `general-breach` effect (shock ring plus cracks); `drawBreachedCityMarkers` leaves steady cracks on a breached city for as long as it is open, shown to the owner, the breacher and anyone who can currently see the city | A signature command of the Siegemaster specialty (`balance-great-general-specialties.md` "Breach the Walls"); it adds no unit markers, so `touchedUnits` does not apply |
| Heard | `SfxDirector` (`general:command-used`, `general:ai-command-used`, `general:last-stand-held`, `general:retired`) with `GENERAL_COMMAND_SFX` (`src/adapters/audio/sfx-catalog.ts`) | Five cues, one per ability (Breach's is a falling sub-bass drop over a siege impact, `general-breach.ogg`) plus one shared by Final Command and retirement (a Final Command plays the final cue *instead of* the ability cue). The command and retirement cues are heard only by the owning seat while it is the viewing seat; an AI activation and the survival save are heard only where the viewer can see the hex. All gating, mute and volume are the existing `canPresentTo` + mixer path; the cues are Kenney CC0 derivatives built by `scripts/generate-general-command-sfx.sh` (`src/adapters/audio/general-command-audio-sources.ts`, `AUDIO-CREDITS.md`). Recruitment stays silent on purpose. |

AI activations (#1522): an AI General's Rally / Seize / Last Stand is captured from the same before/after state and emitted
as `general:ai-command-used` on the AI round's bus. The presentation registrar shows the map effect only when the General's
own hex is visible to the viewing seat, filters affected hexes to those currently visible, and shows no toast or owner-only
text; `SfxDirector` plays the same ability or final-command cue under the same visibility and `canPresentTo` gating. An
unseen, ineffective or refused command produces no effect, sound or text.

A new ability adds a `GeneralAbilityKind`, its effect in `general-ability-effects.ts` (a distinct shape, plus the static
variant), and a `touchedUnits` row; never a General-ID branch.

## Portrait images (#889)

Some Generals also have a small portrait drawn inside their crest (`src/systems/great-general-portraits.ts`, one catalog row per General,
files in `public/images/generals/`). A General with no row keeps the emblem; generated officers never get a portrait.

- **Sources, and only these.** (a) A **public-domain** artwork on Wikimedia Commons where a good small-size portrait exists (a painting or
  engraving, not a photo of a bust, mosaic or relief). (b) Otherwise an image **generated from an original description** with DeepAI's
  text-to-image tool: imaginary or placeholder commanders, and historical figures whose surviving images are busts, mosaics or stylised
  reliefs that do not read as people at 40 px (Caesar, Alexander, Hannibal, Ramesses, Nebuchadnezzar and others). Never CC BY-SA / NC /
  unknown-licence files (photos of statues and reliefs included), never fan art or film stills. A prompt names no existing character or
  person; for a figure with no authentic portrait it describes a type ("Roman general with a laurel wreath"), and the provenance says no
  likeness is intended. Prompts that fail repeatedly are dropped rather than shipped wrong. The generator is recorded per image: Oreius
  (a centaur the free tool would not draw) was generated by the project owner with ChatGPT image generation on a paid plan, from a
  chest-up prompt, and is shipped as a non-commercial hobby game; if the project ever becomes commercial, re-check that image's terms.
  Every authored General now has a portrait; `great-general-portraits.test.ts` fails if a new one is added without a decision here.
- **Every downloaded image is security-scanned before use**, and only the tool's own re-encode ships. `python3 -I
  scripts/portrait-pixelate/portrait_pixelate.py scan <file>` rejects anything over 8 MB, anything that is not a plain PNG/JPEG by magic
  bytes, decode errors, decompression bombs, animated files and **data appended after the image** (and runs ClamAV when installed);
  `build <spec>` runs that scan first, then crops, softens and palette-limits to 96 px / 64 colours and writes a fresh PNG from decoded
  pixels, which drops EXIF/XMP/ICC and anything hidden. The original is **never committed**; its SHA-256, URL, author, licence, scan
  result and (for generated images) the prompt go in `design/general-portraits/<id>.provenance.json`. Specs live in
  `scripts/portrait-pixelate/specs/`; run with `PORTRAIT_SOURCES_DIR` pointing at the folder of originals.
- **Pinned by `tests/systems/great-general-portraits.test.ts`:** every catalog row has a plain 96x96 PNG under 40 KB with no extra chunks
  and no trailing bytes, a provenance record whose output hash matches the shipped file, public-domain rows cite a Commons file and say
  "Public domain" (never share-alike), generated rows record a prompt that names no existing character, and no file or record exists
  without a catalog row.
- **Honesty.** These are illustrations after historical artworks (many were made long after the person lived) or generated images of
  imaginary people; the provenance says "not a verified likeness" and nothing player-facing may claim a likeness.
- **DeepAI terms were not fully reviewed:** its FAQ says commercial use is permitted and outputs are public domain / user-owned, but its
  terms page could not be retrieved on 2026-10-15. Confirm with DeepAI before release; to replace an image, regenerate and re-run the tool.
