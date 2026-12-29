interface FortificationTier {
  id: 'fort' | 'citadel';
  label: 'Fort' | 'Citadel';
  multiplier: number;
}

const FORT_TIER: FortificationTier = {
  id: 'fort',
  label: 'Fort',
  multiplier: 1.1,
};

const CITADEL_TIER: FortificationTier = {
  id: 'citadel',
  label: 'Citadel',
  multiplier: 1.2,
};

/** Citadel is derived from technology; the saved tile improvement remains `fort`. */
export function getFortificationTier(completedTechs: readonly string[]): FortificationTier {
  return completedTechs.includes('fortification-engineering') ? CITADEL_TIER : FORT_TIER;
}
