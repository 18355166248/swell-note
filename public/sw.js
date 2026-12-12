const CACHE_PREFIX = "swell-note-shell-"
const { assets = [], version = "dev" } = self.swellShell ?? {}
const CACHE_NAME = CACHE_PREFIX + version
const APP_SHELL = ["/", "/manifest.webmanifest", "/swell-note.svg", ...assets]

self.addEventListener("install", (event) => {
  // 整套新资源就绪后才接管，安装失败时仍可使用上一版本。
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME)
    await cache.addAll(APP_SHELL.map((url) => url.startsWith("/assets/") ? url : new Request(url, { cache: "reload" })))
    await self.skipWaiting()
  })())
})

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys()
    await Promise.all(keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME).map((key) => caches.delete(key)))
    await self.clients.claim()
  })())
})

self.addEventListener("fetch", (event) => {
  const request = event.request
  const url = new URL(request.url)
  if (request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/webdav")) return
  if (request.mode === "navigate") {
    event.respondWith(fetch(request).catch(() => caches.match("/", { cacheName: CACHE_NAME })))
    return
  }
  if (!url.pathname.startsWith("/assets/") && !APP_SHELL.includes(url.pathname)) return

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME).catch(() => null)
    // 同源带哈希的静态产物不随 Origin 变化。模块请求的 Origin 可能与安装时不同。
    const cached = await cache?.match(request, { ignoreVary: url.pathname.startsWith("/assets/") }).catch(() => undefined)
    if (cached) return cached
    const response = await fetch(request)
    // 在响应交还页面前克隆，缓存写入受限也不影响在线读取。
    if (cache && response.ok && response.status !== 206) {
      const copy = response.clone()
      event.waitUntil(cache.put(request, copy).catch(() => undefined))
    }
    return response
  })())
})
