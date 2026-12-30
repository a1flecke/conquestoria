import { applyAutoExploreOrder } from '@/domain/units';
import { publish } from '@/kernel/event-bus';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { dispatchEngineMove, engineMovementCommandPort } from '@/engine/commands';
import { withUnit } from '@/domain/civs';
import {
  chooseNavalReconnaissanceOrder,
  computeAdministrativeExploreLeash,
  getIdleExplorerUnitIds,
} from './ai-exploration';
import { restWoundedIdleUnits } from './ai-idle-rest';
import {
  createJourneysHome,
  postScouts,
  startPathfinderJourneys,
  startRecoveryJourneys,
  stationHomeGuards,
} from './ai-standing-journeys';
import { chooseIdleDepletedShipReturn } from './ai-tactics';
import { ownCiv, type AITurn, type GameState, type UnitHolder } from './ai-turn-agenda';

/** Work for whoever is left: home guards, ships and wounded on their way home, scouts, resting, exploring. */
export function employIdleUnits(state: GameState, { civId, bus, prepared, units }: AITurn): GameState {
  let next = state;
  const civ = ownCiv(next, civId);
  const isFree = (unitId: string, ...orHeldAs: UnitHolder[]): boolean => {
    const holder = units.holderOf(unitId);
    return holder === undefined || orHeldAs.includes(holder);
  };
  // #1064 (design section 2.5): passive knowledge never reaches MIN_CITY_CENTER_DISTANCE
  // (city vision is a fixed radius 2; culture-matured territory caps at radius 3), so an
  // isolated civ's expand-site belief layer can never discover a legal site without SOME
  // unit actively exploring. Administrative for the same reason as every loop above: no
  // AIStrategicPlan claims a genuinely idle combat unit, so it never reaches
  // processMajorCivStrategicTurn's tactical dispatch. Reuses the exact player-facing
  // auto-explore mechanism. Placed LAST among the administrative loops: a unit is only
  // offered to exploration once every other administrative system has had first refusal.
  //
  // getIdleExplorerUnitIds already excludes a unit already in auto-explore mode -- once
  // set here, turn-manager.ts's per-civ turn-start loop (the same mechanism the player's
  // own auto-explore button drives) re-issues the move every subsequent round on its own.
  // This loop only INITIATES exploration; it must never re-apply an order to a unit
  // already exploring, or that unit gets moved twice in the same round.
  const army = units.heldBy('army');
  const homeGuard = stationHomeGuards(next, civId, new Set([...units.held()].filter(id => !army.has(id))), army);
  next = homeGuard.state;
  units.claim(homeGuard.guardUnitIds, 'home-guard');

  // #2570: until it has found a city of its enemy's, a scout does more for the war by looking for one.
  const enemyFound = prepared.perception.knownCities.some(({ owner, position }) => position && civ.diplomacy.atWarWith.includes(owner));
  if (enemyFound) {
    const watch = postScouts(next, civId, units.held(), bus);
    next = watch.state;
    units.claim(watch.watchingUnitIds, 'home-guard');
  }

  // #1866: a ship that ran out of endurance with no plan to steer it home sails home here (`rankWithdrawals` only
  // reaches ships a plan owns). One late-era submarine otherwise sat one hex outside port range for 140 rounds.
  for (const unitId of civ.units) {
    if (!isFree(unitId, 'transport')) continue;
    const homeward = chooseIdleDepletedShipReturn(next, unitId);
    if (homeward?.kind !== 'withdraw') continue;
    const move = dispatchEngineMove(next, { actor: { kind: 'ai', civId }, unitId, to: homeward.destination, bus });
    if (!move.ok) continue;
    next = move.state;
    units.claim([unitId], 'homeward');
  }
  // #1934: and a wounded land unit no plan owns walks home when it cannot heal where it stands.
  next = startRecoveryJourneys(next, civId, units.heldBy('recovery')).state;

  const pathfinders = startPathfinderJourneys(next, civId, prepared.pathfinderJourneys ?? [], units.held(), bus);
  next = pathfinders.state;
  units.claim(pathfinders.journeyingUnitIds, 'pathfinder');

  // #1934: a badly wounded unit no plan owns rests instead of exploring (or walking on as an explorer).
  const rested = restWoundedIdleUnits(next, civId, new Set([...units.held()].filter(id => !army.has(id))));
  next = rested.state;
  units.claim(rested.restedUnitIds, 'resting');
  const idleExplorerIds = getIdleExplorerUnitIds(civ, next.units, prepared)
    .filter(unitId => isFree(unitId, 'transport'));
  const reconnaissance = prepared.seekNavalReconnaissance && civ.diplomacy.atWarWith.length === 0
    ? chooseNavalReconnaissanceOrder(next, idleExplorerIds)
    : null;
  if (reconnaissance) {
    const move = dispatchEngineMove(next, { actor: { kind: 'ai', civId }, unitId: reconnaissance.unitId, to: reconnaissance.to, bus });
    if (move.ok) {
      next = move.state;
      units.claim([reconnaissance.unitId], 'explorer');
    }
  }
  const sendHome = createJourneysHome(civId);
  for (const unitId of idleExplorerIds) {
    const current = next.units[unitId];
    // Administrative exploration supports nearby settlement sites. Naval reconnaissance
    // has its own availability rules and never puts a warship on the standing land order.
    if (!current || current.hasActed || UNIT_DEFINITIONS[current.type].domain === 'naval') continue;
    units.claim([unitId], 'explorer');
    next = withUnit(next, {
      ...current,
      automation: { mode: 'auto-explore', startedTurn: next.turn, lastTargets: [] },
    });
    const explored = applyAutoExploreOrder(next, unitId, {
      leash: computeAdministrativeExploreLeash(next, unitId) ?? undefined,
      movementPort: engineMovementCommandPort,
    });
    if (explored) {
      if (explored.ok) publish(bus, explored.events);
      next = explored.state;
    }
    if (explored?.ok === false && explored.reason === 'no-target') next = sendHome(next, unitId);
  }
  return next;
}
