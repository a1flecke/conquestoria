import { describeGraduationCampaignTier } from './minor-civ-graduation-campaign';

// #497 PR 7 campaign validation, explorer tier. One file per tier so CI shards can balance (#1934).
describeGraduationCampaignTier('explorer', { determinism: false });
