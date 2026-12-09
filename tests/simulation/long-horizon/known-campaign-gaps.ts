/**
 * #1005 — the known-gap register for the long-horizon campaign suite.
 *
 * The suite is expected to FIND bugs. #1005's job is observability, not an
 * unbounded gameplay-fix MR, so a discovered stall that isn't trivially and
 * obviously in-scope is recorded here against a focused follow-up issue rather
 * than fixed in place.
 *
 * The register is a TWO-WAY RATCHET, enforced by `campaign-matrix.test.ts`:
 *
 *   1. Every finding a scenario produces MUST be covered by an entry here whose
 *      `scenarios` includes that scenario (or is `'any'`). An UNKNOWN finding
 *      fails the run — a new stall can never slip in silently.
 *   2. Every entry that names a scenario MUST still reproduce its `code` in at
 *      least one of those scenarios. A gap that has been FIXED also fails the
 *      run, with a message telling you to delete the entry — the register can
 *      never go stale.
 *
 * Because the suite is explicit-run only, direction (2) costs nobody a merge.
 *
 * RATCHET_VERSION 2 (#1407 phase 5). Version 1 covered a finding by `code` + scenario only, so one accepted
 * occurrence could hide a NEW civ's defect or a MUCH WORSE streak in the same scenario. Version 2 adds, per entry:
 *
 *   - `accepted`: scoped occurrences `{ scenario, civId?, maxRounds? }`. When present, a finding is covered only by
 *     an occurrence that matches its scenario, its civ (when the occurrence names one) and whose `maxRounds` budget
 *     (the finding's `lastRound - firstRound + 1`) it does not exceed. Anything else is reported with a reason:
 *     `new-civ` (the scenario is accepted for other civs only) or `worsened` (same civ, streak over budget).
 *   - Staleness is per occurrence: an accepted occurrence whose scenario ran and no longer reproduces the code for
 *     that civ must be deleted, even while another occurrence of the same entry still reproduces.
 *   - `scenarios: 'any'` is only legal with a written `wildcardRationale` (`findInvalidGapRegistrations`).
 *
 * Entries without `accepted` keep the version-1 scenario-level meaning, so nothing was rewritten automatically: a
 * baseline moves only when a reviewer attaches evidence (a matrix run) and edits the entry.
 */
export const RATCHET_VERSION = 2;
import type { CampaignFindingCode } from './campaign-analysis';

export interface KnownCampaignGap {
  code: CampaignFindingCode;
  /** Follow-up issue reference, e.g. `#1234`. */
  issue: string;
  /** One line: what the stall is and why it is deferred, not fixed here. */
  why: string;
  /** Scenario seeds this gap is expected to reproduce in, or `'any'`. */
  scenarios: readonly string[] | 'any';
  /** Required when `scenarios` is `'any'`: why a blanket exemption is bounded and when it must be narrowed. */
  wildcardRationale?: string;
  /** Scoped, budgeted acceptance (ratchet v2). When present it replaces scenario-level coverage. */
  accepted?: readonly AcceptedOccurrence[];
  /**
   * The ONLY way an entry may name a closed owner (#1454): a written reason (>= 60 chars) why a closed issue is still
   * the right reference, e.g. a deliberately-won't-fix decision recorded there. Absent for every shipped entry.
   */
  ownerClosedRationale?: string;
}

export interface AcceptedOccurrence {
  scenario: string;
  /** Omitted = any civ of that scenario. Name the civ whenever it is stable. */
  civId?: string;
  /** Largest accepted streak (`lastRound - firstRound + 1`). Omitted = no streak budget. */
  maxRounds?: number;
}

