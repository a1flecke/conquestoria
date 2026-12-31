/**
 * Legendary-beast awakening, slaying, hoard-choice, and sighting
 * notifications (#787 phase 7). Moved verbatim from `main.ts`.
 */
import { BEAST_DEFINITIONS } from '@/domain/roster';
import { getHoardChoicePreview } from '@/systems/beast-system';
import { getVisibility } from '@/domain/visibility';
import type { PresentationRegistrar } from '@/application/presentation/register-all';

export const registerBeastPresentation: PresentationRegistrar = (bus, ctx) => {
  const unsubscribers = [
    bus.on('beast:awakened', ({ beastId, position }) => {
      const def = BEAST_DEFINITIONS[beastId];
      for (const [civId, civ] of Object.entries(ctx.session.getState().civilizations)) {
        if (getVisibility(civ.visibility, position) === 'unexplored') continue;
        ctx.notifier.deliver(civId, def.awakeningFlavor, 'warning', { kind: 'map', coord: position, label: `${def.name} lair` });
      }
    }),
    bus.on('beast:slain', ({ beastId, lairId, slayerCivId, goldAwarded }) => {
      const state = ctx.session.getState();
      const def = BEAST_DEFINITIONS[beastId];
      const slayerName = state.civilizations[slayerCivId]?.name ?? slayerCivId;
      const isApex = def.tier >= 4;
      const isChoiceTier = def.tier >= 2 && !isApex;
      for (const civId of Object.keys(state.civilizations)) {
        const slayerMsg = isApex
          ? `Your forces have slain the ${def.name}! The apex hoard is yours — gold, lore, trophy, and legend.`
          : isChoiceTier
            ? `Your forces have slain the ${def.name}! Choose your reward.`
            : `Your forces have slain the ${def.name}! Hoard claimed: +${goldAwarded} gold.`;
        const message = civId === slayerCivId ? slayerMsg : `${slayerName} has slain the ${def.name}!`;
        ctx.notifier.deliver(civId, message, civId === slayerCivId ? 'success' : 'info');
      }
      if (slayerCivId === state.currentPlayer && !ctx.isPresentationSuppressed()) {
        if (def.tier >= 3) {
          let rewardLines: string[];
          if (isApex) {
            const trophyGold = getHoardChoicePreview(state, lairId, slayerCivId).trophyGoldPerTurn;
            rewardLines = [
              `+${goldAwarded} gold`,
              'Ancient Lore claimed (+research)',
              `Beast Trophy raised (+${trophyGold} gold/turn)`,
              'Your hero is now Legendary',
            ];
          } else {
            const preview = getHoardChoicePreview(state, lairId);
            rewardLines = [
              'Choose one reward:',
              `Gold: +${preview.gold}`,
              `Lore: +${preview.lore} research`,
              `Trophy: +${preview.trophyGoldPerTurn} gold/turn`,
            ];
          }
          ctx.panelViews.ceremonies.beastSlay(ctx.uiLayer, {
            beastName: def.name,
            unitType: def.unitType,
            slayerName,
            rewardLines,
            onContinue: () => { if (!isApex) ctx.maybeShowPendingHoardChoice(); },
            art: ctx.art,
          });
        }
        // #551: the tier<3 case's toast used to be a separate showNotification
        // call here, duplicating the delivery-contract message the loop above
        // already sent to slayerCivId. Removed; the loop's message ("Hoard
        // claimed: +N gold" / "Choose your reward.") is the single delivery
        // for this event now.
      }
    }),
    bus.on('beast:hoard-claimed', ({ beastId, civId, choice }) => {
      const def = BEAST_DEFINITIONS[beastId];
      let message: string;
      if (choice === 'gold') message = `You took the Gold Hoard of the ${def.name}.`;
      else if (choice === 'lore') message = `You claimed the Ancient Lore of the ${def.name}.`;
      else message = `You raised a ${def.name} Trophy.`;
      ctx.notifier.deliver(civId, message, 'success');
    }),
    bus.on('beast:sighted', ({ beastId, civId }) => {
      const state = ctx.session.getState();
      const def = BEAST_DEFINITIONS[beastId];
      const beasts = state.beasts;
      const lair = beasts ? Object.values(beasts.lairs).find(l => l.beastId === beastId) : undefined;
      const target = lair ? { kind: 'map' as const, coord: lair.position, label: def.name } : undefined;
      ctx.notifier.deliver(civId, def.sightingFlavor, 'info', target);
      if (civId === state.currentPlayer && !ctx.isPresentationSuppressed()) {
        ctx.panelViews.ceremonies.beastSighting(ctx.uiLayer, {
          name: def.name,
          flavor: def.sightingFlavor,
          unitType: def.unitType,
          onContinue: () => {},
          onOpenBestiary: () => ctx.router.open('bestiary'),
          art: ctx.art,
        });
      }
    }),
    bus.on('beast:territory-expanded', ({ beastId, position, radius, threatenedCivIds }) => {
      const def = BEAST_DEFINITIONS[beastId];
      const threatenedSet = new Set(threatenedCivIds);
      for (const [civId, civ] of Object.entries(ctx.session.getState().civilizations)) {
        const isThreatened = threatenedSet.has(civId);
        const explored = getVisibility(civ.visibility, position) !== 'unexplored';
        if (!isThreatened && !explored) continue;
        const message = isThreatened
          ? `The ${def.name}'s hunting ground has widened (range ${radius}) — your nearby roads, improvements, or trade routes are at risk!`
          : `The ${def.name} has grown bolder, widening its hunting territory.`;
        const target = explored ? { kind: 'map' as const, coord: position, label: `${def.name} lair` } : undefined;
        ctx.notifier.deliver(civId, message, 'warning', target);
      }
    }),
    bus.on('beast:rampage', ({ beastId, position, civId, destroyed }) => {
      const def = BEAST_DEFINITIONS[beastId];
      const what = destroyed === 'improvement' ? 'an improvement' : 'a road';
      ctx.notifier.deliver(
        civId,
        `The ${def.name} rampaged across your territory and destroyed ${what}!`,
        'warning',
        { kind: 'map', coord: position, label: `${def.name} rampage` },
      );
    }),
  ];

  return () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
  };
};
