import type { GameMap, GameState, Unit, UnitType } from '@/core/types';
import type { PirateMaritimeStage } from '@/core/pirate-state';
import { EventBus } from '@/kernel/event-bus';
import { TRAINABLE_UNITS } from '@/domain/production';
import { getRequiredTechIds } from '@/domain/production/prerequisites.queries';
import { TECH_TREE } from '@/domain/research';
import { UNIT_DEFINITIONS, type PirateHullType } from '@/domain/roster';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { createNewGame } from '@/engine/setup/game-state';
import { processTurn } from '@/engine/turn/turn-manager';
import { BEAST_DEFINITIONS, computeBeastCombatStrength, type BeastDefinition } from '@/domain/roster/beast-definitions.catalog';
import { resolveCombat } from '@/domain/combat/combat.queries';
import { getPirateStageDefinition, PIRATE_STAGE_DEFINITIONS } from '@/systems/pirate-definitions';

export const ALL_ERAS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13] as const;
export type EraNumber = (typeof ALL_ERAS)[number];

/**
 * Proposed #2333 F1 target win-rate bands (player attacks first, full HP, bare tile, no bonuses).
 * F4 (pirates) and F7 (beasts) tighten the baseline assertions against these bands once agreed.
 */
export const PIRATE_FLAGSHIP_TARGET_BAND = {
  soloWinRateMin: 0.35,
  soloWinRateMax: 0.60,
  pairWinRateMin: 0.85,
} as const;

export const PIRATE_ESCORT_TARGET_BAND = {
  soloWinRateMin: 0.55,
  soloWinRateMax: 0.75,
} as const;

export const BEAST_TARGET_BANDS = {
  standardSoloWinRateMin: 0.25,
  standardSoloWinRateMax: 0.65,
  standardSquadWinRateMin: 0.80,
  dragonSoloWinRateMax: 0.15,
  dragonGroupWinRateMin: 0.40,
  dragonGroupWinRateMax: 0.85,
} as const;

const TECH_ERA_BY_ID = new Map<string, number>(TECH_TREE.map(tech => [tech.id, tech.era]));

function getUnitUnlockEra(unitType: UnitType): number {
  const entry = TRAINABLE_UNITS.find(candidate => candidate.type === unitType);
  if (!entry) return Number.POSITIVE_INFINITY;
  const required = getRequiredTechIds(entry);
  if (required.length === 0) return 1;
  return Math.max(...required.map(techId => TECH_ERA_BY_ID.get(techId) ?? Number.POSITIVE_INFINITY));
}

function isStandardCombatant(unitType: UnitType, domain: 'land' | 'naval'): boolean {
  const entry = TRAINABLE_UNITS.find(candidate => candidate.type === unitType);
  const def = UNIT_DEFINITIONS[unitType];
  if (!entry || entry.civTypeRequired || (def.domain ?? 'land') !== domain || def.strength <= 0) return false;
  if (unitType.startsWith('spy_') || unitType.includes('submarine') || def.cargoCapacity || def.carrierDeckCapacity) {
    return false;
  }
  if (domain === 'land' && def.attackProfile?.kind === 'ranged' && (def.attackProfile.range ?? 1) >= 2) {
    return false;
  }
  return true;
}

/**
 * Strongest mainline buildable player warship available at `era` from `TRAINABLE_UNITS`.
 * Returns `null` in Era 1 before `galleys` is unlocked.
 */
export function resolveEraContemporaryWarship(era: EraNumber): UnitType | null {
  const eligible = TRAINABLE_UNITS
    .filter(entry => isStandardCombatant(entry.type, 'naval') && getUnitUnlockEra(entry.type) <= era)
    .sort((left, right) => UNIT_DEFINITIONS[right.type].strength - UNIT_DEFINITIONS[left.type].strength);
  return eligible[0]?.type ?? null;
}

/**
 * Strongest mainline buildable player land melee/assault unit available at `era` from `TRAINABLE_UNITS`.
 */
