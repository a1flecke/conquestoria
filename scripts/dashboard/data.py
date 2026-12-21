"""Unified read-only collector, trend aggregator, anomaly detector, and safe job controls
for the Conquestoria local verification dashboard (#2166).

Reads only:
  - Per-user SQLite admission DB (/tmp/conquestoria-admission-<uid>/jobs.db)
  - Per-clone host lease dir (${TMPDIR:-/tmp}/conquestoria-verification/<uid>/<hash>/)
  - Git worktrees listed by `git worktree list --porcelain` (cached, never unrelated dirs)
"""
import hashlib
import json
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys
import time

SCRIPTS_DIR = Path(__file__).resolve().parents[1]
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from verification_budget import COST, CPU, RAM, ROOT as ADMISSION_ROOT, current_budget, mac_value, pressure
from verification_policy import _kind_cost
from verification_processes import Unobservable, identity, refresh, signal_owned

WINDOWS = {
    '1h': (3600, 12),      # 5m buckets
    '6h': (6 * 3600, 18),  # 20m buckets
    '24h': (86400, 24),    # 1h buckets
    '7d': (7 * 86400, 28), # 6h buckets
    'all': (None, 24),
}
SLICES = ('kind', 'priority', 'caller', 'suite', 'agent', 'outcome', 'tree')
DURABLE_SCOPES = ('full', 'ai-long', 'ai-playability', 'perf')
WORKTREE_CACHE_TTL = 30.0
STALL_CPU_THRESHOLD = 0.5
STALL_MIN_AGE_SECONDS = 60

_worktree_cache = {'ts': 0.0, 'repo': '', 'items': []}


def repo_root_from(start_dir=None):
    base = str(start_dir or SCRIPTS_DIR)
    try:
        out = subprocess.check_output(
            ['git', '-C', base, 'rev-parse', '--show-toplevel'],
            stderr=subprocess.DEVNULL, text=True,
        ).strip()
        return Path(out)
    except (OSError, subprocess.CalledProcessError):
        return SCRIPTS_DIR.parent


def resolve_lease_scope_dir(repo_root):
    override = os.getenv('HOST_VERIFICATION_LEASE_ROOT')
    if override:
        return Path(override).parent
    try:
        raw = subprocess.check_output(
            ['git', '-C', str(repo_root), 'rev-parse', '--git-common-dir'],
            stderr=subprocess.DEVNULL, text=True,
        ).strip()
        common = Path(raw) if raw.startswith('/') else (repo_root / raw).resolve()
    except (OSError, subprocess.CalledProcessError):
        return None
    digest = hashlib.sha256(str(common).encode('utf-8')).hexdigest()
    tmp_base = os.getenv('TMPDIR', '/tmp').rstrip('/')
    return Path(tmp_base) / 'conquestoria-verification' / str(os.getuid()) / digest


def list_worktrees(repo_root, force=False):
    now = time.monotonic()
    key = str(repo_root)
    if not force and _worktree_cache['repo'] == key and (now - _worktree_cache['ts']) < WORKTREE_CACHE_TTL:
        return _worktree_cache['items']
    items = []
    try:
        out = subprocess.check_output(
            ['git', '-C', key, 'worktree', 'list', '--porcelain'],
            stderr=subprocess.DEVNULL, text=True,
        )
        current = None
        for line in out.splitlines():
            if line.startswith('worktree '):
                if current:
                    items.append(current)
                current = {'path': line[9:].strip(), 'branch': '', 'prunable': False}
            elif line.startswith('branch ') and current is not None:
                ref = line[7:].strip()
                current['branch'] = ref[len('refs/heads/'):] if ref.startswith('refs/heads/') else ref
            elif line.startswith('prunable') and current is not None:
                current['prunable'] = True
        if current:
            items.append(current)
    except (OSError, subprocess.CalledProcessError):
        items = [{'path': key, 'branch': 'unknown', 'prunable': False}]
    _worktree_cache.update({'ts': now, 'repo': key, 'items': items})
    return items


