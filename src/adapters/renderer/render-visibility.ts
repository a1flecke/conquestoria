import type { TilePresentationKind } from '@/application/view-models/tile-presentation';

export function shouldRenderOwnedTileBorderForPresentation(
  presentationKind: TilePresentationKind,
  viewerCivId: string | undefined,
  ownerId: string | null | undefined,
): boolean {
  if (!viewerCivId || !ownerId) return false;
  if (presentationKind === 'unexplored' || presentationKind === 'unknown-fog') return false;
  return true;
}
