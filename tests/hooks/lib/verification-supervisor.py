"""Failure injection using only this fixture's own short-lived children."""
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
from unittest.mock import patch
import contextlib
import io

scripts = Path(__file__).resolve().parents[3] / 'scripts'
sys.path.insert(0, str(scripts))
from verification_budget import admit, candidates, connect, enqueue, finish, fits, release, save_pass
from verification_processes import identity, refresh, signal_owned
import verification_processes as processes
import verification_budget as budget

# A disappearing sibling must not abort the entire walk or grant signal authority.
def sample(pid):
    if pid == 101:
        raise processes.Unobservable('transient')
    return (100, 2) if pid == 102 else (1, 1)


with patch.object(processes, 'identity', sample), patch.object(
        processes, 'children', lambda pid: [101, 102] if pid == 100 else []), patch.object(os, 'kill') as send:
    assert refresh({100: 1}) == {100: 1, 102: 2}
    assert refresh({101: 3}) == {101: 3}
    assert signal_owned({101: 3, 102: 2}, signal.SIGTERM) == {(102, 2)}
    send.assert_called_once_with(102, signal.SIGTERM)

assert fits('edit', 'a', [('heavy', 'b')], 'normal')
assert not fits('edit', 'a', [('edit', 'a')], 'normal')
assert not fits('build', 'a', [('build', 'b')], 'normal')
assert not fits('heavy', 'a', [('build', 'b')], 'normal', interactive_waiting=False)
assert not fits('build', 'a', [('browser', 'b')], 'normal', interactive_waiting=False)
assert not fits('build', 'a', [('heavy', 'b'), ('focused', 'c')], 'normal', interactive_waiting=False)
assert not fits('browser', 'a', [('browser', 'b')], 'normal')
assert not fits('heavy', 'a', [], 'busy')
assert not fits('edit', 'a', [], 'critical')
sample = [f'100 1 {os.getuid()} 01:20 0:03 /cache/ms-playwright/firefox',
          f'101 1 {os.getuid()} 01:20 0:03 node /tree/tests/hooks/probe',
          f'102 1 {os.getuid()} 01:20 0:03 node /somewhere/else',
          f'103 2 {os.getuid()} 01:20 0:03 node /tree/worker']
assert list(candidates(sample, ['/tree'], {100})) == [
    dict(pid=101, kind='hook helper', age='01:20', cpu='0:03', worktree='/tree')]

