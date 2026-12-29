/**
 * #2308: an army that takes a city together. Weighed one by one, units went in one at a time and died one at a time, or
 * stood beside the city because no single step was worth its danger. Here the units that can reach the same enemy city
 * are one force: it gathers outside until it would outlast the defence it knows of, then closes in one turn.
 *
 * Nothing is remembered between rounds. The force, its city and its pace are read off the board each time, so a saved
 * game plays on as it would have.
 */
import type { GameState, HexCoord, Unit } from '@/core/types';
import { hexKey, mapDistance, mapNeighbors } from '@/kernel/hex-utils';
import { getAirAssaultTargets, getParadropTargets } from '@/systems/airborne-system';
import { getUnitAttackProfile } from '@/systems/attack-targeting';
import { entryOf } from '@/kernel/record-entry';
import { getDeniedTerritoryOwners } from '@/systems/territorial-access';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { isZocEligibleCombatUnit } from '@/systems/zone-of-control-system';
import { approachField, turnsToStrike, walkerOf, type ApproachField, type ApproachGround } from './ai-approach-field';
import { battleOdds, type BattleOdds } from './ai-battle-odds';
import type { TurnUnderway } from './ai-coordinated-turn';
import { getKnownMoves, getKnownPathMap, knownStructureBlockedHexKeys, type AIOperationalRouting } from './ai-operational-routing';
import { airLandings } from './ai-tactics-air';
import type { AITacticalAction } from './ai-tactics-prediction';
import { exposureAt, valuationOf, type ValueContext } from './ai-tactics-ranking';
import type { AIThreatMap } from './ai-threat-map';
import { PTE, SUPPORT_RADIUS } from './ai-value-model';
import { because, gainOver, sumOf, type AIDecisionWhy, type AITerms } from './ai-decision-why';

/** The force must outlast the defence by this much before it closes in, and by this much to stay once it has. */
const COMMIT_ODDS = 1.2;
const PRESS_ODDS = 0.9;
/** A defence that takes longer than this to wear down heals and is relieved in the meantime. */
const MAX_FIGHT_TURNS = 4;
/** Enemies this near the city defend it. */
export const DEFENCE_RADIUS = 3;
/** A unit this many turns behind the middle of the force is not waited for. */
const STRAGGLER_TURNS = 3;
/** Turns from the city where a force that is not ready gathers. */
const STANDOFF_TURNS = 1;
/** Cities weighed as targets, nearest first. */
const MAX_TARGETS = 3;
/** Going round an enemy costs at most this many turns: a unit with no other way waits for this one. */
const MAX_DETOUR_TURNS = 3;
/** Clearing the way counts for this many of the units behind it, who use it this turn or the next. */
const NEXT_IN_LINE = 2;

export type BattleContext = ValueContext & { readonly routing: AIOperationalRouting; readonly threats: AIThreatMap };

export interface AssaultTarget {
  readonly id: string;
  readonly position: HexCoord;
}

interface AssaultMember {
  readonly unit: Unit;
  /** Turns until it could strike the city from where it stands, on foot or through the air. */
  readonly turns: number;
}

export interface Assault {
  readonly target: AssaultTarget;
  /** Nearest first. */
  readonly members: readonly AssaultMember[];
  /** Strong enough, for what is known of the defence, to close in. */
  readonly committed: boolean;
  /** How many of the members, from the nearest on, it takes to be strong enough: all while they are not. */
  readonly takes: number;
  /** No member goes nearer than this many turns, so the force arrives together. */
  readonly pace: number;
  /** Turns until `unit` could strike the city from `hex`; `Infinity` off the known way. */
  turnsFrom(unit: Unit, hex: HexCoord): number;
  /** What killing the enemies on a tile is worth to the force, in PTE: the turns they cost those who must go round. */
  readonly openings: ReadonlyMap<string, number>;
  /** Movement points of the way left from `hex`. */
  wayFrom(unit: Unit, hex: HexCoord): number;
}

type Approach = Pick<Assault, 'turnsFrom' | 'wayFrom'>;