export function resolveEraContemporaryLandUnit(era: EraNumber): UnitType {
  const eligible = TRAINABLE_UNITS
    .filter(entry => isStandardCombatant(entry.type, 'land') && getUnitUnlockEra(entry.type) <= era)
    .sort((left, right) => UNIT_DEFINITIONS[right.type].strength - UNIT_DEFINITIONS[left.type].strength);
  const best = eligible[0];
  if (!best) throw new Error(`No contemporary land combatant found for era ${era}`);
  return best.type;
}

/**
 * Highest pirate maritime stage unlocked when all techs through `era` are completed.
 * Returns `null` in Era 1 before `galleys` unlocks stage 1.
 */
export function resolveEraPirateStage(era: EraNumber): PirateMaritimeStage | null {
  let highest: PirateMaritimeStage | null = null;
  for (const def of PIRATE_STAGE_DEFINITIONS) {
    const unlockEra = TECH_ERA_BY_ID.get(def.triggerTechId) ?? Number.POSITIVE_INFINITY;
    if (unlockEra <= era) highest = def.stage;
  }
  return highest;
}

function makeBareMap(terrain: 'ocean' | 'plains'): GameMap {
  return {
    width: 2,
    height: 1,
    wrapsHorizontally: false,
    rivers: [],
    tiles: {
      '0,0': {
        coord: { q: 0, r: 0 },
        terrain,
        elevation: 'lowland',
        resource: null,
        improvement: 'none',
        owner: null,
        improvementTurnsLeft: 0,
        hasRiver: false,
        wonder: null,
      },
      '1,0': {
        coord: { q: 1, r: 0 },
        terrain,
        elevation: 'lowland',
        resource: null,
        improvement: 'none',
        owner: null,
        improvementTurnsLeft: 0,
        hasRiver: false,
        wonder: null,
      },
    },
  };
}

const OCEAN_MAP = makeBareMap('ocean');
const PLAINS_MAP = makeBareMap('plains');

function makeCombatUnit(type: UnitType, owner: string, q: number): Unit {
  return {
    id: `${owner}-${type}-${q}`,
    type,
    owner,
    position: { q, r: 0 },
    movementPointsLeft: UNIT_DEFINITIONS[type].movementPoints,
    health: 100,
    experience: 0,
    hasMoved: false,
    hasActed: false,
    isResting: false,
  };
}

export interface MatchupMeasurement {
  readonly winRate: number;
  readonly avgExchanges: number;
}

/**
 * Simulates `trials` fights to the death where `squadSize` fresh player units attack `defenderType`
 * sequentially (no healing between attackers) through the real `resolveCombat` on a bare tile.
 */
function simulateThreatMatchup(
  attackerType: UnitType,
  squadSize: number,
  defenderType: UnitType,
  era: number,
  trials: number,
  terrain: 'ocean' | 'plains',
  defenderStrengthOverride?: number,
): MatchupMeasurement {
  const map = terrain === 'ocean' ? OCEAN_MAP : PLAINS_MAP;
  let wins = 0;
  let totalExchanges = 0;

  for (let trial = 0; trial < trials; trial++) {
    const baseDefender = makeCombatUnit(defenderType, 'threat', 1);
    let defender: Unit = defenderStrengthOverride !== undefined
      ? { ...baseDefender, combatStrengthOverride: defenderStrengthOverride }
      : baseDefender;
    let exchanges = 0;
    let won = false;

    for (let wave = 0; wave < squadSize && !won; wave++) {
      let attacker = makeCombatUnit(attackerType, 'player', 0);
      while (attacker.health > 0 && defender.health > 0 && exchanges < 40) {
        exchanges++;
        const seed = trial * 7919 + exchanges * 97 + wave * 13 + era * 7;
        const result = resolveCombat(attacker, defender, map, seed, undefined, era);
        attacker = { ...attacker, health: Math.max(0, attacker.health - result.attackerDamage) };
        defender = { ...defender, health: Math.max(0, defender.health - result.defenderDamage) };
      }
      if (defender.health <= 0) won = true;
    }

    if (won) wins++;
    totalExchanges += exchanges;
  }

  return {
    winRate: wins / trials,
    avgExchanges: totalExchanges / trials,
  };
}

