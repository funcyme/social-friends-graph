/*
 * Passive capture background script (Firefox).
 *
 * What this does:
 *   - watches requests the page itself makes to a small whitelist of
 *     friends/followers/following/profile endpoints,
 *   - copies the response body via webRequest.filterResponseData while
 *     passing every byte through to the page unchanged,
 *   - parses the copy into normalised observations and discards the raw
 *     payload immediately.
 *
 * What this never does: click, scroll, navigate, send its own requests to
 * the sites, read cookies/tokens/headers, or store raw payloads.
 */
/* global SFGParsers, SFGStore */
'use strict';

var STORAGE_KEY = 'sfg_state_v1';
var MAX_PAYLOAD_BYTES = 5 * 1024 * 1024;

var state = SFGStore.createState();
var stateLoaded = false;
var writeQueue = Promise.resolve();
var routeByTab = {}; // tabId -> parsed route (from content.js)

function persist() {
  // Serialise writes so concurrent captures cannot clobber each other.
  writeQueue = writeQueue.then(function () {
    return browser.storage.local.set({ [STORAGE_KEY]: state });
  }).catch(function () { /* storage errors must not break browsing */ });
  return writeQueue;
}

function loadState() {
  return browser.storage.local.get(STORAGE_KEY).then(function (result) {
    var saved = result && result[STORAGE_KEY];
    if (saved && saved.version === 1) {
      state = Object.assign(SFGStore.createState(), saved);
      state.settings = Object.assign(
        { facebook: true, instagram: true, x: true }, saved.settings || {});
      state.diagnostics = Object.assign(
        SFGStore.createState().diagnostics, saved.diagnostics || {});
    }
    stateLoaded = true;
    updateBadge();
  }).catch(function () {
    stateLoaded = true;
  });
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
  persist();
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

browser.webRequest.onBeforeRequest.addListener(
  onBeforeRequest,
  {
    urls: [
      '*://*.facebook.com/*',
      '*://*.instagram.com/*',
      '*://x.com/*',
      '*://*.x.com/*',
      '*://twitter.com/*',
      '*://*.twitter.com/*'
    ]
  },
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
    // Visible profile links from a Facebook list page (server-rendered
    // first chunk). Validated/normalised by the parser module; stored as
    // a partial observation only.
    var domRoute = SFGParsers.parseRoute(message.url || '');
    var obs = SFGParsers.domObservation(
      domRoute, message.users, SFGParsers.sanitizedPattern(message.url || ''));
    if (obs && SFGStore.applyObservation(state, obs)) {
      updateBadge();
      persist();
    }
    return undefined;
  }

  if (message.type === 'getStatus') {
    var status = SFGStore.summarize(state);
    status.current_route = routeByTab[message.tabId] || null;
    return Promise.resolve(status);
  }

  if (message.type === 'exportCapture') {
    return Promise.resolve(SFGStore.exportCapture(state));
  }

  if (message.type === 'setServiceEnabled') {
    if (SFGStore.SERVICES.indexOf(message.service) !== -1) {
      state.settings[message.service] = !!message.enabled;
      persist();
    }
    return Promise.resolve(SFGStore.summarize(state));
  }

  if (message.type === 'clearData') {
    var settings = state.settings;
    state = SFGStore.createState();
    state.settings = settings;
    updateBadge();
    return persist().then(function () { return SFGStore.summarize(state); });
  }

  return undefined;
});

loadState();