def read_ps_table():
    """Single ps snapshot for CPU%, RSS (KiB), parent, uid, and command."""
    procs = {}
    children_map = {}
    try:
        out = subprocess.check_output(
            ['ps', '-axww', '-o', 'pid=,ppid=,uid=,%cpu=,rss=,etime=,time=,command='],
            stderr=subprocess.DEVNULL, text=True,
        )
    except (OSError, subprocess.CalledProcessError):
        return procs, children_map
    for line in out.splitlines():
        parts = line.split(None, 7)
        if len(parts) < 8:
            continue
        try:
            pid = int(parts[0])
            ppid = int(parts[1])
            uid = int(parts[2])
            cpu = float(parts[3])
            rss = int(parts[4])
        except ValueError:
            continue
        procs[pid] = {
            'pid': pid, 'ppid': ppid, 'uid': uid, 'cpu': cpu, 'rss_mib': round(rss / 1024.0, 1),
            'etime': parts[5], 'time': parts[6], 'command': parts[7],
        }
        children_map.setdefault(ppid, []).append(pid)
    return procs, children_map


def tree_stats(root_pid, procs, children_map):
    if root_pid not in procs:
        return {'alive': False, 'procs': 0, 'cpu_pct': 0.0, 'rss_mib': 0.0, 'pids': []}
    seen = set()
    stack = [root_pid]
    total_cpu = 0.0
    total_rss = 0.0
    while stack:
        pid = stack.pop()
        if pid in seen or pid not in procs:
            continue
        seen.add(pid)
        info = procs[pid]
        total_cpu += info['cpu']
        total_rss += info['rss_mib']
        stack.extend(children_map.get(pid, ()))
    return {
        'alive': True,
        'procs': len(seen),
        'cpu_pct': round(total_cpu, 1),
        'rss_mib': round(total_rss, 1),
        'pids': sorted(seen),
    }


def _parse_kv_file(path):
    data = {}
    try:
        text = Path(path).read_text(encoding='utf-8', errors='replace')
    except OSError:
        return data
    for line in text.splitlines():
        if '=' in line:
            k, v = line.split('=', 1)
            data[k.strip()] = v.strip()
    return data


def _percentile(values, pct):
    if not values:
        return 0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int((pct / 100.0) * (len(ordered) - 1) + 0.5)))
    return ordered[idx]


def _normalize_history_row(row):
    keys = set(row.keys())
    outcome = row['outcome'] if 'outcome' in keys and row['outcome'] else None
    if not outcome or outcome == 'completed':
        if row['survivors']:
            outcome = 'infra_error'
        elif row['exit_code'] == 75 and row['run_ms'] == 0:
            outcome = 'admission_timeout'
        elif row['exit_code'] == 0:
            outcome = 'passed'
        else:
            outcome = 'failed'
    run_ms = int(row['run_ms'] or 0)
    cpu_ms = int(row['cpu_ms'] or 0)
    prio = row['priority'] if 'priority' in keys and row['priority'] is not None else 2
    tree = row['tree'] or 'unknown'
    return {
        'ticket': row['ticket'],
        'kind': row['kind'] or 'unknown',
        'tree': tree,
        'worktree_name': Path(tree).name if tree != 'unknown' else 'unknown',
        'finished': float(row['finished'] or 0.0),
        'wait_ms': int(row['wait_ms'] or 0),
        'run_ms': run_ms,
        'cpu_ms': cpu_ms,
        'effective_cores': round(cpu_ms / run_ms, 2) if run_ms > 0 else 0.0,
        'peak': int(row['peak'] or 0),
        'survivors': int(row['survivors'] or 0),
        'exit_code': int(row['exit_code'] if row['exit_code'] is not None else -1),
        'head': row['head'] or '',
        'suite': row['suite'] or 'none',
        'outcome': outcome,
        'priority': f'P{prio}',
        'priority_num': int(prio),
        'caller': (row['caller'] if 'caller' in keys and row['caller'] else None) or 'unknown',
        'agent': (row['agent'] if 'agent' in keys and row['agent'] else None) or 'unknown',
        'pressure': (row['pressure'] if 'pressure' in keys and row['pressure'] else None) or 'unknown',
        'queue_depth': int(row['queue_depth'] or 0) if 'queue_depth' in keys else 0,
        'blocked_by': row['blocked_by'] if 'blocked_by' in keys else None,
    }