with tempfile.TemporaryDirectory() as tmp:
    db = connect(Path(tmp))
    full = ['yarn', 'vitest', 'run']
    regular = ['sh', 'scripts/run-tests-by-local-tier.sh', 'regular']
    with patch.object(budget, 'mac_capacity', return_value=(10, 32, 1)) as capacity, \
            patch.object(os, 'getloadavg', return_value=(3, 3, 3)) as load:
        ticket = enqueue(db, 'heavy')
        assert admit(db, ticket, 'normal')
        # #2166 Phase 1: solo heavy Vitest (full OR regular) gets 4 workers on >=8-core/24 GiB Mac.
        assert budget.worker_limit(db, ticket, 'heavy', full, '') == 4
        assert budget.worker_limit(db, ticket, 'heavy', regular, '') == 4
        hooks = ['bash', 'tests/hooks/run.sh', '--local-shards']
        assert budget.local_command(db, ticket, 'heavy', hooks) == hooks + ['4']
        assert budget.local_command(db, ticket, 'hooks', hooks) == hooks
        assert budget.local_command(db, ticket, 'heavy', hooks[:2]) == hooks[:2]
        assert budget.worker_limit(db, ticket, 'heavy', full, '1') == 1
        assert budget.worker_limit(db, ticket, 'heavy', full, '2') == 2
        assert budget.worker_limit(db, ticket, 'heavy', full + ['tests'], '') == 3
        assert budget.worker_limit(db, ticket, 'heavy', ['bash', 'tests/hooks/run.sh'], '') == 3
        assert budget.worker_limit(db, ticket, 'focused', full, '') == 1
        # #2166 Phase 2: 10-core/32 GiB Mac admits 3 concurrent heavy jobs + 1 long 1-core job!
        second_heavy = enqueue(db, 'heavy')
        assert budget.worker_limit(db, ticket, 'heavy', full, '') == 3
        assert admit(db, second_heavy, 'normal'), '10-core/32 GiB Mac admits 2nd concurrent heavy job'
        assert budget.local_command(db, ticket, 'heavy', hooks) == hooks + ['3']
        assert budget.worker_limit(db, ticket, 'heavy', full, '') == 3
        third_heavy = enqueue(db, 'heavy')
        assert admit(db, third_heavy, 'normal'), '10-core/32 GiB Mac admits 3rd concurrent heavy job'
        fourth_heavy = enqueue(db, 'heavy')
        assert not admit(db, fourth_heavy, 'normal'), '4th heavy job must wait (max 3 heavy slots)'
        # A 1-core `long` diagnostic (ai-long / perf) runs concurrently alongside all 3 heavy suites
        # without consuming a heavy slot, and serializes against a 2nd `long` job.
        long_job = enqueue(db, 'long')
        assert admit(db, long_job, 'normal'), '1-core long job must fit alongside 3 heavy suites'
        second_long = enqueue(db, 'long')
        assert not admit(db, second_long, 'normal'), '2nd long job must serialize on exclusive long resource'
        # Interactive edit still fits via the 2-unit interactive reserve alongside 3 heavy + 1 long.
        edit_job = enqueue(db, 'edit')
        assert admit(db, edit_job, 'normal'), 'interactive edit must fit via interactive reserve'
        release(db, edit_job)
        release(db, second_long)
        release(db, long_job)
        release(db, fourth_heavy)
        release(db, third_heavy)
        release(db, second_heavy)
        # Sustained 5-min load >= 1.5 * cores drops contended hook shards back to 2-way.
        load.return_value = (18, 16, 8)
        assert budget.local_command(db, ticket, 'heavy', hooks) == hooks
        assert budget.worker_limit(db, ticket, 'heavy', full, '') == 3
        load.return_value = (3, 3, 3)
        # 8-core / 24 GiB host keeps 2 heavy slots (3rd waits).
        capacity.return_value = (8, 24, 1)
        s2 = enqueue(db, 'heavy')
        assert admit(db, s2, 'normal')
        s3 = enqueue(db, 'heavy')
        assert not admit(db, s3, 'normal')
        release(db, s3)
        release(db, s2)
        for sample_capacity in [(4, 32, 1), (10, 16, 1), (0, 0, 0)]:
            capacity.return_value = sample_capacity
            assert budget.local_command(db, ticket, 'heavy', hooks) == hooks
            assert budget.worker_limit(db, ticket, 'heavy', full, '') == 2
        release(db, ticket)
    db.executemany('INSERT INTO passes VALUES(?,?,?,?)',
                   [(tmp, str(i), 'regular', i) for i in range(256)])
    save_pass(db, '256', 'publication-subset')
    passes = db.execute('SELECT head,suite FROM passes ORDER BY rowid').fetchall()
    assert len(passes) == 256 and passes[0]['head'] == '1'
    assert tuple(passes[-1]) == ('256', 'publication-subset')
    # Small-host (6 CPU / 1 heavy slot) budget contract
    with patch.object(budget, 'mac_capacity', return_value=(4, 16, 1)):
        tickets = [enqueue(db, 'focused') for i in range(10)]
        assert not admit(db, tickets[-1], 'normal')
        assert [admit(db, t, 'normal') for t in tickets] == [True]*6 + [False]*4
        release(db, tickets[0])
        assert admit(db, tickets[6], 'normal')
        for ticket in tickets[1:]:
            release(db, ticket)

        # A short build can use idle interactive capacity during a long suite.
        # Even a younger interactive request gets first refusal on that reserve.
        heavy = enqueue(db, 'heavy')
        assert admit(db, heavy, 'normal')
        build = enqueue(db, 'build')
        edit = enqueue(db, 'edit')
        assert not admit(db, build, 'normal')
        assert admit(db, edit, 'normal')
        assert not admit(db, build, 'normal')
        release(db, edit)
        assert not admit(db, build, 'busy')
        assert not admit(db, build, 'critical')
        assert admit(db, build, 'normal')
        waiting = [enqueue(db, k) for k in ('build', 'focused', 'browser', 'heavy')]
        assert all(not admit(db, t, 'normal') for t in waiting)
        release(db, build)
        assert admit(db, waiting[1], 'normal')
        for t in waiting:
            release(db, t)
        for kind in ('browser', 'hooks'):
            t = enqueue(db, kind)
            assert not admit(db, t, 'normal')
            release(db, t)
        release(db, heavy)
    db.close()

    # #2163: a suite keeps its heavy slot between phases (tested under 1-slot contention).
    sdb = connect(Path(tmp) / 'suite')
    runner = subprocess.Popen(['sleep', '30'])
    with patch.object(budget, 'mac_capacity', return_value=(4, 16, 1)):
        try:
            with patch.dict(os.environ, {budget.SUITE_ENV: str(runner.pid)}):
                key = budget.suite_key()
            assert key and key.startswith(f'{runner.pid}:') and budget.suite_owner(key)[0] == runner.pid
            assert budget.suite_key('') is None and budget.suite_owner('') is None
            assert budget.suite_owner(f'{runner.pid}:1') is None, 'a reused pid is not the runner'
            first = enqueue(sdb, 'heavy', key)
            assert admit(sdb, first, 'normal')
            other = enqueue(sdb, 'heavy')
            assert not admit(sdb, other, 'normal')
            finish(sdb, first, 0, 1, 1, 1, 0, 0)
            row = sdb.execute('SELECT pid, held, owned FROM jobs WHERE ticket=?', (first,)).fetchone()
            assert tuple(row) == (runner.pid, 1, '{}'), 'the runner shell owns the held slot'
            assert not admit(sdb, other, 'normal'), 'a waiter cannot take a held slot'
            borrowing = enqueue(sdb, 'build')
            assert admit(sdb, borrowing, 'normal'), 'a build still borrows beside a held suite'
            release(sdb, borrowing)
            stranger = enqueue(sdb, 'heavy', 'not-this-suite')
            assert not admit(sdb, stranger, 'normal')
            release(sdb, stranger)
            light = enqueue(sdb, 'focused', key)
            assert admit(sdb, light, 'normal')
            finish(sdb, light, 0, 1, 1, 1, 0, 0)
            assert sdb.execute('SELECT count(*) FROM jobs WHERE ticket=?', (light,)).fetchone()[0] == 0, \
                'only a heavy phase holds'
            second = enqueue(sdb, 'heavy', key)
            assert not admit(sdb, second, 'critical'), 'critical pressure still pauses the next phase'
            assert admit(sdb, second, 'normal'), 'the next phase goes ahead of the older waiter'
            assert sdb.execute('SELECT count(*) FROM jobs WHERE ticket=?', (first,)).fetchone()[0] == 0
            assert not admit(sdb, other, 'normal')
            finish(sdb, second, 0, 1, 1, 1, 0, 0)
            assert sdb.execute('SELECT count(*) FROM history WHERE ticket IN (?, ?)',
                              (first, second)).fetchone()[0] == 2, 'each phase keeps its history row'
            assert not admit(sdb, other, 'normal')
        finally:
            runner.terminate()
            runner.wait()
        assert admit(sdb, other, 'normal'), 'a held slot is freed once its runner exits'
        assert sdb.execute('SELECT count(*) FROM jobs').fetchone()[0] == 1
        release(sdb, other)
        orphaned = enqueue(sdb, 'heavy', key)
        assert admit(sdb, orphaned, 'normal')
        finish(sdb, orphaned, 0, 1, 1, 1, 0, 0)
        assert sdb.execute('SELECT count(*) FROM jobs').fetchone()[0] == 0, 'no hold for an exited runner'
    sdb.close()

    # A queue created before #2163 gains the two columns in place.
    legacy = Path(tmp) / 'legacy'
    legacy.mkdir(mode=0o700)
    with sqlite3.connect(legacy / 'jobs.db') as old:
        old.execute('''CREATE TABLE jobs (ticket INTEGER PRIMARY KEY AUTOINCREMENT, pid INTEGER,
            birth INTEGER, kind TEXT, tree TEXT, queued REAL, started REAL, owned TEXT DEFAULT '{}')''')
        old.execute("INSERT INTO jobs(pid,birth,kind,tree,queued) VALUES(1,1,'heavy','/t',0)")
    with connect(legacy) as migrated:
        assert tuple(migrated.execute('SELECT suite, held FROM jobs').fetchone()) == (None, 0)
    connect(legacy).close()

    # Every clone and worktree shares the queue, so a newer supervisor may already have added columns. A
    # positional insert then fails and loses the job's completion record: on 2026-12-20, while #2166 was in
    # progress, every push gate and durable run on the older code exited 2 although its tests passed. This
    # schema has one column more than this code knows, in each table it writes.
    newer = Path(tmp) / 'newer'
    newer.mkdir(mode=0o700)
    with sqlite3.connect(newer / 'jobs.db') as ahead:
        ahead.execute('''CREATE TABLE history (ticket INTEGER PRIMARY KEY, kind TEXT, tree TEXT, finished REAL,
            wait_ms INTEGER, run_ms INTEGER, cpu_ms INTEGER, peak INTEGER, survivors INTEGER,
            exit_code INTEGER, head TEXT, suite TEXT, outcome TEXT DEFAULT 'completed', priority INTEGER DEFAULT 2,
            caller TEXT, agent TEXT, pressure TEXT, queue_depth INTEGER DEFAULT 0, blocked_by TEXT,
            future TEXT DEFAULT 'later')''')
        ahead.execute('CREATE TABLE passes (tree TEXT, head TEXT, suite TEXT, finished REAL, caller TEXT)')
    with connect(newer) as shared:
        job = enqueue(shared, 'focused')
        assert admit(shared, job, 'normal')
        finish(shared, job, 1, 2, 3, 1, 0, 0)
        row = shared.execute('SELECT kind, exit_code, future FROM history WHERE ticket=?', (job,)).fetchone()
        assert tuple(row) == ('focused', 0, 'later'), 'a newer column keeps its default'
        save_pass(shared, 'abc', 'regular')
        assert tuple(shared.execute('SELECT head, suite, caller FROM passes').fetchone()) == ('abc', 'regular', None)

    # Use the real owner loop with an isolated queue and deterministic pressure.
    code = """
import sys,runpy,pathlib
sys.path.insert(0, sys.argv[1])
import verification_budget as budget
connect = budget.connect
root = pathlib.Path(sys.argv[2])
budget.connect = lambda: connect(root)
def host_sample():
    (root / 'sampled').touch()
    return {'mem_level': 1, 'load5': 0.0, 'cores': 10}
budget.host_sample = host_sample
sys.argv = sys.argv[3:]
runpy.run_path(sys.argv[0], run_name='__main__')
"""
    client_code = """
import pathlib, sys, time
root = pathlib.Path(sys.argv[1])
deadline = time.monotonic() + 10
while not (root / 'release').exists():
    assert time.monotonic() < deadline
    time.sleep(0.03)
"""
    group = []
    db = connect(Path(tmp))
    expected_active = budget.current_budget()[0]
    n_jobs = max(10, expected_active + 2)
    try:
        for _ in range(n_jobs):
            read, write = os.pipe()
            try:
                owner = subprocess.Popen([sys.executable, '-B', '-c', code, str(scripts), tmp,
                    str(scripts / 'verification-supervisor.py'), '--owner', str(os.getpid()),
                    str(write), '-1', 'focused', sys.executable, '-B', '-c', client_code, tmp],
                    pass_fds=(write,))
                group.append((owner, read))
            finally:
                os.close(write)
        deadline = time.monotonic() + 8
        while True:
            rows = db.execute('SELECT pid,started,owned FROM jobs').fetchall()
            active = [r for r in rows if r['started']]
            assert len(active) <= expected_active and time.monotonic() < deadline
            if len(rows) == n_jobs and len(active) == expected_active and all(r['owned'] != '{}' for r in active):
                break
            time.sleep(0.03)
        victim = next(p for p, _ in group if p.pid == active[0]['pid'])
        victim.terminate()
        assert victim.wait(timeout=5) == 143
    finally:
        (Path(tmp) / 'release').touch()
        for proc, read in group:
            proc.wait(timeout=10)
            with os.fdopen(read, 'rb') as result:
                assert result.read() == b'complete'
    assert sorted(p.returncode for p, _ in group) == [0]*(n_jobs - 1) + [143]
    assert db.execute('SELECT count(*) FROM jobs').fetchone()[0] == 0
    rows = db.execute('SELECT * FROM history ORDER BY wait_ms').fetchall()
    assert len(rows) == n_jobs and all(r['survivors'] == 0 for r in rows)
    # The supervisor read pressure through the stubbed sample. A stub that stops binding (#2196: it once missed a
    # renamed reader) leaves the clients on the real host's load, and this fails on that cause, on any host.
    assert (Path(tmp) / 'sampled').exists(), 'the supervisor read host pressure around host_sample'
    print(f"10 clients, 6 active, 4 queued, one interrupted, no survivors. "
          f"Queue p50 {rows[4]['wait_ms']}ms p90 {rows[8]['wait_ms']}ms")
    db.close()

    sibling = subprocess.Popen(['sleep', '20'])
    try:
        assert sibling.pid in refresh({os.getpid(): identity(os.getpid())[1]})
        wrong = {sibling.pid: identity(sibling.pid)[1]+1}
        assert not refresh(wrong)
        signal_owned(wrong, signal.SIGTERM)
        fixture = """
import os, subprocess, time, sys, signal
from pathlib import Path
child = subprocess.Popen(['sleep','15'], start_new_session=True)
Path(sys.argv[1]).write_text(str(child.pid))
time.sleep(0.65)
if sys.argv[2] == 'kill':
    os.kill(os.getpid(), signal.SIGKILL)
"""
        for mode, expected in [('exit', 0), ('kill', 137)]:
            marker = Path(tmp) / mode
            read, write = os.pipe()
            owner = subprocess.Popen([sys.executable, '-B', '-c', code, str(scripts), tmp,
                str(scripts / 'verification-supervisor.py'), '--owner', str(os.getpid()),
                str(write), '-1', 'browser', sys.executable, '-c', fixture, str(marker), mode], pass_fds=(write,))
            os.close(write)
            try:
                assert owner.wait(timeout=10) == expected
                assert os.read(read, 20) == b'complete'
                assert identity(int(marker.read_text())) is None, 'detached child escaped'
                with connect(Path(tmp)) as history:
                    row = history.execute('SELECT * FROM history ORDER BY ticket DESC LIMIT 1').fetchone()
                    assert row['exit_code'] == expected and row['survivors'] == 0
                    assert row['peak'] >= 2 and row['cpu_ms'] >= 0
                    assert row['wait_ms'] >= 0 and row['run_ms'] > 0
                assert sibling.poll() is None
            finally:
                os.close(read)
                if owner.poll() is None:
                    owner.terminate()
                    owner.wait(timeout=6)
    finally:
        sibling.terminate()
        sibling.wait()

