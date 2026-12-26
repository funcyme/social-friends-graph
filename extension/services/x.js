/*
 * X (Twitter) capture module (see registry.js / shared.js for the contract).
 *
 * Routes: x.com/<username>[/followers|/verified_followers|/following]
 * Requests whitelisted:
 *   GET /i/api/graphql/<queryId>/(Followers|Following|VerifiedFollowers)
 *       and the current api.x.com/graphql/<queryId>/... spelling
 *   GET .../UserByScreenName                               (profile+counts)
 */
(function (root, factory) {
  'use strict';
  var shared = (typeof module !== 'undefined' && module.exports)
    ? require('../shared.js') : root.SFGShared;
  var api = factory(shared);
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.SFGX = api;
})(typeof self !== 'undefined' ? self : this, function (S) {
  'use strict';

  var isObject = S.isObject;

  function parseRouteUrl(u, segments) {
    var host = u.hostname.replace(/^www\.|^m\./, '');
    if (!S.hostIs(host, 'x.com') && !S.hostIs(host, 'twitter.com')) return null;
    if (!segments.length) return null;
    var reserved = ['home', 'explore', 'notifications', 'messages', 'search', 'i', 'settings', 'compose'];
    if (reserved.indexOf(segments[0]) !== -1) return null;
    var relation = null;
    if (segments[1] === 'followers' || segments[1] === 'verified_followers') relation = 'followers';
    if (segments[1] === 'following') relation = 'following';
    return { service: 'x', ownerUsername: segments[0], ownerId: null, relation: relation };
  }

  function xUserFromResult(result) {
    if (!isObject(result)) return null;
    if (result.__typename && result.__typename !== 'User') return null;
    var user = S.normalizeUser(result, 'x');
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

    S.walk(data, function (v) {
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
    users = S.dedupeUsers(users);
    // X tends to return a Bottom cursor even on the last non-empty page; the
    // following request then returns an empty page, which is what finally
    // marks the list complete. An empty page therefore means "no next".
    var hasNext = !!bottomCursor && users.length > 0;
    return S.makeObservation(ctx, users, hasNext, null);
  }

  function parseXProfile(data, ctx) {
    var results = S.findAll(data, function (v) {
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

  function matchRequest(u, route, requestBody, pattern) {
    // Both the legacy x.com/i/api/graphql/<id>/<Op> shape and the current
    // api.x.com/graphql/<id>/<Op> shape (observed live on x.com followers).
    var xm = u.pathname.match(/^\/(?:i\/api\/)?graphql\/[^/]+\/(Followers|Following|VerifiedFollowers|UserByScreenName)$/);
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
      isFirstPage: !S.bodyMentionsCursor(requestBody) &&
        !/[?&]variables=[^&]*cursor/.test(u.href),
      urlPattern: pattern
    };
  }

  function parseResponse(text, ctx) {
    var data = S.parseJson(text);
    if (data === null) return null;
    if (ctx.kind === 'profile') return parseXProfile(data, ctx);
    return parseXTimeline(data, ctx);
  }

  return {
    id: 'x',
    label: 'X',
    hostnames: ['x.com', 'twitter.com'],
    hostPatterns: ['*://x.com/*', '*://*.x.com/*', '*://twitter.com/*', '*://*.twitter.com/*'],
    parseRouteUrl: parseRouteUrl,
    matchRequest: matchRequest,
    parseResponse: parseResponse,
    parseXTimeline: parseXTimeline,
    parseXProfile: parseXProfile
  };
});
