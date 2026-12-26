/*
 * Passive capture background script (Firefox).
 *
 * What this does:
 *   - watches requests the page itself makes to a small whitelist of
 *     friends/followers/following/profile endpoints,
 *   - copies the response body via webRequest.filterResponseData while
 *     passing every byte through to the page unchanged,
 *   - parses the copy into normalised observations and discards the raw
 *     payload immediately,
 *   - downloads the profile pictures whose URLs were captured that way
 *     (the one request the extension makes itself; see fetchPfp) and
 *     stores them next to the database unless --nopfp is set.
 *
 * What this never does: click, scroll, navigate, send its own requests to
 * the sites for lists, read cookies/tokens/headers, or store raw payloads.
 */
/* global SFGParsers, SFGStore */
'use strict';

var STORAGE_KEY = 'sfg_state_v1';
var PFP_STORAGE_KEY = 'sfg_pfps_v1';
var MAX_PAYLOAD_BYTES = 5 * 1024 * 1024;
var MAX_PFP_BYTES = 2 * 1024 * 1024;
var CAPTURE_SOURCES = ['all', 'following', 'followers', 'friends'];

var state = SFGStore.createState();
var pfps = {}; // node key -> {url, mime, bytes, data_url, fetched_at}
var stateLoaded = false;
var writeQueue = Promise.resolve();
var pfpQueue = Promise.resolve();
var routeByTab = {}; // tabId -> parsed route (from content.js)

function persist() {
  // Serialise writes so concurrent captures cannot clobber each other.
  writeQueue = writeQueue.then(function () {
    return browser.storage.local.set({ [STORAGE_KEY]: state });
  }).catch(function () { /* storage errors must not break browsing */ });
  return writeQueue;
}

function persistPfps() {
  writeQueue = writeQueue.then(function () {
    return browser.storage.local.set({ [PFP_STORAGE_KEY]: pfps });
  }).catch(function () { /* quota/full storage must not break browsing */ });
  return writeQueue;
}

function loadState() {
  return browser.storage.local.get([STORAGE_KEY, PFP_STORAGE_KEY]).then(function (result) {
    var saved = result && result[STORAGE_KEY];
    if (saved && saved.version === 1) {
      state = Object.assign(SFGStore.createState(), saved);
      state.settings = Object.assign(SFGStore.defaultSettings(), saved.settings || {});
      if (CAPTURE_SOURCES.indexOf(state.settings.source) === -1) {
        state.settings.source = 'all';
      }
      state.settings.limit = Math.max(0, parseInt(state.settings.limit, 10) || 0);
      state.diagnostics = Object.assign(
        SFGStore.createState().diagnostics, saved.diagnostics || {});
    }
    if (result && result[PFP_STORAGE_KEY]) pfps = result[PFP_STORAGE_KEY];
    stateLoaded = true;
    updateBadge();
  }).catch(function () {
    stateLoaded = true;
  });
}

