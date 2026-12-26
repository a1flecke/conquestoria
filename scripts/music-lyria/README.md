# Music pipeline (Google Lyria)

Generates music takes, prepares them as game-ready loops or stingers, and exports the one you approve. It covers music
only, not sound effects. It follows the sprite pipeline (`scripts/sprite-nano-banana/`).

**Generated audio is never written inside the repository.** Everything goes to
`~/conquestoria-art-originals/audio/<cue>/` (`MUSIC_ORIGINALS_DIR` or `--originals` changes it), and a folder inside any
Conquestoria checkout is refused.

## Workflow

```bash
./scripts/music-lyria.sh produce era6_war --takes 2 --json
./scripts/music-lyria.sh regenerate era6_war --note "heavier drums, less melody" --json
./scripts/music-lyria.sh approve era6_war 2 --json
```

1. `produce` writes numbered takes. Listen to `review/<cue>-v<N>.mp3`, and to `-seam.mp3`, where the loop point is 12
   seconds in. Music that never closely repeats gets a longer crossfade and a warning. Existing takes are never replaced.
2. `regenerate` adds one take with your note added to the prompt.
3. `approve` writes `approved/<cue>.ogg` and `approved/provenance.json`, cut exactly where the reviewed take was.

`approve` does **not** put music in the game. That is a separate change: copy the OGG to `public/audio/`, add the
`src/adapters/audio/audio-catalog.ts` entry (`loop_end` in the output is its `loopEnd`), and record the AI-generated track in
`AUDIO-CREDITS.md` and `docs/asset-rights-ledger.md`. Eras above 5 also need `EraId` extended (#428).

## Cues

A cue is `cues/<id>.json`. `scaffold <id> --kind <kind>` creates one; fill in its `TODO` fields. The kind (`peace`, `war`,
`unrest`, `stinger`) selects a fixed brief in `prompts.py`. `produce --dry-run` prints the full prompt and sends nothing.

War cues should be dissonant, irregular and frightening. A fast steady drum groove with staccato strings sounds like a training
montage, and restyling a peace track keeps its calm melody; the owner rejected both by ear.

## Backends

`auto`, the default, tries Vertex AI first, then the Gemini API. It moves on when Vertex lacks the model, credentials or
quota, or stays unavailable. A blocked prompt or invalid request fails instead. Timeouts are not retried, because the
first request may still be billed.

| Kind | Model | List price | Served by (checked 2026-12-24) |
|---|---|---|---|
| peace, war, unrest | `lyria-4` | $0.10 | Gemini API; Vertex AI returns 404 |
| stinger | `lyria-3-clip-preview` | $0.04 | Vertex AI |

Vertex AI uses `gcloud auth application-default login`. The Gemini API uses `GEMINI_API_KEY`, or the key stored by the
`gemini-api` CLI.

## Exit codes

`0` ok, `1` runtime, API or quality error, `2` usage or cue error, `3` missing credentials.

Requires ffmpeg and a python3 with numpy and Pillow (Pillow only through the shared Google auth helpers).
