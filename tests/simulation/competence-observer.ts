/**
 * #2306: reads one round's competence facts off the state before it, the state after it and the events between them,
 * for Scorecard v2 (`scoreCompetence`, `scoreNpcHealth`). Plain data out; no state is kept.
 */
import type { GameState, HexCoord, Unit } from '@/core/types';
import type { EventBus, EventMap } from '@/kernel/event-bus';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { classifyOwner } from '@/kernel/owner-kind';
import { resolveBarbarianArchetype } from '@/systems/barbarian-archetype';
import { getCivilizationLiveness } from '@/domain/civs/civilization-liveness.queries';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import type { ActorKind, ActorUnitRound, CompetenceRound } from './ai-quality-scorecard';

export interface RoundEvents {
  readonly captures: Array<EventMap['city:captured']>;
  readonly combats: Array<EventMap['combat:resolved']>;
  readonly pillages: Array<EventMap['pillage:resolved']>;
}

/** Collects the event kinds the observer needs; `take` hands over a round's worth and starts the next. */
export function watchCompetenceEvents(bus: EventBus): { take: () => RoundEvents } {
  let events: RoundEvents = { captures: [], combats: [], pillages: [] };
  bus.on('city:captured', event => { events.captures.push(event); });
  bus.on('combat:resolved', event => { events.combats.push(event); });
  bus.on('pillage:resolved', event => { events.pillages.push(event); });
  return {
    take: () => {
      const taken = events;
      events = { captures: [], combats: [], pillages: [] };
      return taken;
    },
  };
}

const ACTOR_KINDS: Partial<Record<ReturnType<typeof classifyOwner>, ActorKind>> = {
  barbarian: 'barbarian', beast: 'beast', pirate: 'pirate', minor: 'city-state', rebel: 'rebel',
};

/** How close two soldiers must be to an enemy city for it to count as under siege. */
const SIEGE_DISTANCE = 2;

function homeDistance(state: GameState, unit: Unit): number | null {
  const kind = ACTOR_KINDS[classifyOwner(unit.owner)];
  const homes: HexCoord[] = kind === 'barbarian'
    ? Object.values(state.barbarianCamps).map(camp => camp.position)
    : kind === 'beast'
      ? Object.values(state.beasts?.lairs ?? {}).filter(lair => lair.unitIds?.includes(unit.id)).map(lair => lair.position)
      : kind === 'city-state'
        ? Object.values(state.cities).filter(city => city.owner === unit.owner).map(city => city.position)
        : [];
  return homes.length === 0 ? null : Math.min(...homes.map(home => mapDistance(state.map, unit.position, home)));
}

export function observeCompetenceRound(before: GameState, after: GameState, events: RoundEvents): CompetenceRound {
  const majors = Object.values(after.civilizations);
  const living = new Map(majors.map(civ => [civ.id, getCivilizationLiveness(after, civ.id).living]));
  const units = Object.values(after.units);

  const civs = majors.map(civ => {
    const rivals = majors.filter(other => other.id !== civ.id && living.get(other.id));
    const visible = (at: HexCoord): boolean => civ.visibility.tiles[hexKey(at)] === 'visible';
    const rivalInSight = rivals.some(rival =>
      units.some(unit => unit.owner === rival.id && visible(unit.position))
      || Object.values(after.cities).some(city => city.owner === rival.id && visible(city.position)));
    return {
      civId: civ.id,
      living: living.get(civ.id) ?? false,
      rivalsLiving: rivals.length > 0,
      rivalInSight,
      cities: Object.values(after.cities).filter(city => city.owner === civ.id).length,
      completedTechs: civ.techState.completed.length,
    };
  });

  const sieges = majors.flatMap(civ => Object.values(after.cities)
    .filter(city => city.owner !== civ.id && civ.diplomacy.atWarWith.includes(city.owner)
      && units.filter(unit => unit.owner === civ.id && UNIT_DEFINITIONS[unit.type].strength > 0
        && mapDistance(after.map, unit.position, city.position) <= SIEGE_DISTANCE).length >= 2)
    .map(city => ({ civId: civ.id, cityId: city.id })));

  const attackers = new Set(events.combats.map(event => event.result.attackerId));
  const burned = new Set(events.pillages.filter(event => event.pillagerOwnerId === 'rebels').map(event => hexKey(event.coord)));
  // #2312: a band with nothing left to burn or hunt holds the ground beside the city, which keeps the revolt alive.
  const pressing = (unit: Unit): boolean => burned.has(hexKey(unit.position))
    || Object.values(after.cities).some(city => mapDistance(after.map, unit.position, city.position) === 1);
  const actorUnits = Object.values(before.units).flatMap((unit): ActorUnitRound[] => {
    const kind = ACTOR_KINDS[classifyOwner(unit.owner)];
    if (!kind) return [];
    const now = after.units[unit.id];
    return [{
      id: unit.id,
      kind,
      ownerId: unit.owner,
      healthBefore: unit.health,
      healthAfter: now?.health ?? 0,
      moved: now !== undefined && hexKey(now.position) !== hexKey(unit.position),
      attacked: attackers.has(unit.id),
      ...(kind === 'rebel' && now !== undefined && pressing(now) ? { pressing: true } : {}),
      homeDistanceBefore: homeDistance(before, unit),
      homeDistanceAfter: now ? homeDistance(after, now) : null,
    }];
  });

  return {
    civs,
    sieges,
    captures: events.captures.map(event => ({ civId: event.newOwner, cityId: event.cityId })),
    attacks: events.combats
      .filter(event => classifyOwner(event.attackerOwnerId) === 'major')
      .map(event => ({ civId: event.attackerOwnerId, defenderId: event.result.defenderId, killed: !event.result.defenderSurvived })),
    actorUnits,
    cityStates: Object.values(after.minorCivs).filter(minor => !minor.isDestroyed).map(minor => {
      const city = after.cities[minor.cityId];
      return {
        id: minor.id,
        garrisoned: city !== undefined && units.some(unit => unit.owner === minor.id
          && mapDistance(after.map, unit.position, city.position) <= 1),
      };
    }),
    camps: Object.keys(after.barbarianCamps).flatMap(campId => {
      const plan = after.opponentAI?.barbarianCamps[campId];
      return plan ? [{ campId, archetype: resolveBarbarianArchetype(after, campId), objective: plan.objective }] : [];
    }),
  };
}
