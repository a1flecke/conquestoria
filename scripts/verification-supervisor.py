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

from verification_budget import (CALLER_ENV, COST, PRIORITY_ENV, SUITE_ENV, abandon, admission,
                                 blocking_job, connect, enqueue, explain, finish, job_priority, local_command,
                                 pressure_reading, record, release, report, suite_key, worker_limit)
from verification_policy import BUSY_LOAD_RATIO, CRITICAL_LOAD_RATIO
from verification_processes import Unobservable, drain, identity, refresh, signal_owned, tree_cpu_seconds

cancelled = 0
# A file the caller created; an expired admission writes a marker into it (#2085).
REFUSED_FILE_ENV = 'VERIFICATION_ADMISSION_REFUSED_FILE'
DEADLINE_ENV = 'VERIFICATION_WAIT_DEADLINE_EPOCH'
TIMEOUT_ENV = 'VERIFICATION_ADMISSION_TIMEOUT_SECONDS'
RUNAWAY_ENV = 'VERIFICATION_RUNAWAY_SECONDS'
STALL_GRACE_ENV = 'VERIFICATION_STALL_GRACE_SECONDS'
STALL_BOOT_GRACE_ENV = 'VERIFICATION_STALL_BOOT_GRACE_SECONDS'
STALL_CHECK_INTERVAL_SECONDS = 15.0
# #2166 INV-2: batch/heavy jobs without an explicit caller deadline never expire
# mid-queue while their client is alive (eliminates retry storms and ticket-reset
# starvation). Interactive hooks keep a 180s ceiling; callers with a deadline
# (VERIFY_DEADLINE_EPOCH / VERIFICATION_WAIT_DEADLINE_EPOCH) still fail closed.
WAIT_TIMEOUT_BY_KIND = {
    'heavy': None,
    'long': None,
    'browser': None,
    'hooks': None,
    'build': None,
    'edit': 180.0,
    'focused': 180.0,
    'types': 180.0,
}


def wait_limit_seconds(kind, env=None):
    source = os.environ if env is None else env
    limit = WAIT_TIMEOUT_BY_KIND.get(kind, 180.0)
    raw_timeout = source.get(TIMEOUT_ENV, '')
    if raw_timeout:
        try:
            parsed = float(raw_timeout)
            if parsed > 0:
                limit = parsed
        except ValueError:
            pass
    raw_deadline = source.get(DEADLINE_ENV) or source.get('VERIFY_DEADLINE_EPOCH') or ''
    if raw_deadline.isdigit():
        remaining = max(0.0, float(int(raw_deadline)) - time.time())
        limit = remaining if limit is None else min(limit, remaining)
    return limit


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


def record_admission_wait(seconds):
    # verify-pr subtracts both host lease and scheduler waits from elapsed time.
    path = os.environ.get('HVL_WAIT_LOG_FILE')
    if path:
        try:
            with os.fdopen(os.open(path, os.O_WRONLY | os.O_APPEND), 'w') as log:
                print(int(seconds), file=log)
        except OSError as error:
            print(f'Could not record admission wait: {error}', file=sys.stderr)


def environment(db, kind, ticket, command):
    env = dict(os.environ, VERIFICATION_PARENT_TICKET=str(ticket))
    env.pop('HVL_WAIT_LOG_FILE', None)
    # Only this admission may mark the caller's file, never a nested job.
    env.pop(REFUSED_FILE_ENV, None)
    # Only the suite runner's own phases may hold its slot, never what they start (#2163).
    env.pop(SUITE_ENV, None)
    # Priority, caller, deadline and watchdog ceilings belong to this admission, not nested jobs (#2166).
    env.pop(PRIORITY_ENV, None)
    env.pop(CALLER_ENV, None)
    env.pop(DEADLINE_ENV, None)
    env.pop(TIMEOUT_ENV, None)
    env.pop(RUNAWAY_ENV, None)
    env.pop(STALL_GRACE_ENV, None)
    env.pop(STALL_BOOT_GRACE_ENV, None)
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


def _optional_positive_float(name, default=0.0):
    raw = os.getenv(name, '')
    if not raw:
        return default
    try:
        val = float(raw)
        return val if val > 0 else default
    except ValueError:
        return default


# #2196: a waiting run says why it waits once it has waited WAIT_NOTICE_SECONDS, again when the reason
# changes (at most once per WAIT_CHANGE_GAP_SECONDS: under load the reason flips between polls), and every
# WAIT_HEARTBEAT_SECONDS while it is unchanged.
WAIT_NOTICE_SECONDS = 10.0
WAIT_CHANGE_GAP_SECONDS = 30.0
WAIT_HEARTBEAT_SECONDS = 300.0


