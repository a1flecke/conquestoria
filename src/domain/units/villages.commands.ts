import type { GameMap } from '@/domain/world';
import type { TechState } from '@/domain/research';
import type { TribalVillage, Unit } from './unit.types';
import type { HexCoord } from '@/kernel/hex';
import type { VillageOutcomeType } from '@/core/types/world';
import type { WorkingState } from '@/core/working-state';
import { replaceCity, updateMajorCiv } from '@/domain/civs';
import { applyResearchBonus, getEffectiveTechCost, TECH_TREE } from '@/domain/research';
import { recordLegendaryWonderDiscoverySite } from '@/domain/wonders';
import { createRng } from '@/kernel/deterministic-rng';
import { hexKey, mapDistance, mapNeighbors } from '@/kernel/hex-utils';
import { requireIndex } from '@/kernel/record-entry';
import { getBlockingMapEntityKeysForOwner } from './movement-legality.queries';
import { buildUnitOccupancy, getUnitIdsAtCoord } from './occupancy.queries';
import { createUnit, createUnitForCiv } from './unit-creation.commands';

const VILLAGE_COUNTS = { small: 8, medium: 12, large: 20 } as const;

const IMPASSABLE_TERRAIN = new Set(['ocean', 'coast', 'mountain']);

export function placeVillages(
  map: GameMap,
  startPositions: HexCoord[],
  mapSize: 'small' | 'medium' | 'large',
  seed: string,
): Record<string, TribalVillage> {
  const rng = createRng(seed + '-villages');
  const targetCount = VILLAGE_COUNTS[mapSize];
  const villages: Record<string, TribalVillage> = {};
  const placedPositions: HexCoord[] = [];

  // Collect passable land tiles
  const candidates: HexCoord[] = [];
  for (const tile of Object.values(map.tiles)) {
    if (IMPASSABLE_TERRAIN.has(tile.terrain)) continue;
    if (tile.wonder !== null) continue;
    candidates.push(tile.coord);
  }

  // Shuffle candidates
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [candidates[i], candidates[j]] = [requireIndex(candidates, j), requireIndex(candidates, i)];
  }

  for (const coord of candidates) {
    if (placedPositions.length >= targetCount) break;

    // Distance from starts
    if (!startPositions.every(sp => mapDistance(map, coord, sp) >= 4)) continue;

    // Distance from other villages
    if (!placedPositions.every(vp => mapDistance(map, coord, vp) >= 3)) continue;

    const id = `village-${placedPositions.length}`;
    villages[id] = { id, position: coord };
    placedPositions.push(coord);
  }

  return villages;
}

export function rollVillageOutcome(roll: number): VillageOutcomeType {
  if (roll < 0.25) return 'gold';
  if (roll < 0.45) return 'food';
  if (roll < 0.69) return 'science';
  if (roll < 0.84) return 'free_unit';
  if (roll < 0.85) return 'free_tech';
  if (roll < 0.95) return 'ambush';
  return 'illness';
}

function getCurrentResearchTech(techState: TechState) {
  return techState.currentResearch
    ? TECH_TREE.find(tech => tech.id === techState.currentResearch)
    : undefined;
}

function capVillageResearchBonus(techState: TechState, amount: number): number {
  const tech = getCurrentResearchTech(techState);
  if (!tech) return amount;

  const progress = Number.isFinite(techState.researchProgress) ? techState.researchProgress : 0;
  const remaining = getEffectiveTechCost(tech, techState.completed) - progress;
  if (remaining <= 1) return amount;
  return Math.min(amount, remaining - 1);
}