export interface PirateEraBaselineRow {
  readonly era: EraNumber;
  readonly stage: PirateMaritimeStage;
  readonly playerShip: UnitType;
  readonly playerStrength: number;
  readonly pirateAnchor: PirateHullType;
  readonly pirateStrength: number;
  readonly primaryEscort: PirateHullType;
  readonly escortStrength: number;
  readonly solo: MatchupMeasurement;
  readonly pair: MatchupMeasurement;
  readonly trio: MatchupMeasurement;
  readonly escortSolo: MatchupMeasurement;
}

export function measurePirateBaselineAcrossEras(trials = 200): PirateEraBaselineRow[] {
  const rows: PirateEraBaselineRow[] = [];
  for (const era of ALL_ERAS) {
    const stage = resolveEraPirateStage(era);
    const playerShip = resolveEraContemporaryWarship(era);
    if (!stage || !playerShip) continue;
    const def = getPirateStageDefinition(stage);
    const pirateAnchor = def.anchorHull;
    const escortEntry = [...def.rosterWeights]
      .filter(entry => entry.hull !== pirateAnchor)
      .sort((left, right) => right.weight - left.weight)[0];
    const primaryEscort = escortEntry?.hull ?? pirateAnchor;
    rows.push({
      era,
      stage,
      playerShip,
      playerStrength: UNIT_DEFINITIONS[playerShip].strength,
      pirateAnchor,
      pirateStrength: UNIT_DEFINITIONS[pirateAnchor].strength,
      primaryEscort,
      escortStrength: UNIT_DEFINITIONS[primaryEscort].strength,
      solo: simulateThreatMatchup(playerShip, 1, pirateAnchor, era, trials, 'ocean'),
      pair: simulateThreatMatchup(playerShip, 2, pirateAnchor, era, trials, 'ocean'),
      trio: simulateThreatMatchup(playerShip, 3, pirateAnchor, era, trials, 'ocean'),
      escortSolo: simulateThreatMatchup(playerShip, 1, primaryEscort, era, trials, 'ocean'),
    });
  }
  return rows;
}

export interface BeastEraBaselineRow {
  readonly era: EraNumber;
  readonly beastId: BeastDefinition['id'];
  readonly beastType: BeastDefinition['unitType'];
  readonly beastStrength: number;
  readonly playerUnit: UnitType;
  readonly playerStrength: number;
  readonly solo: MatchupMeasurement;
  readonly squad3: MatchupMeasurement;
  readonly group5?: MatchupMeasurement;
}

export function measureBeastBaselineAcrossEras(trials = 200): BeastEraBaselineRow[] {
  const rows: BeastEraBaselineRow[] = [];
  const trackedBeasts: readonly BeastDefinition['id'][] = [
    'giant_boar',
    'emerald_basilisk',
    'storm_roc',
    'swamp_hydra',
    'sea_serpent',
    'ancient_dragon',
  ];

  for (const era of ALL_ERAS) {
    const landUnit = resolveEraContemporaryLandUnit(era);
    const navalUnit = resolveEraContemporaryWarship(era);
    for (const beastId of trackedBeasts) {
      const beast = BEAST_DEFINITIONS[beastId];
      if (era < beast.awakenEra) continue;
      const isNaval = Boolean(beast.navalOnly);
      const playerUnit = isNaval ? navalUnit : landUnit;
      if (!playerUnit) continue;
      const terrain = isNaval ? 'ocean' : 'plains';
      const beastStrength = computeBeastCombatStrength(beastId, era, 0);
      rows.push({
        era,
        beastId,
        beastType: beast.unitType,
        beastStrength,
        playerUnit,
        playerStrength: UNIT_DEFINITIONS[playerUnit].strength,
        solo: simulateThreatMatchup(playerUnit, 1, beast.unitType, era, trials, terrain, beastStrength),
        squad3: simulateThreatMatchup(playerUnit, 3, beast.unitType, era, trials, terrain, beastStrength),
        ...(beast.tier === 4
          ? { group5: simulateThreatMatchup(playerUnit, 5, beast.unitType, era, trials, terrain, beastStrength) }
          : {}),
      });
    }
  }
  return rows;
}

