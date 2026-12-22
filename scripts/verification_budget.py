"""One atomic admission decision per user across worktrees. No per-waiter shell polls."""
import ctypes
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import time

from verification_policy import (
    COST,
    admission_refusal,
    explain_refusal,
    rank_waiters,
    DEFAULT_AGING_SECONDS,
    DEFAULT_STARVATION_SECONDS,
    DEFAULT_CPU as CPU,
    DEFAULT_RAM as RAM,
    INTERACTIVE,
    effective_priority as _policy_effective_priority,
    fits_with_budget,
    hardware_budget,
    pressure_state,
    worker_limit_for,
)
from verification_processes import Unobservable, identity, refresh

ROOT = Path('/tmp') / f'conquestoria-admission-{os.getuid()}'
# The shell running a multi-phase suite (run-test-suite.sh) exports its pid here (#2163).
SUITE_ENV = 'VERIFICATION_SUITE_OWNER'
PRIORITY_ENV = 'VERIFICATION_PRIORITY'
CALLER_ENV = 'VERIFICATION_CALLER'
AGING_ENV = 'VERIFICATION_AGING_SECONDS'
STARVATION_ENV = 'VERIFICATION_STARVATION_SECONDS'
HEAVY_SLOTS_ENV = 'VERIFICATION_HEAVY_SLOTS'
QUARANTINE_TTL_SECONDS = 120
HISTORY_RETENTION = 2048


def aging_seconds():
    raw = os.getenv(AGING_ENV, '')
    if raw.isdigit():
        return int(raw)
    return DEFAULT_AGING_SECONDS


def starvation_seconds():
    raw = os.getenv(STARVATION_ENV, '')
    if raw.isdigit():
        return int(raw)
    return DEFAULT_STARVATION_SECONDS


def job_priority(kind, env=None, command=None):
    """Map a verification request to a base priority tier (0=P0 publication .. 3=P3 background)."""
    source = os.environ if env is None else env
    explicit = source.get(PRIORITY_ENV, '')
    if explicit in ('0', '1', '2', '3'):
        return int(explicit)
    if kind in ('heavy', 'hooks', 'build') and (
            source.get('CONQUESTORIA_PUBLICATION') == '1'
            or source.get('HVL_CAPACITY_LANE') == 'foreground'):
        return 0
    if kind in INTERACTIVE:
        return 1
    if kind == 'long':
        return 3
    caller = source.get(CALLER_ENV, '')
    suite = source.get('VERIFICATION_HISTORY_SUITE', '')
    cmd_tokens = set(command or ())
    if (caller in ('ai-long', 'arena', 'perf', 'profile')
            or suite in ('ai-long', 'arena', 'perf', 'profile')
            or bool(cmd_tokens & {'ai-long-horizon', 'perf-report', 'vitest.long-horizon.config.ts',
                                  'vitest.arena.config.ts', 'vitest.perf.config.ts'})):
        return 3
    return 2


def effective_priority(base_priority, queued_at, now, window=None, starvation=None):
    """Promote waiting P2/P3 jobs one tier per aging window up to P1, and to P0 once starving (#2181)."""
    step = aging_seconds() if window is None else window
    bound = starvation_seconds() if starvation is None else starvation
    return _policy_effective_priority(base_priority, queued_at, now, step, bound)


def mac_value(name, value_type=ctypes.c_int):
    if sys.platform != 'darwin':
        return 0
    value = value_type()
    size = ctypes.c_size_t(ctypes.sizeof(value))
    if ctypes.CDLL(None).sysctlbyname(name, ctypes.byref(value), ctypes.byref(size), None, 0):
        return 0
    return value.value


def mac_capacity():
    return (mac_value(b'hw.physicalcpu'), mac_value(b'hw.memsize', ctypes.c_uint64) // (1024**3),
            mac_value(b'kern.memorystatus_vm_pressure_level'))


def current_budget():
    """Resolve active host budget from hardware capacity (with optional slot override)."""
    cores, gib, _ = mac_capacity()
    cpu_b, ram_b, heavy_slots, reserve = hardware_budget(cores, gib)
    raw_slots = os.getenv(HEAVY_SLOTS_ENV, '')
    if raw_slots.isdigit() and int(raw_slots) >= 1:
        heavy_slots = int(raw_slots)
    return cpu_b, ram_b, heavy_slots, reserve


