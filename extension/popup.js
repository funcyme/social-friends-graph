'use strict';

function el(id) { return document.getElementById(id); }

function text(tag, content) {
  var node = document.createElement(tag);
  node.textContent = content;
  return node;
}

function formatBytes(bytes) {
  if (typeof bytes !== 'number' || isNaN(bytes)) return '?';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
}


var scanSettingsLoaded = false;
var scanPollTimer = null;

function collectScanSettings() {
  return {
    service: el('scan-service').value,
    usernames: el('scan-usernames').value,
    connections: el('scan-connections').value,
    depth: Number(el('scan-depth').value),
    rescanAlreadyScanned: el('scan-rescan').checked,
    peopleToSkip: el('scan-people-to-skip').value,
    maximumPeople: Number(el('scan-maximum-people').value),
    stopOnErrors: el('scan-stop-on-errors').checked,
    mastodonServer: el('scan-mastodon-server').value,
    requestDelayMs: Number(el('scan-request-delay').value)
  };
}

function updateMastodonServerVisibility() {
  el('mastodon-server-field').hidden = el('scan-service').value !== 'mastodon';
}

function showScanSettings(settings) {
  if (!settings || scanSettingsLoaded) return;
  el('scan-service').value = settings.service;
  el('scan-usernames').value = settings.usernames || '';
  el('scan-connections').value = settings.connections;
  el('scan-depth').value = settings.depth;
  el('scan-rescan').checked = !!settings.rescanAlreadyScanned;
  el('scan-people-to-skip').value = settings.peopleToSkip || '';
  el('scan-maximum-people').value = settings.maximumPeople;
  el('scan-stop-on-errors').checked = !!settings.stopOnErrors;
  el('scan-mastodon-server').value = settings.mastodonServer || 'mastodon.social';
  el('scan-request-delay').value = settings.requestDelayMs;
  scanSettingsLoaded = true;
  updateMastodonServerVisibility();
}

function saveScanSettings() {
  updateMastodonServerVisibility();
  browser.runtime.sendMessage({
    type: 'saveScanSettings',
    settings: collectScanSettings()
  }).catch(function () { /* settings are saved again when a scan starts */ });
}

function renderScanStatus(status) {
  var scan = status.scan_status;
  el('start-scan').disabled = !!(scan && scan.running);
  el('stop-scan').disabled = !(scan && scan.running);
  if (!scan) {
    el('scan-status').textContent = '';
    return;
  }
  var parts = [];
  if (scan.running) {
    parts.push('Scanning ' + scan.service +
      (scan.currentUser ? ': @' + scan.currentUser : '') +
      (scan.currentDepth ? ' (depth ' + scan.currentDepth + ')' : ''));
  } else if (scan.cancelled) {
    parts.push('Scan stopped');
  } else {
    parts.push('Scan finished');
  }
  parts.push(scan.peopleScanned + ' people scanned');
  if (scan.peopleSkipped) parts.push(scan.peopleSkipped + ' skipped');
  parts.push(scan.listsScanned + ' lists downloaded');
  if (scan.listsReused) parts.push(scan.listsReused + ' complete lists reused');
  if (scan.errors && scan.errors.length) {
    parts.push(scan.errors.length + ' errors: ' + scan.errors.slice(0, 3)
      .map(function (error) {
        return (error.username ? '@' + error.username + ' — ' : '') + error.message;
      }).join('; '));
  }
  el('scan-status').textContent = parts.join(' · ');
  if (scan.running && !scanPollTimer) {
    scanPollTimer = setInterval(refresh, 1000);
  } else if (!scan.running && scanPollTimer) {
    clearInterval(scanPollTimer);
    scanPollTimer = null;
  }
}

