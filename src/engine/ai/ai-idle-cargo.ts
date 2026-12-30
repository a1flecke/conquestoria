import type { EventBus } from '@/kernel/event-bus';
import { hexKey } from '@/kernel/hex-utils';
import { BEAST_OWNER, classifyOwner, isAlwaysHostilePair } from '@/kernel/owner-kind';
import { getTransportCargo, getUnloadDestinations } from '@/systems/transport-system';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { dispatchEngineDisembark, dispatchEngineMove } from '@/engine/commands';
import { chooseSaferAnchorage } from './ai-hostility';
import { ownCiv, type AITurn, type GameState, type Unit } from './ai-turn-agenda';

function addAlwaysHostileOwners(
  state: GameState,
  civId: string,
  owners: Set<string>,
  includeBeasts: boolean,
): void {
  for (const unit of Object.values(state.units)) {
    if (!includeBeasts && classifyOwner(unit.owner) === 'beast') continue;
    if (isAlwaysHostilePair(civId, unit.owner)) owners.add(unit.owner);
  }
}

/**
 * #1693: puts ashore the cargo of a transport that no plan owns, preferring the civ's own land, then unclaimed
 * land. An unowned transport has nobody to sail it, so anything aboard is otherwise out of play for good. Cargo
 * a plan has claimed stays aboard (the plan is moving it), and `getUnloadDestinations` already applies every
 * unload rule (terrain, occupancy, borders), so this adds no legality of its own.
 */
function releaseUnplannedCargo(
  state: GameState,
  civId: string,
  transportId: string,
  heldUnitIds: ReadonlySet<string>,
  bus: EventBus,
): GameState {
  let next = state;
  const preference = (coord: { q: number; r: number }) => {
    const owner = next.map.tiles[hexKey(coord)]?.owner ?? null;
    return owner === civId ? 0 : owner === null ? 1 : 2;
  };
  for (const cargo of getTransportCargo(next, transportId)) {
    if (heldUnitIds.has(cargo.id)) continue;
    const destination = [...getUnloadDestinations(next, transportId, cargo.id)]
      .sort((a, b) => preference(a) - preference(b) || hexKey(a).localeCompare(hexKey(b)))[0];
    if (!destination) continue;
    const result = dispatchEngineDisembark(next, {
      actor: { kind: 'ai', civId },
      transportId,
      unitId: cargo.id,
      to: destination,
      bus,
    });
    if (result.ok) next = result.state;
  }
  return next;
}

/**
 * #1877: a transport no plan holds was left wherever it last stopped, and nothing moved it even while a pirate
 * mothership fired on it three rounds running. When a hostile it can see could strike it next turn, it withdraws
 * to a reachable tile out of that reach. A transport a plan holds is the plan's to move.
 */
function withdrawExposedTransport(state: GameState, civId: string, transportId: string, bus: EventBus): GameState {
  const transport = state.units[transportId];
  if (!transport || transport.hasActed || transport.movementPointsLeft <= 0) return state;
  const anchorage = chooseSaferAnchorage(state, civId, transport);
  if (!anchorage) return state;
  const movement = dispatchEngineMove(state, { actor: { kind: 'ai', civId }, unitId: transportId, to: anchorage, bus });
  return movement.ok ? movement.state : state;
}

/**
 * Cargo handling is administrative rather than a competing strategic chase path: put cargo ashore onto hostile land
 * the transport already touches, and release cargo no plan owns (#1693). It never loads.
 */
export function unloadIdleTransports(state: GameState, { civId, bus, units }: AITurn): GameState {
  let next = state;
  const civ = ownCiv(next, civId);
  const transportHostileOwners = new Set<string>([
    'barbarian',
    ...(next.settings.aiContestsBeasts === true ? [BEAST_OWNER] : []),
    ...civ.diplomacy.atWarWith,
  ]);
  addAlwaysHostileOwners(
    next,
    civId,
    transportHostileOwners,
    next.settings.aiContestsBeasts === true,
  );
  for (const [otherCivId, otherCiv] of Object.entries(next.civilizations)) {
    if (otherCivId !== civId && !otherCiv.isEliminated && otherCiv.diplomacy.atWarWith.includes(civId)) {
      transportHostileOwners.add(otherCivId);
    }
  }
  for (const [minorCivId, minor] of Object.entries(next.minorCivs)) {
    if (!minor.isDestroyed && minor.diplomacy.atWarWith.includes(civId)) {
      transportHostileOwners.add(minorCivId);
    }
  }
  const idleTransports = civ.units
    .map(id => next.units[id])
    .filter((unit): unit is Unit =>
      !!unit
      && Number.isFinite(unit.health)
      && unit.health > 0
      && UNIT_DEFINITIONS[unit.type].domain === 'naval'
      && UNIT_DEFINITIONS[unit.type].cargoCapacity !== undefined);
  for (const transport of idleTransports) {
    // Planned transports keep their cargo for tactical landing and embarked assaults (#1901).
    if (units.claim([transport.id], 'transport').length === 0) continue;
    let unloaded = false;
    for (const cargo of getTransportCargo(next, transport.id)) {
      const current = next.units[cargo.id];
      if (!current || !Number.isFinite(current.health) || current.health <= 0 || units.holderOf(current.id) === 'resettlement' || current.hasActed || current.movementPointsLeft <= 0) continue;
      const destination = getUnloadDestinations(next, transport.id, current.id)
        .find(coord => {
          const owner = next.map.tiles[hexKey(coord)]?.owner;
          return owner !== null && owner !== undefined && transportHostileOwners.has(owner);
        });
      if (!destination) continue;
      const result = dispatchEngineDisembark(next, {
        actor: { kind: 'ai', civId },
        transportId: transport.id,
        unitId: current.id,
        to: destination,
        bus,
      });
      if (result.ok) {
        next = result.state;
        units.claim([current.id], 'transport');
        unloaded = true;
      }
    }
    if (unloaded) continue;
    // #1693: this loop used to also LOAD every idle land unit (workers, expeditions, settlers,
    // missionaries) onto any idle transport. Nothing here ever sails a transport, and cargo is only
    // unloaded onto hostile land, so at peace that cargo stayed aboard forever. Embarked units cannot
    // be assigned to a plan, so the plan that wanted them kept ordering more, which were loaded in
    // turn: one late-era AI ended with 144 expeditions, 92 transports and 75 workers idle in port.
    // Loading is the purposeful amphibious plan's job (`ai-tactics` 'load'); here the only
    // administrative duty left is to put ashore cargo that no plan owns.
    const aboard = next;
    next = releaseUnplannedCargo(next, civId, transport.id, units.heldBy('plan', 'army', 'resettlement'), bus);
    units.claim(getTransportCargo(aboard, transport.id).map(({ id }) => id).filter(id => next.units[id]?.transportId === undefined), 'transport');
    next = withdrawExposedTransport(next, civId, transport.id, bus);
  }
  return next;
}
