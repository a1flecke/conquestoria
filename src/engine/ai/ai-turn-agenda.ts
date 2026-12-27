import type { EventBus } from '@/kernel/event-bus';
import { requireMajorCiv } from '@/domain/civs';
import type { AIDecisionTrace } from './ai-decision-trace';
import type { City, Civilization, GameState, PersonalityTraits, Unit, UnitType } from './ai-game-records';
import type { CoordinatedOrders } from './ai-major-turn';
import type { NationalIntentPosture } from './ai-national-intent-posture';
import type { PreparedMajorCivPlan } from './ai-prepared-turn';

/** The records a step of the turn works on. */
export type { City, GameState, PersonalityTraits, Unit, UnitType };

/** What a unit is kept for this turn. Whoever holds it gives it its orders, and nobody else does. */
export type UnitHolder =
  | 'resettlement' | 'plan' | 'recovery' | 'upgrade'
  | 'founding' | 'worker' | 'missionary' | 'raider' | 'escort' | 'army' | 'transport'
  | 'home-guard' | 'homeward' | 'pathfinder' | 'resting' | 'explorer' | 'trader' | 'outpost' | 'spy' | 'garrison';

/**
 * Who may take a unit over from whom. The army moves before the plans do and counts their soldiers as its own; one it
 * told to stay where it is may still rest there or be modernized.
 */
const CALLS_UP: Partial<Readonly<Record<UnitHolder, readonly UnitHolder[]>>> = {
  escort: ['plan'],
  army: ['plan'],
  resting: ['army'],
  upgrade: ['army', 'escort', 'plan'],
  garrison: ['army', 'escort', 'home-guard', 'plan', 'recovery', 'upgrade'],
};

/**
 * One civilization's units and what each is kept for this turn (#2310). A unit has one holder; the first to claim it
 * keeps it, but for the takeovers in `CALLS_UP`.
 */
export interface UnitLedger {
  /** Takes those of `unitIds` that are free or may be taken over, and says which they were. */
  claim(unitIds: Iterable<string>, holder: UnitHolder): readonly string[];
  holderOf(unitId: string): UnitHolder | undefined;
  heldBy(...holders: readonly UnitHolder[]): Set<string>;
  /** Every unit somebody holds, but for the holders named. */
  held(...except: readonly UnitHolder[]): Set<string>;
}

export function createUnitLedger(): UnitLedger {
  const holders = new Map<string, UnitHolder>();
  return {
    claim(unitIds, holder) {
      const granted = [...unitIds].filter(id => {
        const now = holders.get(id);
        return now === undefined || now === holder || CALLS_UP[holder]?.includes(now);
      });
      for (const id of granted) holders.set(id, holder);
      return granted;
    },
    holderOf: unitId => holders.get(unitId),
    heldBy: (...wanted) => new Set([...holders].filter(([, holder]) => wanted.includes(holder)).map(([id]) => id)),
    held: (...except) => new Set([...holders].filter(([, holder]) => !except.includes(holder)).map(([id]) => id)),
  };
}

/** What one step of the turn found out that a later one needs. */
export interface TurnFindings {
  /** What the army did, once it has moved. */
  army: CoordinatedOrders | undefined;
  primaryPlanMadeProgress: boolean;
  readonly traces: AIDecisionTrace[];
}

/** What every step of one civilization's turn reads. */
export interface AITurn {
  readonly civId: string;
  readonly bus: EventBus;
  readonly personality: PersonalityTraits;
  readonly posture: NationalIntentPosture;
  readonly prepared: PreparedMajorCivPlan;
  readonly units: UnitLedger;
  readonly findings: TurnFindings;
}

export type AITurnStep = (state: GameState, turn: AITurn) => GameState;

/** One entry of the turn's agenda: what is done, and whose units it may give orders to. */
export interface AgendaItem {
  readonly name: string;
  readonly run: AITurnStep;
  /** A step that names no holder orders no unit. */
  readonly orders?: readonly UnitHolder[];
}

/** The civilization whose turn it is; its record is there for as long as its turn lasts. */
export function ownCiv(state: GameState, civId: string): Civilization {
  return requireMajorCiv(state.civilizations, civId, 'AI turn');
}
