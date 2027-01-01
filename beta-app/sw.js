"use strict";

const CACHE_NAME = "gamskills-beta-shell-v2";
const APP_SHELL = [
    "/beta-app/",
    "/beta-app/index.html",
    "/beta-app/app.css",
    "/beta-app/app.js",
    "/beta-app/manifest.webmanifest",
    "/beta-app/icons/icon-192.png",
    "/beta-app/icons/icon-512.png"
];

self.addEventListener("install", event => {
    event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(APP_SHELL)));
    self.skipWaiting();
});

self.addEventListener("activate", event => {
    event.waitUntil(
        caches.keys().then(keys => Promise.all(
            keys.filter(key => key.startsWith("gamskills-beta-") && key !== CACHE_NAME)
                .map(key => caches.delete(key))
        ))
    );
    self.clients.claim();
});

self.addEventListener("fetch", event => {
    const requestUrl = new URL(event.request.url);
    if (requestUrl.origin !== self.location.origin ||
        requestUrl.pathname.startsWith("/api/") ||
        !requestUrl.pathname.startsWith("/beta-app/")) {
        return;
    }

    event.respondWith(fetch(event.request).catch(async () => {
        const cached = await caches.match(event.request);
        return cached || caches.match("/beta-app/index.html");
    }));
});
