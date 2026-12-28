import type { GameState, HexCoord, Unit } from '@/core/types';
import { isAtWar } from '@/domain/civs';
import { getFortificationPlacement } from '@/domain/resources';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { isVisible } from '@/domain/visibility';
import { UNIT_DEFINITIONS } from '@/domain/roster';

export interface FortificationTier {
  id: 'fort' | 'citadel';
  label: 'Fort' | 'Citadel';
  multiplier: number;
}

const FORT_TIER: FortificationTier = {
  id: 'fort',
  label: 'Fort',
  multiplier: 1.1,
};

const CITADEL_TIER: FortificationTier = {
  id: 'citadel',
  label: 'Citadel',
  multiplier: 1.2,
};

/** Citadel is derived from technology; the saved tile improvement remains `fort`. */
export function getFortificationTier(completedTechs: readonly string[]): FortificationTier {
  return completedTechs.includes('fortification-engineering') ? CITADEL_TIER : FORT_TIER;
}

export interface FortificationDefense {
  multiplier: number;
  label?: string;
}

/** One deterministic, viewer-scoped frontier target for an AI Worker. */
export function findFortificationCandidate(state: GameState, ownerId: string): { coord: HexCoord } | null {
  const civ = state.civilizations[ownerId];
  if (!civ || civ.isEliminated) return null;
  const completedTechs = civ.techState.completed;
  if (!completedTechs.includes('fortresses')) return null;
  const ownerVisibility = civ.visibility;
  const threats = Object.values(state.units).filter(unit => {
    if (unit.airBase || (typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0)) || state.civilizations[unit.owner]?.isEliminated) return false;
    if (unit.owner === ownerId || unit.transportId || UNIT_DEFINITIONS[unit.type].strength <= 0) return false;
    const diplomacy = state.civilizations[ownerId]?.diplomacy;
    const unitCiv = state.civilizations[unit.owner];
    const isHostileWorldActor = unit.owner === 'barbarian'
      || unit.owner === 'rebels'
      || unit.owner === 'beasts'
      || unit.owner === 'pirate'
      || unit.owner.startsWith('pirate-')
      || unit.owner === 'crisis-force';
    const atWar = Boolean(diplomacy && isAtWar(diplomacy, unit.owner))
      || Boolean(unitCiv && isAtWar(unitCiv.diplomacy, ownerId));
    if (!isHostileWorldActor && !atWar) return false;
    return isVisible(ownerVisibility, unit.position);
  });
  if (threats.length === 0) return null;
  const candidates = Object.values(state.map.tiles)
    .filter(tile => {
      const placement = getFortificationPlacement(state, ownerId, tile.coord);
      return placement.ok && placement.isFrontier;
    })
    .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)));
  for (const candidate of candidates) {
    const threatened = threats.some(threat => (mapDistance(state.map, candidate.coord, threat.position)) <= 2);
    if (threatened) return { coord: { ...candidate.coord } };
  }
  return null;
}

export function resolveFortificationDefense(
  state: Pick<GameState, 'map' | 'civilizations'>,
  defender: Unit,
  attacker: Unit,
): FortificationDefense {
  const tile = state.map.tiles[hexKey(defender.position)];
  const defenderDefinition = UNIT_DEFINITIONS[defender.type];
  if (!tile || tile.improvement !== 'fort' || !Number.isFinite(tile.improvementTurnsLeft) || tile.improvementTurnsLeft > 0 || tile.owner !== defender.owner
    || state.civilizations[defender.owner]?.isEliminated
    || defender.transportId || defender.airBase || defender.health <= 0 || Number.isNaN(defender.health) || defender.health === Number.POSITIVE_INFINITY
    || defenderDefinition.domain === 'naval' || defenderDefinition.domain === 'air' || defenderDefinition.strength <= 0) return { multiplier: 1 };
  const tier = getFortificationTier(state.civilizations[defender.owner]?.techState.completed ?? []);
  const penetration = UNIT_DEFINITIONS[attacker.type].fortificationPenetration ?? 1;
  const multiplier = 1 + (tier.multiplier - 1) * penetration;
  const penetrated = penetration !== 1;
  return { multiplier, label: `${tier.label} +${Math.round((tier.multiplier - 1) * 100)}%${penetrated ? ` (${Math.round((1 - penetration) * 100)}% penetrated)` : ''}` };
}
