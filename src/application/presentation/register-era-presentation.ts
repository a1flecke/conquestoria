/**
 * World-era and per-civ personal-era-advance notifications (#787 phase 7).
 * Moved verbatim from `main.ts`; the routing logic itself (`routeEraAdvanced`)
 * is untouched.
 */
import type { PresentationRegistrar } from '@/application/presentation/register-all';
import { routeEraAdvanced } from '@/application/notification-routes/world-routes';

export const registerEraPresentation: PresentationRegistrar = (bus, ctx) => {
  const unsubscribers = [
    bus.on('era:advanced', ({ era }) => {
      const humanCivIds = Object.entries(ctx.session.getState().civilizations)
        .filter(([, civ]) => civ.isHuman)
        .map(([civId]) => civId);
      routeEraAdvanced(era, humanCivIds, ctx.notifier.deliver);
    }),
    bus.on('civilization:era-advanced', ({ civId, era }) => {
      const civ = ctx.session.getState().civilizations[civId];
      if (!civ?.isHuman) return;
      ctx.notifier.deliver(
        civId,
        `${civ.name} has entered Era ${era}. Your technology now sets your civilization's era.`,
        'success',
      );
      if (civId === ctx.session.getState().currentPlayer && !ctx.isPresentationSuppressed()) {
        ctx.playCue('notification');
      }
    }),
  ];

  return () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
  };
};
