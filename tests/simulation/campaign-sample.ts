/**
 * #1005 — one round's worth of a long-horizon campaign, reduced to PLAIN DATA.
 *
 * `runAICampaign` (ai-playability-fixture.ts) calls `buildCampaignRoundSample`
 * once per completed round and hands the result to the caller's `observe`
 * callback. The observer NEVER sees `GameState`: everything the long-horizon
 * suite reasons about is a scalar, a string, or an array of those. That is what
 * makes the campaign report deterministic by construction, and what makes it
 * structurally impossible for the analysis layer to perturb the simulation.
 *
 * This module is deliberately NOT under `tests/simulation/long-horizon/` (the
 * excluded directory): the fixture that produces samples lives in the ordinary
 * suite, so the sample type has to as well. It is types + one pure function;
 * `campaign-sample.test.ts` covers the builder's derived fields.
 */
import type { GameState, UnitType } from '@/core/types';
import { getCivilizationLiveness } from '@/domain/civs/civilization-liveness.queries';
import { isTributeContractLive, isTributeTreaty } from '@/domain/diplomacy/diplomacy-tribute.commands';
import { resolveCivilizationEra } from '@/domain/research/civilization-era.queries';
import { getAvailableTechs } from '@/domain/research/tech.queries';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';

/**
 * #1407: one civ's production accounting for ONE round, summed from the `city:production-disposition` events
 * `processCity` reports (see `ProductionDisposition`). Exact, measured at the source -- not derived from the
 * end-of-round queue snapshot. Absent on a sample built without accounting (older literals): that is unknown,
 * never zero waste. `suppressedByLock` (unrest-locked output) is reported but is not `discarded`.
 */
export interface CampaignProductionAccounting {
  produced: number;
  appliedToBuild: number;
  carriedOver: number;
  convertedGold: number;
  convertedScience: number;
  discarded: number;
  suppressedByLock: number;
  /** #1506 MR09: active production was waiting for its hard recipe this round. */
  withheldByMaterials: boolean;
}

export function emptyProductionAccounting(): CampaignProductionAccounting {
  return { produced: 0, appliedToBuild: 0, carriedOver: 0, convertedGold: 0, convertedScience: 0, discarded: 0, suppressedByLock: 0, withheldByMaterials: false };
}

/** Cumulative, per-civ counters the fixture accrues from the round's event bus. */
export interface CampaignCivCounters {
  capturesMade: number;
  capturesSuffered: number;
  peaceEventsInvolvingCiv: number;
  warDeclarationsInvolvingCiv: number;
  // #419: espionage campaign metrics. Optional so pre-existing sample literals stay valid;
  // the report treats an absent value as zero.
  spyMissionsStarted?: number;
  spyMissionsStartedByType?: Record<string, number>;
  operationsLanded?: number;
  operationsLandedByType?: Record<string, number>;
  operationsSuffered?: number;
  incidentsTraced?: number;
  wentPublic?: number;
  spiesCaptured?: number;
  spiesTurned?: number;
  spiesExpelled?: number;
  spiesExecuted?: number;
  // #1934: attacks this civ launched, and those where its attacker died while the defender survived. Optional so
  // pre-existing sample literals stay valid; the AI Quality Scorecard treats an absent value as zero.
  attacksMade?: number;
  attacksLost?: number;
}

export function emptyCivCounters(): CampaignCivCounters {
  return {
    capturesMade: 0,
    capturesSuffered: 0,
    peaceEventsInvolvingCiv: 0,
    warDeclarationsInvolvingCiv: 0,
    spyMissionsStarted: 0,
    spyMissionsStartedByType: {},
    operationsLanded: 0,
    operationsLandedByType: {},
    operationsSuffered: 0,
    incidentsTraced: 0,
    wentPublic: 0,
    spiesCaptured: 0,
    spiesTurned: 0,
    spiesExpelled: 0,
    spiesExecuted: 0,
    attacksMade: 0,
    attacksLost: 0,
  };
}

// Conservative by design. Missing observations, unconverted empty queues, reserve decisions
// and unknown quote failures must never excuse a treasury streak.
const explainedRushSkips = new Set([
  'convert-science', 'convert-gold', 'finishes-this-turn', 'not-enough-materials',
  'wonders-cannot-be-bought', 'not-enough-gold', 'treasury-strain-too-high',
]);

export function noUsefulRush(row: CampaignCivSample): boolean {
  if (!row.rushOptions || !row.cities) return false;
  const entries = Object.entries(row.rushOptions);
  return entries.every(([reason, n]) => explainedRushSkips.has(reason) && n > 0)
    && entries.reduce((sum, [, n]) => sum + n, 0) === row.cities;
}