def quiet_mac(db, ticket):
    cores, gib, level = mac_capacity()
    if cores < 8 or gib < 24 or level != 1 or os.getloadavg()[1] >= 1.2 * cores:
        return False
    return db.execute(
        "SELECT 1 FROM jobs WHERE ticket != ? AND kind IN ('heavy', 'hooks') LIMIT 1",
        (ticket,),
    ).fetchone() is None


def local_command(db, ticket, kind, command):
    # Recheck at hook launch. A lengthy Vitest phase may have changed host load.
    if kind == 'heavy' and command == ['bash', 'tests/hooks/run.sh', '--local-shards']:
        if quiet_mac(db, ticket):
            return [*command, '4']
        cores, gib, level = mac_capacity()
        if cores >= 10 and gib >= 28 and level == 1 and os.getloadavg()[1] < 1.5 * cores:
            return [*command, '3']
    return command


def worker_limit(db, ticket, kind, command, requested):
    cores, gib, level = mac_capacity()
    _, _, heavy_slots, _ = current_budget()
    other_heavy_active = db.execute(
        "SELECT 1 FROM jobs WHERE ticket != ? AND started IS NOT NULL AND kind IN ('heavy', 'hooks') LIMIT 1",
        (ticket,),
    ).fetchone() is not None
    other_heavy_waiting = db.execute(
        "SELECT 1 FROM jobs WHERE ticket != ? AND started IS NULL AND kind IN ('heavy', 'hooks') LIMIT 1",
        (ticket,),
    ).fetchone() is not None
    return worker_limit_for(
        kind, command, requested,
        cores=cores, gib=gib, mem_level=level, load5=os.getloadavg()[1],
        other_heavy_active=other_heavy_active,
        other_heavy_waiting=other_heavy_waiting,
        heavy_slots=heavy_slots,
    )


def host_sample():
    """The one place the host is read for pressure: memory pressure level, 5-minute load, cores. A test that makes
    pressure deterministic replaces this, so every reader below sees the replacement (#2196)."""
    return {'mem_level': mac_value(b'kern.memorystatus_vm_pressure_level'), 'load5': os.getloadavg()[1],
            'cores': os.cpu_count() or 1}


def pressure_reading():
    """The inputs admission classifies pressure from, and the result: the 5-minute load, not the 1-minute one."""
    sample = host_sample()
    return {'state': pressure_state(sample['mem_level'], sample['load5'], sample['cores']), **sample}


def pressure():
    return pressure_reading()['state']


def explain(found, reading):
    """`explain_refusal` with a `pressure_reading`'s numbers."""
    return explain_refusal(found, mem_level=reading['mem_level'], load5=reading['load5'], cores=reading['cores'])


def fits(kind, tree, active, state, *, interactive_waiting=True):
    return fits_with_budget(kind, tree, active, state, interactive_waiting=interactive_waiting)


def connect(root=ROOT, readonly=False):
    if not readonly:
        root.mkdir(mode=0o700, exist_ok=True)
    st = root.lstat()
    if root.is_symlink() or st.st_uid != os.getuid() or st.st_mode & 0o077:
        raise RuntimeError('Unsafe verification directory')
    db = sqlite3.connect((root / 'jobs.db').as_uri() + ('?mode=ro' if readonly else '?mode=rwc'),
                         timeout=5, uri=True)
    db.row_factory = sqlite3.Row
    if not readonly:
        db.execute('PRAGMA journal_mode=WAL')
        db.execute('PRAGMA busy_timeout=5000')
        db.execute('''CREATE TABLE IF NOT EXISTS jobs (
            ticket INTEGER PRIMARY KEY AUTOINCREMENT, pid INTEGER, birth INTEGER,
            kind TEXT, tree TEXT, queued REAL, started REAL, owned TEXT DEFAULT '{}')''')
        db.execute('''CREATE TABLE IF NOT EXISTS history (
            ticket INTEGER PRIMARY KEY, kind TEXT, tree TEXT, finished REAL,
            wait_ms INTEGER, run_ms INTEGER, cpu_ms INTEGER, peak INTEGER,
            survivors INTEGER, exit_code INTEGER, head TEXT, suite TEXT)''')
        db.execute('''CREATE TABLE IF NOT EXISTS passes (
            tree TEXT, head TEXT, suite TEXT, finished REAL)''')
        # #2163 / #2166: additive schema upgrades in place so older worktrees that name
        # their columns continue working cleanly on the shared per-user queue.
        job_columns = {row[1] for row in db.execute('PRAGMA table_info(jobs)')}
        for column in (
            'suite TEXT',
            'held INTEGER DEFAULT 0',
            'priority INTEGER DEFAULT 2',
            'caller TEXT',
            'agent TEXT',
            'queue_depth INTEGER DEFAULT 0',
            'quarantined_at REAL',
        ):
            if column.split()[0] not in job_columns:
                try:
                    db.execute(f'ALTER TABLE jobs ADD COLUMN {column}')
                except sqlite3.OperationalError as error:
                    if 'duplicate column' not in str(error):
                        raise
        history_columns = {row[1] for row in db.execute('PRAGMA table_info(history)')}
        for column in (
            "outcome TEXT DEFAULT 'completed'",
            'priority INTEGER DEFAULT 2',
            'caller TEXT',
            'agent TEXT',
            'pressure TEXT',
            'queue_depth INTEGER DEFAULT 0',
            'blocked_by TEXT',
        ):
            if column.split()[0] not in history_columns:
                try:
                    db.execute(f'ALTER TABLE history ADD COLUMN {column}')
                except sqlite3.OperationalError as error:
                    if 'duplicate column' not in str(error):
                        raise
    return db