# An expired admission exits 75 and marks the caller's refusal file (#2085), so
# run-test-suite.sh can tell "never admitted" from a test that exited 75.
import importlib.util
from types import SimpleNamespace
NORMAL_READING = {'state': 'normal', 'mem_level': 1, 'load5': 1.0, 'cores': 10}
spec = importlib.util.spec_from_file_location('supervisor_under_test', scripts / 'verification-supervisor.py')
supervisor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(supervisor)
with patch.dict(os.environ, {'HVL_RUNAWAY_TIMER': 'test suite'}), \
        patch.object(supervisor, 'connect', side_effect=AssertionError('queued inside timer')):
    assert supervisor.supervise(os.getppid(), 'heavy', ['true']) == 2
with tempfile.TemporaryDirectory() as tmp:
    waits = Path(tmp) / 'waits'
    waits.write_text('13\n')
    # Advance a synthetic clock during admission, then execute a real short child.
    clock = iter([0.0, 0.0])
    fake_time = SimpleNamespace(monotonic=lambda: next(clock, 953.4), sleep=time.sleep, time=time.time)
    with patch.dict(os.environ, {'HVL_WAIT_LOG_FILE': str(waits)}), \
            patch.object(supervisor, 'watch_signals', lambda: None), \
            patch.object(supervisor, 'connect', lambda: connect(Path(tmp))), \
            patch.object(supervisor, 'pressure_reading', lambda: NORMAL_READING), \
            patch.object(supervisor, 'time', fake_time), \
            patch.object(supervisor, 'worker_limit', lambda *_a: 1):
        assert supervisor.supervise(os.getppid(), 'build', ['true']) == 0
        assert waits.read_text() == '13\n953\n'
        assert 'HVL_WAIT_LOG_FILE' not in supervisor.environment(None, 'heavy', 1, ['true'])