function arrayBufferToBase64(buffer) {
  var bytes = new Uint8Array(buffer);
  var binary = '';
  var chunk = 0x8000;
  for (var i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/* Download one captured profile-picture URL (CDN only, no credentials,
 * bounded size) and keep it as a data URL next to the database. */
function fetchPfp(job) {
  return fetch(job.url, { credentials: 'omit', redirect: 'follow' }).then(function (res) {
    if (!res.ok) throw new Error('HTTP ' + res.status);
    var declared = parseInt(res.headers.get('content-length'), 10);
    if (declared > MAX_PFP_BYTES) throw new Error('oversized');
    return res.arrayBuffer().then(function (buffer) {
      if (buffer.byteLength > MAX_PFP_BYTES) throw new Error('oversized');
      var mime = (res.headers.get('content-type') || '').split(';')[0].trim() || 'image/jpeg';
      return {
        url: job.url,
        mime: mime,
        bytes: buffer.byteLength,
        data_url: 'data:' + mime + ';base64,' + arrayBufferToBase64(buffer),
        fetched_at: new Date().toISOString()
      };
    });
  });
}

function enqueuePfpJobs() {
  if (!stateLoaded || state.settings.nopfp) return;
  var jobs = SFGStore.collectPfpJobs(state, pfps);
  if (!jobs.length) return;
  // One download at a time, chained so bursts of captures cannot flood
  // the network or interleave storage writes.
  pfpQueue = pfpQueue.then(function () {
    var chain = Promise.resolve();
    jobs.forEach(function (job) {
      chain = chain.then(function () {
        return fetchPfp(job).then(function (saved) {
          pfps[job.key] = saved;
          state.diagnostics.pfp_saved += 1;
        }).catch(function () {
          state.diagnostics.pfp_errors += 1;
        }).then(function () {
          return persistPfps();
        });
      });
    });
    return chain;
  }).catch(function () { /* a failed batch stops nothing else */ });
}

/* Database size for the popup: real storage usage when Firefox reports
 * it, otherwise the JSON state size plus the picture data URLs. */
function storageStatus(status) {
  var stats = SFGStore.pfpStats(pfps);
  var estimated = status.storage_bytes + Object.keys(pfps).reduce(function (sum, k) {
    return sum + ((pfps[k] && pfps[k].data_url) || '').length;
  }, 0);
  status.storage = {
    total_bytes: estimated,
    state_bytes: status.storage_bytes,
    pfp_bytes: stats.bytes,
    pfp_count: stats.count
  };
  if (browser.storage.local.getBytesInUse) {
    return browser.storage.local.getBytesInUse().then(function (bytes) {
      if (typeof bytes === 'number') status.storage.total_bytes = bytes;
      return status;
    }).catch(function () { return status; });
  }
  return Promise.resolve(status);
}

function statusWithRoute(tabId) {
  var status = SFGStore.summarize(state);
  status.current_route = routeByTab[tabId] || null;
  return storageStatus(status);
}

function updateBadge() {
  try {
    var count = Object.keys(state.nodes).length;
    browser.action.setBadgeText({ text: count ? String(count) : '' });
    browser.action.setBadgeBackgroundColor({ color: '#386641' });
  } catch (e) { /* badge is cosmetic */ }
}

function handleParsed(ctx, text) {
  var parsed = null;
  try {
    parsed = SFGParsers.parseResponse(text, ctx);
  } catch (e) {
    state.diagnostics.parse_errors += 1;
    persist();
    return;
  }
  if (!parsed) {
    // The endpoint matched but the shape is unknown (platform changed its
    // payload). Count it, tell the user via the popup, store nothing raw.
    state.diagnostics.unknown_shape += 1;
    persist();
    return;
  }
  if (parsed.type === 'profile') {
    SFGStore.applyProfile(state, parsed);
  } else {
    SFGStore.applyObservation(state, parsed);
  }
  updateBadge();
  persist().then(enqueuePfpJobs);
}

function onBeforeRequest(details) {
  if (!stateLoaded) return {};
  var route = routeByTab[details.tabId] || null;
  if (!route || !route.relation) {
    // The content script reports SPA routes on a poll, so the first list
    // request after a click can beat it. The request's own document URL
    // is a race-free fallback for recognising the list context.
    var docRoute = SFGParsers.parseRoute(details.documentUrl || details.originUrl || '');
    if (docRoute && docRoute.relation) route = docRoute;
  }
  var ctx = null;
  try {
    ctx = SFGParsers.matchRequest(details.url, route, details.requestBody);
  } catch (e) {
    return {};
  }
  if (!ctx) return {}; // not whitelisted: do not touch the response at all
  if (state.settings[ctx.service] === false) return {};
  if (ctx.kind !== 'profile' && ctx.relation &&
      !SFGStore.relationAllowed(state.settings, ctx.relation)) {
    return {}; // --source filter: this relation is not being captured
  }

  var filter;
  try {
    filter = browser.webRequest.filterResponseData(details.requestId);
  } catch (e) {
    return {};
  }

  var chunks = [];
  var bufferedBytes = 0;
  var oversized = false;

  filter.ondata = function (event) {
    // Always pass the bytes through unchanged first; buffering a copy for
    // parsing must never delay or alter what the page receives.
    filter.write(event.data);
    if (oversized) return;
    bufferedBytes += event.data.byteLength;
    if (bufferedBytes > MAX_PAYLOAD_BYTES) {
      oversized = true;
      chunks = [];
      state.diagnostics.oversized_payloads += 1;
      persist();
      return;
    }
    chunks.push(event.data);
  };

  filter.onstop = function () {
    try { filter.disconnect(); } catch (e) { /* already closed */ }
    if (oversized || !chunks.length) return;
    var total = chunks.reduce(function (sum, c) { return sum + c.byteLength; }, 0);
    var merged = new Uint8Array(total);
    var offset = 0;
    chunks.forEach(function (c) {
      merged.set(new Uint8Array(c), offset);
      offset += c.byteLength;
    });
    chunks = [];
    var text = new TextDecoder('utf-8').decode(merged);
    // Raw payload is discarded right after parsing inside handleParsed.
    handleParsed(ctx, text);
  };

  filter.onerror = function () {
    chunks = [];
  };

  return {};
}

var LISTEN_URLS = [];
SFGParsers.SERVICES.forEach(function (service) {
  LISTEN_URLS = LISTEN_URLS.concat(service.hostPatterns);
});

browser.webRequest.onBeforeRequest.addListener(
  onBeforeRequest,
  { urls: LISTEN_URLS },
  ['blocking', 'requestBody']
);

browser.tabs.onRemoved.addListener(function (tabId) {
  delete routeByTab[tabId];
});

browser.runtime.onMessage.addListener(function (message, sender) {
  if (!message || !message.type) return undefined;

  if (message.type === 'route') {
    if (sender.tab && sender.tab.id !== undefined) {
      routeByTab[sender.tab.id] = SFGParsers.parseRoute(message.url);
    }
    return undefined;
  }

  if (message.type === 'domObservation') {
    // Visible profile links from a list page (server-rendered first
    // chunk, e.g. Facebook/TikTok). Validated/normalised by the service
    // module; stored as a partial observation only.
    var domRoute = SFGParsers.parseRoute(message.url || '');
    var obs = SFGParsers.domObservation(
      domRoute, message.users, SFGParsers.sanitizedPattern(message.url || ''));
    if (obs && SFGStore.applyObservation(state, obs)) {
      updateBadge();
      persist().then(enqueuePfpJobs);
    }
    return undefined;
  }

  if (message.type === 'domProfile') {
    // Server-rendered profile data read by the content script (TikTok
    // rehydration JSON). Re-normalised here before it touches the store.
    var serviceMod = SFGParsers.byId(message.service);
    var rawUser = message.profile && message.profile.user;
    if (serviceMod && rawUser) {
      var user = SFGParsers.normalizeUser(rawUser, message.service);
      if (user && SFGStore.applyProfile(state, {
        type: 'profile',
        service: message.service,
        user: user,
        counts: message.profile.counts || {},
        captured_at: new Date().toISOString(),
        source_url_pattern: SFGParsers.sanitizedPattern(message.url || '')
      })) {
        updateBadge();
        persist().then(enqueuePfpJobs);
      }
    }
    return undefined;
  }

  if (message.type === 'getStatus') {
    return statusWithRoute(message.tabId);
  }

  if (message.type === 'exportCapture') {
    return Promise.resolve(SFGStore.exportCapture(state, undefined, pfps));
  }

  if (message.type === 'setServiceEnabled') {
    if (SFGStore.SERVICES.indexOf(message.service) !== -1) {
      state.settings[message.service] = !!message.enabled;
      persist();
    }
    return statusWithRoute(message.tabId);
  }

  if (message.type === 'setSettings') {
    var incoming = message.settings || {};
    if (CAPTURE_SOURCES.indexOf(incoming.source) !== -1) {
      state.settings.source = incoming.source;
    }
    if (incoming.force !== undefined) state.settings.force = !!incoming.force;
    if (incoming.nopfp !== undefined) state.settings.nopfp = !!incoming.nopfp;
    if (incoming.limit !== undefined) {
      state.settings.limit = Math.max(0, parseInt(incoming.limit, 10) || 0);
    }
    persist().then(enqueuePfpJobs);
    return statusWithRoute(message.tabId);
  }

  if (message.type === 'clearData') {
    var settings = state.settings;
    state = SFGStore.createState();
    state.settings = settings;
    pfps = {};
    updateBadge();
    return persist().then(persistPfps).then(function () {
      return statusWithRoute(null);
    });
  }

  return undefined;
});

loadState();
