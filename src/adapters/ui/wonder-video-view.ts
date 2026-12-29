import type { WonderVideoPreviewView } from '@/application/view-models/wonders/codex/video-presentation';
import { createGameButton } from '@/adapters/ui/ui-kit';

export interface WonderVideoViewOptions {
  preview: WonderVideoPreviewView;
  reducedMotion?: boolean;
  autoplay?: 'in-view' | 'immediate';
}

const activeVideoViewCleanup = new WeakMap<Element, () => void>();

/** Pause any active video and disconnect its IntersectionObserver when its host ceremony or panel unmounts. */
export function teardownWonderVideoView(root: Element | null | undefined): void {
  if (!root) return;
  activeVideoViewCleanup.get(root)?.();
  activeVideoViewCleanup.delete(root);
}

function createAttributionLink(label: string, sourceUrl: string): HTMLAnchorElement {
  const link = document.createElement('a');
  link.href = sourceUrl;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = label;
  Object.assign(link.style, {
    color: 'rgba(232,193,112,0.95)',
    textDecoration: 'underline',
  });
  return link;
}

function styleRoot(root: HTMLElement): void {
  Object.assign(root.style, {
    margin: '0',
    width: '100%',
    display: 'grid',
    gap: '8px',
  });
}

function renderFallback(root: HTMLElement, preview: WonderVideoPreviewView): void {
  root.replaceChildren();
  root.dataset.wonderVideoState = 'fallback';

  const image = document.createElement('img');
  image.src = preview.fallbackImage.src;
  image.alt = preview.fallbackImage.alt;
  Object.assign(image.style, {
    width: '100%',
    height: '100%',
    minHeight: '148px',
    objectFit: 'cover',
    borderRadius: '8px',
    border: '1px solid rgba(232,193,112,0.25)',
    background: 'rgba(0,0,0,0.2)',
  });

  const caption = document.createElement('figcaption');
  caption.textContent = `${preview.fallbackImage.attribution} - ${preview.fallbackImage.license} - `;
  caption.append(createAttributionLink('source', preview.fallbackImage.sourceUrl));
  Object.assign(caption.style, {
    color: 'rgba(244,241,232,0.68)',
    fontSize: '11px',
    lineHeight: '1.35',
  });

  root.append(image, caption);
}

export function createWonderVideoView(options: WonderVideoViewOptions): HTMLElement {
  const { preview, reducedMotion = false, autoplay = 'in-view' } = options;
  const root = document.createElement('figure');
  root.dataset.wonderVideoView = preview.id;
  root.dataset.wonderVideoSurface = preview.surface;
  styleRoot(root);

  if (reducedMotion) {
    renderFallback(root, preview);
    return root;
  }

  root.dataset.wonderVideoState = 'paused';

  const video = document.createElement('video');
  video.muted = true;
  video.defaultMuted = true;
  video.loop = true;
  video.playsInline = true;
  video.preload = 'metadata';
  video.setAttribute('aria-label', `${preview.label} video preview`);
  Object.assign(video.style, {
    width: '100%',
    height: '100%',
    minHeight: '148px',
    objectFit: 'cover',
    borderRadius: '8px',
    border: '1px solid rgba(232,193,112,0.25)',
    background: 'rgba(0,0,0,0.2)',
  });

  const source = document.createElement('source');
  source.src = preview.src;
  source.type = preview.mimeType;
  video.append(source);

  const controls = document.createElement('div');
  Object.assign(controls.style, {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '10px',
    flexWrap: 'wrap',
  });

  const toggle = createGameButton('Play', 'ghost');
  toggle.dataset.wonderVideoToggle = 'true';

  const attribution = document.createElement('span');
  attribution.textContent = `${preview.attribution} - ${preview.license} - `;
  attribution.append(createAttributionLink('source', preview.sourceUrl));
  Object.assign(attribution.style, {
    color: 'rgba(244,241,232,0.68)',
    fontSize: '11px',
    lineHeight: '1.35',
  });

  controls.append(toggle, attribution);

  type WonderVideoLifecycle =
    | { readonly kind: 'paused'; observer: IntersectionObserver | null }
    | { readonly kind: 'user-paused'; observer: IntersectionObserver | null }
    | { readonly kind: 'playing'; readonly attempt: number; observer: IntersectionObserver | null }
    | { readonly kind: 'fallback' }
    | { readonly kind: 'disposed' };

  let lifecycle: WonderVideoLifecycle = { kind: 'paused', observer: null };
  let nextPlayAttempt = 0;

  const disconnectObserver = (): void => {
    if (lifecycle.kind === 'fallback' || lifecycle.kind === 'disposed' || !lifecycle.observer) return;
    lifecycle.observer.disconnect();
    lifecycle.observer = null;
  };

  const enterFallback = (): void => {
    if (lifecycle.kind === 'fallback' || lifecycle.kind === 'disposed') return;
    disconnectObserver();
    lifecycle = { kind: 'fallback' };
    activeVideoViewCleanup.delete(root);
    renderFallback(root, preview);
  };

  const pauseVideo = (byUser = false): void => {
    if (lifecycle.kind === 'fallback' || lifecycle.kind === 'disposed') return;
    lifecycle = { kind: byUser ? 'user-paused' : 'paused', observer: lifecycle.observer };
    video.pause();
    root.dataset.wonderVideoState = 'paused';
    toggle.textContent = 'Play';
  };

  const playVideo = (): void => {
    if (lifecycle.kind === 'fallback' || lifecycle.kind === 'disposed') return;
    const attempt = ++nextPlayAttempt;
    lifecycle = { kind: 'playing', attempt, observer: lifecycle.observer };
    root.dataset.wonderVideoState = 'playing';
    toggle.textContent = 'Pause';
    // Older engines return nothing from play(), and some throw synchronously; handle all shapes.
    let playAttempt: Promise<void>;
    try {
      playAttempt = Promise.resolve(video.play());
    } catch (err) {
      playAttempt = Promise.reject(err);
    }
    void playAttempt.catch(() => {
      if (lifecycle.kind !== 'playing' || lifecycle.attempt !== attempt) return;
      enterFallback();
    });
  };

  const dispose = (): void => {
    if (lifecycle.kind === 'disposed') return;
    const wasFallback = lifecycle.kind === 'fallback';
    disconnectObserver();
    video.pause();
    lifecycle = { kind: 'disposed' };
    if (!wasFallback) {
      root.dataset.wonderVideoState = 'paused';
      toggle.textContent = 'Play';
    }
    activeVideoViewCleanup.delete(root);
  };
  activeVideoViewCleanup.set(root, dispose);

  video.addEventListener('error', enterFallback);

  toggle.addEventListener('click', () => {
    if (lifecycle.kind === 'playing') {
      pauseVideo(true);
      return;
    }
    playVideo();
  });

  root.append(video, controls);

  if (autoplay === 'immediate') {
    playVideo();
  } else if ('IntersectionObserver' in window) {
    let wasConnected = false;
    const observer = new IntersectionObserver(entries => {
      if (lifecycle.kind === 'fallback' || lifecycle.kind === 'disposed') return;
      if (root.isConnected) {
        wasConnected = true;
      } else if (wasConnected) {
        dispose();
        return;
      }
      const isVisible = entries.some(entry => entry.isIntersecting);
      if (isVisible) {
        if (lifecycle.kind === 'paused') playVideo();
      } else if (lifecycle.kind === 'playing') {
        pauseVideo(false);
      }
    });
    lifecycle.observer = observer;
    observer.observe(root);
  }

  return root;
}
