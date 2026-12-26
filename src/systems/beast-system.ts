import { requireIndex } from '@/systems/record-entry';
import type { BeastLair, BeastsMode, GameMap, GameState, HexCoord, Unit, UnitType } from '@/core/types';
import { perceiveLocally, type BeastLairView } from './actor-perception';
import type { BeastHoardChoice, BeastId } from '@/core/types/world';
import type { EventBus } from '@/kernel/event-bus';
import { BEAST_DEFINITIONS, getBeastDefinitionByUnitType, type BeastDefinition } from '@/systems/beast-definitions';
import { firstStepOnOpenRoute, hexKey, mapDistance, mapNeighbors } from '@/kernel/hex-utils';
import { createRng } from '@/kernel/deterministic-rng';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { VETERANCY_TIERS } from '@/systems/veterancy-tiers';
import { resolveCivilizationEra } from '@/systems/tech-definitions';
import { applyResearchGain } from './tech-completion-system';
import { isOnAnotherLandmass } from './landmass-tagger';
import { lehmerRng } from '@/kernel/deterministic-rng';
export const BEAST_OWNER = 'beasts';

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

export interface BeastMoveOrder { unitId: string; toCoord: HexCoord }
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

function nearestIntruder(map: GameMap, view: BeastLairView, from: HexCoord): Unit | undefined {
  const elsewhere = (unit: Unit) => Number(isOnAnotherLandmass(map, from, unit.position));
  return [...view.foreignUnits]
    // straight-line: the nearest intruder within the leash, those on the beast's own landmass first
    .sort((a, b) => elsewhere(a) - elsewhere(b) || mapDistance(map, a.position, from) - mapDistance(map, b.position, from))[0];
}

