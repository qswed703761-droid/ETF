// 離線快取：外殼（頁面、圖示）先用快取；資料 data/etfs.json 與頁面本身「網路優先」，沒網路才用快取。
const VER = "etf-v1";
const SHELL = ["./", "index.html", "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png"];
self.addEventListener("install", e => { e.waitUntil(caches.open(VER).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VER).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin) return;   // 跨網域（雷達等級、即時報價）不經快取
  const networkFirst = req.mode === "navigate" || url.pathname.endsWith("/data/etfs.json") || url.pathname.endsWith("index.html");
  if (networkFirst) {
    e.respondWith(fetch(req).then(r => { const copy = r.clone(); caches.open(VER).then(c => c.put(req, copy)); return r; })
      .catch(() => caches.match(req).then(r => r || caches.match("index.html"))));
  } else {
    e.respondWith(caches.match(req).then(r => r || fetch(req).then(res => { const copy = res.clone(); caches.open(VER).then(c => c.put(req, copy)); return res; })));
  }
});
