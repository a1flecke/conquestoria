import type { CaptureKind } from '@/core/types/combat';
import type { PirateActionEvent } from '@/core/pirate-state';
import type { buildCombatPresentation } from '@/domain/visibility';
import type { CommandOutcome, EventBus } from '@/kernel/event-bus';
import type { Result } from '@/kernel/result';
import type { UnitVsUnitAttackDenial } from './attack-targeting.queries';
import type { applyCitySiegeDamage, CitySiegeResult } from './city-siege.queries';
import type { resolveCombat } from './combat.queries';

type PortGameState = Parameters<typeof applyCitySiegeDamage>[0];

export type CombatPortActor =
  | Readonly<{ kind: 'human'; civId: string }>
  | Readonly<{ kind: 'ai'; civId: string }>
  | Readonly<{ kind: 'automation'; civId: string }>
  | Readonly<{ kind: 'world' }>;

export type WorldCombatRule = 'beast' | 'stampede-trample' | 'minor-civ-scuffle';

export interface CombatPortAttackRequest {
  readonly actor: CombatPortActor;
  readonly attackerId: string;
  readonly targetUnitId: string;
  readonly embarkedAssault?: boolean;
  readonly worldRule?: WorldCombatRule;
  readonly stampedeTargetCivId?: string;
  readonly bus?: EventBus;
  /** Defaults to true; pirates defer `combat:resolved` to the end of their round phase. */
  readonly emitCombatResolved?: boolean;
}

export type CombatPortAttackFailure =
  | UnitVsUnitAttackDenial
  | 'invalid-world-rule'
  | 'detach-failed';

export interface CombatPortAttackSuccess {
  readonly state: PortGameState;
  readonly combatResult: ReturnType<typeof resolveCombat>;
  readonly presentation: ReturnType<typeof buildCombatPresentation>;
  readonly attackerDefeated: boolean;
  readonly defenderDefeated: boolean;
  readonly attackerCaptured: boolean;
  readonly defenderCaptured: boolean;
  readonly attackerCaptureKind?: CaptureKind;
  readonly defenderCaptureKind?: CaptureKind;
  readonly pirateEvents: PirateActionEvent[];
}

export type CombatPortAttackResult = Result<
  CombatPortAttackSuccess,
  CombatPortAttackFailure,
  { readonly message: string }
>;

/**
 * Typed dispatch port injected from engine/application layers into Layer-1 domain/systems
 * orchestrators (#2462 M2.3) so barbarians, rebels, minor civs, pirates, and crises route every
 * unit-target attack and city-siege destruction through `dispatchCommand` / `conquest` without
 * violating `architecture/layers.mjs` or bounded-context layering (#2056).
 */
export interface CombatCommandPort {
  dispatchAttackTarget(state: PortGameState, request: CombatPortAttackRequest): CombatPortAttackResult;
  applyCitySiegeOutcome(state: PortGameState, cityId: string, result: CitySiegeResult): CommandOutcome<PortGameState>;
}
