import type { ArchitectureRule } from './rule-engine';

export const ARCHITECTURE_RULES: readonly ArchitectureRule[] = [
  {
    id: 'crisis-lifecycle-single-dispatch-seam',
    kind: 'import-seam',
    from: 'src/systems/crisis-lifecycle',
    to: 'src/systems/crisis-progression',
    names: ['tickCrisisByArchetype'],
    edges: 'all',
    why: 'The lifecycle reaches archetype policy only through the one dispatch function, never an individual archetype tick body — the exact seam the event-chain engine (#990) mirrors.',
  },
];
