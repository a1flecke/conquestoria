// Only immutable, faction-neutral catalog SVGs belong here. Domain loaders commit
// the returned image to their canvas caches before announcing asset readiness.
const images = new Map<string, Promise<HTMLImageElement>>();

export function loadStaticSvgImage(svg: string): Promise<HTMLImageElement> {
  const existing = images.get(svg);
  if (existing) return existing;
  const raw = new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    type LoadState = 'pending' | 'settled';
    let loadState: LoadState = 'pending';
    const settle = (cb: () => void): void => {
      if (loadState !== 'pending') return;
      loadState = 'settled';
      URL.revokeObjectURL(url);
      image.onload = null;
      image.onerror = null;
      cb();
    };
    image.onload = () => settle(() => resolve(image));
    image.onerror = () => settle(() => reject(new Error('Static SVG image load failed')));
    try { image.src = url; }
    catch (error) { settle(() => reject(error)); }
  });
  const promise = raw.catch(error => {
    if (images.get(svg) === promise) images.delete(svg);
    throw error;
  });
  images.set(svg, promise);
  return promise;
}
