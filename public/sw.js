// Cache versioned application assets only. Navigation and all Spotify requests use the network.
const cacheName = 'spotify-toolbox-static-v1'
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (key) =>
                key.startsWith('spotify-toolbox-static-') && key !== cacheName,
            )
            .map((key) => caches.delete(key)),
        ),
      ),
  )
})
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  const assets = new URL('assets/', self.registration.scope)
  if (
    event.request.method !== 'GET' ||
    url.origin !== assets.origin ||
    url.search ||
    !url.pathname.startsWith(assets.pathname) ||
    !/\.[\w-]+$/.test(url.pathname)
  )
    return
  event.respondWith(
    (async () => {
      const cache = await caches.open(cacheName)
      const cached = await cache.match(event.request)
      if (cached) return cached
      const response = await fetch(event.request)
      if (response.ok && response.type === 'basic')
        await cache.put(event.request, response.clone())
      return response
    })(),
  )
})
