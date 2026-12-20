"""Local verification client and independently running child owner."""
import json
import os
import resource
import select
import signal
import socket
import subprocess
import sys
import tempfile
import time

from verification_budget import (COST, SUITE_ENV, admit, connect, enqueue, finish, local_command,
                                 pressure, record, release, report, suite_key, worker_limit)
from verification_processes import Unobservable, drain, identity, refresh, signal_owned

cancelled = 0
# A file the caller created; an expired admission writes a marker into it (#2085).
REFUSED_FILE_ENV = 'VERIFICATION_ADMISSION_REFUSED_FILE'


def marker_fds():
    # Forward the repository's inherited marker through both Python spawns.
    if os.getenv('CONQUESTORIA_RUN_ID'):
        try:
            os.fstat(7)
            return (7,)
        except OSError:
            pass
    return ()


# Read this before creating SQLite or completion descriptors that might use fd 7.
INHERITED = marker_fds()


def cancel(sig, _frame):
    global cancelled
    cancelled = 128 + sig


def watch_signals():
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, cancel)


def environment(db, kind, ticket, command):
    env = dict(os.environ, VERIFICATION_PARENT_TICKET=str(ticket))
    # Only this admission may mark the caller's file, never a nested job.
    env.pop(REFUSED_FILE_ENV, None)
    # Only the suite runner's own phases may hold its slot, never what they start (#2163).
    env.pop(SUITE_ENV, None)
    limit = worker_limit(db, ticket, kind, command, env.get('VITEST_MAX_WORKERS', ''))
    env['VITEST_MAX_WORKERS'] = str(limit)
    if limit > COST[kind][3]:
        print(f'Full Vitest suite admitted with {limit} workers on an idle host.', file=sys.stderr)
    if kind == 'browser':
        # Vite also uses strictPort, so an intervening bind fails closed.
        with socket.socket() as port:
            port.bind(('127.0.0.1', 0))
            env['CONQUESTORIA_E2E_PORT'] = str(port.getsockname()[1])
    return env


def supervise(client, kind, command, snapshot=None):
    watch_signals()
    db = connect()
    ticket = enqueue(db, kind, suite_key())
    def publish(live):
        # Private unlinked file shared only with the client. Never use the public
        # status database as authority to signal another process.
        if snapshot is not None:
            os.pwrite(snapshot, json.dumps(live).encode() + b'\n', 0)
        record(db, ticket, live)
    job = None
    live = {}
    started = time.monotonic()
    peak = 0
    try:
        while not admit(db, ticket, pressure()):
            if cancelled or os.getppid() != client:
                return cancelled or 143
            if time.monotonic() - started > 180:
                print('Host busy. Admission expired before starting verification.', file=sys.stderr)
                # Tells the caller "never admitted" apart from a job that itself exited 75.
                refused = os.environ.get(REFUSED_FILE_ENV)
                if refused:
                    with open(refused, 'w') as marker:
                        marker.write('admission-expired\n')
                return 75
            time.sleep(0.35)
        if cancelled or os.getppid() != client:
            return cancelled or 143
        admitted = time.monotonic()
        env = environment(db, kind, ticket, command)
        if kind == 'edit':
            env['VERIFICATION_EDIT_REQUEST_MS'] = str(int((time.time() - time.monotonic() + started) * 1000))
        job = subprocess.Popen(local_command(db, ticket, kind, command), env=env, pass_fds=INHERITED)
        peak = 1
        # The direct child's PID cannot be reused until we reap it. Allow a
        # brief exec transition, then fail closed if it remains invisible.
        for attempt in range(10):
            try:
                root = identity(job.pid)
                if root:
                    live = {job.pid: root[1]}
                    publish(live)
                break
            except Unobservable:
                if job.poll() is not None:
                    break
                if attempt == 9:
                    raise
                time.sleep(0.01)
        while job.poll() is None:
            observed = refresh(live)
            if observed != live:
                live = observed
                peak = max(peak, len(live))
                publish(live)
            if cancelled or os.getppid() != client:
                signal_owned(live, signal.SIGTERM)
                break
            time.sleep(0.15)
    finally:
        if job:
            # A dead runner can have live children, including detached browsers.
            if job.poll() is None and not live:
                job.terminate()
            remaining = drain(live)
            job.wait(timeout=3)
            usage = resource.getrusage(resource.RUSAGE_CHILDREN)
            code = job.returncode if job.returncode >= 0 else 128 - job.returncode
            code = cancelled or (143 if os.getppid() != client else code)
            if remaining:
                record(db, ticket, remaining)
            finish(db, ticket, round((admitted-started)*1000), round((time.monotonic()-admitted)*1000),
                   round((usage.ru_utime+usage.ru_stime)*1000), peak, len(remaining),
                   2 if remaining or sys.exc_info()[0] else code)
            if remaining:
                raise RuntimeError(f'Quarantined verification {ticket}, surviving pids {list(remaining)}')
        else:
            release(db, ticket)
        db.close()
    return code


def client(kind, command):
    watch_signals()
    parent = os.getppid()
    # The private completion pipe distinguishes an interrupted owner from a real exit 0.
    r, w = os.pipe()
    snapshot = tempfile.TemporaryFile()
    fd = snapshot.fileno()
    proc = subprocess.Popen([sys.executable, '-B', __file__, '--owner', str(os.getpid()),
                             str(w), str(fd), kind, *command], start_new_session=True, pass_fds=(w, fd, *INHERITED))
    os.close(w)
    with snapshot, os.fdopen(r, 'rb') as result:
        while proc.poll() is None:
            if cancelled or os.getppid() != parent:
                proc.terminate()
                break
            # Wake on completion or pipe close without repeatedly polling waitpid.
            if select.select([result], [], [], 0.1)[0]:
                break
        code = proc.wait()
        if result.read() != b'complete':
            saved = snapshot.readline()
            if saved:
                survivors = drain({int(p): b for p, b in json.loads(saved).items()})
                if survivors:
                    print(f'Unresolved verification pids {list(survivors)}', file=sys.stderr)
            print('Verification owner interrupted. No completion record.', file=sys.stderr)
            return cancelled or 2
    return cancelled or code


def status(as_json):
    data = report(include_history=as_json)
    if as_json:
        print(json.dumps(data))
    else:
        print(f"Verification pressure: {data['pressure']} | load {data['load'][0]:.1f}")
        for job in data['jobs']:
            print('{status} {kind} {age}s pid={pid} {worktree} tracked={tracked}'.format(**job))
        if data['suspected_orphans'] is None:
            print('Orphan scan unavailable')
        for row in data['suspected_orphans'] or []:
            print('Possible orphan {kind} pid={pid} age={age} cpu={cpu} {worktree}'.format(**row))


if __name__ == '__main__':
    args = sys.argv[1:]
    if args[0] == '--status':
        status('--json' in args)
    elif args[0] == '--owner':
        pipe = int(args[2])
        os.set_inheritable(pipe, False)
        snapshot = int(args[3])
        if snapshot >= 0:
            os.set_inheritable(snapshot, False)
        outcome = supervise(int(args[1]), args[4], args[5:], snapshot if snapshot >= 0 else None)
        try:
            os.write(pipe, b'complete')
        except BrokenPipeError:
            pass
        sys.exit(outcome)
    elif args[0] in COST and len(args) > 1:
        sys.exit(client(args[0], args[1:]))
    else:
        sys.exit(2)