def save_pass(db, head, suite):
    with db:
        # Name every column: the queue is shared by every clone and worktree, so a newer supervisor may already
        # have added one, and a positional insert would then fail (the #2166 history outage).
        db.execute('INSERT INTO passes(tree, head, suite, finished) VALUES(?,?,?,?)',
                   (os.getcwd(), head, suite, time.time()))
        db.execute('''DELETE FROM passes WHERE rowid IN
            (SELECT rowid FROM passes ORDER BY rowid DESC LIMIT -1 OFFSET 256)''')


def suite_key(pid=None):
    """The live suite runner a heavy phase belongs to, as 'pid:birth', or None (#2163)."""
    pid = os.getenv(SUITE_ENV, '') if pid is None else pid
    if not pid.isdigit():
        return None
    try:
        owner = identity(int(pid))
    except Unobservable:
        return None
    return f'{pid}:{owner[1]}' if owner else None


def suite_owner(key):
    """(pid, birth) of the runner that owns `key` while that same process lives, else None."""
    pid, _, birth = (key or '').partition(':')
    return (int(pid), int(birth)) if birth and suite_key(pid) == key else None


def enqueue(db, kind, suite=None, *, priority=None, caller=None, agent=None):
    pid = os.getpid()
    prio = job_priority(kind) if priority is None else int(priority)
    caller_name = os.getenv(CALLER_ENV) if caller is None else caller
    agent_name = os.getenv('CONQUESTORIA_AGENT') if agent is None else agent
    with db:
        depth = db.execute('SELECT count(*) FROM jobs WHERE started IS NULL').fetchone()[0]
        return db.execute(
            '''INSERT INTO jobs(pid,birth,kind,tree,queued,suite,priority,caller,agent,queue_depth)
               VALUES(?,?,?,?,?,?,?,?,?,?)''',
            (pid, identity(pid)[1], kind, os.getcwd(), time.time(), suite,
             prio, caller_name, agent_name, depth)).lastrowid


def owner_state(row):
    try:
        owner = identity(row['pid'])
    except Unobservable:
        return 'unknown'
    return 'live' if owner and owner[1] == row['birth'] else 'abandoned'


def _row_field(row, name, default=None):
    return row[name] if name in row.keys() and row[name] is not None else default


def blocking_job(db):
    """Describe the highest-priority active job currently occupying capacity, for metrics."""
    rows = db.execute(
        'SELECT kind, priority FROM jobs WHERE started IS NOT NULL ORDER BY priority, ticket LIMIT 1'
    ).fetchall()
    if not rows:
        return None
    row = rows[0]
    prio = _row_field(row, 'priority', 2)
    return f"{row['kind']}:P{prio}"


def _find_stale_snapshots(rows, now):
    """Run libproc/proc liveness checks OUTSIDE the SQLite write transaction (#2166)."""
    stale = {}
    for row in rows:
        state = owner_state(row)
        quarantined_at = _row_field(row, 'quarantined_at')
        if quarantined_at is not None and (now - float(quarantined_at)) >= QUARANTINE_TTL_SECONDS:
            stale[row['ticket']] = (row['pid'], row['birth'], row['owned'])
            continue
        if state == 'abandoned':
            # Never signal from a persisted record. Keep accounting for survivors.
            # A held slot owns no pids, so it goes once its suite's runner has exited.
            if not refresh({int(p): b for p, b in json.loads(row['owned']).items()}):
                stale[row['ticket']] = (row['pid'], row['birth'], row['owned'])
    return stale


