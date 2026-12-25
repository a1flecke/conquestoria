import type { PresentationRegistrar } from '@/presentation/register-all';
import { getVisibility } from '@/systems/fog-of-war';
import { hasMetCivilization } from '@/systems/discovery-system';

/**
 * #545 MR4 defender-notification, consolidated in MR5 into the single
 * SFX + notification trigger for EVERY strategic strike, human- or
 * AI-initiated. MR4 called ctx.playCue('strategicStrike') directly from the two UI
 * controllers; MR5 is the first MR where a strike can happen with no UI
 * controller in the loop at all (an AI striking the human, or another AI),
 * so this registrar is now the only place that plays the SFX -- see
 * the #545 MR5 design-review finding this fixes (recoverable from git history).
 *
 * Notification: the struck civ (recipientCivId) is always told, regardless
 * of visibility -- you always know when it happens to you (unchanged MR4
 * behavior). Additionally, every OTHER human-controlled civ that has met
 * both the actor and the recipient gets a witness-flavor notification
 * (hot-seat's second human, or any future third+ human slot) -- scoped to
 * human civs only, since a flavor notification has no gameplay purpose for
 * an AI civ that isn't a party to the strike.
 *
 * SFX: plays at most once, gated on state.currentPlayer (the active
 * viewer) being a direct party (their own launch, or they were struck) or a
 * visibility-gated witness to an AI-vs-AI strike -- matching the existing
 * register-beast-presentation.ts `slayerCivId === state.currentPlayer`
 * precedent for viewer-specific effects.
 */
export const registerStrategicStrikePresentation: PresentationRegistrar = (bus, ctx) => {
  const unsubscribers = [
    bus.on('city:strategic-strike', ({ cityId, recipientCivId, actorCivId, goldLost, garrisonHpLost }) => {
      const state = ctx.session.getState();
      const cityName = state.cities[cityId]?.name ?? 'A city';
      const goldLine = goldLost > 0 ? ` and lost ${goldLost} gold` : '';
      const garrisonLine = garrisonHpLost ? ` Its garrison survived but lost ${garrisonHpLost} HP.` : '';
      ctx.notifier.deliver(recipientCivId, `${cityName} was struck by a strategic weapon${goldLine}.${garrisonLine}`, 'warning');

      // #2340: the launching player is told about the garrison only if they can see the city.
      const actor = state.civilizations[actorCivId];
      const city = state.cities[cityId];
      if (actor?.isHuman) {
        const seesCity = garrisonLine !== '' && city !== undefined && getVisibility(actor.visibility, city.position) === 'visible';
        ctx.notifier.deliver(actorCivId, `Your strategic strike hit ${cityName}.${seesCity ? garrisonLine : ''}`, 'info');
      }

      const actorName = state.civilizations[actorCivId]?.name ?? 'A civilization';
      for (const [witnessCivId, witnessCiv] of Object.entries(state.civilizations)) {
        if (!witnessCiv.isHuman) continue;
        if (witnessCivId === actorCivId || witnessCivId === recipientCivId) continue;
        if (!hasMetCivilization(state, witnessCivId, actorCivId)) continue;
        if (!hasMetCivilization(state, witnessCivId, recipientCivId)) continue;
        ctx.notifier.deliver(witnessCivId, `${actorName} struck ${cityName} with a strategic weapon!`, 'warning');
      }

      const viewer = state.currentPlayer;
      const isParty = viewer === actorCivId || viewer === recipientCivId;
      const isWitness = !isParty
        && hasMetCivilization(state, viewer, actorCivId)
        && hasMetCivilization(state, viewer, recipientCivId);
      if (isParty || isWitness) ctx.playCue('strategicStrike');
    }),
  ];

  return () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
  };
};
