/*
 * Facebook capture module (see registry.js / shared.js for the contract).
 *
 * Routes: facebook.com/<username>/(friends|friends_mutual|followers|following),
 *         facebook.com/profile.php?id=<id>..., facebook.com/people/<name>/<id>/...
 *         (older links use ?sk=friends... instead of a path segment)
 * Requests whitelisted:
 *   POST /api/graphql/ while on a list route, or when the friendly_name
 *   says the query is about friends/followers/following.
 *
 * Facebook server-renders the first chunk of list cards (no JSON response
 * exists for them), so this module also provides the visible-card DOM
 * fallback: semantic profile anchors inside the list section only, never
 * CSS classes, always a partial observation.
 */
(function (root, factory) {
  'use strict';
  var shared = (typeof module !== 'undefined' && module.exports)
    ? require('../shared.js') : root.SFGShared;
  var api = factory(shared);
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.SFGFacebook = api;
})(typeof self !== 'undefined' ? self : this, function (S) {
  'use strict';

  var isObject = S.isObject;

  /* ---------------- Routes ---------------- */

  function relationFromSegment(seg) {
    if (seg === 'friends') return 'friends';
    if (seg === 'friends_mutual' || seg === 'mutual_friends') return 'mutual_friends';
    if (seg === 'followers') return 'followers';
    if (seg === 'following') return 'following';
    return null;
  }

  var FB_RESERVED = ['watch', 'groups', 'events', 'marketplace', 'gaming', 'login', 'photo', 'photos', 'videos', 'stories', 'friends', 'followers', 'following', 'notifications', 'messages', 'search', 'settings', 'help'];

  function parseRouteUrl(u, segments) {
    if (!S.hostIs(u.hostname.replace(/^www\.|^m\./, ''), 'facebook.com')) return null;
    // Modern profile list URLs are path-based: /<username>/friends,
    // /<username>/friends_mutual, /<username>/followers,
    // /<username>/following (older links use ?sk=friends... instead).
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
    if (FB_RESERVED.indexOf(segments[0]) !== -1) return null;
    return {
      service: 'facebook',
      ownerUsername: segments[0] === 'me' ? null : segments[0],
      ownerId: null,
      relation: relationFromSegment(segments[1]) || fbRelation
    };
  }

  /* ---------------- GraphQL list parsing ---------------- */

  function facebookEdgeScore(edges) {
    // Score an edges[] array by how user-like its nodes are, so unrelated
    // edge arrays (comments, reactions, ...) in the same payload lose.
    var score = 0;
    edges.forEach(function (e) {
      if (!isObject(e)) return;
      var node = isObject(e.node) ? e.node : e;
      var inner = S.firstDefined(node, ['friend', 'user', 'profile']) || node;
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
    var containers = S.findAll(data, function (v) {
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
      return S.normalizeUser(isObject(e) ? (e.node || e) : e, 'facebook');
    }).filter(Boolean);
    if (!users.length) return null;
    var pageInfo = isObject(best.page_info) ? best.page_info : {};
    return S.makeObservation(ctx, users, !!pageInfo.has_next_page,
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
        merged.users = S.dedupeUsers(merged.users.concat(obs.users));
        merged.has_next = merged.has_next || obs.has_next;
        if (merged.expected_count === null) merged.expected_count = obs.expected_count;
      }
    });
    return merged;
  }

  function matchRequest(u, route, requestBody, pattern) {
    var path = u.pathname;
    if (path !== '/api/graphql/' && path !== '/api/graphql') return null;
    var friendly = S.extractFriendlyName(requestBody) ||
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
      isFirstPage: !S.bodyMentionsCursor(requestBody),
      urlPattern: pattern
    };
  }

  function parseResponse(text, ctx) {
    return parseFacebookStream(text, ctx);
  }

  /* ---------------- DOM fallback (server-rendered first chunk) ---------------- */

  /*
   * Observation built from profile links already visible on a Facebook list
   * page. DOM data can never prove completeness, hence is_first_page=false
   * and has_next=true unconditionally.
   */
  function domObservation(route, rawUsers, sourcePattern) {
    if (!route || route.service !== 'facebook' || !route.relation) return null;
    var users = (Array.isArray(rawUsers) ? rawUsers.slice(0, 500) : [])
      .map(function (u) {
        if (!isObject(u)) return null;
        return S.normalizeUser({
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
    users = S.dedupeUsers(users);
    if (!users.length) return null;
    var obs = S.makeObservation({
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

  var RELATION_BY_SEGMENT = {
    friends: 'friends',
    friends_mutual: 'mutual_friends',
    mutual_friends: 'mutual_friends',
    followers: 'followers',
    following: 'following'
  };
  var DOM_RESERVED = FB_RESERVED.concat(['profile.php', 'people', 'me']);
  var LIST_HEADING = /^(znajomi|wspólni znajomi|obserwowani|obserwujący|friends|mutual friends|followers|following)\b/i;
  var NOT_A_NAME = /wspólnych znajomych|mutual friends|obserwuj|follow|dodaj znajomego|add friend|wiadomość|message|znajomi|friends/i;

  function cleanText(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  function profileFromHref(href, win, owner) {
    var u;
    try { u = new URL(href, win.location.href); } catch (e) { return null; }
    if (!/(^|\.)facebook\.com$/.test(u.hostname)) return null;
    var segments = u.pathname.split('/').filter(Boolean).map(function (s) {
      try { return decodeURIComponent(s); } catch (e) { return s; }
    });
    var id = null;
    var username = null;
    if (segments[0] === 'profile.php') {
      id = u.searchParams.get('id');
      if (!id) return null;
    } else if (segments[0] === 'people' && segments[2] && /^\d+$/.test(segments[2])) {
      id = segments[2];
    } else if (segments.length === 1 && DOM_RESERVED.indexOf(segments[0]) === -1 &&
               /^[A-Za-z0-9._-]+$/.test(segments[0])) {
      username = segments[0];
    } else {
      return null;
    }
    if (owner.ownerId && id && String(id) === String(owner.ownerId)) return null;
    if (owner.ownerUsername && username &&
        username.toLowerCase() === owner.ownerUsername.toLowerCase()) return null;
    return { id: id, username: username };
  }

  function candidateUsers(container, win, owner) {
    var byKey = {};
    var order = [];
    var anchors = container.querySelectorAll('a[href]');
    for (var i = 0; i < anchors.length; i++) {
      var a = anchors[i];
      var profile = profileFromHref(a.getAttribute('href'), win, owner);
      if (!profile) continue;
      var img = a.querySelector('img');
      var name = cleanText(a.textContent) || cleanText(a.getAttribute('aria-label')) ||
        (img ? cleanText(img.getAttribute('alt')) : '');
      if (name.length < 2 || name.length > 80 || NOT_A_NAME.test(name)) continue;
      var key = profile.id ? 'id:' + profile.id : 'name:' + profile.username.toLowerCase();
      var pic = img ? (img.currentSrc || img.src || null) : null;
      if (pic && pic.indexOf('https://') !== 0) pic = null;
      if (!byKey[key]) {
        byKey[key] = {
          id: profile.id,
          username: profile.username,
          display_name: name,
          profile_pic_url: pic
        };
        order.push(key);
      } else if (!byKey[key].profile_pic_url && pic) {
        byKey[key].profile_pic_url = pic;
      }
    }
    return order.map(function (k) { return byKey[k]; });
  }

  /* Visible profile cards inside the list section (content script only;
   * `doc`/`win` are the page's document/window). Always partial. */
  function domUsers(doc, win, route) {
    if (!route || !route.relation || !doc.body) return null;
    var owner = {
      ownerId: route.ownerId || null,
      ownerUsername: route.ownerUsername || null
    };
    // Scope to the list section: smallest ancestor of the list heading
    // that already contains profile cards. This keeps suggestions and
    // other page furniture out without consulting any CSS class.
    var headings = doc.querySelectorAll('h1, h2, h3, [role="heading"]');
    for (var i = 0; i < headings.length; i++) {
      if (!LIST_HEADING.test(cleanText(headings[i].textContent))) continue;
      var node = headings[i];
      for (var depth = 0; depth < 8 && node.parentElement; depth++) {
        node = node.parentElement;
        if (node === doc.body) break;
        var found = candidateUsers(node, win, owner);
        if (found.length) return found;
      }
    }
    return null;
  }

  return {
    id: 'facebook',
    label: 'Facebook',
    hostnames: ['facebook.com'],
    hostPatterns: ['*://*.facebook.com/*'],
    parseRouteUrl: parseRouteUrl,
    matchRequest: matchRequest,
    parseResponse: parseResponse,
    domObservation: domObservation,
    domUsers: domUsers,
    parseFacebookGraphql: parseFacebookGraphql,
    parseFacebookStream: parseFacebookStream
  };
});
