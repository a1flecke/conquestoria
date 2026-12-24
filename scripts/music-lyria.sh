#!/usr/bin/env sh
# scripts/music-lyria.sh <subcommand> [args]: the one allow-listable entry point for the music pipeline
# (scripts/music-lyria/pipeline.py). Usage and workflow: scripts/music-lyria/README.md.
#
# Contract:
#   - runs `python3 -I <this worktree>/scripts/music-lyria/pipeline.py <subcommand> ...` and nothing else;
#   - the repo root is derived from this file's own path, so it works in any worktree;
#   - generated audio is never written inside the repository;
#   - the exit status is the pipeline's (0 ok, 1 runtime/API/quality error, 2 usage/cue error, 3 missing auth).
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
PIPELINE="$ROOT/scripts/music-lyria/pipeline.py"

usage() {
  cat >&2 <<'USAGE'
usage: ./scripts/music-lyria.sh <subcommand> [args]

subcommands (all accept --json):
  status                                        cues, their takes, and which take is approved
  scaffold <cue> --kind peace|war|unrest|stinger [--theme "..."] [--force]
  produce <cue> [--takes 1-4] [--dry-run] [--backend auto|vertex|aistudio]
  regenerate <cue> --note "what to change" [--dry-run] [--backend ...]
  approve <cue> <take>                          export the OGG and provenance outside the repository

Environment variables:
  MUSIC_BACKEND           auto (default: Vertex AI first, then the Gemini API) | vertex | aistudio
  MUSIC_ORIGINALS_DIR     where audio is kept (default: ~/conquestoria-art-originals/audio)
  GOOGLE_CLOUD_PROJECT    Vertex AI project
  GOOGLE_CLOUD_LOCATION   Vertex AI location (default: global)
  GEMINI_API_KEY          Gemini API key (default: the key stored by the gemini-api CLI)
USAGE
}

deny() {
  echo "music-lyria.sh: $*" >&2
  exit 2
}

[ "$#" -ge 1 ] || { usage; exit 2; }
case "$1" in
  status|scaffold|produce|regenerate|approve) ;;
  -h|--help|help) usage; exit 0 ;;
  *) usage; deny "unknown subcommand '$1'" ;;
esac

# Expose mise shims (gemini-api CLI and gcloud).
PATH="$HOME/.local/share/mise/shims:$PATH"
export PATH

command -v ffmpeg >/dev/null 2>&1 || deny "ffmpeg not found on PATH"

# Pillow is only needed because the Google auth helpers are shared with the sprite pipeline.
PY=""
for candidate in python3 "$HOME/miniconda3/bin/python3" "$HOME/anaconda3/bin/python3" /opt/homebrew/bin/python3 /usr/local/bin/python3; do
  if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -I -c 'import PIL, numpy' >/dev/null 2>&1; then
    PY="$candidate"
    break
  fi
done
[ -n "$PY" ] || deny "no python3 with Pillow and numpy found (pip install pillow numpy)"

exec "$PY" -I "$PIPELINE" "$@"
