import type { GameState, Unit } from '@/core/types';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { sortUnitsForStackPicker } from '@/domain/units';
import { getVisibility, getVisibleUnitsForPlayer, isUnitConcealedFrom } from '@/domain/visibility';
import { classifyOwner, isAlwaysHostilePair, isCrisisForceOwner, isPirateOwner } from '@/kernel/owner-kind';
import { selectDefenderForAttack } from '@/systems/combat-defense-strength';
import { resolveGeneralDefinition } from '@/systems/great-general-definitions';
import { getGeneralPresentation } from '@/systems/great-general-presentation';
import { civTypeToFaction } from './civilization-visual-family';
import type {
  RenderAssetDemand,
  RenderCityView,
  RenderPirateSpriteConfig,
  RenderSpriteDemandItem,
  RenderUnitRoleMarker,
  RenderUnitView,
} from './map-render-view.types';

function resolveDamageTier(unit: Pick<Unit, 'type' | 'health'>): 0 | 1 | 2 | 3 {
  const strength = UNIT_DEFINITIONS[unit.type].strength;
  if (strength === 0 || unit.health >= 76) return 0;
  if (unit.health >= 51) return 1;
  if (unit.health >= 26) return 2;
  return 3;
}

function resolveOwnerFaction(state: GameState, ownerId: string): string {
  if (isPirateOwner(ownerId)) return 'pirates';
  if (isCrisisForceOwner(ownerId)) return 'crisis';
  const civ = state.civilizations[ownerId];
  return civ ? civTypeToFaction(civ.civType) : ownerId;
}

function resolveOwnerColor(colorLookup: Readonly<Record<string, string>>, ownerId: string): string {
  const known = colorLookup[ownerId];
  if (known) return known;
  const role = classifyOwner(ownerId);
  if (role === 'barbarian') return '#8b4513';
  if (role === 'beast') return '#7a1f2b';
  if (role === 'pirate') return '#7f1d1d';
  if (role === 'rebel') return '#6b3f2a';
  return '#888';
}

function resolveRoleMarker(ownerId: string): RenderUnitRoleMarker {
  const role = classifyOwner(ownerId);
  if (role === 'minor') return 'diamond';
  if (role === 'barbarian' || role === 'rebel' || role === 'pirate') return 'chevron';
  return null;
}

function resolvePirateSpriteConfig(state: GameState, ownerId: string): RenderPirateSpriteConfig | undefined {
  const faction = state.pirates?.factions[ownerId];
  if (!faction) return undefined;
  const isApex = faction.behavior === 'besieging' || faction.behavior === 'blockading';
  return {
    mode: isApex ? 'blockade' : faction.behavior === 'raiding' ? 'raid' : 'patrol',
    tier: isApex ? 3 : faction.behavior === 'raiding' ? 2 : 1,
    stage: faction.maritimeStage,
  };
}

function resolveLastStandHoldColor(state: GameState, unit: Unit): string | undefined {
  const hold = unit.lastStandHold;
  if (!hold || state.turn > hold.expiresTurn) return undefined;
  const def = hold.generalDefinitionId ? resolveGeneralDefinition(state, hold.generalDefinitionId) : undefined;
  return def ? getGeneralPresentation(def).primary : '#9ec5ff';
}

