"""Read-only sliced local CI/CD metrics and anomaly detection over jobs.db (#2166)."""
import argparse
import json
import os
from pathlib import Path
import sys
import time

from verification_budget import ROOT, connect

WINDOWS = {
    '1h': 3600,
    '24h': 86400,
    '7d': 7 * 86400,
    '30d': 30 * 86400,
    'all': None,
}
SLICES = ('kind', 'priority', 'caller', 'suite', 'agent', 'outcome', 'tree')


def _percentile(values, pct):
    if not values:
        return 0
    ordered = sorted(values)
    index = min(len(ordered) - 1, max(0, int((pct / 100.0) * (len(ordered) - 1) + 0.5)))
    return ordered[index]


def _normalize_row(row):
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
    effective_cores = round(cpu_ms / run_ms, 2) if run_ms > 0 else 0.0
    prio = row['priority'] if 'priority' in keys and row['priority'] is not None else 2
    return {
        'ticket': row['ticket'],
        'kind': row['kind'] or 'unknown',
        'tree': row['tree'] or 'unknown',
        'finished': float(row['finished'] or 0.0),
        'wait_ms': int(row['wait_ms'] or 0),
        'run_ms': run_ms,
        'cpu_ms': cpu_ms,
        'effective_cores': effective_cores,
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


def _summarize_group(rows):
    waits = [r['wait_ms'] for r in rows]
    runs = [r['run_ms'] for r in rows if r['run_ms'] > 0]
    cores = [r['effective_cores'] for r in rows if r['run_ms'] > 0]
    return {
        'count': len(rows),
        'passed': sum(1 for r in rows if r['outcome'] == 'passed'),
        'proof_reused': sum(1 for r in rows if r['outcome'] == 'proof_reused'),
        'failed': sum(1 for r in rows if r['outcome'] == 'failed'),
        'dropped': sum(1 for r in rows if r['outcome'] == 'admission_timeout'),
        'cancelled': sum(1 for r in rows if r['outcome'] == 'cancelled'),
        'wait_p50_ms': _percentile(waits, 50),
        'wait_p90_ms': _percentile(waits, 90),
        'run_p50_ms': _percentile(runs, 50),
        'run_p90_ms': _percentile(runs, 90),
        'avg_effective_cores': round(sum(cores) / len(cores), 2) if cores else 0.0,
    }


def detect_anomalies(rows, host_cores):
    anomalies = []
    total = len(rows)
    if total == 0:
        return anomalies

    dropped = [r for r in rows if r['outcome'] == 'admission_timeout']
    drop_rate = len(dropped) / total
    if drop_rate > 0.02:
        anomalies.append({
            'code': 'drop_rate',
            'severity': 'critical' if drop_rate > 0.10 else 'warning',
            'message': f'Admission drop rate {drop_rate * 100:.1f}% ({len(dropped)}/{total}) exceeds 2%.',
            'details': {'dropped': len(dropped), 'total': total, 'drop_rate_pct': round(drop_rate * 100, 1)},
        })

    inversions = [
        r for r in rows
        if r['priority_num'] == 0 and r['wait_ms'] > 60_000
        and r['blocked_by'] and (r['blocked_by'].endswith(':P2') or r['blocked_by'].endswith(':P3'))
    ]
    if inversions:
        anomalies.append({
            'code': 'priority_inversion',
            'severity': 'warning',
            'message': f'{len(inversions)} P0 publication job(s) waited >60s behind background work.',
            'details': {'count': len(inversions), 'max_wait_ms': max(r['wait_ms'] for r in inversions)},
        })

    by_key = {}
    for row in sorted(rows, key=lambda r: r['finished']):
        if not row['head'] or row['suite'] == 'none':
            continue
        key = (row['tree'], row['head'], row['suite'])
        by_key.setdefault(key, []).append(row)
    storms = []
    for (tree, head, suite), group in by_key.items():
        if len(group) < 2:
            continue
        recent = [r for r in group if group[-1]['finished'] - r['finished'] <= 1800]
        failed_attempts = [r for r in recent if r['outcome'] != 'passed']
        if len(recent) >= 2 and failed_attempts:
            storms.append({
                'tree': Path(tree).name,
                'head': head[:8],
                'suite': suite,
                'attempts': len(recent),
                'wasted_ms': sum(r['wait_ms'] + r['run_ms'] for r in failed_attempts),
            })
    if storms:
        anomalies.append({
            'code': 'retry_storm',
            'severity': 'warning',
            'message': f'{len(storms)} retry storm(s) detected (repeated attempts for same commit+suite).',
            'details': {'storms': storms[:5]},
        })

    contended_heavy = [
        r for r in rows
        if r['kind'] == 'heavy' and r['queue_depth'] > 0 and r['run_ms'] > 10_000
    ]
    if contended_heavy and host_cores > 0:
        avg_cores = sum(r['effective_cores'] for r in contended_heavy) / len(contended_heavy)
        if avg_cores < 0.35 * host_cores:
            anomalies.append({
                'code': 'under_utilization',
                'severity': 'warning',
                'message': (
                    f'Heavy suites averaged {avg_cores:.2f}/{host_cores} cores '
                    f'({avg_cores / host_cores * 100:.0f}%) while other jobs queued.'
                ),
                'details': {'avg_effective_cores': round(avg_cores, 2), 'host_cores': host_cores},
            })

    orphans = [r for r in rows if r['survivors'] > 0]
    if orphans:
        anomalies.append({
            'code': 'orphans',
            'severity': 'warning',
            'message': f'{len(orphans)} run(s) left surviving child processes after drain.',
            'details': {'count': len(orphans), 'total_survivors': sum(r['survivors'] for r in orphans)},
        })
    return anomalies


def collect_metrics(*, root=ROOT, window='24h', slice_by='kind', now=None, host_cores=None):
    current = time.time() if now is None else float(now)
    cores = (os.cpu_count() or 1) if host_cores is None else int(host_cores)
    span = WINDOWS[window]
    cutoff = 0.0 if span is None else (current - span)
    rows = []
    if (Path(root) / 'jobs.db').exists():
        with connect(Path(root), readonly=True) as db:
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history'").fetchone():
                raw_rows = db.execute(
                    'SELECT * FROM history WHERE finished >= ? ORDER BY finished DESC',
                    (cutoff,),
                ).fetchall()
                rows = [_normalize_row(r) for r in raw_rows]

    waits = [r['wait_ms'] for r in rows]
    runs = [r['run_ms'] for r in rows if r['run_ms'] > 0]
    heavy_cores = [r['effective_cores'] for r in rows if r['kind'] == 'heavy' and r['run_ms'] > 0]
    dropped = sum(1 for r in rows if r['outcome'] == 'admission_timeout')
    total = len(rows)

    grouped = {}
    for row in rows:
        key = row[slice_by]
        if slice_by == 'tree' and key != 'unknown':
            key = Path(key).name
        grouped.setdefault(key, []).append(row)

    slices = {
        key: _summarize_group(group)
        for key, group in sorted(grouped.items(), key=lambda item: (-len(item[1]), item[0]))
    }

    reused = sum(1 for r in rows if r['outcome'] == 'proof_reused')
    return {
        'window': window,
        'slice_by': slice_by,
        'host_cores': cores,
        'summary': {
            'total': total,
            'admitted': sum(1 for r in rows if r['outcome'] not in ('admission_timeout', 'cancelled', 'proof_reused') or r['run_ms'] > 0),
            'passed': sum(1 for r in rows if r['outcome'] == 'passed'),
            'proof_reused': reused,
            'proof_reuse_rate_pct': round((reused / total) * 100, 1) if total else 0.0,
            'failed': sum(1 for r in rows if r['outcome'] == 'failed'),
            'admission_timeout': dropped,
            'cancelled': sum(1 for r in rows if r['outcome'] == 'cancelled'),
            'infra_error': sum(1 for r in rows if r['outcome'] == 'infra_error'),
            'drop_rate_pct': round((dropped / total) * 100, 1) if total else 0.0,
            'wait_p50_ms': _percentile(waits, 50),
            'wait_p90_ms': _percentile(waits, 90),
            'wait_p99_ms': _percentile(waits, 99),
            'run_p50_ms': _percentile(runs, 50),
            'run_p90_ms': _percentile(runs, 90),
            'heavy_avg_effective_cores': round(sum(heavy_cores) / len(heavy_cores), 2) if heavy_cores else 0.0,
        },
        'slices': slices,
        'anomalies': detect_anomalies(rows, cores),
    }


def format_report(data):
    s = data['summary']
    lines = [
        f"Local CI/CD Verification Metrics (window={data['window']}, slice={data['slice_by']}, cores={data['host_cores']})",
        (
            f"  total={s['total']}  passed={s['passed']}  reused={s['proof_reused']}  failed={s['failed']}  "
            f"dropped={s['admission_timeout']} ({s['drop_rate_pct']}%)  cancelled={s['cancelled']}"
        ),
        (
            f"  wait p50={s['wait_p50_ms']/1000:.1f}s p90={s['wait_p90_ms']/1000:.1f}s p99={s['wait_p99_ms']/1000:.1f}s | "
            f"run p50={s['run_p50_ms']/1000:.1f}s p90={s['run_p90_ms']/1000:.1f}s | "
            f"heavy avg cores={s['heavy_avg_effective_cores']:.2f}/{data['host_cores']}"
        ),
    ]
    if data['slices']:
        lines.append(f"\nBy {data['slice_by']}:")
        for name, stats in data['slices'].items():
            lines.append(
                f"  {name:<18} n={stats['count']:<4} pass={stats['passed']:<4} "
                f"fail={stats['failed']:<3} drop={stats['dropped']:<3} "
                f"wait_p90={stats['wait_p90_ms']/1000:5.1f}s run_p90={stats['run_p90_ms']/1000:5.1f}s "
                f"cores={stats['avg_effective_cores']:.2f}"
            )
    if data['anomalies']:
        lines.append('\nAnomalies:')
        for item in data['anomalies']:
            lines.append(f"  [{item['severity'].upper()}] {item['code']}: {item['message']}")
    else:
        lines.append('\nAnomalies: none')
    return '\n'.join(lines)


def main(argv=None):
    parser = argparse.ArgumentParser(description='Sliced local CI/CD verification metrics')
    parser.add_argument('--window', choices=tuple(WINDOWS), default='24h')
    parser.add_argument('--slice', dest='slice_by', choices=SLICES, default='kind')
    parser.add_argument('--json', dest='as_json', action='store_true')
    parser.add_argument('--root', type=Path, default=ROOT)
    parsed = parser.parse_args(argv)
    data = collect_metrics(root=parsed.root, window=parsed.window, slice_by=parsed.slice_by)
    if parsed.as_json:
        print(json.dumps(data, indent=2))
    else:
        print(format_report(data))
    return 0


if __name__ == '__main__':
    sys.exit(main())
