/**
 * DOM ids the application names for panels the UI adapter builds (#2056 B4): a controller that closes a panel by id
 * and the panel's own replace-by-id lookup share the constant, so it lives on the application side. The panel's
 * `panel.id = '…'` and the registry's `domId` stay literals: `turn-flow-veil-teardown.test.ts` scans for them.
 */
export const GRAND_CONTEST_PANEL_ID = 'grand-contest-panel';

/** The Grand Contest medal ceremony's overlay: the ceremony removes a stale one by it, and the coordinator names it as
 * the blocking overlay while the medal plays. */
export const GRAND_CONTEST_MEDAL_CEREMONY_ID = 'grand-contest-medal-ceremony';
