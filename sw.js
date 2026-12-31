// Service Worker for Online Curling PWA
const CACHE_NAME = 'curling-v143';
const ASSETS = [
    './',
    './index.html',
    './style.css',
    './physics.js',
    './physics-worker.js',
    './lessons.js',
    './bot-engine.js',
    './bot.js',
    './network.js',
    './game.js',
    './logo.png',
    './icon-192.png',
    './badge-72.png',
    './manifest.json'
];

// Install: cache all core assets
self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) => {
            return cache.addAll(ASSETS);
        })
    );
    // Activate immediately (don't wait for old SW to finish)
    self.skipWaiting();
});

// Activate: clean up old caches
self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) => {
            return Promise.all(
                keys.filter((key) => key !== CACHE_NAME)
                    .map((key) => caches.delete(key))
            );
        })
    );
    // Take control of all pages immediately
    self.clients.claim();
});

// Fetch: network-first strategy for HTML, cache-first for assets
self.addEventListener('fetch', (event) => {
    if (event.request.method !== 'GET') return;
    const url = new URL(event.request.url);

    // HTML pages: try network first, fall back to cache
    if (event.request.mode === 'navigate') {
        event.respondWith(
            fetch(event.request)
                .then((response) => {
                    // Update cache with fresh version
                    const clone = response.clone();
                    caches.open(CACHE_NAME).then((cache) => {
                        cache.put(event.request, clone);
                    });
                    return response;
                })
                .catch(() => caches.match(event.request))
        );
        return;
    }

    // JS/CSS: network first, fall back to cache (ensures fresh code)
    if (url.pathname.endsWith('.js') || url.pathname.endsWith('.css')) {
        event.respondWith(
            fetch(event.request).then((response) => {
                const clone = response.clone();
                caches.open(CACHE_NAME).then((cache) => {
                    cache.put(event.request, clone);
                });
                return response;
            }).catch(() => caches.match(event.request))
        );
        return;
    }

    // Other assets (images, etc.): cache first, then network
    event.respondWith(
        caches.match(event.request).then((cached) => {
            if (cached) {
                // Return cache but also update in background
                fetch(event.request).then((response) => {
                    caches.open(CACHE_NAME).then((cache) => {
                        cache.put(event.request, response);
                    });
                }).catch(() => { });
                return cached;
            }
            // Not cached — fetch from network and cache it
            return fetch(event.request).then((response) => {
                const clone = response.clone();
                caches.open(CACHE_NAME).then((cache) => {
                    cache.put(event.request, clone);
                });
                return response;
            });
        })
    );
});

// Push notification. v130: the server only pushes when the player is NOT
// looking at the game, so always show it (skipping when a tab is focused
// could swallow a turn alert on desktop where "focused" lingers).
self.addEventListener('push', (event) => {
    let data = {};
    try { data = event.data ? event.data.json() : {}; } catch (_) { data = { body: event.data && event.data.text() }; }
    const title = data.title || "It's your turn!";
    const body = data.body || 'Your opponent has thrown. Time to deliver your stone!';
    const gameCode = data.gameCode || '';

    event.waitUntil((async () => {
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        // If the player is literally looking at THIS game, just nudge the page
        const visible = clients.find((c) => c.visibilityState === 'visible' && c.focused);
        if (visible && data.kind === 'turn') {
            visible.postMessage({ type: 'open_game', gameCode });
            return;
        }
        if (self.navigator && 'setAppBadge' in self.navigator && data.kind === 'turn') {
            try { await self.navigator.setAppBadge(); } catch (_) { }
        }
        await self.registration.showNotification(title, {
            body,
            icon: './icon-192.png',
            badge: './badge-72.png',
            // One notification per game; a newer turn replaces the older one
            // (messages get their own, so they never replace a turn alert)
            tag: data.kind === 'friend' ? `friend-${data.fromUserId}` : gameCode ? `${data.kind === 'chat' ? 'chat' : 'game'}-${gameCode}` : 'curling',
            renotify: true,
            requireInteraction: false,
            vibrate: [200, 100, 200],
            timestamp: Date.now(),
            data: { gameCode, kind: data.kind },
            actions: gameCode ? [{ action: 'play', title: 'Play now' }]
                : data.kind === 'friend' ? [{ action: 'open', title: 'Open' }] : [],
        });
    })());
});

// Notification click: focus an open game window and switch it to this game
// (no full reload), or open the app deep-linked to the game.
self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const gameCode = event.notification.data?.gameCode || '';
    const kind = event.notification.data?.kind; // an invite is joined, a game is resumed
    const targetUrl = kind === 'friend' ? './?friends=1' : gameCode ? `./?${kind === 'invite' ? 'join' : 'game'}=${gameCode}` : './';

    event.waitUntil((async () => {
        if (self.navigator && 'clearAppBadge' in self.navigator) {
            try { await self.navigator.clearAppBadge(); } catch (_) { }
        }
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const client = clients.find((c) => 'focus' in c);
        if (client) {
            await client.focus();
            if (gameCode) client.postMessage({ type: 'open_game', gameCode, kind });
            else if (kind === 'friend') client.postMessage({ type: 'open_friends' });
            return;
        }
        await self.clients.openWindow(targetUrl);
    })());
});

// Browser rotated the push subscription — tell open pages to re-register it.
self.addEventListener('pushsubscriptionchange', (event) => {
    event.waitUntil((async () => {
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        clients.forEach((c) => c.postMessage({ type: 'push_resubscribe' }));
    })());
});