def _open_admission_ro(admission_root):
    db_path = Path(admission_root) / 'jobs.db'
    if not db_path.exists():
        return None
    db = sqlite3.connect(db_path.as_uri() + '?mode=ro', timeout=2, uri=True)
    db.row_factory = sqlite3.Row
    return db


def collect_admission(admission_root, procs, children_map, now, window='24h'):
    active_jobs = []
    queued_jobs = []
    held_jobs = []
    history_rows = []
    passes_rows = []
    db = _open_admission_ro(admission_root)
    if db is not None:
        try:
            tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if 'jobs' in tables:
                for row in db.execute('SELECT * FROM jobs ORDER BY ticket'):
                    keys = set(row.keys())
                    pid = int(row['pid'])
                    try:
                        ident = identity(pid)
                        alive = bool(ident and ident[1] == row['birth'])
                        owner_st = 'live' if alive else 'abandoned'
                    except Unobservable:
                        alive = pid in procs
                        owner_st = 'unknown'
                    owned = json.loads(row['owned'] or '{}')
                    tracked_pids = [int(p) for p in owned]
                    stats = tree_stats(pid, procs, children_map)
                    for tp in tracked_pids:
                        if tp not in stats['pids'] and tp in procs:
                            stats['cpu_pct'] = round(stats['cpu_pct'] + procs[tp]['cpu'], 1)
                            stats['rss_mib'] = round(stats['rss_mib'] + procs[tp]['rss_mib'], 1)
                            stats['procs'] += 1
                            stats['pids'].append(tp)
                    queued_at = float(row['queued'] or now)
                    started_at = float(row['started']) if row['started'] else None
                    prio = int(row['priority']) if 'priority' in keys and row['priority'] is not None else 2
                    is_held = bool(row['held']) if 'held' in keys and row['held'] else False
                    tree = row['tree'] or 'unknown'
                    entry = {
                        'ticket': row['ticket'],
                        'pid': pid,
                        'kind': row['kind'],
                        'priority': f'P{prio}',
                        'priority_num': prio,
                        'caller': row['caller'] if 'caller' in keys and row['caller'] else 'unknown',
                        'agent': row['agent'] if 'agent' in keys and row['agent'] else 'unknown',
                        'tree': tree,
                        'worktree_name': Path(tree).name if tree != 'unknown' else 'unknown',
                        'owner_state': owner_st,
                        'held': is_held,
                        'queued_at': queued_at,
                        'started_at': started_at,
                        'wait_s': round((started_at or now) - queued_at, 1),
                        'run_s': round(now - started_at, 1) if started_at else 0.0,
                        'cpu_pct': stats['cpu_pct'],
                        'rss_mib': stats['rss_mib'],
                        'procs': stats['procs'],
                        'tracked_count': len(tracked_pids),
                        'stalled': bool(
                            started_at and not is_held and (now - started_at) >= STALL_MIN_AGE_SECONDS
                            and stats['cpu_pct'] < STALL_CPU_THRESHOLD
                        ),
                    }
                    if is_held:
                        held_jobs.append(entry)
                    elif started_at is not None:
                        active_jobs.append(entry)
                    else:
                        queued_jobs.append(entry)
            span, _ = WINDOWS.get(window, WINDOWS['24h'])
            cutoff = 0.0 if span is None else (now - span)
            by_ticket = {}
            if 'history' in tables:
                for row in db.execute(
                    'SELECT * FROM history WHERE finished >= ? ORDER BY finished DESC LIMIT 2048',
                    (cutoff,),
                ):
                    norm = _normalize_history_row(row)
                    by_ticket[norm['ticket']] = norm
            if 'run_metrics' in tables:
                for row in db.execute(
                    'SELECT * FROM run_metrics WHERE finished >= ? ORDER BY finished DESC LIMIT 2048',
                    (cutoff,),
                ):
                    norm = _normalize_history_row(row)
                    by_ticket[norm['ticket']] = norm
            history_rows = sorted(by_ticket.values(), key=lambda r: r['finished'], reverse=True)
            if 'passes' in tables:
                for row in db.execute('SELECT * FROM passes ORDER BY rowid DESC LIMIT 32'):
                    passes_rows.append({
                        'tree': row['tree'],
                        'worktree_name': Path(row['tree']).name if row['tree'] else 'unknown',
                        'head': (row['head'] or '')[:8],
                        'suite': row['suite'] or 'unknown',
                        'finished': float(row['finished'] or 0.0),
                    })
        finally:
            db.close()

    queued_jobs.sort(key=lambda j: (j['priority_num'], j['ticket']))
    for idx, job in enumerate(queued_jobs, start=1):
        job['queue_pos'] = idx

    cpu_max, ram_max, heavy_slots, _ = current_budget()
    used_cpu = sum(_kind_cost(j['kind'], heavy_slots)[0] if j['kind'] in COST else 1 for j in active_jobs + held_jobs)
    used_ram = sum(_kind_cost(j['kind'], heavy_slots)[1] if j['kind'] in COST else 1024 for j in active_jobs + held_jobs)
    return {
        'db_exists': (Path(admission_root) / 'jobs.db').exists(),
        'active': active_jobs,
        'queued': queued_jobs,
        'held': held_jobs,
        'budget': {
            'cpu_used': used_cpu,
            'cpu_max': cpu_max,
            'ram_used_mib': used_ram,
            'ram_max_mib': ram_max,
            'heavy_slots': heavy_slots,
        },
        'history': history_rows,
        'passes': passes_rows,
    }


