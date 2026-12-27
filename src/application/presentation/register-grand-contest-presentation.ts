/**
 * #1693 Grand Contest notifications and the medal ceremony. Opening, the three-turns-left warning and the close go to
 * every living major civilization (the routers own the recipients and the per-seat copy). The close additionally queues
 * the medal ceremony for the seat on screen when it is human and won something; a queued moment never crosses a
 * hot-seat handoff (`ceremonies.clearForHandoff`). A prize dropping to half or ending is told to its winner only (#2045).
 */
import type { PresentationRegistrar } from '@/application/presentation/register-all';
import { type NotificationSink } from '@/application/notification-routes/notification-sink';
import {
  routeGrandContestClosed,
  routeGrandContestClosingSoon,
  routeGrandContestOpened,
  routeGrandContestPrizeFaded,
} from '@/application/notification-routes/world-routes';
import { buildGrandContestMedalMomentItem } from '@/systems/grand-contest-presentation';

export const registerGrandContestPresentation: PresentationRegistrar = (bus, ctx) => {
  const deliver: NotificationSink = (...args) => ctx.notifier.deliver(...args);

  const unsubscribers = [
    bus.on('grand-contest:opened', event => {
      routeGrandContestOpened(ctx.session.getState(), event, deliver);
    }),
    bus.on('grand-contest:closing-soon', event => {
      routeGrandContestClosingSoon(ctx.session.getState(), event, deliver);
    }),
    bus.on('grand-contest:closed', event => {
      const state = ctx.session.getState();
      routeGrandContestClosed(state, event, deliver);
      const moment = buildGrandContestMedalMomentItem(state, event);
      if (moment) ctx.ceremonies.enqueueGrandContestMedal(moment);
    }),
    bus.on('grand-contest:prize-faded', event => {
      routeGrandContestPrizeFaded(ctx.session.getState(), event, deliver);
    }),
  ];

  return () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
  };
};
