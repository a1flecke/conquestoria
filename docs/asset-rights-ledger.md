# Asset Rights Ledger

What the project knows, and does not know, about the right to use each family of third-party and AI-generated asset. This is a
**documentation record, not legal advice**. It exists so that the gaps are written down in one place instead of living in chat
history and issue comments.

Reviewed 2026-10-16 by the owner-directed rights review for #889. Terms were read at the addresses below on that date; nothing was
purchased and no vendor was contacted.

## Release posture (owner decision, 2026-10-16)

**Conquestoria is a non-commercial hobby game.** On that basis the owner accepted the current state of the records below.

- Ownership of AI output is, per the terms read, with the user (Sprite-AI), or the output has no copyright owner (DeepAI). None of that is a problem for a non-commercial game.
- The paid-plan commercial licences (Sprite-AI) and the commercial-use statements (DeepAI, OpenAI) only matter **if the game is ever
  sold, monetised, or released as a commercial product**. They were not verified here.
- **This posture is a hold on commercial release, not a clearance for it.** Before any commercial release, work through the
  checklist at the end of this file.

## Ledger

Counts are checked against the provenance records by `tests/systems/asset-rights-ledger.test.ts`; update this table when a family
changes.

| Family | Count | Where recorded | Determination |
|---|---|---|---|
| Sprite-AI (wonder art) | 13 | `design/wonder-art/*.provenance.json` | Owner-approved restriction (free plan; non-commercial use only) |
| DeepAI (General portraits) | 25 | `design/general-portraits/*.provenance.json` | Permission unresolved |
| ChatGPT image generation (General portrait) | 1 | `design/general-portraits/gen_oreius.provenance.json` | Sufficient evidence recorded (owner's statement of a paid plan) |
| ChatGPT image generation (codex illustrations) | 42 | `design/wonder-codex-images/*.provenance.json` | Sufficient evidence recorded (owner's statement of a paid plan) |
| ChatGPT image generation (building sprites) | 167 | `design/building-art/*.provenance.json` | Sufficient evidence recorded (owner's statement of a paid plan) |
| ChatGPT image generation (unit strips) | 21 | `design/png-sprites/previews/<unit>/provenance.json` of each strip unit in the catalog | Sufficient evidence recorded (owner's statement of a paid plan) |
| Nano Banana (unit strips) | 88 | `design/png-sprites/previews/<unit>/provenance.json` of each Nano Banana strip unit in the catalog | Sufficient evidence recorded (owner's Gemini API account; non-commercial posture) |
| Nano Banana (terrain atlases) | 13 | `design/terrain-atlas/*.json` records the original source sheet per biome and any selected replacement quadrants, with Gemini backend, model, prompt, reference hash, and atlas hashes | Sufficient evidence recorded (owner's Gemini API account and existing non-commercial posture) |
| Public-domain artwork (General portraits) | 8 | `design/general-portraits/*.provenance.json` | Sufficient evidence recorded |
| Kenney CC0 and credited audio | not counted here | `AUDIO-CREDITS.md`, `src/adapters/audio/*-audio-sources.ts` | Sufficient where reviewed; not re-audited here |
| Original crisis and loss stingers (#616) | 9 | [Synthesis and shipped hashes](audio/crisis-stingers.md) | Sufficient evidence recorded (project-authored synthesis with no external source material) |
| Wonder codex photographs and video | not counted here | `docs/wonder-codex-source-ledger.md` (test-enforced) | Sufficient where reviewed; not re-audited here |
| Roster character names from copyrighted works | n/a | `src/systems/great-general-definitions.ts`, `great-general-profiles.ts` | Permission unresolved |

Determinations used: *sufficient evidence recorded*, *missing documentation*, *permission unresolved*, *replacement required*,
*owner-approved restriction or release hold*. Nothing is currently *replacement required*.

## Family notes

### Sprite-AI (13 wonder illustrations)

The earlier Sprite-AI and SpriteCook unit sprites (#621, #1040) were replaced by the strip art (#1627); their records were removed with them and remain in the repository history.

- Terms: https://www.sprite-ai.art/terms (read 2026-10-16). "You retain ownership of the sprites you generate." Paid plans include a
  commercial licence; the terms do not say what free-tier output receives. The licence is tied to generating on a paid plan and
  survives cancellation, so a later upgrade is **not** assumed to cover earlier output. No licence from the user to Sprite-AI is
  described. The operator is identified only as "Sprite AI" with no entity or address.
- Recorded: generation id, prompt, settings, date, owner approval. The wonder records note that the owner said their plan allows use;
  the terms text was not reviewed for the retired unit sprites (see below).
- **Plan (owner statement, 2026-10-16): the free plan.** Recorded in every Sprite-AI provenance record. The terms say the user retains
  ownership of generated sprites but state nothing about what free-tier output may be used for commercially, so these 13 assets are
  an **owner-approved restriction: non-commercial use only**.
- **Not recorded:** a snapshot of the terms as they stood on the generation dates (2026-10-14).
- Non-commercial use: ownership is retained either way.

### DeepAI (25 General portraits)

- Terms: the written terms returned 404 at https://deepai.org/terms and https://deepai.org/terms-of-service on 2026-10-16 (and on
  2026-10-15). The product FAQ (https://deepai.org/machine-learning-model/3d-character-generator) says commercial use is permitted
  and that generated images are public domain with no owner. **Consequence: the project cannot claim exclusivity over these
  portraits; anyone may copy them.**
- Recorded: prompt (naming no existing character or person), date, original and output SHA-256, scan result.
- **Unresolved:** the written terms have never been read.

### ChatGPT image generation (1 General portrait: Oreius)

- Generated by the owner on a paid ChatGPT plan (owner's statement on 2026-10-16, accepted by the owner as sufficient). OpenAI's
  current terms were **not** reviewed. The provenance record notes the generator may embed provenance metadata (for example C2PA);
  the portrait tool re-encodes from decoded pixels and ships none of it.
- Not recorded: a terms snapshot. The owner keeps the account record.

### ChatGPT image generation, Legendary Codex illustrations (42 images, #609)

- Generated by the owner on a paid ChatGPT plan (owner's statement on 2026-10-17, accepted by the owner as sufficient), from one locked
  style prompt that names no logo, brand or person. OpenAI's current terms were **not** reviewed. Each record in
  `design/wonder-codex-images/` keeps the prompt, generator, plan, date and the SHA-256 of the original and the shipped file; the
  originals are never committed, and the pipeline's re-encode drops any generator metadata (for example C2PA).
- Retouched where the generator invented lettering (a ship's bow, a tug name-board, faint corner marks); each retouch is recorded in
  the record's `processing.retouch`.
- The codex credit line states the images are AI-generated and non-commercial. Same re-check gate before any commercial release.

### ChatGPT image generation, building sprites (#620)

- Generated by the owner on a paid ChatGPT plan (owner's statement on 2026-10-18, accepted by the owner as sufficient), from one
  locked style paragraph plus a one-line silhouette per building, on a flat magenta background that `scripts/building-sprite/building_sprite.py`
  keys to transparency. Prompts name no logo, brand, person or lettering. OpenAI's current terms were **not** reviewed. Each record in
  `design/building-art/` keeps the prompt, generator, plan, date and the SHA-256 of the original and the shipped file; the originals
  are never committed, and the tool's fresh re-encode drops any generator metadata (for example C2PA).
- Same re-check gate before any commercial release.

### ChatGPT image generation, unit strips (#364, #1627)

- Generated by the owner on a paid ChatGPT plan (owner's statement, accepted as sufficient), from the prompts `scripts/sprite-puppet/strips.py prompt`
  writes (a master drawing, then damage, attack, hit and defeat sheets), with no logo, brand, person or lettering. OpenAI's current terms
  were **not** reviewed. Each unit's record under `design/png-sprites/previews/<unit>/` keeps the SHA-256 of every original; the originals
  are never committed, and `strips.py build` and `export` re-encode from decoded pixels, which drops any generator metadata (for example
  C2PA). Counted here: Spearman, Archer, Tank, Ironclad, Biplane, Horseman, Cavalry, Rifleman, Machine Gunner, Pre-dreadnought, Submarine, Observation Balloon, Cannon, Artillery, Grenadier, Marine, Infantry, Paratrooper, Mechanized Infantry, Swordsman and Warrior (shipped as strips in #1627; the Horseman is the second, chestnut-coated set, the first dapple-grey set having been replaced). Puppet units keep their records under
  the families above.
- Same re-check gate before any commercial release.

### Nano Banana, unit strips (automated pipeline)

- Generated directly by the project owner via Google's Gemini / Nano Banana API (`scripts/sprite-nano-banana/pipeline.py`), from the same `scripts/sprite-puppet/strip-rigs/<unit>.json` specs and `strip-prompts/` templates as the ChatGPT strip pipeline, with no logo, brand, person, or lettering. Google's current API terms were **not** reviewed here; the owner holds the Gemini API account.
- Each unit's record under `design/png-sprites/previews/<unit>/provenance.json` keeps the exact model ID, verbatim per-sheet prompts, security-scan summary, regeneration log, and the SHA-256 of every generated original; originals are never committed, and `strips.py build` and `export` re-encode from decoded pixels (dropping EXIF/XMP/ICC/C2PA metadata; Google's invisible SynthID watermark applies to Nano Banana output).
- Same re-check gate before any commercial release.

### Public-domain portraits (8 General portraits)

- Wikimedia Commons file pages are recorded per image with licence "Public domain" (never share-alike). Verified at intake, not
  re-verified since. Many were painted long after the subject lived: they are illustrations, not verified likenesses.

### Roster character names

- Some General names and descriptions come from copyrighted works (for example Tolkien's characters, Oreius from the Narnia film,
  Okoye from Marvel). Images for them are generated from type descriptions that name no character, but **the names and brief
  descriptions are used**. For a non-commercial family game the risk appears low; it is nevertheless a separate, unresolved
  question from the art. See `.claude/rules/great-general-content.md` for how lore entries are written.

## Before any commercial release

A checklist, not a clearance. Do all of it, in order:

1. Re-read the **current** terms for every AI generator above (Sprite-AI, DeepAI, OpenAI, Google Gemini / Nano Banana) and save a dated copy.
2. The 13 Sprite-AI assets were generated on the **free plan**. Decide: regenerate under a paid plan, replace, or obtain written
   confirmation from the vendor. Do not assume a later subscription covers earlier output.
3. Decide how to treat DeepAI output, which carries no exclusivity: keep, or replace the portraits that matter most.
4. Review the roster names taken from copyrighted works and decide whether to keep, rename or replace them.
5. Re-audit audio credits and the wonder codex source ledger.
6. Update this ledger and the per-asset provenance records, and record the owner's release decision.
