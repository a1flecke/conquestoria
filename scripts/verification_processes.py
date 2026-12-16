"""Track only observed descendants. Never select signal recipients by name or group."""
import ctypes
import os
from pathlib import Path
import signal
import struct
import sys
import time


if sys.platform == 'darwin':
    lib = ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)
    # sys/proc_info.h, PROC_PIDTBSDINFO. Include microseconds to distinguish PID reuse.
    bsd = struct.Struct('12I48s6IQQ')

    def identity(pid):
        buf = ctypes.create_string_buffer(bsd.size)
        size = lib.proc_pidinfo(pid, 3, 0, buf, len(buf))
        if size != len(buf):
            if ctypes.get_errno() == 3:  # ESRCH
                return None
            raise RuntimeError(f'Cannot verify identity of pid {pid}')
        fields = bsd.unpack(buf.raw)
        if fields[1] == 5:  # zombie
            return None
        if fields[3] != pid or fields[5] != os.getuid():
            raise RuntimeError(f'Unexpected process owner for {pid}')
        return fields[4], fields[-2] * 1000000 + fields[-1]

    def children(pid):
        count = 32
        while True:
            buf = (ctypes.c_int * count)()
            size = lib.proc_listchildpids(pid, buf, ctypes.sizeof(buf))
            if size < 0:
                if identity(pid) is None:
                    return []
                raise RuntimeError(f'Cannot inspect children of pid {pid}')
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
        record = identity(pid)
        if not record or record[1] != birth:
            continue
        live[pid] = birth
        for child in children(pid):
            info = identity(child)
            if info and info[0] == pid and identity(pid) == record:
                pending.append((child, info[1]))
    return live


def signal_owned(live, sig):
    for pid, birth in live.items():
        info = identity(pid)
        if info and info[1] == birth:
            try:
                os.kill(pid, sig)
            except ProcessLookupError:
                pass


def drain(live):
    for sig, duration in [(None, 0.5), (signal.SIGTERM, 2), (signal.SIGKILL, 2)]:
        until = time.monotonic() + duration
        sent = set()
        while live and time.monotonic() < until:
            live = refresh(live)
            if sig:
                signal_owned({p: b for p, b in live.items() if (p, b) not in sent}, sig)
                sent.update(live.items())
            if live:
                time.sleep(0.05)
    return refresh(live)