/**
 * Reconciliation history (#1454). Earlier revisions of this file carried a long narrative (F1-F14) about how each
 * accepted occurrence was found and which MR changed it. Every owner it named (#1066, #1094, #1108, #1113, #1127,
 * #1413) is closed, and a full exclusive matrix run on main a990bc08 (2026-10-13) showed none of the occurrences it
 * accepted still reproduce, so the narrative described behaviour that no longer exists. Git history keeps it.
 *
 * What the 2026-10-13 run found (all 9 scenarios, deterministic artifacts under `.verification/ai-long-horizon/`):
 *
 *   - Removed as no longer reproducing: `no-research-choice` lh-veteran-large ai-1/ai-3/ai-5 (#1413, fixed by #1421);
 *     `gold-hoard` lh-veteran-large ai-2/ai-3, lh-veteran-medium ai-1, lh-explorer-small ai-1 (#1113);
 *     `production-idle` lh-late-era-medium ai-1 (#1127).
 *   - Still present, now on different civs/scenarios, re-registered against NEW open owners with their observed
 *     streak and ~25% headroom: `no-research-choice` lh-veteran-large ai-2 (#1479), `gold-hoard` lh-late-era-medium
 *     ai-1/ai-2 (#1480), `production-idle` lh-late-era-medium ai-3 (#1481).
 *
 * What the 2026-10-30 re-audit found (deterministic `lh-late-era-medium` runs on main d12b4e23, artifacts preserved
 * for the audit): the 2026-10-13 register no longer matched reality either.
 *
 *   - `gold-hoard` did not fire for ANY civ in either audit run. Gold now dips often enough (observed 5-433 gold dips
 *     every ~10-40 rounds) that no 60-round non-decreasing run survives. The economically meaningful fact behind #1480
 *     was that a fully-teched civ has no legal *worthwhile* gold sink: every sampled rush-buy quote was an item the
 *     city finishes from its own production, `getCanonicalUpgradeTarget` returned null for every unit at 310 completed
 *     techs, and no AI civ owned a trade unit. The entry was stale and is deleted; #1480 keeps the analysis.
 *   - `production-idle` moved: ai-3's 14-round occurrence no longer reproduced, while ai-1 (68 rounds, 182-249) and
 *     ai-2 (92 rounds, 158-249) newly fired. Root cause: the missionary production candidate was unbounded, so every
 *     city completed a 16-production missionary every round and discarded the rest of its output (ai-2 reached 375
 *     missionaries of 427 units). #1480's fix caps it, and this scenario now produces NO findings at all, so the
 *     entry is deleted. A fresh production-idle streak would be reported as `unregistered` by this ratchet.
 *   - `no-research-choice` was already mis-scoped on main before this branch: a `lh-veteran-large` run on
 *     unmodified d12b4e23 reports ai-3 for 7 rounds (492-498), not the registered ai-2. The occurrence is
 *     re-scoped to the civ the baseline run actually names, with its observed streak plus ~25% headroom.
 *
 * Every claim above is backed by a deterministic `.verification/ai-long-horizon/<seed>.json` artifact produced
 * from this branch and, for the two "already true before this branch" claims, from a d12b4e23 worktree.
 *
 * What the 2026-10-31 re-audit of #1479 found (deterministic `lh-veteran-large` on main `3962a5ff`, per-round research
 * dump preserved for the audit): the last remaining entry was a DETECTOR false positive, not an AI stall.
 *
 *   - `no-research-choice` ai-3 (490-496) completed a technology in EVERY one of those rounds — 246 -> 257 completed
 *     techs, eleven technologies — and `applyAIResearch` started a new research in rounds 491-496 (round 490 already
 *     had one active, whose completion made the overflow guard queue the successor). The civ's science
 *     (~650/turn) simply exceeded every remaining technology's cost, so `processResearch` finished the newly chosen
 *     technology in the same round and left `currentResearch` null at the sample point. The old predicate read that
 *     null as "made no choice". `campaign-analysis.ts` now requires the round to have completed nothing as well, and
 *     the entry was deleted.
 *
 * What the 2026-11-13 replay of #1693 found (deterministic `lh-late-era-medium` on `main 9e623e37`,
 * report preserved for the PR): the registered `gold-hoard` occurrence for ai-2 no longer reproduced
 * (that civ spends). The replacement findings were `gold-hoard` for ai-3 (78 rounds, 140-217, +31,389
 * gold) and `tech-frozen` for ai-2 (80 rounds, 0-79); both are re-scoped to the civ the replay names,
 * with #1693 kept as the owner. The same replay recorded 3 spy recruitments, zero mission starts and
 * zero landed operations with one embedded spy per AI at the end — the espionage deployment
 * measurement #419 owns, not a registry finding.
 *
 * That replay predates #1707 (mature-city production valuation, `0306f60b`). After rebasing onto
 * `138a5d7c` the same scenario moved again: `gold-hoard` returned for ai-2 (159-249, 91 rounds,
 * +50,906) alongside ai-3 (139-209, 71 rounds, +29,902), and `tech-frozen` ran 0-80. A test-only trace
 * at the spending decision over both windows (temporary instrumentation, reverted before commit; the
 * simulation is unchanged) found real purchases — ai-2: 2 purchases / 653 gold across 90 treasury
 * passes, ai-3: 4 / 1,767 across 71 — and no missed legal purchase: 240/243 and 167/171 city decisions
 * were skipped only because the active item completes from the city's own production that turn
 * (`completesFromOwnProduction`, #1415), no AI owned a trade unit, and every upgrade candidate had no
 * safe city (0 upgraded, 0 blocked by reserve or cost). The acceptance therefore records structurally
 * unavoidable mature-economy hoarding; it does not hide an ignored purchase.
 *
 * What the 2026-11-14 replay after #1704 A2/A3 found (`main 0bc148d0`, deterministic
 * `lh-late-era-medium`): all three AIs now hoard — ai-1 177-249 (73 rounds, +35,348), ai-2 183-249
 * (67, +40,184), ai-3 150-249 (100, +45,563) — and ai-2's `tech-frozen` no longer reproduces, so that
 * entry is deleted by the ratchet's own rule. A fresh trace over the new windows (ai-1 8 purchases /
 * 2,962 gold, ai-2 5 / 1,986 plus one 99-gold upgrade, ai-3 3 / 1,044; 119/92/218 city decisions
 * skipped only because the active item completes from the city's own production; zero traders) found
 * no missed legal purchase again. The replay recorded 3 spy recruitments, zero mission starts and zero
 * landed operations — the espionage deployment measurement #419 owns.
 *
 * The 2026-11-15 replay after #1704 B1 (rush-bought buildings complete like produced ones, `baa237fa`):
 * ai-2 150-249 (100 rounds, +58,620) and ai-3 148-249 (102, +47,147); ai-1 no longer hoards. A fresh
 * trace (ai-2 4 purchases / 1,321 gold, 241 skips on `completes-this-turn`; ai-3 2 / 773, 215 skips;
 * zero traders; 421 and 104 upgrade candidates, all without a safe city) found no missed legal
 * purchase. The earlier #1709-era-1 off-map fix and the failed-infiltrator retreat are both in this
 * tree and do not change these windows.
 *
 * The 2026-11-22 replay on `main 0a23ed62d` (after the gold-income settlement fix and the beast hoard-choice
 * fix): `lh-explorer-small` ai-2 holds at 213-272 (60 rounds, +4,128), and `lh-late-era-medium` now hoards for
 * ai-1 136-242 (107, +51,625), ai-2 152-249 (98, +63,812) and ai-3 143-249 (107, +39,470). Decision-point traces
 * (temporary instrumentation, reverted before commit; the simulation is unchanged) recorded 1/7/3/14 rush-buys
 * for 138/2,440/1,041/3,383 gold; other legal quotes were skipped only because the city completes that item from
 * its own production (14/156/162/352), because it is short of materials (2 for ai-2) or, in explorer-small,
 * because the two-round maintenance reserve was not met (2). No legal purchase was missed.
 *
 * The stagnant city-state wars once scoped here against #1784 (ai-1 in `lh-veteran-small`, `lh-veteran-medium` and
 * `lh-late-era-medium`) were fixed by #1793, which ties a city-state war to a viable capture plan. Re-run on `main`
 * `baf75877c`, none of the three scenarios reports a `stagnant-war` finding, so the entry is removed.
 *
 * `tech-frozen` (`lh-late-era-medium` ai-3, 124-154 rounds) was an idle settler: expansion competed for the single
 * primary plan, so while a resource and then a `repel` plan held it the settler stood beside the civ's only city
 * for ~150 rounds. An idle settler now settles the best known site regardless (`ai-side-settlement.ts`); ai-3 founds
 * its second city by round 30 and the finding no longer reproduces, so the entry is removed. Three cities that now
 * grow earlier also earn more, so all three AIs hoard (see the `gold-hoard` entry).
 *
 * The 2026-12-03 matrix after the #1866 follow-ups: Mongolia (ai-1, `lh-late-era-medium`) was found to prepare an
 * overseas war every round from ~171 without declaring it (one boarded tank made its transport "loaded", and the
 * declaration gate counted only that cargo); it now declares and fights, but still hoards, so the hoard was never
 * the missing war. Persia (ai-2) had 257 units at 5 cities: its resource plan needed a crossing no port of its could
 * reach over water it knew, so no hull was ever assigned and the plan ordered a transport and an expedition every
 * round. Hull demand now names only ports that reach the crossing, a unit waiting only for cargo space no longer
 * orders another, and a crossing no port could ever launch for is not a plan; the `unit-count-runaway` no longer
 * reproduces. Four scenarios now give the human seat to the AI (`aiPlaysHumanSeats`) and every row carries a
 * `minRounds` floor, so a campaign that ends early fails instead of silently dropping coverage.
 *
 * `lh-late-era-medium` uses `mapSeed: 'lh-1107-search-0'`; why that map was chosen (a recoverable 43-tile landmass
 * for `ai-1`) is in `docs/superpowers/specs/2026-09-14-issue-1107-coastal-city-recovery-design.md`.
 *
 * Rules for editing this register (all but the last are machine-checked by `findInvalidGapRegistrations` and
 * `findOwnerProblems`, run offline by `tests/scripts/known-campaign-gap-registry.test.ts`):
 *
 *   - Every entry is scoped (`accepted` with a civ and a `maxRounds` budget); a wildcard needs a rationale.
 *   - Every scenario and budget must exist in the scenario matrix.
 *   - The owner issue must be OPEN in `known-gap-owners.json` (a snapshot refreshed by
 *     `./scripts/dev.sh known-gap-owners-refresh`, verified live before each long run). A closed owner is only legal
 *     with an `ownerClosedRationale`.
 *   - Never re-point a still-reproducing finding at a closed issue, and never widen a budget to make a run pass: file
 *     or reuse an OPEN issue and attach the matrix run.
 *   - An EMPTY register is a legal, intended state: it means the last matrix run produced no findings at all. The
 *     ratchet's first direction still fails the run for any finding that is not covered, so an empty register can
 *     never hide a new stall.
 */
