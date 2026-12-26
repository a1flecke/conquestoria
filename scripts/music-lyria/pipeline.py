#!/usr/bin/env python3
"""Music pipeline: generate takes with Google's Lyria models, review them by ear, approve one.

Run it through `./scripts/music-lyria.sh`. Audio is never written inside the repository: takes, review files and
approved exports live in `~/conquestoria-art-originals/audio/<cue>/` (override: MUSIC_ORIGINALS_DIR or --originals).

Exit codes: 0 ok, 1 runtime/API/quality error, 2 usage or cue error, 3 missing credentials.
"""

from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import hashlib
import json
import os
import re
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

import audio_process as audio  # noqa: E402
import prompts  # noqa: E402
from lyria_client import BACKENDS, PRICE_USD, LyriaAuthError, LyriaClient, LyriaError, model_for  # noqa: E402

REPO = Path(__file__).resolve().parents[2]
CUES = Path(__file__).resolve().parent / 'cues'
MAX_TAKES = 4


class UsageError(ValueError):
    """Bad arguments or a bad cue file (exit code 2)."""


def originals_root(explicit: str | None) -> Path:
    raw = explicit or os.environ.get('MUSIC_ORIGINALS_DIR') or '~/conquestoria-art-originals/audio'
    root = Path(raw).expanduser().resolve()
    # Any checkout of the game counts, not just this worktree.
    if any((folder / 'src/adapters/audio/audio-catalog.ts').exists() for folder in (root, *root.parents)):
        raise UsageError(f'{root} is inside a Conquestoria checkout; keep generated audio outside the repository')
    return root


def load_cue(cue_id: str) -> dict:
    path = CUES / f'{cue_id}.json'
    if not path.is_file():
        raise UsageError(f'no cue "{cue_id}"; create it with: scaffold {cue_id} --kind <{"|".join(prompts.KINDS)}>')
    try:
        cue = json.loads(path.read_text())
    except ValueError as exc:
        raise UsageError(f'{path.name} is not valid JSON: {exc}') from exc
    problems = prompts.validate_cue(cue, cue_id)
    if problems:
        raise UsageError(f'{path.name}: ' + '; '.join(problems))
    return cue


def read_takes(folder: Path) -> list[dict]:
    """Take records, oldest first. One file per take, so parallel takes cannot overwrite each other's record."""
    return sorted((json.loads(p.read_text()) for p in folder.glob('takes/*.json')), key=lambda record: record['take'])


def next_take(folder: Path, cue_id: str) -> int:
    used = [int(m.group(1)) for p in folder.glob('takes/*') if (m := re.fullmatch(rf'{cue_id}-v(\d+)\.\w+', p.name))]
    return max(used, default=0) + 1


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def cut_take(cue: dict, samples: np.ndarray) -> tuple[np.ndarray, dict]:
    """The game-ready cut, and the exact cut points so that `approve` can repeat it."""
    if cue['kind'] == 'stinger':
        return audio.trim_stinger(samples, cue['seconds']), {'trim_s': cue['seconds']}
    loop = audio.find_loop(samples, cue['seconds'] * 0.6)
    return audio.render_loop(samples, loop.start, loop.end, loop.crossfade_s), {
        'loop_samples': [loop.start, loop.end], 'crossfade_s': loop.crossfade_s, 'seam_similarity': round(loop.similarity, 2)}


def repeat_cut(record: dict, samples: np.ndarray) -> np.ndarray:
    if 'trim_s' in record:
        return audio.trim_stinger(samples, record['trim_s'])
    return audio.render_loop(samples, *record['loop_samples'], record['crossfade_s'])


def process_take(cue: dict, raw: Path, folder: Path, stem: str) -> dict:
    """Write the review files for one raw take and return its measurements."""
    final, cut = cut_take(cue, audio.decode(raw))
    review = folder / 'review' / f'{stem}.mp3'
    review.parent.mkdir(parents=True, exist_ok=True)
    result: dict = {**cut, 'files': [str(review)], 'target_lufs': cue['lufs']}
    if 'loop_samples' in cut:
        seam = folder / 'review' / f'{stem}-seam.mp3'
        audio.encode(audio.seam_preview(final), seam, cue['lufs'])
        result['files'].append(str(seam))
        if cut['seam_similarity'] < audio.WEAK_SEAM:
            result['warnings'] = ['weak loop match, so a long crossfade was used: listen to the seam preview']
    result['seconds'] = round(len(final) / audio.RATE, 3)
    result.update(audio.encode(final, review, cue['lufs']))
    return result