with tempfile.TemporaryDirectory() as tmp:
    refused = Path(tmp) / 'refused'
    refused.write_text('')
    # #2166 INV-2: batch/heavy jobs without a caller deadline wait unboundedly (None),
    # interactive keeps 180s, and explicit deadlines/timeouts still fail closed and record history.
    assert supervisor.wait_limit_seconds('heavy', {}) is None
    assert supervisor.wait_limit_seconds('build', {}) is None
    assert supervisor.wait_limit_seconds('edit', {}) == 180.0
    assert supervisor.wait_limit_seconds('heavy', {'VERIFICATION_ADMISSION_TIMEOUT_SECONDS': '45'}) == 45.0
    assert supervisor.wait_limit_seconds('heavy', {'VERIFICATION_WAIT_DEADLINE_EPOCH': str(int(time.time()) + 60)}) <= 60.0
    clock = iter([0.0, 12.0, 46.0])
    fake_time = SimpleNamespace(monotonic=lambda: next(clock), sleep=lambda _s: None, time=time.time)
    saved = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)}
    try:
        with patch.object(supervisor, 'connect', lambda: connect(Path(tmp))), \
                patch.object(supervisor, 'admission', lambda *_a, **_k: {'reason': 'heavy-slots-full'}), \
                patch.object(supervisor, 'pressure_reading', lambda: NORMAL_READING), \
                patch.object(supervisor, 'time', fake_time), \
                patch.dict(os.environ, {'VERIFICATION_ADMISSION_REFUSED_FILE': str(refused),
                                        'VERIFICATION_ADMISSION_TIMEOUT_SECONDS': '45',
                                        'VERIFICATION_CALLER': 'pre-push',
                                        'VERIFICATION_PRIORITY': '0'}):
            waited_said = io.StringIO()
            with contextlib.redirect_stderr(waited_said):
                assert supervisor.supervise(os.getppid(), 'heavy', ['true']) == 75
        # #2196: a refused waiter says why before its admission expires.
        assert 'verification: heavy waiting 0m12s for admission: every heavy slot is in use' in \
            waited_said.getvalue(), waited_said.getvalue()
        assert refused.read_text() == 'admission-expired\n'
        with connect(Path(tmp)) as queue:
            assert queue.execute('SELECT count(*) FROM jobs').fetchone()[0] == 0
            hist = queue.execute('SELECT outcome, exit_code, run_ms, priority, caller FROM history').fetchone()
            assert tuple(hist) == ('admission_timeout', 75, 0, 0, 'pre-push')
    finally:
        for sig, handler in saved.items():
            signal.signal(sig, handler)
    # The admitted job never sees the marker path, priority, caller, or deadline: nested jobs stay isolated.
    with patch.object(supervisor, 'worker_limit', lambda *_a: 1), \
            patch.dict(os.environ, {'VERIFICATION_ADMISSION_REFUSED_FILE': str(refused),
                                    'VERIFICATION_PRIORITY': '0',
                                    'VERIFICATION_CALLER': 'pre-push',
                                    'VERIFICATION_WAIT_DEADLINE_EPOCH': '9999999999'}):
        child_env = supervisor.environment(None, 'heavy', 1, ['true'])
        for key_name in ('VERIFICATION_ADMISSION_REFUSED_FILE', 'VERIFICATION_PRIORITY',
                         'VERIFICATION_CALLER', 'VERIFICATION_WAIT_DEADLINE_EPOCH'):
            assert key_name not in child_env
    # What a phase starts never joins, or holds, the runner's suite (#2163).
    with patch.object(supervisor, 'worker_limit', lambda *_a: 1), \
            patch.dict(os.environ, {'VERIFICATION_SUITE_OWNER': str(os.getpid())}):
        assert 'VERIFICATION_SUITE_OWNER' not in supervisor.environment(None, 'heavy', 1, ['true'])

# #2166 INV-3 / INV-6 / INV-7 + sliced metrics & anomaly detectors.
import verification_metrics as metrics