/** The fields of one city, one for each kind of walker in the force, worked out when first asked for. */
function approachTo(ground: ApproachGround, city: HexCoord): Approach {
  const fields = new Map<string, ApproachField>();
  const fieldFor = (unit: Unit): ApproachField => {
    const walker = walkerOf(unit);
    const kind = `${walker.range}/${walker.points}`;
    let field = fields.get(kind);
    if (!field) fields.set(kind, field = approachField(ground, city, walker));
    return field;
  };
  return {
    turnsFrom: (unit, hex) => turnsToStrike(fieldFor(unit), hex),
    wayFrom: (unit, hex) => fieldFor(unit).left.get(hexKey(hex)) ?? Infinity,
  };
}

/** The first tile on the way of `unit` that an enemy holds. */
function heldWay(map: GameState['map'], approach: Approach, unit: Unit, held: ReadonlySet<string>): string | undefined {
  let hex = unit.position;
  for (let left = approach.wayFrom(unit, hex); left > 0 && Number.isFinite(left);) {
    const next = mapNeighbors(map, hex)
      .map(tile => ({ tile, key: hexKey(tile), way: approach.wayFrom(unit, tile) }))
      .sort((one, other) => one.way - other.way || one.key.localeCompare(other.key)).at(0);
    if (!next || next.way >= left) return undefined;
    if (held.has(next.key)) return next.key;
    hex = next.tile;
    left = next.way;
  }
  return undefined;
}

function openingsFor(ground: ApproachGround, city: HexCoord, approach: Approach, members: readonly AssaultMember[], foes: readonly Unit[]): Map<string, number> {
  const openings = new Map<string, number>();
  const waiting = new Map<string, number>();
  const held = new Set(foes.map(foe => hexKey(foe.position)));
  held.delete(hexKey(city));
  if (held.size === 0) return openings;
  let round: Approach | undefined;
  // The way once whoever holds a tile is dead: past where it stood, with nobody there to stop beside.
  const cleared = new Map<string, Approach>();
  for (const { unit } of members) {
    const tile = heldWay(ground.map, approach, unit, held);
    if (!tile || (waiting.get(tile) ?? 0) >= NEXT_IN_LINE) continue;
    round ??= approachTo({ ...ground, blocked: new Set([...ground.blocked, ...held]) }, city);
    let clear = cleared.get(tile);
    if (!clear) {
      const others = foes.filter(foe => hexKey(foe.position) !== tile);
      cleared.set(tile, clear = approachTo({ ...ground, watched: watchedBy(ground.map, others) }, city));
    }
    const lost = Math.min(MAX_DETOUR_TURNS, round.turnsFrom(unit, unit.position) - clear.turnsFrom(unit, unit.position));
    if (lost <= 0) continue;
    waiting.set(tile, (waiting.get(tile) ?? 0) + 1);
    openings.set(tile, (openings.get(tile) ?? 0) + PTE.advance * lost);
  }
  return openings;
}

/** How long the whole force needs to get there: those that cannot count as three turns late. */
function arrival(members: readonly AssaultMember[], size: number): number {
  const mean = members.reduce((sum, member) => sum + member.turns, 0) / members.length;
  return mean + STRAGGLER_TURNS * (size - members.length);
}

/** The tiles where a soldier must stop, beside one of `foes`. */
function watchedBy(map: GameState['map'], foes: readonly Unit[]): Set<string> {
  return new Set(foes
    .filter(foe => (UNIT_DEFINITIONS[foe.type].domain ?? 'land') === 'land' && isZocEligibleCombatUnit(foe))
    .flatMap(({ position }) => mapNeighbors(map, position).map(hexKey)));
}

/** The ground as `soldier` and the rest of its army may cross it, past the `foes` it knows of. */
export function groundFor({ state, actorId, routing }: BattleContext, soldier: Unit, foes: readonly Unit[]): ApproachGround {
  const map = getKnownPathMap(state, actorId, routing);
  return {
    map,
    owner: actorId,
    completedTechs: state.civilizations[actorId]?.techState.completed ?? [],
    blocked: knownStructureBlockedHexKeys(state, soldier, routing),
    denied: getDeniedTerritoryOwners(state, soldier),
    watched: watchedBy(map, foes),
  };
}

