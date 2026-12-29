import { requireIndex } from '@/kernel/record-entry';
import type { GameState, HeroicAbilityId, Unit } from '@/core/types';
import { EventBus } from '@/kernel/event-bus';
import type { GeneralAbilityKind } from '@/core/types/general-presentation';
import { resolveGeneralDefinition, type GeneralDefinition } from '@/systems/great-general-definitions';
import { describeGeneralAbilityMoment } from '@/systems/great-general-ability-presentation';
import { GENERAL_SPECIALTY_ASSIGNMENTS, resolveGeneralMechanics } from '@/systems/great-general-specialties';
import { mapDistance } from '@/kernel/hex-utils';
import { getCapitalCity, OPPONENT_CHALLENGE_PROFILES, resolveOpponentChallenge, withUnit } from '@/domain/civs';
import { getVisibility, isUnitConcealedFrom } from '@/domain/visibility';
import { isAIHostileOwner } from '@/engine/ai/ai-hostility';
import { majorCivWarOpponentIds } from '@/kernel/owner-kind';
import {
  getBreachPreview,
  getBreachTargetCityIds,
  getHeroicCommandEligibility,
  isCityBombardUnit,
  getLastStandPreview,
  getRallyPreview,
  getSeizeTheMomentEligibleUnits,
  issueBreach,
  issueLastStand,
  issueRally,
  issueSeizeTheMoment,
  SEIZE_GRANT_MOVEMENT_POINTS,
} from '@/systems/great-general-abilities';
import { getEffectiveCommandStats } from '@/systems/great-general-system';
import { hasAICombatRole } from '@/systems/unit-strategic-roles';
import { executeAIUnitAttack } from '@/engine/ai/ai-unit-attack-execution';
import { getAttackTargets } from '@/systems/attack-targeting';
import { canUnitBombardCity, resolveUnitCityBombardment } from '@/systems/city-bombardment-system';
import { UNIT_DEFINITIONS } from '@/domain/roster';

/**
 * #544 MR5: one candidate action a General could take this turn, already
 * scored by its ability-specific evaluator. `execute` is the exact issuance
 * call (issueRally/issueSeizeTheMoment/issueLastStand) bound with whatever
 * arguments that evaluator already resolved (e.g. Last Stand's chosen target
 * hex) -- the shared spend layer never needs to know each ability's own
 * argument shape, only how to compare and call `execute`.
 */
export interface GeneralCommandOpportunity {
  ability: HeroicAbilityId;
  score: number;
  execute: (state: GameState) => GameState;
}

/** Every `great_general` unit `civId` owns with a resolvable definition -- a
 * unit with `generalDefinitionId` pointing at an id no longer in the roster
 * (shouldn't happen, but mirrors this codebase's existing defensive-lookup
 * convention elsewhere in great-general-abilities.ts) is excluded. */
export function getEraGenerals(state: GameState, civId: string): Unit[] {
  const civ = state.civilizations[civId];
  if (!civ) return [];
  return civ.units
    .map(id => state.units[id])
    .filter((u): u is Unit => Boolean(u))
    .filter(u => u.type === 'great_general' && u.generalDefinitionId)
    .filter(u => resolveGeneralDefinition(state, u.generalDefinitionId) !== undefined);
}

const GENERAL_DANGER_RADIUS = 1;

/**
 * contract item 84 (no hidden-info AI): only ever checks units the owning
 * civ can actually see (`getVisibility(...) === 'visible'`), never a raw
 * scan of `state.units`. A General adjacent to a visible, combat-capable
 * hostile unit is "in danger" -- the shared spend layer uses this to
 * discourage (but not forbid) spending a scarce charge while exposed.
 * `hasAICombatRole` excludes non-combat hostiles (workers, settlers,
 * scouts) that cannot actually attack the General, matching MR4's own
 * `isLastStandEligibleUnitType`-style "can this unit fight" convention
 * rather than treating every nearby enemy unit as a threat.
 */
