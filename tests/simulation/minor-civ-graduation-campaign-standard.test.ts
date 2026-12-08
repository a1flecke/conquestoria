import { describeGraduationCampaignTier } from './minor-civ-graduation-campaign';

// #497 PR 7 campaign validation, standard tier. One file per tier so CI shards can balance (#1934).
describeGraduationCampaignTier('standard', { determinism: true });
