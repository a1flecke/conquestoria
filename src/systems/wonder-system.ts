import type { WorkingState } from '@/core/working-state';
import type { Draft } from '@/kernel/immutability';
import { updateMajorCiv } from '@/systems/civilization-liveness';
import { requireIndex } from '@/systems/record-entry';
import type { GameMap, HexCoord, HexTile, ResourceYield } from '@/core/types';
import { WONDER_DEFINITIONS, getWonderDefinition } from './wonder-definitions';
import { hexKey, mapDistance, mapNeighbors } from '@/kernel/hex-utils';
import { createRng } from '@/kernel/deterministic-rng';
import { applyResearchBonus } from './tech-system';
import { recordLegendaryWonderDiscoverySite } from './legendary-wonder-history';
import { getOwnedCities, replaceCity } from './city-ownership';

const WONDER_COUNTS = { small: 5, medium: 8, large: 15 } as const;

function shuffle<T>(arr: T[], rng: () => number): T[] {
  const result = [...arr];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [result[i], result[j]] = [requireIndex(result, j), requireIndex(result, i)];
  }
  return result;
}

export function placeWonders(
  map: Draft<GameMap>,
  startPositions: HexCoord[],
  mapSize: 'small' | 'medium' | 'large',
  seed: string,
): HexCoord[] {
  const rng = createRng(seed + '-wonders');
  const targetCount = WONDER_COUNTS[mapSize];
  const shuffled = shuffle(WONDER_DEFINITIONS, rng);

  const placedPositions: HexCoord[] = [];

  for (const wonder of shuffled) {
    if (placedPositions.length >= targetCount) break;

    // Find candidate tiles matching this wonder's valid terrain
    const candidates: HexCoord[] = [];
    for (const tile of Object.values(map.tiles)) {
      if (!wonder.validTerrain.includes(tile.terrain)) continue;
      if (tile.wonder !== null) continue;

      // Distance from start positions — measured with the seam-aware distance: every
      // generator wraps horizontally, so a wonder "6 raw tiles" from a start can sit
      // 3 tiles away around the seam.
      const farEnoughFromStarts = startPositions.every(
        sp => mapDistance(map, tile.coord, sp) >= 6,
      );
      if (!farEnoughFromStarts) continue;

      // Distance from other wonders, seam-aware for the same reason.
      const farEnoughFromWonders = placedPositions.every(
        wp => mapDistance(map, tile.coord, wp) >= 8,
      );
      if (!farEnoughFromWonders) continue;

      candidates.push(tile.coord);
    }

    if (candidates.length === 0) continue;

    // Pick a random candidate
    const chosen = requireIndex(candidates, Math.floor(rng() * candidates.length));
    const tile = requireIndex(map.tiles, hexKey(chosen));
    tile.wonder = wonder.id;
    tile.resource = null; // Wonder replaces resource
    placedPositions.push(chosen);
  }

  return placedPositions;
}

export function processWonderDiscovery(
  state: WorkingState,
  civId: string,
  wonderId: string,
): boolean {
  const wonder = getWonderDefinition(wonderId);
  const civ = state.civilizations[civId];
  if (!wonder || !civ || civ.isEliminated) return false;

  // Track all discoverers
  const discoverers = state.wonderDiscoverers[wonderId] ?? [];
  if (discoverers.includes(civId)) return false;
  state.wonderDiscoverers[wonderId] = [...discoverers, civId];

  const wonderPosition = Object.values(state.map.tiles).find(tile => tile.wonder === wonderId)?.coord ?? { q: 0, r: 0 };
  recordLegendaryWonderDiscoverySite(state, civId, wonderId, 'natural-wonder', wonderPosition);

  const isFirst = !(wonderId in state.discoveredWonders);

  if (isFirst) {
    state.discoveredWonders[wonderId] = civId;

    // Grant discovery bonus
    const rewardMultiplier = civ.civType === 'spain' ? 1.25 : 1;
    const scaledAmount = Math.round(wonder.discoveryBonus.amount * rewardMultiplier);
    switch (wonder.discoveryBonus.type) {
      case 'gold':
        updateMajorCiv(state, civId, current => ({ ...current, gold: (Number.isFinite(current.gold) ? current.gold : 0) + scaledAmount }));
        break;
      case 'science':
        if (civ.techState.currentResearch) {
          const bonusResult = applyResearchBonus(civ.techState, scaledAmount);
          updateMajorCiv(state, civId, current => ({ ...current, techState: bonusResult.state }));
        } else {
          // Fallback: convert to gold if no active research
          updateMajorCiv(state, civId, current => ({ ...current, gold: (Number.isFinite(current.gold) ? current.gold : 0) + scaledAmount }));
        }
        break;
      case 'production': {
        // Find the wonder's position on the map
        // Find nearest city to the wonder
        let nearestCity = null;
        let nearestDist = Infinity;
        for (const city of getOwnedCities(state, civId)) {
          const dist = mapDistance(state.map, wonderPosition, city.position);
          if (dist < nearestDist) {
            nearestDist = dist;
            nearestCity = city;
          }
        }

        if (nearestCity) {
          replaceCity(state, nearestCity.id, { productionProgress: nearestCity.productionProgress + scaledAmount });
        }
        break;
      }
    }
  }

  return isFirst;
}

