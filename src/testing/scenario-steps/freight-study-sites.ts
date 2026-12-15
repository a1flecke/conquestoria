import type { HexCoord } from '@/core/types/hex';

export interface FreightStudySite {
  west: string;
  north?: string;
  supplier: string;
  trader: string;
  passage: HexCoord;
  passageId: string;
  passageName: string;
  passageCost: number;
}

export const COAST_SITES = {
  '01': {
    home: { q: 2, r: 4 }, exportPort: { q: 7, r: 24 },
    passage: { q: 23, r: 10 }, approaches: [{ q: 24, r: 9 }, { q: 23, r: 11 }],
  },
  '08': {
    home: { q: 16, r: 4 }, exportPort: { q: 22, r: 23 },
    passage: { q: 22, r: 18 }, approaches: [{ q: 23, r: 18 }, { q: 21, r: 18 }],
  },
} satisfies Record<string, { home: HexCoord; exportPort: HexCoord; passage: HexCoord; approaches: [HexCoord, HexCoord] }>;

export type FreightCoast = keyof typeof COAST_SITES;

export function getCoastStudySite(coast: FreightCoast): FreightStudySite {
  return {
    west: 'coast-home', supplier: 'coast-supplier', trader: 'coast-trader',
    passage: COAST_SITES[coast].passage,
    passageId: 'coast-passage', passageName: 'Slate Narrows', passageCost: 45,
  };
}