export function isGeneralInDanger(state: GameState, general: Pick<Unit, 'owner' | 'position'>): boolean {
  const visibility = state.civilizations[general.owner]?.visibility;
  if (!visibility) return false;
  return Object.values(state.units).some(candidate =>
    candidate.owner !== general.owner
    && !candidate.transportId
    && !candidate.airBase
    && Number.isFinite(candidate.health)
    && candidate.health > 0
    && isAIHostileOwner(state, general.owner, candidate.owner)
    && hasAICombatRole(candidate.type)
    && getVisibility(visibility, candidate.position) === 'visible'
    && !isUnitConcealedFrom(state, candidate, general.owner)
    && mapDistance(state.map, general.position, candidate.position) <= GENERAL_DANGER_RADIUS);
}

/**
 * contract §"AI / hot-seat / saves": "Rally evaluator: missing HP,
 * degradation cleanup, survival, future usefulness." getRallyPreview
 * already ranks/selects its own targets by (missing HP + supply-stage
 * severity) -- this evaluator's score is simply the sum of each target's
 * improvement, so a Rally that heals many badly-hurt, badly-supplied units
 * outscores one that barely helps a single near-full-health unit. Returns
 * null (not a zero-score opportunity) when there is genuinely nothing to
 * do, so the shared spend layer never has to special-case "eligible but
 * pointless."
 */
export function evaluateRallyOpportunity(state: GameState, generalUnitId: string): GeneralCommandOpportunity | null {
  const general = state.units[generalUnitId];
  if (!general) return null;
  const eligibility = getHeroicCommandEligibility(state, general);
  if (!eligibility.eligible) return null;

  const preview = getRallyPreview(state, generalUnitId);
  if (preview.targets.length === 0) return null;

  const score = preview.targets.reduce((sum, target) => {
    const healthGain = target.healthAfter - target.healthBefore;
    const stageRelief = target.stageBefore !== target.stageAfter ? 20 : 0;
    return sum + healthGain + stageRelief;
  }, 0);

  return { ability: 'rally', score, execute: s => issueRally(s, generalUnitId) };
}

/**
 * contract §"AI / hot-seat / saves": "Seize evaluator: extra attack, kill
 * potential, capture/denial, reposition, breakthrough." A full
 * kill-probability simulation is out of scope for v1 (YAGNI) --
 * combat-capable acted units get a flat high per-unit value (an extra attack
 * from a real attacker is almost always worth a charge).
 *
 * Non-combat units are deliberately not valued or selected. Seize grants an
 * action, not movement (`movementPointsLeft` is never refreshed, and an acted
 * unit's movement budget is 0), so a worker, settler, caravan or spy can do
 * nothing with the grant; picking one would spend a charge for no action. The
 * evaluator's "reposition" case is served by whatever movement the unit already
 * had left over, not by the grant.
 */
const SEIZE_COMBAT_UNIT_VALUE = 40;

export function evaluateSeizeOpportunity(
  state: GameState, generalUnitId: string, canSpend?: (unit: Unit) => boolean,
): GeneralCommandOpportunity | null {
  const { eligibility, eligible, capacity } = getSeizeTheMomentEligibleUnits(state, generalUnitId);
  if (!eligibility.eligible) return null;

  // Only `capacity` units are ever activated, and only candidates that can actually spend the
  // grant count (#1807: the same spendability the human picker disables rows for; a worker,
  // settler or boxed-in unit can do nothing with a granted attack). The AI selects and scores
  // exactly the set the executor will activate, so a mixed pool cannot inflate the value and an
  // all-unspendable pool scores nothing, letting the decision layer pick another ability.
  const activated = eligible
    .filter(entry => {
      const unit = requireIndex(state.units, entry.unitId);
      return entry.spendable && hasAICombatRole(unit.type) && (!canSpend || canSpend(unit));
    })
    .slice(0, capacity);
  if (activated.length === 0) return null;

  return {
    ability: 'seize_the_moment',
    score: activated.length * SEIZE_COMBAT_UNIT_VALUE,
    execute: s => issueSeizeTheMoment(s, generalUnitId, activated.map(entry => entry.unitId)),
  };
}

const LAST_STAND_THREAT_SCAN_RADIUS = 2;