export function getWonderYieldBonus(wonderId: string): ResourceYield {
  const wonder = getWonderDefinition(wonderId);
  if (!wonder) return { food: 0, production: 0, gold: 0, science: 0 };
  return { ...wonder.yields };
}

interface EruptionResult {
  wonderId: string;
  position: HexCoord;
  tilesAffected: HexCoord[];
}

export function processWonderEffects(state: WorkingState, rng: () => number): EruptionResult[] {
  const eruptions: EruptionResult[] = [];
  const effectRng = rng;

  for (const tile of Object.values(state.map.tiles)) {
    if (!tile.wonder) continue;
    const wonder = getWonderDefinition(tile.wonder);
    if (!wonder) continue;

    switch (wonder.effect.type) {
      case 'healing': {
        const { hpPerTurn } = wonder.effect;
        const healed = Object.values(state.units)
          .filter(unit => !unit.transportId
            && !unit.airBase
            && unit.health > 0
            && !state.civilizations[unit.owner]?.isEliminated
            && hexKey(unit.position) === hexKey(tile.coord)
            && unit.health < 100)
          .map(unit => [unit.id, { ...unit, health: Math.min(100, unit.health + hpPerTurn) }] as const);
        if (healed.length > 0) state.units = { ...state.units, ...Object.fromEntries(healed) };
        break;
      }
      case 'eruption': {
        if (effectRng() < wonder.effect.chance) {
          const affected: HexCoord[] = [];
          const destroyed: Record<string, HexTile> = {};
          const neighbors = mapNeighbors(state.map, tile.coord);
          for (const n of neighbors) {
            const nTile = state.map.tiles[hexKey(n)];
            if (nTile && nTile.improvement !== 'none') {
              destroyed[hexKey(n)] = { ...nTile, improvement: 'none', improvementTurnsLeft: 0, improvementOwner: undefined };
              affected.push(n);
            }
          }
          if (affected.length > 0) {
            state.map = { ...state.map, tiles: { ...state.map.tiles, ...destroyed } };
            eruptions.push({ wonderId: tile.wonder, position: tile.coord, tilesAffected: affected });
          }
        }
        break;
      }
      // Read-only effects are applied where they are read (tile yields, combat, visibility).
      case 'vision':
      case 'combat_bonus':
      case 'adjacent_yield_bonus':
      case 'none':
        break;
    }
  }

  return eruptions;
}

export function getWonderVisionBonus(wonderId: string | null): number {
  if (!wonderId) return 0;
  const wonder = getWonderDefinition(wonderId);
  if (!wonder || wonder.effect.type !== 'vision') return 0;
  return wonder.effect.bonus;
}

export function getWonderCombatBonus(wonderId: string | null): number {
  if (!wonderId) return 0;
  const wonder = getWonderDefinition(wonderId);
  if (!wonder || wonder.effect.type !== 'combat_bonus') return 0;
  return wonder.effect.defenseBonus;
}
