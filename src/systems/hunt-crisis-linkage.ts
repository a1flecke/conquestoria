import type { ActiveCrisis, GameState } from '@/core/types';
import { classifyOwner, isMajorCivOwner } from '@/kernel/owner-kind';

// Shared by combat-reward-system.ts (beast/pirate kills) and barbarian-system.ts (camp
// destruction) to record which civ actually slew a Hunt crisis's foe — "any civilization
// may claim the hunt" per the crisis design. Deliberately its own leaf module (only
// depends on core/types + owner-kind) so both of those systems can call it without
// creating an import cycle through crisis-system.ts, which already depends on both.
//
// killerCivId must be an actual major-civ id (isMajorCivOwner) or we deliberately leave
// lastHuntKillerCivId untouched. Hostility rules allow barbarians/beasts/pirates/minor
// civs to fight each other, so a hunt's foe can in principle be killed by a non-major
// entity; recording that id here would make `state.civilizations[lastHuntKillerCivId]`
// undefined in crisis-system.ts's resolution step, silently dropping BOTH the feast
// reward and the "fall back to the target civ" rule (the fallback only triggers when
// lastHuntKillerCivId is `undefined`, not when it's set to something invalid).

function isLivingMajorKiller(state: GameState, killerCivId: string): boolean {
  if (!isMajorCivOwner(killerCivId)) return false;
  const killer = state.civilizations[killerCivId];
  return Boolean(killer && !killer.isEliminated);
}

/**
 * All beast unit ids belonging to a beast-hunt crisis (supporting multi-unit packs such as
 * Dire Pack via `hunt-lair-${crisis.id}` while falling back to `crisis.huntEntityId` for
 * legacy saves and unit-only fixtures).
 */
export function getHuntBeastUnitIds(
  state: Readonly<GameState>,
  crisis: Pick<ActiveCrisis, 'id' | 'huntEntityId'>,
): readonly string[] {
  const lair = state.beasts?.lairs[`hunt-lair-${crisis.id}`];
  if (lair && lair.unitIds.length > 0) return lair.unitIds;
  return crisis.huntEntityId ? [crisis.huntEntityId] : [];
}

export function recordHuntKillerIfApplicable(
  state: GameState,
  defeatedUnitId: string,
  defeatedOwnerId: string,
  killerCivId: string,
): GameState {
  const kind = classifyOwner(defeatedOwnerId);
  if (kind !== 'beast' && kind !== 'pirate') return state;
  if (!isLivingMajorKiller(state, killerCivId)) return state;
  for (const [crisisId, crisis] of Object.entries(state.activeCrises ?? {})) {
    if (crisis.archetype !== 'hunt' || !crisis.huntEntityId) continue;
    const isMatch = kind === 'beast'
      ? getHuntBeastUnitIds(state, crisis).includes(defeatedUnitId)
      : state.pirateFleets?.[crisis.huntEntityId]?.unitId === defeatedUnitId;
    if (!isMatch) continue;
    return {
      ...state,
      activeCrises: { ...state.activeCrises, [crisisId]: { ...crisis, lastHuntKillerCivId: killerCivId } },
    };
  }
  return state;
}

export function recordHuntCampKillerIfApplicable(
  state: GameState,
  campId: string,
  killerCivId: string,
): GameState {
  if (!isLivingMajorKiller(state, killerCivId)) return state;
  for (const [crisisId, crisis] of Object.entries(state.activeCrises ?? {})) {
    if (crisis.archetype === 'hunt' && crisis.huntEntityId === campId) {
      return {
        ...state,
        activeCrises: { ...state.activeCrises, [crisisId]: { ...crisis, lastHuntKillerCivId: killerCivId } },
      };
    }
  }
  return state;
}
