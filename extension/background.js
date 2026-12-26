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
 *   - downloads captured profile pictures and stores them next to the
 *     database, unless saving profile pictures is turned off.
 *
 * Bluesky and Mastodon have public APIs, so they are scanned directly from
 * the popup (api.js), but only after the user presses Start scan. Passive
 * capture never clicks, scrolls, navigates, sends list requests to
 * Facebook/Instagram/X/TikTok, reads cookies/tokens/headers, or stores raw
 * payloads.
 */
/* global SFGParsers, SFGStore, SFGApi */
'use strict';

var STORAGE_KEY = 'sfg_state_v1';
var PFP_STORAGE_KEY = 'sfg_pfps_v1';
var MAX_PAYLOAD_BYTES = 5 * 1024 * 1024;
var MAX_PFP_BYTES = 2 * 1024 * 1024;

var state = SFGStore.createState();
var pfps = {}; // node key -> {url, mime, bytes, data_url, fetched_at}
var stateLoaded = false;
var writeQueue = Promise.resolve();
var pfpQueue = Promise.resolve();
var routeByTab = {}; // tabId -> parsed route (from content.js)
var scanStatus = null;
var scanCancelRequested = false;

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
      state.settings = SFGStore.normalizeSettings(saved.settings);
      state.scan_settings = SFGApi.normalizeScanSettings(saved.scan_settings);
      state.diagnostics = Object.assign(
        SFGStore.createState().diagnostics, saved.diagnostics || {});
      // Diagnostic counters were renamed with the settings.
      if (saved.diagnostics) {
        state.diagnostics.ignored_connections_filter +=
          saved.diagnostics.ignored_source_filter || 0;
        state.diagnostics.people_limit_skipped_users +=
          saved.diagnostics.limit_skipped_users || 0;
      }
      delete state.diagnostics.ignored_source_filter;
      delete state.diagnostics.limit_skipped_users;
    }
    if (result && result[PFP_STORAGE_KEY]) pfps = result[PFP_STORAGE_KEY];
    if (!state.scan_settings) {
      state.scan_settings = SFGApi.normalizeScanSettings(null);
    }
    stateLoaded = true;
    updateBadge();
  }).catch(function () {
    state.scan_settings = SFGApi.normalizeScanSettings(null);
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
  if (!stateLoaded || state.settings.saveProfilePictures === false) return;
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
  status.scan_status = scanStatus;
  return storageStatus(status);
}

function existingCompleteList(service, relation, username) {
  var lists = Object.keys(state.lists).map(function (key) {
    return state.lists[key];
  });
  for (var i = 0; i < lists.length; i++) {
    var list = lists[i];
    if (list.service === service && list.relation === relation &&
        list.status === 'complete' && list.owner.username &&
        list.owner.username.toLowerCase() === username.toLowerCase()) {
      return list;
    }
  }
  return null;
}

function startApiScan(inputSettings) {
  if (scanStatus && scanStatus.running) {
    return Promise.reject(new Error('A scan is already running'));
  }
  var settings = SFGApi.normalizeScanSettings(inputSettings);
  if (!SFGApi.splitNames(settings.usernames).length) {
    return Promise.reject(new Error('Enter at least one username to scan'));
  }
  // One normal setting controls profile pictures everywhere.
  settings.keepProfilePictureLinks = state.settings.saveProfilePictures !== false;
  state.settings[settings.service] = true;
  state.scan_settings = settings;
  scanCancelRequested = false;
  scanStatus = {
    running: true, cancelled: false, service: settings.service,
    currentUser: null, currentDepth: 0, peopleScanned: 0,
    peopleSkipped: 0, listsScanned: 0, listsReused: 0, errors: [],
    startedAt: new Date().toISOString(), finishedAt: null
  };
  persist();

  // The scan keeps running after the popup closes. Every finished list is
  // applied and persisted immediately, including profile-picture downloads.
  SFGApi.scan({
    settings: settings,
    callbacks: {
      getExistingList: existingCompleteList,
      applyProfile: function (profile) {
        SFGStore.applyProfile(state, profile);
        updateBadge();
        persist().then(enqueuePfpJobs);
      },
      applyObservation: function (observation) {
        SFGStore.applyObservation(state, observation);
        updateBadge();
        persist().then(enqueuePfpJobs);
      },
      onProgress: function (status) { scanStatus = status; },
      shouldCancel: function () { return scanCancelRequested; }
    }
  }).then(function (status) {
    scanStatus = status;
    updateBadge();
    persist().then(enqueuePfpJobs);
  }).catch(function (error) {
    if (scanStatus) {
      scanStatus.running = false;
      scanStatus.currentUser = null;
      scanStatus.finishedAt = new Date().toISOString();
      scanStatus.errors = scanStatus.errors || [];
      scanStatus.errors.push({
        username: '',
        message: error && error.message ? error.message : String(error)
      });
    }
    persist();
  });

  return statusWithRoute(null);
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
    return {}; // this connection type is not being collected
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

  if (message.type === 'startScan') {
    return startApiScan(message.settings);
  }

  if (message.type === 'cancelScan') {
    scanCancelRequested = true;
    return statusWithRoute(message.tabId);
  }

  if (message.type === 'saveScanSettings') {
    state.scan_settings = SFGApi.normalizeScanSettings(message.settings);
    persist();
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
    if (['all', 'following', 'followers', 'friends']
        .indexOf(incoming.connectionsToCollect) !== -1) {
      state.settings.connectionsToCollect = incoming.connectionsToCollect;
    }
    if (incoming.ignorePeopleLimitAndRedownloadProfilePictures !== undefined) {
      state.settings.ignorePeopleLimitAndRedownloadProfilePictures =
        !!incoming.ignorePeopleLimitAndRedownloadProfilePictures;
    }
    if (incoming.saveProfilePictures !== undefined) {
      state.settings.saveProfilePictures = !!incoming.saveProfilePictures;
    }
    if (incoming.maximumPeopleStored !== undefined) {
      state.settings.maximumPeopleStored = Math.max(
        0, parseInt(incoming.maximumPeopleStored, 10) || 0);
    }
    persist().then(enqueuePfpJobs);
    return statusWithRoute(message.tabId);
  }

  if (message.type === 'clearData') {
    if (scanStatus && scanStatus.running) {
      return Promise.reject(
        new Error('Stop the running scan before clearing data'));
    }
    var settings = state.settings;
    var scanSettings = state.scan_settings;
    state = SFGStore.createState();
    state.settings = settings;
    state.scan_settings = scanSettings;
    scanStatus = null;
    pfps = {};
    updateBadge();
    return persist().then(persistPfps).then(function () {
      return statusWithRoute(null);
    });
  }

  return undefined;
});

loadState();
