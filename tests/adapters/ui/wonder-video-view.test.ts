// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import type { WonderVideoPreviewView } from '@/application/view-models/wonders/codex/video-presentation';
import { createWonderVideoView, teardownWonderVideoView } from '@/adapters/ui/wonder-video-view';

function preview(surface: WonderVideoPreviewView['surface'] = 'codex'): WonderVideoPreviewView {
  return {
    id: 'video-great-volcano-tonga-eruption',
    wonderId: 'great_volcano',
    surface,
    src: '/conquestoria/videos/wonders/great-volcano-tonga-eruption.mp4',
    mimeType: 'video/mp4',
    label: 'Great Volcano',
    attribution: 'Japan Meteorological Agency / Digital Typhoon - CC BY 4.0 compatible public data terms',
    sourceUrl: 'https://commons.wikimedia.org/wiki/File:Tonga_Volcano_Eruption_2022-01-15_0320Z_to_0610Z_Himawari-8_visible.webm',
    license: 'CC BY 4.0 compatible public data terms',
    audio: 'silent',
    fallbackImage: {
      src: '/conquestoria/images/wonders/codex/great-volcano.jpg',
      alt: 'Great Volcano source image',
      attribution: 'USGS / public domain',
      sourceUrl: 'https://commons.wikimedia.org/wiki/File:Kilauea_Volcano,_Hawaii_(ASTER).jpg',
      license: 'public domain',
    },
  };
}