with tempfile.TemporaryDirectory() as tmp:
    pdb = connect(Path(tmp))
    assert pdb.execute('PRAGMA journal_mode').fetchone()[0].lower() == 'wal'
    # Priority inference from command tokens (ai-long-horizon / perf-report -> P3 without touching their scripts).
    assert budget.job_priority('heavy', {}, ['node', 'scripts/run-with-timeout.mjs', '8400', 'ai-long-horizon']) == 3
    assert budget.job_priority('heavy', {}, ['node', 'scripts/run-with-timeout.mjs', '600', 'perf-report']) == 3
    assert budget.job_priority('heavy', {'CONQUESTORIA_PUBLICATION': '1'}, ['yarn', 'vitest', 'run']) == 0
    assert budget.job_priority('edit', {}, ['node', 'scripts/edit-check.mjs']) == 1

    # Priority ordering under 1-slot contention: P0 jumps ahead of queued P2 and P3.
    with patch.object(budget, 'mac_capacity', return_value=(4, 16, 1)):
        active_heavy = enqueue(pdb, 'heavy', priority=2, caller='durable')
        assert admit(pdb, active_heavy, 'normal')
        wait_bg = enqueue(pdb, 'heavy', priority=3, caller='ai-long')
        wait_std = enqueue(pdb, 'heavy', priority=2, caller='durable')
        wait_pub = enqueue(pdb, 'heavy', priority=0, caller='pre-push')
        release(pdb, active_heavy)
        assert not admit(pdb, wait_bg, 'normal'), 'P3 must yield to queued P0'
        assert not admit(pdb, wait_std, 'normal'), 'P2 must yield to queued P0'
        assert admit(pdb, wait_pub, 'normal'), 'P0 publication must admit first'
        release(pdb, wait_pub)
        assert not admit(pdb, wait_bg, 'normal'), 'P3 must yield to queued P2'
        assert admit(pdb, wait_std, 'normal'), 'P2 admits ahead of P3'
        release(pdb, wait_std)
        # Anti-starvation aging: P3 aged past window promotes to P2 and beats a freshly queued P2.
        assert budget.effective_priority(3, 0.0, 600.0, window=600) == 2
        assert budget.effective_priority(3, 0.0, 1200.0, window=600) == 1
        assert budget.effective_priority(3, 0.0, 1799.0, window=600) == 1, 'aging alone stops at P1'
        assert budget.effective_priority(3, 0.0, 1800.0, window=600) == 0, 'a starving waiter ranks with P0 (#2181)'
        assert budget.effective_priority(1, 0.0, 1800.0, window=600) == 0
        assert budget.effective_priority(0, 0.0, 0.0, window=600) == 0
        pdb.execute('UPDATE jobs SET queued=? WHERE ticket=?', (time.time() - 700, wait_bg))
        fresh_std = enqueue(pdb, 'heavy', priority=2, caller='durable')
        assert not admit(pdb, fresh_std, 'normal'), 'aged P3 (now P2, older ticket) beats fresh P2'
        assert admit(pdb, wait_bg, 'normal')
        release(pdb, wait_bg)
        release(pdb, fresh_std)

        # #2181: a push queued after a starving long run no longer starts ahead of it.
        starving_long = enqueue(pdb, 'heavy', priority=3, caller='ai-long')
        pdb.execute('UPDATE jobs SET queued=? WHERE ticket=?',
                    (time.time() - budget.DEFAULT_STARVATION_SECONDS - 5, starving_long))
        later_push = enqueue(pdb, 'heavy', priority=0, caller='pre-push')
        assert not admit(pdb, later_push, 'normal'), 'a later push yields to a starving long run'
        assert admit(pdb, starving_long, 'normal')
        release(pdb, starving_long)
        assert admit(pdb, later_push, 'normal')
        release(pdb, later_push)

        # Quarantine TTL eviction: a wedged survivor row cannot block forever after QUARANTINE_TTL_SECONDS.
        wedged = enqueue(pdb, 'heavy', priority=2)
        assert admit(pdb, wedged, 'normal')
        finish(pdb, wedged, 0, 1000, 100, 1, 1, 2)
        pdb.execute('UPDATE jobs SET quarantined_at=? WHERE ticket=?',
                    (time.time() - budget.QUARANTINE_TTL_SECONDS - 5, wedged))
        next_job = enqueue(pdb, 'heavy', priority=0)
        assert admit(pdb, next_job, 'normal'), 'expired quarantine row must be evicted'
        release(pdb, next_job)
    # #2166: skip_tickets breaks cross-version head-of-line livelock after yield_grace.
    with patch.object(budget, 'mac_capacity', return_value=(8, 24, 1)):
        h1 = enqueue(pdb, 'heavy', priority=3)
        assert admit(pdb, h1, 'normal')
        h2_old = enqueue(pdb, 'heavy', priority=0)
        b_new = enqueue(pdb, 'build', priority=0)
        assert not admit(pdb, b_new, 'normal'), 'yields to earlier heavy during grace'
        assert admit(pdb, b_new, 'normal', skip_tickets=[h2_old]), 'build admits after grace if earlier waiter did not claim'
        release(pdb, b_new)
        h2_new = enqueue(pdb, 'heavy', priority=0)
        assert not admit(pdb, h2_new, 'normal'), 'yields to earlier heavy waiter during grace'
        assert admit(pdb, h2_new, 'normal', skip_tickets=[h2_old]), 'admits after grace if earlier waiter did not claim'
        release(pdb, h2_new)
        release(pdb, h2_old)
        release(pdb, h1)
    pdb.close()

    # INV-6: pressure() uses 5-min sustained load + OS memory pressure, ignoring 1-min spikes.
    with patch.object(budget, 'mac_value', return_value=1), \
            patch.object(os, 'cpu_count', return_value=10), \
            patch.object(os, 'getloadavg', return_value=(22.0, 12.0, 8.0)):
        assert budget.pressure() == 'normal'
    with patch.object(budget, 'mac_value', return_value=2), \
            patch.object(os, 'cpu_count', return_value=10), \
            patch.object(os, 'getloadavg', return_value=(5.0, 5.0, 5.0)):
        assert budget.pressure() == 'busy'
    with patch.object(budget, 'mac_value', return_value=1), \
            patch.object(os, 'cpu_count', return_value=10), \
            patch.object(os, 'getloadavg', return_value=(30.0, 26.0, 10.0)):
        assert budget.pressure() == 'busy'
    with patch.object(budget, 'mac_value', return_value=4), \
            patch.object(os, 'cpu_count', return_value=10), \
            patch.object(os, 'getloadavg', return_value=(2.0, 2.0, 2.0)):
        assert budget.pressure() == 'critical'

    # Metrics rollups & anomaly detectors over synthetic history.
    mdir = Path(tmp) / 'metrics'
    mdb = connect(mdir)
    now_ts = 1_800_000_000.0
    mdb.executemany(
        '''INSERT INTO history(ticket,kind,tree,finished,wait_ms,run_ms,cpu_ms,peak,survivors,
           exit_code,head,suite,outcome,priority,caller,agent,pressure,queue_depth,blocked_by)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)''',
        [
            (1, 'heavy', '/wt/a', now_ts - 300, 90000, 0, 0, 0, 0, 75, 'aaaa1111', 'regular',
             'admission_timeout', 0, 'pre-push', 'claude', 'normal', 2, 'heavy:P2'),
            (2, 'heavy', '/wt/a', now_ts - 100, 1000, 200000, 300000, 4, 0, 0, 'aaaa1111', 'regular',
             'passed', 0, 'pre-push', 'claude', 'normal', 1, None),
            (3, 'heavy', '/wt/b', now_ts - 50, 500, 50000, 80000, 2, 1, 2, 'bbbb2222', 'full',
             'infra_error', 2, 'durable', 'codex', 'normal', 1, None),
        ],
    )
    mdb.commit()
    mdb.close()
    report_data = metrics.collect_metrics(root=mdir, window='24h', slice_by='caller', now=now_ts, host_cores=10)
    assert report_data['summary']['total'] == 3
    assert report_data['summary']['admission_timeout'] == 1
    assert report_data['slices']['pre-push']['dropped'] == 1
    assert report_data['slices']['pre-push']['passed'] == 1
    codes = {a['code'] for a in report_data['anomalies']}
    assert codes == {'drop_rate', 'priority_inversion', 'retry_storm', 'under_utilization', 'orphans'}, codes
    formatted = metrics.format_report(report_data)
    assert 'Anomalies:' in formatted and 'priority_inversion' in formatted

    # #2166: record_proof_reuse writes outcome='proof_reused' and surfaces in metrics summary.
    pr_dir = Path(tmp) / 'proof_reuse_metrics'
    pr_db = connect(pr_dir)
    budget.record_proof_reuse(pr_db, caller='pre-push', suite='regular', head='deadbeef', tree='/wt/a', agent='claude')
    pr_db.close()
    pr_report = metrics.collect_metrics(root=pr_dir, window='1h', slice_by='caller')
    assert pr_report['summary']['proof_reused'] == 1
    assert pr_report['summary']['proof_reuse_rate_pct'] == 100.0
    assert pr_report['slices']['pre-push']['proof_reused'] == 1
    assert 'reused=1' in metrics.format_report(pr_report)

