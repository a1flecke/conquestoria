import type { Tech } from './tech.types';
import { TECH_TREE_ERAS_1_4 } from './tech-definitions-eras1-4.catalog';
import { TECH_TREE_ERAS_5_7 } from './tech-definitions-eras5-7.catalog';
import { TECH_TREE_ERAS_8 } from './tech-definitions-eras8.catalog';
import { TECH_TREE_ERAS_9 } from './tech-definitions-eras9.catalog';
import { TECH_TREE_ERAS_10 } from './tech-definitions-eras10.catalog';
import { TECH_TREE_ERAS_11 } from './tech-definitions-eras11.catalog';
import { TECH_TREE_ERAS_12 } from './tech-definitions-eras12.catalog';
import { TECH_TREE_ERAS_13 } from './tech-definitions-eras13.catalog';
import { requireEraPacingProfile } from './era-pacing.queries';

export const TECH_TREE: Tech[] = [
  ...TECH_TREE_ERAS_1_4,
  ...TECH_TREE_ERAS_5_7,
  ...TECH_TREE_ERAS_8,
  ...TECH_TREE_ERAS_9,
  ...TECH_TREE_ERAS_10,
  ...TECH_TREE_ERAS_11,
  ...TECH_TREE_ERAS_12,
  ...TECH_TREE_ERAS_13,
];

for (const tech of TECH_TREE) requireEraPacingProfile(tech.era);