export interface CampaignCivSample extends CampaignCivCounters {
  civId: string;
  isHuman: boolean;
  isEliminated: boolean;
  living: boolean;
  cities: number;
  population: number;
  units: number;
  settlers: number;
  workers: number;
  /** #1934: sorted ids of this civ's city-founding units, so the scorecard can age each settler. Optional for old literals. */
  settlerUnitIds?: string[];
  /** #1934: sorted ids of this civ's cities with no land combat unit of its own on the city tile. Optional for old literals. */
  undefendedCityIds?: string[];
  completedTechs: number;
  civEra: number;
  hasCurrentResearch: boolean;
  availableTechCount: number;
  gold: number;
  /** Actual rush spending during this round, when the AI usage observer is installed. */
  rushGoldSpent?: number;
  /** Actual Grand Contest donation spending during this round, when the AI usage observer is installed (#2276). */
  contestGoldSpent?: number;
  /** One classification per owned city after planning and before any treasury command. */
  rushOptions?: Record<string, number>;
  citiesWithEmptyQueue: number;
  /**
   * Sorted ids of the cities counted by `citiesWithEmptyQueue`, and the subset converting their output via
   * `idleProduction` instead of wasting it. Optional so pre-existing sample literals stay valid; the long-horizon
   * report picks fields explicitly, so neither reaches its artifact. Consumed by `ai-production-continuity.ts`.
   */
  emptyQueueCityIds?: string[];
  convertingCityIds?: string[];
  /** #1407: exact per-round production disposition for this civ; absent = no accounting available (unknown). */
  production?: CampaignProductionAccounting;
  atWarWith: string[];
  /** #1934: sorted ids of the civs this civ pays a live tribute contract to. Optional for old literals. */
  paysTributeTo?: string[];
  activePlanCount: number;
  /** max over this civ's live plans of (state.turn - plan.lastProgressTurn) */
  maxPlanNoProgressRounds: number;
  /** #1086: absent for a human civ or a non-human civ with no round processed yet. */
  nationalIntent: string | null;
  /** #419: spy records and tech-granted capacity, for campaign-level espionage legibility. */
  spies?: number;
  maxSpies?: number;
  spyStatusCounts?: Record<string, number>;
}

export interface CampaignRoundSample {
  round: number;
  turn: number;
  era: number;
  gameOver: boolean;
  winner: string | null;
  gameOverReason: string | null;
  minorCivCount: number;
  barbarianCampCount: number;
  totalUnits: number;
  totalCities: number;
  /** JSON length of the state as it entered this round — reuses the fixture's mutation-check string. */
  stateBytesBeforeRound: number;
  /** cumulative across the whole run so far (fixture-tracked) */
  planProgressTransitions: number;
  /** #419: espionage event-type counts emitted during this round, a deterministic notification-volume proxy. */
  espionageEventCounts?: Record<string, number>;
  civs: CampaignCivSample[];
}

function isWorkerUnitType(type: string): boolean {
  const definition = UNIT_DEFINITIONS[type as keyof typeof UNIT_DEFINITIONS];
  return Boolean(definition?.canBuildImprovements);
}

function isCityFounderType(type: string): boolean {
  return Boolean(UNIT_DEFINITIONS[type as keyof typeof UNIT_DEFINITIONS]?.canFoundCity);
}

function isLandCombatType(type: string): boolean {
  const definition = UNIT_DEFINITIONS[type as keyof typeof UNIT_DEFINITIONS];
  return definition !== undefined && definition.strength > 0 && (definition.domain ?? 'land') === 'land';
}

/**
 * Reduce one completed round to a `CampaignRoundSample`. Pure: reads `state`,
 * never mutates it, returns only plain data.
 *
 * @param stateBytesBeforeRound  `beforeInput.length` from the fixture's existing
 *   mutation check — passed in so this never adds a third `JSON.stringify`.
 */
