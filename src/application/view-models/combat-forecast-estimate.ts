import type { HexCoord } from '@/kernel/hex';
import { canonicalMapCoord, hexKey } from '@/kernel/hex-utils';
import type { Result } from '@/kernel/result';
import { getObservedUnitForViewer, getVisibility } from '@/domain/visibility';
import { describeCitySiegeRole } from '@/domain/roster';
import {
  canAttackByProfileOnMap,
  canUnitAttackTarget,
  getEmbarkedAssaultTarget,
  getUnitAttackProfile,
} from '@/systems/attack-targeting';
import { selectDefenderForAttack } from '@/systems/combat-defense-strength';
import {
  canUnitBombardCity,
  previewUnitCityBombardment,
  type CityBombardmentPreview,
} from '@/systems/city-bombardment-system';
import { resolveCityInteraction, type CityInteraction } from '@/systems/city-interaction';
import { getAmphibiousAssaultMultiplier } from '@/systems/combat-context';
import {
  buildBattleForecastView,
  type BattleForecastRequest,
  type BattleForecastView,
} from './battle-forecast-projection';

type ForecastGameState = BattleForecastRequest['state'];

/**
 * #2464 (M2.4): narrow viewer-scoped forecast input compatible with M3 player views.
 * Pure, read-only, deterministic — never dispatches commands, mutates state, emits events,
 * or advances any live RNG stream.
 */
export interface CombatForecastViewInput {
  readonly viewerId: string;
  readonly state: ForecastGameState;
  readonly describeOwner?: (ownerId: string) => string;
}

export type CombatEstimateIntent =
  | 'auto'
  | 'attack-defender'
  | 'bombard-city'
  | 'capture-city';

export interface UnitCombatEstimate {
  readonly kind: 'unit-combat';
  readonly mode: 'melee' | 'ranged';
  readonly attackerId: string;
  readonly defenderId: string;
  readonly targetHex: Readonly<HexCoord>;
  readonly amphibiousAssault: boolean;
  readonly forecast: BattleForecastView;
}

export interface CityBombardmentEstimate {
  readonly kind: 'city-bombardment';
  readonly mode: 'ranged';
  readonly attackerId: string;
  readonly cityId: string;
  readonly targetHex: Readonly<HexCoord>;
  readonly preview: CityBombardmentPreview;
  readonly siegeRole?: string;
  readonly label: string;
}

export interface CityCaptureEstimate {
  readonly kind: 'city-capture';
  readonly mode: 'melee';
  readonly attackerId: string;
  readonly cityId: string;
  readonly targetHex: Readonly<HexCoord>;
  readonly amphibiousAssault: boolean;
  readonly winProbability: number;
  readonly attackerStrength: number;
  readonly defenseBefore: number;
  readonly defenseAfter: number;
  readonly failureHpLoss?: Readonly<{ min: number; max: number }>;
  readonly label: string;
}

export type SingleCombatEstimate =
  | UnitCombatEstimate
  | CityBombardmentEstimate
  | CityCaptureEstimate;

export interface AmbiguousCombatEstimate {
  readonly kind: 'ambiguous';
  readonly attackerId: string;
  readonly cityId: string;
  readonly targetHex: Readonly<HexCoord>;
  readonly options: readonly SingleCombatEstimate[];
  readonly interaction: CityInteraction;
}

export type CombatOutcomeEstimate = SingleCombatEstimate | AmbiguousCombatEstimate;

export type CombatEstimateDenial =
  | 'missing-attacker'
  | 'not-attacker-owner'
  | 'not-visible'
  | 'no-action-points'
  | 'no-combat-strength'
  | 'out-of-range'
  | 'no-target'
  | 'friendly-target'
  | 'not-hostile'
  | 'unsupported-target'
  | 'not-bombard-capable'
  | 'no-damage'
  | 'capture-denied';

export type CombatEstimateResult = Result<
  CombatOutcomeEstimate,
  CombatEstimateDenial,
  { readonly message: string }
>;

function defaultDescribeOwner(state: ForecastGameState, ownerId: string): string {
  const majorName = state.civilizations[ownerId]?.name;
  if (majorName) return majorName;
  const minor = state.minorCivs[ownerId];
  if (minor) return state.cities[minor.cityId]?.name ?? 'City-State';
  return ownerId;
}

export interface CombatEstimateOptions {
  /**
   * When true, permits read-only unit combat previews against visible in-range neutral
   * units (e.g. pre-war confirmation cards) without relaxing range, visibility, or AP checks.
   */
  readonly allowNeutral?: boolean;
}

