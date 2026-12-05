/* Eva PWA Service Worker — Scope /founder/ — Privacidad 100% local */
const EVA_CACHE_VERSION = "eva-pwa-v1";
const EVA_STATIC_PRECACHE = [
  "/eva_robot.jpg",
  "/eva_worlds_map.jpg",
  "/eva-icon-192.png",
  "/eva-icon-512.png",
  "/founder/eva-manifest.webmanifest"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(EVA_CACHE_VERSION).then((cache) => {
      return Promise.allSettled(
        EVA_STATIC_PRECACHE.map((url) =>
          fetch(url, { cache: "no-cache" }).then((res) => {
            if (res && res.ok && !res.redirected) {
              return cache.put(url, res);
            }
          })
        )
      );
    })
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key.startsWith("eva-pwa-") && key !== EVA_CACHE_VERSION)
          .map((key) => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

function isCacheableResponse(res) {
  return Boolean(res && res.ok && !res.redirected && res.type !== "opaque" && res.status === 200);
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (!req || req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never cache live conversational AI, audio transcription, neural TTS, or eval endpoints
  if (
    url.pathname.startsWith("/api/eva-chat") ||
    url.pathname.startsWith("/api/eva-audio") ||
    url.pathname.startsWith("/api/eva-tts") ||
    url.pathname.startsWith("/api/eva-evaluate") ||
    url.pathname.startsWith("/api/security")
  ) {
    return;
  }

  // Network-first for authenticated founder app shell, JS engine, and catalog so auth stays fresh online
  // and offline launches gracefully serve the last authenticated local shell.
  if (
    url.pathname === "/founder/eva" ||
    url.pathname === "/founder/eva-engine.js" ||
    url.pathname === "/founder/eva-manifest.webmanifest" ||
    url.pathname.startsWith("/api/eva-exercises")
  ) {
    event.respondWith(
      fetch(req)
        .then(async (res) => {
          // Only cache valid HTML/JS/JSON 200 non-redirected responses (never cache login walls!)
          const ct = (res.headers.get("content-type") || "").toLowerCase();
          if (!isCacheableResponse(res) || ct.includes("error")) return res;
          if (url.pathname === "/founder/eva") {
            const htmlPreview = await res.clone().text();
            if (!htmlPreview.includes('data-eva-shell="true"')) return res;
          }
          const copy = res.clone();
          caches.open(EVA_CACHE_VERSION).then((cache) => cache.put(req, copy)).catch(() => {});
          return res;
        })
        .catch(() => caches.match(req))
    );
    return;
  }

  // Cache-first for static Eva images & icons
  if (EVA_STATIC_PRECACHE.includes(url.pathname)) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (isCacheableResponse(res)) {
            const copy = res.clone();
            caches.open(EVA_CACHE_VERSION).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return res;
        });
      })
    );
  }
});
