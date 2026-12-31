import { requireIndex } from '@/kernel/record-entry';
import type { BeastLair, BeastsMode, GameMap, GameState, HexCoord, Unit, UnitType } from '@/core/types';
import { requireMajorCiv, withMajorCiv, withUnit } from '@/domain/civs';
import { type BeastLairView, perceiveLocally } from '@/domain/visibility';
import type { BeastHoardChoice, BeastId } from '@/core/types/world';
import { type EventBus, published } from '@/kernel/event-bus';
import {
  BEAST_DEFINITIONS,
  getBeastDefinitionByUnitType,
  getBeastTrophyGoldPerTurn,
  getEffectiveBeastLeashRadius,
  isTradeUnitType,
  type BeastDefinition,
} from '@/domain/roster';
import { getClaimedTrophyGoldPerTurn as getClaimedTrophyGoldAtEra } from './economy-gold-sources';
export { getBeastTrophyGoldPerTurn };

export function getClaimedTrophyGoldPerTurn(state: GameState, civId: string): number {
  const era = resolveCivilizationEra(state.civilizations[civId]?.techState.completed ?? []);
  return getClaimedTrophyGoldAtEra(state, civId, era);
}
import { hexKey, mapDistance, mapNeighbors } from '@/kernel/hex-utils';
import { chooseFocusTarget, routeNpcUnitFullTurn, type NpcWorldSenses } from './npc-tactics-shared';
import { BEAST_OWNER, classifyOwner } from '@/kernel/owner-kind';
import { createRng } from '@/kernel/deterministic-rng';
import { UNIT_DEFINITIONS, VETERANCY_TIERS } from '@/domain/roster';
import { resolveCivilizationEra, resolveNeutralPressureEra } from '@/domain/research';
import { applyResearchGain } from '@/domain/cities';
import { isOnAnotherLandmass } from '@/domain/world';
import { lehmerRng } from '@/kernel/deterministic-rng';

export const LAIR_COUNTS = { small: 3, medium: 5, large: 7 } as const;

const MIN_DISTANCE_FROM_START = 6;
const MIN_DISTANCE_BETWEEN_LAIRS = 5;

export function placeBeastLairs(
  map: GameMap,
  startPositions: HexCoord[],
  mapSize: 'small' | 'medium' | 'large',
  seed: string,
): Record<string, BeastLair> {
  const rng = createRng(seed + '-beasts');
  const budget = LAIR_COUNTS[mapSize];
  const lairs: Record<string, BeastLair> = {};
  const placed: HexCoord[] = [];

  // Deterministic beast order: shuffle the roster, then take up to budget
  const roster: BeastDefinition[] = Object.values(BEAST_DEFINITIONS);
  for (let i = roster.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [roster[i], roster[j]] = [requireIndex(roster, j), requireIndex(roster, i)];
  }

  for (const def of roster) {
    if (placed.length >= budget) break;
    const candidates = Object.values(map.tiles).filter(tile =>
      def.habitatTerrains.includes(tile.terrain)
      && tile.wonder === null
      && startPositions.every(s => mapDistance(map, tile.coord, s) >= MIN_DISTANCE_FROM_START)
      && placed.every(p => mapDistance(map, tile.coord, p) >= MIN_DISTANCE_BETWEEN_LAIRS),
    );
    if (candidates.length === 0) continue;   // no valid habitat — skip this beast, never force-place
    const tile = requireIndex(candidates, Math.floor(rng() * candidates.length));
    const lair: BeastLair = {
      id: `lair-${def.id}`,
      beastId: def.id,
      position: { ...tile.coord },
      status: 'dormant',
      strength: 0,
      unitIds: [],
    };
    lairs[lair.id] = lair;
    placed.push(tile.coord);
  }
  return lairs;
}

// ---- LCG for per-turn seeded randomness ----

function mixSeed(n: number): number {
  // MurmurHash3 finalizer — good avalanche for small integers like turn numbers
  let h = n ^ (n >>> 16);
  h = Math.imul(h, 0x85ebca6b);
  h = h ^ (h >>> 13);
  h = Math.imul(h, 0xc2b2ae35);
  h = (h ^ (h >>> 16)) >>> 0;
  return h || 1;
}

const AWAKEN_CHANCE_PER_TURN = 0.10;
export const LAIR_GROWTH_INTERVAL_TURNS = 10;
export const LAIR_GROWTH_CAP = 5;
export const LAIR_GROWTH_EXPERIENCE = 16;

export interface BeastMoveOrder {
  unitId: string;
  toCoord: HexCoord;
  movementCost: number;
  stoppedByZoneOfControl: boolean;
}
export interface BeastAttackOrder { attackerUnitId: string; defenderUnitId: string }
export interface BeastSpawnOrder { lairId: string; beastId: BeastId; position: HexCoord }
export interface BeastAwakening { lairId: string; beastId: BeastId; position: HexCoord }

export interface BeastProcessResult {
  updatedLairs: BeastLair[];
  spawnOrders: BeastSpawnOrder[];
  moveOrders: BeastMoveOrder[];
  attackOrders: BeastAttackOrder[];
  awakenings: BeastAwakening[];
  regenOrders: Array<{ unitId: string; amount: number }>;
}