def save_raw(folder: Path, cue_id: str, number: int, ext: str, data: bytes) -> tuple[int, Path]:
    """Store a take under the first free number from `number`; never replaces an existing take."""
    (folder / 'takes').mkdir(parents=True, exist_ok=True)
    while True:
        path = folder / 'takes' / f'{cue_id}-v{number}.{ext}'
        try:
            with path.open('xb') as handle:
                handle.write(data)
            return number, path
        except FileExistsError:
            number += 1


def make_take(client: LyriaClient, cue: dict, prompt: str, note: str | None, folder: Path, number: int) -> dict:
    result = client.generate(prompt, cue['kind'])
    # Saved before processing, so a paid take is never lost to a processing error.
    number, raw = save_raw(folder, cue['id'], number, result.ext, result.audio)
    stem = raw.stem
    record = {
        'take': number, 'cue': cue['id'], 'kind': cue['kind'], 'backend': result.backend, 'model': result.model,
        'failover_reason': result.failover_reason, 'generated_at': dt.datetime.now(dt.timezone.utc).isoformat(timespec='seconds'),
        'prompt': prompt, 'note': note, 'model_notes': result.notes, 'raw_file': raw.name, 'raw_sha256': sha256(raw),
        'ai_generated': True,
    }
    try:
        record.update(process_take(cue, raw, folder, stem))
    except audio.AudioError as exc:
        record['error'] = str(exc)
    (folder / 'takes' / f'{stem}.json').write_text(json.dumps(record, indent=2) + '\n')
    return record


def cmd_status(args: argparse.Namespace) -> dict:
    root = originals_root(args.originals)
    cues = []
    for path in sorted(CUES.glob('*.json')):
        cue = load_cue(path.stem)
        approved = root / cue['id'] / 'approved' / 'provenance.json'
        cues.append({
            'id': cue['id'], 'kind': cue['kind'], 'takes': [r['take'] for r in read_takes(root / cue['id'])],
            'approved_take': json.loads(approved.read_text())['take'] if approved.is_file() else None,
        })
    return {'ok': True, 'originals': str(root), 'cues': cues}


def cmd_scaffold(args: argparse.Namespace) -> dict:
    path = CUES / f'{args.cue}.json'
    if path.exists() and not args.force:
        raise UsageError(f'{path.name} already exists; pass --force to replace it')
    path.write_text(json.dumps(prompts.new_cue(args.cue, args.kind, args.theme), indent=2) + '\n')
    return {'ok': True, 'cue': args.cue, 'spec': str(path)}


def cmd_produce(args: argparse.Namespace) -> dict:
    cue = load_cue(args.cue)
    note = getattr(args, 'note', None)
    prompt = prompts.build_prompt(cue, note)
    takes = getattr(args, 'takes', 1)
    if not 1 <= takes <= MAX_TAKES:
        raise UsageError(f'--takes must be 1 to {MAX_TAKES}')
    cost = round(takes * PRICE_USD[model_for(cue['kind'])], 2)
    folder = originals_root(args.originals) / cue['id']
    if args.dry_run:
        return {'ok': True, 'cue': cue['id'], 'dry_run': True, 'model': model_for(cue['kind']),
                'estimated_usd': cost, 'prompt': prompt}
    client = LyriaClient(args.backend)
    first = next_take(folder, cue['id'])
    with ThreadPoolExecutor(takes) as pool:
        futures = [pool.submit(make_take, client, cue, prompt, note, folder, first + i) for i in range(takes)]
    done: list[dict] = []
    failures: list[BaseException] = []
    for future in futures:
        error = future.exception()
        if error is None:
            done.append(future.result())
        elif isinstance(error, LyriaError):
            failures.append(error)
        else:
            raise error
    if not done:
        raise failures[0]
    keys = ('take', 'backend', 'model', 'failover_reason', 'seconds', 'lufs', 'true_peak_db', 'seam_similarity',
            'files', 'warnings', 'error')
    usable = [record for record in done if 'error' not in record]
    return {'ok': len(usable) == takes, 'cue': cue['id'], 'estimated_usd': cost,
            'takes': [{key: record[key] for key in keys if record.get(key) is not None} for record in done],
            'failures': [str(error) for error in failures]}


