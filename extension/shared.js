/*
 * Shared helpers for the per-service capture modules in services/.
 *
 * Every supported service lives in its own file there (facebook.js,
 * instagram.js, x.js, tiktok.js) and registers itself in registry.js.
 * This file only holds the service-independent plumbing: tolerant JSON
 * walking, user normalisation and request-body sniffing.
 *
 * Loadable both as a Firefox script (global `SFGShared`, scripts listed in
 * this order in manifest.json) and from Node for tests (module.exports).
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.SFGShared = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MAX_DEPTH = 14;
  var MAX_NODES = 20000;

  function isObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
  }

  function str(v) {
    if (v === null || v === undefined) return null;
    var s = String(v).trim();
    return s === '' ? null : s;
  }

  /* Depth-first walk over a parsed JSON value. Visitor may return false to
   * stop descending into that branch. Bounded so a hostile/huge payload
   * cannot hang the background script. */
  function walk(value, visitor, depth, budget) {
    if (depth > MAX_DEPTH || budget.count > MAX_NODES) return;
    budget.count += 1;
    if (visitor(value) === false) return;
    if (Array.isArray(value)) {
      for (var i = 0; i < value.length; i++) walk(value[i], visitor, depth + 1, budget);
    } else if (isObject(value)) {
      var keys = Object.keys(value);
      for (var j = 0; j < keys.length; j++) walk(value[keys[j]], visitor, depth + 1, budget);
    }
  }

  function findAll(value, predicate) {
    var out = [];
    walk(value, function (v) {
      if (predicate(v)) out.push(v);
    }, 0, { count: 0 });
    return out;
  }

  function firstDefined(obj, keys) {
    for (var i = 0; i < keys.length; i++) {
      if (obj && obj[keys[i]] !== undefined && obj[keys[i]] !== null) return obj[keys[i]];
    }
    return null;
  }

  function hostIs(host, domain) {
    return host === domain || host.slice(-(domain.length + 1)) === '.' + domain;
  }

  function sanitizedPattern(url) {
    try {
      var u = new URL(url);
      // Keep path shape, drop every query value (may contain tokens/cursors).
      var path = u.pathname
        .replace(/\/\d{3,}(?=\/|$)/g, '/{id}')
        .replace(/\/graphql\/[A-Za-z0-9_-]{8,}\//, '/graphql/{queryId}/');
      return u.hostname + path;
    } catch (e) {
      return null;
    }
  }

  function parseJson(text) {
    try {
      return JSON.parse(String(text).replace(/^for\s*\(;;\);/, ''));
    } catch (e) {
      return null;
    }
  }

  function usernameFromFacebookUrl(url) {
    if (!url) return null;
    try {
      var u = new URL(url);
      var idParam = u.searchParams.get('id');
      if (u.pathname.indexOf('profile.php') !== -1 && idParam) return null;
      var seg = u.pathname.split('/').filter(Boolean)[0];
      if (!seg || seg === 'profile.php') return null;
      return decodeURIComponent(seg);
    } catch (e) {
      return null;
    }
  }

  function idFromFacebookUrl(url) {
    if (!url) return null;
    try {
      var u = new URL(url);
      return str(u.searchParams.get('id'));
    } catch (e) {
      return null;
    }
  }

  /* Normalise one user-shaped object from any supported service.
   * Returns null when the object does not look like a user at all. */
  function normalizeUser(raw, service) {
    if (!isObject(raw)) return null;
    // Unwrap common nestings: {node: {...}}, {friend: {...}}, {user: {...}}
    var obj = raw;
    var guard = 0;
    while (isObject(obj) && guard < 4) {
      var inner = firstDefined(obj, ['friend', 'user', 'profile', 'node']);
      var looksLikeUser = firstDefined(obj, ['username', 'screen_name', 'name', 'full_name', 'uniqueId', 'nickname']) ||
        (obj.pk !== undefined) || (obj.rest_id !== undefined);
      if (inner && isObject(inner) && !looksLikeUser) {
        obj = inner;
        guard += 1;
      } else {
        break;
      }
    }
    if (!isObject(obj)) return null;

    var legacy = isObject(obj.legacy) ? obj.legacy : {};
    var core = isObject(obj.core) ? obj.core : {};
    var avatar = isObject(obj.avatar) ? obj.avatar : {};
    var pic = firstDefined(obj, ['profile_pic_url', 'profile_picture_url', 'profile_image_url_https',
      'avatarThumb', 'avatarMedium', 'avatarLarger', 'avatarUrl']) ||
      legacy.profile_image_url_https || avatar.image_url || null;
    if (isObject(obj.profile_picture)) pic = obj.profile_picture.uri || pic;
    if (isObject(obj.profile_pic_url_hd)) pic = obj.profile_pic_url_hd.url || pic;

    var url = str(obj.url);
    var username = str(firstDefined(obj, ['username', 'screen_name', 'uniqueId']) ||
      legacy.screen_name || core.screen_name);
    if (username && username.charAt(0) === '@') username = username.slice(1);
    var id = str(firstDefined(obj, ['pk', 'rest_id', 'id_str', 'id', 'secUid']));
    if (service === 'facebook') {
      if (!username) username = usernameFromFacebookUrl(url);
      if (!id) id = idFromFacebookUrl(url);
    }
    var displayName = str(firstDefined(obj, ['full_name', 'name', 'nickname', 'display_name']) || legacy.name || core.name);
    if (!id && !username) return null;
    if (!username && !displayName) return null;

    var isPrivate = firstDefined(obj, ['is_private', 'isPrivate', 'privateAccount']);
    if (isPrivate === null && legacy.protected !== undefined) isPrivate = legacy.protected;

    return {
      id: id,
      username: username,
      display_name: displayName,
      profile_pic_url: str(pic),
      is_private: isPrivate === null ? null : !!isPrivate
    };
  }

  function dedupeUsers(users) {
    var seen = {};
    var out = [];
    users.forEach(function (u) {
      if (!u) return;
      var key = u.id ? 'id:' + u.id : 'name:' + String(u.username).toLowerCase();
      if (seen[key]) return;
      seen[key] = true;
      out.push(u);
    });
    return out;
  }

  function makeObservation(ctx, users, hasNext, expectedCount) {
    return {
      type: 'list',
      service: ctx.service,
      relation: ctx.relation,
      owner: ctx.owner || { id: null, username: null, display_name: null },
      users: dedupeUsers(users),
      has_next: !!hasNext,
      expected_count: (typeof expectedCount === 'number') ? expectedCount : null,
      is_first_page: !!ctx.isFirstPage,
      captured_at: ctx.capturedAt || new Date().toISOString(),
      source_url_pattern: ctx.urlPattern || null
    };
  }

  function extractFriendlyName(requestBody) {
    // Only the friendly_name field is read; everything else in the body is
    // ignored and never stored.
    if (!requestBody) return null;
    try {
      if (requestBody.formData) {
        var fields = ['fb_api_req_friendly_name', 'friendly_name'];
        for (var i = 0; i < fields.length; i++) {
          var v = requestBody.formData[fields[i]];
          if (v && v[0]) return String(v[0]);
        }
      }
      if (requestBody.raw && requestBody.raw.length) {
        var text = '';
        requestBody.raw.forEach(function (part) {
          if (part.bytes) text += new TextDecoder().decode(part.bytes);
        });
        var m = text.match(/(?:fb_api_req_friendly_name|friendly_name)=([^&]+)/);
        if (m) return decodeURIComponent(m[1].replace(/\+/g, ' '));
        var jm = text.match(/"(?:fb_api_req_friendly_name|friendly_name)"\s*:\s*"([^"]+)"/);
        if (jm) return jm[1];
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function bodyMentionsCursor(requestBody) {
    // Used only to tell a first page from a continuation page. The cursor
    // value itself is never stored.
    if (!requestBody) return false;
    try {
      var text = '';
      if (requestBody.formData) {
        text = Object.keys(requestBody.formData).join('&') + '&' +
          Object.keys(requestBody.formData).map(function (k) {
            return (requestBody.formData[k] || []).join(' ');
          }).join(' ');
      } else if (requestBody.raw) {
        requestBody.raw.forEach(function (part) {
          if (part.bytes) text += new TextDecoder().decode(part.bytes);
        });
      }
      return /cursor/i.test(text) && !/cursor%22%3A%22%22|cursor":""/.test(text);
    } catch (e) {
      return false;
    }
  }

  return {
    isObject: isObject,
    str: str,
    walk: walk,
    findAll: findAll,
    firstDefined: firstDefined,
    hostIs: hostIs,
    sanitizedPattern: sanitizedPattern,
    parseJson: parseJson,
    usernameFromFacebookUrl: usernameFromFacebookUrl,
    idFromFacebookUrl: idFromFacebookUrl,
    normalizeUser: normalizeUser,
    dedupeUsers: dedupeUsers,
    makeObservation: makeObservation,
    extractFriendlyName: extractFriendlyName,
    bodyMentionsCursor: bodyMentionsCursor
  };
});
