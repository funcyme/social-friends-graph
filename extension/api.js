/*
 * API scanning for services with a public API (Bluesky and Mastodon).
 *
 * This is the browser replacement for the old Python services. Unlike the
 * passive Facebook/Instagram/X capture, an API scan sends requests, but only
 * after the user explicitly starts it in the popup. Results are normalised
 * into the same observations used by store.js, so API scans and passive
 * captures end up in one capture.json export.
 *
 * Kept free of browser APIs (fetch and callbacks are injected) so the scan
 * engine can be unit-tested in Node.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.SFGApi = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var API_SERVICES = ['bluesky', 'mastodon'];
  var RELATIONS = ['following', 'followers'];
  var BLUESKY_API = 'https://public.api.bsky.app/xrpc/';
  var MAX_PAGES_PER_LIST = 10000;

  function defaultScanSettings() {
    return {
      service: 'bluesky',
      usernames: '',
      connections: 'both', // following | followers | both
      depth: 1,
      rescanAlreadyScanned: false,
      keepProfilePictureLinks: true,
      peopleToSkip: '',
      maximumPeople: 0, // 0 = no limit
      stopOnErrors: false,
      mastodonServer: 'mastodon.social',
      requestDelayMs: 100
    };
  }

  function splitNames(value) {
    if (Array.isArray(value)) value = value.join(' ');
    return String(value || '')
      .split(/[\s,;]+/)
      .map(function (name) { return name.trim().replace(/^@/, ''); })
      .filter(Boolean);
  }

  function cleanServer(value) {
    var server = String(value || '').trim()
      .replace(/^https?:\/\//i, '')
      .replace(/\/.*$/, '')
      .toLowerCase();
    return server || 'mastodon.social';
  }

  function boundedInteger(value, fallback, min, max) {
    var number = Math.floor(Number(value));
    if (!isFinite(number)) number = fallback;
    return Math.min(max, Math.max(min, number));
  }

  function normalizeScanSettings(input) {
    var defaults = defaultScanSettings();
    var settings = Object.assign({}, defaults, input || {});
    if (API_SERVICES.indexOf(settings.service) === -1) {
      settings.service = defaults.service;
    }
    if (['following', 'followers', 'both'].indexOf(settings.connections) === -1) {
      settings.connections = defaults.connections;
    }
    settings.usernames = splitNames(settings.usernames).join(' ');
    settings.peopleToSkip = splitNames(settings.peopleToSkip).join(' ');
    settings.depth = boundedInteger(settings.depth, 1, 1, 10);
    settings.maximumPeople = boundedInteger(settings.maximumPeople, 0, 0, 1000000);
    settings.requestDelayMs = boundedInteger(settings.requestDelayMs, 100, 0, 60000);
    settings.rescanAlreadyScanned = !!settings.rescanAlreadyScanned;
    settings.keepProfilePictureLinks = settings.keepProfilePictureLinks !== false;
    settings.stopOnErrors = !!settings.stopOnErrors;
    settings.mastodonServer = cleanServer(settings.mastodonServer);
    return settings;
  }

  function relationsFor(settings) {
    return settings.connections === 'both'
      ? RELATIONS.slice()
      : [settings.connections];
  }

  function userFromBluesky(profile, keepProfilePictureLinks) {
    if (!profile) return null;
    return {
      id: profile.did || null,
      username: profile.handle || null,
      display_name: profile.displayName || profile.handle || null,
      profile_pic_url: keepProfilePictureLinks ? (profile.avatar || null) : null,
      is_private: false
    };
  }

  function userFromMastodon(account, server, keepProfilePictureLinks) {
    if (!account) return null;
    return {
      // Mastodon IDs are only unique on one server. Prefixing the server
      // prevents two different people with the same numeric ID on different
      // instances from becoming one node.
      id: account.id ? server + ':' + account.id : null,
      username: account.acct || account.username || null,
      display_name: account.display_name || account.acct || account.username || null,
      profile_pic_url: keepProfilePictureLinks ? (account.avatar || null) : null,
      is_private: !!account.locked
    };
  }

  function parseNextLink(linkHeader) {
    if (!linkHeader) return null;
    var parts = String(linkHeader).split(',');
    for (var i = 0; i < parts.length; i++) {
      var match = parts[i].match(/<([^>]+)>\s*;\s*rel="next"/);
      if (match) return match[1];
    }
    return null;
  }

  function createClient(options) {
    options = options || {};
    var fetchImpl = options.fetch || (typeof fetch !== 'undefined' ? fetch : null);
    if (!fetchImpl) throw new Error('fetch is not available');
    var settings = normalizeScanSettings(options.settings);
    var delay = options.sleep || function (ms) {
      return new Promise(function (resolve) { setTimeout(resolve, ms); });
    };
    var firstRequest = true;

    function requestJson(url) {
      var wait = firstRequest ? Promise.resolve() : delay(settings.requestDelayMs);
      firstRequest = false;
      return wait.then(function () {
        return fetchImpl(url, {
          method: 'GET',
          credentials: 'omit',
          headers: { Accept: 'application/json' }
        });
      }).then(function (response) {
        return response.text().then(function (text) {
          var data = null;
          try { data = text ? JSON.parse(text) : null; } catch (e) { /* below */ }
          if (!response.ok) {
            var detail = data && (data.message || data.error);
            throw new Error('HTTP ' + response.status + (detail ? ': ' + detail : ''));
          }
          if (data === null) throw new Error('The API returned invalid JSON');
          return {
            data: data,
            next: parseNextLink(response.headers.get('link'))
          };
        });
      });
    }

    function blueskyProfile(username) {
      var url = BLUESKY_API + 'app.bsky.actor.getProfile?actor=' +
        encodeURIComponent(username);
      return requestJson(url).then(function (result) {
        return {
          user: userFromBluesky(result.data, settings.keepProfilePictureLinks),
          counts: {
            followers: numberOrNull(result.data.followersCount),
            following: numberOrNull(result.data.followsCount)
          }
        };
      });
    }

    function blueskyList(owner, relation) {
      var endpoint = relation === 'following'
        ? 'app.bsky.graph.getFollows'
        : 'app.bsky.graph.getFollowers';
      var field = relation === 'following' ? 'follows' : 'followers';
      var users = [];
      var seen = {};
      var cursor = null;
      var pages = 0;

      function nextPage() {
        var url = BLUESKY_API + endpoint + '?actor=' +
          encodeURIComponent(owner.username || owner.id) + '&limit=100' +
          (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
        return requestJson(url).then(function (result) {
          pages += 1;
          (result.data[field] || []).forEach(function (profile) {
            var user = userFromBluesky(profile, settings.keepProfilePictureLinks);
            var key = user && (user.id || user.username);
            if (key && !seen[key]) {
              seen[key] = true;
              users.push(user);
            }
          });
          cursor = result.data.cursor || null;
          if (cursor && pages < MAX_PAGES_PER_LIST) return nextPage();
          if (cursor) throw new Error('List is too large to scan completely');
          return users;
        });
      }
      return nextPage();
    }

    function mastodonBase() {
      return 'https://' + settings.mastodonServer + '/api/v1/';
    }

    function mastodonProfile(username) {
      var url = mastodonBase() + 'accounts/lookup?acct=' +
        encodeURIComponent(username);
      return requestJson(url).then(function (result) {
        return {
          accountId: result.data.id,
          user: userFromMastodon(
            result.data, settings.mastodonServer,
            settings.keepProfilePictureLinks),
          counts: {
            followers: numberOrNull(result.data.followers_count),
            following: numberOrNull(result.data.following_count)
          }
        };
      });
    }

    function mastodonList(profile, relation) {
      var url = mastodonBase() + 'accounts/' +
        encodeURIComponent(profile.accountId) + '/' + relation + '?limit=80';
      var users = [];
      var seen = {};
      var pages = 0;

      function nextPage(pageUrl) {
        return requestJson(pageUrl).then(function (result) {
          pages += 1;
          (Array.isArray(result.data) ? result.data : []).forEach(function (account) {
            var user = userFromMastodon(
              account, settings.mastodonServer,
              settings.keepProfilePictureLinks);
            var key = user && (user.id || user.username);
            if (key && !seen[key]) {
              seen[key] = true;
              users.push(user);
            }
          });
          if (result.next && pages < MAX_PAGES_PER_LIST) {
            return nextPage(result.next);
          }
          if (result.next) throw new Error('List is too large to scan completely');
          return users;
        });
      }
      return nextPage(url);
    }

    function getProfile(username) {
      return settings.service === 'bluesky'
        ? blueskyProfile(username)
        : mastodonProfile(username);
    }

    function getList(profile, relation) {
      return settings.service === 'bluesky'
        ? blueskyList(profile.user, relation)
        : mastodonList(profile, relation);
    }

    return {
      settings: settings,
      getProfile: getProfile,
      getList: getList
    };
  }

  function numberOrNull(value) {
    return typeof value === 'number' && isFinite(value) ? value : null;
  }

  function sameName(a, b) {
    return String(a || '').toLowerCase() === String(b || '').toLowerCase();
  }

  /*
   * Breadth-first scan with the same depth meaning as the old scan.py:
   * depth 1 scans only the starting people, depth 2 also scans the people
   * found in their lists, and so on.
   *
   * callbacks:
   *   getExistingList(service, relation, username) -> list or null
   *   applyProfile(profileObservation)
   *   applyObservation(listObservation)
   *   onProgress(status)
   *   shouldCancel() -> boolean
   */
  function scan(options) {
    var settings = normalizeScanSettings(options.settings);
    var client = options.client || createClient({
      fetch: options.fetch,
      settings: settings,
      sleep: options.sleep
    });
    var callbacks = options.callbacks || {};
    var relations = relationsFor(settings);
    var skipped = {};
    splitNames(settings.peopleToSkip).forEach(function (name) {
      skipped[name.toLowerCase()] = true;
    });

    var status = {
      running: true,
      cancelled: false,
      service: settings.service,
      currentUser: null,
      currentDepth: 0,
      peopleScanned: 0,
      peopleSkipped: 0,
      listsScanned: 0,
      listsReused: 0,
      errors: [],
      startedAt: new Date().toISOString(),
      finishedAt: null
    };

    function progress() {
      if (callbacks.onProgress) callbacks.onProgress(Object.assign({}, status));
    }

    function cancelled() {
      return !!(callbacks.shouldCancel && callbacks.shouldCancel());
    }

    function existingUsers(username, relation) {
      if (!callbacks.getExistingList) return null;
      var list = callbacks.getExistingList(settings.service, relation, username);
      if (!list || list.status !== 'complete') return null;
      return Object.keys(list.users || {}).map(function (key) {
        return list.users[key];
      });
    }

    function scanPerson(username, depth) {
      if (cancelled()) {
        status.cancelled = true;
        return Promise.resolve([]);
      }
      if (skipped[username.toLowerCase()]) {
        status.peopleSkipped += 1;
        progress();
        return Promise.resolve([]);
      }
      if (settings.maximumPeople &&
          status.peopleScanned >= settings.maximumPeople) {
        return Promise.resolve([]);
      }

      var reusable = {};
      var needsFetch = settings.rescanAlreadyScanned;
      relations.forEach(function (relation) {
        reusable[relation] = existingUsers(username, relation);
        if (!reusable[relation]) needsFetch = true;
      });

      if (!needsFetch) {
        status.peopleSkipped += 1;
        status.listsReused += relations.length;
        progress();
        return Promise.resolve(collectNext(reusable));
      }

      status.currentUser = username;
      status.currentDepth = depth;
      progress();

      return client.getProfile(username).then(function (profile) {
        if (callbacks.applyProfile) {
          callbacks.applyProfile({
            type: 'profile',
            service: settings.service,
            user: profile.user,
            counts: profile.counts,
            captured_at: new Date().toISOString(),
            source: 'api'
          });
        }

        var found = {};
        var chain = Promise.resolve();
        relations.forEach(function (relation) {
          chain = chain.then(function () {
            if (cancelled()) {
              status.cancelled = true;
              found[relation] = reusable[relation] || [];
              return undefined;
            }
            if (!settings.rescanAlreadyScanned && reusable[relation]) {
              found[relation] = reusable[relation];
              status.listsReused += 1;
              progress();
              return undefined;
            }
            return client.getList(profile, relation).then(function (users) {
              found[relation] = users;
              status.listsScanned += 1;
              if (callbacks.applyObservation) {
                callbacks.applyObservation({
                  type: 'list',
                  service: settings.service,
                  relation: relation,
                  owner: profile.user,
                  users: users,
                  has_next: false,
                  expected_count: profile.counts[relation],
                  is_first_page: true,
                  captured_at: new Date().toISOString(),
                  source: 'api',
                  source_url_pattern: settings.service === 'bluesky'
                    ? 'public.api.bsky.app/xrpc/app.bsky.graph.' +
                      (relation === 'following' ? 'getFollows' : 'getFollowers')
                    : settings.mastodonServer + '/api/v1/accounts/' + relation
                });
              }
              progress();
            });
          });
        });

        return chain.then(function () {
          status.peopleScanned += 1;
          progress();
          return collectNext(found);
        });
      }).catch(function (error) {
        status.errors.push({
          username: username,
          message: error && error.message ? error.message : String(error)
        });
        progress();
        if (settings.stopOnErrors) throw error;
        return [];
      });
    }

    function collectNext(foundByRelation) {
      var next = [];
      var seen = {};
      relations.forEach(function (relation) {
        (foundByRelation[relation] || []).forEach(function (user) {
          var username = user && user.username;
          if (!username || seen[username.toLowerCase()]) return;
          seen[username.toLowerCase()] = true;
          next.push(username);
        });
      });
      return next;
    }

    var queue = [];
    var queued = {};
    splitNames(settings.usernames).forEach(function (username) {
      if (!queued[username.toLowerCase()]) {
        queued[username.toLowerCase()] = true;
        queue.push(username);
      }
    });
    if (!queue.length) {
      return Promise.reject(new Error('Enter at least one username to scan'));
    }

    var visited = {};
    var depth = 1;

    function runDepth() {
      if (!queue.length || depth > settings.depth || cancelled()) {
        if (cancelled()) status.cancelled = true;
        return Promise.resolve();
      }
      var currentQueue = queue;
      queue = [];
      var chain = Promise.resolve();
      currentQueue.forEach(function (username) {
        chain = chain.then(function () {
          var key = username.toLowerCase();
          if (visited[key]) return undefined;
          visited[key] = true;
          return scanPerson(username, depth).then(function (next) {
            if (depth >= settings.depth) return;
            next.forEach(function (nextUsername) {
              var nextKey = nextUsername.toLowerCase();
              if (!visited[nextKey] && !queued[nextKey] &&
                  !skipped[nextKey]) {
                queued[nextKey] = true;
                queue.push(nextUsername);
              }
            });
          });
        });
      });
      return chain.then(function () {
        depth += 1;
        return runDepth();
      });
    }

    progress();
    return runDepth().then(function () {
      status.running = false;
      status.currentUser = null;
      status.finishedAt = new Date().toISOString();
      progress();
      return status;
    }, function (error) {
      status.running = false;
      status.currentUser = null;
      status.finishedAt = new Date().toISOString();
      progress();
      throw error;
    });
  }

  return {
    API_SERVICES: API_SERVICES,
    defaultScanSettings: defaultScanSettings,
    normalizeScanSettings: normalizeScanSettings,
    splitNames: splitNames,
    cleanServer: cleanServer,
    parseNextLink: parseNextLink,
    createClient: createClient,
    scan: scan,
    _sameName: sameName
  };
});