const IMPASSABLE_FOR_LAND_BEASTS = new Set(['ocean', 'coast', 'mountain']);
const WATER_TERRAINS = new Set(['ocean', 'coast']);

export function isTerrainPassableForBeast(unitType: UnitType, terrain: string): boolean {
  const beastDef = getBeastDefinitionByUnitType(unitType);
  if (beastDef?.flying) return !WATER_TERRAINS.has(terrain);
  const domain = UNIT_DEFINITIONS[unitType].domain;
  if (domain === 'naval') return WATER_TERRAINS.has(terrain);
  return !IMPASSABLE_FOR_LAND_BEASTS.has(terrain);
}

export interface BeastAttackEligibility { allowed: boolean; reason?: string }

export function canUnitAttackBeast(attacker: Unit, target: Unit): BeastAttackEligibility {
  const def = getBeastDefinitionByUnitType(target.type);
  if (!def?.navalOnly || target.owner !== BEAST_OWNER) return { allowed: true };
  const attackerDef = UNIT_DEFINITIONS[attacker.type];
  const isNaval = attackerDef.domain === 'naval';
  const isRanged = attackerDef.attackProfile?.kind === 'ranged'
    || attackerDef.attackProfile?.kind === 'siege'
    || attackerDef.attackProfile?.kind === 'bombard';
  if (isNaval || isRanged) return { allowed: true };
  return { allowed: false, reason: `Only ships and ranged units can fight the ${def.name}.` };
}

function nearestIntruder(map: GameMap, prey: readonly Unit[], from: HexCoord): Unit | undefined {
  const elsewhere = (unit: Unit) => Number(isOnAnotherLandmass(map, from, unit.position));
  return [...prey]
    // straight-line: the nearest intruder within the leash, those on the beast's own landmass first
    .sort((a, b) =>
      elsewhere(a) - elsewhere(b)
      || mapDistance(map, a.position, from) - mapDistance(map, b.position, from)
      || a.id.localeCompare(b.id))[0];
}

export function processBeasts(
  lairs: BeastLair[],
  map: GameMap,
  intruderUnits: Unit[],
  beastUnits: Unit[],
  era: number | ((lair: BeastLair) => number),
  mode: BeastsMode,
  seed: number,
  senses: NpcWorldSenses,
  // #994: hexes canonical movement legality would refuse to place a BEAST_OWNER unit on
  // (foreign city / barbarian camp / pirate coastal-enclave — `getBlockingMapEntityKeysForOwner`).
  // Optional, defaulting to none, so every pre-existing caller/test keeps its exact behavior;
  // `turn-manager.ts` is the one caller that must pass the real computed set.
  blockedHexKeys: ReadonlySet<string> = new Set(),
  // #419: all map occupants for spawn-tile exclusion, including owners the beast
  // does not attack (barbarians/pirates). Defaults to the pre-existing pair so
  // every other caller keeps its exact behavior.
  occupyingUnits: readonly Unit[] = [...beastUnits, ...intruderUnits],
  challenge?: GameState['opponentChallenge'],
): BeastProcessResult {
  const compareById = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const orderedLairs = [...lairs].sort(compareById);
  const orderedBeastUnits = [...beastUnits].sort(compareById);
  const orderedIntruderUnits = [...intruderUnits].sort(compareById);
  const empty: BeastProcessResult = { updatedLairs: orderedLairs, spawnOrders: [], moveOrders: [], attackOrders: [], awakenings: [], regenOrders: [] };
  if (mode === 'off') return empty;

  const rng = lehmerRng(mixSeed(seed));
  const updatedLairs: BeastLair[] = [];
  const spawnOrders: BeastSpawnOrder[] = [];
  const awakenings: BeastAwakening[] = [];
  const moveOrders: BeastMoveOrder[] = [];
  const attackOrders: BeastAttackOrder[] = [];

  const occupied = new Map<string, string>();
  // Air units and embarked cargo are not ground map occupants — they don't block spawn or beast movement
  for (const u of occupyingUnits) {
    if (u.transportId || u.airBase || (typeof u.health === 'number' && (!Number.isFinite(u.health) || u.health <= 0))) continue;
    if (UNIT_DEFINITIONS[u.type].domain !== 'air') occupied.set(hexKey(u.position), u.id);
  }

  for (const lair of orderedLairs) {
    const def = BEAST_DEFINITIONS[lair.beastId];
    const lairEra = typeof era === 'function' ? era(lair) : era;
    if (lair.status === 'dormant' && lairEra >= def.awakenEra && rng() < AWAKEN_CHANCE_PER_TURN) {
      awakenings.push({ lairId: lair.id, beastId: lair.beastId, position: lair.position });
      // Spawn packSize beasts on lair tile then free passable neighbors
      const spawnTiles: HexCoord[] = [];
      if (!occupied.has(hexKey(lair.position)) && !blockedHexKeys.has(hexKey(lair.position))) spawnTiles.push(lair.position);
      for (const n of mapNeighbors(map, lair.position)) {
        if (spawnTiles.length >= def.packSize) break;
        const tile = map.tiles[hexKey(n)];
        if (tile && isTerrainPassableForBeast(def.unitType, tile.terrain) && !occupied.has(hexKey(n)) && !blockedHexKeys.has(hexKey(n))) spawnTiles.push(n);
      }
      for (const pos of spawnTiles.slice(0, def.packSize)) {
        spawnOrders.push({ lairId: lair.id, beastId: lair.beastId, position: { ...pos } });
        occupied.set(hexKey(pos), 'pending-spawn');
      }
      updatedLairs.push({ ...lair, status: 'awake' });
    } else {
      updatedLairs.push(lair);
    }
  }

  const regenOrders: Array<{ unitId: string; amount: number }> = [];
  for (const beast of orderedBeastUnits) {
    if (typeof beast.health === 'number' && (!Number.isFinite(beast.health) || beast.health <= 0)) continue;
    const def = getBeastDefinitionByUnitType(beast.type);
    if (def?.regenPerTurn && beast.health < 100) {
      regenOrders.push({ unitId: beast.id, amount: def.regenPerTurn });
    }
  }

  if (mode === 'calm') {
    return { updatedLairs, spawnOrders, moveOrders: [], attackOrders: [], awakenings, regenOrders };
  }

  const unitsById = new Map(orderedBeastUnits.map(unit => [unit.id, unit]));
  for (const lair of updatedLairs) {
    const pack = lair.unitIds
      .flatMap(id => unitsById.get(id) ?? [])
      .filter(beast => isAlive(beast) && Number.isFinite(beast.movementPointsLeft) && beast.movementPointsLeft > 0)
      .sort(compareById);
    if (pack.length === 0) continue;
    const leashRadius = getEffectiveBeastLeashRadius(lair.beastId, lair.strength, challenge);
    const view = perceiveLocally('beast', map, orderedIntruderUnits, {
      actorId: lair.id,
      origins: [lair.position],
      radius: leashRadius,
      isOwn: owner => owner === BEAST_OWNER,
    });
    actPack(pack, view, { map, lair, leashRadius, challenge, occupied, blockedHexKeys, senses, moveOrders, attackOrders });
  }

  return { updatedLairs, spawnOrders, moveOrders, attackOrders, awakenings, regenOrders };
}