export const KNOWN_CAMPAIGN_GAPS: readonly KnownCampaignGap[] = [
  {
    code: 'gold-hoard',
    issue: '#1693',
    why: 'Measured on the #1916 head after #1902/#1903 landed (full 9-scenario matrix 2026-12-03, run in two pieces and checked from the artifacts). The AIs fight their overseas wars and Persia no longer trains hulls it cannot sail, yet two lh-late-era-medium AIs still bank gold with nothing to buy: Mongolia 131-192 (62 rounds, +23,451), Persia 180-249 (70, +37,004). Babylon (ai-3) and lh-veteran-large ai-4 no longer hoard. Late-era treasury spending remains the economy problem #1693 owns. lh-veteran-large ai-5 (Mongolia, 4 cities) joined it once its capture through a closed third-party border stopped training four units a round (full matrix 2026-12-04, every other scenario unchanged): with no soldiers to pay for, it banks a small surplus, 421-480 (60 rounds, +739, 918 gold at the end). Re-measured 2026-12-09 (#1934, PR #2022 on main 32e5d994d; full matrix evaluated from artifacts, the first to reach the ratchet since 2026-12-04, because lh-hotseat-medium crashed and two scenarios ended on #1125 Legacy wins until #2022): the hoards start earlier and bank far more after the gameplay merged since (#1125 Legacy Victories, #1940 unrest, #1941 naval, #1942 era 2-5 balance), not attributed to one of them. lh-late-era-medium Mongolia 103-249 (147 rounds, +77,919) and Persia 91-249 (159, +97,970), both starting before the round-116 cultural win the campaign now plays past; lh-veteran-large ai-2 423-499 (77, +45,915), ai-3 391-473 (83, +51,496), ai-4 430-499 (70, +42,609), ai-5 424-490 (67, +8,400). Late-game gold sinks are #1934 Phase 3 Economy, which works #1693.',
    scenarios: ['lh-late-era-medium', 'lh-veteran-large'],
    accepted: [
      { scenario: 'lh-late-era-medium', civId: 'ai-1', maxRounds: 147 },
      { scenario: 'lh-late-era-medium', civId: 'ai-2', maxRounds: 159 },
      { scenario: 'lh-veteran-large', civId: 'ai-2', maxRounds: 77 },
      { scenario: 'lh-veteran-large', civId: 'ai-3', maxRounds: 83 },
      { scenario: 'lh-veteran-large', civId: 'ai-4', maxRounds: 70 },
      { scenario: 'lh-veteran-large', civId: 'ai-5', maxRounds: 67 },
    ],
  },
  {
    code: 'tech-frozen',
    issue: '#1922',
    why: 'Babylon (ai-3, lh-late-era-medium) stays at 2 cities all campaign: its settler idles in the capital because expansion only happens through the primary plan, which retaliation captures and resource plans always outscore. With two cities its first Era-9 tech lands at round 89-90 (held at 278 for rounds 0-89). Measured on the #1916 head 2026-12-03; the pre-rebase run finished that tech one round earlier, inside the window.',
    scenarios: ['lh-late-era-medium'],
    accepted: [
      { scenario: 'lh-late-era-medium', civId: 'ai-3', maxRounds: 90 },
    ],
  },
];

