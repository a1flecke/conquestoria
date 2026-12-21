"""End-to-end tests for the permanent local verification dashboard (#2166)."""
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[3]
SCRIPTS = ROOT / 'scripts'
sys.path.insert(0, str(SCRIPTS))

import dashboard.data as dashboard_data
from dashboard.data import collect_snapshot
from verification_processes import identity

spec = importlib.util.spec_from_file_location('verify_local_dashboard', SCRIPTS / 'verify-local-dashboard.py')
dashboard_mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dashboard_mod)


def http_json(url, method='GET', body=None, headers=None):
    data = json.dumps(body).encode('utf-8') if body is not None else None
    req = Request(url, data=data, method=method, headers=headers or {})
    try:
        with urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode('utf-8'))
    except HTTPError as err:
        return err.code, json.loads(err.read().decode('utf-8'))


with tempfile.TemporaryDirectory() as tmp:
    tmp_path = Path(tmp).resolve()
    repo = tmp_path / 'repo'
    repo.mkdir()
    subprocess.run(['git', 'init', '-q', str(repo)], check=True)
    subprocess.run(['git', '-C', str(repo), 'config', 'user.email', 'test@example.com'], check=True)
    subprocess.run(['git', '-C', str(repo), 'config', 'user.name', 'Test'], check=True)
    (repo / 'README.md').write_text('fixture\n')
    subprocess.run(['git', '-C', str(repo), 'add', 'README.md'], check=True)
    subprocess.run(['git', '-C', str(repo), 'commit', '-q', '-m', 'init'], check=True)

    vdir = repo / '.verification'
    vdir.mkdir()
    (vdir / 'full-suite.log').write_text('line 1\nline 2\nline 3\n')
    (vdir / 'ai-long-suite.running').write_text('pid=999999\nagent=codex\nbranch=main\n')

    admission_dir = tmp_path / 'admission'
    admission_dir.mkdir(mode=0o700)
    lease_dir = tmp_path / 'lease'
    (lease_dir / 'budget-foreground' / 'slot-0').mkdir(parents=True)

    # Spawn a real short-lived child we can safely stop via /api/stop.
    victim = subprocess.Popen(['sleep', '30'])
    unowned = subprocess.Popen(['sleep', '30'])
    try:
        victim_birth = identity(victim.pid)[1]
        now = time.time()
        db = sqlite3.connect(admission_dir / 'jobs.db')
        db.execute('''CREATE TABLE jobs (
            ticket INTEGER PRIMARY KEY AUTOINCREMENT, pid INTEGER, birth INTEGER,
            kind TEXT, tree TEXT, queued REAL, started REAL, owned TEXT DEFAULT '{}',
            suite TEXT, held INTEGER DEFAULT 0, priority INTEGER DEFAULT 2,
            caller TEXT, agent TEXT)''')
        db.execute('''CREATE TABLE history (
            ticket INTEGER PRIMARY KEY, kind TEXT, tree TEXT, finished REAL,
            wait_ms INTEGER, run_ms INTEGER, cpu_ms INTEGER, peak INTEGER,
            survivors INTEGER, exit_code INTEGER, head TEXT, suite TEXT,
            outcome TEXT, priority INTEGER, caller TEXT, agent TEXT,
            pressure TEXT, queue_depth INTEGER, blocked_by TEXT)''')
        db.execute('CREATE TABLE passes (tree TEXT, head TEXT, suite TEXT, finished REAL)')
        # Active job (running > 60s with ~0% CPU -> stalled) + queued P0 job
        db.execute(
            'INSERT INTO jobs(pid,birth,kind,tree,queued,started,owned,priority,caller,agent) VALUES(?,?,?,?,?,?,?,?,?,?)',
            (victim.pid, victim_birth, 'heavy', str(repo), now - 90, now - 75, '{}', 2, 'durable', 'claude'),
        )
        db.execute(
            'INSERT INTO jobs(pid,birth,kind,tree,queued,started,owned,priority,caller,agent) VALUES(?,?,?,?,?,?,?,?,?,?)',
            (victim.pid, victim_birth, 'heavy', str(repo), now - 30, None, '{}', 0, 'pre-push', 'claude'),
        )
        # History rows triggering drop_rate, priority_inversion, retry_storm, under_utilization, orphans
        db.executemany(
            '''INSERT INTO history VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)''',
            [
                (10, 'heavy', str(repo), now - 400, 90000, 0, 0, 0, 0, 75, 'abcd1234', 'regular',
                 'admission_timeout', 0, 'pre-push', 'claude', 'normal', 2, 'heavy:P2'),
                (11, 'heavy', str(repo), now - 200, 12000, 200000, 300000, 5, 0, 0, 'abcd1234', 'regular',
                 'passed', 0, 'pre-push', 'claude', 'normal', 1, None),
                (12, 'heavy', str(repo), now - 100, 500, 50000, 80000, 3, 1, 2, 'ef567890', 'full',
                 'infra_error', 2, 'durable', 'codex', 'normal', 1, None),
            ],
        )
        db.commit()
        db.close()

        fake_ps = (
            {victim.pid: {'pid': victim.pid, 'ppid': os.getpid(), 'uid': os.getuid(), 'cpu': 0.0,
                          'rss_mib': 1.0, 'etime': '01:15', 'time': '0:00.00', 'command': 'sleep 30'}},
            {},
        )
        with patch.object(dashboard_data, 'read_ps_table', return_value=fake_ps):
            snap = collect_snapshot(
                repo_root=repo, admission_root=admission_dir, lease_scope_dir=lease_dir,
                window='24h', slice_by='caller', now=now,
            )
        assert snap['summary']['running'] == 1
        assert snap['summary']['queued'] == 1
        assert snap['summary']['window_total'] == 3
        assert snap['summary']['window_dropped'] == 1
        assert len(snap['trends']) == 24
        assert snap['slices']['pre-push']['dropped'] == 1
        alert_codes = {a['code'] for a in snap['alerts']}
        for expected in ('stalled_job', 'abandoned_durable', 'drop_rate', 'priority_inversion', 'retry_storm', 'orphans'):
            assert expected in alert_codes, f'missing alert {expected} in {alert_codes}'

        # Live localhost HTTP server test
        server, token = dashboard_mod.create_server(
            port=0, repo_root=repo, admission_root=admission_dir, lease_scope_dir=lease_dir,
        )
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f'http://127.0.0.1:{port}'
        try:
            with urlopen(base + '/', timeout=5) as resp:
                html = resp.read().decode('utf-8')
                assert resp.status == 200 and 'Conquestoria Verification Monitor' in html
                assert token in html

            status, state = http_json(base + '/api/state?window=24h&slice=kind')
            assert status == 200 and state['summary']['running'] == 1 and state['summary']['queued'] == 1

            # Log endpoint: valid worktree succeeds, outside/traversal rejected.
            status, log_ok = http_json(base + f'/api/log?worktree={repo}&scope=full&lines=2')
            assert status == 200 and log_ok['ok'] and log_ok['tail'] == 'line 2\nline 3'
            status, log_bad = http_json(base + '/api/log?worktree=/etc&scope=full')
            assert status == 400 and not log_bad['ok']

            # POST without CSRF token -> 403
            status, _ = http_json(base + '/api/stop', method='POST', body={'pid': victim.pid})
            assert status == 403

            # POST with valid token for an UNOWNED pid -> 403 (never kills arbitrary processes!)
            auth_headers = {'Content-Type': 'application/json', 'X-Dashboard-Token': token}
            status, res = http_json(base + '/api/stop', method='POST', body={'pid': unowned.pid}, headers=auth_headers)
            assert status == 403 and not res['ok']
            assert unowned.poll() is None

            # POST with valid token for abandoned durable marker -> 200 & removes marker
            status, res = http_json(
                base + '/api/cleanup-abandoned', method='POST',
                body={'worktree': str(repo), 'scope': 'ai-long'}, headers=auth_headers,
            )
            assert status == 200 and res['ok']
            assert not (vdir / 'ai-long-suite.running').exists()

            # POST with valid token for authorized victim pid -> 200 & terminates victim
            status, res = http_json(
                base + '/api/stop', method='POST', body={'pid': victim.pid}, headers=auth_headers,
            )
            assert status == 200 and res['ok'] and victim.pid in res['signalled_pids']
            victim.wait(timeout=5)
        finally:
            server.shutdown()
            server.server_close()

        # Tailscale MagicDNS + IP detection unit tests (no tailscale CLI needed)
        sample_ifconfig = (
            'lo0: flags=8049<UP,LOOPBACK,RUNNING>\n'
            '\tinet 127.0.0.1 netmask 0xff000000\n'
            'en0: flags=8863<UP,BROADCAST,RUNNING>\n'
            '\tinet 192.168.1.42 netmask 0xffffff00\n'
            'utun4: flags=8051<UP,POINTOPOINT,RUNNING>\n'
            '\tinet 100.65.160.72 --> 100.65.160.72 netmask 0xffffffff\n'
        )
        with patch.object(dashboard_mod.subprocess, 'check_output', return_value=sample_ifconfig):
            assert dashboard_mod.detect_tailscale_ip() == '100.65.160.72'

        sample_scutil_dns = '  search domain[0] : tailff21d8.ts.net\n  nameserver[0] : 100.100.100.100\n'

        def fake_check_output(cmd, **_kwargs):
            if cmd == ['scutil', '--dns']:
                return sample_scutil_dns
            if cmd == ['scutil', '--get', 'LocalHostName']:
                return 'Fleckensteins-MacBook-Pro\n'
            if cmd == ['ifconfig']:
                return sample_ifconfig
            raise OSError('unexpected command')

        with patch.object(dashboard_mod.subprocess, 'check_output', side_effect=fake_check_output), \
             patch.object(dashboard_mod.socket, 'gethostbyname', return_value='100.65.160.72'):
            assert dashboard_mod.detect_tailscale_host() == 'fleckensteins-macbook-pro.tailff21d8.ts.net'

        # Falls back to 100.64.0.0/10 IP when MagicDNS is unavailable
        with patch.object(dashboard_mod, 'detect_tailscale_magic_dns', return_value=None), \
             patch.object(dashboard_mod, 'detect_tailscale_ip', return_value='100.65.160.72'):
            assert dashboard_mod.detect_tailscale_host() == '100.65.160.72'

        # Background lifecycle script (scripts/verify-local-dashboard.sh start|status|stop)
        import socket
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.bind(('127.0.0.1', 0))
            bg_port = probe.getsockname()[1]

        bg_state = tmp_path / 'bg-dashboard-state'
        bg_env = os.environ.copy()
        bg_env['VERIFY_DASHBOARD_STATE_DIR'] = str(bg_state)
        bg_env['VERIFY_DASHBOARD_HOST'] = '127.0.0.1'
        bg_env['VERIFY_DASHBOARD_PORT'] = str(bg_port)
        ctl = str(SCRIPTS / 'verify-local-dashboard.sh')

        def run_ctl(action):
            return subprocess.run(['sh', ctl, action], env=bg_env, capture_output=True, text=True, check=True)

        try:
            r1 = run_ctl('start')
            assert f'http://127.0.0.1:{bg_port}' in r1.stdout, r1.stdout
            rec_text = (bg_state / 'record').read_text(encoding='utf-8')
            pid_line = [ln for ln in rec_text.splitlines() if ln.startswith('pid=')][0]
            bg_pid = int(pid_line.split('=', 1)[1])

            # Server responds over HTTP
            st, _ = http_json(f'http://127.0.0.1:{bg_port}/api/state?window=1h&slice=kind')
            assert st == 200

            # Second start is idempotent and reuses the same PID
            r2 = run_ctl('start')
            assert 'already running' in r2.stdout and f'pid {bg_pid}' in r2.stdout, r2.stdout

            # Status reports running + PID
            rs = run_ctl('status')
            assert 'running' in rs.stdout and f'pid {bg_pid}' in rs.stdout, rs.stdout

            # Stop terminates the recorded PID and removes record
            rstop = run_ctl('stop')
            assert f'pid {bg_pid}' in rstop.stdout, rstop.stdout
            assert not (bg_state / 'record').exists()

            # Repeated stop is a clean no-op
            rstop2 = run_ctl('stop')
            assert 'not running' in rstop2.stdout, rstop2.stdout

            # Reused-PID safety: stop must NEVER kill an unrelated process recorded in record
            (bg_state / 'record').write_text(f'pid={unowned.pid}\nhost=127.0.0.1\nport={bg_port}\n', encoding='utf-8')
            rguard = run_ctl('stop')
            assert 'not running' in rguard.stdout, rguard.stdout
            assert unowned.poll() is None, 'stop must not kill an unrelated process'
            assert not (bg_state / 'record').exists()
        finally:
            subprocess.run(['sh', ctl, 'stop'], env=bg_env, capture_output=True, text=True, check=False)
    finally:
        for proc in (victim, unowned):
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=5)

print('ok verify-local-dashboard')