/** Below this health a beast is too hurt to go hunting: it heads home unless prey is already within its reach. */
const BEAST_WOUNDED_HEALTH = 60;
/** Below this health it breaks off even a fight in front of it. */
const BEAST_RETREAT_HEALTH = 40;
/** Minimum lair growth strength before an ignored beast begins prowling/pillaging nearby improvements and roads (#2333 F8). */
function minRampageStrength(challenge?: GameState['opponentChallenge']): number {
  return challenge === 'explorer' ? 4 : 2;
}

export type BeastState = 'patrol-lair' | 'stalk-hunt' | 'pack-engage' | 'retreat-regen';

/** What one beast does this turn. Nothing is stored: health and what it senses say which. */
export function classifyBeastState(health: number, preyInReach: boolean, preySensed: boolean): BeastState {
  if (health < BEAST_RETREAT_HEALTH || (health < BEAST_WOUNDED_HEALTH && !preyInReach)) return 'retreat-regen';
  if (preyInReach) return 'pack-engage';
  return preySensed ? 'stalk-hunt' : 'patrol-lair';
}

function isAlive(unit: Unit): boolean {
  return typeof unit.health !== 'number' || (Number.isFinite(unit.health) && unit.health > 0);
}

function beastAttackRange(beast: Unit): number {
  const profile = UNIT_DEFINITIONS[beast.type].attackProfile;
  return profile?.kind === 'ranged' ? profile.range : 1;
}

interface PackTurn {
  map: GameMap;
  lair: BeastLair;
  leashRadius: number;
  challenge?: GameState['opponentChallenge'];
  /** Tile to the unit on it; updated as beasts move. */
  occupied: Map<string, string>;
  blockedHexKeys: ReadonlySet<string>;
  senses: NpcWorldSenses;
  moveOrders: BeastMoveOrder[];
  attackOrders: BeastAttackOrder[];
}

function findNearestInfrastructureInLeash(
  map: GameMap,
  lair: BeastLair,
  leashRadius: number,
  from: HexCoord,
  canEnter: (coord: HexCoord) => boolean,
): HexCoord | undefined {
  let best: HexCoord | undefined;
  let bestDist = Infinity;
  for (const tile of Object.values(map.tiles)) {
    if (!tile.owner || classifyOwner(tile.owner) !== 'major') continue;
    const hasImprovement = tile.improvement !== 'none' && tile.improvementTurnsLeft === 0;
    if (!hasImprovement && !tile.hasRoad) continue;
    if (mapDistance(map, tile.coord, lair.position) > leashRadius) continue;
    const isStandingHere = tile.coord.q === from.q && tile.coord.r === from.r;
    if (!isStandingHere && !canEnter(tile.coord)) continue;
    // straight-line: candidate tiles are bounded inside the lair's local leash radius; routeNpcUnitFullTurn validates the actual path
    const dist = mapDistance(map, from, tile.coord);
    if (dist < bestDist || (dist === bestDist && best && (tile.coord.q < best.q || (tile.coord.q === best.q && tile.coord.r < best.r)))) {
      bestDist = dist;
      best = tile.coord;
    }
  }
  return best;
}

