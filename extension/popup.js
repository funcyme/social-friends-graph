'use strict';

function el(id) { return document.getElementById(id); }

function text(tag, content) {
  var node = document.createElement(tag);
  node.textContent = content;
  return node;
}

function render(status) {
  el('summary').textContent =
    status.nodes + ' people · ' + status.lists + ' lists (' +
    status.complete_lists + ' complete, ' + status.partial_lists + ' partial)';

  ['facebook', 'instagram', 'x'].forEach(function (service) {
    el('toggle-' + service).checked = status.settings[service] !== false;
  });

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
    ' · oversized skipped: ' + d.oversized_payloads;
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

['facebook', 'instagram', 'x'].forEach(function (service) {
  el('toggle-' + service).addEventListener('change', function (event) {
    browser.runtime.sendMessage({
      type: 'setServiceEnabled',
      service: service,
      enabled: event.target.checked
    }).then(render);
  });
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
  if (!window.confirm('Delete all captured people and lists from this extension?')) return;
  browser.runtime.sendMessage({ type: 'clearData' }).then(function (status) {
    render(status);
    el('message').textContent = 'Captured data cleared.';
  });
});

var HOST_ORIGINS = [
  '*://*.facebook.com/*', '*://*.instagram.com/*',
  '*://x.com/*', '*://*.x.com/*',
  '*://twitter.com/*', '*://*.twitter.com/*'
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