export function processBeasts(
  lairs: BeastLair[],
  map: GameMap,
  intruderUnits: Unit[],
  beastUnits: Unit[],
  era: number | ((lair: BeastLair) => number),
  mode: BeastsMode,
  seed: number,
  // #994: hexes canonical movement legality would refuse to place a BEAST_OWNER unit on
  // (foreign city / barbarian camp / pirate coastal-enclave — `getBlockingMapEntityKeysForOwner`).
  // Optional, defaulting to none, so every pre-existing caller/test keeps its exact behavior;
  // `turn-manager.ts` is the one caller that must pass the real computed set.
  blockedHexKeys: ReadonlySet<string> = new Set(),
  // #419: all map occupants for spawn-tile exclusion, including owners the beast
  // does not attack (barbarians/pirates). Defaults to the pre-existing pair so
  // every other caller keeps its exact behavior.
  occupyingUnits: readonly Unit[] = [...beastUnits, ...intruderUnits],
): BeastProcessResult {
  const empty: BeastProcessResult = { updatedLairs: lairs, spawnOrders: [], moveOrders: [], attackOrders: [], awakenings: [], regenOrders: [] };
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

  for (const lair of lairs) {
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
  for (const beast of beastUnits) {
    if (typeof beast.health === 'number' && (!Number.isFinite(beast.health) || beast.health <= 0)) continue;
    const def = getBeastDefinitionByUnitType(beast.type);
    if (def?.regenPerTurn && beast.health < 100) {
      regenOrders.push({ unitId: beast.id, amount: def.regenPerTurn });
    }
  }

  if (mode === 'calm') {
    return { updatedLairs, spawnOrders, moveOrders: [], attackOrders: [], awakenings, regenOrders };
  }

  const lairByUnitId = new Map<string, BeastLair>();
  for (const lair of updatedLairs) for (const id of lair.unitIds) lairByUnitId.set(id, lair);

  for (const beast of beastUnits) {
    if (
      (typeof beast.health === 'number' && (!Number.isFinite(beast.health) || beast.health <= 0))
      || !Number.isFinite(beast.movementPointsLeft)
      || beast.movementPointsLeft <= 0
    ) continue;
    const lair = lairByUnitId.get(beast.id);
    if (!lair) continue;
    const def = BEAST_DEFINITIONS[lair.beastId];

    const inLeash = (c: HexCoord) => mapDistance(map, c, lair.position) <= def.leashRadius;
    const target = nearestIntruder(map, perceiveLocally('beast', map, intruderUnits, {
      actorId: lair.id,
      origins: [lair.position],
      radius: def.leashRadius,
      isOwn: owner => owner === BEAST_OWNER,
    }), beast.position);

    const attackRange = UNIT_DEFINITIONS[beast.type].attackProfile?.kind === 'ranged'
      ? UNIT_DEFINITIONS[beast.type].attackProfile!.range
      : 1;
    if (target && mapDistance(map, target.position, beast.position) <= attackRange) {
      attackOrders.push({ attackerUnitId: beast.id, defenderUnitId: target.id });
      continue;
    }

    const goal = target ? target.position : lair.position;
    if (hexKey(goal) === hexKey(beast.position)) continue;
    const step = chooseBeastStepToward(
      map,
      beast.position,
      goal,
      def.unitType,
      occupied,
      blockedHexKeys,
      inLeash,
    );
    if (step) {
      occupied.delete(hexKey(beast.position));
      occupied.set(hexKey(step), beast.id);
      moveOrders.push({ unitId: beast.id, toCoord: step });
    }
  }

  return { updatedLairs, spawnOrders, moveOrders, attackOrders, awakenings, regenOrders };
}

const BEAST_DETOUR_MAX_DEPTH = 6;
const BEAST_DETOUR_MAX_VISITED = 36;

export function chooseBeastStepToward(
  map: GameMap,
  from: HexCoord,
  goal: HexCoord,
  unitType: UnitType,
  occupied: ReadonlyMap<string, string>,
  blockedHexKeys: ReadonlySet<string>,
  inLeash: (coord: HexCoord) => boolean,
): HexCoord | null {
  const startDist = mapDistance(map, from, goal);
  if (startDist <= 0) return null;
  const isStepOpen = (coord: HexCoord): boolean => {
    const key = hexKey(coord);
    const tile = map.tiles[key];
    return Boolean(
      tile
      && isTerrainPassableForBeast(unitType, tile.terrain)
      && !occupied.has(key)
      && !blockedHexKeys.has(key)
      && inLeash(coord),
    );
  };
  const onRoute = firstStepOnOpenRoute(map, from, goal, isStepOpen);
  if (onRoute) return onRoute;

  const openStarts = mapNeighbors(map, from)
    .filter(isStepOpen)
    // straight-line: the fallback when no route inside the leash is found
    .sort((a, b) =>
      mapDistance(map, a, goal) - mapDistance(map, b, goal)
      || a.q - b.q
      || a.r - b.r);
  const direct = openStarts[0];
  if (direct && mapDistance(map, direct, goal) < startDist) {
    return direct;
  }
  if (openStarts.length === 0) return null;

  const visited = new Set<string>([hexKey(from)]);
  const queue: Array<{ coord: HexCoord; firstStep: HexCoord; depth: number }> = [];
  for (const step of openStarts) {
    visited.add(hexKey(step));
    queue.push({ coord: step, firstStep: step, depth: 1 });
  }

  let best: { firstStep: HexCoord; dist: number; depth: number } | null = null;
  let head = 0;
  while (head < queue.length && visited.size < BEAST_DETOUR_MAX_VISITED) {
    const current = requireIndex(queue, head++);
    if (current.depth >= BEAST_DETOUR_MAX_DEPTH) continue;
    const nextNeighbors = mapNeighbors(map, current.coord)
      // straight-line: neighbor order inside the bounded detour search
      .sort((a, b) =>
        mapDistance(map, a, goal) - mapDistance(map, b, goal)
        || a.q - b.q
        || a.r - b.r);
    for (const next of nextNeighbors) {
      const key = hexKey(next);
      if (visited.has(key)) continue;
      const isGoalTile = key === hexKey(goal);
      if (!isGoalTile && !isStepOpen(next)) continue;
      if (isGoalTile && !inLeash(next)) continue;
      visited.add(key);
      const nextDepth = current.depth + 1;
      const dist = mapDistance(map, next, goal);
      if (dist < startDist) {
        if (
          !best
          || dist < best.dist
          || (dist === best.dist && (nextDepth < best.depth
            || (nextDepth === best.depth && (current.firstStep.q < best.firstStep.q
              || (current.firstStep.q === best.firstStep.q && current.firstStep.r < best.firstStep.r)))))
        ) {
          best = { firstStep: current.firstStep, dist, depth: nextDepth };
        }
      }
      if (isGoalTile || visited.size >= BEAST_DETOUR_MAX_VISITED) break;
      queue.push({ coord: next, firstStep: current.firstStep, depth: nextDepth });
    }
  }
  return best?.firstStep ?? null;
}

// ---- Slay rewards ----

export function isBeastUnit(unit: Pick<Unit, 'owner'>): boolean {
  return unit.owner === BEAST_OWNER;
}

/**
 * Habitat concealment: a beast with concealedInHabitat is invisible to a viewer civ
 * while it stands on its habitat terrain and none of that civ's units are adjacent.
 * Mirrors isForestConcealedUnit (fog-of-war.ts) — keep the two consistent if either changes.
 */
export function isBeastConcealedFrom(
  beast: Unit,
  map: GameMap,
  viewerUnits: Array<Pick<Unit, 'position'>>,
): boolean {
  if (beast.owner !== BEAST_OWNER) return false;
  const def = getBeastDefinitionByUnitType(beast.type);
  if (!def?.concealedInHabitat) return false;
  const tile = map.tiles[hexKey(beast.position)];
  if (!tile || !def.habitatTerrains.includes(tile.terrain)) return false;
  return !viewerUnits.some(v => mapDistance(map, v.position, beast.position) === 1);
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
    next = {
      ...next,
      civilizations: {
        ...next.civilizations,
        [victor.owner]: { ...slayerCiv, gold: safeSlayerGold + gold },
      },
    };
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
    const civBeforeApex = requireIndex(next.civilizations, victor.owner);
    const safeGoldBeforeApex = Number.isFinite(civBeforeApex.gold) ? civBeforeApex.gold : 0;
    next = {
      ...next,
      civilizations: {
        ...next.civilizations,
        [victor.owner]: { ...civBeforeApex, gold: safeGoldBeforeApex + apexGold },
      },
    };
    // Lore — with no active research to speed up, it pays its weight in gold (the
    // same fallback the hoard's lore choice uses) instead of evaporating.
    const civBeforeLore = requireIndex(next.civilizations, victor.owner);
    const safeGoldBeforeLore = Number.isFinite(civBeforeLore.gold) ? civBeforeLore.gold : 0;
    next = slayerCiv.techState.currentResearch
      ? applyResearchGain(next, victor.owner, apexLore, bus)
      : {
          ...next,
          civilizations: {
            ...next.civilizations,
            [victor.owner]: { ...civBeforeLore, gold: safeGoldBeforeLore + apexLore },
          },
        };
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
      next = {
        ...next,
        units: { ...next.units, [victor.id]: { ...hero, experience: Math.max(hero.experience, topTier.minExperience) } },
      };
    }
  }

  // Victory Feast: the slaying unit is fully healed
  const victorUnit = next.units[victor.id];
  if (victorUnit) {
    next = { ...next, units: { ...next.units, [victor.id]: { ...victorUnit, health: 100 } } };
  }

  const goldAwarded = isApex ? apexGold : gold;
  return {
    state: next,
    slain: slayerCiv
      ? { lairId: lair.id, beastId: lair.beastId, slayerCivId: victor.owner, slayerUnitId: victor.id, goldAwarded }
      : undefined,
  };
}