def collect_lease_lanes(lease_scope_dir, procs, children_map, now):
    result = {'foreground': [], 'background': [], 'push_mutex': None, 'ai_long_mutex': None}
    if not lease_scope_dir or not Path(lease_scope_dir).exists():
        return result
    scope = Path(lease_scope_dir)

    def read_owner(owner_file, slot_name):
        rec = _parse_kv_file(owner_file)
        if not rec:
            return None
        try:
            pid = int(rec.get('pid', ''))
        except ValueError:
            return None
        stats = tree_stats(pid, procs, children_map)
        if not stats['alive']:
            return None
        acquired = float(rec.get('acquired_at', now) or now)
        wt = rec.get('worktree', 'unknown')
        return {
            'slot': slot_name,
            'pid': pid,
            'command': rec.get('command', 'job'),
            'agent': rec.get('agent', 'unknown'),
            'branch': rec.get('branch', '?'),
            'worktree': wt,
            'worktree_name': Path(wt).name if wt != 'unknown' else 'unknown',
            'elapsed_s': max(0, int(now - acquired)),
            'cpu_pct': stats['cpu_pct'],
            'procs': stats['procs'],
        }

    for lane_key, dirname in (('foreground', 'budget-foreground'), ('background', 'budget')):
        lane_dir = scope / dirname
        if lane_dir.is_dir():
            for slot_dir in sorted(lane_dir.glob('slot-*')):
                item = read_owner(slot_dir / 'owner', slot_dir.name)
                if item:
                    result[lane_key].append(item)

    result['push_mutex'] = read_owner(scope / 'push-verification-lease' / 'active' / 'owner', 'active')
    result['ai_long_mutex'] = read_owner(scope / 'ai-long-horizon-lease' / 'active' / 'owner', 'active')
    return result