function nearbyVisibleThreatScore(state: GameState, civId: string, hex: { q: number; r: number }): number {
  const visibility = state.civilizations[civId]?.visibility;
  if (!visibility) return 0;
  return Object.values(state.units).filter(candidate =>
    candidate.owner !== civId
    && !candidate.transportId
    && !candidate.airBase
    && Number.isFinite(candidate.health)
    && candidate.health > 0
    && isAIHostileOwner(state, civId, candidate.owner)
    && getVisibility(visibility, candidate.position) === 'visible'
    && !isUnitConcealedFrom(state, candidate, civId)
    && mapDistance(state.map, hex, candidate.position) <= LAST_STAND_THREAT_SCAN_RADIUS,
  ).length;
}

/**
 * contract §"AI / hot-seat / saves": "Last Stand evaluator: strategic
 * position, incoming threat, value of units, expected Hold save value,
 * city/Fort/Citadel/chokepoint defense." Candidate hexes are every distinct
 * position occupied by one of the General's own eligible units within
 * commandRange (Last Stand's own area is centered on a hex, not a specific
 * unit -- see getLastStandPreview) -- for each, score = (own unit count
 * at/near that hex, from the preview's own targets) * (1 + threat at that
 * hex, fog-of-war-safe per contract item 84). A hex with a real formation
 * under real incoming threat outscores an empty or safe one; ties broken by
 * hex key for determinism.
 */
export function evaluateLastStandOpportunity(state: GameState, generalUnitId: string): GeneralCommandOpportunity | null {
  const general = state.units[generalUnitId];
  if (!general) return null;
  const eligibility = getHeroicCommandEligibility(state, general);
  if (!eligibility.eligible) return null;
  const definition = resolveGeneralDefinition(state, general.generalDefinitionId);
  const civ = state.civilizations[general.owner];
  if (!definition || !civ) return null;
  const { commandRange } = getEffectiveCommandStats(general, definition);

  const candidateHexes = civ.units
    .map(id => state.units[id])
    .filter((u): u is Unit => Boolean(u))
    .filter(u => u.id !== general.id)
    .filter(u => mapDistance(state.map, general.position, u.position) <= commandRange)
    .map(u => u.position);

  let best: { hex: { q: number; r: number }; score: number } | null = null;
  for (const hex of candidateHexes) {
    const preview = getLastStandPreview(state, generalUnitId, hex);
    if (preview.targets.length === 0) continue;
    const score = preview.targets.length * (1 + nearbyVisibleThreatScore(state, general.owner, hex));
    if (!best || score > best.score
      || (score === best.score && `${hex.q},${hex.r}`.localeCompare(`${best.hex.q},${best.hex.r}`) < 0)) {
      best = { hex, score };
    }
  }
  if (!best) return null;

  const chosenHex = best.hex;
  return {
    ability: 'last_stand',
    score: best.score,
    execute: s => issueLastStand(s, generalUnitId, chosenHex),
  };
}

/** #939: own siege-capable units this close to the city can use an opened wall this turn or next. */
const BREACH_SIEGE_RADIUS = 3;
const BREACH_BOMBARD_UNIT_VALUE = 20;
const BREACH_ASSAULT_UNIT_VALUE = 8;
const BREACH_GARRISON_BONUS = 10;

/**
 * #939: Breach the Walls is worth a charge when the General's own army is actually positioned to use it. Reads only
 * the civ's own units and the visible target city (`getBreachTargetCityIds` already requires visibility), never
 * difficulty or hidden state. Bombard-capable units are worth the most (the breach lets them fire through a
 * garrison at full strength); other land units can storm the opened walls. Ties break by city id.
 */
