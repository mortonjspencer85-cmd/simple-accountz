// Simple Accountz offline cache. Pages load from the network when online and
// fall back to the saved copy when the signal drops.
const CACHE = "simpleaccountz-v41";
const FILES = ["./", "index.html", "app.html", "app-state.js", "print.html", "print.js", "icon.svg", "icon-192.png", "icon-512.png", "manifest.webmanifest"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

// The open page asks a waiting copy to take over, so a reopen picks up the new app.
self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "skipWaiting") self.skipWaiting();
});

// A message from the server arrives even when the app is closed.
self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (error) { data = { body: event.data ? event.data.text() : "" }; }
  event.waitUntil(self.registration.showNotification(String(data.title || "Simple Accountz").slice(0, 80), {
    body: String(data.body || "").replace(/[\u0000-\u001f]/g, " ").slice(0, 140),
    icon: "icon-192.png",
    badge: "icon-192.png",
    tag: String(data.tag || "simpleaccountz"),
    data: { url: "app.html" }
  }));
});

// Tapping it opens the app, or brings the open one forward.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
    for (const win of windows) if ("focus" in win) return win.focus();
    return self.clients.openWindow(new URL("app.html", self.registration.scope).href);
  }));
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET" || new URL(request.url).origin !== self.location.origin) return;
  event.respondWith(
    (request.mode === "navigate" ? fetch(request, { cache: "reload" }) : fetch(request, { cache: "no-cache" }))
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(() => caches.match(request, { ignoreSearch: true }).then((hit) => hit || caches.match("app.html")))
  );
});
