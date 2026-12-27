import { resolveAppAssetUrl } from '@/application/view-models/asset-url';
import { getBuildingArtPath } from './building-art-catalog';

// An SVG loaded as an <img> cannot fetch the PNG it references, so the canvas bake embeds it as a data URI. The bytes are
// fetched once per building (shared by every civilization) and kept until the page closes (a few tens of KB each).
const dataUris = new Map<string, Promise<string>>();

function blobToDataUri(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    type ReaderState = 'pending' | 'settled';
    let readerState: ReaderState = 'pending';
    const reader = new FileReader();
    const cleanup = (): void => {
      reader.onload = null;
      reader.onerror = null;
      reader.onabort = null;
    };
    const settle = (cb: () => void): void => {
      if (readerState !== 'pending') return;
      readerState = 'settled';
      cleanup();
      cb();
    };
    reader.onload = () => settle(() => resolve(String(reader.result)));
    reader.onerror = () => settle(() => reject(new Error('Building art could not be read')));
    reader.onabort = () => settle(() => reject(new Error('Building art read was aborted')));
    try {
      reader.readAsDataURL(blob);
    } catch (error) {
      settle(() => reject(error));
    }
  });
}

/** Resolves to the art as a data URI; rejects (and forgets the failure, so a later request retries) when the file is missing. */
export function loadBuildingArtDataUri(buildingId: string): Promise<string> {
  const cached = dataUris.get(buildingId);
  if (cached) return cached;
  const path = getBuildingArtPath(buildingId);
  if (!path) return Promise.reject(new Error(`No art for building ${buildingId}`));
  const pending = fetch(resolveAppAssetUrl(path))
    .then(response => {
      if (!response.ok) throw new Error(`Building art failed to load: ${path}`);
      return response.blob();
    })
    .then(blobToDataUri);
  dataUris.set(buildingId, pending);
  pending.catch(() => {
    if (dataUris.get(buildingId) === pending) dataUris.delete(buildingId);
  });
  return pending;
}