export function evaluateBreachOpportunity(state: GameState, generalUnitId: string): GeneralCommandOpportunity | null {
  const general = state.units[generalUnitId];
  if (!general) return null;
  const civ = state.civilizations[general.owner];
  if (!civ || !getHeroicCommandEligibility(state, general).eligible) return null;

  let best: { cityId: string; score: number } | null = null;
  for (const cityId of getBreachTargetCityIds(state, generalUnitId)) {
    const city = state.cities[cityId];
    if (!city) continue;
    let score = 0;
    for (const unitId of civ.units) {
      const unit = state.units[unitId];
      if (!unit || unit.id === general.id || !hasAICombatRole(unit.type)) continue;
      if (mapDistance(state.map, unit.position, city.position) > BREACH_SIEGE_RADIUS) continue;
      score += isCityBombardUnit(unit.type) ? BREACH_BOMBARD_UNIT_VALUE : BREACH_ASSAULT_UNIT_VALUE;
    }
    if (score === 0) continue;
    if (getBreachPreview(state, generalUnitId, cityId).hasGarrison) score += BREACH_GARRISON_BONUS;
    if (!best || score > best.score) best = { cityId, score };
  }
  if (!best) return null;
  const chosenCityId = best.cityId;
  return { ability: 'breach', score: best.score, execute: s => issueBreach(s, generalUnitId, chosenCityId) };
}

const GENERAL_DANGER_SCORE_PENALTY = 15;
// #544 MR5 review fix: the raw floor an opportunity's own (unweighted)
// score must clear before difficulty eagerness is even consulted. Without
// this, heroicCommandEagernessWeight was nearly inert -- multiplying an
// already-positive score by any positive weight is still positive, so
// every difficulty accepted every non-null opportunity regardless of how
// marginal it was (e.g. a Last Stand bracing a single unit with zero
// visible threat). Divided by eagerness below so low-eagerness (explorer)
// requires a clearly-worthwhile opportunity while high-eagerness (veteran)
// acts on thinner margins -- this is what actually makes "how eagerly the
// AI spends a scarce Command Charge" (opponent-challenge.catalog.ts's doc comment
// for this field) true, rather than only affecting the danger-penalty case.
const MINIMUM_OPPORTUNITY_VALUE = 3;

/**
 * contract §"AI / hot-seat / saves": "shared layer considers: charges left,
 * cooldown, General safety, objective importance, tactical swing." Charges/
 * cooldown are already the eligibility gate each evaluator checks via
 * getHeroicCommandEligibility (an ineligible ability simply returns null and
 * is never a candidate here -- this function only ever compares
 * opportunities that already passed that gate, so "charges left"/"cooldown"
 * are satisfied structurally, not by extra logic in this function).
 * "General safety" is applied here as a flat score penalty (scaled by
 * profile.generalSafetyWeight) when isGeneralInDanger is true -- discourages
 * (but does not forbid) spending a charge while exposed, rather than
 * hard-blocking it, since sometimes using the charge anyway (e.g. Last
 * Stand to brace against the very threat endangering the General) is
 * correct. "Objective importance"/"tactical swing" are represented by each
 * evaluator's own score (Rally's healing total, Seize's unit-value sum,
 * Last Stand's formation-size*threat product) -- this function's only job
 * is comparing those already-computed scores, weighted by difficulty
 * eagerness, and picking the best past both the danger penalty and the
 * MINIMUM_OPPORTUNITY_VALUE floor.
 */
export function chooseGeneralCommandAction(
  state: GameState, generalUnitId: string, canSpend?: (unit: Unit) => boolean,
): GeneralCommandOpportunity | null {
  const general = state.units[generalUnitId];
  if (!general) return null;
  const profile = OPPONENT_CHALLENGE_PROFILES[resolveOpponentChallenge(state)];
  const dangerPenalty = isGeneralInDanger(state, general)
    ? GENERAL_DANGER_SCORE_PENALTY * profile.generalSafetyWeight
    : 0;

  const opportunities = [
    evaluateRallyOpportunity(state, generalUnitId),
    evaluateSeizeOpportunity(state, generalUnitId, canSpend),
    evaluateLastStandOpportunity(state, generalUnitId),
    evaluateBreachOpportunity(state, generalUnitId),
  ].filter((o): o is GeneralCommandOpportunity => o !== null);
  if (opportunities.length === 0) return null;

  const scored = opportunities
    .map(o => ({ opportunity: o, adjustedScore: o.score * profile.heroicCommandEagernessWeight - dangerPenalty }))
    .sort((a, b) => b.adjustedScore - a.adjustedScore || a.opportunity.ability.localeCompare(b.opportunity.ability));

  const winner = requireIndex(scored, 0);
  if (winner.adjustedScore <= 0) return null;
  const requiredScore = MINIMUM_OPPORTUNITY_VALUE / profile.heroicCommandEagernessWeight;
  return winner.opportunity.score >= requiredScore ? winner.opportunity : null;
}

