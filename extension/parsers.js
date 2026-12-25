/*
 * Tolerant parsers for the passive capture extension.
 *
 * These parsers intentionally avoid rigid paths such as data.x.y.z[0].edges.
 * Instead they recursively look for user-shaped objects / edge arrays inside a
 * response whose *context* (service + relation + owner) was already recognised
 * from the request URL and the tab's route. CSS classes and DOM structure are
 * never consulted.
 *
 * The file is loadable both as a Firefox background script (global
 * `SFGParsers`) and from Node for tests (module.exports).
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.SFGParsers = api;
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
      var looksLikeUser = firstDefined(obj, ['username', 'screen_name', 'name', 'full_name']) ||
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
    var pic = firstDefined(obj, ['profile_pic_url', 'profile_picture_url', 'profile_image_url_https']) ||
      legacy.profile_image_url_https || avatar.image_url || null;
    if (isObject(obj.profile_picture)) pic = obj.profile_picture.uri || pic;
    if (isObject(obj.profile_pic_url_hd)) pic = obj.profile_pic_url_hd.url || pic;

    var url = str(obj.url);
    var username = str(firstDefined(obj, ['username', 'screen_name']) ||
      legacy.screen_name || core.screen_name);
    var id = str(firstDefined(obj, ['pk', 'rest_id', 'id_str', 'id']));
    if (service === 'facebook') {
      if (!username) username = usernameFromFacebookUrl(url);
      if (!id) id = idFromFacebookUrl(url);
    }
    var displayName = str(firstDefined(obj, ['full_name', 'name']) || legacy.name || core.name);
    if (!id && !username) return null;
    if (!username && !displayName) return null;

    var isPrivate = firstDefined(obj, ['is_private', 'isPrivate']);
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

  /* ---------------- Instagram ---------------- */

  function parseInstagramRest(data, ctx) {
    // Shape: {users: [{pk, username, full_name, profile_pic_url, is_private}],
    //         next_max_id, big_list, status}
    var holders = findAll(data, function (v) {
      return isObject(v) && Array.isArray(v.users) &&
        (v.next_max_id !== undefined || v.big_list !== undefined || v.status !== undefined);
    });
    if (!holders.length) return null;
    var holder = holders[0];
    var users = holder.users.map(function (u) { return normalizeUser(u, 'instagram'); });
    return makeObservation(ctx, users, !!holder.next_max_id, null);
  }

  function parseInstagramGraphql(data, ctx) {
    // Shape: ... {username, id, edge_followed_by|edge_follow:
    //   {count, page_info: {has_next_page, end_cursor}, edges: [{node: {...}}]}}
    var edgeKey = ctx.relation === 'following' ? 'edge_follow' : 'edge_followed_by';
    var owners = findAll(data, function (v) {
      return isObject(v) && isObject(v[edgeKey]) && Array.isArray(v[edgeKey].edges);
    });
    if (!owners.length) {
      // Tolerate the other key if the route hint was wrong.
      var otherKey = edgeKey === 'edge_follow' ? 'edge_followed_by' : 'edge_follow';
      owners = findAll(data, function (v) {
        return isObject(v) && isObject(v[otherKey]) && Array.isArray(v[otherKey].edges);
      });
      if (owners.length) edgeKey = otherKey;
    }
    if (!owners.length) return null;
    var ownerObj = owners[0];
    var edge = ownerObj[edgeKey];
    if (!ctx.owner || (!ctx.owner.id && !ctx.owner.username)) {
      ctx = Object.assign({}, ctx, {
        owner: {
          id: str(ownerObj.id),
          username: str(ownerObj.username),
          display_name: str(ownerObj.full_name)
        }
      });
    }
    var users = edge.edges.map(function (e) {
      return normalizeUser(isObject(e) ? (e.node || e) : e, 'instagram');
    });
    var pageInfo = isObject(edge.page_info) ? edge.page_info : {};
    return makeObservation(ctx, users, !!pageInfo.has_next_page,
      typeof edge.count === 'number' ? edge.count : null);
  }

  function parseInstagramProfile(data, ctx) {
    // web_profile_info: {data: {user: {id, username, full_name,
    //   edge_followed_by: {count}, edge_follow: {count}, ...}}}
    var holders = findAll(data, function (v) {
      return isObject(v) && isObject(v.user) && v.user.username &&
        (isObject(v.user.edge_followed_by) || isObject(v.user.edge_follow));
    });
    if (!holders.length) return null;
    var u = holders[0].user;
    return {
      type: 'profile',
      service: 'instagram',
      user: normalizeUser(u, 'instagram'),
      counts: {
        followers: isObject(u.edge_followed_by) ? u.edge_followed_by.count : null,
        following: isObject(u.edge_follow) ? u.edge_follow.count : null
      },
      captured_at: ctx.capturedAt || new Date().toISOString(),
      source_url_pattern: ctx.urlPattern || null
    };
  }

  /* ---------------- X ---------------- */

  function xUserFromResult(result) {
    if (!isObject(result)) return null;
    if (result.__typename && result.__typename !== 'User') return null;
    var user = normalizeUser(result, 'x');
    if (!user || !user.username) return null;
    return user;
  }

  function parseXTimeline(data, ctx) {
    // Shape: data.user.result.timeline.timeline.instructions[] ->
    //   entries[] -> content.itemContent.user_results.result {rest_id, legacy}
    //   plus a Bottom cursor entry. We search tolerantly for both.
    var users = [];
    var bottomCursor = null;
    var sawTimeline = false;

    walk(data, function (v) {
      if (!isObject(v)) return;
      if (Array.isArray(v.instructions) || Array.isArray(v.entries)) sawTimeline = true;
      if (isObject(v.user_results) && isObject(v.user_results.result)) {
        var u = xUserFromResult(v.user_results.result);
        if (u) users.push(u);
      }
      if (v.cursorType === 'Bottom' && v.value) bottomCursor = v.value;
      if (isObject(v.content) && v.content.cursorType === 'Bottom' && v.content.value) {
        bottomCursor = v.content.value;
      }
    }, 0, { count: 0 });

    if (!sawTimeline && !users.length) return null;
    users = dedupeUsers(users);
    // X tends to return a Bottom cursor even on the last non-empty page; the
    // following request then returns an empty page, which is what finally
    // marks the list complete. An empty page therefore means "no next".
    var hasNext = !!bottomCursor && users.length > 0;
    return makeObservation(ctx, users, hasNext, null);
  }

  function parseXProfile(data, ctx) {
    var results = findAll(data, function (v) {
      return isObject(v) && isObject(v.user) && isObject(v.user.result) &&
        (v.user.result.rest_id || isObject(v.user.result.legacy));
    });
    if (!results.length) return null;
    var result = results[0].user.result;
    var user = xUserFromResult(result);
    if (!user) return null;
    var legacy = isObject(result.legacy) ? result.legacy : {};
    return {
      type: 'profile',
      service: 'x',
      user: user,
      counts: {
        followers: typeof legacy.followers_count === 'number' ? legacy.followers_count : null,
        following: typeof legacy.friends_count === 'number' ? legacy.friends_count : null
      },
      captured_at: ctx.capturedAt || new Date().toISOString(),
      source_url_pattern: ctx.urlPattern || null
    };
  }

  /* ---------------- Facebook ---------------- */

  function facebookEdgeScore(edges) {
    // Score an edges[] array by how user-like its nodes are, so unrelated
    // edge arrays (comments, reactions, ...) in the same payload lose.
    var score = 0;
    edges.forEach(function (e) {
      if (!isObject(e)) return;
      var node = isObject(e.node) ? e.node : e;
      var inner = firstDefined(node, ['friend', 'user', 'profile']) || node;
      if (!isObject(inner)) return;
      if (inner.name) score += 1;
      if (inner.url && String(inner.url).indexOf('facebook.com') !== -1) score += 2;
      if (inner.profile_picture || inner.profile_pic_url) score += 2;
      if (inner.__typename === 'User' || inner.__typename === 'Friend') score += 2;
      if (inner.friendship_status !== undefined || inner.mutual_friends !== undefined) score += 2;
      if (inner.id && /^\d+$/.test(String(inner.id))) score += 1;
    });
    return score;
  }

  function parseFacebookGraphql(data, ctx) {
    var containers = findAll(data, function (v) {
      return isObject(v) && Array.isArray(v.edges) && v.edges.length > 0;
    });
    if (!containers.length) return null;
    var best = null;
    var bestScore = 0;
    containers.forEach(function (c) {
      var s = facebookEdgeScore(c.edges);
      // Prefer containers that also carry pagination info.
      if (isObject(c.page_info)) s += 3;
      if (typeof c.count === 'number') s += 1;
      if (s > bestScore) { bestScore = s; best = c; }
    });
    if (!best || bestScore < 4) return null;
    var users = best.edges.map(function (e) {
      return normalizeUser(isObject(e) ? (e.node || e) : e, 'facebook');
    }).filter(Boolean);
    if (!users.length) return null;
    var pageInfo = isObject(best.page_info) ? best.page_info : {};
    return makeObservation(ctx, users, !!pageInfo.has_next_page,
      typeof best.count === 'number' ? best.count : null);
  }

  /* Facebook GraphQL responses are often a stream of JSON objects, one per
   * line (sometimes with a for(;;); prefix). Parse every line and merge. */
  function parseFacebookStream(text, ctx) {
    var lines = String(text).split(/\r?\n/);
    var merged = null;
    lines.forEach(function (line) {
      var trimmed = line.trim().replace(/^for\s*\(;;\);/, '');
      if (!trimmed) return;
      var data;
      try { data = JSON.parse(trimmed); } catch (e) { return; }
      var obs = parseFacebookGraphql(data, ctx);
      if (!obs) return;
      if (!merged) {
        merged = obs;
      } else {
        merged.users = dedupeUsers(merged.users.concat(obs.users));
        merged.has_next = merged.has_next || obs.has_next;
        if (merged.expected_count === null) merged.expected_count = obs.expected_count;
      }
    });
    return merged;
  }

  /*
   * Observation built from profile links already visible on a Facebook list
   * page. Facebook server-renders the first chunk of cards, so no JSON
   * response exists for them; the content script reports the visible
   * profile links (semantic anchors only, no CSS classes) and this turns
   * them into a partial observation. DOM data can never prove completeness,
   * hence is_first_page=false and has_next=true unconditionally.
   */
  function domObservation(route, rawUsers, sourcePattern) {
    if (!route || route.service !== 'facebook' || !route.relation) return null;
    var users = (Array.isArray(rawUsers) ? rawUsers.slice(0, 500) : [])
      .map(function (u) {
        if (!isObject(u)) return null;
        return normalizeUser({
          id: u.id,
          username: u.username,
          name: u.display_name || u.name,
          profile_pic_url: u.profile_pic_url,
          url: u.url
        }, 'facebook');
      })
      .filter(function (u) {
        if (!u) return false;
        if (route.ownerId && u.id && String(u.id) === String(route.ownerId)) return false;
        if (route.ownerUsername && u.username &&
            u.username.toLowerCase() === String(route.ownerUsername).toLowerCase()) return false;
        return true;
      });
    users = dedupeUsers(users);
    if (!users.length) return null;
    var obs = makeObservation({
      service: 'facebook',
      relation: route.relation,
      owner: {
        id: route.ownerId || null,
        username: route.ownerUsername || null,
        display_name: null
      },
      isFirstPage: false,
      urlPattern: sourcePattern || 'facebook.com/dom-list'
    }, users, true, null);
    obs.source = 'dom';
    return obs;
  }

  /* ---------------- Request / route recognition ---------------- */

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

  function parseRoute(url) {
    // Returns {service, ownerUsername, ownerId, relation} or null.
    // Only the URL is inspected; no DOM, no CSS classes.
    var u;
    try { u = new URL(url); } catch (e) { return null; }
    var host = u.hostname.replace(/^www\.|^m\./, '');
    var segments = u.pathname.split('/').filter(Boolean).map(function (s) {
      try { return decodeURIComponent(s); } catch (e) { return s; }
    });

    if (hostIs(host, 'instagram.com')) {
      if (!segments.length) return null;
      var reserved = ['explore', 'reels', 'direct', 'accounts', 'p', 'stories', 'tv'];
      if (reserved.indexOf(segments[0]) !== -1) return null;
      var relation = null;
      if (segments[1] === 'followers') relation = 'followers';
      if (segments[1] === 'following') relation = 'following';
      return { service: 'instagram', ownerUsername: segments[0], ownerId: null, relation: relation };
    }

    if (hostIs(host, 'x.com') || hostIs(host, 'twitter.com')) {
      if (!segments.length) return null;
      var xReserved = ['home', 'explore', 'notifications', 'messages', 'search', 'i', 'settings', 'compose'];
      if (xReserved.indexOf(segments[0]) !== -1) return null;
      var xRelation = null;
      if (segments[1] === 'followers' || segments[1] === 'verified_followers') xRelation = 'followers';
      if (segments[1] === 'following') xRelation = 'following';
      return { service: 'x', ownerUsername: segments[0], ownerId: null, relation: xRelation };
    }

    if (hostIs(host, 'facebook.com')) {
      // Modern profile list URLs are path-based: /<username>/friends,
      // /<username>/friends_mutual, /<username>/followers,
      // /<username>/following (older links use ?sk=friends... instead).
      var relationFromSegment = function (seg) {
        if (seg === 'friends') return 'friends';
        if (seg === 'friends_mutual' || seg === 'mutual_friends') return 'mutual_friends';
        if (seg === 'followers') return 'followers';
        if (seg === 'following') return 'following';
        return null;
      };
      var sk = u.searchParams.get('sk') || '';
      var fbRelation = null;
      if (sk.indexOf('friends_mutual') !== -1 || sk === 'mutual') fbRelation = 'mutual_friends';
      else if (sk.indexOf('following') !== -1) fbRelation = 'following';
      else if (sk.indexOf('followers') !== -1) fbRelation = 'followers';
      else if (sk.indexOf('friends') !== -1) fbRelation = 'friends';

      if (segments[0] === 'profile.php') {
        return {
          service: 'facebook', ownerUsername: null,
          ownerId: u.searchParams.get('id'),
          relation: relationFromSegment(segments[1]) || fbRelation
        };
      }
      if (!segments.length) return null;
      if (segments[0] === 'people' && segments[2] && /^\d+$/.test(segments[2])) {
        // /people/<display-name>/<numeric-id>/friends
        return {
          service: 'facebook', ownerUsername: null, ownerId: segments[2],
          relation: relationFromSegment(segments[3]) || fbRelation
        };
      }
      var fbReserved = ['watch', 'groups', 'events', 'marketplace', 'gaming', 'login', 'photo', 'photos', 'videos', 'stories', 'friends', 'followers', 'following', 'notifications', 'messages', 'search', 'settings', 'help'];
      if (fbReserved.indexOf(segments[0]) !== -1) return null;
      return {
        service: 'facebook',
        ownerUsername: segments[0] === 'me' ? null : segments[0],
        ownerId: null,
        relation: relationFromSegment(segments[1]) || fbRelation
      };
    }

    return null;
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

  /*
   * Decide whether a request is on the whitelist. Returns a context object
   * for the parsers, or null when the request must be ignored completely
   * (no response filtering at all).
   */
  function matchRequest(url, route, requestBody) {
    var u;
    try { u = new URL(url); } catch (e) { return null; }
    var host = u.hostname.replace(/^www\.|^m\./, '');
    var path = u.pathname;
    var pattern = sanitizedPattern(url);

    if (hostIs(host, 'instagram.com')) {
      var m = path.match(/^\/api\/v1\/friendships\/(\d+)\/(followers|following)\/?$/);
      if (m) {
        return {
          service: 'instagram', kind: 'list', relation: m[2],
          owner: {
            id: m[1],
            username: route && route.service === 'instagram' ? route.ownerUsername : null,
            display_name: null
          },
          isFirstPage: !u.searchParams.get('max_id'),
          urlPattern: pattern
        };
      }
      if (/^\/api\/v1\/users\/web_profile_info\/?$/.test(path)) {
        return { service: 'instagram', kind: 'profile', urlPattern: pattern };
      }
      if ((path === '/graphql/query' || path === '/api/graphql') &&
          route && route.service === 'instagram' && route.relation) {
        return {
          service: 'instagram', kind: 'list-graphql', relation: route.relation,
          owner: { id: null, username: route.ownerUsername, display_name: null },
          isFirstPage: !bodyMentionsCursor(requestBody),
          urlPattern: pattern
        };
      }
      return null;
    }

    if (hostIs(host, 'x.com') || hostIs(host, 'twitter.com')) {
      var xm = path.match(/^\/i\/api\/graphql\/[^/]+\/(Followers|Following|VerifiedFollowers|UserByScreenName)$/);
      if (!xm) return null;
      if (xm[1] === 'UserByScreenName') {
        return { service: 'x', kind: 'profile', urlPattern: pattern };
      }
      var relation = xm[1] === 'Following' ? 'following' : 'followers';
      return {
        service: 'x', kind: 'list', relation: relation,
        owner: {
          id: null,
          username: route && route.service === 'x' ? route.ownerUsername : null,
          display_name: null
        },
        isFirstPage: !bodyMentionsCursor(requestBody) &&
          !/[?&]variables=[^&]*cursor/.test(url),
        urlPattern: pattern
      };
    }

    if (hostIs(host, 'facebook.com')) {
      if (path !== '/api/graphql/' && path !== '/api/graphql') return null;
      var friendly = extractFriendlyName(requestBody) ||
        u.searchParams.get('fb_api_req_friendly_name') ||
        u.searchParams.get('friendly_name') || '';
      var friendlySaysList = /friend|follower|following/i.test(friendly);
      var routeSaysList = route && route.service === 'facebook' && !!route.relation;
      if (!friendlySaysList && !routeSaysList) return null;
      var fbRelation = routeSaysList ? route.relation : 'friends';
      if (/mutual/i.test(friendly)) fbRelation = 'mutual_friends';
      else if (!routeSaysList && /following/i.test(friendly)) fbRelation = 'following';
      else if (!routeSaysList && /follower/i.test(friendly)) fbRelation = 'followers';
      return {
        service: 'facebook', kind: 'list', relation: fbRelation,
        owner: {
          id: route ? route.ownerId : null,
          username: route ? route.ownerUsername : null,
          display_name: null
        },
        isFirstPage: !bodyMentionsCursor(requestBody),
        urlPattern: pattern
      };
    }

    return null;
  }

  /* Parse a response body according to a matched context.
   * Returns an observation/profile object or null (unknown shape). */
  function parseResponse(text, ctx) {
    if (!ctx || !text) return null;
    var fullCtx = Object.assign({}, ctx, {
      capturedAt: ctx.capturedAt || new Date().toISOString()
    });
    if (ctx.service === 'facebook') {
      return parseFacebookStream(text, fullCtx);
    }
    var data;
    try {
      data = JSON.parse(String(text).replace(/^for\s*\(;;\);/, ''));
    } catch (e) {
      return null;
    }
    if (ctx.service === 'instagram') {
      if (ctx.kind === 'profile') return parseInstagramProfile(data, fullCtx);
      if (ctx.kind === 'list-graphql') return parseInstagramGraphql(data, fullCtx);
      return parseInstagramRest(data, fullCtx) || parseInstagramGraphql(data, fullCtx);
    }
    if (ctx.service === 'x') {
      if (ctx.kind === 'profile') return parseXProfile(data, fullCtx);
      return parseXTimeline(data, fullCtx);
    }
    return null;
  }

  return {
    normalizeUser: normalizeUser,
    dedupeUsers: dedupeUsers,
    parseInstagramRest: parseInstagramRest,
    parseInstagramGraphql: parseInstagramGraphql,
    parseInstagramProfile: parseInstagramProfile,
    parseXTimeline: parseXTimeline,
    parseXProfile: parseXProfile,
    parseFacebookGraphql: parseFacebookGraphql,
    parseFacebookStream: parseFacebookStream,
    domObservation: domObservation,
    parseRoute: parseRoute,
    matchRequest: matchRequest,
    parseResponse: parseResponse,
    sanitizedPattern: sanitizedPattern,
    extractFriendlyName: extractFriendlyName
  };
});