def admit(db, ticket, state, *, skip_tickets=()):
    return admission(db, ticket, state, skip_tickets=skip_tickets) is None


def admission(db, ticket, state, *, skip_tickets=()):
    """Start `ticket` and return None, or return why it may not start yet (`admission_refusal`, #2196)."""
    now = time.time()
    cpu_budget, ram_budget, heavy_slots, reserve = current_budget()
    snapshot = db.execute('SELECT * FROM jobs ORDER BY ticket').fetchall()
    stale = _find_stale_snapshots(snapshot, now)
    skipped = set(skip_tickets)
    with db:
        db.execute('BEGIN IMMEDIATE')
        active, waiting, held = [], [], {}
        for row in db.execute('SELECT * FROM jobs ORDER BY ticket').fetchall():
            expected = stale.get(row['ticket'])
            if expected is not None and (row['pid'], row['birth'], row['owned']) == expected:
                db.execute('DELETE FROM jobs WHERE ticket=?', (row['ticket'],))
                continue
            if _row_field(row, 'held', 0):
                held[row['suite']] = row
            if row['started']:
                active.append((row['kind'], row['tree'], _row_field(row, 'priority', 2), _row_field(row, 'caller')))
            else:
                waiting.append(row)
        mine = next((row for row in waiting if row['ticket'] == ticket), None)
        if mine is None:
            return {'reason': 'not-queued'}
        slot = held.get(mine['suite']) if mine['suite'] else None
        if slot is not None and slot['kind'] == mine['kind'] and state != 'critical':
            # #2163: the next phase of a suite takes the slot its last phase left held,
            # ahead of the queue. Releasing it between phases let other suites' phases
            # take turns until every suite's second admission expired.
            db.execute('DELETE FROM jobs WHERE ticket=?', (slot['ticket'],))
            db.execute('UPDATE jobs SET started=? WHERE ticket=?', (time.time(), ticket))
            return None
        # #2166: waiters are ranked by (effective_priority, ticket); the decision is the
        # pure policy's, so the load simulation in the tests exercises this exact rule.
        found = admission_refusal(
            _record(mine), [_record(row) for row in waiting], active, state, now,
            cpu_budget=cpu_budget, ram_budget=ram_budget, heavy_slots=heavy_slots,
            interactive_reserve=reserve, skip_tickets=skipped, window=aging_seconds(),
            starvation=starvation_seconds(),
        )
        if found is not None:
            return found
        db.execute('UPDATE jobs SET started=? WHERE ticket=?', (time.time(), ticket))
        return None


def _record(row):
    return {'ticket': row['ticket'], 'kind': row['kind'], 'tree': row['tree'],
            'priority': _row_field(row, 'priority', 2), 'queued': row['queued'], 'caller': _row_field(row, 'caller')}


def waiting_reasons(rows, state, now):
    """Each waiting ticket's refusal, by the same rule `admission` applies (read-only; #2196). A phase whose
    suite holds a slot of its kind takes it ahead of the queue, so it has none."""
    cpu_budget, ram_budget, heavy_slots, reserve = current_budget()
    active = [(row['kind'], row['tree'], _row_field(row, 'priority', 2), _row_field(row, 'caller')) for row in rows if row['started']]
    waiting = [row for row in rows if not row['started']]
    held = {row['suite']: row['kind'] for row in rows if _row_field(row, 'held', 0) and row['suite']}
    records = [_record(row) for row in waiting]
    reasons = {}
    for row in waiting:
        if row['suite'] and held.get(row['suite']) == row['kind'] and state != 'critical':
            reasons[row['ticket']] = None
            continue
        reasons[row['ticket']] = admission_refusal(
            _record(row), records, active, state, now,
            cpu_budget=cpu_budget, ram_budget=ram_budget, heavy_slots=heavy_slots,
            interactive_reserve=reserve, window=aging_seconds(), starvation=starvation_seconds(),
        )
    return reasons


def record(db, ticket, owned):
    with db:
        db.execute('UPDATE jobs SET owned=? WHERE ticket=?', (json.dumps(owned), ticket))