def collect_durable_runs(worktrees, procs, children_map, now):
    runs = []
    for wt in worktrees:
        wt_path = Path(wt['path'])
        vdir = wt_path / '.verification'
        if not vdir.is_dir():
            continue
        for scope in DURABLE_SCOPES:
            running_file = vdir / f'{scope}-suite.running'
            status_file = vdir / f'{scope}-suite.status'
            log_file = vdir / f'{scope}-suite.log'
            log_age_s = None
            if log_file.is_file():
                try:
                    log_age_s = max(0, int(now - log_file.stat().st_mtime))
                except OSError:
                    pass
            if running_file.is_file():
                rec = _parse_kv_file(running_file)
                pid = int(rec['pid']) if rec.get('pid', '').isdigit() else 0
                stats = tree_stats(pid, procs, children_map) if pid else {'alive': False, 'procs': 0, 'cpu_pct': 0.0}
                try:
                    age_s = max(0, int(now - running_file.stat().st_mtime))
                except OSError:
                    age_s = 0
                state = 'running' if stats['alive'] else 'abandoned'
                runs.append({
                    'state': state,
                    'scope': scope,
                    'pid': pid,
                    'agent': rec.get('agent', 'unknown'),
                    'branch': rec.get('branch') or wt['branch'] or '?',
                    'worktree': str(wt_path),
                    'worktree_name': wt_path.name,
                    'elapsed_s': age_s,
                    'log_age_s': log_age_s,
                    'has_log': log_file.is_file(),
                    'cpu_pct': stats['cpu_pct'],
                    'procs': stats['procs'],
                    'stalled': state == 'abandoned' or (age_s >= STALL_MIN_AGE_SECONDS and stats['cpu_pct'] < STALL_CPU_THRESHOLD),
                })
            elif status_file.is_file():
                rec = _parse_kv_file(status_file)
                try:
                    mtime = status_file.stat().st_mtime
                except OSError:
                    continue
                if now - mtime > 86400:
                    continue
                exit_code = rec.get('exit_code', '')
                runs.append({
                    'state': 'passed' if exit_code == '0' else 'failed',
                    'scope': scope,
                    'pid': 0,
                    'agent': rec.get('agent', 'unknown'),
                    'branch': wt['branch'] or '?',
                    'worktree': str(wt_path),
                    'worktree_name': wt_path.name,
                    'elapsed_s': None,
                    'log_age_s': log_age_s,
                    'has_log': log_file.is_file(),
                    'cpu_pct': 0.0,
                    'procs': 0,
                    'stalled': False,
                    'failure_kind': rec.get('failure_kind', 'none'),
                })
    order = {'running': 0, 'abandoned': 1, 'failed': 2, 'passed': 3}
    runs.sort(key=lambda r: (order.get(r['state'], 9), -(r['elapsed_s'] or 0)))
    return runs


def compute_trends(history_rows, window, now):
    span, bucket_count = WINDOWS.get(window, WINDOWS['24h'])
    if not history_rows:
        return []
    if span is None:
        oldest = min(r['finished'] for r in history_rows)
        span = max(3600.0, now - oldest)
    start_ts = now - span
    step = span / bucket_count
    buckets = [
        {
            'start': start_ts + i * step,
            'end': start_ts + (i + 1) * step,
            'passed': 0, 'failed': 0, 'dropped': 0, 'cancelled': 0,
            'waits': [], 'runs': [], 'cores': [],
        }
        for i in range(bucket_count)
    ]
    for row in history_rows:
        if row['finished'] < start_ts:
            continue
        idx = min(bucket_count - 1, max(0, int((row['finished'] - start_ts) / step)))
        b = buckets[idx]
        if row['outcome'] == 'passed':
            b['passed'] += 1
        elif row['outcome'] == 'admission_timeout':
            b['dropped'] += 1
        elif row['outcome'] == 'cancelled':
            b['cancelled'] += 1
        else:
            b['failed'] += 1
        b['waits'].append(row['wait_ms'])
        if row['run_ms'] > 0:
            b['runs'].append(row['run_ms'])
            if row['kind'] == 'heavy':
                b['cores'].append(row['effective_cores'])
    out = []
    for b in buckets:
        out.append({
            'start': round(b['start']),
            'end': round(b['end']),
            'passed': b['passed'],
            'failed': b['failed'],
            'dropped': b['dropped'],
            'cancelled': b['cancelled'],
            'total': b['passed'] + b['failed'] + b['dropped'] + b['cancelled'],
            'wait_p50_ms': _percentile(b['waits'], 50),
            'wait_p90_ms': _percentile(b['waits'], 90),
            'run_p50_ms': _percentile(b['runs'], 50),
            'run_p90_ms': _percentile(b['runs'], 90),
            'heavy_avg_cores': round(sum(b['cores']) / len(b['cores']), 2) if b['cores'] else 0.0,
        })
    return out