export interface ThreatCampaignTelemetry {
  readonly seed: string;
  readonly turnsSimulated: number;
  readonly maxEraReached: number;
  readonly pirates: {
    readonly factionsSpawned: number;
    readonly totalActiveFactionTurns: number;
    readonly avgDurationTurns: number;
    readonly civUnitsLostToPirates: number;
    readonly goldSackedByPirates: number;
    readonly citiesDestroyedByPirates: number;
  };
  readonly beasts: {
    readonly lairsPlaced: number;
    readonly lairsAwakened: number;
    readonly lairsSlain: number;
    readonly totalActiveLairTurns: number;
    readonly avgAwakeDurationTurns: number;
    readonly civUnitsLostToBeasts: number;
  };
  readonly crises: {
    readonly startedTotal: number;
    readonly huntCrisesStarted: number;
    readonly corsairFleetsSpawned: number;
    readonly resolvedTotal: number;
  };
  readonly recurring: {
    readonly uniquePiratePairs: number;
    readonly recurringPiratePairs: number;
    readonly maxPiratePairTurns: number;
    readonly uniqueBeastPairs: number;
    readonly recurringBeastPairs: number;
    readonly maxBeastPairTurns: number;
  };
}

/**
 * Runs `turns` full rounds (all civs driven by AI + world round phases) and records how often
 * pirates, beasts, and threat crises appear, how long they remain active, what they cost civs,
 * and how often the same civ meets the same pirate faction or beast lair across distinct turns (#2333 F9).
 */
