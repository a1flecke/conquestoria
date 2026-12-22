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
    'long': (1, 2048, 'long', 1),
}
INTERACTIVE = frozenset({'edit', 'focused', 'types'})
HEAVY_KINDS = frozenset({'heavy', 'hooks'})
# #1934: each game of one campaign run (`scripts/run-campaign-games.mjs`) is a `long` job of its own, named by this
# caller. The kind stays `long` because older worktrees share the queue and know no other. One game always runs, as a
# long run does; more join it, up to this many, only while no full suite or hook suite runs or waits.
GAME_CALLER = 'ai-long-game'
MAX_GAMES = 3
DEFAULT_CPU = 6
DEFAULT_RAM = 12288
DEFAULT_AGING_SECONDS = 600
# #2181: a waiter that has waited this long ranks with publication (P0) by ticket, so no job
# queued after it can start ahead of it. Aging alone stops at P1, and under a steady stream of
# pushes a long run that may not take the last heavy slot while a push waits never started.
DEFAULT_STARVATION_SECONDS = 1800


def hardware_budget(cores, gib):
    """Derive (cpu_budget, ram_budget_mib, heavy_slots, interactive_reserve) from host hardware.

    - >=10-core / >=28 GiB (e.g. 10-core / 32 GiB Mac): allow 3 concurrent heavy suites
      (3 CPU units each = 9) + 1 long 1-core diagnostic (1 CPU) = 10 background units,
      plus 2 interactive reserve = 12 total units. Real measured CPU per heavy suite is
      ~2.5 cores, so 3 concurrent heavy suites + 1 long diagnostic reach ~70-85% host
      utilization while keeping memory well inside 24 GiB.
    - >=8-core / >=24 GiB: allow 2 concurrent heavy suites + 1 long diagnostic + 2 interactive.
    - Smaller hosts keep the 1-slot legacy budget (6 CPU, 12 GiB).
    """
    if cores >= 10 and gib >= 28:
        cpu_budget = max(12, cores + 2)
        ram_budget = min(24576, int(gib * 1024 * 0.75))
        return cpu_budget, ram_budget, 3, 2
    if cores >= 8 and gib >= 24:
        cpu_budget = max(8, cores)
        ram_budget = min(24576, int(gib * 1024 * 0.70))
        return cpu_budget, ram_budget, 2, 2
    return DEFAULT_CPU, DEFAULT_RAM, 1, 2


# Pressure thresholds: the 5-minute load per core, and the OS memory pressure level.
BUSY_LOAD_RATIO = 2.5
CRITICAL_LOAD_RATIO = 4.0
BUSY_MEMORY_LEVEL = 2
CRITICAL_MEMORY_LEVEL = 4


def pressure_state(mem_level, load5, cores):
    """Classify host pressure from OS memory pressure + 5-minute sustained load."""
    ratio = load5 / max(1, cores)
    if mem_level >= CRITICAL_MEMORY_LEVEL or ratio >= CRITICAL_LOAD_RATIO:
        return 'critical'
    if mem_level >= BUSY_MEMORY_LEVEL or ratio >= BUSY_LOAD_RATIO:
        return 'busy'
    return 'normal'