def compute_slices(history_rows, slice_by):
    grouped = {}
    for row in history_rows:
        key = row['worktree_name'] if slice_by == 'tree' else row.get(slice_by, 'unknown')
        grouped.setdefault(key, []).append(row)
    result = {}
    for key, group in sorted(grouped.items(), key=lambda item: (-len(item[1]), item[0])):
        waits = [r['wait_ms'] for r in group]
        runs = [r['run_ms'] for r in group if r['run_ms'] > 0]
        cores = [r['effective_cores'] for r in group if r['run_ms'] > 0]
        result[key] = {
            'count': len(group),
            'passed': sum(1 for r in group if r['outcome'] == 'passed'),
            'failed': sum(1 for r in group if r['outcome'] == 'failed'),
            'dropped': sum(1 for r in group if r['outcome'] == 'admission_timeout'),
            'cancelled': sum(1 for r in group if r['outcome'] == 'cancelled'),
            'wait_p50_ms': _percentile(waits, 50),
            'wait_p90_ms': _percentile(waits, 90),
            'run_p50_ms': _percentile(runs, 50),
            'run_p90_ms': _percentile(runs, 90),
            'avg_effective_cores': round(sum(cores) / len(cores), 2) if cores else 0.0,
        }
    return result


def detect_alerts(admission, leases, durable_runs, host_cores):
    alerts = []
    for job in admission['active']:
        if job['stalled']:
            alerts.append({
                'code': 'stalled_job',
                'severity': 'critical',
                'message': f"Ticket #{job['ticket']} ({job['kind']} in {job['worktree_name']}, pid {job['pid']}) has 0% CPU after {int(job['run_s'])}s.",
                'action': {'type': 'stop', 'pid': job['pid'], 'label': f"Stop PID {job['pid']}"},
            })

    # Split-brain: Layer 1 foreground slot held at ~0% CPU while queued in Layer 2 SQLite.
    queued_trees = {j['tree'] for j in admission['queued']}
    for slot in leases['foreground']:
        if slot['worktree'] in queued_trees and slot['cpu_pct'] < STALL_CPU_THRESHOLD:
            alerts.append({
                'code': 'split_brain_queue',
                'severity': 'warning',
                'message': f"Foreground lease {slot['slot']} ({slot['worktree_name']}, pid {slot['pid']}) is blocked in SQLite queue at {slot['cpu_pct']}% CPU.",
            })

    for run in durable_runs:
        if run['state'] == 'abandoned':
            alerts.append({
                'code': 'abandoned_durable',
                'severity': 'warning',
                'message': f"Abandoned {run['scope']} marker in {run['worktree_name']} (dead PID {run['pid']}).",
                'action': {
                    'type': 'cleanup_abandoned',
                    'worktree': run['worktree'],
                    'scope': run['scope'],
                    'label': 'Clean Marker',
                },
            })

    rows = admission['history']
    total = len(rows)
    if total:
        dropped = sum(1 for r in rows if r['outcome'] == 'admission_timeout')
        if dropped / total > 0.02:
            alerts.append({
                'code': 'drop_rate',
                'severity': 'critical' if dropped / total > 0.10 else 'warning',
                'message': f"Admission drop rate is {dropped / total * 100:.1f}% ({dropped}/{total}) in this window.",
            })
        inversions = [
            r for r in rows
            if r['priority_num'] == 0 and r['wait_ms'] > 60_000
            and r['blocked_by'] and (r['blocked_by'].endswith(':P2') or r['blocked_by'].endswith(':P3'))
        ]
        if inversions:
            alerts.append({
                'code': 'priority_inversion',
                'severity': 'warning',
                'message': f"{len(inversions)} P0 publication job(s) waited >60s behind background work.",
            })
        by_key = {}
        for row in sorted(rows, key=lambda r: r['finished']):
            if row['head'] and row['suite'] != 'none':
                by_key.setdefault((row['tree'], row['head'], row['suite']), []).append(row)
        storms = [
            k for k, grp in by_key.items()
            if len(grp) >= 2 and (grp[-1]['finished'] - grp[0]['finished'] <= 1800)
            and any(r['outcome'] != 'passed' for r in grp)
        ]
        if storms:
            alerts.append({
                'code': 'retry_storm',
                'severity': 'warning',
                'message': f"{len(storms)} retry storm(s) detected (repeated attempts for same commit+suite).",
            })
        contended = [r for r in rows if r['kind'] == 'heavy' and r['run_ms'] > 10_000]
        if contended and host_cores > 0:
            avg_c = sum(r['effective_cores'] for r in contended) / len(contended)
            if avg_c < 0.35 * host_cores and any(r['wait_ms'] > 5000 for r in contended):
                alerts.append({
                    'code': 'under_utilization',
                    'severity': 'warning',
                    'message': f"Heavy suites averaged {avg_c:.2f}/{host_cores} cores ({avg_c / host_cores * 100:.0f}%) while jobs waited in queue.",
                })
        orphans = [r for r in rows if r['survivors'] > 0]
        if orphans:
            alerts.append({
                'code': 'orphans',
                'severity': 'warning',
                'message': f"{len(orphans)} run(s) left surviving child processes after drain.",
            })
    return alerts


