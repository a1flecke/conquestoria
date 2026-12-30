import { requireIndex } from '@/kernel/record-entry';
/**
 * #1934: a wounded unit that no plan owns rests while it is badly hurt.
 *
 * Only the tactical planner offered `rest`, and it sees only the units a plan has taken. A unit outside every plan,
 * guard post and journey (an idle defender, an explorer) was sent exploring however wounded it was, and a unit that
 * moves heals nothing outside its own territory. Resting heals it `HEAL_RESTING` a round wherever its supply allows
 * recovery. Once it is back to `IDLE_REST_BELOW_HEALTH` the ordinary idle loop sends it exploring again, so the rule
 * keeps no state of its own.
 *
 * Reads only the civ's own units and cities: nothing here can see through fog.
 */
import { entryOf } from '@/kernel/record-entry';
import type { HexCoord } from '@/kernel/hex';
import { hexKey } from '@/kernel/hex-utils';
import { getRestAvailability, hasAICombatRole, restUnit } from '@/domain/units';
import { dispatchEngineUnitAction } from '@/engine/commands';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { getMajorCiv } from '@/domain/civs';
import type { GameState } from './ai-turn-agenda';

type Unit = Parameters<typeof restUnit>[0];

/** Below this a unit with no orders rests; at it or above, it keeps exploring. */
export const IDLE_REST_BELOW_HEALTH = 50;

export interface IdleRestWorld {
  civilizations: Readonly<Record<string, { units: readonly string[] }>>;
  cities: Readonly<Record<string, { owner: string; position: HexCoord }>>;
  units: Readonly<Record<string, Pick<Unit,
    'type' | 'owner' | 'position' | 'health' | 'hasActed' | 'landSupply' | 'automation' | 'airBase' | 'transportId'>>>;
}

/**
 * The civ's land units that should rest this round, in roster order. `unavailableUnitIds` is every unit a plan, a
 * recovery, an upgrade route, a guard post or a journey already owns.
 */
export function planIdleRests(world: IdleRestWorld, civId: string, unavailableUnitIds: ReadonlySet<string>): string[] {
  const ownCityKeys = new Set(Object.values(world.cities)
    .filter(city => city.owner === civId)
    .map(city => hexKey(city.position)));
  return (getMajorCiv(world.civilizations, civId)?.units ?? []).filter(unitId => {
    if (unavailableUnitIds.has(unitId)) return false;
    const unit = entryOf(world.units, unitId);
    if (!unit || unit.owner !== civId || unit.hasActed || unit.health >= IDLE_REST_BELOW_HEALTH) return false;
    // Combat units only, as the idle explorer loop takes: a civilian's own system (workers, routes, settling) owns its turn.
    const definition = UNIT_DEFINITIONS[unit.type];
    if (definition.strength <= 0 || (definition.domain ?? 'land') !== 'land' || unit.airBase || unit.transportId) return false;
    // A journey walks the unit somewhere on purpose (home to its guard post, or out to find a rival); only the
    // explorer's wandering gives way to a rest.
    if (unit.automation && unit.automation.mode !== 'auto-explore') return false;
    // A friendly city heals more than a rest, and supply that denies recovery makes the rest heal nothing.
    if (ownCityKeys.has(hexKey(unit.position))) return false;
    return getRestAvailability(unit.landSupply).canRest;
  });
}

export function restWoundedIdleUnits<S extends IdleRestWorld & { units: Readonly<Record<string, Unit>> }>(
  state: S,
  civId: string,
  unavailableUnitIds: ReadonlySet<string>,
): { state: S; restedUnitIds: ReadonlySet<string> } {
  const restedUnitIds = new Set(planIdleRests(state, civId, unavailableUnitIds));
  if (restedUnitIds.size === 0) return { state, restedUnitIds };
  const units = { ...state.units };
  for (const unitId of restedUnitIds) {
    // The explorer stops here to heal: its standing order would walk it on next round.
    const { automation: _stopped, ...unit } = requireIndex(units, unitId);
    units[unitId] = restUnit(unit);
  }
  return { state: { ...state, units }, restedUnitIds };
}

/**
 * Fortifies every idle land combat unit standing in one of the civ's own cities: a fortified defender fights
 * at +25%, and the AI never fortified, not even the home guard it stations. Runs at the end of the AI's turn,
 * after its plans have moved, so it only touches a unit that has neither moved nor acted this turn and was
 * not going to; moving again clears the fortification.
 */
export function fortifyIdleAIGarrisons(state: GameState, civId: string): GameState {
  const civ = state.civilizations[civId];
  if (!civ || civ.isHuman) return state;
  const cityTiles = new Set(civ.cities
    .map(cityId => state.cities[cityId])
    .filter(city => city?.owner === civId)
    .map(city => hexKey(city!.position)));
  let next = state;
  for (const unitId of [...civ.units].sort()) {
    const unit = next.units[unitId];
    if (!unit || unit.owner !== civId || unit.isFortified || unit.hasMoved || unit.hasActed || unit.transportId) continue;
    if (!cityTiles.has(hexKey(unit.position)) || !hasAICombatRole(unit.type)) continue;
    if ((UNIT_DEFINITIONS[unit.type].domain ?? 'land') !== 'land') continue;
    const fortified = dispatchEngineUnitAction(next, {
      actor: { kind: 'ai', civId },
      action: { kind: 'fortify', unitId, fortified: true },
    });
    if (fortified.ok) next = fortified.state;
  }
  return next;
}