# #2166 Phase 1: 10,000-state deterministic property fuzz of pure verification_policy.py
import random
import verification_policy as policy

rng = random.Random(2166)
refusals_seen = set()
all_kinds = tuple(policy.COST.keys())
trees = ('/wt/a', '/wt/b', '/wt/c', '/wt/d')
for _ in range(10_000):
    cores, gib = rng.choice([(4, 16), (8, 24), (10, 32), (16, 64)])
    cpu_b, ram_b, heavy_slots, reserve = policy.hardware_budget(cores, gib)
    state = rng.choice(('normal', 'busy', 'critical'))
    active = [
        (rng.choice(all_kinds), rng.choice(trees), rng.randint(0, 3))
        for _ in range(rng.randint(0, 4))
    ]
    kind = rng.choice(all_kinds)
    tree = rng.choice(trees)
    prio = rng.randint(0, 3)
    i_wait = rng.choice((True, False))
    p0_wait = rng.choice((True, False))
    ok = policy.fits_with_budget(
        kind, tree, active, state,
        interactive_waiting=i_wait,
        cpu_budget=cpu_b, ram_budget=ram_b, heavy_slots=heavy_slots,
        interactive_reserve=reserve, priority=prio, p0_waiting=p0_wait,
    )
    # #2196: the refusal a waiter reports is the rule that refused it, and is one of the named codes.
    why = policy.refusal(
        kind, tree, active, state,
        interactive_waiting=i_wait,
        cpu_budget=cpu_b, ram_budget=ram_b, heavy_slots=heavy_slots,
        interactive_reserve=reserve, priority=prio, p0_waiting=p0_wait,
    )
    assert ok == (why is None), (ok, why)
    if why is not None:
        assert why.split(':', 1)[0] in policy.REFUSALS, why
        refusals_seen.add(why.split(':', 1)[0])
    if ok:
        assert state != 'critical'
        if state == 'busy':
            assert kind in policy.INTERACTIVE
        total_cpu = policy._kind_cost(kind, heavy_slots)[0] + sum(
            policy._kind_cost(k, heavy_slots)[0] for k, _, _ in active
        )
        total_ram = policy._kind_cost(kind, heavy_slots)[1] + sum(
            policy._kind_cost(k, heavy_slots)[1] for k, _, _ in active
        )
        assert total_cpu <= (2 if state == 'busy' else cpu_b)
        assert total_ram <= ram_b
        heavy_count = (1 if kind in policy.HEAVY_KINDS else 0) + sum(
            1 for k, _, _ in active if k in policy.HEAVY_KINDS
        )
        if kind in policy.HEAVY_KINDS:
            assert heavy_count <= heavy_slots
        if kind == 'build':
            assert all(k != 'build' for k, _, _ in active)
        if kind == 'browser':
            assert all(k != 'browser' for k, _, _ in active)
        if kind == 'edit':
            assert all(not (k == 'edit' and t == tree) for k, t, _ in active)

# #2196: every way fits_with_budget refuses has a name, and the tests reach each one. Memory runs out only after
# CPU, a class slot or the heavy slots on every real hardware budget, so its guard is reached by a direct case.
assert policy.refusal('focused', '/wt/a', [], 'normal', ram_budget=1024) == 'ram-budget'
refusals_seen.add('ram-budget')
# #1934: the games of one campaign run are each a job of their own. One always runs, as a long run does; up to two
# more join it, but only while no full suite or hook suite runs or waits, and never beside another long run.
def game(ticket, tree='/wt/a', queued=0.0):
    return {'ticket': ticket, 'kind': 'long', 'tree': tree, 'priority': 3, 'queued': queued, 'caller': policy.GAME_CALLER}


HOST = dict(cpu_budget=12, ram_budget=24576, heavy_slots=3)
playing = ('long', '/wt/a', 3, policy.GAME_CALLER)
suite = ('heavy', '/wt/b', 0, None)
waiting_push = {'ticket': 1, 'kind': 'heavy', 'tree': '/wt/b', 'priority': 0, 'queued': 0.0}
waiting_perf = {'ticket': 2, 'kind': 'long', 'tree': '/wt/a', 'priority': 3, 'queued': 0.0, 'caller': 'perf-report'}


def may_play(active, waiting=(), mine=None, state='normal', now=60.0):
    mine = mine or game(9)
    found = policy.admission_refusal(mine, [*waiting, mine], active, state, now, **HOST)
    if found:
        refusals_seen.add(found['reason'].split(':', 1)[0])
    return found


assert may_play([]) is None
assert may_play([suite, suite, suite]) is None, 'the first game runs beside suites, as a long run always has'
assert may_play([playing]) is None and may_play([playing, playing]) is None
assert may_play([playing] * 3) == {'reason': 'class-busy:long'}
assert may_play([playing, suite]) == {'reason': 'game-yields'}
assert may_play([playing, ('hooks', '/wt/b', 2, None)]) == {'reason': 'game-yields'}
assert may_play([playing], [waiting_push]) == {'reason': 'game-yields'}
assert may_play([playing], state='busy') == {'reason': 'busy-pressure'}
# A game waiting longer than the starvation bound still yields: it must not turn into a claim on the host.
assert may_play([playing], [waiting_push], game(0), now=9000.0) == {'reason': 'game-yields'}
# Another long run (a timing measurement, an older worktree's campaign, another tree's game) stays exclusive.
for other in [('long', '/wt/a', 3, 'perf-report'), ('long', '/wt/a', 3, 'ai-long'), ('long', '/wt/a', 3),
              ('long', '/wt/z', 3, policy.GAME_CALLER)]:
    assert may_play([other]) == {'reason': 'class-busy:long'}, other