export function measureThreatCampaignTelemetry(
  seed: string,
  turns: number,
  mapSize: 'small' | 'medium' = 'small',
  startingEra = 1,
): ThreatCampaignTelemetry {
  const bus = new EventBus();
  let state: GameState = createNewGame(undefined, seed, mapSize);
  const seededTechs = startingEra > 1
    ? TECH_TREE.filter(t => t.era <= startingEra && t.countsForEraAdvancement !== false).map(t => t.id)
    : [];
  for (const civ of Object.values(state.civilizations)) {
    const nextCompleted = seededTechs.length > 0
      ? [...new Set([...civ.techState.completed, ...seededTechs])]
      : civ.techState.completed;
    state = {
      ...state,
      civilizations: {
        ...state.civilizations,
        [civ.id]: {
          ...civ,
          isHuman: false,
          techState: { ...civ.techState, completed: nextCompleted },
        },
      },
    };
  }
  if (startingEra > 1) {
    state = { ...state, era: startingEra };
  }

  const seenPirateFactions = new Set<string>();
  const pirateActiveTurns = new Map<string, number>();
  const seenAwakeLairs = new Set<string>();
  const lairActiveTurns = new Map<string, number>();
  const seenCorsairFleets = new Set<string>();
  const piratePairTurns = new Map<string, Set<number>>();
  const beastPairTurns = new Map<string, Set<number>>();

  const recordPairTurn = (map: Map<string, Set<number>>, civId: string, threatId: string, turn: number): void => {
    if (!state.civilizations[civId]) return;
    const key = `${civId}:${threatId}`;
    let set = map.get(key);
    if (!set) {
      set = new Set<number>();
      map.set(key, set);
    }
    set.add(turn);
  };

  const findPirateFactionForUnit = (unitId: string, ownerId: string): string => {
    if (state.pirates?.factions[ownerId]) return ownerId;
    for (const faction of Object.values(state.pirates?.factions ?? {})) {
      if (faction.shipIds.includes(unitId)) return faction.id;
    }
    return ownerId;
  };

  const findBeastLairForUnit = (unitId: string): string => {
    for (const lair of Object.values(state.beasts?.lairs ?? {})) {
      if (lair.unitIds.includes(unitId)) return lair.id;
    }
    return 'beast-untracked';
  };

  let civUnitsLostToPirates = 0;
  let civUnitsLostToBeasts = 0;
  let goldSackedByPirates = 0;
  let citiesDestroyedByPirates = 0;
  let startedTotal = 0;
  let huntCrisesStarted = 0;
  let resolvedTotal = 0;

  bus.on('combat:resolved', event => {
    const attackerIsPirate = event.attackerOwnerId.startsWith('pirate');
    const defenderIsPirate = event.defenderOwnerId.startsWith('pirate');
    const attackerIsBeast = event.attackerOwnerId === 'beasts';
    const defenderIsBeast = event.defenderOwnerId === 'beasts';
    if (!event.result.defenderSurvived && attackerIsPirate && !defenderIsPirate) civUnitsLostToPirates++;
    if (!event.result.attackerSurvived && defenderIsPirate && !attackerIsPirate) civUnitsLostToPirates++;
    if (!event.result.defenderSurvived && attackerIsBeast && !defenderIsBeast) civUnitsLostToBeasts++;
    if (!event.result.attackerSurvived && defenderIsBeast && !attackerIsBeast) civUnitsLostToBeasts++;

    if (attackerIsPirate && !defenderIsPirate) {
      recordPairTurn(piratePairTurns, event.defenderOwnerId, findPirateFactionForUnit(event.result.attackerId, event.attackerOwnerId), state.turn);
    } else if (defenderIsPirate && !attackerIsPirate) {
      recordPairTurn(piratePairTurns, event.attackerOwnerId, findPirateFactionForUnit(event.result.defenderId, event.defenderOwnerId), state.turn);
    }
    if (attackerIsBeast && !defenderIsBeast) {
      recordPairTurn(beastPairTurns, event.defenderOwnerId, findBeastLairForUnit(event.result.attackerId), state.turn);
    } else if (defenderIsBeast && !attackerIsBeast) {
      recordPairTurn(beastPairTurns, event.attackerOwnerId, findBeastLairForUnit(event.result.defenderId), state.turn);
    }
  });
  bus.on('city:sacked', event => {
    if (event.source === 'pirate') {
      goldSackedByPirates += event.goldLost;
      const city = state.cities[event.cityId];
      if (city) {
        recordPairTurn(piratePairTurns, city.owner, 'pirate-sack', state.turn);
      }
    }
  });
  bus.on('pirate:city-destroyed', event => {
    citiesDestroyedByPirates++;
    recordPairTurn(piratePairTurns, event.ownerId, event.factionId, state.turn);
  });
  bus.on('beast:rampage', event => {
    recordPairTurn(beastPairTurns, event.civId, event.lairId, state.turn);
  });
  bus.on('beast:territory-expanded', event => {
    for (const civId of event.threatenedCivIds) {
      recordPairTurn(beastPairTurns, civId, event.lairId, state.turn);
    }
  });
  bus.on('crisis:started', event => {
    startedTotal++;
    if (event.flavorId.includes('hunt') || event.flavorId.includes('pack') || event.flavorId.includes('kraken') || event.flavorId.includes('corsair')) {
      huntCrisesStarted++;
    }
  });
  bus.on('crisis:resolved', () => {
    resolvedTotal++;
  });

  const lairsPlaced = Object.keys(state.beasts?.lairs ?? {}).length;

  for (let round = 0; round < turns && !state.gameOver; round++) {
    state = processNonHumanMajorRound(state, bus).state;
    state = processTurn(state, bus);

    for (const faction of Object.values(state.pirates?.factions ?? {})) {
      seenPirateFactions.add(faction.id);
      pirateActiveTurns.set(faction.id, (pirateActiveTurns.get(faction.id) ?? 0) + 1);
    }
    for (const lair of Object.values(state.beasts?.lairs ?? {})) {
      if (lair.status === 'awake') {
        seenAwakeLairs.add(lair.id);
        lairActiveTurns.set(lair.id, (lairActiveTurns.get(lair.id) ?? 0) + 1);
      }
    }
    for (const fleetId of Object.keys(state.pirateFleets ?? {})) {
      seenCorsairFleets.add(fleetId);
    }
  }

  const totalActiveFactionTurns = [...pirateActiveTurns.values()].reduce((sum, count) => sum + count, 0);
  const totalActiveLairTurns = [...lairActiveTurns.values()].reduce((sum, count) => sum + count, 0);
  const lairsSlain = Object.values(state.beasts?.lairs ?? {}).filter(lair => lair.status === 'slain' || lair.status === 'claimed').length;

  const summarizePairs = (pairTurns: Map<string, Set<number>>) => {
    let recurringPairs = 0;
    let maxPairTurns = 0;
    for (const turnSet of pairTurns.values()) {
      if (turnSet.size >= 2) recurringPairs++;
      if (turnSet.size > maxPairTurns) maxPairTurns = turnSet.size;
    }
    return { uniquePairs: pairTurns.size, recurringPairs, maxPairTurns };
  };
  const pirateRecurring = summarizePairs(piratePairTurns);
  const beastRecurring = summarizePairs(beastPairTurns);

  return {
    seed,
    turnsSimulated: state.turn - 1,
    maxEraReached: state.era,
    pirates: {
      factionsSpawned: seenPirateFactions.size,
      totalActiveFactionTurns,
      avgDurationTurns: seenPirateFactions.size > 0 ? totalActiveFactionTurns / seenPirateFactions.size : 0,
      civUnitsLostToPirates,
      goldSackedByPirates,
      citiesDestroyedByPirates,
    },
    beasts: {
      lairsPlaced,
      lairsAwakened: seenAwakeLairs.size,
      lairsSlain,
      totalActiveLairTurns,
      avgAwakeDurationTurns: seenAwakeLairs.size > 0 ? totalActiveLairTurns / seenAwakeLairs.size : 0,
      civUnitsLostToBeasts,
    },
    crises: {
      startedTotal,
      huntCrisesStarted,
      corsairFleetsSpawned: seenCorsairFleets.size,
      resolvedTotal,
    },
    recurring: {
      uniquePiratePairs: pirateRecurring.uniquePairs,
      recurringPiratePairs: pirateRecurring.recurringPairs,
      maxPiratePairTurns: pirateRecurring.maxPairTurns,
      uniqueBeastPairs: beastRecurring.uniquePairs,
      recurringBeastPairs: beastRecurring.recurringPairs,
      maxBeastPairTurns: beastRecurring.maxPairTurns,
    },
  };
}

