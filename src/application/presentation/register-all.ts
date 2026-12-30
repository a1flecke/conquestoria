/**
 * Composes every domain presentation registrar into one install/dispose pair
 * (#787 phase 7). Replaces 72 module-scope `bus.on(...)` registrations in
 * `main.ts` that ran once at import and could never unregister -- a latent
 * leak across a "new game from the pause menu" transition, since nothing
 * ever called the old handlers' individual unsubscribers.
 */
import type { EventBus } from '@/kernel/event-bus';
import type { CombatResult } from '@/core/types';
import type { GeneralAbilityMoment } from '@/systems/great-general-ability-presentation';
import type { NotificationEntry } from '@/core/notification-log';
import type { GameStateReader, Notifier, SelectionStore, SoundCue, SpriteArt } from '@/application/ports';
import type { PanelRouter } from '@/application/panel-router';
import type { PanelViews } from '@/application/panel-views-port';
import type { CeremonyCoordinator } from '@/application/controllers/ceremony-coordinator';
import { registerDiplomacyPresentation } from '@/application/presentation/register-diplomacy-presentation';
import { registerEraPresentation } from '@/application/presentation/register-era-presentation';
import { registerTradePresentation } from '@/application/presentation/register-trade-presentation';
import { registerReligionPresentation } from '@/application/presentation/register-religion-presentation';
import { registerNetworkPresentation } from '@/application/presentation/register-network-presentation';
import { registerWonderPresentation } from '@/application/presentation/register-wonder-presentation';
import { registerCityPresentation } from '@/application/presentation/register-city-presentation';
import { registerFactionCrisisPresentation } from '@/application/presentation/register-faction-crisis-presentation';
import { registerEventChainPresentation } from '@/application/presentation/register-event-chain-presentation';
import { registerWorldRacePresentation } from '@/application/presentation/register-world-race-presentation';
import { registerGrandContestPresentation } from '@/application/presentation/register-grand-contest-presentation';
import { registerEspionagePresentation } from '@/application/presentation/register-espionage-presentation';
import { registerBeastPresentation } from '@/application/presentation/register-beast-presentation';
import { registerStampedePresentation } from '@/application/presentation/register-stampede-presentation';
import { registerRogueElephantHostPresentation } from '@/application/presentation/register-rogue-elephant-host-presentation';
import { registerRaiderPresentation } from '@/application/presentation/register-raider-presentation';
import { registerStrategicStrikePresentation } from '@/application/presentation/register-strategic-strike-presentation';
import { registerCombatPresentation } from '@/application/presentation/register-combat-presentation';
import { registerGeneralPresentation } from '@/application/presentation/register-general-presentation';
import { registerSupplyPresentation } from '@/application/presentation/register-supply-presentation';
import { registerCivilizationPresentation } from '@/application/presentation/register-civilization-presentation';

