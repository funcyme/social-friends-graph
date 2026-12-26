/*
 * Pure aggregation logic for captured observations.
 *
 * Kept free of browser APIs so it can be unit-tested in Node. The background
 * script owns persistence (browser.storage.local); this module only turns
 * observations into state transitions and the export document.
 *
 * Completeness rule: a list is "complete" only when one uninterrupted run
 * was seen from its first page (no incoming cursor) through a page with
 * has_next=false. Anything else is "partial": its users are a union of what
 * was seen and must never be treated as the full list.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.SFGStore = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Keep in sync with extension/registry.js (asserted by tests).
  var SERVICES = ['facebook', 'instagram', 'x', 'tiktok', 'bluesky', 'mastodon'];
  var MAX_RECENT = 20;

  // Settings use normal, descriptive names in the popup and in storage:
  //   connectionsToCollect: 'all' | 'following' | 'followers' | 'friends'
  //     (which relations passive capture records; 'friends' includes
  //     mutual-friends lists)
  //   ignorePeopleLimitAndRedownloadProfilePictures: bypass the people
  //     limit below and download already-saved profile pictures again
  //   saveProfilePictures: download and save profile pictures
  //   maximumPeopleStored: maximum number of people to store (0 = no limit)
  function defaultSettings() {
    return {
      facebook: true, instagram: true, x: true, tiktok: true,
      bluesky: true, mastodon: true,
      connectionsToCollect: 'all',
      ignorePeopleLimitAndRedownloadProfilePictures: false,
      saveProfilePictures: true,
      maximumPeopleStored: 0
    };
  }

  // Older saved settings used command-line argument names. Translate them
  // once when loading so nobody loses their choices.
  function normalizeSettings(saved) {
    var settings = Object.assign(defaultSettings(), saved || {});
    if (saved) {
      if (saved.connectionsToCollect === undefined && saved.source !== undefined) {
        settings.connectionsToCollect = saved.source;
      }
      if (saved.ignorePeopleLimitAndRedownloadProfilePictures === undefined &&
          saved.force !== undefined) {
        settings.ignorePeopleLimitAndRedownloadProfilePictures = !!saved.force;
      }
      if (saved.saveProfilePictures === undefined && saved.nopfp !== undefined) {
        settings.saveProfilePictures = !saved.nopfp;
      }
      if (saved.maximumPeopleStored === undefined && saved.limit !== undefined) {
        settings.maximumPeopleStored = saved.limit;
      }
    }
    delete settings.source;
    delete settings.force;
    delete settings.nopfp;
    delete settings.limit;
    if (['all', 'following', 'followers', 'friends']
        .indexOf(settings.connectionsToCollect) === -1) {
      settings.connectionsToCollect = 'all';
    }
    settings.ignorePeopleLimitAndRedownloadProfilePictures =
      !!settings.ignorePeopleLimitAndRedownloadProfilePictures;
    settings.saveProfilePictures = settings.saveProfilePictures !== false;
    settings.maximumPeopleStored = Math.max(
      0, parseInt(settings.maximumPeopleStored, 10) || 0);
    return settings;
  }

  function relationAllowed(settings, relation) {
    var connections = (settings && settings.connectionsToCollect) || 'all';
    if (connections === 'all') return true;
    if (connections === 'friends') {
      return relation === 'friends' || relation === 'mutual_friends';
    }
    return relation === connections;
  }

  function createState() {
    return {
      version: 1,
      settings: defaultSettings(),
      scan_settings: null, // filled from api.js defaults by background.js
      nodes: {},   // key -> node
      lists: {},   // key -> list
      diagnostics: {
        captured_pages: 0,
        profiles_seen: 0,
        unknown_shape: 0,
        parse_errors: 0,
        oversized_payloads: 0,
        ignored_disabled_service: 0,
        ignored_connections_filter: 0,
        people_limit_skipped_users: 0,
        pfp_saved: 0,
        pfp_errors: 0
      },
      recent: []   // newest first, small summaries only (no raw payloads)
    };
  }

  function userKey(service, user) {
    if (!user) return null;
    if (user.id) return service + ':id:' + user.id;
    if (user.username) return service + ':name:' + String(user.username).toLowerCase();
    return null;
  }

  function upsertNode(state, service, user, seenAt) {
    var key = userKey(service, user);
    if (!key) return null;
    var existing = state.nodes[key];
    if (!existing) {
      existing = {
        service: service,
        id: user.id || null,
        username: user.username || null,
        display_name: user.display_name || null,
        profile_pic_url: user.profile_pic_url || null,
        is_private: user.is_private === undefined ? null : user.is_private,
        first_seen: seenAt,
        last_seen: seenAt
      };
      state.nodes[key] = existing;
    } else {
      if (user.id && !existing.id) existing.id = user.id;
      if (user.username) existing.username = user.username;
      if (user.display_name) existing.display_name = user.display_name;
      if (user.profile_pic_url) existing.profile_pic_url = user.profile_pic_url;
      if (user.is_private !== null && user.is_private !== undefined) {
        existing.is_private = user.is_private;
      }
      existing.last_seen = seenAt;
    }
    return key;
  }

  function listKey(service, relation, owner) {
    var ownerKey = userKey(service, owner) || (service + ':unknown');
    return service + '|' + relation + '|' + ownerKey;
  }

  function remainingCapacity(state) {
    var maximum = state.settings.maximumPeopleStored || 0;
    if (!maximum ||
        state.settings.ignorePeopleLimitAndRedownloadProfilePictures) {
      return Infinity;
    }
    return Math.max(0, maximum - Object.keys(state.nodes).length);
  }

  function applyObservation(state, obs) {
    if (!obs || obs.type !== 'list') return null;
    if (state.settings[obs.service] === false) {
      state.diagnostics.ignored_disabled_service += 1;
      return null;
    }
    // The connections filter is for passive capture. An API scan has its
    // own "Connections to collect" choice, made when the scan starts.
    if (obs.source !== 'api' &&
        !relationAllowed(state.settings, obs.relation)) {
      state.diagnostics.ignored_connections_filter += 1;
      return null;
    }
    // Never store more than the maximum number of people (owner included),
    // unless the user chose to ignore that limit. Skipped people are
    // counted in diagnostics, not stored.
    var capacity = remainingCapacity(state);
    var accepted = obs.users;
    if (capacity !== Infinity) {
      var ownerIsNew = obs.owner && userKey(obs.service, obs.owner) &&
        !state.nodes[userKey(obs.service, obs.owner)];
      var room = Math.max(0, capacity - (ownerIsNew ? 1 : 0));
      if (accepted.length > room) {
        state.diagnostics.people_limit_skipped_users += accepted.length - room;
        accepted = accepted.slice(0, room);
        obs = Object.assign({}, obs, { users: accepted });
      }
    }
    var now = obs.captured_at || new Date().toISOString();
    upsertNode(state, obs.service, obs.owner, now);
    accepted.forEach(function (u) { upsertNode(state, obs.service, u, now); });

    var key = listKey(obs.service, obs.relation, obs.owner);
    var list = state.lists[key];
    if (!list) {
      list = {
        service: obs.service,
        relation: obs.relation,
        owner: {
          id: obs.owner.id || null,
          username: obs.owner.username || null,
          display_name: obs.owner.display_name || null
        },
        users: {},        // union of everything ever seen (partial-safe)
        run_users: {},    // users of the current first-to-last run
        run_active: false,
        status: 'partial',
        expected_count: null,
        pages_seen: 0,
        first_captured_at: now,
        last_captured_at: now,
        source_url_pattern: obs.source_url_pattern || null
      };
      state.lists[key] = list;
    }

    if (obs.owner.id && !list.owner.id) list.owner.id = obs.owner.id;
    if (obs.owner.username && !list.owner.username) list.owner.username = obs.owner.username;
    if (obs.owner.display_name) list.owner.display_name = obs.owner.display_name;
    if (typeof obs.expected_count === 'number') list.expected_count = obs.expected_count;
    if (obs.source_url_pattern) list.source_url_pattern = obs.source_url_pattern;
    list.pages_seen += 1;
    list.last_captured_at = now;

    if (obs.is_first_page) {
      // A fresh run starts. Previous data stays in the union, but the list
      // is partial again until this run reaches the end.
      list.run_users = {};
      list.run_active = true;
      list.status = 'partial';
    }

    obs.users.forEach(function (u) {
      var k = userKey(obs.service, u);
      if (!k) return;
      list.users[k] = u;
      if (list.run_active) list.run_users[k] = u;
    });

    if (!obs.has_next && list.run_active) {
      // Saw first page .. last page without interruption: this run is the
      // authoritative snapshot and replaces the union (drops removed users).
      list.users = Object.assign({}, list.run_users);
      list.run_active = false;
      list.status = 'complete';
    } else if (!obs.has_next && !list.run_active) {
      // Reached the end without having seen the beginning.
      list.status = 'partial';
    }

    state.diagnostics.captured_pages += 1;
    state.recent.unshift({
      at: now,
      service: obs.service,
      relation: obs.relation,
      owner: obs.owner.username || obs.owner.id || '?',
      page_users: obs.users.length,
      list_users: Object.keys(list.users).length,
      status: list.status,
      has_next: !!obs.has_next
    });
    state.recent = state.recent.slice(0, MAX_RECENT);
    return list;
  }

  function applyProfile(state, profile) {
    if (!profile || profile.type !== 'profile' || !profile.user) return null;
    if (state.settings[profile.service] === false) {
      state.diagnostics.ignored_disabled_service += 1;
      return null;
    }
    var now = profile.captured_at || new Date().toISOString();
    var pKey = userKey(profile.service, profile.user);
    if (pKey && !state.nodes[pKey] && remainingCapacity(state) < 1) {
      state.diagnostics.people_limit_skipped_users += 1;
      return null;
    }
    upsertNode(state, profile.service, profile.user, now);
    // Profile counts tell us how big the owner's lists should be.
    if (profile.counts) {
      ['followers', 'following', 'friends'].forEach(function (relation) {
        var count = profile.counts[relation];
        if (typeof count !== 'number') return;
        var key = listKey(profile.service, relation, profile.user);
        if (state.lists[key]) state.lists[key].expected_count = count;
      });
    }
    state.diagnostics.profiles_seen += 1;
    return profile.user;
  }

  function sortedUsers(usersByKey) {
    return Object.keys(usersByKey).sort().map(function (k) { return usersByKey[k]; });
  }

  /* Profile pictures still to download: every node with an https picture
   * URL that is not already saved under the same URL — or all of them when
   * the user chose to download profile pictures again. Empty when saving
   * profile pictures is turned off. */
  function collectPfpJobs(state, pfps, options) {
    var settings = state.settings || {};
    if (settings.saveProfilePictures === false) return [];
    var downloadAgain = options && options.downloadAgain !== undefined
      ? options.downloadAgain
      : !!settings.ignorePeopleLimitAndRedownloadProfilePictures;
    var have = pfps || {};
    return Object.keys(state.nodes).sort().filter(function (key) {
      var node = state.nodes[key];
      var url = node.profile_pic_url;
      if (!url || url.indexOf('https://') !== 0) return false;
      if (downloadAgain) return true;
      var saved = have[key];
      return !saved || saved.url !== url;
    }).map(function (key) {
      return { key: key, url: state.nodes[key].profile_pic_url };
    });
  }

  function pfpStats(pfps) {
    var keys = Object.keys(pfps || {});
    var bytes = 0;
    keys.forEach(function (k) { bytes += (pfps[k] && pfps[k].bytes) || 0; });
    return { count: keys.length, bytes: bytes };
  }

  function exportCapture(state, exportedAt, pfps) {
    return {
      schema_version: 1,
      generator: 'social-friends-graph passive extension',
      exported_at: exportedAt || new Date().toISOString(),
      // Saved profile pictures, keyed by node key ("<service>:id:<id>" /
      // "<service>:name:<username>"): {url, mime, bytes, data_url, fetched_at}
      profile_pics: pfps || {},
      nodes: Object.keys(state.nodes).sort().map(function (k) { return state.nodes[k]; }),
      lists: Object.keys(state.lists).sort().map(function (k) {
        var list = state.lists[k];
        return {
          service: list.service,
          relation: list.relation,
          owner: list.owner,
          users: sortedUsers(list.users),
          status: list.status,
          expected_count: list.expected_count,
          pages_seen: list.pages_seen,
          first_captured_at: list.first_captured_at,
          last_captured_at: list.last_captured_at,
          source_url_pattern: list.source_url_pattern
        };
      }),
      diagnostics: Object.assign({}, state.diagnostics)
    };
  }

  function stateBytes(state) {
    var json = JSON.stringify(state);
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(json).length;
    }
    return json.length;
  }

  function summarize(state) {
    var lists = Object.keys(state.lists).map(function (k) { return state.lists[k]; });
    return {
      // Approximate size of the built database as stored (people+lists
      // JSON, without profile-picture bytes — background.js adds those).
      storage_bytes: stateBytes(state),
      nodes: Object.keys(state.nodes).length,
      lists: lists.length,
      complete_lists: lists.filter(function (l) { return l.status === 'complete'; }).length,
      partial_lists: lists.filter(function (l) { return l.status !== 'complete'; }).length,
      settings: Object.assign({}, state.settings),
      scan_settings: state.scan_settings ? Object.assign({}, state.scan_settings) : null,
      diagnostics: Object.assign({}, state.diagnostics),
      recent: state.recent.slice(0, 10),
      list_summaries: lists
        .sort(function (a, b) { return b.last_captured_at.localeCompare(a.last_captured_at); })
        .slice(0, 20)
        .map(function (l) {
          return {
            service: l.service,
            relation: l.relation,
            owner: l.owner.username || l.owner.id || '?',
            users: Object.keys(l.users).length,
            expected_count: l.expected_count,
            status: l.status,
            last_captured_at: l.last_captured_at
          };
        })
    };
  }

  return {
    SERVICES: SERVICES,
    defaultSettings: defaultSettings,
    normalizeSettings: normalizeSettings,
    relationAllowed: relationAllowed,
    createState: createState,
    userKey: userKey,
    listKey: listKey,
    applyObservation: applyObservation,
    applyProfile: applyProfile,
    collectPfpJobs: collectPfpJobs,
    pfpStats: pfpStats,
    exportCapture: exportCapture,
    summarize: summarize
  };
});