function render(status) {
  showScanSettings(status.scan_settings);
  renderScanStatus(status);
  el('summary').textContent =
    status.nodes + ' people · ' + status.lists + ' lists (' +
    status.complete_lists + ' complete, ' + status.partial_lists + ' partial)';

  var storage = status.storage || {};
  el('storage-size').textContent =
    'Database size: ' + formatBytes(storage.total_bytes) +
    ' (data ' + formatBytes(storage.state_bytes) +
    ', profile pictures ' + formatBytes(storage.pfp_bytes) +
    ' in ' + (storage.pfp_count || 0) + ' files)';

  ['facebook', 'instagram', 'x', 'tiktok', 'bluesky', 'mastodon'].forEach(function (service) {
    el('toggle-' + service).checked = status.settings[service] !== false;
  });

  el('setting-connections').value =
    status.settings.connectionsToCollect || 'all';
  el('setting-ignore-limit-redownload').checked =
    !!status.settings.ignorePeopleLimitAndRedownloadProfilePictures;
  el('setting-save-profile-pictures').checked =
    status.settings.saveProfilePictures !== false;
  el('setting-maximum-people-stored').value =
    status.settings.maximumPeopleStored || 0;

  var route = status.current_route;
  el('current-page').textContent = route && route.relation
    ? 'Current page: ' + route.service + ' · @' +
      (route.ownerUsername || route.ownerId || '?') + ' · ' + route.relation +
      ' list recognised — scroll to capture more.'
    : 'Current page: not a recognised friends/followers/following list.';

  var lists = el('lists');
  lists.textContent = '';
  if (!status.list_summaries.length) {
    lists.appendChild(text('li', 'No lists captured yet.'));
  }
  status.list_summaries.forEach(function (list) {
    var li = document.createElement('li');
    var progress = list.users + (list.expected_count ? '/' + list.expected_count : '');
    li.appendChild(text('span',
      list.service + ' · @' + list.owner + ' · ' + list.relation + ' · ' + progress + ' '));
    var badge = text('span', list.status);
    badge.className = 'badge' + (list.status === 'complete' ? ' complete' : '');
    li.appendChild(badge);
    lists.appendChild(li);
  });

  var recent = el('recent');
  recent.textContent = '';
  if (!status.recent.length) {
    recent.appendChild(text('li', 'Nothing captured in this profile yet.'));
  }
  status.recent.forEach(function (item) {
    recent.appendChild(text('li',
      item.at.slice(0, 19).replace('T', ' ') + ' · ' + item.service +
      ' @' + item.owner + ' ' + item.relation + ' +' + item.page_users +
      ' (' + item.list_users + ' total, ' + item.status + ')'));
  });

  var d = status.diagnostics;
  el('diagnostics').textContent =
    'Pages captured: ' + d.captured_pages +
    ' · profiles: ' + d.profiles_seen +
    ' · unknown payload shapes: ' + d.unknown_shape +
    ' · parse errors: ' + d.parse_errors +
    ' · oversized skipped: ' + d.oversized_payloads +
    ' · pictures saved: ' + (d.pfp_saved || 0) +
    ' · picture errors: ' + (d.pfp_errors || 0) +
    ' · connections filtered out: ' + (d.ignored_connections_filter || 0) +
    ' · skipped over maximum people: ' + (d.people_limit_skipped_users || 0);
}

function sendSettings() {
  browser.runtime.sendMessage({
    type: 'setSettings',
    settings: {
      connectionsToCollect: el('setting-connections').value,
      ignorePeopleLimitAndRedownloadProfilePictures:
        el('setting-ignore-limit-redownload').checked,
      saveProfilePictures: el('setting-save-profile-pictures').checked,
      maximumPeopleStored: Math.max(
        0, parseInt(el('setting-maximum-people-stored').value, 10) || 0)
    }
  }).then(render);
}

function refresh() {
  return browser.tabs.query({ active: true, currentWindow: true })
    .then(function (tabs) {
      return browser.runtime.sendMessage({
        type: 'getStatus',
        tabId: tabs && tabs[0] ? tabs[0].id : null
      });
    })
    .then(render)
    .catch(function () {
      return browser.runtime.sendMessage({ type: 'getStatus' }).then(render);
    });
}