/** One lair's beasts act together: they strike the same target, close on it from different sides, and fall back hurt. */
function actPack(pack: readonly Unit[], view: BeastLairView, turn: PackTurn): void {
  const { map, lair, leashRadius, challenge, occupied, senses } = turn;
  const def = BEAST_DEFINITIONS[lair.beastId];
  const prey = view.foreignUnits.filter(unit => isAlive(unit) && !senses.isHidden(unit));
  const inReach = (beast: Unit, target: Unit) => mapDistance(map, target.position, beast.position) <= beastAttackRange(beast);
  const stateOf = new Map(pack.map(beast => [
    beast.id,
    classifyBeastState(beast.health, prey.some(target => inReach(beast, target)), prey.length > 0),
  ]));
  const focus = chooseFocusTarget(
    pack.filter(beast => stateOf.get(beast.id) === 'pack-engage'), prey, inReach, senses.forecast,
  );
  const attack = (beast: Unit, target: Unit) => turn.attackOrders.push({ attackerUnitId: beast.id, defenderUnitId: target.id });

  const canEnter = (coord: HexCoord): boolean => {
    const key = hexKey(coord);
    const tile = map.tiles[key];
    return Boolean(tile)
      && isTerrainPassableForBeast(def.unitType, tile!.terrain)
      && !occupied.has(key)
      && !turn.blockedHexKeys.has(key)
      && mapDistance(map, coord, lair.position) <= leashRadius;
  };
  const moveToward = (beast: Unit, goal: HexCoord): boolean => {
    const route = routeNpcUnitFullTurn(map, beast, goal, {
      canEnter,
      stopsOn: senses.zoneOfControlKeys(beast),
      // Wings pay one point a tile, whatever is under them.
      ...(def.flying ? { stepCost: () => 1 } : {}),
    });
    if (!route) return false;
    occupied.delete(hexKey(beast.position));
    occupied.set(hexKey(route.destination), beast.id);
    turn.moveOrders.push({
      unitId: beast.id,
      toCoord: route.destination,
      movementCost: route.cost,
      stoppedByZoneOfControl: route.stoppedByZoneOfControl,
    });
    return true;
  };

  const canProwlInfrastructure = lair.strength >= minRampageStrength(challenge);
  const claimed = new Set<string>();
  for (const beast of pack) {
    const state = stateOf.get(beast.id)!;
    const reachable = prey.filter(target => inReach(beast, target));
    const own = () => chooseFocusTarget([beast], reachable, inReach, senses.forecast);
    if (state === 'retreat-regen') {
      if (moveToward(beast, lair.position)) continue;
      // At bay: a beast that heals strikes only to kill; one that cannot heal defends its den while it can.
      const target = own();
      if (!target) continue;
      const outcome = senses.forecast(beast, target);
      if (outcome.attackerSurvived && (!def.regenPerTurn || !outcome.defenderSurvived)) attack(beast, target);
      continue;
    }
    if (state === 'pack-engage') {
      const target = focus && inReach(beast, focus) ? focus : own();
      if (!target) continue;
      // A hurt beast does not throw its life away: it breaks off when the blow back would kill it for no kill.
      if (beast.health < BEAST_WOUNDED_HEALTH) {
        const outcome = senses.forecast(beast, target);
        if (!outcome.attackerSurvived && outcome.defenderSurvived) {
          moveToward(beast, lair.position);
          continue;
        }
      }
      attack(beast, target);
      continue;
    }
    if (state === 'patrol-lair') {
      if (canProwlInfrastructure) {
        const targetTile = findNearestInfrastructureInLeash(map, lair, leashRadius, beast.position, canEnter);
        if (targetTile && (targetTile.q !== beast.position.q || targetTile.r !== beast.position.r)) {
          moveToward(beast, targetTile);
          continue;
        }
        if (targetTile) continue;
      }
      moveToward(beast, lair.position);
      continue;
    }
    const quarry = focus ?? nearestIntruder(map, prey, beast.position);
    if (!quarry) continue;
    const flank = mapNeighbors(map, quarry.position)
      .filter(coord => !claimed.has(hexKey(coord)) && canEnter(coord))
      // straight-line: each beast of a pack takes the side of its quarry nearest to it
      .sort((a, b) => mapDistance(map, beast.position, a) - mapDistance(map, beast.position, b) || a.q - b.q || a.r - b.r)[0];
    if (flank) claimed.add(hexKey(flank));
    if (!flank || !moveToward(beast, flank)) moveToward(beast, quarry.position);
  }
}

// ---- Slay rewards ----

export function isBeastUnit(unit: Pick<Unit, 'owner'>): boolean {
  return unit.owner === BEAST_OWNER;
}