export function projectRenderUnits(
  state: GameState,
  viewerId: string,
  colorLookup: Readonly<Record<string, string>>,
): Readonly<Record<string, RenderUnitView>> {
  const viewer = state.civilizations[viewerId];
  const viewerVisibility = viewer?.visibility;
  if (!viewerVisibility) return {};

  const visibleUnits = Object.values(getVisibleUnitsForPlayer(state.units, state, viewerId)).filter(unit =>
    !unit.transportId
    && !unit.airBase
    && getVisibility(viewerVisibility, unit.position) === 'visible'
    && !isUnitConcealedFrom(state, unit, viewerId),
  );

  // Pre-compute deterministic stack ordering per (tile, owner) so the renderer never touches raw state or combat defense helpers.
  const stacksByTileOwner = new Map<string, Unit[]>();
  for (const unit of visibleUnits) {
    const key = `${unit.position.q},${unit.position.r}::${unit.owner}`;
    const group = stacksByTileOwner.get(key) ?? [];
    group.push(unit);
    stacksByTileOwner.set(key, group);
  }

  const stackOrderById = new Map<string, number>();
  const defenseOrderById = new Map<string, number>();
  const viewerAtWarWith = viewer.diplomacy.atWarWith;

  for (const members of stacksByTileOwner.values()) {
    const first = members[0];
    if (!first) continue;
    const owner = first.owner;
    const sortedFriendly = owner === viewerId
      ? sortUnitsForStackPicker(members)
      : [...members].sort((a, b) => a.id.localeCompare(b.id));
    sortedFriendly.forEach((unit, idx) => {
      stackOrderById.set(unit.id, idx);
    });

    const hostile = owner !== viewerId && (
      isAlwaysHostilePair(viewerId, owner)
      || viewerAtWarWith.includes(owner)
    );
    if (hostile && members.length > 1) {
      const remaining = [...members];
      let rank = members.length;
      while (remaining.length > 0) {
        const picked = selectDefenderForAttack(remaining, state.map) ?? remaining[0];
        if (!picked) break;
        defenseOrderById.set(picked.id, rank--);
        const idx = remaining.indexOf(picked);
        if (idx >= 0) remaining.splice(idx, 1);
      }
    } else {
      sortedFriendly.forEach((unit, idx) => {
        defenseOrderById.set(unit.id, sortedFriendly.length - idx);
      });
    }
  }

  const units: Record<string, RenderUnitView> = {};
  for (const unit of visibleUnits) {
    const role = classifyOwner(unit.owner);
    const isOwn = unit.owner === viewerId;
    const isHostileToViewer = !isOwn && (
      isAlwaysHostilePair(viewerId, unit.owner)
      || viewerAtWarWith.includes(unit.owner)
    );
    const pirateSprite = resolvePirateSpriteConfig(state, unit.owner);
    const lastStandHoldColor = resolveLastStandHoldColor(state, unit);
    units[unit.id] = {
      id: unit.id,
      owner: unit.owner,
      type: unit.type,
      position: { ...unit.position },
      health: unit.health,
      isFortified: Boolean(unit.isFortified),
      isWorking: Boolean(unit.workerTask),
      faction: resolveOwnerFaction(state, unit.owner),
      color: resolveOwnerColor(colorLookup, unit.owner),
      role,
      roleMarker: resolveRoleMarker(unit.owner),
      spriteOwnerId: role === 'pirate' ? 'pirates' : unit.owner,
      damage: resolveDamageTier(unit),
      isOwn,
      isHostileToViewer,
      stackOrder: stackOrderById.get(unit.id) ?? 0,
      defenseOrder: defenseOrderById.get(unit.id) ?? 0,
      ...(pirateSprite ? { pirateSprite } : {}),
      ...(lastStandHoldColor ? { lastStandHoldColor } : {}),
    };
  }
  return units;
}

/**
 * Builds viewer-safe sprite warmup demand strictly from authorized entities:
 * - known major civ colors only (never unmet civs)
 * - visible units owned by a known major civ
 * - viewer's own visible cities' production queue heads only (never hidden/foreign queues)
 */
export function buildRenderAssetDemand(
  knownCivColors: Readonly<Record<string, string>>,
  units: Readonly<Record<string, RenderUnitView>>,
  cities: readonly RenderCityView[],
  viewerId: string,
): RenderAssetDemand {
  const seen = new Set<string>();
  const items: RenderSpriteDemandItem[] = [];
  const add = (id: string, civId: string): void => {
    if (!Object.hasOwn(knownCivColors, civId)) return;
    const key = `${id}:${civId}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ id, civId });
  };

  for (const unit of Object.values(units)) {
    add(unit.type, unit.owner);
  }
  for (const city of cities) {
    const live = city.liveDetails;
    if (!live || live.owner !== viewerId) continue;
    const head = live.productionQueue[0];
    if (head) add(head, live.owner);
  }
  return { civColors: knownCivColors, items };
}