/**
 * Pure, read-only combat outcome estimator (#2464 M2.4).
 *
 * Uses the same deterministic strength and bombardment math as live execution over
 * viewer-redacted inputs (`buildBattleForecastView`, `previewUnitCityBombardment({ viewerId })`,
 * `resolveCityInteraction({ viewerId })`, `getObservedUnitForViewer`), so hidden enemy
 * technologies, disguised spy identities, supply/readiness, or concealed defenders can
 * never leak into forecast numbers.
 *
 * On an ambiguous garrisoned city hex, `'auto'` returns `kind: 'ambiguous'` carrying every
 * legal option (`attack-defender`, `bombard-city`, `capture-city`), while an explicit `intent`
 * resolves the exact branch.
 */
export function estimateCombatOutcome(
  view: CombatForecastViewInput,
  attackerId: string,
  targetHex: Readonly<HexCoord>,
  intent: CombatEstimateIntent = 'auto',
  options?: CombatEstimateOptions,
): CombatEstimateResult {
  const { state, viewerId } = view;
  const attacker = state.units[attackerId];
  if (!attacker) {
    return { ok: false, reason: 'missing-attacker', message: `Attacker ${attackerId} does not exist.` };
  }
  if (attacker.owner !== viewerId) {
    return { ok: false, reason: 'not-attacker-owner', message: `Attacker ${attackerId} is not owned by ${viewerId}.` };
  }

  const coord = canonicalMapCoord(state.map, targetHex);
  const visibility = state.civilizations[viewerId]?.visibility;
  if (!visibility || getVisibility(visibility, coord) !== 'visible') {
    return { ok: false, reason: 'not-visible', message: 'Target tile is not visible.' };
  }

  const amphibiousAssault = Boolean(attacker.transportId);
  const transport = attacker.transportId ? state.units[attacker.transportId] : undefined;
  if (amphibiousAssault && !transport) {
    return { ok: false, reason: 'no-action-points', message: 'Embarked transport is unavailable.' };
  }
  const effectiveAttacker = amphibiousAssault && transport
    ? { ...attacker, position: { q: transport.position.q, r: transport.position.r }, transportId: undefined }
    : attacker;

  const targetKey = hexKey(coord);
  const cityEntry = Object.entries(state.cities).find(([, city]) =>
    city.owner !== viewerId && hexKey(city.position) === targetKey,
  );
  const city = cityEntry?.[1];

  const unitLegality = amphibiousAssault
    ? getEmbarkedAssaultTarget(state, attacker.id, coord, { viewerId, requireVisibility: true })
    : canUnitAttackTarget(state, attacker, coord, { viewerId, requireVisibility: true });

  let unitEstimate: UnitCombatEstimate | undefined;
  const resolveUnitDefender = () => {
    if (unitLegality.ok && unitLegality.targetType === 'unit') {
      const raw = state.units[unitLegality.targetUnitId];
      return raw ? getObservedUnitForViewer(state, viewerId, raw) : null;
    }
    if (!unitLegality.ok && unitLegality.reason === 'not-hostile' && options?.allowNeutral === true) {
      const observedForeign: ForecastGameState['units'][string][] = [];
      for (const candidate of Object.values(state.units)) {
        if (candidate.owner === viewerId || candidate.transportId || candidate.airBase) continue;
        if (!Number.isFinite(candidate.health) || candidate.health <= 0) continue;
        if (hexKey(candidate.position) !== targetKey) continue;
        const observed = getObservedUnitForViewer(state, viewerId, candidate);
        if (observed && canAttackByProfileOnMap(effectiveAttacker, observed, state.map)) {
          observedForeign.push(observed);
        }
      }
      return selectDefenderForAttack(observedForeign, state.map) ?? null;
    }
    return null;
  };
  const apparentDefender = resolveUnitDefender();
  if (apparentDefender) {
    const ownerName = view.describeOwner
      ? view.describeOwner(apparentDefender.owner)
      : defaultDescribeOwner(state, apparentDefender.owner);
    const forecast = buildBattleForecastView({
      state,
      viewerId,
      attacker: effectiveAttacker,
      defender: apparentDefender,
      ownerName,
      options: { amphibiousAssault },
    });
    const mode = getUnitAttackProfile(effectiveAttacker.type).kind === 'melee' ? 'melee' : 'ranged';
    unitEstimate = {
      kind: 'unit-combat',
      mode,
      attackerId: attacker.id,
      defenderId: apparentDefender.id,
      targetHex: { q: coord.q, r: coord.r },
      amphibiousAssault,
      forecast,
    };
  }

  const attackerMultiplier = amphibiousAssault && city
    ? getAmphibiousAssaultMultiplier(state, attacker, city.position)
    : undefined;
  const cityInteraction = city
    ? resolveCityInteraction(state, effectiveAttacker, city, {
        viewerId,
        ...(attackerMultiplier !== undefined ? { attackerMultiplier } : {}),
      })
    : undefined;

  let bombardEstimate: CityBombardmentEstimate | undefined;
  let bombardDenial: { readonly reason: CombatEstimateDenial; readonly message: string } | undefined;
  if (city) {
    if (amphibiousAssault) {
      bombardDenial = { reason: 'not-bombard-capable', message: 'Embarked cargo cannot bombard a city.' };
    } else {
      const bombardLegality = canUnitBombardCity(state, attacker, city, { requireVisibility: true });
      if (bombardLegality.ok) {
        const preview = previewUnitCityBombardment(state, attacker, city, { viewerId });
        if (preview.hpLoss > 0) {
          const siegeRole = describeCitySiegeRole(attacker.type);
          bombardEstimate = {
            kind: 'city-bombardment',
            mode: 'ranged',
            attackerId: attacker.id,
            cityId: city.id,
            targetHex: { q: coord.q, r: coord.r },
            preview,
            ...(siegeRole !== undefined ? { siegeRole } : {}),
            label: `Attack the city — −${preview.hpLoss} HP`,
          };
        } else {
          const deniedCopy = cityInteraction?.denied.find(entry => entry.kind === 'bombard')?.reason
            ?? 'Bombardment would deal no damage.';
          bombardDenial = { reason: 'no-damage', message: deniedCopy };
        }
      } else {
        bombardDenial = {
          reason: bombardLegality.reason,
          message: `Cannot bombard city (${bombardLegality.reason}).`,
        };
      }
    }
  }

  let captureEstimate: CityCaptureEstimate | undefined;
  let captureDenialMessage: string | undefined;
  if (city && cityInteraction) {
    const captureAction = cityInteraction.available.find(
      (action): action is Extract<typeof action, { kind: 'capture' }> => action.kind === 'capture',
    );
    if (captureAction) {
      captureEstimate = {
        kind: 'city-capture',
        mode: 'melee',
        attackerId: attacker.id,
        cityId: city.id,
        targetHex: { q: coord.q, r: coord.r },
        amphibiousAssault,
        winProbability: captureAction.winProbability,
        attackerStrength: captureAction.attackerStrength,
        defenseBefore: captureAction.defenseBefore,
        defenseAfter: captureAction.defenseAfter,
        ...(captureAction.failureHpLoss !== undefined
          ? { failureHpLoss: { min: captureAction.failureHpLoss.min, max: captureAction.failureHpLoss.max } }
          : {}),
        label: captureAction.label,
      };
    } else {
      captureDenialMessage = cityInteraction.denied.find(entry => entry.kind === 'capture')?.reason
        ?? 'City capture is not available.';
    }
  }

  if (intent === 'attack-defender') {
    if (unitEstimate) return { ok: true, ...unitEstimate };
    if (!unitLegality.ok) {
      return { ok: false, reason: unitLegality.reason, message: `Unit attack unavailable (${unitLegality.reason}).` };
    }
    return { ok: false, reason: 'no-target', message: 'No defending unit at target hex.' };
  }

  if (intent === 'bombard-city') {
    if (bombardEstimate) return { ok: true, ...bombardEstimate };
    if (bombardDenial) return { ok: false, reason: bombardDenial.reason, message: bombardDenial.message };
    return { ok: false, reason: 'no-target', message: 'No hostile city at target hex.' };
  }

  if (intent === 'capture-city') {
    if (captureEstimate) return { ok: true, ...captureEstimate };
    if (!city) return { ok: false, reason: 'no-target', message: 'No hostile city at target hex.' };
    return { ok: false, reason: 'capture-denied', message: captureDenialMessage ?? 'City capture is not available.' };
  }

  // intent === 'auto'
  const legalOptions: SingleCombatEstimate[] = [];
  if (unitEstimate) legalOptions.push(unitEstimate);
  if (bombardEstimate) legalOptions.push(bombardEstimate);
  if (captureEstimate) legalOptions.push(captureEstimate);

  if (legalOptions.length === 1 && legalOptions[0]) {
    return { ok: true, ...legalOptions[0] };
  }
  if (legalOptions.length > 1 && city && cityInteraction) {
    return {
      ok: true,
      kind: 'ambiguous',
      attackerId: attacker.id,
      cityId: city.id,
      targetHex: { q: coord.q, r: coord.r },
      options: legalOptions,
      interaction: cityInteraction,
    };
  }
  if (bombardDenial) {
    return { ok: false, reason: bombardDenial.reason, message: bombardDenial.message };
  }
  if (!unitLegality.ok) {
    return { ok: false, reason: unitLegality.reason, message: `Target unavailable (${unitLegality.reason}).` };
  }
  if (captureDenialMessage) {
    return { ok: false, reason: 'capture-denied', message: captureDenialMessage };
  }
  return { ok: false, reason: 'no-target', message: 'No legal combat target at hex.' };
}