export function getBeastHoardGold(def: BeastDefinition, era: number): number {
  // Tier base, +50% per era past the awaken era — late kills stay worthwhile
  const eraBonus = Math.max(0, era - def.awakenEra);
  return Math.round(def.hoardGoldBase * (1 + 0.5 * eraBonus));
}

export interface BeastSlainPayload {
  lairId: string;
  beastId: BeastId;
  slayerCivId: string;
  slayerUnitId: string;
  goldAwarded: number;
}

/**
 * The slay consequence: marks the lair slain, pays the hoard, queues the choice, heals the
 * victor. Returns a new GameState; never mutates the input.
 *
 * NOT a function callers invoke (#1014). It used to be "MUST be called from every path that
 * kills a beast", and only two of a dozen combat executors did, so an AI kill left the lair
 * `awake` and unpaid. `applyCombatOutcomeToState` -- the one function every executor already
 * funnels through -- now applies it for every unit the fight destroys and returns the payloads
 * as `beastsSlain`; the architecture test pins that nothing else imports this. Idempotent by
 * construction: once the beast is gone from `lair.unitIds` a second call is a no-op.
 */
export function recordBeastSlain(
  state: GameState,
  defeated: Unit,
  victor: Unit,
  bus?: EventBus,
): { state: GameState; slain?: BeastSlainPayload } {
  if (!isBeastUnit(defeated) || !state.beasts) return { state };

  const lair = Object.values(state.beasts.lairs).find(l => l.unitIds.includes(defeated.id));
  if (!lair) return { state };

  const remaining = lair.unitIds.filter(id => id !== defeated.id);
  if (remaining.length > 0) {
    const updatedLair: BeastLair = { ...lair, unitIds: remaining };
    return {
      state: { ...state, beasts: { ...state.beasts, lairs: { ...state.beasts.lairs, [lair.id]: updatedLair } } },
    };
  }

  const def = BEAST_DEFINITIONS[lair.beastId];
  const isApex = def.tier >= 4;
  const isChoiceTier = def.tier >= 2 && !isApex;
  const slayerCiv = state.civilizations[victor.owner];
  const slayerEra = resolveCivilizationEra(slayerCiv?.techState.completed ?? []);
  const gold = isChoiceTier || isApex ? 0 : getBeastHoardGold(def, slayerEra);
  const updatedLair: BeastLair = {
    ...lair, unitIds: [], status: 'slain', slainBy: victor.owner, slainTurn: state.turn,
  };

  let next: GameState = {
    ...state,
    beasts: { ...state.beasts, lairs: { ...state.beasts.lairs, [lair.id]: updatedLair } },
  };
  if (slayerCiv && gold > 0) {
    const safeSlayerGold = Number.isFinite(slayerCiv.gold) ? slayerCiv.gold : 0;
    next = withMajorCiv(next, victor.owner, current => ({ ...current, gold: safeSlayerGold + gold }));
  }
  if (isChoiceTier && slayerCiv) {
    next = {
      ...next,
      beasts: {
        ...next.beasts!,
        pendingHoardChoices: [...(next.beasts!.pendingHoardChoices ?? []), { lairId: lair.id, civId: victor.owner }],
      },
    };
  }

  let apexGold = 0;
  if (isApex && slayerCiv) {
    const baseGold = getBeastHoardGold(def, slayerEra);
    apexGold = baseGold * 2;
    const apexLore = Math.round(baseGold * 1.5);
    // Gold
    const civBeforeApex = requireMajorCiv(next.civilizations, victor.owner, 'recordBeastSlain');
    const safeGoldBeforeApex = Number.isFinite(civBeforeApex.gold) ? civBeforeApex.gold : 0;
    next = withMajorCiv(next, victor.owner, current => ({ ...current, gold: safeGoldBeforeApex + apexGold }));
    // Lore — with no active research to speed up, it pays its weight in gold (the
    // same fallback the hoard's lore choice uses) instead of evaporating.
    const civBeforeLore = requireMajorCiv(next.civilizations, victor.owner, 'recordBeastSlain');
    const safeGoldBeforeLore = Number.isFinite(civBeforeLore.gold) ? civBeforeLore.gold : 0;
    next = slayerCiv.techState.currentResearch
      ? published(bus, applyResearchGain(next, victor.owner, apexLore))
      : withMajorCiv(next, victor.owner, current => ({ ...current, gold: safeGoldBeforeLore + apexLore }));
    // Auto-claim trophy (skip choice panel)
    next = {
      ...next,
      beasts: {
        ...next.beasts!,
        lairs: { ...next.beasts!.lairs, [lair.id]: { ...requireIndex(next.beasts!.lairs, lair.id), status: 'claimed', claimedBy: victor.owner } },
      },
    };
    // Legendary veterancy for the slayer
    const topTier = requireIndex(VETERANCY_TIERS, VETERANCY_TIERS.length - 1);
    const hero = next.units[victor.id];
    if (hero) {
      next = withUnit(next, { ...hero, experience: Math.max(hero.experience, topTier.minExperience) });
    }
  }

  // Victory Feast: the slaying unit is fully healed
  const victorUnit = next.units[victor.id];
  if (victorUnit) {
    next = withUnit(next, { ...victorUnit, health: 100 });
  }

  const goldAwarded = isApex ? apexGold : gold;
  return {
    state: next,
    slain: slayerCiv
      ? { lairId: lair.id, beastId: lair.beastId, slayerCivId: victor.owner, slayerUnitId: victor.id, goldAwarded }
      : undefined,
  };
}

