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

  var SERVICES = ['facebook', 'instagram', 'x'];
  var MAX_RECENT = 20;

  function createState() {
    return {
      version: 1,
      settings: { facebook: true, instagram: true, x: true },
      nodes: {},   // key -> node
      lists: {},   // key -> list
      diagnostics: {
        captured_pages: 0,
        profiles_seen: 0,
        unknown_shape: 0,
        parse_errors: 0,
        oversized_payloads: 0,
        ignored_disabled_service: 0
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

  function applyObservation(state, obs) {
    if (!obs || obs.type !== 'list') return null;
    if (state.settings[obs.service] === false) {
      state.diagnostics.ignored_disabled_service += 1;
      return null;
    }
    var now = obs.captured_at || new Date().toISOString();
    upsertNode(state, obs.service, obs.owner, now);
    obs.users.forEach(function (u) { upsertNode(state, obs.service, u, now); });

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
    upsertNode(state, profile.service, profile.user, now);
    // Profile counts tell us how big the owner's lists should be.
    if (profile.counts) {
      ['followers', 'following'].forEach(function (relation) {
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

  function exportCapture(state, exportedAt) {
    return {
      schema_version: 1,
      generator: 'social-friends-graph passive extension',
      exported_at: exportedAt || new Date().toISOString(),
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

  function summarize(state) {
    var lists = Object.keys(state.lists).map(function (k) { return state.lists[k]; });
    return {
      nodes: Object.keys(state.nodes).length,
      lists: lists.length,
      complete_lists: lists.filter(function (l) { return l.status === 'complete'; }).length,
      partial_lists: lists.filter(function (l) { return l.status !== 'complete'; }).length,
      settings: Object.assign({}, state.settings),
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
    createState: createState,
    userKey: userKey,
    listKey: listKey,
    applyObservation: applyObservation,
    applyProfile: applyProfile,
    exportCapture: exportCapture,
    summarize: summarize
  };
});
