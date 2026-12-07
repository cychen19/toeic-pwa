const CORE_CACHE = 'toeic-core-v2';
const AUDIO_CACHE = 'toeic-audio-v1';

const CORE_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './db.js',
  './app.js',
  './manifest.json',
  './data/vocab.json',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CORE_CACHE)
      .then((cache) => cache.addAll(CORE_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            // Only remove outdated core/legacy caches; preserve AUDIO_CACHE across UI updates
            .filter((key) => key !== CORE_CACHE && key !== AUDIO_CACHE)
            .map((oldKey) => caches.delete(oldKey))
        )
      )
      .then(() => self.clients.claim())
  );
});

/**
 * Build a proper HTTP 206 Partial Content response for iOS Safari <audio> Range requests.
 */
async function buildRangeResponse(cachedResponse, rangeHeader) {
  const buffer = await cachedResponse.arrayBuffer();
  const total = buffer.byteLength;
  const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);

  if (!match) {
    return new Response(buffer, {
      status: 200,
      headers: {
        'Content-Type': cachedResponse.headers.get('Content-Type') || 'audio/mpeg',
        'Content-Length': String(total),
        'Accept-Ranges': 'bytes'
      }
    });
  }

  let start = match[1] === '' ? 0 : parseInt(match[1], 10);
  let end = match[2] === '' ? total - 1 : parseInt(match[2], 10);

  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${total}` }
    });
  }

  end = Math.min(end, total - 1);
  const sliced = buffer.slice(start, end + 1);

  return new Response(sliced, {
    status: 206,
    statusText: 'Partial Content',
    headers: {
      'Content-Type': cachedResponse.headers.get('Content-Type') || 'audio/mpeg',
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': String(sliced.byteLength),
      'Accept-Ranges': 'bytes'
    }
  });
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  const rangeHeader = request.headers.get('range');
  const isAudio = url.pathname.endsWith('.mp3');
  const targetCacheName = isAudio ? AUDIO_CACHE : CORE_CACHE;

  event.respondWith(
    (async () => {
      const cache = await caches.open(targetCacheName);
      const cacheKey = new Request(url.href, { method: 'GET' });
      const cached = await cache.match(cacheKey, { ignoreVary: true });

      if (cached) {
        if (rangeHeader) {
          return buildRangeResponse(cached, rangeHeader);
        }
        return cached;
      }

      try {
        if (isAudio && rangeHeader) {
          // Fetch full MP3 once so it can be stored cleanly in AUDIO_CACHE, then serve Range slice
          const fullResponse = await fetch(url.href);
          if (fullResponse && fullResponse.ok && fullResponse.status === 200) {
            await cache.put(cacheKey, fullResponse.clone());
            return buildRangeResponse(fullResponse, rangeHeader);
          }
          return fetch(request);
        }

        const networkResponse = await fetch(request);
        if (
          networkResponse &&
          networkResponse.ok &&
          networkResponse.status === 200 &&
          networkResponse.type !== 'opaque'
        ) {
          await cache.put(cacheKey, networkResponse.clone());
        }
        return networkResponse;
      } catch (err) {
        if (request.mode === 'navigate') {
          const coreCache = await caches.open(CORE_CACHE);
          const fallbackIndex = await coreCache.match('./index.html');
          if (fallbackIndex) return fallbackIndex;
        }
        throw err;
      }
    })()
  );
});
