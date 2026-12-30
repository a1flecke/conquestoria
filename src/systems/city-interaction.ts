import type { City, GameState, Unit } from '@/core/types';
import { canUnitAttackTarget } from '@/systems/attack-targeting';
import { canStepIntoCity, canUnitOccupyCity } from '@/systems/city-capture-system';
import { canSpendUnitAction } from '@/systems/unit-order-state';
import { isBasedAirUnit } from '@/systems/air-base-state';
import { canUnitBombardCity, previewUnitCityBombardment } from '@/systems/city-bombardment-system';
import { CITY_BOMBARDMENT_CAP_SPENT_MESSAGE } from '@/systems/city-siege-system';
import {
  calculateCityAssaultStrengths,
  getCityIntrinsicStrength,
  getCityOwnerBonus,
  getFailedAssaultHpLossRange,
  MINOR_CIV_SIEGE_OWNER,
} from '@/systems/city-siege-system';
import { mapDistance, hexKey } from '@/kernel/hex-utils';
import { isHostileOwnerTo, requireMajorCiv } from '@/domain/civs';
import { describeCitySiegeRole, UNIT_DEFINITIONS } from '@/domain/roster';

/**
 * #966: the single source of truth for "what can this unit do to this city".
 *
 * Before this existed, a tap on a city tile could reach two different routes -- the
 * attack-target path (`executeAttack`) or the assault path
 * (`resolveSelectedUnitTapIntent` -> `beginPlayerCityAssault`) -- depending on whether the
 * city happened to land in `movementRange` or `attackRange`. Those two disagreed per unit
 * type: a Frigate saw the city in `attackRange` but not `movementRange` and its tap
 * produced a `move` the executor then rejected, while an Archer saw the reverse. That
 * divergence is the same defect class that produced #965 and #966, so highlights, the tap
 * preview, the executor and the AI all consult this one function instead.
 *
 * Denials are first-class: an action that is *nearly* legal comes back in `denied` with
 * player-facing copy, so the UI can never silently omit an option or burn a unit's turn on
 * a no-op.
 */
export type CityAction =
  | { kind: 'attack-defender'; defenderId: string; label: string }
  | { kind: 'bombard'; hpLoss: number; counterFire: number; siegeRole?: string; label: string }
  | {
      kind: 'capture';
      /** #2341: what a failed assault would cost the attacker; absent when intact walls fire first instead. */
      failureHpLoss?: { min: number; max: number };
      winProbability: number;
      /** The attacker's side of the same roll, so the preview needs no second computation. */
      attackerStrength: number;
      /** Intrinsic defense ignoring damage -- what the city is worth at full HP. */
      defenseBefore: number;
      /** Defense the assault actually fights through, i.e. HP-scaled (#966). */
      defenseAfter: number;
      label: string;
    };

export interface CityInteraction {
  available: CityAction[];
  denied: { kind: CityAction['kind']; reason: string }[];
}

/**
 * A minor civ (city-state) has no `Civilization` record and therefore no `techState`, so
 * `?? []` is what makes a city-state resolvable at all rather than a silent no-op.
 */
function getCityDefenderTechs(state: GameState, city: City, viewerId?: string): readonly string[] {
  if (viewerId !== undefined && city.owner !== viewerId) return [];
  return state.civilizations[city.owner]?.techState.completed ?? [];
}

export interface CityInteractionOptions {
  /**
   * Amphibious-assault multiplier, applied exactly as `calculateCityAssaultStrengths`
   * already applies it. Threaded through here rather than computed by the preview so the
   * odds the player is shown and the odds this resolver reports never diverge.
   */
  attackerMultiplier?: number;
  /**
   * #2464 (M2.4): when set, redacts hidden enemy technologies and concealed defenders for
   * viewer-facing previews so enemy private research never leaks through preview numbers.
   */
  viewerId?: string;
}

