/*
 * TikTok capture module (see registry.js / shared.js for the contract).
 *
 * Routes: tiktok.com/@<username>[/followers|/following]
 * Requests whitelisted:
 *   GET /api/(following|follower|followers)/list/   (list pages; the web
 *        client pages with offset/cursor/minCursor and answers with an
 *        array of {user, stats} entries plus hasMore/cursor fields —
 *        exact key names vary, so parsing is shape-tolerant like the
 *        other services)
 *   GET /api/user/detail/                           (profile+counts)
 *
 * Profile stats are also available without any request: the profile page
 * server-renders __UNIVERSAL_DATA_FOR_REHYDRATION__ JSON. The content
 * script reads that data block (domProfile below) — it never reads CSS
 * classes. The same goes for the visible follower cards in the
 * following/followers dialog (domUsers), which stay partial observations.
 */
(function (root, factory) {
  'use strict';
  var shared = (typeof module !== 'undefined' && module.exports)
    ? require('../shared.js') : root.SFGShared;
  var api = factory(shared);
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.SFGTikTok = api;
})(typeof self !== 'undefined' ? self : this, function (S) {
  'use strict';

  var isObject = S.isObject;
  var str = S.str;

  function ownerUsernameFromSegment(seg) {
    if (!seg || seg.charAt(0) !== '@' || seg.length < 2) return null;
    return seg.slice(1);
  }

  function parseRouteUrl(u, segments) {
    if (!S.hostIs(u.hostname.replace(/^www\.|^m\./, ''), 'tiktok.com')) return null;
    var owner = ownerUsernameFromSegment(segments[0]);
    if (!owner) return null;
    var relation = null;
    if (segments[1] === 'followers') relation = 'followers';
    if (segments[1] === 'following') relation = 'following';
    return { service: 'tiktok', ownerUsername: owner, ownerId: null, relation: relation };
  }

  function profileUsernameFromHref(href, base) {
    var u;
    try { u = new URL(href, base); } catch (e) { return null; }
    if (!/(^|\.)tiktok\.com$/.test(u.hostname)) return null;
    var segments = u.pathname.split('/').filter(Boolean);
    var owner = ownerUsernameFromSegment(segments[0]);
    if (!owner || segments.length !== 1) return null;
    return owner;
  }

  /* -------- list parsing (shape-tolerant) -------- */

  function usersFromArray(arr) {
    var users = [];
    arr.forEach(function (item) {
      var u = S.normalizeUser(item, 'tiktok');
      if (u && u.username) users.push(u);
    });
    return users;
  }

  function pickListArray(data) {
    // The user array can sit under followingList / followers / followerList
    // / data / items ... — take the array that yields the most users.
    var best = null;
    S.walk(data, function (v) {
      if (!Array.isArray(v) || !v.length) return;
      var users = usersFromArray(v);
      if (users.length && (!best || users.length > best.users.length)) {
        best = { users: users };
      }
    }, 0, { count: 0 });
    return best;
  }

  function findPagination(data) {
    var out = { hasMore: undefined, total: null };
    S.walk(data, function (v) {
      if (!isObject(v)) return;
      if (out.hasMore === undefined && v.hasMore !== undefined) out.hasMore = v.hasMore;
      if (out.hasMore === undefined && v.has_more !== undefined) out.hasMore = v.has_more;
      if (out.total === null && typeof v.total === 'number') out.total = v.total;
    }, 0, { count: 0 });
    return out;
  }

  function parseTikTokList(data, ctx) {
    var picked = pickListArray(data);
    if (!picked) return null;
    var page = findPagination(data);
    var hasNext;
    if (page.hasMore !== undefined) {
      hasNext = !!page.hasMore;
    } else {
      // No pagination field in this shape: a full web page is ~30 entries,
      // so treat anything smaller as the last page. (When in doubt the
      // store keeps the list partial unless a run reaches has_next=false,
      // exactly like the other services.)
      hasNext = picked.users.length >= 30;
    }
    return S.makeObservation(ctx, picked.users, hasNext, page.total);
  }

  /* -------- profile parsing -------- */

  function countsFromStats(stats) {
    if (!isObject(stats)) return { followers: null, following: null, friends: null };
    return {
      followers: typeof stats.followerCount === 'number' ? stats.followerCount : null,
      following: typeof stats.followingCount === 'number' ? stats.followingCount : null,
      friends: typeof stats.friendCount === 'number' ? stats.friendCount : null
    };
  }

  function profileFromUserInfo(userInfo, ctx) {
    if (!isObject(userInfo) || !isObject(userInfo.user)) return null;
    var user = S.normalizeUser(userInfo.user, 'tiktok');
    if (!user || !user.username) return null;
    return {
      type: 'profile',
      service: 'tiktok',
      user: user,
      counts: countsFromStats(userInfo.stats),
      captured_at: ctx.capturedAt || new Date().toISOString(),
      source_url_pattern: ctx.urlPattern || null
    };
  }

  function parseTikTokProfile(data, ctx) {
    // /api/user/detail/ shape: {userInfo: {user: {...}, stats: {...}}, ...}
    var holders = S.findAll(data, function (v) {
      return isObject(v) && isObject(v.userInfo) && isObject(v.userInfo.user);
    });
    if (holders.length) return profileFromUserInfo(holders[0].userInfo, ctx);
    // Fallback: a bare user object with its stats next to it.
    var users = S.findAll(data, function (v) {
      return isObject(v) && v.uniqueId && (v.nickname !== undefined || v.avatarThumb !== undefined);
    });
    if (!users.length) return null;
    return profileFromUserInfo({ user: users[0], stats: users[0].stats }, ctx);
  }

  /* -------- request matching -------- */

  function matchRequest(u, route, requestBody, pattern) {
    var path = u.pathname;
    var m = path.match(/\/(following|follower|followers)\/list\/?$/);
    if (m && path.indexOf('/api/') !== -1) {
      var relation = m[1] === 'following' ? 'following' : 'followers';
      var fromRoute = route && route.service === 'tiktok' ? route.ownerUsername : null;
      var fromQuery = u.searchParams.get('uniqueId');
      var offset = u.searchParams.get('offset') || u.searchParams.get('cursor') ||
        u.searchParams.get('minCursor');
      return {
        service: 'tiktok', kind: 'list', relation: relation,
        // NOTE: no secUid as owner.id — it is not the numeric user id and
        // would split the owner from its profile node.
        owner: {
          id: null,
          username: fromRoute || (fromQuery ? fromQuery.replace(/^@/, '') : null),
          display_name: null
        },
        isFirstPage: !offset || offset === '0',
        urlPattern: pattern
      };
    }
    if (/^\/api\/user\/detail\/?$/.test(path)) {
      return { service: 'tiktok', kind: 'profile', urlPattern: pattern };
    }
    return null;
  }

  function parseResponse(text, ctx) {
    var data = S.parseJson(text);
    if (data === null) return null;
    if (ctx.kind === 'profile') return parseTikTokProfile(data, ctx);
    return parseTikTokList(data, ctx);
  }

  /* -------- DOM fallbacks (content script) -------- */

  /*
   * Observation built from profile links already visible in TikTok's
   * following/followers dialog. DOM data can never prove completeness,
   * hence is_first_page=false and has_next=true unconditionally.
   */
  function domObservation(route, rawUsers, sourcePattern) {
    if (!route || route.service !== 'tiktok' || !route.relation) return null;
    var users = (Array.isArray(rawUsers) ? rawUsers.slice(0, 500) : [])
      .map(function (u) {
        if (!isObject(u)) return null;
        return S.normalizeUser({
          id: u.id,
          username: u.username,
          uniqueId: u.uniqueId || (u.username ? String(u.username).replace(/^@/, '') : null),
          nickname: u.display_name || u.nickname,
          avatarThumb: u.profile_pic_url,
          url: u.url
        }, 'tiktok');
      })
      .filter(function (u) {
        if (!u || !u.username) return false;
        if (route.ownerUsername &&
            u.username.toLowerCase() === String(route.ownerUsername).toLowerCase()) return false;
        return true;
      });
    users = S.dedupeUsers(users);
    if (!users.length) return null;
    var obs = S.makeObservation({
      service: 'tiktok',
      relation: route.relation,
      owner: { id: null, username: route.ownerUsername || null, display_name: null },
      isFirstPage: false,
      urlPattern: sourcePattern || 'tiktok.com/dom-list'
    }, users, true, null);
    obs.source = 'dom';
    return obs;
  }

  var NOT_A_NAME = /^(follow|following|followers|friends|message|share|more)$/i;

  function cleanText(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  function candidateUsers(scope, win, route) {
    var byKey = {};
    var order = [];
    var anchors = scope.querySelectorAll('a[href]');
    for (var i = 0; i < anchors.length; i++) {
      var a = anchors[i];
      var username = profileUsernameFromHref(a.getAttribute('href'), win.location.href);
      if (!username) continue;
      if (route.ownerUsername &&
          username.toLowerCase() === String(route.ownerUsername).toLowerCase()) continue;
      var img = a.querySelector('img');
      var name = (img ? cleanText(img.getAttribute('alt')) : '') || cleanText(a.textContent);
      if (name.length > 80 || NOT_A_NAME.test(name)) name = '';
      var pic = img ? (img.currentSrc || img.src || null) : null;
      if (pic && pic.indexOf('https://') !== 0) pic = null;
      var key = username.toLowerCase();
      if (!byKey[key]) {
        byKey[key] = {
          id: null,
          username: username,
          display_name: name || null,
          profile_pic_url: pic
        };
        order.push(key);
      } else {
        if (!byKey[key].display_name && name) byKey[key].display_name = name;
        if (!byKey[key].profile_pic_url && pic) byKey[key].profile_pic_url = pic;
      }
    }
    return order.map(function (k) { return byKey[k]; });
  }

  /* Visible cards in the following/followers dialog (or, failing that, the
   * page). The dialog is a semantic [role="dialog"], never CSS classes. */
  function domUsers(doc, win, route) {
    if (!route || !route.relation || !doc.body) return null;
    var dialogs = doc.querySelectorAll('[role="dialog"], dialog');
    var scopes = dialogs.length ? dialogs : [doc.body];
    for (var i = 0; i < scopes.length; i++) {
      var found = candidateUsers(scopes[i], win, route);
      if (found.length) return found;
    }
    return null;
  }

  /* Server-rendered profile data embedded in the page. */
  function domProfile(doc) {
    var el = doc.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__') ||
      doc.querySelector('script#UNIVERSAL_DATA_FOR_REHYDRATION');
    if (!el || !el.textContent) return null;
    var data = S.parseJson(el.textContent);
    if (data === null) return null;
    var holders = S.findAll(data, function (v) {
      return isObject(v) && isObject(v.userInfo) && isObject(v.userInfo.user);
    });
    if (!holders.length) return null;
    var profile = profileFromUserInfo(holders[0].userInfo, {});
    return profile ? { user: profile.user, counts: profile.counts } : null;
  }

  return {
    id: 'tiktok',
    label: 'TikTok',
    hostnames: ['tiktok.com'],
    hostPatterns: ['*://*.tiktok.com/*', '*://tiktok.com/*'],
    parseRouteUrl: parseRouteUrl,
    matchRequest: matchRequest,
    parseResponse: parseResponse,
    domObservation: domObservation,
    domUsers: domUsers,
    domProfile: domProfile,
    parseTikTokList: parseTikTokList,
    parseTikTokProfile: parseTikTokProfile
  };
});