export type UnknownFindingReason = 'unregistered' | 'new-civ' | 'worsened';

export interface RatchetFinding {
  code: CampaignFindingCode;
  detail: string;
  civId?: string;
  firstRound?: number;
  lastRound?: number;
}

export interface GapRatchetResult {
  unknownFindings: Array<{ scenario: string; code: CampaignFindingCode; detail: string; reason: UnknownFindingReason }>;
  staleGaps: KnownCampaignGap[];
  staleOccurrences: Array<{ gap: KnownCampaignGap; occurrence: AcceptedOccurrence }>;
}

function streakOf(finding: RatchetFinding): number | undefined {
  return finding.firstRound === undefined || finding.lastRound === undefined
    ? undefined
    : finding.lastRound - finding.firstRound + 1;
}

/** Why a finding is not covered by a scoped gap, or `null` when an occurrence covers it. */
function scopedVerdict(
  gap: KnownCampaignGap,
  scenario: string,
  finding: RatchetFinding,
): 'covered' | 'new-civ' | 'worsened' | 'no-match' {
  const inScenario = (gap.accepted ?? []).filter(o => o.scenario === scenario);
  if (inScenario.length === 0) return 'no-match';
  const forCiv = inScenario.filter(o => o.civId === undefined || o.civId === finding.civId);
  if (forCiv.length === 0) return 'new-civ';
  const streak = streakOf(finding);
  const withinBudget = forCiv.some(o => o.maxRounds === undefined || streak === undefined || streak <= o.maxRounds);
  return withinBudget ? 'covered' : 'worsened';
}