export function buildCampaignRoundSample(
  round: number,
  state: GameState,
  stateBytesBeforeRound: number,
  planProgressTransitions: number,
  countersByCiv: ReadonlyMap<string, CampaignCivCounters>,
  productionByCiv?: ReadonlyMap<string, CampaignProductionAccounting>,
  espionageEventCounts?: Record<string, number>,
): CampaignRoundSample {
  const civs: CampaignCivSample[] = Object.values(state.civilizations)
    .map(civ => {
      const ownedCityIds = civ.cities.filter(id => state.cities[id]?.owner === civ.id);
      const ownedUnitIds = civ.units.filter(id => state.units[id]?.owner === civ.id);
      const unitTypes: UnitType[] = ownedUnitIds
        .map(id => state.units[id]?.type)
        .filter((type): type is UnitType => type !== undefined);
      const plans = [
        ...(state.opponentAI?.majorCivs?.[civ.id]?.primaryPlan
          ? [state.opponentAI.majorCivs[civ.id]!.primaryPlan!]
          : []),
        ...(state.opponentAI?.majorCivs?.[civ.id]?.secondaryPlans ?? []),
        ...Object.values(state.opponentAI?.majorCivs?.[civ.id]?.defensePlansByCityId ?? {}),
      ];
      const ownedUnits = ownedUnitIds
        .map(id => state.units[id])
        .filter((unit): unit is NonNullable<typeof unit> => unit !== undefined);
      const defendedTiles = new Set(ownedUnits
        .filter(unit => !unit.transportId && isLandCombatType(unit.type))
        .map(unit => `${unit.position.q},${unit.position.r}`));
      const counters = countersByCiv.get(civ.id) ?? emptyCivCounters();
      const espionage = state.espionage?.[civ.id];
      return {
        civId: civ.id,
        isHuman: Boolean(civ.isHuman),
        isEliminated: Boolean(civ.isEliminated),
        living: getCivilizationLiveness(state, civ.id).living,
        cities: ownedCityIds.length,
        population: ownedCityIds.reduce(
          (sum, id) => sum + (state.cities[id]?.population ?? 0),
          0,
        ),
        units: ownedUnitIds.length,
        settlers: unitTypes.filter(type => type === 'settler').length,
        workers: unitTypes.filter(isWorkerUnitType).length,
        settlerUnitIds: ownedUnits.filter(unit => isCityFounderType(unit.type)).map(unit => unit.id).sort(),
        undefendedCityIds: ownedCityIds.filter(id => {
          const city = state.cities[id];
          return city !== undefined && !defendedTiles.has(`${city.position.q},${city.position.r}`);
        }).sort(),
        completedTechs: civ.techState.completed.length,
        civEra: resolveCivilizationEra(civ.techState.completed),
        hasCurrentResearch: Boolean(civ.techState.currentResearch),
        availableTechCount: getAvailableTechs(civ.techState).length,
        gold: Math.round(civ.gold),
        citiesWithEmptyQueue: ownedCityIds.filter(
          id => (state.cities[id]?.productionQueue.length ?? 0) === 0,
        ).length,
        emptyQueueCityIds: ownedCityIds
          .filter(id => (state.cities[id]?.productionQueue.length ?? 0) === 0)
          .sort(),
        convertingCityIds: ownedCityIds.filter(id => {
          const city = state.cities[id];
          return city !== undefined && city.productionQueue.length === 0
            && (city.idleProduction === 'gold' || city.idleProduction === 'science');
        }).sort(),
        ...(productionByCiv
          ? { production: { ...(productionByCiv.get(civ.id) ?? emptyProductionAccounting()) } }
          : {}),
        atWarWith: [...(civ.diplomacy?.atWarWith ?? [])].sort(),
        paysTributeTo: [...new Set((civ.diplomacy?.treaties ?? [])
          .filter(isTributeTreaty)
          .filter(treaty => treaty.tribute.payerId === civ.id && isTributeContractLive(state, treaty.tribute))
          .map(treaty => treaty.tribute.demanderId))].sort(),
        activePlanCount: plans.length,
        maxPlanNoProgressRounds: plans.reduce(
          (max, plan) => Math.max(max, state.turn - plan.lastProgressTurn),
          0,
        ),
        nationalIntent: state.opponentAI?.nationalIntentByCiv?.[civ.id]?.current ?? null,
        spies: Object.keys(espionage?.spies ?? {}).length,
        maxSpies: espionage?.maxSpies ?? 0,
        spyStatusCounts: Object.values(espionage?.spies ?? {}).reduce<Record<string, number>>((counts, spy) => {
          counts[spy.status] = (counts[spy.status] ?? 0) + 1;
          return counts;
        }, {}),
        ...counters,
      };
    })
    .sort((a, b) => a.civId.localeCompare(b.civId));

  return {
    round,
    turn: state.turn,
    era: state.era,
    gameOver: Boolean(state.gameOver),
    winner: state.winner ?? null,
    gameOverReason: state.gameOverReason ?? null,
    minorCivCount: Object.keys(state.minorCivs ?? {}).length,
    barbarianCampCount: Object.keys(state.barbarianCamps ?? {}).length,
    totalUnits: Object.keys(state.units).length,
    totalCities: Object.keys(state.cities).length,
    stateBytesBeforeRound,
    planProgressTransitions,
    ...(espionageEventCounts ? { espionageEventCounts: { ...espionageEventCounts } } : {}),
    civs,
  };
}