def effective_priority(base_priority, queued_at, now, window=DEFAULT_AGING_SECONDS,
                       starvation=DEFAULT_STARVATION_SECONDS):
    """Promote waiting P2/P3 jobs by one tier per aging window up to P1, and any waiter to P0
    once it has waited `starvation` seconds (#2181), so its ticket then orders it among pushes."""
    prio = 2 if base_priority is None else int(base_priority)
    if prio == 0 or queued_at is None:
        return prio
    waited = max(0.0, float(now) - float(queued_at))
    if starvation > 0 and waited >= starvation:
        return 0
    if prio <= 1 or window <= 0:
        return prio
    return max(1, prio - int(waited // window))


def rank_waiters(waiting, now, window=DEFAULT_AGING_SECONDS, starvation=DEFAULT_STARVATION_SECONDS):
    """Order waiting records by (effective_priority, ticket)."""
    return sorted(
        waiting,
        key=lambda row: (
            effective_priority(row.get('priority', 2), row.get('queued'), now, window, starvation),
            row['ticket'],
        ),
    )


def admits(mine, waiting, active, state, now, **budget):
    """Decide whether the waiting record `mine` may start now (see `admission_refusal`)."""
    return admission_refusal(mine, waiting, active, state, now, **budget) is None


def admission_refusal(mine, waiting, active, state, now, *, cpu_budget=DEFAULT_CPU, ram_budget=DEFAULT_RAM,
                      heavy_slots=1, interactive_reserve=2, skip_tickets=(), window=DEFAULT_AGING_SECONDS,
                      starvation=DEFAULT_STARVATION_SECONDS):
    """Why the waiting record `mine` may not start now, or None when it may (#2196).

    The refusal is `{'reason': <a refusal() code>}`, or `{'reason': 'queued-behind', 'ticket', 'kind'}`
    naming the earlier-ranked waiter it waits for. `admits` is this function, so the reason a waiter
    reports is the rule that holds it.

    `waiting` holds every not-yet-started record (`mine` included), each a mapping with
    ticket, kind, tree, priority and queued. `active` is as for `fits_with_budget`.
    `mine` waits behind an earlier-ranked waiter that fits now and would conflict with it,
    except one in `skip_tickets` (failed to claim within the supervisor's grace window).
    """
    ranked = rank_waiters(waiting, now, window, starvation)

    def starving(row):
        return _base(row) > 0 and effective_priority(_base(row), row.get('queued'), now, window, starvation) == 0

    interactive_waiting = any(row['kind'] in INTERACTIVE for row in waiting)
    # A starving waiter holds the last heavy slot against later work the way a push does. A long run needs no heavy slot.
    p0_waiting = any(_base(row) == 0 or (starving(row) and row['kind'] != 'long') for row in waiting)
    # What a second or third campaign game leaves the host to (#1934): a suite, or a long run that must run alone.
    game_yields = any(row['kind'] in HEAVY_KINDS or (row['kind'] == 'long' and row.get('caller') != GAME_CALLER)
                      for row in waiting)
    budget = dict(
        interactive_waiting=interactive_waiting, cpu_budget=cpu_budget, ram_budget=ram_budget,
        heavy_slots=heavy_slots, interactive_reserve=interactive_reserve, p0_waiting=p0_waiting,
        game_yields=game_yields,
    )
    own = refusal(mine['kind'], mine['tree'], active, state, priority=_base(mine),
                  starving=starving(mine), caller=mine.get('caller'), **budget)
    if own is not None:
        return {'reason': own}
    projected = [*active, (mine['kind'], mine['tree'], _base(mine), mine.get('caller'))]
    for row in ranked:
        if row['ticket'] == mine['ticket']:
            break
        if row['ticket'] in skip_tickets:
            continue
        if not fits_with_budget(row['kind'], row['tree'], active, state, priority=_base(row),
                                starving=starving(row), caller=row.get('caller'), **budget):
            continue
        ahead = {'reason': 'queued-behind', 'ticket': row['ticket'], 'kind': row['kind']}
        if row['kind'] == mine['kind']:
            return ahead
        if not fits_with_budget(row['kind'], row['tree'], projected, state, priority=_base(row),
                                starving=starving(row), caller=row.get('caller'), **budget):
            return ahead
    return None


def _base(row):
    prio = row.get('priority')
    return 2 if prio is None else int(prio)


def _kind_cost(kind, heavy_slots):
    units, memory, resource, workers = COST[kind]
    if kind == 'heavy' and heavy_slots >= 2:
        # With 2 heavy slots (on >=8-core / >=24 GiB hosts), each heavy suite budgets
        # 3 CPU units (3 workers) so 2 heavy suites fit inside 6 non-interactive units.
        return 3, memory, resource, 3
    return units, memory, resource, workers


def fits_with_budget(kind, tree, active, state, **budget):
    """Return True iff `kind` fits alongside `active` jobs under the given host budget (see `refusal`)."""
    return refusal(kind, tree, active, state, **budget) is None


def refusal(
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
    starving=False,
    caller=None,
    game_yields=False,
):
    """The rule that keeps `kind` from starting alongside `active` under the given host budget, as one of
    `REFUSALS` (`class-busy:<resource>` for an exclusive resource), or None when it fits.

    `active` is a sequence of `(other_kind, other_tree)`, optionally followed by its priority and its caller.
    """
    cpu, ram, lock, _ = _kind_cost(kind, heavy_slots)
    if state == 'critical':
        return 'critical-pressure'
    if state == 'busy' and kind not in INTERACTIVE:
        return 'busy-pressure'

    active_heavy = 0
    active_p3_heavy = 0
    active_games = 0
    suite_running = False
    background = 0 if kind in INTERACTIVE else cpu

    for entry in active:
        other, path = entry[0], entry[1]
        other_prio = entry[2] if len(entry) >= 3 and entry[2] is not None else 2
        units, memory, resource, _ = _kind_cost(other, heavy_slots)
        suite_running = suite_running or resource == 'heavy'
        same_run = (kind == other == 'long' and path == tree and caller == GAME_CALLER
                    and len(entry) >= 4 and entry[3] == GAME_CALLER)
        if kind == other == 'edit' and path == tree:
            return 'same-tree-edit'
        if lock == 'heavy' and resource == 'heavy':
            active_heavy += 1
            if other_prio >= 3:
                active_p3_heavy += 1
        elif same_run and active_games < MAX_GAMES - 1:
            active_games += 1
        elif lock and resource == lock:
            return f'class-busy:{lock}'
        cpu += units
        ram += memory
        if other not in INTERACTIVE:
            background += units

    if active_games and (suite_running or game_yields):
        return 'game-yields'
    if lock == 'heavy':
        if active_heavy >= heavy_slots:
            return 'heavy-slots-full'
        # P3 long diagnostics (ai-long/arena/perf) never take the last heavy slot
        # when a P0 publication job is waiting or another P3 heavy job is running.
        if heavy_slots >= 2 and priority >= 3 and active_p3_heavy >= 1:
            return 'long-run-running'
        # A starving waiter (#2181) is exempt: it already ranks with the waiting pushes.
        if heavy_slots >= 2 and priority >= 2 and not starving and active_heavy >= heavy_slots - 1 and p0_waiting:
            return 'slot-kept-for-push'

    max_cpu = 2 if state == 'busy' else cpu_budget
    if cpu > max_cpu:
        return 'cpu-budget'
    if ram > ram_budget:
        return 'ram-budget'
    if background <= cpu_budget - interactive_reserve:
        return None
    # Only a build joining an existing heavy suite can borrow the interactive reserve.
    # Never start a long suite on borrowed capacity or jump an interactive waiter.
    borrows = (
        state == 'normal'
        and kind == 'build'
        and not interactive_waiting
        and any(entry[0] == 'heavy' for entry in active)
    )
    return None if borrows else 'interactive-reserve'


# Every code `refusal` returns (`class-busy` carries its resource), plus `admission_refusal`'s own.
REFUSALS = (
    'critical-pressure', 'busy-pressure', 'same-tree-edit', 'class-busy', 'heavy-slots-full',
    'long-run-running', 'game-yields', 'slot-kept-for-push', 'cpu-budget', 'ram-budget', 'interactive-reserve',
    'queued-behind',
)


def _pressure_cause(state, mem_level, load5, cores):
    ratio, level = (CRITICAL_LOAD_RATIO, CRITICAL_MEMORY_LEVEL) if state == 'critical' else (
        BUSY_LOAD_RATIO, BUSY_MEMORY_LEVEL)
    cores = max(1, cores)
    if mem_level is not None and mem_level >= level:
        return f'memory pressure level {mem_level} (>= {level})'
    return f'5-minute load {load5:.1f} >= {ratio * cores:.1f} ({ratio:g} x {cores} cores)'


def explain_refusal(found, *, mem_level, load5, cores):
    """One line, for a person, saying why a waiter waits: `found` is `admission_refusal`'s result."""
    if found is None:
        return 'may start now; it starts at its next poll'
    reason = found['reason']
    if reason == 'critical-pressure':
        return f"host critical: {_pressure_cause('critical', mem_level, load5, cores)}; no new work starts"
    if reason == 'busy-pressure':
        return (f"host busy: {_pressure_cause('busy', mem_level, load5, cores)}; "
                "only edit, focused and types checks start")
    if reason == 'queued-behind':
        return f"queued behind ticket {found['ticket']} ({found['kind']}), which is admitted first"
    if reason.startswith('class-busy:'):
        return f"the one {reason.split(':', 1)[1]} slot is in use"
    return {
        'same-tree-edit': 'an edit check of this worktree is already running',
        'heavy-slots-full': 'every heavy slot is in use',
        'long-run-running': 'another long run holds a heavy slot; long runs run one at a time',
        'game-yields': 'another game of this campaign run is playing; more join it only while no suite runs or waits',
        'slot-kept-for-push': 'the last heavy slot is kept for a waiting push',
        'cpu-budget': 'not enough CPU units are free',
        'ram-budget': 'not enough memory is free',
        'interactive-reserve': 'the free CPU units are reserved for interactive checks',
    }[reason]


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