const TROPHY_GOLD_PER_TURN: Record<number, number> = { 2: 3, 3: 5, 4: 8 };
export function getBeastTrophyGoldPerTurn(tier: number): number {
  return TROPHY_GOLD_PER_TURN[tier] ?? 0;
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
  const baseGold = getBeastHoardGold(def, resolveCivilizationEra(state.civilizations[recipientId]?.techState.completed ?? []));
  return {
    gold: baseGold * 2,
    lore: Math.round(baseGold * 1.5),
    trophyGoldPerTurn: getBeastTrophyGoldPerTurn(def.tier),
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

export function getClaimedTrophyGoldPerTurn(state: GameState, civId: string): number {
  if (!state.beasts) return 0;
  let total = 0;
  for (const lair of Object.values(state.beasts.lairs)) {
    if (lair.status === 'claimed' && lair.claimedBy === civId) {
      total += getBeastTrophyGoldPerTurn(BEAST_DEFINITIONS[lair.beastId].tier);
    }
  }
  return total;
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
    next = { ...next, civilizations: { ...next.civilizations, [civId]: { ...civ, gold: civ.gold + preview.gold } } };
  } else if (choice === 'lore') {
    if (civ.techState.currentResearch) {
      next = applyResearchGain(next, civId, preview.lore, bus);
    } else {
      // The panel promises lore "speeds your current research"; with none active there
      // is no project to credit, so the prize pays its weight in gold — the same
      // fallback a village or a natural-wonder discovery uses — instead of banking
      // progress that startResearch later wipes (a chosen prize must never evaporate).
      next = { ...next, civilizations: { ...next.civilizations, [civId]: { ...civ, gold: civ.gold + preview.lore } } };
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

export function isCivUnitInBeastTerritory(state: GameState, civId: string): boolean {
  if (!state.beasts || state.beasts.mode === 'off') return false;
  const awakeLairs = Object.values(state.beasts.lairs).filter(l => l.status === 'awake');
  if (awakeLairs.length === 0) return false;
  for (const unit of Object.values(state.units)) {
    if (unit.owner !== civId) continue;
    for (const lair of awakeLairs) {
      if (mapDistance(state.map, unit.position, lair.position) <= BEAST_DEFINITIONS[lair.beastId].leashRadius) return true;
    }
  }
  return false;
}
