import { BEAST_DEFINITIONS, getBeastTrophyGoldPerTurn } from '@/domain/roster';

interface LevyGoldCity {
  readonly levy?: string;
}

interface ReligionGoldState {
  readonly civilizations: Readonly<Record<string, { readonly isEliminated?: boolean } | undefined>>;
  readonly minorCivs: Readonly<Record<string, { readonly isDestroyed?: boolean } | undefined>>;
  readonly cities: Readonly<Record<string, { readonly owner: string } | undefined>>;
  readonly religions?: Readonly<Record<string, { readonly id: string; readonly ownerCivId: string; readonly boon?: string }>>;
  readonly cityFaith?: Readonly<Record<string, { readonly religionId: string }>>;
}

interface BeastTrophyGoldState {
  readonly beasts?: {
    readonly lairs: Readonly<Record<string, {
      readonly status: string;
      readonly claimedBy?: string;
      readonly beastId: keyof typeof BEAST_DEFINITIONS;
    }>>;
  };
}

/** Flat gold per turn a levied city pays. Capped, never a percentage of city gold. */
export const CITY_LEVY_GOLD_BONUS = 5;

/** The one definition of the levy's flat gold bonus; economy, UI and AI read it. */
export function getCityLevyGoldBonus(city: LevyGoldCity): number {
  return city.levy === 'light' ? CITY_LEVY_GOLD_BONUS : 0;
}

export const TITHES_CAP = 10;

export function getReligionTithesGold(state: ReligionGoldState, civId: string): number {
  if (state.civilizations[civId]?.isEliminated) return 0;
  const religion = Object.values(state.religions ?? {}).find(r => r.ownerCivId === civId && r.boon === 'tithes');
  if (!religion) return 0;
  const foreignFollowerCount = Object.entries(state.cityFaith ?? {})
    .filter(([cityId, faith]) => {
      if (faith.religionId !== religion.id) return false;
      const city = state.cities[cityId];
      if (!city || city.owner === civId) return false;
      return !state.civilizations[city.owner]?.isEliminated && !state.minorCivs[city.owner]?.isDestroyed;
    })
    .length;
  return Math.min(TITHES_CAP, foreignFollowerCount);
}

export function getClaimedTrophyGoldPerTurn(state: BeastTrophyGoldState, civId: string, era = 1): number {
  if (!state.beasts) return 0;
  let total = 0;
  for (const lair of Object.values(state.beasts.lairs)) {
    if (lair.status === 'claimed' && lair.claimedBy === civId) {
      total += getBeastTrophyGoldPerTurn(BEAST_DEFINITIONS[lair.beastId].tier, era);
    }
  }
  return total;
}