/** The canonical moment kind for each command id (the command ids are the AI's own vocabulary). */
const ABILITY_MOMENT_KIND: Readonly<Record<HeroicAbilityId, GeneralAbilityKind>> = {
  rally: 'rally',
  seize_the_moment: 'seize',
  last_stand: 'last-stand',
  breach: 'breach',
};

/**
 * #1807: a successful AI Seize is followed through in the same round. Without this pass
 * the grant would die unspent (the tactical planner has already run by the post-tactical
 * phase, and its candidate filters skip `hasActed` units), so the AI would buy a lifetime
 * charge for nothing — the exact gap the #1807 review's finding 3 names. Each granted
 * unit spends its budget through the canonical executors: `executeAIUnitAttack` for the
 * §19 headline attack (unit targets first, weakest defender then id for determinism),
 * then the city-bombardment form for a siege unit with no unit target. A granted unit
 * whose targets vanish mid-phase simply keeps its unspent grant, exactly as a human's
 * unspent Moment does.
 */
export function spendSeizeGrantsForAI(
  state: GameState,
  civId: string,
  bus?: EventBus,
  onlyUnitIds?: readonly string[],
): GameState {
  const civ = state.civilizations[civId];
  if (!civ) return state;
  // `executeAIUnitAttack` presents its fight through the round bus like every AI
  // attack. Called without one (silent AI processing), a detached bus is the honest
  // equivalent: the mechanical execution is identical, the events simply have no
  // listener — the same contract applyCombatOutcomeToState already has with `bus?`.
  const attackBus = bus ?? new EventBus();
  const unitPool = onlyUnitIds ? [...onlyUnitIds] : [...civ.units];
  let working = state;
  for (const unitId of unitPool.sort((a, b) => a.localeCompare(b))) {
    const unit = working.units[unitId];
    if (!unit || unit.owner !== civId) continue;
    if (!unit.seizeGrantedBy || unit.seizeGrantedBy.turn !== working.turn || unit.seizeGrantedBy.spent === true) {
      continue;
    }
    const unitTargets = getAttackTargets(working, unit, { viewerId: civId })
      .map(target => target.result.targetType === 'unit' ? working.units[target.result.targetUnitId] : undefined)
      .filter((defender): defender is Unit => defender !== undefined);
    if (unitTargets.length > 0) {
      const best = unitTargets
        .sort((a, b) => a.health - b.health || a.id.localeCompare(b.id))[0];
      if (best) {
        working = executeAIUnitAttack(working, unit.id, best.id, civId, attackBus).state;
        continue;
      }
    }
    if (isCityBombardUnit(unit.type)) {
      const city = Object.values(working.cities)
        .filter(candidate => candidate.owner !== civId)
        .filter(candidate => canUnitBombardCity(working, unit, candidate, { requireVisibility: true }).ok)
        .sort((a, b) => a.id.localeCompare(b.id))[0];
      if (city) {
        const bombardment = resolveUnitCityBombardment(working, {
          attackerUnitId: unit.id,
          cityId: city.id,
          source: 'ai',
        });
        if (bombardment.ok) {
          if (bombardment.cityEvent) bus?.emit('city:bombarded', bombardment.cityEvent);
          if (bombardment.batteryEvent) bus?.emit('city:coastal-battery-fired', bombardment.batteryEvent);
          working = bombardment.state;
        }
      }
    }
  }
  return working;
}

/**
 * Per-civ dispatch entry (called twice per round by the AI round
 * scheduler). 'pre-tactical' runs Rally and Last Stand (both should be
 * active before this civ's own combat and before the next turn's incoming
 * attacks); 'post-tactical' runs only Seize the Moment (requires hasActed
 * units, which only exist after this civ's tactical plan has actually
 * moved/attacked). A General that issues nothing this phase is left in
 * place -- Generals are civilian-classed and are never assigned into the
 * plan/role tactical system, so a General with nothing useful to do simply
 * holds rather than being repositioned.
 *
 * #1522: when a command actually changed the state, the same canonical
 * before/after descriptor the human controller uses is published on the round
 * bus. It carries no extra state and cannot affect the command itself; an
 * ineffective or refused command yields `null` and emits nothing. Listeners
 * gate what a viewer may see or hear.
 */