describe('createWonderVideoView', () => {
  it('renders a silent looped video with visible controls when motion is allowed', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const element = createWonderVideoView({ preview: preview(), autoplay: 'immediate' });
    const video = element.querySelector('video');
    const source = element.querySelector('source');

    expect(element.dataset.wonderVideoView).toBe('video-great-volcano-tonga-eruption');
    expect(element.dataset.wonderVideoSurface).toBe('codex');
    expect(element.dataset.wonderVideoState).toBe('playing');
    expect(video?.muted).toBe(true);
    expect(video?.defaultMuted).toBe(true);
    expect(video?.loop).toBe(true);
    expect(video?.playsInline).toBe(true);
    expect(source?.getAttribute('src')).toBe('/conquestoria/videos/wonders/great-volcano-tonga-eruption.mp4');
    expect(source?.getAttribute('type')).toBe('video/mp4');
    expect(element.querySelector('[data-wonder-video-toggle]')?.textContent).toBe('Pause');
    expect(element.querySelector('a')?.getAttribute('href')).toBe(preview().sourceUrl);
    play.mockRestore();
  });

  it('keeps in-view autoplay paused until an intersection signal exists', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const element = createWonderVideoView({ preview: preview(), autoplay: 'in-view' });

    expect(element.dataset.wonderVideoState).toBe('paused');
    expect(element.querySelector('[data-wonder-video-toggle]')?.textContent).toBe('Play');
    expect(play).not.toHaveBeenCalled();

    play.mockRestore();
  });

  it('toggles between pause and play without creating audio behavior', async () => {
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const element = createWonderVideoView({ preview: preview(), autoplay: 'immediate' });
    const button = element.querySelector<HTMLButtonElement>('[data-wonder-video-toggle]');

    button?.click();
    expect(pause).toHaveBeenCalled();
    expect(button?.textContent).toBe('Play');
    expect(element.dataset.wonderVideoState).toBe('paused');

    button?.click();
    expect(play).toHaveBeenCalled();
    await Promise.resolve();
    expect(button?.textContent).toBe('Pause');
    expect(element.dataset.wonderVideoState).toBe('playing');

    pause.mockRestore();
    play.mockRestore();
  });

  it('renders the sourced fallback image and no video when reduced motion is enabled', () => {
    const element = createWonderVideoView({ preview: preview(), reducedMotion: true });

    expect(element.dataset.wonderVideoState).toBe('fallback');
    expect(element.querySelector('video')).toBeNull();
    expect(element.querySelector('img')?.getAttribute('src')).toBe('/conquestoria/images/wonders/codex/great-volcano.jpg');
    expect(element.querySelector('a')?.getAttribute('href')).toBe(preview().fallbackImage.sourceUrl);
  });

  it('replaces video with the fallback image on media error', () => {
    const element = createWonderVideoView({ preview: preview('natural-reveal'), autoplay: 'in-view' });
    element.querySelector('video')?.dispatchEvent(new Event('error'));

    expect(element.dataset.wonderVideoState).toBe('fallback');
    expect(element.dataset.wonderVideoSurface).toBe('natural-reveal');
    expect(element.querySelector('video')).toBeNull();
    expect(element.querySelector('img')).toBeTruthy();
  });

  it('falls back to the sourced still image when playback is blocked', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockRejectedValue(new Error('blocked'));

    const element = createWonderVideoView({ preview: preview(), autoplay: 'immediate' });
    await Promise.resolve();

    expect(element.dataset.wonderVideoState).toBe('fallback');
    expect(element.querySelector('video')).toBeNull();
    expect(element.querySelector('img')?.getAttribute('src')).toBe('/conquestoria/images/wonders/codex/great-volcano.jpg');

    play.mockRestore();
  });

  it('ignores a stale play() rejection after the user pauses playback', async () => {
    let rejectPlay!: (error: Error) => void;
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(
      () => new Promise<void>((_resolve, reject) => { rejectPlay = reject; }),
    );

    const element = createWonderVideoView({ preview: preview(), autoplay: 'immediate' });
    element.querySelector<HTMLButtonElement>('[data-wonder-video-toggle]')?.click();
    expect(element.dataset.wonderVideoState).toBe('paused');

    rejectPlay(new Error('aborted by pause'));
    await Promise.resolve();
    await Promise.resolve();

    expect(element.dataset.wonderVideoState).toBe('paused');
    expect(element.querySelector('video')).not.toBeNull();
    expect(element.querySelector('img')).toBeNull();

    pause.mockRestore();
    play.mockRestore();
  });

  it('pauses playback and disconnects the IntersectionObserver after a mounted view is detached', () => {
    let observerCallback: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;
    const disconnect = vi.fn();
    const observe = vi.fn();
    const OriginalIO = window.IntersectionObserver;
    class FakeIntersectionObserver {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        observerCallback = cb;
      }
      observe = observe;
      disconnect = disconnect;
    }
    Object.defineProperty(window, 'IntersectionObserver', {
      configurable: true,
      writable: true,
      value: FakeIntersectionObserver,
    });
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    try {
      const element = createWonderVideoView({ preview: preview(), autoplay: 'in-view' });
      document.body.appendChild(element);
      try {
        observerCallback!([{ isIntersecting: true }]);
        expect(element.dataset.wonderVideoState).toBe('playing');

        element.remove();
        observerCallback!([{ isIntersecting: false }]);
        expect(element.dataset.wonderVideoState).toBe('paused');
        expect(disconnect).toHaveBeenCalledTimes(1);
      } finally {
        element.remove();
      }
    } finally {
      pause.mockRestore();
      play.mockRestore();
      Object.defineProperty(window, 'IntersectionObserver', {
        configurable: true,
        writable: true,
        value: OriginalIO,
      });
    }
  });

  it('enters fallback cleanly when video.play() throws synchronously', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => {
      throw new Error('NotAllowedError');
    });
    try {
      const element = createWonderVideoView({ preview: preview(), autoplay: 'immediate' });
      await Promise.resolve();
      await Promise.resolve();

      expect(element.dataset.wonderVideoState).toBe('fallback');
      expect(element.querySelector('video')).toBeNull();
      expect(element.querySelector('img')?.getAttribute('src')).toBe('/conquestoria/images/wonders/codex/great-volcano.jpg');
    } finally {
      play.mockRestore();
    }
  });

  it('does not auto-resume a video after the user explicitly paused it', () => {
    let observerCallback: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;
    const disconnect = vi.fn();
    const observe = vi.fn();
    const OriginalIO = window.IntersectionObserver;
    class FakeIntersectionObserver {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        observerCallback = cb;
      }
      observe = observe;
      disconnect = disconnect;
    }
    Object.defineProperty(window, 'IntersectionObserver', {
      configurable: true,
      writable: true,
      value: FakeIntersectionObserver,
    });
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    try {
      const element = createWonderVideoView({ preview: preview(), autoplay: 'in-view' });
      document.body.appendChild(element);
      try {
        observerCallback!([{ isIntersecting: true }]);
        expect(element.dataset.wonderVideoState).toBe('playing');
        expect(play).toHaveBeenCalledTimes(1);

        // User explicitly clicks Pause
        element.querySelector<HTMLButtonElement>('[data-wonder-video-toggle]')?.click();
        expect(element.dataset.wonderVideoState).toBe('paused');

        // Scrolling out and back into view must not override explicit user pause
        observerCallback!([{ isIntersecting: false }]);
        observerCallback!([{ isIntersecting: true }]);
        expect(element.dataset.wonderVideoState).toBe('paused');
        expect(play).toHaveBeenCalledTimes(1);
      } finally {
        teardownWonderVideoView(element);
        element.remove();
      }
    } finally {
      pause.mockRestore();
      play.mockRestore();
      Object.defineProperty(window, 'IntersectionObserver', {
        configurable: true,
        writable: true,
        value: OriginalIO,
      });
    }
  });

  it('teardownWonderVideoView pauses video, disconnects observer, and ignores late play() rejections', async () => {
    let rejectPlay!: (error: Error) => void;
    let observerCallback: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;
    const disconnect = vi.fn();
    const OriginalIO = window.IntersectionObserver;
    class FakeIntersectionObserver {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        observerCallback = cb;
      }
      observe = vi.fn();
      disconnect = disconnect;
    }
    Object.defineProperty(window, 'IntersectionObserver', {
      configurable: true,
      writable: true,
      value: FakeIntersectionObserver,
    });
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(
      () => new Promise<void>((_resolve, reject) => { rejectPlay = reject; }),
    );
    try {
      const element = createWonderVideoView({ preview: preview(), autoplay: 'in-view' });
      document.body.appendChild(element);
      try {
        observerCallback!([{ isIntersecting: true }]);
        teardownWonderVideoView(element);
        expect(pause).toHaveBeenCalledTimes(1);
        expect(disconnect).toHaveBeenCalledTimes(1);

        rejectPlay(new Error('aborted on unmount'));
        await Promise.resolve();
        await Promise.resolve();
        expect(element.dataset.wonderVideoState).not.toBe('fallback');
      } finally {
        element.remove();
      }
    } finally {
      pause.mockRestore();
      play.mockRestore();
      Object.defineProperty(window, 'IntersectionObserver', {
        configurable: true,
        writable: true,
        value: OriginalIO,
      });
    }
  });
});
