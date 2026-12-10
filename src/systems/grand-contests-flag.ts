/**
 * #1693: the single answer to "are Grand Contests running in this game?". Never read `settings.grandContests`
 * directly. Always on: an absent value reads as on, so a save made before the feature joins in at its next round (the
 * calendar starts empty and the first contest opens once a civilization qualifies). Only an explicit 'off' disables it.
 */
export function isGrandContestsEnabled(settings: { grandContests?: 'off' | 'on' } | undefined): boolean {
  return settings?.grandContests !== 'off';
}
