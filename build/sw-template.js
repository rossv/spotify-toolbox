// Only build-generated, same-origin application files are cached.
const cacheName = 'spotify-toolbox-shell-__VERSION__'
const files = /* __PRECACHE__ */ []
const scope = new URL(self.registration.scope)
const shellUrl = new URL('index.html', scope).href
const allowed = new Set(files.map((file) => new URL(file, scope).href))

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(cacheName)
      .then((cache) =>
        cache.addAll(
          [...allowed].map((url) => new Request(url, { cache: 'reload' })),
        ),
      ),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (key) =>
                (key.startsWith('spotify-toolbox-shell-') ||
                  key.startsWith('spotify-toolbox-static-')) &&
                key !== cacheName,
            )
            .map((key) => caches.delete(key)),
        ),
      ),
  )
})

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting()
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  const url = new URL(request.url)
  // OAuth callbacks and all query-bearing, cross-origin and non-GET requests bypass the worker.
  if (request.method !== 'GET' || url.origin !== scope.origin || url.search)
    return
  if (request.mode === 'navigate') {
    if (
      url.pathname !== scope.pathname &&
      url.pathname !== new URL('index.html', scope).pathname
    )
      return
    event.respondWith(
      caches
        .open(cacheName)
        .then((cache) => cache.match(shellUrl))
        .then((response) => response || fetch(request)),
    )
    return
  }
  if (!allowed.has(url.href)) return
  event.respondWith(
    caches
      .open(cacheName)
      .then((cache) => cache.match(url.href))
      .then((response) => response || fetch(request)),
  )
})