export interface HoardChoicePreview {
  gold: number;
  lore: number;
  trophyGoldPerTurn: number;
  beastName: string;
}

export function getHoardChoicePreview(state: GameState, lairId: string, civId?: string): HoardChoicePreview {
  const lair = requireIndex(state.beasts!.lairs, lairId);
  const def = BEAST_DEFINITIONS[lair.beastId];
  const recipientId = civId ?? lair.slainBy ?? state.currentPlayer;
  const era = resolveCivilizationEra(state.civilizations[recipientId]?.techState.completed ?? []);
  const baseGold = getBeastHoardGold(def, era);
  return {
    gold: baseGold * 2,
    lore: Math.round(baseGold * 1.5),
    trophyGoldPerTurn: getBeastTrophyGoldPerTurn(def.tier, era),
    beastName: def.name,
  };
}

/** Turns within which a trophy's gold must repay the hoard's gold option for the AI to take it. */
const AI_TROPHY_PAYBACK_TURNS = 20;

/**
 * An AI civ's choice from a beast hoard. A trophy pays gold every turn for the rest of the game, so the AI
 * takes it when it repays the gold option within `AI_TROPHY_PAYBACK_TURNS`; otherwise the gold. (Before,
 * every AI hoard was settled as gold.) Lore is never chosen: there is no shared rate of research to gold.
 */
export function chooseAiHoardChoice(preview: Pick<HoardChoicePreview, 'gold' | 'trophyGoldPerTurn'>): 'gold' | 'trophy' {
  return preview.trophyGoldPerTurn > 0 && preview.trophyGoldPerTurn * AI_TROPHY_PAYBACK_TURNS >= preview.gold
    ? 'trophy'
    : 'gold';
}
export function applyHoardChoice(
  state: GameState,
  lairId: string,
  civId: string,
  choice: BeastHoardChoice,
  bus?: EventBus,
): GameState {
  const beasts = state.beasts;
  const pending = beasts?.pendingHoardChoices?.find(p => p.lairId === lairId && p.civId === civId);
  if (!beasts || !pending) return state;

  const preview = getHoardChoicePreview(state, lairId, civId);
  const lair = requireIndex(beasts.lairs, lairId);
  const civ = state.civilizations[civId];
  if (!civ) return state;

  let next: GameState = {
    ...state,
    beasts: {
      ...beasts,
      pendingHoardChoices: (beasts.pendingHoardChoices ?? []).filter(
        p => !(p.lairId === lairId && p.civId === civId),
      ),
    },
  };

  if (choice === 'gold') {
    next = withMajorCiv(next, civId, current => ({
      ...current,
      gold: (Number.isFinite(current.gold) ? current.gold : 0) + preview.gold,
    }));
  } else if (choice === 'lore') {
    if (civ.techState.currentResearch) {
      next = published(bus, applyResearchGain(next, civId, preview.lore));
    } else {
      // The panel promises lore "speeds your current research"; with none active there
      // is no project to credit, so the prize pays its weight in gold — the same
      // fallback a village or a natural-wonder discovery uses — instead of banking
      // progress that startResearch later wipes (a chosen prize must never evaporate).
      next = withMajorCiv(next, civId, current => ({
        ...current,
        gold: (Number.isFinite(current.gold) ? current.gold : 0) + preview.lore,
      }));
    }
  } else {
    next = {
      ...next,
      beasts: {
        ...next.beasts!,
        lairs: { ...next.beasts!.lairs, [lairId]: { ...lair, status: 'claimed', claimedBy: civId } },
      },
    };
  }
  return next;
}

function isEliminatedCiv(state: Partial<Pick<GameState, 'civilizations'>>, civId: string): boolean {
  return state.civilizations?.[civId]?.isEliminated === true;
}

export function isCivUnitInBeastTerritory(state: GameState, civId: string): boolean {
  if (!state.beasts || state.beasts.mode === 'off' || isEliminatedCiv(state, civId)) return false;
  const awakeLairs = Object.values(state.beasts.lairs).filter(l => l.status === 'awake');
  if (awakeLairs.length === 0) return false;
  for (const unit of Object.values(state.units)) {
    if (unit.owner !== civId) continue;
    if (unit.transportId !== undefined || unit.airBase !== undefined) continue;
    if (typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0)) continue;
    for (const lair of awakeLairs) {
      if (mapDistance(state.map, unit.position, lair.position) <= getEffectiveBeastLeashRadius(lair.beastId, lair.strength, state.opponentChallenge)) {
        return true;
      }
    }
  }
  return false;
}