assert may_play([playing], mine=waiting_perf) == {'reason': 'class-busy:long'}
# One that waits gets the host once the games under way end, instead of waiting out the whole campaign.
assert may_play([playing], [waiting_perf]) == {'reason': 'game-yields'}
# Waiting games never hold a push, or the last heavy slot, back.
later_suite = {'ticket': 20, 'kind': 'heavy', 'tree': '/wt/c', 'priority': 2, 'queued': 8000.0}
old_games = [game(3), game(4)]
assert policy.admission_refusal(later_suite, [*old_games, later_suite], [playing, suite, suite], 'normal', 9000.0, **HOST) is None

assert refusals_seen == set(policy.REFUSALS) - {'queued-behind'}, sorted(set(policy.REFUSALS) - refusals_seen)

# #2196, the incident: every slot free, 5-minute load 26.0 on 10 cores. The waiter must say the host is busy and
# by how much, not leave a reader to guess at a deadlock from "0/2 slots in use".
incident_state = policy.pressure_state(1, 26.0, 10)
assert incident_state == 'busy'
heavy_waiter = {'ticket': 7, 'kind': 'heavy', 'tree': '/wt/a', 'priority': 2, 'queued': 0.0}
found = policy.admission_refusal(heavy_waiter, [heavy_waiter], [], incident_state, 60.0)
assert found == {'reason': 'busy-pressure'}, found
said = policy.explain_refusal(found, mem_level=1, load5=26.0, cores=10)
assert said == 'host busy: 5-minute load 26.0 >= 25.0 (2.5 x 10 cores); only edit, focused and types checks start', said
assert 'memory pressure level 2' in policy.explain_refusal(found, mem_level=2, load5=1.0, cores=10)
assert 'no new work starts' in policy.explain_refusal({'reason': 'critical-pressure'}, mem_level=1, load5=41.0, cores=10)
# The same waiter on a quiet host starts; an earlier waiter of its kind holds it and is named.
assert policy.admission_refusal(heavy_waiter, [heavy_waiter], [], 'normal', 60.0) is None
earlier = {'ticket': 3, 'kind': 'heavy', 'tree': '/wt/b', 'priority': 2, 'queued': 0.0}
found = policy.admission_refusal(heavy_waiter, [earlier, heavy_waiter], [], 'normal', 60.0)
assert found == {'reason': 'queued-behind', 'ticket': 3, 'kind': 'heavy'}, found
assert policy.explain_refusal(found, mem_level=1, load5=1.0, cores=10) == \
    'queued behind ticket 3 (heavy), which is admitted first'
assert policy.explain_refusal({'reason': 'class-busy:build'}, mem_level=1, load5=1.0, cores=10) == 'the one build slot is in use'
for code in set(policy.REFUSALS) - {'class-busy', 'queued-behind'}:
    assert policy.explain_refusal({'reason': code}, mem_level=1, load5=1.0, cores=10)

# Status computes each waiter's reason by the rule admission applies; a suite phase taking its held slot has none.
status_rows = [
    {'ticket': 1, 'kind': 'heavy', 'tree': '/wt/a', 'priority': 2, 'queued': 0.0, 'started': 1.0, 'suite': None, 'held': 0},
    {'ticket': 2, 'kind': 'heavy', 'tree': '/wt/b', 'priority': 2, 'queued': 5.0, 'started': None, 'suite': None, 'held': 0},
    {'ticket': 3, 'kind': 'heavy', 'tree': '/wt/c', 'priority': 2, 'queued': 6.0, 'started': 2.0, 'suite': 's', 'held': 1},
    {'ticket': 4, 'kind': 'heavy', 'tree': '/wt/c', 'priority': 2, 'queued': 7.0, 'started': None, 'suite': 's', 'held': 0},
]
with patch.object(budget, 'current_budget', return_value=(8, 22937, 2, 2)):
    reasons = budget.waiting_reasons(status_rows, 'normal', 60.0)
assert reasons == {2: {'reason': 'heavy-slots-full'}, 4: None}, reasons
with patch.object(budget, 'current_budget', return_value=(8, 22937, 2, 2)):
    assert budget.waiting_reasons(status_rows, 'busy', 60.0)[2] == {'reason': 'busy-pressure'}

# The waiting client reports after a short notice, again when the reason changes, and on a heartbeat; not every poll.
reporter = supervisor.WaitReporter('heavy', notice=10, heartbeat=300, change_gap=30)
busy = {'reason': 'busy-pressure'}
behind = {'reason': 'queued-behind', 'ticket': 3}
assert reporter.observe(busy, 'host busy', 3) is None
assert reporter.observe(busy, 'host busy', 10) == 'verification: heavy waiting 0m10s for admission: host busy'
assert reporter.observe(busy, 'host busy (load moved)', 200) is None
# A reason that flips between polls is reported at most once per gap, and a lasting change once the gap passes.
assert reporter.observe(behind, 'queued behind ticket 3', 250).endswith('queued behind ticket 3')
assert reporter.observe(busy, 'host busy', 255) is None
assert reporter.observe(behind, 'queued behind ticket 3', 256) is None
assert reporter.observe(busy, 'host busy', 281).endswith('host busy')
assert reporter.observe(busy, 'host busy', 500) is None
assert reporter.observe(busy, 'still', 581) == 'verification: heavy waiting 9m41s for admission: still'

# #2181: status gives each waiter its place in the admission order and when it stops being overtaken.
status_jobs = [
    {'ticket': 1, 'status': 'running', 'priority': 0, 'queued': 0.0},
    {'ticket': 2, 'status': 'waiting', 'priority': 3, 'queued': 0.0},
    {'ticket': 3, 'status': 'waiting', 'priority': 0, 'queued': 1500.0},
    {'ticket': 4, 'status': 'waiting', 'priority': 2, 'queued': 1900.0},
]
budget.describe_waiters(status_jobs, 2000.0)
assert 'position' not in status_jobs[0]
assert [(job['position'], job['effective_priority'], job['protected_in']) for job in status_jobs[1:]] == [
    (1, 0, 0), (2, 0, 1300), (3, 2, 1700)], status_jobs