def _prune_history(db):
    db.execute(f'''DELETE FROM history WHERE ticket IN
        (SELECT ticket FROM history ORDER BY finished DESC LIMIT -1 OFFSET {HISTORY_RETENTION})''')


def finish(db, ticket, wait_ms, run_ms, cpu_ms, peak, survivors, code, *, outcome=None, pressure_state=None):
    # Diagnostic only. Never consult history for admission, signalling or proof reuse.
    resolved_outcome = outcome
    if resolved_outcome is None:
        if survivors:
            resolved_outcome = 'infra_error'
        elif code == 0:
            resolved_outcome = 'passed'
        else:
            resolved_outcome = 'failed'
    now = time.time()
    with db:
        db.execute('''INSERT OR REPLACE INTO history
            (ticket,kind,tree,finished,wait_ms,run_ms,cpu_ms,peak,survivors,exit_code,head,suite,
             outcome,priority,caller,agent,pressure,queue_depth,blocked_by)
            SELECT ticket,kind,tree,?,?,?,?,?,?,?,?,?,?,priority,caller,agent,?,queue_depth,NULL
            FROM jobs WHERE ticket=?''',
            (now, wait_ms, run_ms, cpu_ms, peak, survivors, code,
             os.getenv('VERIFICATION_HISTORY_HEAD'), os.getenv('VERIFICATION_HISTORY_SUITE'),
             resolved_outcome, pressure_state, ticket))
        _prune_history(db)
        if not survivors:
            row = db.execute('SELECT kind, suite FROM jobs WHERE ticket=?', (ticket,)).fetchone()
            owner = suite_owner(row['suite']) if row and row['kind'] == 'heavy' else None
            if owner:
                # #2163: keep the slot for this suite's next phase. The row now belongs to the
                # runner shell, so it is abandoned, and removed, as soon as that shell exits.
                db.execute("UPDATE jobs SET pid=?, birth=?, owned='{}', held=1 WHERE ticket=?", (*owner, ticket))
            else:
                db.execute('DELETE FROM jobs WHERE ticket=?', (ticket,))
        else:
            db.execute('UPDATE jobs SET quarantined_at=? WHERE ticket=?', (now, ticket))


def abandon(db, ticket, wait_ms, outcome, code, *, pressure_state=None, blocked_by=None):
    """Record an un-admitted ticket (expired or cancelled while queued) before removing it (#2166)."""
    with db:
        db.execute('''INSERT OR REPLACE INTO history
            (ticket,kind,tree,finished,wait_ms,run_ms,cpu_ms,peak,survivors,exit_code,head,suite,
             outcome,priority,caller,agent,pressure,queue_depth,blocked_by)
            SELECT ticket,kind,tree,?, ?,0,0,0,0,?,?,?, ?,priority,caller,agent,?,queue_depth,?
            FROM jobs WHERE ticket=?''',
            (time.time(), wait_ms, code,
             os.getenv('VERIFICATION_HISTORY_HEAD'), os.getenv('VERIFICATION_HISTORY_SUITE'),
             outcome, pressure_state, blocked_by, ticket))
        _prune_history(db)
        db.execute('DELETE FROM jobs WHERE ticket=?', (ticket,))


def release(db, ticket):
    with db:
        db.execute('DELETE FROM jobs WHERE ticket=?', (ticket,))


def candidates(lines, trees, tracked):
    """Attribution is intentionally weaker than ownership. Never use for signals."""
    for line in lines:
        fields = line.split(None, 5)
        if len(fields) != 6:
            continue
        pid, parent, uid, age, cpu, command = fields
        if parent != '1' or uid != str(os.getuid()) or int(pid) in tracked:
            continue
        tree = next((t for t in trees if t + '/' in command), None)
        if 'ms-playwright/' in command:
            kind = 'browser'
        elif 'tests/hooks/' in command:
            kind = 'hook helper'
        elif tree and ('node' in command or 'vitest' in command):
            kind = 'node'
        else:
            continue
        yield dict(pid=int(pid), kind=kind, age=age, cpu=cpu, worktree=tree or 'unknown')


def describe_waiters(jobs, now):
    """Give each waiting job its place in the admission order, its effective priority, and the
    seconds until no later job can start ahead of it (0 once it is starving; #2181)."""
    waiting = [dict(job, priority=job['priority'], ticket=job['ticket'])
               for job in jobs if job['status'] == 'waiting']
    order = rank_waiters(waiting, now, aging_seconds(), starvation_seconds())
    place = {row['ticket']: index + 1 for index, row in enumerate(order)}
    for job in jobs:
        if job['status'] != 'waiting':
            continue
        job['position'] = place[job['ticket']]
        job['effective_priority'] = effective_priority(job['priority'], job['queued'], now)
        job['protected_in'] = max(0, int(starvation_seconds() - (now - job['queued'])))