def collect_snapshot(*, repo_root=None, admission_root=ADMISSION_ROOT, lease_scope_dir=None,
                     window='24h', slice_by='kind', now=None):
    if window not in WINDOWS:
        window = '24h'
    if slice_by not in SLICES:
        slice_by = 'kind'
    current = time.time() if now is None else float(now)
    root = repo_root_from() if repo_root is None else Path(repo_root)
    lease_dir = resolve_lease_scope_dir(root) if lease_scope_dir is None else lease_scope_dir
    worktrees = list_worktrees(root)
    procs, children_map = read_ps_table()
    host_cores = os.cpu_count() or 1
    load1, load5, load15 = os.getloadavg()
    mem_level = mac_value(b'kern.memorystatus_vm_pressure_level')

    admission = collect_admission(admission_root, procs, children_map, current, window=window)
    leases = collect_lease_lanes(lease_dir, procs, children_map, current)
    durable = collect_durable_runs(worktrees, procs, children_map, current)
    alerts = detect_alerts(admission, leases, durable, host_cores)

    rows = admission['history']
    waits = [r['wait_ms'] for r in rows]
    runs = [r['run_ms'] for r in rows if r['run_ms'] > 0]
    heavy_cores = [r['effective_cores'] for r in rows if r['kind'] == 'heavy' and r['run_ms'] > 0]
    total = len(rows)
    dropped = sum(1 for r in rows if r['outcome'] == 'admission_timeout')
    passed = sum(1 for r in rows if r['outcome'] == 'passed')
    failed = sum(1 for r in rows if r['outcome'] == 'failed')

    return {
        'generated_at': current,
        'repo_root': str(root),
        'worktree_count': len(worktrees),
        'window': window,
        'slice_by': slice_by,
        'host': {
            'cores': host_cores,
            'load': [round(load1, 2), round(load5, 2), round(load15, 2)],
            'pressure': pressure(),
            'mem_pressure_level': mem_level,
        },
        'summary': {
            'running': len(admission['active']),
            'queued': len(admission['queued']),
            'held': len(admission['held']),
            'alerts': len(alerts),
            'live_cpu_pct': round(sum(j['cpu_pct'] for j in admission['active']), 1),
            'window_total': total,
            'window_passed': passed,
            'window_failed': failed,
            'window_dropped': dropped,
            'drop_rate_pct': round((dropped / total) * 100, 1) if total else 0.0,
            'pass_rate_pct': round((passed / total) * 100, 1) if total else 0.0,
            'wait_p50_ms': _percentile(waits, 50),
            'wait_p90_ms': _percentile(waits, 90),
            'run_p50_ms': _percentile(runs, 50),
            'run_p90_ms': _percentile(runs, 90),
            'heavy_avg_cores': round(sum(heavy_cores) / len(heavy_cores), 2) if heavy_cores else 0.0,
        },
        'alerts': alerts,
        'admission': {
            'db_exists': admission['db_exists'],
            'budget': admission['budget'],
            'active': admission['active'],
            'queued': admission['queued'],
            'held': admission['held'],
            'passes': admission['passes'],
        },
        'leases': leases,
        'durable': durable,
        'trends': compute_trends(rows, window, current),
        'slices': compute_slices(rows, slice_by),
        'recent_history': rows[:60],
    }