def cmd_approve(args: argparse.Namespace) -> dict:
    cue = load_cue(args.cue)
    folder = originals_root(args.originals) / cue['id']
    record = next((r for r in read_takes(folder) if r['take'] == args.take), None)
    if record is None:
        raise UsageError(f'{cue["id"]} has no take {args.take}')
    if 'error' in record:
        raise UsageError(f'take {args.take} is unusable: {record["error"]}')
    raw = folder / 'takes' / record['raw_file']
    if sha256(raw) != record['raw_sha256']:
        raise audio.AudioError(f'{raw.name} changed since it was generated')
    samples = audio.decode(raw)
    # From the original, not the MP3 preview, at the recorded cut points: the audio that was reviewed, even if the cue
    # or the loop finder has changed since.
    final = repeat_cut(record, samples)
    out = folder / 'approved' / f'{cue["id"]}.ogg'
    out.parent.mkdir(parents=True, exist_ok=True)
    measured = audio.encode(final, out, record['target_lufs'])
    provenance = {
        **{key: value for key, value in record.items() if key not in ('files', 'warnings')}, **measured,
        'seconds': round(len(final) / audio.RATE, 3), 'file': out.name, 'sha256': sha256(out),
        'approved_at': dt.datetime.now(dt.timezone.utc).isoformat(timespec='seconds'),
        'disclosure': 'AI-generated with Google Lyria; carries a SynthID watermark.',
    }
    (out.parent / 'provenance.json').write_text(json.dumps(provenance, indent=2) + '\n')
    return {'ok': True, 'cue': cue['id'], 'take': args.take, 'file': str(out), 'loop_end': provenance['seconds'], **measured,
            'in_game': False}


def cue_id(value: str) -> str:
    if not re.fullmatch(r'[a-z0-9_]+', value):
        raise argparse.ArgumentTypeError('must contain only a-z, 0-9 and _')
    return value


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument('--json', action='store_true', help='print one compact JSON object')
    common.add_argument('--originals', help='folder for generated audio (must be outside the repository)')
    generate = argparse.ArgumentParser(add_help=False)
    generate.add_argument('--backend', choices=BACKENDS, default=os.environ.get('MUSIC_BACKEND') or 'auto')
    generate.add_argument('--dry-run', action='store_true', help='show the prompt and cost; send nothing')

    parser = argparse.ArgumentParser(prog='music-lyria.sh')
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('status', parents=[common]).set_defaults(run=cmd_status)
    scaffold = sub.add_parser('scaffold', parents=[common])
    scaffold.add_argument('cue', type=cue_id)
    scaffold.add_argument('--kind', choices=prompts.KINDS, required=True)
    scaffold.add_argument('--theme', default='')
    scaffold.add_argument('--force', action='store_true')
    scaffold.set_defaults(run=cmd_scaffold)
    produce = sub.add_parser('produce', parents=[common, generate])
    produce.add_argument('cue', type=cue_id)
    produce.add_argument('--takes', type=int, default=2)
    produce.set_defaults(run=cmd_produce)
    regenerate = sub.add_parser('regenerate', parents=[common, generate])
    regenerate.add_argument('cue', type=cue_id)
    regenerate.add_argument('--note', required=True, help='what to change, added to the prompt')
    regenerate.set_defaults(run=cmd_produce)
    approve = sub.add_parser('approve', parents=[common])
    approve.add_argument('cue', type=cue_id)
    approve.add_argument('take', type=int)
    approve.set_defaults(run=cmd_approve)
    return parser


def main(argv: list[str]) -> int:
    args = build_parser().parse_args(argv)
    try:
        result = args.run(args)
        code = 0 if result['ok'] else 1
    except UsageError as exc:
        result, code = {'ok': False, 'error': str(exc)}, 2
    except LyriaAuthError as exc:
        result, code = {'ok': False, 'error': str(exc)}, 3
    except (LyriaError, audio.AudioError, OSError) as exc:
        result, code = {'ok': False, 'error': str(exc)}, 1
    print(json.dumps(result, separators=(',', ':')) if args.json else json.dumps(result, indent=2))
    return code


if __name__ == '__main__':
    with contextlib.suppress(BrokenPipeError):
        sys.exit(main(sys.argv[1:]))