export interface PresentationContext {
  readonly session: GameStateReader;
  readonly notifier: Notifier;
  readonly router: PanelRouter;
  readonly ceremonies: CeremonyCoordinator;
  readonly selection: SelectionStore;
  /**
   * Narrow renderer-visual callbacks, not a `RenderLoop` import -- only
   * `trade` (delivery) and `combat` (combat) registrars use these; every
   * other registrar ignores them, the same way most registrars already
   * ignore `ceremonies`/`selection`.
   */
  readonly requestDeliveryVisual: (unitId: string) => void;
  readonly applyCombatVisual: (result: CombatResult, presentation?: import('@/domain/visibility').ViewerCombatPresentation) => void;
  /** Plays a Great General command's map effect (#889). Narrow callback, not a `RenderLoop` import. */
  readonly playGeneralAbility: (moment: GeneralAbilityMoment) => void;
  /**
   * Opens the (multi-step, stateful) espionage capture verdict dialog. Kept
   * as a callback into `main.ts` rather than moved here -- it mutates state
   * through `session.commit`/`batch` and touches `bus.emit` and
   * `showNotification`, none of which belong in a
   * subscription-wiring registrar. A candidate for its own extraction in a
   * later phase, not this one.
   */
  readonly showEspionageCaptureChoice: (spyId: string, spyOwner: string) => void;
  /**
   * The panel DOM layer the beast ceremony and banner open in (`panelViews`
   * takes a container) -- not a concrete service like `RenderLoop`,
   * the same class of dependency `PanelHost.layer` already exposes.
   */
  readonly uiLayer: HTMLElement;
  /** #2056 B4: opens the beast slay ceremony and sighting banner. */
  readonly panelViews: { readonly ceremonies: Pick<PanelViews['ceremonies'], 'beastSlay' | 'beastSighting'> };
  /** #2056 B4: the beast sprites the sighting banner and slay ceremony draw, from `main.ts`. */
  readonly art: SpriteArt;
  /** #2056 B4: plays a named sound effect (research, era, strikes, national projects, raiders). */
  readonly playCue: (cue: SoundCue) => void;
  /**
   * Opens the queued beast-hoard-choice panel for the active viewer, if one
   * is pending. Kept as a callback -- it mutates state via
   * `session.commit` and emits `beast:hoard-claimed`, neither of
   * which belongs in a subscription-wiring registrar.
   */
  readonly maybeShowPendingHoardChoice: () => void;
  /**
   * Whether `RoundPresentationGate` is currently suppressing presentation
   * (e.g. during a hot-seat handoff replay). A narrow callback rather than
   * the gate instance itself, matching the same DIP boundary as the other
   * concrete-service callbacks above.
   */
  readonly isPresentationSuppressed: () => boolean;
  /**
   * `AdvisorSystem`'s two entry points as narrow callbacks rather than the
   * class instance -- the same DIP boundary as every other concrete-service
   * field above. `checkAdvisors` reads current state internally (via
   * `session`), so it takes no arguments.
   */
  readonly resetAdvisorMessage: (id: string) => void;
  readonly checkAdvisors: () => void;
  /**
   * The active-viewer's-own-input toast+log path (`main.ts`'s `showNotification`,
   * a thin wrapper combining `notifier.toast` with a raw log append for the
   * current player) -- distinct from `notifier.deliver`'s full hot-seat-aware
   * delivery contract. Reserved for feedback about the active player's own
   * action, per `.claude/rules/ui-panels.md`'s Notifications section.
   */
  readonly showNotification: (message: string, type?: NotificationEntry['type'], target?: NotificationEntry['target']) => void;
}

/** Returns a disposer that removes every subscription the registrar added. */
export type PresentationRegistrar = (bus: EventBus, ctx: PresentationContext) => () => void;

const ALL_REGISTRARS: readonly PresentationRegistrar[] = [
  registerDiplomacyPresentation,
  registerEraPresentation,
  registerTradePresentation,
  registerReligionPresentation,
  registerNetworkPresentation,
  registerWonderPresentation,
  registerCityPresentation,
  registerFactionCrisisPresentation,
  registerEventChainPresentation,
  registerWorldRacePresentation,
  registerGrandContestPresentation,
  registerEspionagePresentation,
  registerBeastPresentation,
  registerStampedePresentation,
  registerRogueElephantHostPresentation,
  registerRaiderPresentation,
  registerStrategicStrikePresentation,
  registerCombatPresentation,
  registerGeneralPresentation,
  registerSupplyPresentation,
  registerCivilizationPresentation,
];

/**
 * Installs all fourteen domain registrars and returns one disposer that
 * removes every subscription all of them added. The guard against
 * double-registration matters concretely: it is what stops AI move replay
 * and the notification log from firing twice if this were ever installed
 * more than once (e.g. a future "new game from the pause menu" transition
 * that doesn't first dispose the previous installation).
 */
export const registerAllPresentation: PresentationRegistrar = (bus, ctx) => {
  const disposers = ALL_REGISTRARS.map(register => register(bus, ctx));
  return () => {
    for (const dispose of disposers) dispose();
  };
};
