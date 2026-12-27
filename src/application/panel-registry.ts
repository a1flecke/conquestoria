/**
 * Panel routing types shared by `panel-router.ts` and the real registry
 * `main.ts` builds from them (#787 phase 5).
 *
 * Composition-root rules: CLAUDE.md ("`src/main.ts` is a composition root only") and
 * `tests/application/architecture-boundaries.test.ts`.
 */
import type { GameSession, Notifier, SelectionStore } from '@/application/ports';
import type { PanelHost } from '@/application/panel-host';
import type { PanelRouter } from '@/application/panel-router';

export type PanelId =
  | 'council' | 'tech' | 'city' | 'espionage' | 'diplomacy' | 'marketplace'
  | 'network' | 'wonder' | 'wonder-atlas' | 'bestiary' | 'pirate-waters'
  | 'notification-log' | 'city-overview' | 'territory-inspection' | 'pacing-debug'
  | 'strategic-arsenal' | 'hall-of-fame' | 'victory-progress' | 'governance' | 'homeland'
  | 'grand-contest'
  // Imperatively-opened action panels: they are never opened through the router
  // (their open() throws), but registering their domIds puts them inside the
  // closeGroup teardown so a hot-seat boundary cannot carry them across the veil.
  | 'foreign-city-entry' | 'war-goal' | 'war-conference' | 'settlement-offer'
  | 'establish-route' | 'unit-delete' | 'worker-task-warning'
  | 'worker-replacement-confirm' | 'pirate-assault' | 'city-grid';

/**
 * Panels in the same group close each other. 'main' is the mutually-exclusive
 * set that `togglePanel` cleared before this phase; 'transient' panels close
 * on their own and do not force-close a 'main' panel or each other.
 */
export type PanelGroup = 'main' | 'transient';

/** Everything a panel factory needs. Panels never reach for `document` directly. */
export interface PanelContext {
  readonly session: GameSession;
  readonly notifier: Notifier;
  readonly host: PanelHost;
  readonly selection: SelectionStore;
  readonly router: PanelRouter;
}

export interface PanelDescriptor {
  /** The DOM id the panel factory assigns to its root element. */
  readonly domId: string;
  readonly group: PanelGroup;
  readonly open: (ctx: PanelContext) => void;
}

export type PanelRegistry = Readonly<Record<PanelId, PanelDescriptor>>;
