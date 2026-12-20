"""Pure, side-effect-free scheduling policy for local verification (#2166 Phase 1).

Zero I/O, zero SQLite, zero environment reads: every decision is a deterministic
function of explicit inputs so all invariants can be property- and fuzz-tested.
"""

# (cpu_units, ram_mib, exclusive_resource, default_vitest_workers)
COST = {
    'edit': (2, 2700, '', 2),
    'focused': (1, 1600, '', 1),
    'types': (1, 2560, '', 1),
    'build': (2, 3072, 'build', 1),
    'browser': (3, 4096, 'browser', 1),
    'hooks': (2, 3072, 'heavy', 1),
    'heavy': (4, 5120, 'heavy', 2),
}
INTERACTIVE = frozenset({'edit', 'focused', 'types'})
HEAVY_KINDS = frozenset({'heavy', 'hooks'})
DEFAULT_CPU = 6
DEFAULT_RAM = 12288
DEFAULT_AGING_SECONDS = 600


def hardware_budget(cores, gib):
    """Derive (cpu_budget, ram_budget_mib, heavy_slots, interactive_reserve) from host hardware.

    On >=8-core / >=24 GiB machines (e.g. 10-core / 32 GiB Mac), allow 2 concurrent
    heavy suites (3 CPU units each = 6 CPU) while keeping 2 CPU units reserved for
    interactive work and 2 cores free for OS/agents. Smaller hosts keep the 1-slot
    legacy budget (6 CPU, 12 GiB).
    """
    if cores >= 8 and gib >= 24:
        cpu_budget = max(6, cores - 2)
        ram_budget = min(24576, int(gib * 1024 * 0.70))
        return cpu_budget, ram_budget, 2, 2
    return DEFAULT_CPU, DEFAULT_RAM, 1, 2


def pressure_state(mem_level, load5, cores):
    """Classify host pressure from OS memory pressure + 5-minute sustained load."""
    ratio = load5 / max(1, cores)
    if mem_level >= 4 or ratio >= 4.0:
        return 'critical'
    if mem_level >= 2 or ratio >= 2.5:
        return 'busy'
    return 'normal'


def effective_priority(base_priority, queued_at, now, window=DEFAULT_AGING_SECONDS):
    """Promote waiting P2/P3 jobs by one tier per aging window (never above P1)."""
    prio = 2 if base_priority is None else int(base_priority)
    if prio <= 1 or window <= 0 or queued_at is None:
        return prio
    waited = max(0.0, float(now) - float(queued_at))
    return max(1, prio - int(waited // window))


def rank_waiters(waiting, now, window=DEFAULT_AGING_SECONDS):
    """Order waiting records by (effective_priority, ticket)."""
    return sorted(
        waiting,
        key=lambda row: (
            effective_priority(row.get('priority', 2), row.get('queued'), now, window),
            row['ticket'],
        ),
    )


def _kind_cost(kind, heavy_slots):
    units, memory, resource, workers = COST[kind]
    if kind == 'heavy' and heavy_slots >= 2:
        # With 2 heavy slots (on >=8-core / >=24 GiB hosts), each heavy suite budgets
        # 3 CPU units (3 workers) so 2 heavy suites fit inside 6 non-interactive units.
        return 3, memory, resource, 3
    return units, memory, resource, workers


def fits_with_budget(
    kind,
    tree,
    active,
    state,
    *,
    interactive_waiting=True,
    cpu_budget=DEFAULT_CPU,
    ram_budget=DEFAULT_RAM,
    heavy_slots=1,
    interactive_reserve=2,
    priority=2,
    p0_waiting=False,
):
    """Return True iff `kind` fits alongside `active` jobs under the given host budget.

    `active` is a sequence of `(other_kind, other_tree)` or `(other_kind, other_tree, other_priority)`.
    """
    cpu, ram, lock, _ = _kind_cost(kind, heavy_slots)
    if state == 'critical' or (state == 'busy' and kind not in INTERACTIVE):
        return False

    active_heavy = 0
    active_p3_heavy = 0
    background = 0 if kind in INTERACTIVE else cpu

    for entry in active:
        other, path = entry[0], entry[1]
        other_prio = entry[2] if len(entry) >= 3 and entry[2] is not None else 2
        units, memory, resource, _ = _kind_cost(other, heavy_slots)
        if kind == other == 'edit' and path == tree:
            return False
        if lock == 'heavy' and resource == 'heavy':
            active_heavy += 1
            if other_prio >= 3:
                active_p3_heavy += 1
        elif lock and resource == lock:
            return False
        cpu += units
        ram += memory
        if other not in INTERACTIVE:
            background += units

    if lock == 'heavy':
        if active_heavy >= heavy_slots:
            return False
        # P3 long diagnostics (ai-long/arena/perf) never take the last heavy slot
        # when a P0 publication job is waiting or another P3 heavy job is running.
        if heavy_slots >= 2 and priority >= 3 and active_p3_heavy >= 1:
            return False
        if heavy_slots >= 2 and priority >= 2 and active_heavy >= heavy_slots - 1 and p0_waiting:
            return False

    max_cpu = 2 if state == 'busy' else cpu_budget
    if cpu > max_cpu or ram > ram_budget:
        return False
    if background <= cpu_budget - interactive_reserve:
        return True
    # Only a build joining an existing heavy suite can borrow the interactive reserve.
    # Never start a long suite on borrowed capacity or jump an interactive waiter.
    return (
        state == 'normal'
        and kind == 'build'
        and not interactive_waiting
        and any(entry[0] == 'heavy' for entry in active)
    )


def worker_limit_for(
    kind,
    command,
    requested,
    *,
    cores,
    gib,
    mem_level,
    load5,
    other_heavy_active,
    other_heavy_waiting,
    heavy_slots=1,
):
    """Choose Vitest worker count for an admitted job based on hardware and contention."""
    _, _, _, base_limit = _kind_cost(kind, heavy_slots)
    if requested:
        return min(base_limit, int(requested)) if str(requested).isdigit() and int(requested) > 0 else base_limit
    if kind != 'heavy':
        return base_limit
    is_vitest_suite = (
        command == ['yarn', 'vitest', 'run']
        or (len(command) >= 2 and command[0] == 'sh' and command[1].endswith('run-tests-by-local-tier.sh'))
    )
    if not is_vitest_suite:
        return base_limit
    if cores >= 8 and gib >= 24 and mem_level == 1:
        if not other_heavy_active and not other_heavy_waiting and load5 < 1.2 * cores:
            return 4
        if heavy_slots >= 2:
            return 3
    return base_limit