export function resolveCityInteraction(
  state: GameState,
  unit: Unit,
  city: City,
  options: CityInteractionOptions = {},
): CityInteraction {
  const available: CityAction[] = [];
  const denied: { kind: CityAction['kind']; reason: string }[] = [];

  // Visibility is keyed to the ACTING unit's owner, never state.currentPlayer, so hot-seat
  // seats and the AI all get their own fog-correct answer from the same call.
  const legality = canUnitAttackTarget(state, unit, city.position, { viewerId: unit.owner });
  if (legality.ok && legality.targetType === 'unit') {
    const defender = state.units[legality.targetUnitId];
    if (defender) {
      available.push({
        kind: 'attack-defender',
        defenderId: legality.targetUnitId,
        label: `Attack the ${UNIT_DEFINITIONS[defender.type].name}`,
      });
    }
  }

  // Bombard. Offered whether or not the city is garrisoned -- a unit deliberately spending
  // its action fires through defenders (#974) -- but never as a live button that would deal
  // zero and burn the turn.
  const bombardLegality = canUnitBombardCity(state, unit, city, { requireVisibility: true });
  if (bombardLegality.ok) {
    const preview = previewUnitCityBombardment(
      state,
      unit,
      city,
      options.viewerId !== undefined ? { viewerId: options.viewerId } : undefined,
    );
    if (preview.hpLoss > 0) {
      available.push({
        kind: 'bombard',
        hpLoss: preview.hpLoss,
        counterFire: preview.counterFire,
        siegeRole: describeCitySiegeRole(unit.type),
        label: `Attack the city — −${preview.hpLoss} HP`,
      });
    } else {
      denied.push({ kind: 'bombard', reason: bombardZeroDamageReason(preview) });
    }
  } else if (bombardLegality.reason === 'out-of-range' || bombardLegality.reason === 'no-action-points') {
    // Only surface a denial to a unit that could otherwise bombard. Telling a Warrior it
    // "cannot bombard" would be noise, not help.
    denied.push({
      kind: 'bombard',
      reason: bombardLegality.reason === 'out-of-range'
        ? 'Move closer to attack this city.'
        : 'This unit has already acted this turn.',
    });
  }

  // Gates mirror `beginMajorCityAssault`'s own order, so a `capture` we offer here is one
  // that executor will actually accept.
  const captureDenial = resolveCaptureDenial(state, unit, city);
  if (captureDenial) {
    denied.push({ kind: 'capture', reason: captureDenial });
    return { available, denied };
  }

  const techs = getCityDefenderTechs(state, city, options.viewerId);
  const strengths = calculateCityAssaultStrengths(unit, city, techs, state.map, {
    attackerMultiplier: options.attackerMultiplier,
    defenderBonus: getCityOwnerBonus(state, city),
  });
  const redactEnemy = options.viewerId !== undefined && city.owner !== options.viewerId;
  const ownerForPreview = redactEnemy
    ? MINOR_CIV_SIEGE_OWNER
    : requireMajorCiv(state.civilizations, city.owner, 'resolveCityInteraction');
  available.push({
    kind: 'capture',
    winProbability: strengths.winProbability,
    failureHpLoss: getFailedAssaultHpLossRange(city, ownerForPreview, unit, strengths.attackerStrength),
    attackerStrength: strengths.attackerStrength,
    defenseBefore: getCityIntrinsicStrength(city, techs, 'land'),
    defenseAfter: strengths.intrinsicStrength,
    label: `Capture the city — ${Math.round(strengths.winProbability * 100)}%`,
  });

  return { available, denied };
}

/**
 * Which of the three independent reasons a bombard would deal zero. Naming the actual cause
 * is the difference between a player learning a rule and a player thinking the game is
 * broken -- the original #966 complaint.
 */
function bombardZeroDamageReason(preview: ReturnType<typeof previewUnitCityBombardment>): string {
  if (preview.capRemaining <= 0) return CITY_BOMBARDMENT_CAP_SPENT_MESSAGE;
  if (preview.hasGarrison && preview.hpLossBeforeCap <= 0) return 'The garrison absorbs your bombardment.';
  return "This city's fortifications absorb your bombardment.";
}

function resolveCaptureDenial(state: GameState, unit: Unit, city: City): string | null {
  if (!canUnitOccupyCity(unit)) return 'This unit cannot capture a city.';
  if (city.owner === unit.owner) return 'This city is already yours.';
  // beginMajorCityAssault rejects a minor-civ city with 'not-major-city' -- city-states are
  // taken through executeMinorCivConquest instead. Offering capture here would be a preview
  // the executor refuses, so it is denied and the dedicated minor-civ flow keeps that job.
  if (!state.civilizations[city.owner]) return 'Use the city-state conquest action for this city.';
  if (!isHostileOwnerTo(state, unit.owner, city.owner)) return 'You are not at war with this city.';

  // Action-state gates. beginMajorCityAssault rejects both of these
  // ('already-captured-city-this-turn' / 'illegal-movement'), so omitting them here would
  // let the UI offer a capture the executor refuses -- the exact divergence this resolver
  // exists to prevent. #1807: the action-points half is canSpendUnitAction, the one gate
  // that honours an unspent Seize grant, so a granted unit is offered the capture the
  // assault executor will accept.
  if (unit.hasCapturedCityThisTurn) return 'This unit has already captured a city this turn.';
  if (!canSpendUnitAction(unit, state.turn)) return 'This unit has already acted this turn.';

  if (mapDistance(state.map, unit.position, city.position) !== 1) return 'Move next to the city to capture it.';

  // Matches beginMajorCityAssault's `city-defended` check exactly: ANY map unit standing on the
  // city tile blocks occupation, not only the owner's. A direct scan rather than
  // buildUnitOccupancy, because Phase 2 calls this per candidate tile while building
  // highlights and allocating a whole occupancy index each time would be wasteful; it skips
  // exactly what that index skips (cargo aboard a ship, aircraft based at the city), which are
  // not map units. Counting a based aircraft here made a city with planes at its airfield and no
  // garrison uncapturable from the preview, while the executor accepted the same assault.
  const cityKey = hexKey(city.position);
  for (const occupant of Object.values(state.units)) {
    if (occupant.transportId || isBasedAirUnit(occupant)) continue;
    if (typeof occupant.health === 'number' && (!Number.isFinite(occupant.health) || occupant.health <= 0)) continue;
    if (occupant.id !== unit.id && hexKey(occupant.position) === cityKey) {
      return 'Defeat the defenders first.';
    }
  }
  if (!canStepIntoCity(state, unit, city)) return 'Not enough movement left to enter the city this turn.';
  return null;
}
