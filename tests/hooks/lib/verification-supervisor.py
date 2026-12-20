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
    with patch.object(budget, 'mac_capacity', return_value=(10, 32, 1)) as capacity, \
            patch.object(os, 'getloadavg', return_value=(3, 3, 3)) as load:
        ticket = enqueue(db, 'heavy')
        assert admit(db, ticket, 'normal')
        assert budget.worker_limit(db, ticket, 'heavy', full, '') == 3
        hooks = ['bash', 'tests/hooks/run.sh', '--local-shards']
        assert budget.local_command(db, ticket, 'heavy', hooks) == hooks + ['3']
        assert budget.local_command(db, ticket, 'hooks', hooks) == hooks
        assert budget.local_command(db, ticket, 'heavy', hooks[:2]) == hooks[:2]
        assert budget.worker_limit(db, ticket, 'heavy', full, '1') == 1
        assert budget.worker_limit(db, ticket, 'heavy', full, '2') == 2
        assert budget.worker_limit(db, ticket, 'heavy', full + ['tests'], '') == 2
        assert budget.worker_limit(db, ticket, 'heavy', ['bash', 'tests/hooks/run.sh'], '') == 2
        assert budget.worker_limit(db, ticket, 'focused', full, '') == 1
        other = enqueue(db, 'focused')
        assert budget.local_command(db, ticket, 'heavy', hooks) == hooks
        assert budget.worker_limit(db, ticket, 'heavy', full, '') == 2
        assert admit(db, other, 'normal')
        assert budget.local_command(db, ticket, 'heavy', hooks) == hooks
        assert budget.worker_limit(db, ticket, 'heavy', full, '') == 2
        release(db, other)
        load.return_value = (8, 3, 3)
        assert budget.local_command(db, ticket, 'heavy', hooks) == hooks
        assert budget.worker_limit(db, ticket, 'heavy', full, '') == 2
        load.return_value = (3, 3, 3)
        for sample_capacity in [(4, 32, 1), (10, 16, 1), (10, 32, 2), (10, 32, 0), (0, 0, 0)]:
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

    # #2163: a suite keeps its heavy slot between phases. Phase one's slot is held for the
    # runner shell, so another suite's waiter queued meanwhile cannot take it in the gap,
    # and phase two takes it ahead of that older waiter. Released, the gap let suites take
    # turns until each one's second admission expired: a livelock across three agents.
    sdb = connect(Path(tmp) / 'suite')
    runner = subprocess.Popen(['sleep', '30'])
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

    # Use the real owner loop with an isolated queue and deterministic pressure.
    code = """
import sys,runpy,pathlib
sys.path.insert(0, sys.argv[1])
import verification_budget as budget
connect = budget.connect
root = pathlib.Path(sys.argv[2])
budget.connect = lambda: connect(root)
budget.pressure = lambda: 'normal'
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
    try:
        for _ in range(10):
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
            assert len(active) <= 6 and time.monotonic() < deadline
            if len(rows) == 10 and len(active) == 6 and all(r['owned'] != '{}' for r in active):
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
    assert sorted(p.returncode for p, _ in group) == [0]*9 + [143]
    assert db.execute('SELECT count(*) FROM jobs').fetchone()[0] == 0
    rows = db.execute('SELECT * FROM history ORDER BY wait_ms').fetchall()
    assert len(rows) == 10 and all(r['survivors'] == 0 for r in rows)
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
spec = importlib.util.spec_from_file_location('supervisor_under_test', scripts / 'verification-supervisor.py')
supervisor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(supervisor)
with tempfile.TemporaryDirectory() as tmp:
    refused = Path(tmp) / 'refused'
    refused.write_text('')
    clock = iter([0.0, 181.0])
    fake_time = SimpleNamespace(monotonic=lambda: next(clock), sleep=lambda _s: None, time=time.time)
    saved = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)}
    try:
        with patch.object(supervisor, 'connect', lambda: connect(Path(tmp))), \
                patch.object(supervisor, 'admit', lambda *_a: False), \
                patch.object(supervisor, 'pressure', lambda: 'normal'), \
                patch.object(supervisor, 'time', fake_time), \
                patch.dict(os.environ, {'VERIFICATION_ADMISSION_REFUSED_FILE': str(refused)}):
            assert supervisor.supervise(os.getppid(), 'heavy', ['true']) == 75
        assert refused.read_text() == 'admission-expired\n'
        with connect(Path(tmp)) as queue:
            assert queue.execute('SELECT count(*) FROM jobs').fetchone()[0] == 0
    finally:
        for sig, handler in saved.items():
            signal.signal(sig, handler)
    # The admitted job never sees the marker path: a nested supervisor must not write it.
    with patch.object(supervisor, 'worker_limit', lambda *_a: 1), \
            patch.dict(os.environ, {'VERIFICATION_ADMISSION_REFUSED_FILE': str(refused)}):
        assert 'VERIFICATION_ADMISSION_REFUSED_FILE' not in supervisor.environment(None, 'heavy', 1, ['true'])
    # What a phase starts never joins, or holds, the runner's suite (#2163).
    with patch.object(supervisor, 'worker_limit', lambda *_a: 1), \
            patch.dict(os.environ, {'VERIFICATION_SUITE_OWNER': str(os.getpid())}):
        assert 'VERIFICATION_SUITE_OWNER' not in supervisor.environment(None, 'heavy', 1, ['true'])
print('ok verification supervisor')