/** Registration mistakes a reviewer should never have to spot by eye. Empty when the register is well-formed. */
export function findInvalidGapRegistrations(gaps: readonly KnownCampaignGap[] = KNOWN_CAMPAIGN_GAPS): string[] {
  const problems: string[] = [];
  for (const gap of gaps) {
    const label = `${gap.code} (${gap.issue})`;
    if (gap.scenarios === 'any' && !(gap.wildcardRationale && gap.wildcardRationale.trim().length >= 40)) {
      problems.push(`${label}: scenarios 'any' needs a wildcardRationale (>= 40 chars) saying why it is bounded`);
    }
    if (gap.scenarios !== 'any' && gap.wildcardRationale) {
      problems.push(`${label}: wildcardRationale is only meaningful with scenarios 'any'`);
    }
    if (gap.accepted !== undefined) {
      if (gap.accepted.length === 0) problems.push(`${label}: accepted is empty`);
      const accepted = new Set(gap.accepted.map(o => o.scenario));
      if (gap.scenarios === 'any') problems.push(`${label}: scoped 'accepted' cannot be combined with scenarios 'any'`);
      else if (gap.scenarios.some(seed => !accepted.has(seed)) || [...accepted].some(seed => !(gap.scenarios as readonly string[]).includes(seed))) {
        problems.push(`${label}: scenarios must list exactly the scenarios named in accepted`);
      }
      for (const o of gap.accepted) {
        if (o.maxRounds !== undefined && !(o.maxRounds >= 1)) problems.push(`${label}: maxRounds must be >= 1 (${o.scenario})`);
      }
    }
  }
  return problems;
}

