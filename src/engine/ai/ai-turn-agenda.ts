import type { City, Civilization, GameState, PersonalityTraits, Unit, UnitType } from '@/core/types';
import type { EventBus } from '@/kernel/event-bus';
import { requireMajorCiv } from '@/domain/civs';
import type { NationalIntentPosture } from './ai-national-intent-posture';
import type { PreparedMajorCivPlan } from './ai-prepared-turn';

/** The records a step of the turn works on. */
export type { City, GameState, PersonalityTraits, Unit, UnitType };

/** Who holds a unit this turn. */
export type UnitHolder =
  | 'resettlement' | 'plan' | 'recovery' | 'upgrade'
  | 'founding' | 'crisis-work' | 'escort' | 'army' | 'home-guard' | 'homeward' | 'pathfinder';

export interface UnitLedger {
  hold(unitIds: Iterable<string>, holder: UnitHolder): void;
  heldBy(...holders: readonly UnitHolder[]): Set<string>;
  isHeldBy(unitId: string, ...holders: readonly UnitHolder[]): boolean;
}

export function createUnitLedger(): UnitLedger {
  const byHolder = new Map<UnitHolder, Set<string>>();
  return {
    hold(unitIds, holder) {
      const held = byHolder.get(holder) ?? new Set<string>();
      for (const id of unitIds) held.add(id);
      byHolder.set(holder, held);
    },
    heldBy: (...holders) => new Set(holders.flatMap(holder => [...byHolder.get(holder) ?? []])),
    isHeldBy: (unitId, ...holders) => holders.some(holder => byHolder.get(holder)?.has(unitId)),
  };
}

/** What every step of one civilization's turn reads. The steps themselves only pass the state on. */
export interface AITurn {
  readonly civId: string;
  readonly bus: EventBus;
  readonly personality: PersonalityTraits;
  readonly posture: NationalIntentPosture;
  readonly prepared: PreparedMajorCivPlan;
  readonly units: UnitLedger;
}

export type AITurnStep = (state: GameState, turn: AITurn) => GameState;

/** The civilization whose turn it is; its record is there for as long as its turn lasts. */
export function ownCiv(state: GameState, civId: string): Civilization {
  return requireMajorCiv(state.civilizations, civId, 'AI turn');
}
