"""Failure injection using only this fixture's own short-lived children."""
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
from unittest.mock import patch

scripts = Path(__file__).resolve().parents[3] / 'scripts'
sys.path.insert(0, str(scripts))
from verification_budget import admit, candidates, connect, enqueue, fits, release
from verification_processes import identity, refresh, signal_owned
import verification_processes as processes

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
    tickets = [enqueue(db, 'focused') for i in range(10)]
    assert not admit(db, tickets[-1], 'normal')
    assert [admit(db, t, 'normal') for t in tickets] == [True]*6 + [False]*4
    release(db, tickets[0])
    assert admit(db, tickets[6], 'normal')
    for ticket in tickets[1:]:
        release(db, ticket)
    db.close()

    # Race ten independent low-cost clients, with a barrier to keep winners
    # active until all six units are occupied. No sleeps poll via shell forks.
    client_code = """
import sys, pathlib, time
sys.path.insert(0, sys.argv[1])
from verification_budget import admit, connect, enqueue, release
root = pathlib.Path(sys.argv[2])
db = connect(root)
ticket = enqueue(db, 'focused')
deadline = time.monotonic() + 8
try:
    while not admit(db, ticket, 'normal'):
        assert time.monotonic() < deadline
        time.sleep(0.03)
    while not (root / 'release').exists():
        assert time.monotonic() < deadline
        time.sleep(0.03)
finally:
    release(db, ticket)
"""
    group = []
    try:
        for _ in range(10):
            group.append(subprocess.Popen([sys.executable, '-B', '-c', client_code, str(scripts), tmp]))
        db = connect(Path(tmp))
        deadline = time.monotonic() + 7
        while True:
            queued, active = db.execute('SELECT count(*),count(started) FROM jobs').fetchone()
            assert active <= 6 and time.monotonic() < deadline, (queued, active)
            if (queued, active) == (10, 6):
                break
            time.sleep(0.03)
        print('ten simultaneous clients: 6 running, 4 queued')
    finally:
        (Path(tmp) / 'release').touch()
        results = [proc.wait(timeout=10) for proc in group]
    assert results == [0] * 10
    assert db.execute('SELECT count(*) FROM jobs').fetchone()[0] == 0
    db.close()

    sibling = subprocess.Popen(['sleep', '20'])
    try:
        assert sibling.pid in refresh({os.getpid(): identity(os.getpid())[1]})
        wrong = {sibling.pid: identity(sibling.pid)[1]+1}
        assert not refresh(wrong)
        signal_owned(wrong, signal.SIGTERM)
        # Run the owner with an isolated database and deterministic pressure.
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
                assert sibling.poll() is None
            finally:
                os.close(read)
                if owner.poll() is None:
                    owner.terminate()
                    owner.wait(timeout=6)
    finally:
        sibling.terminate()
        sibling.wait()
print('ok verification supervisor')