def report(include_history=False):
    reading = pressure_reading()
    result = {'pressure': reading['state'], 'load': os.getloadavg(), 'reading': reading, 'jobs': []}
    if include_history:
        result['history'] = []
        result['passes'] = []
    if (ROOT / 'jobs.db').exists():
        with connect(readonly=True) as db:
            if include_history and db.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='passes'").fetchone():
                result['passes'] = [dict(r) for r in db.execute(
                    'SELECT * FROM passes ORDER BY rowid DESC LIMIT 256')]
            if include_history and db.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='history'").fetchone():
                result['history'] = [dict(r) for r in db.execute(
                    'SELECT * FROM history ORDER BY finished DESC LIMIT 512')]
            rows = db.execute('SELECT * FROM jobs ORDER BY ticket').fetchall()
            reasons = waiting_reasons(rows, reading['state'], time.time())
            for row in rows:
                status = owner_state(row)
                if status == 'live':
                    status = 'running' if row['started'] else 'waiting'
                    if 'held' in row.keys() and row['held']:
                        status = 'held'
                result['jobs'].append(dict(ticket=row['ticket'], kind=row['kind'], worktree=row['tree'],
                    status=status, pid=row['pid'], age=int(time.time()-row['queued']),
                    priority=_row_field(row, 'priority', 2),
                    caller=_row_field(row, 'caller'),
                    agent=_row_field(row, 'agent'),
                    queued=row['queued'],
                    tracked=list(json.loads(row['owned']))))
                if status == 'waiting':
                    result['jobs'][-1]['why'] = explain(reasons.get(row['ticket']), reading)
    describe_waiters(result['jobs'], time.time())
    result['suspected_orphans'] = []
    try:
        trees = subprocess.check_output(['git', 'worktree', 'list', '--porcelain', '-z'])
        paths = [os.fsdecode(line[9:]) for line in trees.split(b'\0') if line.startswith(b'worktree ')]
        rows = subprocess.check_output(['ps', '-axww', '-o', 'pid=,ppid=,uid=,etime=,time=,command='])
        tracked = {int(pid) for job in result['jobs'] if job['status'] == 'running'
                   for pid in job['tracked']}
        result['suspected_orphans'] = list(candidates(os.fsdecode(rows).splitlines(), paths, tracked))
    except (OSError, subprocess.CalledProcessError):
        result['suspected_orphans'] = None
    return result


def record_proof_reuse(db, caller='pre-push', suite='regular', head='', tree=None, agent=None):
    """Record a proof-reused skip event in history (#2166)."""
    worktree = str(tree or os.getcwd())
    now = time.time()
    detected_agent = agent or detect_agent()
    db.execute('BEGIN IMMEDIATE')
    try:
        db.execute(
            '''INSERT INTO history(kind,tree,finished,wait_ms,run_ms,cpu_ms,peak,survivors,
               exit_code,head,suite,outcome,priority,caller,agent,pressure,queue_depth,blocked_by)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)''',
            ('heavy', worktree, now, 0, 0, 0, 0, 0, 0, head or '', suite or 'regular',
             'proof_reused', 0, caller or 'pre-push', detected_agent, pressure(), 0, None),
        )
        db.commit()
    except Exception:
        db.rollback()
        raise


if __name__ == '__main__' and sys.argv[1:] == ['--passed']:
    with connect() as database:
        save_pass(database, os.environ['VERIFICATION_HISTORY_HEAD'], os.environ['VERIFICATION_HISTORY_SUITE'])
elif __name__ == '__main__' and len(sys.argv) >= 2 and sys.argv[1] == '--proof-reused':
    caller_arg = sys.argv[2] if len(sys.argv) >= 3 else 'pre-push'
    suite_arg = sys.argv[3] if len(sys.argv) >= 4 else 'regular'
    head_arg = sys.argv[4] if len(sys.argv) >= 5 else os.environ.get('VERIFICATION_HISTORY_HEAD', '')
    with connect() as database:
        record_proof_reuse(database, caller=caller_arg, suite=suite_arg, head=head_arg)
