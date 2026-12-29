import type { RoadBlockerReason } from './roads.queries';

export function formatRoadBlockerReason(reason: RoadBlockerReason): string {
  switch (reason) {
    case 'outside-territory': return 'Outside your territory';
    case 'requires-tech': return 'Requires Road Building tech';
    case 'already-has-road': return 'Already has a road';
    case 'invalid-terrain': return 'Cannot build a road here';
    case 'city-center': return 'City centers already connect';
    case 'none': return '';
  }
}
