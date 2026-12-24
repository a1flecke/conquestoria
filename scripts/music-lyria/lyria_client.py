"""Google music generation client: Vertex AI first, then the Gemini API (AI Studio).

`auto` (default) sends each request to Vertex AI. It moves on to the Gemini API only when Vertex cannot serve it:
the model does not exist there, credentials or permission are missing, quota is exhausted, or the service stays
unavailable. A request Google rejects on its merits (bad argument, blocked prompt) is an error, not a failover.

Vertex AI had no full-song Lyria model when this was written (HTTP 404), so songs come from the Gemini API today. The
Vertex attempt costs nothing and starts working by itself if Google adds the model.

Token lookup, rate-limit parsing and CLI discovery are shared with the sprite pipeline (`nano_banana_client.py`).
"""

from __future__ import annotations

import base64
import json
import os
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'sprite-nano-banana'))

from nano_banana_client import (  # noqa: E402
    DEFAULT_VERTEX_PROJECT,
    NanoBananaAuthError,
    QUOTA_FAILOVER_MARKERS,
    _resolve_vertex_access_token,
    find_gemini_cli,
    parse_retry_after_s,
    rate_limit_wait_s,
    resolve_api_key,
)

BACKENDS = ('auto', 'vertex', 'aistudio')
SONG_MODEL = 'lyria-4'
CLIP_MODEL = 'lyria-3-clip-preview'
# List prices in USD per request, used only for the estimate printed to the user.
PRICE_USD = {SONG_MODEL: 0.10, CLIP_MODEL: 0.04}
REQUEST_TIMEOUT_S = 320
MAX_ATTEMPTS = 3
MAX_RATE_LIMIT_WAIT_S = 600.0
API_REVISION = '2026-05-20'


class LyriaError(RuntimeError):
    """The request failed and another backend would not help."""


class LyriaUnavailableError(LyriaError):
    """This backend cannot serve the request; the next backend may."""


class LyriaAuthError(LyriaUnavailableError):
    """No usable credentials for this backend."""


@dataclass(frozen=True)
class MusicResult:
    audio: bytes
    ext: str
    backend: str
    model: str
    notes: str
    failover_reason: str | None


def model_for(kind: str) -> str:
    return CLIP_MODEL if kind == 'stinger' else SONG_MODEL


def build_payload(model: str, prompt: str) -> dict:
    payload: dict = {'model': model, 'input': prompt}
    if model == SONG_MODEL:
        payload['response_format'] = {'type': 'audio', 'mime_type': 'audio/wav'}
    return payload


def extract_audio(body: dict) -> tuple[bytes, str, str]:
    """(audio bytes, file extension, model notes) from an Interactions API response."""
    audio: dict | None = None
    notes: list[str] = []
    for step in body.get('steps') or []:
        for block in step.get('content') or []:
            if block.get('type') == 'audio' and block.get('data'):
                audio = block
            elif block.get('type') == 'text' and step.get('type') == 'model_output':
                notes.append(str(block.get('text', '')).strip())
    if audio is None:
        detail = json.dumps(body.get('errors') or body.get('status') or 'empty response')[:300]
        raise LyriaError(f'Google returned no audio: {detail}')
    ext = 'wav' if 'wav' in str(audio.get('mime_type', '')) else 'mp3'
    return base64.b64decode(audio['data']), ext, '\n'.join(notes)