def authorized_pids(snapshot):
    """Only PIDs currently tracked as Conquestoria verification jobs may be signalled."""
    pids = set()
    for bucket in ('active', 'queued', 'held'):
        for job in snapshot['admission'][bucket]:
            if job.get('pid'):
                pids.add(int(job['pid']))
    for lane in ('foreground', 'background'):
        for slot in snapshot['leases'][lane]:
            if slot.get('pid'):
                pids.add(int(slot['pid']))
    for key in ('push_mutex', 'ai_long_mutex'):
        slot = snapshot['leases'][key]
        if slot and slot.get('pid'):
            pids.add(int(slot['pid']))
    for run in snapshot['durable']:
        if run['state'] == 'running' and run.get('pid'):
            pids.add(int(run['pid']))
    return pids


def stop_authorized_pid(pid, *, force=False, repo_root=None, admission_root=ADMISSION_ROOT, lease_scope_dir=None):
    """Stop one verified verification job and its observed descendants by PID only (never pkill/pgid)."""
    snap = collect_snapshot(repo_root=repo_root, admission_root=admission_root, lease_scope_dir=lease_scope_dir)
    if pid not in authorized_pids(snap):
        return {'ok': False, 'error': f'PID {pid} is not an active Conquestoria verification job.'}
    try:
        ident = identity(pid)
    except Unobservable:
        return {'ok': False, 'error': f'Cannot verify process identity for PID {pid}.'}
    if not ident:
        return {'ok': False, 'error': f'PID {pid} already exited.'}
    live = refresh({pid: ident[1]})
    sig = signal.SIGKILL if force else signal.SIGTERM
    sent = signal_owned(live, sig)
    return {
        'ok': True,
        'signal': 'SIGKILL' if force else 'SIGTERM',
        'signalled_pids': sorted(p for p, _ in sent),
    }


def cleanup_abandoned_marker(worktree, scope, *, repo_root=None):
    if scope not in DURABLE_SCOPES:
        return {'ok': False, 'error': f'Unknown scope: {scope}'}
    root = repo_root_from() if repo_root is None else Path(repo_root)
    known = {str(Path(w['path']).resolve()) for w in list_worktrees(root, force=True)}
    target_wt = str(Path(worktree).resolve())
    if target_wt not in known:
        return {'ok': False, 'error': 'Worktree is not part of this repository.'}
    running_file = Path(target_wt) / '.verification' / f'{scope}-suite.running'
    if not running_file.is_file():
        return {'ok': False, 'error': 'Running marker no longer exists.'}
    rec = _parse_kv_file(running_file)
    pid = int(rec['pid']) if rec.get('pid', '').isdigit() else 0
    if pid:
        try:
            if identity(pid) is not None:
                return {'ok': False, 'error': f'Refusing to clean live PID {pid}. Stop it first.'}
        except Unobservable:
            return {'ok': False, 'error': f'Cannot confirm PID {pid} is dead.'}
    running_file.unlink(missing_ok=True)
    return {'ok': True, 'removed': str(running_file)}


def read_durable_log(worktree, scope, lines=200, *, repo_root=None):
    if scope not in DURABLE_SCOPES:
        return {'ok': False, 'error': f'Unknown scope: {scope}'}
    root = repo_root_from() if repo_root is None else Path(repo_root)
    known = {str(Path(w['path']).resolve()) for w in list_worktrees(root, force=True)}
    target_wt = str(Path(worktree).resolve())
    if target_wt not in known:
        return {'ok': False, 'error': 'Worktree is not part of this repository.'}
    log_file = Path(target_wt) / '.verification' / f'{scope}-suite.log'
    if not log_file.is_file():
        return {'ok': False, 'error': 'Log file does not exist.'}
    bounded = max(1, min(2000, int(lines)))
    content = log_file.read_text(encoding='utf-8', errors='replace').splitlines()
    return {'ok': True, 'path': str(log_file), 'total_lines': len(content), 'tail': '\n'.join(content[-bounded:])}