class WaitReporter:
    """Decides when a waiter reports its reason; `observe` returns the line to print, or None."""

    def __init__(self, kind, notice=WAIT_NOTICE_SECONDS, heartbeat=WAIT_HEARTBEAT_SECONDS,
                 change_gap=WAIT_CHANGE_GAP_SECONDS):
        self.kind, self.notice, self.heartbeat, self.change_gap = kind, notice, heartbeat, change_gap
        self.said, self.said_at = None, None

    def observe(self, found, text, elapsed):
        if elapsed < self.notice:
            return None
        key = (found or {}).get('reason'), (found or {}).get('ticket')
        if self.said_at is not None:
            since = elapsed - self.said_at
            if since < (self.heartbeat if key == self.said else self.change_gap):
                return None
        self.said, self.said_at = key, elapsed
        minutes, seconds = divmod(int(elapsed), 60)
        return f'verification: {self.kind} waiting {minutes}m{seconds:02d}s for admission: {text}'


def supervise(client, kind, command, snapshot=None):
    if os.environ.get('HVL_RUNAWAY_TIMER'):
        print(f'Cannot queue {kind} inside a runaway timer. Acquire admission first.', file=sys.stderr)
        return 2
    watch_signals()
    db = connect()
    ticket = enqueue(db, kind, suite_key(), priority=job_priority(kind, command=command))
    def publish(live):
        # Private unlinked file shared only with the client. Never use the public
        # status database as authority to signal another process.
        if snapshot is not None:
            os.pwrite(snapshot, json.dumps(live).encode() + b'\n', 0)
        record(db, ticket, live)
    job = None
    live = {}
    started = time.monotonic()
    wait_limit = wait_limit_seconds(kind)
    runaway_limit = _optional_positive_float(RUNAWAY_ENV, 0.0)
    stall_grace = _optional_positive_float(STALL_GRACE_ENV, 0.0)
    stall_boot_grace = _optional_positive_float(STALL_BOOT_GRACE_ENV, 20.0)
    wait_elapsed = 0.0
    last_pressure = None
    abandon_outcome = 'cancelled'
    abandon_code = 143
    watchdog_outcome = None
    watchdog_code = 0
    peak = 0
    yield_seen = {}
    yield_grace = 5.0
    reporter = WaitReporter(kind)
    try:
        while True:
            reading = pressure_reading()
            last_pressure = reading['state']
            now_mono = time.monotonic()
            wait_elapsed = now_mono - started
            if cancelled or os.getppid() != client:
                abandon_outcome = 'cancelled'
                abandon_code = cancelled or 143
                return abandon_code
            if wait_limit is not None and wait_elapsed >= wait_limit:
                print(
                    f'Host busy. Admission expired after {round(wait_elapsed)}s before starting verification.',
                    file=sys.stderr,
                )
                # Tells the caller "never admitted" apart from a job that itself exited 75.
                refused = os.environ.get(REFUSED_FILE_ENV)
                if refused:
                    with open(refused, 'w') as marker:
                        marker.write('admission-expired\n')
                abandon_outcome = 'admission_timeout'
                abandon_code = 75
                return 75
            skipped = [t for t, first_seen in yield_seen.items() if (now_mono - first_seen) >= yield_grace]
            found = admission(db, ticket, last_pressure, skip_tickets=skipped)
            if found is None:
                break
            line = reporter.observe(found, explain(found, reading), wait_elapsed)
            if line:
                print(line, file=sys.stderr, flush=True)
            # Track earlier waiting tickets so an older worktree with a stricter budget
            # cannot cause cross-version head-of-line livelock for > yield_grace seconds.
            try:
                earlier = [
                    r['ticket'] for r in db.execute(
                        'SELECT ticket FROM jobs WHERE started IS NULL AND ticket < ?', (ticket,)
                    ).fetchall()
                ]
                for t in earlier:
                    yield_seen.setdefault(t, now_mono)
                for t in list(yield_seen):
                    if t not in earlier:
                        yield_seen.pop(t, None)
            except Exception:
                pass
            time.sleep(0.35)
        if cancelled or os.getppid() != client:
            abandon_outcome = 'cancelled'
            abandon_code = cancelled or 143
            return abandon_code
        admitted = time.monotonic()
        record_admission_wait(admitted - started)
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
        # #2166 INV-5: post-admission runaway ceiling & descendant-tree CPU stall watchdog.
        cpu_by_pid = {}
        last_cpu_total = None
        last_progress_at = admitted
        last_stall_sample_at = admitted
        while job.poll() is None:
            observed = refresh(live)
            if observed != live:
                live = observed
                peak = max(peak, len(live))
                publish(live)
            if cancelled or os.getppid() != client:
                signal_owned(live, signal.SIGTERM)
                break
            now_mono = time.monotonic()
            run_elapsed = now_mono - admitted
            if runaway_limit > 0 and run_elapsed >= runaway_limit:
                print(
                    f'ERROR: verification {kind} timed out after {round(run_elapsed)}s (runaway ceiling).',
                    file=sys.stderr,
                )
                watchdog_outcome = 'runaway_timeout'
                watchdog_code = 124
                signal_owned(live, signal.SIGTERM)
                break
            if (stall_grace > 0 and run_elapsed >= stall_boot_grace
                    and (now_mono - last_stall_sample_at) >= min(STALL_CHECK_INTERVAL_SECONDS, stall_grace / 2.0)):
                last_stall_sample_at = now_mono
                sample = tree_cpu_seconds(live)
                if sample is not None:
                    new_pids = 0
                    for pid, sec in sample.items():
                        prev = cpu_by_pid.get(pid)
                        if prev is None:
                            new_pids += 1
                        cpu_by_pid[pid] = max(prev or 0.0, sec)
                    total_cpu = sum(cpu_by_pid.values())
                    if last_cpu_total is None or total_cpu > last_cpu_total + 0.01 or new_pids > 0:
                        last_cpu_total = total_cpu
                        last_progress_at = now_mono
                    elif (now_mono - last_progress_at) >= stall_grace:
                        print(
                            f'STALL: verification {kind} produced zero CPU progress across tracked descendants '
                            f'for {round(now_mono - last_progress_at)}s.',
                            file=sys.stderr,
                        )
                        watchdog_outcome = 'stall_killed'
                        watchdog_code = 125
                        signal_owned(live, signal.SIGTERM)
                        break
            time.sleep(0.15)
    finally:
        if job:
            # A dead runner can have live children, including detached browsers.
            if job.poll() is None and not live:
                job.terminate()
            label = os.path.basename(command[0]) if command else kind
            if cancelled or os.getppid() != client:
                reason = f'verification-supervisor: {label} was cancelled and left processes running'
            else:
                reason = f'verification-supervisor: {label} left processes running after it finished'
            remaining = drain(live, reason)
            job.wait(timeout=3)
            usage = resource.getrusage(resource.RUSAGE_CHILDREN)
            code = job.returncode if job.returncode >= 0 else 128 - job.returncode
            code = watchdog_code or cancelled or (143 if os.getppid() != client else code)
            if remaining:
                record(db, ticket, remaining)
            finish(db, ticket, round((admitted-started)*1000), round((time.monotonic()-admitted)*1000),
                   round((usage.ru_utime+usage.ru_stime)*1000), peak, len(remaining),
                   2 if remaining or sys.exc_info()[0] else code,
                   outcome=(watchdog_outcome or ('cancelled' if cancelled or os.getppid() != client else None)),
                   pressure_state=last_pressure)
            if remaining:
                raise RuntimeError(f'Quarantined verification {ticket}, surviving pids {list(remaining)}')
        else:
            abandon(db, ticket, round(wait_elapsed * 1000), abandon_outcome, abandon_code,
                    pressure_state=last_pressure, blocked_by=blocking_job(db))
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
                survivors = drain({int(p): b for p, b in json.loads(saved).items()},
                                  'verification-supervisor: the verification owner was interrupted and left processes running')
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
        reading = data['reading']
        print(f"Verification pressure: {data['pressure']} | 5-min load {reading['load5']:.1f} on "
              f"{reading['cores']} cores (busy at {BUSY_LOAD_RATIO * reading['cores']:.1f}, critical at "
              f"{CRITICAL_LOAD_RATIO * reading['cores']:.1f}) | 1-min load {data['load'][0]:.1f} | "
              f"memory pressure level {reading['mem_level']}")
        for job in data['jobs']:
            line = '{status} {kind} {age}s pid={pid} {worktree} tracked={tracked}'.format(**job)
            if 'position' in job:
                guard = ('no later job can start ahead of it' if job['protected_in'] == 0
                         else f"protected from overtaking in {job['protected_in'] // 60}m")
                line += (f" | #{job['position']} in admission order, P{job['priority']}"
                         f"->P{job['effective_priority']}, {guard}")
            print(line)
            if 'why' in job:
                print(f"    why: {job['why']}")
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