class LyriaClient:
    def __init__(self, backend: str = 'auto') -> None:
        if backend not in BACKENDS:
            raise ValueError(f'unknown backend "{backend}": choose {", ".join(BACKENDS)}')
        self.backend = backend
        self.project = os.environ.get('GOOGLE_CLOUD_PROJECT') or DEFAULT_VERTEX_PROJECT
        self.location = os.environ.get('GOOGLE_CLOUD_LOCATION') or 'global'
        self._sleep = time.sleep
        self._token: str | None = None
        self._token_lock = threading.Lock()  # takes run in parallel; look the token up once

    def generate(self, prompt: str, kind: str) -> MusicResult:
        model = model_for(kind)
        order = ('vertex', 'aistudio') if self.backend == 'auto' else (self.backend,)
        reasons: list[str] = []
        auth_failures = 0
        for position, name in enumerate(order):
            last = position == len(order) - 1
            try:
                body = self._send(name, build_payload(model, prompt), wait_out_quota=last)
            except LyriaUnavailableError as exc:
                auth_failures += isinstance(exc, LyriaAuthError)
                reasons.append(f'{name}: {exc}')
                continue
            audio, ext, notes = extract_audio(body)
            return MusicResult(audio, ext, name, model, notes, '; '.join(reasons) or None)
        error = LyriaAuthError if auth_failures == len(order) else LyriaError
        raise error('no backend could generate this: ' + '; '.join(reasons))

    def _send(self, backend: str, payload: dict, *, wait_out_quota: bool) -> dict:
        if backend == 'vertex':
            base = os.environ.get('VERTEX_API_BASE_URL')
            if not base:
                host = 'aiplatform' if self.location == 'global' else f'{self.location}-aiplatform'
                base = f'https://{host}.googleapis.com/v1beta1'
            url = f'{base}/projects/{self.project}/locations/{self.location}/interactions'
            headers = {'Authorization': f'Bearer {self._vertex_token()}', 'x-goog-user-project': self.project}
            return self._post(url, payload, headers, wait_out_quota)
        key = resolve_api_key()
        if key:
            base = os.environ.get('GEMINI_API_BASE_URL') or 'https://generativelanguage.googleapis.com/v1beta'
            return self._post(f'{base}/interactions', payload, {'x-goog-api-key': key}, wait_out_quota)
        return self._send_with_cli(payload)

    def _vertex_token(self) -> str:
        with self._token_lock:
            if self._token is None:
                try:
                    self._token = _resolve_vertex_access_token()
                except (NanoBananaAuthError, subprocess.SubprocessError) as exc:
                    raise LyriaAuthError(str(exc)) from exc
            return self._token

    def _post(self, url: str, payload: dict, headers: dict[str, str], wait_out_quota: bool) -> dict:
        """POST with retries. A timeout is never retried: the first request may still be billed."""
        waited = 0.0
        rate_limited = 0
        failures = 0
        while True:
            request = urllib.request.Request(
                url, data=json.dumps(payload).encode(),
                headers={'Content-Type': 'application/json', 'Api-Revision': API_REVISION, **headers},
            )
            try:
                with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT_S) as response:
                    return json.load(response)
            except urllib.error.HTTPError as exc:
                text = exc.read().decode('utf-8', 'replace')
                detail = f'HTTP {exc.code}: {_error_message(text)}'
                if exc.code in (401, 403):
                    raise LyriaAuthError(detail) from exc
                if exc.code == 404:
                    raise LyriaUnavailableError(detail) from exc
                if exc.code in (402, 429):
                    rate_limited += 1
                    wait = rate_limit_wait_s(parse_retry_after_s(exc.headers, text), rate_limited)
                    if exc.code == 402 or not wait_out_quota or waited + wait > MAX_RATE_LIMIT_WAIT_S:
                        raise LyriaUnavailableError(detail) from exc
                    print(f'rate limited, waiting {wait:.0f}s', file=sys.stderr)
                    self._sleep(wait)
                    waited += wait
                    continue
                if exc.code in (500, 502, 503):
                    failures += 1
                    if failures >= MAX_ATTEMPTS:
                        raise LyriaUnavailableError(detail) from exc
                    self._sleep(2.0 * failures)
                    continue
                raise LyriaError(detail) from exc
            except (urllib.error.URLError, TimeoutError) as exc:
                raise LyriaError(f'no response ({exc}); not retried because the request may still be billed') from exc

    def _send_with_cli(self, payload: dict) -> dict:
        """The Gemini API through the `gemini-api` CLI, which keeps its key in the system keychain."""
        cli = find_gemini_cli()
        if not cli:
            raise LyriaAuthError('no GEMINI_API_KEY, and the gemini-api CLI is not installed')
        command = [cli, 'music', '--stdin', '-m', payload['model'], '--raw-response']
        if 'response_format' in payload:
            command += ['--body', json.dumps({'response_format': payload['response_format']})]
        try:
            proc = subprocess.run(command, input=payload['input'], capture_output=True, text=True, timeout=REQUEST_TIMEOUT_S)
        except subprocess.TimeoutExpired as exc:
            raise LyriaError('gemini-api timed out; not retried because the request may still be billed') from exc
        if proc.returncode == 0:
            return json.loads(proc.stdout)
        detail = f'gemini-api: {(proc.stderr or proc.stdout).strip()[-300:]}'
        if proc.returncode == 3:
            raise LyriaAuthError(detail)
        if any(marker in detail.lower() for marker in QUOTA_FAILOVER_MARKERS):
            raise LyriaUnavailableError(detail)
        raise LyriaError(detail)


def _error_message(text: str) -> str:
    try:
        error = json.loads(text).get('error') or {}
        return ' '.join(str(part) for part in (error.get('status') or error.get('code'), error.get('message')) if part)[:300]
    except (ValueError, AttributeError):
        return ' '.join(text.split())[:300]
