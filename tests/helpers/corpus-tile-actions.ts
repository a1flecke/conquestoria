import { workingStateOf } from '@/core/working-state';
import { owned, ownedAll } from './owned-state';
import { expect } from 'vitest';
import type { GameState } from '@/core/types';
import { normalizeOpponentAIState } from '@/engine/ai/opponent-ai-state';
import { hexKey } from '@/kernel/hex-utils';
import { RESOURCE_OUTPOST_BUILD_TURNS } from '@/domain/resources/tile-improvements.catalog';
import { applyPillageToState, getPillagePreview } from '@/domain/logistics/pillage.commands';
import { deepFreeze } from '@/kernel/published-state-freeze';
import { getCityTerritoryKeys, getOutpostSiteDenial, resolveOutpostFounding } from '@/domain/resources/resource-access.queries';
import { performEstablishOutpost } from '@/domain/units/outpost.commands';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { buildSpawnPlacementIndex, isLegalSpawnTile } from '@/domain/units/spawn-placement.queries';
import type { CorpusActionFamily } from './corpus-action-families';
import { fixtureValue } from './fixture-value';

// Expeditions are consumed on success. Put one at a real researched resource
// and a warrior on an abandoned road without changing ownership or technology.
export function tileActionVariant(snapshot: GameState): GameState {
  const state = workingStateOf(snapshot);
  const tiles = Object.values(state.map.tiles).filter(t => !t.owner);
  for (const civ of ownedAll(state.civilizations)) {
    if (civ.isEliminated) continue;
    const claimant = {
      civId: civ.id, completedTechs: civ.techState.completed,
      cityTerritoryKeys: getCityTerritoryKeys(state, civ.cities),
    };
    for (const unitType of ['expedition', 'warrior'] as const) {
      const index = buildSpawnPlacementIndex(state, civ.id);
      const tile = tiles.find(t => (unitType === 'expedition'
        ? !getOutpostSiteDenial(t, claimant, hexKey(t.coord))
        : t.improvement === 'none' && !t.resource)
        && isLegalSpawnTile(state, { unitType, ownerId: civ.id, stacking: 'empty-only' }, t.coord, index));
      if (!tile) continue;
      if (unitType === 'warrior') owned(state, 'map').tiles[hexKey(tile.coord)]!.hasRoad = true;
      const unit = createUnit(unitType, civ.id, tile.coord, state.idCounters);
      state.units[unit.id] = unit;
      civ.units.push(unit.id);
    }
  }
  return state;
}

export const pillage: CorpusActionFamily = {
  family: 'Pillage',
  probes: (state, actorId) => Object.values(state.units).filter(unit => unit.owner === actorId).map(unit => {
    const preview = getPillagePreview(state, unit.id);
    return {
      label: actorId + ' pillages with ' + unit.id,
      // The player can confirm a declaration first. A direct command cannot.
      offered: preview.ok && !preview.requiresWar,
      execute() {
        const result = applyPillageToState(state, unit.id);
        if (!result.ok) {
          expect(result.state === state).toBe(true);
          expect(result.reason).toBe(preview.ok ? 'not-at-war' : preview.reason);
        } else if (preview.ok) {
          const tile = fixtureValue(result.state.map.tiles[preview.tileKey]);
          expect(tile.hasRoad).toBe(false);
          expect(tile.improvement).toBe(preview.improvement ? 'none' : preview.tile.improvement);
          expect(result.state.civilizations[actorId]?.gold).toBe(fixtureValue(state.civilizations[actorId]).gold + preview.gold);
          expect(result.state.units[unit.id]).toMatchObject({ hasActed: true, movementPointsLeft: 0 });
          const next = deepFreeze(result.state);
          expect(applyPillageToState(next, unit.id).state === next).toBe(true);
        }
        return result;
      },
    };
  }),
};

export const outpost: CorpusActionFamily = {
  family: 'Expedition outpost',
  probes: (state, actorId) => Object.values(state.units).filter(unit => unit.owner === actorId).map(unit => ({
    label: actorId + ' establishes outpost with ' + unit.id,
    offered: resolveOutpostFounding(state, { civId: actorId, unitId: unit.id }).ok,
    execute() {
      const intent = { civId: actorId, unitId: unit.id };
      const result = performEstablishOutpost(state, intent);
      if (!result.ok) return result;
      const next = result.state;
      expect(next.units[unit.id]).toBeUndefined();
      expect(next.civilizations[actorId]?.units).not.toContain(unit.id);
      expect(next.map.tiles[hexKey(unit.position)]).toMatchObject({
        owner: actorId, improvement: 'resource_outpost', improvementTurnsLeft: RESOURCE_OUTPOST_BUILD_TURNS,
      });
      const repeated = performEstablishOutpost(deepFreeze(next), intent);
      expect(repeated.ok).toBe(false);
      expect(repeated.state).toBe(next);
      // The expedition is spent, and an AI's plan may still list it. Unit removal leaves that to the next AI round,
      // which starts with this normalization; the portfolio invariant holds from there (`unit-removal.commands.ts`).
      return { ok: true, state: normalizeOpponentAIState(next) };
    },
  })),
};