export type OwnerState = 'open' | 'closed';

export interface GapRegistryContext {
  /** The scenario matrix (`LONG_HORIZON_SCENARIOS`): seed and round cap are all that is needed. */
  scenarios: ReadonlyArray<{ seed: string; turns: number }>;
  /** Recorded owner issue states keyed by `#123` (`known-gap-owners.json`, refreshed from GitHub). */
  ownerStates: Readonly<Record<string, OwnerState>>;
}

/**
 * The cheap, offline registry integrity check (#1454). Everything a reviewer should never have to spot by eye and
 * that does NOT need a 60-140 minute simulation: malformed or over-broad registrations (stricter than
 * `findInvalidGapRegistrations`, which is kept for the matrix's own `afterAll`) and owner liveness against a recorded
 * snapshot. Pure: callers pass the matrix and the snapshot, so tests can build a bad register on purpose.
 */
export function findRegistryIntegrityProblems(
  context: GapRegistryContext,
  gaps: readonly KnownCampaignGap[] = KNOWN_CAMPAIGN_GAPS,
): string[] {
  const problems = [...findInvalidGapRegistrations(gaps)];
  const turnsBySeed = new Map(context.scenarios.map(s => [s.seed, s.turns]));
  const seen = new Set<string>();
  const ownersInUse = new Set<string>();
  for (const gap of gaps) {
    const label = `${gap.code} (${gap.issue})`;
    if (!/^#[1-9]\d*$/.test(gap.issue)) problems.push(`${label}: issue must look like '#1234'`);
    if (gap.why.trim().length < 40) problems.push(`${label}: why must explain the stall (>= 40 chars)`);
    const key = `${gap.code}|${gap.issue}`;
    if (seen.has(key)) problems.push(`${label}: registered twice; merge the entries`);
    seen.add(key);

    if (gap.scenarios !== 'any') {
      for (const seed of gap.scenarios) {
        if (!turnsBySeed.has(seed)) problems.push(`${label}: scenario '${seed}' is not in the matrix`);
      }
      if (gap.accepted === undefined) {
        problems.push(`${label}: must be scoped with 'accepted' (a civ and a maxRounds budget per scenario)`);
      }
    }
    for (const o of gap.accepted ?? []) {
      const where = `${label} [${o.scenario}]`;
      if (o.civId === undefined) problems.push(`${where}: names no civ; an unscoped civ accepts a different civ's defect`);
      if (o.maxRounds === undefined) problems.push(`${where}: has no maxRounds budget`);
      const turns = turnsBySeed.get(o.scenario);
      if (turns !== undefined && o.maxRounds !== undefined && o.maxRounds > turns) {
        problems.push(`${where}: maxRounds ${o.maxRounds} exceeds the scenario's ${turns} rounds, so it can never bind`);
      }
    }

    ownersInUse.add(gap.issue);
    const state = context.ownerStates[gap.issue];
    if (state === undefined) {
      problems.push(`${label}: owner ${gap.issue} is not in known-gap-owners.json; run ./scripts/dev.sh known-gap-owners-refresh`);
    } else if (state === 'closed') {
      if (!(gap.ownerClosedRationale && gap.ownerClosedRationale.trim().length >= 60)) {
        problems.push(`${label}: owner ${gap.issue} is CLOSED; reassign to an open issue (or justify with ownerClosedRationale)`);
      }
    } else if (gap.ownerClosedRationale) {
      problems.push(`${label}: ownerClosedRationale is only meaningful when the owner is closed`);
    }
  }
  for (const issue of Object.keys(context.ownerStates)) {
    if (!ownersInUse.has(issue)) problems.push(`known-gap-owners.json lists ${issue}, which no register entry uses; refresh it`);
  }
  return problems;
}

/**
 * Run both ratchet directions over the findings collected across a set of
 * scenarios. `findingsByScenario` must contain an entry for EVERY scenario the
 * matrix ran (even those with no findings), or direction (2) cannot tell a
 * fixed gap from an un-run scenario. `gaps` defaults to the register; tests pass their own.
 */
export function evaluateGapRatchet(
  findingsByScenario: ReadonlyMap<string, ReadonlyArray<RatchetFinding>>,
  gaps: readonly KnownCampaignGap[] = KNOWN_CAMPAIGN_GAPS,
): GapRatchetResult {
  const ranScenarios = new Set(findingsByScenario.keys());
  const unknownFindings: GapRatchetResult['unknownFindings'] = [];

  for (const [scenario, findings] of findingsByScenario) {
    for (const finding of findings) {
      const sameCode = gaps.filter(gap => gap.code === finding.code);
      let covered = false;
      let reason: UnknownFindingReason = 'unregistered';
      for (const gap of sameCode) {
        if (gap.accepted) {
          const verdict = scopedVerdict(gap, scenario, finding);
          if (verdict === 'covered') { covered = true; break; }
          if (verdict === 'worsened') reason = 'worsened';
          else if (verdict === 'new-civ' && reason !== 'worsened') reason = 'new-civ';
        } else if (gap.scenarios === 'any' || gap.scenarios.includes(scenario)) {
          covered = true;
          break;
        }
      }
      if (!covered) {
        unknownFindings.push({ scenario, code: finding.code, detail: finding.detail, reason });
      }
    }
  }

  const staleOccurrences: GapRatchetResult['staleOccurrences'] = [];
  const staleGaps = gaps.filter(gap => {
    if (gap.accepted) {
      for (const occurrence of gap.accepted) {
        if (!ranScenarios.has(occurrence.scenario)) continue;
        const reproduces = (findingsByScenario.get(occurrence.scenario) ?? []).some(finding =>
          finding.code === gap.code && (occurrence.civId === undefined || occurrence.civId === finding.civId));
        if (!reproduces) staleOccurrences.push({ gap, occurrence });
      }
      return false;
    }
    const expectedIn = gap.scenarios === 'any'
      ? [...ranScenarios]
      : gap.scenarios.filter(seed => ranScenarios.has(seed));
    if (expectedIn.length === 0) return false; // none of its scenarios ran this pass
    return !expectedIn.some(scenario =>
      (findingsByScenario.get(scenario) ?? []).some(finding => finding.code === gap.code));
  });

  return { unknownFindings, staleGaps, staleOccurrences };
}