/** The enemy city `force` can be at soonest, and how it should go there; `null` when it can reach none. */
export function planAssault(
  context: BattleContext,
  ground: ApproachGround,
  force: readonly Unit[],
  targets: readonly AssaultTarget[],
  foes: readonly Unit[],
): Assault | null {
  const { state } = context;
  if (force.length === 0 || targets.length === 0) return null;
  const march = (city: HexCoord) => force.reduce((sum, unit) => sum + mapDistance(state.map, unit.position, city), 0);
  const drops = new Map(force.map(({ id }) => [id, [...getParadropTargets(state, id), ...getAirAssaultTargets(state, id)]]));
  const [best] = targets
    .map(target => ({ target, march: march(target.position) }))
    // straight-line: which few cities to search the ground to; the turns to each decide between them
    .sort((left, right) => left.march - right.march || left.target.id.localeCompare(right.target.id))
    // shortlist-cut: a force that can walk to none of its three nearest enemy cities crosses by sea or follows its plan
    .slice(0, MAX_TARGETS)
    .flatMap(({ target, march: straight }) => {
      const approach = approachTo(ground, target.position);
      const members = force
        .map(unit => ({
          unit, turns: Math.min(approach.turnsFrom(unit, unit.position), ...(drops.get(unit.id) ?? []).map(hex => 1 + approach.turnsFrom(unit, hex))),
        }))
        .filter(member => Number.isFinite(member.turns))
        .sort((left, right) => left.turns - right.turns || left.unit.id.localeCompare(right.unit.id));
      if (members.length === 0) return [];
      return [{ target, approach, members, arrival: arrival(members, force.length), straight }];
    })
    .sort((left, right) => left.arrival - right.arrival || left.straight - right.straight || left.target.id.localeCompare(right.target.id));
  if (!best) return null;
  const { target, approach, members } = best;
  const defence = foes.filter(foe => mapDistance(state.map, foe.position, target.position) <= DEFENCE_RADIUS);
  return {
    target, members, ...approach, ...paceOf(context, members, defence),
    openings: openingsFor(ground, target.position, approach, members, foes),
  };
}

/** Whether a force with these odds should go in: it kills the defence before that is relieved, and before it dies. */
export function outlasts(context: ValueContext, { killTurns, deathTurns }: BattleOdds, margin = COMMIT_ODDS): boolean {
  const { modulation } = valuationOf(context);
  return killTurns <= MAX_FIGHT_TURNS && deathTurns >= margin * killTurns * modulation.caution / modulation.aggression;
}

/** When the force closes in: once enough of it to outlast the defence can arrive together. */
function paceOf(
  context: BattleContext,
  members: readonly AssaultMember[],
  defence: readonly Unit[],
): Pick<Assault, 'committed' | 'pace' | 'takes'> {
  const engaged = members.filter(member => member.turns <= 1).length >= 2;
  const odds = battleOdds(context.state, context.actorId, members.map(member => member.unit), defence);
  const enough = members.findIndex((member, index) => {
    const together = odds[index];
    // Whoever arrives in the same turn is in the same fight.
    const lastOfTurn = members[index + 1]?.turns !== member.turns;
    return (index > 0 || members.length === 1) && lastOfTurn && together !== undefined
      && outlasts(context, together, engaged ? PRESS_ODDS : COMMIT_ODDS);
  });
  const latest = members[enough];
  if (latest) return { committed: true, pace: Math.max(0, latest.turns - 1), takes: enough + 1 };
  const middle = members[Math.floor(members.length / 2)]?.turns ?? 0;
  const last = Math.max(...members.map(member => member.turns).filter(turns => turns <= middle + STRAGGLER_TURNS));
  return { committed: false, pace: Math.max(STANDOFF_TURNS, last - 1), takes: members.length };
}

/** What it costs the assault, in PTE, that `unit` ends its turn on `hex` and not on the best tile it could reach. */
export type Delay = (unit: Unit, hex: HexCoord) => number;

