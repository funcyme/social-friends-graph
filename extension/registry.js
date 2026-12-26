/*
 * Registry of capture services.
 *
 * Each supported service is one module in services/ (facebook.js,
 * instagram.js, x.js, tiktok.js) exporting the same contract:
 *
 *   id, label, hostnames[], hostPatterns[]       (for manifest/popup)
 *   parseRouteUrl(url, segments)                 -> route | null
 *   matchRequest(urlObj, route, body, pattern)   -> ctx | null
 *   parseResponse(text, ctx)                     -> observation/profile | null
 *   domObservation(route, rawUsers, pattern)     (optional DOM fallback)
 *   domUsers(doc, win, route)                    (optional, content script)
 *   domProfile(doc, win, route)                  (optional, content script)
 *
 * Adding a service = drop a new file in services/, add it to MODULES
 * below and to the script lists in manifest.json. Nothing else changes:
 * background.js, content.js, popup and store all go through this registry
 * (store.js keeps its own SERVICES id list in sync by test).
 *
 * The combined API is also exposed as the historical global `SFGParsers`
 * (extension/parsers.js is a Node shim for it) so existing consumers/tests
 * keep working unchanged.
 */
(function (root, factory) {
  'use strict';
  var deps = (typeof module !== 'undefined' && module.exports) ? {
    shared: require('./shared.js'),
    facebook: require('./services/facebook.js'),
    instagram: require('./services/instagram.js'),
    x: require('./services/x.js'),
    tiktok: require('./services/tiktok.js')
  } : {
    shared: root.SFGShared,
    facebook: root.SFGFacebook,
    instagram: root.SFGInstagram,
    x: root.SFGX,
    tiktok: root.SFGTikTok
  };
  var api = factory(deps);
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.SFGRegistry = api;
  root.SFGParsers = api;
})(typeof self !== 'undefined' ? self : this, function (deps) {
  'use strict';

  var S = deps.shared;
  var MODULES = [deps.facebook, deps.instagram, deps.x, deps.tiktok];

  var SERVICES = MODULES.map(function (m) {
    return { id: m.id, label: m.label, hostnames: m.hostnames, hostPatterns: m.hostPatterns };
  });

  function byId(id) {
    for (var i = 0; i < MODULES.length; i++) {
      if (MODULES[i].id === id) return MODULES[i];
    }
    return null;
  }

  function moduleForHost(hostname) {
    var host = String(hostname || '').replace(/^www\.|^m\./, '');
    for (var i = 0; i < MODULES.length; i++) {
      var m = MODULES[i];
      for (var j = 0; j < m.hostnames.length; j++) {
        if (S.hostIs(host, m.hostnames[j])) return m;
      }
    }
    return null;
  }

  function segmentsOf(u) {
    return u.pathname.split('/').filter(Boolean).map(function (s) {
      try { return decodeURIComponent(s); } catch (e) { return s; }
    });
  }

  function parseRoute(url) {
    // Returns {service, ownerUsername, ownerId, relation} or null.
    // Only the URL is inspected; no DOM, no CSS classes.
    var u;
    try { u = new URL(url); } catch (e) { return null; }
    var mod = moduleForHost(u.hostname);
    if (!mod) return null;
    return mod.parseRouteUrl(u, segmentsOf(u));
  }

  function matchRequest(url, route, requestBody) {
    var u;
    try { u = new URL(url); } catch (e) { return null; }
    var mod = moduleForHost(u.hostname);
    if (!mod) return null;
    return mod.matchRequest(u, route, requestBody, S.sanitizedPattern(url));
  }

  function parseResponse(text, ctx) {
    if (!ctx || !text) return null;
    var mod = byId(ctx.service);
    if (!mod) return null;
    var fullCtx = Object.assign({}, ctx, {
      capturedAt: ctx.capturedAt || new Date().toISOString()
    });
    return mod.parseResponse(text, fullCtx);
  }

  function domObservation(route, rawUsers, sourcePattern) {
    if (!route) return null;
    var mod = byId(route.service);
    if (!mod || !mod.domObservation) return null;
    return mod.domObservation(route, rawUsers, sourcePattern);
  }

  /*
   * Content-script extraction: returns messages to send to the background
   * ({type:'domObservation', service, users} /
   *  {type:'domProfile', service, profile}) for the current page, or [].
   */
  function extractDom(doc, win) {
    var route = parseRoute(win.location.href);
    if (!route) return [];
    var mod = byId(route.service);
    if (!mod) return [];
    var out = [];
    if (mod.domUsers) {
      var users = null;
      try { users = mod.domUsers(doc, win, route); } catch (e) { users = null; }
      if (users && users.length) {
        out.push({ type: 'domObservation', service: route.service, users: users });
      }
    }
    if (mod.domProfile) {
      var profile = null;
      try { profile = mod.domProfile(doc, win, route); } catch (e) { profile = null; }
      if (profile && profile.user) {
        out.push({ type: 'domProfile', service: route.service, profile: profile });
      }
    }
    return out;
  }

  var api = {
    SERVICES: SERVICES,
    byId: byId,
    moduleForHost: moduleForHost,
    parseRoute: parseRoute,
    matchRequest: matchRequest,
    parseResponse: parseResponse,
    domObservation: domObservation,
    extractDom: extractDom,
    // Shared helpers, re-exported for historical SFGParsers consumers.
    normalizeUser: S.normalizeUser,
    dedupeUsers: S.dedupeUsers,
    sanitizedPattern: S.sanitizedPattern,
    extractFriendlyName: S.extractFriendlyName
  };
  // Per-service parsers under their historical names (parseInstagramRest,
  // parseXTimeline, parseFacebookStream, parseTikTokList, ...).
  MODULES.forEach(function (m) {
    Object.keys(m).forEach(function (key) {
      if (/^parse[A-Z]/.test(key) && !api[key]) api[key] = m[key];
    });
  });
  return api;
});
