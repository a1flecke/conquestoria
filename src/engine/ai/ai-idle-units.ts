import { applyAutoExploreOrder } from '@/systems/auto-explore-system';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { executeUnitMove } from '@/systems/unit-movement-system';
import { withUnit } from '@/domain/civs';
import {
  chooseNavalReconnaissanceOrder,
  computeAdministrativeExploreLeash,
  getIdleExplorerUnitIds,
} from './ai-exploration';
import { restWoundedIdleUnits } from './ai-idle-rest';
import {
  createJourneysHome,
  startPathfinderJourneys,
  startRecoveryJourneys,
  stationHomeGuards,
} from './ai-standing-journeys';
import { chooseIdleDepletedShipReturn } from './ai-tactics';
import { ownCiv, type AITurn, type GameState } from './ai-turn-agenda';

/** Work for whoever is left: home guards, ships and wounded on their way home, scouts, resting, exploring. */
export function employIdleUnits(state: GameState, { civId, bus, prepared, units }: AITurn): GameState {
  let next = state;
  const civ = ownCiv(next, civId);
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
  const plannedUnitIds = units.heldBy('plan', 'recovery', 'upgrade');
  const homeGuard = stationHomeGuards(next, civId, plannedUnitIds, units.heldBy('army'));
  next = homeGuard.state;
  const homeGuardUnitIds = homeGuard.guardUnitIds;

  // #1866: a ship that ran out of endurance with no plan to steer it home sails home here (`rankWithdrawals` only
  // reaches ships a plan owns). One late-era submarine otherwise sat one hex outside port range for 140 rounds.
  const homewardShipIds = new Set<string>();
  for (const unitId of civ.units) {
    if (units.isHeldBy(unitId, 'plan', 'army')) continue;
    const homeward = chooseIdleDepletedShipReturn(next, unitId);
    if (homeward?.kind !== 'withdraw') continue;
    const move = executeUnitMove(next, unitId, homeward.destination, { actor: 'ai', civId, bus });
    if (!move.ok) continue;
    next = move.state;
    homewardShipIds.add(unitId);
  }
  // #1934: and a wounded land unit no plan owns walks home when it cannot heal where it stands.
  next = startRecoveryJourneys(next, civId, new Set(prepared.assignments.recoveryUnitIds)).state;

  const pathfinders = startPathfinderJourneys(next, civId, prepared.pathfinderJourneys ?? [], units.heldBy('plan'), bus);
  next = pathfinders.state;
  const journeyingPathfinderIds = pathfinders.journeyingUnitIds;

  // #1934: a badly wounded unit no plan owns rests instead of exploring (or walking on as an explorer).
  next = restWoundedIdleUnits(next, civId, new Set([
    ...plannedUnitIds, ...homeGuardUnitIds,
    ...homewardShipIds, ...journeyingPathfinderIds,
  ])).state;
  const idleExplorerIds = getIdleExplorerUnitIds(civ, next.units, prepared)
    .filter(unitId => !homeGuardUnitIds.has(unitId) && !homewardShipIds.has(unitId) && !journeyingPathfinderIds.has(unitId)
      && !units.isHeldBy(unitId, 'army'));
  const reconnaissance = prepared.seekNavalReconnaissance && civ.diplomacy.atWarWith.length === 0
    ? chooseNavalReconnaissanceOrder(next, idleExplorerIds)
    : null;
  if (reconnaissance) {
    const move = executeUnitMove(next, reconnaissance.unitId, reconnaissance.to, { actor: 'ai', civId, bus });
    if (move.ok) next = move.state;
  }
  const sendHome = createJourneysHome(civId);
  for (const unitId of idleExplorerIds) {
    const current = next.units[unitId];
    // Administrative exploration supports nearby settlement sites. Naval reconnaissance
    // has its own availability rules and never puts a warship on the standing land order.
    if (!current || current.hasActed || UNIT_DEFINITIONS[current.type].domain === 'naval') continue;
    next = withUnit(next, {
      ...current,
      automation: { mode: 'auto-explore', startedTurn: next.turn, lastTargets: [] },
    });
    const explored = applyAutoExploreOrder(next, unitId, { bus, leash: computeAdministrativeExploreLeash(next, unitId) ?? undefined });
    if (explored) next = explored.state;
    if (explored?.ok === false && explored.reason === 'no-target') next = sendHome(next, unitId);
  }
  return next;
}