// Target-era hunt strength curves calibrated against the agreed #2333 Tier 2-3 band
// (25-45% 1v1 vs contemporary mainline unit, >=85% with a 2-3 unit hunting party).
const HUNT_LAND_STRENGTH_BY_ERA: readonly number[] = [
  0, 18, 30, 41, 44, 44, 54, 54, 54, 64, 64, 74, 74, 74,
];
const HUNT_NAVAL_STRENGTH_BY_ERA: readonly number[] = [
  0, 38, 38, 38, 38, 38, 40, 44, 52, 68, 72, 72, 72, 72,
];

export function computeHuntBeastStrength(def: { readonly id: string; readonly unitType: keyof typeof UNIT_DEFINITIONS; readonly navalOnly?: boolean }, targetEra: number): number {
  const baseStrength = UNIT_DEFINITIONS[def.unitType].strength;
  const clampedEra = Math.max(1, Math.min(13, Math.floor(targetEra)));
  if (def.id === 'dire_wolf') {
    // Tier-1 pack creature: scales modestly per era while remaining a pack threat, never tank-level solo.
    return Math.max(baseStrength, 12 + (clampedEra - 1) * 4);
  }
  const table = def.navalOnly ? HUNT_NAVAL_STRENGTH_BY_ERA : HUNT_LAND_STRENGTH_BY_ERA;
  return Math.max(baseStrength, table[clampedEra] ?? baseStrength);
}

// ---- #2333 F8: Widening territory warnings, infrastructure rampage, and wilderness respawns ----

/** Turns after a natural lair is slain (or last respawn) before a new wild lair can emerge. */
const LAIR_RESPAWN_COOLDOWN_STANDARD = 30;
const LAIR_RESPAWN_COOLDOWN_EXPLORER = 40;
/** From Industrial/Modern era onward, Tier 1 beasts stop respawning and active wild lairs tighten so beasts stay rare/mythic. */
const MODERN_BEAST_ERA = 8;
const MODERN_ACTIVE_LAIR_CAP = 3;

export interface BeastRampagePayload {
  lairId: string;
  beastId: BeastId;
  position: HexCoord;
  civId: string;
  destroyed: 'improvement' | 'road';
}

/**
 * Collect sorted unique major civ IDs whose roads, finished improvements, or living trade units
 * fall inside an expanded beast lair's hunting territory (#2333 F8).
 */
export function collectThreatenedCivIdsForLair(
  state: GameState,
  lair: BeastLair,
  radius: number,
): string[] {
  const threatened = new Set<string>();
  for (const tile of Object.values(state.map.tiles)) {
    if (!tile.owner || classifyOwner(tile.owner) !== 'major' || isEliminatedCiv(state, tile.owner)) continue;
    const hasImprovement = tile.improvement !== 'none' && tile.improvementTurnsLeft === 0;
    if (!hasImprovement && !tile.hasRoad) continue;
    if (mapDistance(state.map, tile.coord, lair.position) <= radius) {
      threatened.add(tile.owner);
    }
  }
  for (const unit of Object.values(state.units)) {
    if (classifyOwner(unit.owner) !== 'major' || isEliminatedCiv(state, unit.owner)) continue;
    if (!isTradeUnitType(unit.type) || !isAlive(unit) || unit.transportId !== undefined || unit.airBase !== undefined) continue;
    if (mapDistance(state.map, unit.position, lair.position) <= radius) {
      threatened.add(unit.owner);
    }
  }
  return [...threatened].sort();
}

/**
 * Ignored grown beasts (`strength >= 2`, or `>= 4` on Explorer) can pillage an unguarded civ
 * improvement or road they stand on, at most once per lair per turn (#2333 F8).
 * Never fires in `off` or `calm` mode, and never damages city tiles.
 */
export function applyBeastRampage(
  state: GameState,
  lair: BeastLair,
  mode: BeastsMode,
): { state: GameState; rampage?: BeastRampagePayload } {
  if (mode === 'off' || mode === 'calm' || lair.status !== 'awake') return { state };
  if (lair.strength < minRampageStrength(state.opponentChallenge)) return { state };

  const cityKeys = new Set(Object.values(state.cities).map(c => hexKey(c.position)));
  const orderedIds = [...lair.unitIds].sort();
  for (const unitId of orderedIds) {
    const beast = state.units[unitId];
    if (!beast || !isAlive(beast) || beast.transportId !== undefined || beast.airBase !== undefined) continue;
    const key = hexKey(beast.position);
    if (cityKeys.has(key)) continue;
    const tile = state.map.tiles[key];
    if (!tile || !tile.owner || classifyOwner(tile.owner) !== 'major' || isEliminatedCiv(state, tile.owner)) continue;
    const hasImprovement = tile.improvement !== 'none' && tile.improvementTurnsLeft === 0;
    if (!hasImprovement && !tile.hasRoad) continue;

    const destroyed: 'improvement' | 'road' = hasImprovement ? 'improvement' : 'road';
    const nextTile = destroyed === 'improvement'
      ? { ...tile, improvement: 'none' as const, improvementTurnsLeft: 0 }
      : { ...tile, hasRoad: false };
    return {
      state: {
        ...state,
        map: {
          ...state.map,
          tiles: { ...state.map.tiles, [key]: nextTile },
        },
      },
      rampage: {
        lairId: lair.id,
        beastId: lair.beastId,
        position: { ...beast.position },
        civId: tile.owner,
        destroyed,
      },
    };
  }
  return { state };
}

