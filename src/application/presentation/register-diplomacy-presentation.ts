/**
 * War, peace, treaties, first contact, and opportunistic-war reputation
 * notifications (#787 phase 7). Moved verbatim from `main.ts`'s module-scope
 * `bus.on(...)` block; the routing logic itself (`route*` functions) is
 * untouched.
 */
import type { PresentationRegistrar } from '@/application/presentation/register-all';
import { routeMinorCivGraduated } from '@/application/notification-routes/world-routes';
import { routeOpportunisticWar } from '@/application/notification-routes/crisis-routes';
import {
  routeWarDeclared,
  routeIndependenceRequested,
  routeVassalageEnded,
  routeProtectionRequested,
  routeProtectionFailed,
  routeVassalAutoWar,
  routeVassalAutoPeace,
  routeTreatyProposed,
  routeTreatyAccepted,
  routeTreatyDeclined,
  routeFirstContact,
  routePeaceRequested,
  routeAccessLost,
  routePeaceMade,
  routePeaceDeclined,
  routeWarGoalExceeded,
  routeSettlementProposed,
  routeSettlementDeclined,
  routeSettlementSigned,
  routeTributeDemanded,
  routeTributeAccepted,
  routeTributeRefused,
  routeTributeEnded,
  routeWithdrawalDemanded,
  routeWithdrawalPromised,
  routeWithdrawalRefused,
  routeWithdrawalFulfilled,
  routeWithdrawalBroken,
  routeWithdrawalInvalidated,
} from '@/application/notification-routes/diplomacy-routes';

export const registerDiplomacyPresentation: PresentationRegistrar = (bus, ctx) => {
  const unsubscribers = [
    bus.on('diplomacy:independence-requested', event => routeIndependenceRequested(ctx.session.getState(), event, ctx.notifier.deliver)),
    bus.on('diplomacy:vassalage-ended', event => routeVassalageEnded(ctx.session.getState(), event, ctx.notifier.deliver)),
    bus.on('diplomacy:protection-requested', event => routeProtectionRequested(ctx.session.getState(), event, ctx.notifier.deliver)),
    bus.on('diplomacy:protection-failed', event => routeProtectionFailed(ctx.session.getState(), event, ctx.notifier.deliver)),
    bus.on('diplomacy:vassal-auto-war', event => routeVassalAutoWar(ctx.session.getState(), event, ctx.notifier.deliver)),
    bus.on('diplomacy:access-lost', event => routeAccessLost(event, ctx.notifier.deliver)),
    bus.on('diplomacy:vassal-auto-peace', event => routeVassalAutoPeace(ctx.session.getState(), event, ctx.notifier.deliver)),
    bus.on('diplomacy:war-declared', ({ attackerId, defenderId }) => {
      routeWarDeclared(ctx.session.getState(), attackerId, defenderId, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:treaty-proposed', event => {
      routeTreatyProposed(ctx.session.getState(), event, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:treaty-accepted', event => {
      routeTreatyAccepted(ctx.session.getState(), event, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:treaty-declined', event => {
      routeTreatyDeclined(ctx.session.getState(), event, ctx.notifier.deliver);
    }),
    bus.on('civilization:first-contact', ({ civA, civB }) => {
      // #551: routeFirstContact's sink is the delivery contract, which already
      // queues to pendingEvents for a non-active hot-seat recipient -- the old
      // unconditional queueFirstContactPendingEvents call was a second, always-on
      // queue that leaked stale growth into solo saves (which never drain it).
      routeFirstContact(ctx.session.getState(), civA, civB, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:peace-requested', ({ fromCivId, toCivId }) => {
      // #551: routePeaceRequested already delivers to toCivId via appendToCivLog
      // (the delivery contract) -- the old extra showNotification here duplicated
      // the message AND leaked it to whoever currentPlayer was at emit time
      // instead of the actual recipient.
      routePeaceRequested(ctx.session.getState(), fromCivId, toCivId, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:peace-made', ({ civA, civB }) => {
      routePeaceMade(ctx.session.getState(), civA, civB, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:peace-declined', event => {
      routePeaceDeclined(ctx.session.getState(), event, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:opportunistic-war', event => {
      routeOpportunisticWar(ctx.session.getState(), event, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:war-goal-exceeded', event => {
      routeWarGoalExceeded(ctx.session.getState(), event, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:settlement-proposed', event => {
      routeSettlementProposed(ctx.session.getState(), event, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:settlement-declined', event => {
      routeSettlementDeclined(ctx.session.getState(), event, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:settlement-signed', event => {
      routeSettlementSigned(ctx.session.getState(), event, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:tribute-demanded', event => {
      routeTributeDemanded(ctx.session.getState(), event, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:tribute-accepted', event => {
      routeTributeAccepted(ctx.session.getState(), event, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:tribute-refused', event => {
      routeTributeRefused(ctx.session.getState(), event, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:tribute-ended', event => {
      routeTributeEnded(ctx.session.getState(), event, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:withdrawal-demanded', event => {
      routeWithdrawalDemanded(ctx.session.getState(), event, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:withdrawal-promised', event => {
      routeWithdrawalPromised(ctx.session.getState(), event, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:withdrawal-refused', event => {
      routeWithdrawalRefused(ctx.session.getState(), event, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:withdrawal-fulfilled', event => {
      routeWithdrawalFulfilled(ctx.session.getState(), event, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:withdrawal-broken', event => {
      routeWithdrawalBroken(ctx.session.getState(), event, ctx.notifier.deliver);
    }),
    bus.on('diplomacy:withdrawal-invalidated', event => {
      routeWithdrawalInvalidated(ctx.session.getState(), event, ctx.notifier.deliver);
    }),
    bus.on('minor-civ:graduated', event => {
      routeMinorCivGraduated(ctx.session.getState(), event, ctx.notifier.deliver);
    }),
    bus.on('minor-civ:league-changed', event => {
      ctx.notifier.withHappenedTurn(event.happenedTurn, () => {
        for (const notice of event.notices) {
          ctx.notifier.deliver(notice.recipientCivId, notice.message, notice.type);
        }
      });
    }),
  ];

  return () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
  };
};