export function visitVillage(
  state: WorkingState,
  villageId: string,
  unit: Unit,
  rng: () => number,
): { outcome: VillageOutcomeType; message: string } {
  const village = state.tribalVillages[villageId];
  if (!village) return { outcome: 'gold', message: '' };
  if (!Number.isFinite(unit.health) || unit.health <= 0 || unit.transportId || unit.airBase) return { outcome: 'gold', message: '' };
  const civ = state.civilizations[unit.owner];
  if (!civ || civ.isEliminated) return { outcome: 'gold', message: '' };

  recordLegendaryWonderDiscoverySite(state, unit.owner, villageId, 'tribal-village', village.position);

  // Remove village
  delete state.tribalVillages[villageId];

  const outcome = rollVillageOutcome(rng());
  const rewardMultiplier = civ.civType === 'spain' ? 1.25 : 1;
  let message = '';

  switch (outcome) {
    case 'gold': {
      const amount = Math.round((25 + Math.floor(rng() * 26)) * rewardMultiplier); // 25-50
      updateMajorCiv(state, unit.owner, current => ({ ...current, gold: (Number.isFinite(current.gold) ? current.gold : 0) + amount }));
      message = `The villagers share their wealth! +${amount} gold.`;
      break;
    }
    case 'food': {
      const amount = Math.round((15 + Math.floor(rng() * 16)) * rewardMultiplier); // 15-30
      const citiesOwned = civ.cities;
      let nearestCity = null;
      let nearestDist = Infinity;
      for (const cityId of citiesOwned) {
        const city = state.cities[cityId];
        if (city && city.owner === unit.owner) {
          const d = mapDistance(state.map, village.position, city.position);
          if (d < nearestDist) {
            nearestDist = d;
            nearestCity = city;
          }
        }
      }
      if (nearestCity) {
        replaceCity(state, nearestCity.id, { food: (Number.isFinite(nearestCity.food) ? nearestCity.food : 0) + amount });
        message = `The villagers share food with ${nearestCity.name}! +${amount} food.`;
      } else {
        // Fallback: gold
        const goldAmount = Math.round((25 + Math.floor(rng() * 26)) * rewardMultiplier);
        updateMajorCiv(state, unit.owner, current => ({ ...current, gold: (Number.isFinite(current.gold) ? current.gold : 0) + goldAmount }));
        message = `The villagers share their wealth! +${goldAmount} gold.`;
      }
      break;
    }
    case 'science': {
      const amount = Math.round((4 + Math.floor(rng() * 5)) * rewardMultiplier); // 4-8
      if (civ.techState.currentResearch) {
        const tech = getCurrentResearchTech(civ.techState);
        const cappedAmount = capVillageResearchBonus(civ.techState, amount);
        const bonusResult = applyResearchBonus(civ.techState, cappedAmount);
        updateMajorCiv(state, unit.owner, current => ({ ...current, techState: bonusResult.state }));
        if (bonusResult.completedTech && tech) {
          message = `The villagers helped us finish ${tech.name}! +${cappedAmount} research.`;
        } else if (tech) {
          message = `The villagers taught us a little bit about ${tech.name}. `
            + `We are getting closer to understanding ${tech.name}. +${cappedAmount} research.`;
        } else {
          message = `The villagers share ancient knowledge! +${cappedAmount} research.`;
        }
      } else {
        // Fallback: gold
        const fallbackGold = Math.round(25 * rewardMultiplier);
        updateMajorCiv(state, unit.owner, current => ({ ...current, gold: (Number.isFinite(current.gold) ? current.gold : 0) + fallbackGold }));
        message = `The villagers share their wealth! +${fallbackGold} gold.`;
      }
      break;
    }
    case 'free_unit': {
      const unitType: 'scout' | 'warrior' = rng() < 0.5 ? 'scout' : 'warrior';
      const newUnit = createUnitForCiv(state, unitType, unit.owner, village.position, state.idCounters);
      state.units = { ...state.units, [newUnit.id]: newUnit };
      updateMajorCiv(state, unit.owner, current => ({ ...current, units: [...current.units, newUnit.id] }));
      message = `A ${unitType} joins your cause!`;
      break;
    }
    case 'free_tech': {
      const availableTechs = TECH_TREE.filter(t =>
        !civ.techState.completed.includes(t.id) &&
        t.prerequisites.every(p => civ.techState.completed.includes(p)),
      );
      if (availableTechs.length > 0) {
        const tech = requireIndex(availableTechs, Math.floor(rng() * availableTechs.length));
        if (civ.techState.currentResearch === tech.id) {
          const safeProgress = Number.isFinite(civ.techState.researchProgress) ? Math.max(0, civ.techState.researchProgress) : 0;
          const remainingCost = Math.max(0, getEffectiveTechCost(tech, civ.techState.completed) - safeProgress);
          updateMajorCiv(state, unit.owner, current => ({
            ...current,
            techState: applyResearchBonus({ ...current.techState, researchProgress: safeProgress }, remainingCost).state,
          }));
        } else {
          updateMajorCiv(state, unit.owner, current => ({ ...current,
            techState: {
              ...current.techState,
              completed: [...current.techState.completed, tech.id],
              researchQueue: current.techState.researchQueue.filter(techId => techId !== tech.id),
            },
          }));
        }
        message = `The villagers taught us ${tech.name}!`;
      } else {
        // Fallback: gold
        const fallbackGold = Math.round(50 * rewardMultiplier);
        updateMajorCiv(state, unit.owner, current => ({ ...current, gold: (Number.isFinite(current.gold) ? current.gold : 0) + fallbackGold }));
        message = `The villagers share their wealth! +${fallbackGold} gold.`;
      }
      break;
    }
    case 'ambush': {
      const neighbors = mapNeighbors(state.map, village.position);
      // #1480 follow-up: an ambush spawns barbarians by CREATION, which bypasses the
      // `validateUnitMove` stacking check that guards ordinary movement. Filtering on terrain
      // alone could therefore place a barbarian on top of an existing unit of another owner --
      // reproducibly two owners sharing one tile (`lh-hotseat-medium`, round 89: a barbarian
      // warrior created on `mc-samarkand`'s archer tile), which the
      // `no-illegal-blocking-occupancy` invariant correctly refuses. Exclude occupied hexes
      // (transported cargo and based aircraft are not map occupants, same exclusion
      // `barbarian-system.ts`'s own spawn filter uses) and every hex a barbarian owner cannot
      // stand on at all, so a creation-only spawn obeys the same rule as a move.
      const occupancy = buildUnitOccupancy(state.units);
      const barbarianBlockedHexes = getBlockingMapEntityKeysForOwner(state, 'barbarian');
      const passable = neighbors.filter(n => {
        const t = state.map.tiles[hexKey(n)];
        if (!t || IMPASSABLE_TERRAIN.has(t.terrain)) return false;
        if (barbarianBlockedHexes.has(hexKey(n))) return false;
        return getUnitIdsAtCoord(occupancy, n).length === 0;
      });
      const spawnCount = Math.min(1 + Math.floor(rng() * 2), passable.length); // 1-2
      for (let i = 0; i < spawnCount; i++) {
        const barbarian = createUnit('warrior', 'barbarian', requireIndex(passable, i), state.idCounters);
        state.units = { ...state.units, [barbarian.id]: barbarian };
      }
      message = spawnCount > 0
        ? 'It was a trap! Barbarian warriors ambush you!'
        : 'The village was abandoned... an eerie silence lingers.';
      break;
    }
    case 'illness': {
      const damage = 20 + Math.floor(rng() * 21); // 20-40
      const nextHealth = Number.isFinite(unit.health)
        ? (unit.health > 0 ? Math.max(1, unit.health - damage) : unit.health)
        : 1;
      state.units = { ...state.units, [unit.id]: { ...unit, health: nextHealth } };
      message = `Your unit contracts an illness! -${damage} HP.`;
      break;
    }
  }

  return { outcome, message };
}