export function processAIGeneralCommand(
  state: GameState,
  civId: string,
  phase: 'pre-tactical' | 'post-tactical',
  bus?: EventBus,
  options?: {
    deferSeizeSpending?: boolean;
    plannedAttack?: (probe: GameState, unitId: string) => boolean | undefined;
  },
): GameState {
  let working = state;
  for (const general of getEraGenerals(working, civId)) {
    // The human picker also offers repositioning. Both AI spending passes
    // only attack, so value a grant only if the relevant pass has a target.
    const chosen = chooseGeneralCommandAction(working, general.id, unit => {
      const probe = {
        ...unit, movementPointsLeft: Math.max(unit.movementPointsLeft, SEIZE_GRANT_MOVEMENT_POINTS),
        seizeGrantedBy: { generalDefinitionId: general.generalDefinitionId!, turn: working.turn },
      };
      const stateWithGrant = withUnit(working, probe);
      const planned = options?.plannedAttack?.(stateWithGrant, unit.id);
      if (planned !== undefined) return planned;
      return getAttackTargets(stateWithGrant, probe, { viewerId: civId })
        .some(target => target.result.targetType === 'unit')
        || (isCityBombardUnit(probe.type) && Object.values(working.cities).some(city =>
          city.owner !== civId && canUnitBombardCity(stateWithGrant, probe, city, { requireVisibility: true }).ok));
    });
    if (!chosen) continue;
    if (phase === 'pre-tactical' && chosen.ability === 'seize_the_moment') continue;
    if (phase === 'post-tactical' && chosen.ability !== 'seize_the_moment') continue;
    const before = working;
    const after = chosen.execute(before);
    if (after !== before) {
      const moment = describeGeneralAbilityMoment(ABILITY_MOMENT_KIND[chosen.ability], before, after, general.id);
      // The observed event is feedback only: keep the map/audio fields, but never put the owner-only name or result
      // sentence on the AI round bus. A viewer who cannot see the General must not learn who acted or what it did.
      if (moment) bus?.emit('general:ai-command-used', { moment: { ...moment, generalName: '', summary: '' } });
      // #1807 / #1903: when called standalone (without a round scheduler), spend grants
      // immediately. When called from the round scheduler (`deferSeizeSpending: true`),
      // let `processSeizedUnitActions` spend them through the plan-aware tactical ranker
      // so `allowOffensiveActions` and target scoring are respected.
      if (phase === 'post-tactical' && !options?.deferSeizeSpending) {
        working = spendSeizeGrantsForAI(after, civId, bus);
      } else {
        working = after;
      }
    } else {
      working = after;
    }
  }
  return working;
}

// ---------------------------------------------------------------------------
// #885: AI candidate valuation over resolved specialties
// ---------------------------------------------------------------------------

/** Small, ~equalised base weights so every specialty is a live pick; the
 * situational term below is a lean, not a landslide. */
const CANDIDATE_BASE_WEIGHTS = { charges: 2, range: 2, capacity: 2 } as const;
/** Cap the situational term at this fraction of the base so a hot war can't
 * landslide the choice — Swift / Tireless must stay live picks. */
const CANDIDATE_SITUATIONAL_CAP_FRACTION = 0.3;
const MOBILE_FRONTLINE_DISTANCE = 4;

function ownFieldUnits(state: GameState, civId: string): Unit[] {
  const civ = state.civilizations[civId];
  return (civ?.units ?? [])
    .map(id => state.units[id])
    .filter((u): u is Unit => !!u && u.type !== 'great_general');
}

/**
 * How badly this civ currently needs a given specialty, from owned units and
 * fog-of-war-safe visible hostiles only (contract item 84 — no hidden info).
 * Never reads difficulty.
 */
