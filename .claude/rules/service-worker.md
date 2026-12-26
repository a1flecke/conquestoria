---
paths:
  - "public/sw.js"
  - "scripts/version-sw-cache.mjs"
  - "tests/adapters/platform/service-worker.test.ts"
---

# Service Worker Rules

Split out of `game-systems.md` (#2005), where it loaded for systems edits but not for the service worker itself.

## Caching invariants (#1830)
- `public/sw.js` must intercept only same-origin `GET` requests over `http:`/`https:` — never `POST`, cross-origin, or browser-extension URLs.
- Only cache full, cacheable responses (`response.status === 200` and `basic` response type) — NEVER call `cache.put()` on `206 Partial Content` (audio/media range requests throw `TypeError`), opaque, or error responses.
- Wrap `self.clients.claim()` inside `activate`'s `event.waitUntil(...)`, wrap background cache writes/revalidation in `event.waitUntil(...)`, and catch `cache.put()` rejections so quota errors never reject the returned response. Pinned in `tests/adapters/platform/service-worker.test.ts`.
- Install fetches every precached file with `cache: 'no-cache'`. GitHub Pages sends `max-age=600`, so a plain request
  stores the previous deploy's page in the new version's cache for anyone who visited in the ten minutes before it.