function isNaturalLair(lair: BeastLair): boolean {
  return !lair.id.startsWith('hunt-');
}

function resolveMedianLivingCivEra(state: GameState): number {
  const eras = Object.values(state.civilizations)
    .filter(civ => !civ.isEliminated)
    .map(civ => resolveCivilizationEra(civ.techState.completed))
    .sort((a, b) => a - b);
  if (eras.length === 0) return 1;
  return eras[Math.floor(eras.length / 2)] ?? 1;
}

/**
 * After a long cooldown since the last slain natural lair or respawn, spawn at most one dormant
 * wild lair in strictly unowned wilderness within the active cap (#2333 F8).
 * In modern eras (Era 8+), Tier 1 species stop respawning and the active cap tightens so beasts
 * remain rare, legendary encounters rather than endless late-game spam.
 */
export function tryRespawnWildBeastLair(
  state: GameState,
  seed: number,
  blockedHexKeys: ReadonlySet<string> = new Set(),
): BeastLair | undefined {
  const beasts = state.beasts;
  if (!beasts || beasts.mode === 'off') return undefined;

  const naturalLairs = Object.values(beasts.lairs).filter(isNaturalLair);
  const slainNatural = naturalLairs.filter(l => l.status === 'slain' || l.status === 'claimed');
  if (slainNatural.length === 0) return undefined;

  const activeNatural = naturalLairs.filter(l => l.status === 'dormant' || l.status === 'awake');
  const worldEra = resolveMedianLivingCivEra(state);
  const mapCap = LAIR_COUNTS[state.settings.mapSize];
  const activeCap = worldEra >= MODERN_BEAST_ERA ? Math.min(mapCap, MODERN_ACTIVE_LAIR_CAP) : mapCap;
  if (activeNatural.length >= activeCap) return undefined;

  const cooldown = state.opponentChallenge === 'explorer'
    ? LAIR_RESPAWN_COOLDOWN_EXPLORER
    : LAIR_RESPAWN_COOLDOWN_STANDARD;
  let lastEventTurn = beasts.lastRespawnTurn ?? 0;
  for (const lair of slainNatural) {
    if (lair.slainTurn !== undefined && lair.slainTurn > lastEventTurn) {
      lastEventTurn = lair.slainTurn;
    }
  }
  if (state.turn - lastEventTurn < cooldown) return undefined;

  const activeSpecies = new Set(activeNatural.map(l => l.beastId));
  const eligibleRoster = Object.values(BEAST_DEFINITIONS).filter(def => {
    if (activeSpecies.has(def.id)) return false;
    if (worldEra >= MODERN_BEAST_ERA && def.tier <= 1) return false;
    return true;
  });
  if (eligibleRoster.length === 0) return undefined;

  const rng = lehmerRng(mixSeed(seed ^ 0x517cc1b7));
  const shuffled = [...eligibleRoster];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [shuffled[i], shuffled[j]] = [requireIndex(shuffled, j), requireIndex(shuffled, i)];
  }

  const cityPositions = Object.values(state.cities).map(c => c.position);
  const occupiedKeys = new Set<string>();
  for (const unit of Object.values(state.units)) {
    if (!isAlive(unit) || unit.transportId !== undefined || unit.airBase !== undefined) continue;
    if (UNIT_DEFINITIONS[unit.type].domain !== 'air') occupiedKeys.add(hexKey(unit.position));
  }

  for (const def of shuffled) {
    const candidates = Object.values(state.map.tiles).filter(tile => {
      if (tile.owner !== null || tile.wonder !== null) return false;
      if (!def.habitatTerrains.includes(tile.terrain)) return false;
      const key = hexKey(tile.coord);
      if (occupiedKeys.has(key) || blockedHexKeys.has(key)) return false;
      if (!cityPositions.every(pos => mapDistance(state.map, tile.coord, pos) >= MIN_DISTANCE_FROM_START)) return false;
      if (!activeNatural.every(lair => mapDistance(state.map, tile.coord, lair.position) >= MIN_DISTANCE_BETWEEN_LAIRS)) return false;
      const localEra = resolveNeutralPressureEra(state, tile.coord) ?? worldEra;
      if (localEra >= MODERN_BEAST_ERA && def.tier <= 1) return false;
      return localEra + 1 >= def.awakenEra;
    });
    if (candidates.length === 0) continue;
    candidates.sort((a, b) => hexKey(a.coord).localeCompare(hexKey(b.coord)));
    const chosen = requireIndex(candidates, Math.floor(rng() * candidates.length));
    let id = `lair-${def.id}-t${state.turn}`;
    let suffix = 1;
    while (beasts.lairs[id]) {
      id = `lair-${def.id}-t${state.turn}-${suffix++}`;
    }
    return {
      id,
      beastId: def.id,
      position: { ...chosen.coord },
      status: 'dormant',
      strength: 0,
      unitIds: [],
    };
  }
  return undefined;
}