function specialtyNeed(state: GameState, civId: string, specialtyId: string): number {
  const civ = state.civilizations[civId];
  const units = ownFieldUnits(state, civId);
  const visibility = civ?.visibility;
  switch (specialtyId) {
    case 'defensive':
      return units.filter(u => u.health <= 60).length;
    case 'logistician':
      return units.filter(u => u.landSupply?.state === 'degraded' || u.landSupply?.state === 'severe').length;
    case 'initiative': {
      if (!visibility) return 0;
      // #1807: count only units a Seize grant could actually serve — the same shape the
      // eligible pool filters to. Air units never walk a grant and strike through their
      // own mission gates, a commissioned trader's allowance belongs to its route runner,
      // and only a combat-capable unit can spend the grant on §19's "another legal
      // attack"; counting raw acted units would inflate the need with units no Seize
      // can help.
      return units.filter(u =>
        u.hasActed
        && !u.committedToRouteId
        && (UNIT_DEFINITIONS[u.type].domain ?? 'land') !== 'air'
        && hasAICombatRole(u.type)
        && Object.values(state.units).some(e =>
          e.owner !== civId
          && !e.transportId
          && !e.airBase
          && Number.isFinite(e.health)
          && e.health > 0
          && isAIHostileOwner(state, civId, e.owner)
          && getVisibility(visibility, e.position) === 'visible'
          && !isUnitConcealedFrom(state, e, civId)
          && mapDistance(state.map, u.position, e.position) <= 1)).length;
    }
    case 'mobile': {
      const capital = getCapitalCity(state, civId);
      if (!capital) return 0;
      const far = units.filter(u => hasAICombatRole(u.type)
        && mapDistance(state.map, capital.position, u.position) >= MOBILE_FRONTLINE_DISTANCE).length;
      return Math.min(far, 4);
    }
    case 'endurance':
      return Math.min(majorCivWarOpponentIds(civ?.diplomacy.atWarWith).length * 2, 4);
    case 'siegemaster': {
      // #939: a Siegemaster's Breach pays off for an army that can hurt a city. Own units whose attack can target a
      // city, capped; only meaningful while at war. Owned state only, never difficulty.
      if (majorCivWarOpponentIds(civ?.diplomacy.atWarWith).length === 0) return 0;
      const siegeUnits = units.filter(u => hasAICombatRole(u.type) && isCityBombardUnit(u.type)).length;
      return Math.min(siegeUnits, 4);
    }
    default: // generalist — no situational lean (its value is the base stat term
      // only). Returning >0 here would give generated officers a standing edge
      // over a situationally-quiet specialist and break #888's authored-preferred
      // tiebreak.
      return 0;
  }
}

/**
 * #885: the AI's deterministic candidate pick among the 2-3 offered
 * `GeneralDefinition`s. Replaces the pre-#885 raw stat-sum that lived in
 * great-general-system.ts. NO General-ID branches — keyed only on the resolved
 * specialty id. Non-omniscient (owned units + fog-safe hostiles), difficulty-
 * invariant (never reads `state.opponentChallenge` — candidate acquisition is a
 * one-time pick among roughly-equal options, contract item 83), deterministic
 * (id tiebreak).
 */
export function chooseBestGeneralCandidate(
  state: GameState,
  civId: string,
  candidates: GeneralDefinition[],
): GeneralDefinition {
  const scored = candidates.map(def => {
    const mech = resolveGeneralMechanics(def);
    const base = CANDIDATE_BASE_WEIGHTS.charges * mech.maxCommandCharges
      + CANDIDATE_BASE_WEIGHTS.range * mech.commandRange
      + CANDIDATE_BASE_WEIGHTS.capacity * mech.commandCapacity;
    const specialtyId = GENERAL_SPECIALTY_ASSIGNMENTS[def.id] ?? 'generalist';
    const situational = Math.min(
      specialtyNeed(state, civId, specialtyId),
      base * CANDIDATE_SITUATIONAL_CAP_FRACTION,
    );
    return { def, score: base + situational };
  });
  scored.sort((a, b) => b.score - a.score || a.def.id.localeCompare(b.def.id));
  return requireIndex(scored, 0).def;
}
