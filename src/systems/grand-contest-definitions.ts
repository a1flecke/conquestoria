import type { GrandContestEffect, GrandContestEffectKind, GrandContestId } from '@/core/types/grand-contests';
import type { LegendaryLandmarkFamily } from './legendary-wonder-landmark-types';

/**
 * #1693 Grand Contests. Late in a campaign gold piles up with nothing worth buying: cities finish their queue from
 * their own production, upgrades run out, and every other purchase is priced for the early game. A contest is a
 * repeating world event that every advanced civilization can pour gold into.
 *
 * Why scoring is by share: medals are scored by the SHARE of a civ's wealth it gives (donated / wealth fixed at entry),
 * not raw gold. Raw gold would hand every edition to the richest empire and make the contest a second economic
 * victory; by share, a small or poorer empire wins by committing a large part of what it has. Wealth has an income
 * floor (`wealthFloorIncomeTurns`) so a civ cannot win cheaply by emptying its treasury just before it enrols.
 *
 * Why prizes fade at the next edition: a prize is at full strength until halfway to the next edition of the same
 * contest, at half after that, and gone when that edition opens (the national-project full -> half -> none pattern).
 * A permanent prize would turn early winners' leads into a snowball and leave nothing to play for in later editions;
 * fading means a bonus is kept only by competing again. The halfway point only ever moves later, so a prize never
 * loses strength early, and the repeat cooldown guarantees it lasts about 30 turns. The trophy landmark stays.
 */
export const GRAND_CONTEST_RULES = {
  /** Shared era floor; each contest adds its own entry technology on top. */
  minEra: 8,
  windowTurns: 10,
  gapTurns: 3,
  /** Turns between editions of the same contest; also the shortest time a prize lasts. */
  repeatCooldownTurns: 30,
  medalShares: { bronze: 0.10, silver: 0.25, gold: 0.50 },
  /** A civ's wealth is at least this many turns of its gross gold income. */
  wealthFloorIncomeTurns: 10,
  /** Per-civ cap on the summed active contest prizes, per effect kind, after fade. */
  stackCaps: { food: 6, production: 6, happiness: 6, 'unit-xp': 20 } satisfies Record<GrandContestEffectKind, number>,
  closingSoonTurns: 3,
} as const;

export interface GrandContestDefinition {
  id: GrandContestId;
  name: string;
  icon: string;
  entryTechId: string;
  /** Selection order among contests that have never run, and the final tie-break. */
  rosterOrder: number;
  medalEffectKind: GrandContestEffectKind;
  /** Bronze, silver, gold. A medallist gets its own tier's amount only. */
  medalAmounts: readonly [number, number, number];
  championEffect: GrandContestEffect;
  tagline: string;
  landmarkFamily: LegendaryLandmarkFamily;
}

export const GRAND_CONTEST_DEFINITIONS: Readonly<Record<GrandContestId, GrandContestDefinition>> = {
  'grand-exhibition': {
    id: 'grand-exhibition', name: 'Grand Exhibition', icon: '🎡', entryTechId: 'engineering-exhibition', rosterOrder: 1,
    medalEffectKind: 'production', medalAmounts: [1, 2, 3], championEffect: { kind: 'happiness', amount: 2 },
    tagline: 'Show the world your greatest machines.', landmarkFamily: 'hall',
  },
  'harvest-fair': {
    id: 'harvest-fair', name: 'World Harvest Fair', icon: '🌾', entryTechId: 'refrigeration', rosterOrder: 2,
    medalEffectKind: 'food', medalAmounts: [1, 2, 3], championEffect: { kind: 'happiness', amount: 2 },
    tagline: 'Who can bring the biggest feast to the table?', landmarkFamily: 'garden',
  },
  'festival-of-flight': {
    id: 'festival-of-flight', name: 'Festival of Flight', icon: '✈️', entryTechId: 'aviation', rosterOrder: 3,
    medalEffectKind: 'unit-xp', medalAmounts: [5, 10, 15], championEffect: { kind: 'production', amount: 3 },
    tagline: 'Pilots race across the sky for glory.', landmarkFamily: 'spire',
  },
  'polar-expedition': {
    id: 'polar-expedition', name: 'Great Polar Expedition', icon: '🧭', entryTechId: 'polar-operations', rosterOrder: 4,
    medalEffectKind: 'production', medalAmounts: [1, 2, 3], championEffect: { kind: 'unit-xp', amount: 15 },
    tagline: 'Fund the bravest explorers to reach the ends of the earth.', landmarkFamily: 'gateway',
  },
  'bazaar-gala': {
    id: 'bazaar-gala', name: 'Great Bazaar Gala', icon: '🛍️', entryTechId: 'consumer-boom', rosterOrder: 5,
    medalEffectKind: 'happiness', medalAmounts: [1, 2, 3], championEffect: { kind: 'food', amount: 3 },
    tagline: 'The grandest market the world has ever seen.', landmarkFamily: 'exchange',
  },
  'space-showcase': {
    id: 'space-showcase', name: 'Space Showcase', icon: '🚀', entryTechId: 'space-exploration', rosterOrder: 6,
    medalEffectKind: 'production', medalAmounts: [1, 2, 3], championEffect: { kind: 'happiness', amount: 2 },
    tagline: 'Rockets, satellites and starry dreams.', landmarkFamily: 'observatory',
  },
  'digital-expo': {
    id: 'digital-expo', name: 'Digital Expo', icon: '💻', entryTechId: 'cloud-computing', rosterOrder: 7,
    medalEffectKind: 'food', medalAmounts: [1, 2, 3], championEffect: { kind: 'production', amount: 3 },
    tagline: 'Show off the smartest inventions of the age.', landmarkFamily: 'network',
  },
  'robot-games': {
    id: 'robot-games', name: 'Robot Games', icon: '🤖', entryTechId: 'general-purpose-ai', rosterOrder: 8,
    medalEffectKind: 'unit-xp', medalAmounts: [5, 10, 15], championEffect: { kind: 'happiness', amount: 2 },
    tagline: 'Robots compete in races, puzzles and sports.', landmarkFamily: 'laboratory',
  },
  'mars-gala': {
    id: 'mars-gala', name: 'Mars Gala', icon: '🪐', entryTechId: 'mars-mission-architecture', rosterOrder: 9,
    medalEffectKind: 'happiness', medalAmounts: [1, 2, 3], championEffect: { kind: 'food', amount: 3 },
    tagline: 'A celebration for the first voyage to the red planet.', landmarkFamily: 'signal',
  },
};

/** Every contest in roster order. */
export const GRAND_CONTEST_ROSTER: readonly GrandContestDefinition[] =
  Object.values(GRAND_CONTEST_DEFINITIONS).sort((a, b) => a.rosterOrder - b.rosterOrder);