function pct(rate: number): string {
  return `${Math.round(rate * 100)}%`;
}

export function formatPirateBaselineMarkdown(rows: readonly PirateEraBaselineRow[]): string {
  const header = '| Era | Stage | Player ship (str) | Pirate anchor (str) | 1v1 win | 2v1 win | 3v1 win | 1v1 avg exch |\n|---:|---:|---|---|---:|---:|---:|---:|';
  const lines = rows.map(row =>
    `| ${row.era} | ${row.stage} | ${row.playerShip} (${row.playerStrength}) | ${row.pirateAnchor} (${row.pirateStrength}) | ${pct(row.solo.winRate)} | ${pct(row.pair.winRate)} | ${pct(row.trio.winRate)} | ${row.solo.avgExchanges.toFixed(1)} |`,
  );
  return [header, ...lines].join('\n');
}

export function formatBeastBaselineMarkdown(rows: readonly BeastEraBaselineRow[]): string {
  const header = '| Era | Player unit (str) | Beast (str) | 1v1 win | 3v1 win | 5v1 win |\n|---:|---|---|---:|---:|---:|';
  const lines = rows.map(row =>
    `| ${row.era} | ${row.playerUnit} (${row.playerStrength}) | ${row.beastId} (${row.beastStrength}) | ${pct(row.solo.winRate)} | ${pct(row.squad3.winRate)} | ${row.group5 ? pct(row.group5.winRate) : '—'} |`,
  );
  return [header, ...lines].join('\n');
}
