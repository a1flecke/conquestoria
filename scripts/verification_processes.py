"""Track only observed descendants. Never select signal recipients by name or group."""
import ctypes
import errno
import os
from pathlib import Path
import signal
import struct
import subprocess
import sys
import time


class Unobservable(OSError):
    """No safe identity this sample. This is neither a death nor permission to signal."""


if sys.platform == 'darwin':
    lib = ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)
    # sys/proc_info.h, PROC_PIDTBSDINFO. Include microseconds to distinguish PID reuse.
    bsd = struct.Struct('12I48s6IQQ')

    def identity(pid):
        buf = ctypes.create_string_buffer(bsd.size)
        size = lib.proc_pidinfo(pid, 3, 0, buf, len(buf))
        if size != len(buf):
            error = ctypes.get_errno()
            if error == errno.ESRCH:
                return None
            raise Unobservable(error, f'Cannot verify identity of pid {pid}')
        fields = bsd.unpack(buf.raw)
        if fields[1] == 5:  # zombie
            return None
        if fields[3] != pid or fields[5] != os.getuid():
            raise Unobservable(errno.EPERM, f'Unexpected process owner for {pid}')
        return fields[4], fields[-2] * 1000000 + fields[-1]

    def children(pid):
        count = 32
        while True:
            buf = (ctypes.c_int * count)()
            size = lib.proc_listchildpids(pid, buf, ctypes.sizeof(buf))
            if size < 0:
                if identity(pid) is None:
                    return []
                raise Unobservable(ctypes.get_errno(), f'Cannot inspect children of pid {pid}')
            # proc_listchildpids returns a PID count, unlike proc_listpids (bytes).
            if size < count:
                return [p for p in buf if p > 0]
            count *= 2
else:
    def identity(pid):
        try:
            fields = Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()
            return None if fields[0] == 'Z' else (int(fields[1]), int(fields[19]))
        except (FileNotFoundError, ProcessLookupError):
            return None

    def children(pid):
        result = []
        for task in Path(f'/proc/{pid}/task').glob('*/children'):
            try:
                result.extend(map(int, task.read_text().split()))
            except (FileNotFoundError, ProcessLookupError):
                pass
        return result


def refresh(known):
    pending = list(known.items())
    live = {}
    while pending:
        pid, birth = pending.pop()
        if pid in live:
            continue
        try:
            record = identity(pid)
            if not record or record[1] != birth:
                continue
            descendants = children(pid)
        except Unobservable:
            # Keep established identities reserved until a later positive check.
            live[pid] = birth
            continue
        live[pid] = birth
        for child in descendants:
            try:
                info = identity(child)
                if info and info[0] == pid and identity(pid) == record:
                    pending.append((child, info[1]))
            except Unobservable:
                # A child may exit or exec between enumeration and lookup.
                # Never infer ownership. Revisit it from its parent next sample.
                continue
    return live


def signal_owned(live, sig):
    sent = set()
    for pid, birth in live.items():
        try:
            info = identity(pid)
            if info and info[1] == birth:
                os.kill(pid, sig)
                sent.add((pid, birth))
        except (Unobservable, ProcessLookupError, PermissionError):
            continue
    return sent


def _parse_ps_time(text):
    if not text:
        return None
    days_part, rest = text.split('-', 1) if '-' in text else (None, text)
    try:
        segments = [float(part) for part in rest.split(':')]
    except ValueError:
        return None
    if not segments:
        return None
    seconds = 0.0
    for seg in segments:
        seconds = seconds * 60.0 + seg
    if days_part is not None:
        try:
            seconds += float(days_part) * 86400.0
        except ValueError:
            return None
    return seconds


def tree_cpu_seconds(live):
    """Return {pid: cpu_seconds} for tracked PIDs across any session/process group (#2166)."""
    if not live:
        return {}
    pid_arg = ','.join(str(p) for p in live)
    try:
        out = subprocess.check_output(
            ['ps', '-o', 'pid=,time=', '-p', pid_arg],
            stderr=subprocess.DEVNULL, text=True,
        )
    except (OSError, subprocess.CalledProcessError):
        return None
    result = {}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) < 2:
            continue
        try:
            pid = int(parts[0])
        except ValueError:
            continue
        if pid not in live:
            continue
        sec = _parse_ps_time(parts[1])
        if sec is not None:
            result[pid] = sec
    return result


def describe(pid):
    try:
        line = subprocess.run(['ps', '-o', 'pid=,command=', '-p', str(pid)], capture_output=True, text=True,
                              timeout=5).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        line = ''
    return (line or str(pid))[:200]


def drain(live, reason):
    """Stop every observed process still alive after a short grace, naming each one on stderr first.

    `reason` is required: whatever is stopped here is said, so no caller can drop processes silently. A leftover
    stopped by the supervisor and one stopped by run_marker_end (scripts/host-verification-lease.sh) read the same,
    whichever of the two reaches it first.
    """
    for sig, duration in [(None, 0.5), (signal.SIGTERM, 2), (signal.SIGKILL, 2)]:
        until = time.monotonic() + duration
        sent = set()
        if sig == signal.SIGTERM and live:
            print(f'{reason}; stopping them:', file=sys.stderr)
            for pid in sorted(live):
                print(f'  {describe(pid)}', file=sys.stderr)
            sys.stderr.flush()
        while live and time.monotonic() < until:
            live = refresh(live)
            if sig:
                sent.update(signal_owned({p: b for p, b in live.items() if (p, b) not in sent}, sig))
            if live:
                time.sleep(0.05)
    return refresh(live)