# #2181: the owner's normal load is 5-10 agents with about 40% on long runs. Simulate 10
# agents (4 alternating an ai-long run with a full suite, 6 publishing) against the
# production admission rule, one-minute steps, and check that a long run is never starved:
# once a heavy waiter has waited the starvation bound, no heavy job queued after it starts
# ahead of it (unless it is the long-run kind and another long run holds the singleton).
STARVATION = policy.DEFAULT_STARVATION_SECONDS


def simulate_normal_load(seed, hours=14, arrivals_until=10):
    rng = random.Random(seed)
    cpu_b, ram_b, slots, reserve = policy.hardware_budget(10, 32)
    minute = 60
    agents = []
    for index in range(10):
        long_runner = index < 4
        agents.append({'tree': f'/wt/{index}', 'long': long_runner, 'turn': index % 2,
                       'next': rng.randint(0, 40) * minute, 'busy': False})
    waiting, active, done, violations = [], [], [], []
    ticket = 0
    for t in range(0, hours * 3600, minute):
        for job in [job for job in active if job['end'] <= t]:
            active.remove(job)
            done.append(job)
            agent = job['agent']
            agent['busy'] = False
            agent['next'] = t + rng.randint(20, 60 if agent['long'] else 150) * minute
        for agent in agents:
            if agent['busy'] or agent['next'] > t or t >= arrivals_until * 3600:
                continue
            if agent['long']:
                agent['turn'] ^= 1
                prio, minutes = (3, 85) if agent['turn'] else (2, 35)
            else:
                prio, minutes = 0, 12
            ticket += 1
            waiting.append({'ticket': ticket, 'kind': 'heavy', 'tree': agent['tree'], 'priority': prio,
                            'queued': t, 'minutes': minutes, 'agent': agent})
            agent['busy'] = True
        progressed = True
        while progressed:
            progressed = False
            for mine in sorted(waiting, key=lambda row: row['ticket']):
                running = [(job['kind'], job['tree'], job['priority']) for job in active]
                if not policy.admits(mine, waiting, running, 'normal', t, cpu_budget=cpu_b, ram_budget=ram_b,
                                     heavy_slots=slots, interactive_reserve=reserve):
                    continue
                long_running = any(job['priority'] >= 3 for job in active)
                for other in waiting:
                    starving = t - other['queued'] >= STARVATION
                    singleton = other['priority'] >= 3 and long_running
                    if other['ticket'] < mine['ticket'] and starving and not singleton:
                        violations.append((t, mine['ticket'], mine['priority'], other['ticket'], other['priority']))
                waiting.remove(mine)
                active.append({**mine, 'started': t, 'end': t + mine['minutes'] * minute})
                progressed = True
                break
    started = done + active
    long_waits = [job['started'] - job['queued'] for job in started if job['priority'] == 3]
    return violations, waiting, max(long_waits) / minute, len(long_waits)


for seed in (2181, 2182, 2183):
    overtakes, never_started, worst_long_wait, long_runs = simulate_normal_load(seed)
    assert long_runs >= 6, (seed, long_runs)
    assert not never_started, (seed, [(row['ticket'], row['priority']) for row in never_started])
    assert not overtakes, (seed, len(overtakes), overtakes[:5])
    # Long runs still queue behind each other (one at a time); that is capacity, not starvation.
    assert worst_long_wait <= 240, (seed, worst_long_wait)

# #2166 INV-5: integrated post-admission runaway ceiling & descendant-tree CPU stall watchdog.
with tempfile.TemporaryDirectory() as tmp:
    wdir = Path(tmp) / 'watchdog'
    with patch.object(supervisor, 'connect', lambda: connect(wdir)), \
            patch.object(supervisor, 'pressure_reading', lambda: NORMAL_READING), \
            patch.dict(os.environ, {'VERIFICATION_RUNAWAY_SECONDS': '0.4'}):
        rc = supervisor.supervise(os.getppid(), 'focused', ['sleep', '10'])
        assert rc == 124, f'expected runaway 124, got {rc}'
    with connect(wdir) as wdb:
        row = wdb.execute('SELECT outcome, exit_code FROM history ORDER BY ticket DESC LIMIT 1').fetchone()
        assert tuple(row) == ('runaway_timeout', 124)

    with patch.object(supervisor, 'connect', lambda: connect(wdir)), \
            patch.object(supervisor, 'pressure_reading', lambda: NORMAL_READING), \
            patch.object(supervisor, 'tree_cpu_seconds', lambda live: {p: 0.0 for p in live}), \
            patch.dict(os.environ, {'VERIFICATION_STALL_GRACE_SECONDS': '0.35',
                                    'VERIFICATION_STALL_BOOT_GRACE_SECONDS': '0.05'}):
        rc = supervisor.supervise(os.getppid(), 'focused', ['sleep', '10'])
        assert rc == 125, f'expected stall 125, got {rc}'
    with connect(wdir) as wdb:
        row = wdb.execute('SELECT outcome, exit_code FROM history ORDER BY ticket DESC LIMIT 1').fetchone()
        assert tuple(row) == ('stall_killed', 125)

# drain names what it stops (the leftover-report race behind a run-playwright failure): a process the supervisor
# observed and run_marker_end therefore never sees must still be reported, by pid, before it is signalled.
import contextlib, inspect, io
assert inspect.signature(processes.drain).parameters['reason'].default is inspect.Parameter.empty, \
    'drain must take a required reason: no caller may stop processes without naming them'
leftover = subprocess.Popen(['sleep', '30'])
try:
    observed = refresh({leftover.pid: identity(leftover.pid)[1]})
    assert observed and leftover.pid in observed, observed
    said = io.StringIO()
    with contextlib.redirect_stderr(said):
        survivors = processes.drain(observed, 'fixture left processes running after it finished')
    leftover.wait(timeout=5)
    assert not survivors, survivors
    text = said.getvalue()
    assert 'fixture left processes running after it finished; stopping them:' in text, text
    assert any(line.split()[:1] == [str(leftover.pid)] for line in text.splitlines()[1:]), text
finally:
    if leftover.poll() is None:
        leftover.kill()
        leftover.wait()

# A process that exits within the grace is not a leftover and is not named.
quick = subprocess.Popen(['sleep', '0.1'])
observed = refresh({quick.pid: identity(quick.pid)[1]})
said = io.StringIO()
def reap_quick():
    quick.wait()
import threading
threading.Thread(target=reap_quick, daemon=True).start()
with contextlib.redirect_stderr(said):
    assert not processes.drain(observed, 'fixture should stay silent')
assert said.getvalue() == '', said.getvalue()

print('ok verification supervisor')