export function assaultDelay(context: BattleContext, assault: Assault | null): Delay {
  if (!assault) return () => 0;
  const members = new Set(assault.members.map(member => member.unit.id));
  const quickest = new Map<string, number>();
  const turnsAt = (unit: Unit, hex: HexCoord) => Math.max(assault.pace, assault.turnsFrom(unit, hex));
  return (unit, hex) => {
    if (!members.has(unit.id)) return 0;
    let best = quickest.get(unit.id);
    if (best === undefined) {
      const standing = entryOf(context.state.units, unit.id) ?? unit;
      const { reachable } = getKnownMoves(context.state, standing, context.routing);
      best = Math.min(...[standing.position, ...reachable].map(tile => turnsAt(unit, tile)));
      quickest.set(unit.id, best);
    }
    const turns = turnsAt(unit, hex);
    return Number.isFinite(turns) && Number.isFinite(best) ? PTE.advance * Math.max(0, turns - best) : 0;
  };
}

/**
 * How `unit` serves the assault best this turn: near the city, no nearer than the force, and out of harm's way. `null`
 * when that is where it stands.
 */
function bestMove(
  context: BattleContext, assault: Assault, { unit, turns: waiting }: AssaultMember,
): { readonly action: AITacticalAction; readonly why: AIDecisionWhy } | null {
  const { state } = context;
  // The pace holds a unit back but never sends it back.
  const pace = Math.min(assault.pace, waiting);
  const mates = assault.members.flatMap(member => {
    const mate = member.unit.id === unit.id ? undefined : entryOf(state.units, member.unit.id);
    return mate ? [mate.position] : [];
  });
  const termsAt = (hex: HexCoord, turns: number, cost: number): AITerms => {
    const company = mates.filter(mate => mapDistance(state.map, mate, hex) <= SUPPORT_RADIUS).length;
    const way = assault.wayFrom(unit, hex);
    return {
      'comrades beside it': PTE.company * Math.min(2, company),
      'turns from the assault': -PTE.advance * Math.max(turns, assault.pace),
      'running ahead of the force': -PTE.aheadOfForce * Math.max(0, pace - turns),
      'the way left': Number.isFinite(way) ? -PTE.approachPoint * way : 0,
      'danger there': -exposureAt(context, unit, hex),
      'the move itself': -cost,
    };
  };
  const staying = termsAt(unit.position, waiting, 0);
  let best: { action: AITacticalAction | null; terms: AITerms; worth: number } = { action: null, terms: staying, worth: sumOf(staying) };
  const steps = getKnownMoves(state, unit, context.routing).reachable
    .map(hex => ({ hex, action: { kind: 'move' as const, unitId: unit.id, destination: hex }, cost: PTE.stir }));
  for (const { hex, action, cost } of [...steps, ...airLandings(context, unit)]) {
    const turns = assault.turnsFrom(unit, hex);
    if (!Number.isFinite(turns)) continue;
    const terms = termsAt(hex, turns, cost);
    const worth = sumOf(terms);
    if (worth > best.worth) best = { action, terms, worth };
  }
  return best.action && { action: best.action, why: because(gainOver(best.terms, staying)) };
}

/**
 * Every member that can still move goes where the assault wants it. Those that fight hand to hand go first: archers and
 * guns then stop behind them, where an enemy must get past somebody to reach them.
 */
export function marchAssault(contextFor: (state: GameState) => BattleContext, turn: TurnUnderway, assault: Assault): void {
  const send = (member: AssaultMember): void => {
    const best = bestMove(contextFor(turn.state), assault, member);
    // Somebody out of sight may stand where it would go. That tile is shut now, and it goes elsewhere.
    if (best && !turn.order(best.action, best.why) && best.action.kind === 'move') send(member);
  };
  const reach = ({ unit }: AssaultMember) => getUnitAttackProfile(unit.type).range;
  const order = [...assault.members].reverse().sort((left, right) => reach(left) - reach(right));
  for (const { unit: { id }, turns } of order) {
    turn.claim(id);
    const unit = entryOf(turn.state.units, id);
    if (!unit || !Number.isFinite(unit.health) || unit.health <= 0 || unit.hasActed || unit.movementPointsLeft <= 0) continue;
    send({ unit, turns });
  }
}