['facebook', 'instagram', 'x', 'tiktok', 'bluesky', 'mastodon'].forEach(function (service) {
  el('toggle-' + service).addEventListener('change', function (event) {
    browser.runtime.sendMessage({
      type: 'setServiceEnabled',
      service: service,
      enabled: event.target.checked
    }).then(render);
  });
});

[
  'setting-connections', 'setting-ignore-limit-redownload',
  'setting-save-profile-pictures', 'setting-maximum-people-stored'
].forEach(function (id) {
  el(id).addEventListener('change', sendSettings);
});

[
  'scan-service', 'scan-usernames', 'scan-connections', 'scan-depth',
  'scan-rescan', 'scan-people-to-skip', 'scan-maximum-people',
  'scan-stop-on-errors', 'scan-mastodon-server', 'scan-request-delay'
].forEach(function (id) {
  el(id).addEventListener('change', saveScanSettings);
});

el('start-scan').addEventListener('click', function () {
  var settings = collectScanSettings();
  el('scan-status').textContent = 'Starting scan…';

  function start() {
    browser.runtime.sendMessage({ type: 'startScan', settings: settings })
      .then(render)
      .catch(function (err) {
        el('scan-status').textContent =
          'Could not start scan: ' + (err && err.message ? err.message : err);
      });
  }

  if (settings.service === 'mastodon') {
    // A custom Mastodon server needs host access. Requesting it here keeps
    // the permission prompt tied to the user's click; mastodon.social is
    // already covered by the manifest.
    var server = settings.mastodonServer.trim()
      .replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
    settings.mastodonServer = server || 'mastodon.social';
    browser.permissions.request({
      origins: ['https://' + settings.mastodonServer + '/*']
    }).then(function (granted) {
      if (!granted) {
        el('scan-status').textContent =
          'Access to ' + settings.mastodonServer + ' was not granted.';
        return;
      }
      start();
    }).catch(start);
  } else {
    start();
  }
});

el('stop-scan').addEventListener('click', function () {
  browser.runtime.sendMessage({ type: 'cancelScan' }).then(render);
});

el('export').addEventListener('click', function () {
  // Export in a tab: a Blob URL created here dies when the popup closes
  // (the save dialog closes it), which made the download fail.
  browser.tabs.create({ url: browser.runtime.getURL('export.html') })
    .then(function () { window.close(); })
    .catch(function (err) {
      el('message').textContent =
        'Could not open export tab: ' + (err && err.message ? err.message : err);
    });
});

el('clear').addEventListener('click', function () {
  if (!window.confirm('Delete all collected people and lists from this extension?')) return;
  browser.runtime.sendMessage({ type: 'clearData' }).then(function (status) {
    render(status);
    el('message').textContent = 'Collected data cleared.';
  }).catch(function (err) {
    el('message').textContent = err && err.message ? err.message : String(err);
  });
});

var HOST_ORIGINS = [
  '*://*.facebook.com/*', '*://*.instagram.com/*',
  '*://x.com/*', '*://*.x.com/*',
  '*://twitter.com/*', '*://*.twitter.com/*',
  '*://*.tiktok.com/*', '*://tiktok.com/*'
];

function checkHostAccess() {
  // Firefox grants host_permissions at install (127+) but users can revoke
  // them per site; without them capture silently does nothing.
  return browser.permissions.contains({ origins: HOST_ORIGINS })
    .then(function (granted) { el('host-warning').hidden = granted; })
    .catch(function () { /* older Firefox: assume granted */ });
}

el('grant-hosts').addEventListener('click', function () {
  // Must be called directly from the click handler (user gesture).
  browser.permissions.request({ origins: HOST_ORIGINS }).then(checkHostAccess);
});

refresh();
checkHostAccess();
