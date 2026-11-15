// Minimal service worker: needed so Chrome allows "Install app" and the share target.
self.addEventListener("install", function(){ self.skipWaiting(); });
self.addEventListener("activate", function(e){ e.waitUntil(self.clients.claim()); });
// No respondWith: every request (including downloads) goes straight to the network.
self.addEventListener("fetch", function(){});
