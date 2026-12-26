/*
 * Instagram capture module (see registry.js / shared.js for the contract).
 *
 * Routes: instagram.com/<username>[/followers|/following]
 * Requests whitelisted:
 *   GET /api/v1/friendships/<id>/(followers|following)/   (REST list)
 *   GET /api/v1/users/web_profile_info/                  (profile+counts)
 *   POST /graphql/query, /api/graphql while on a list route (GraphQL list)
 */
(function (root, factory) {
  'use strict';
  var shared = (typeof module !== 'undefined' && module.exports)
    ? require('../shared.js') : root.SFGShared;
  var api = factory(shared);
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.SFGInstagram = api;
})(typeof self !== 'undefined' ? self : this, function (S) {
  'use strict';

  var isObject = S.isObject;
  var str = S.str;
  var findAll = S.findAll;

  function parseRouteUrl(u, segments) {
    if (!S.hostIs(u.hostname.replace(/^www\.|^m\./, ''), 'instagram.com')) return null;
    if (!segments.length) return null;
    var reserved = ['explore', 'reels', 'direct', 'accounts', 'p', 'stories', 'tv'];
    if (reserved.indexOf(segments[0]) !== -1) return null;
    var relation = null;
    if (segments[1] === 'followers') relation = 'followers';
    if (segments[1] === 'following') relation = 'following';
    return { service: 'instagram', ownerUsername: segments[0], ownerId: null, relation: relation };
  }

  function parseInstagramRest(data, ctx) {
    // Shape: {users: [{pk, username, full_name, profile_pic_url, is_private}],
    //         next_max_id, big_list, status}
    var holders = findAll(data, function (v) {
      return isObject(v) && Array.isArray(v.users) &&
        (v.next_max_id !== undefined || v.big_list !== undefined || v.status !== undefined);
    });
    if (!holders.length) return null;
    var holder = holders[0];
    var users = holder.users.map(function (u) { return S.normalizeUser(u, 'instagram'); });
    return S.makeObservation(ctx, users, !!holder.next_max_id, null);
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
      return S.normalizeUser(isObject(e) ? (e.node || e) : e, 'instagram');
    });
    var pageInfo = isObject(edge.page_info) ? edge.page_info : {};
    return S.makeObservation(ctx, users, !!pageInfo.has_next_page,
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
      user: S.normalizeUser(u, 'instagram'),
      counts: {
        followers: isObject(u.edge_followed_by) ? u.edge_followed_by.count : null,
        following: isObject(u.edge_follow) ? u.edge_follow.count : null
      },
      captured_at: ctx.capturedAt || new Date().toISOString(),
      source_url_pattern: ctx.urlPattern || null
    };
  }

  function matchRequest(u, route, requestBody, pattern) {
    var path = u.pathname;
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
        isFirstPage: !S.bodyMentionsCursor(requestBody),
        urlPattern: pattern
      };
    }
    return null;
  }

  function parseResponse(text, ctx) {
    var data = S.parseJson(text);
    if (data === null) return null;
    if (ctx.kind === 'profile') return parseInstagramProfile(data, ctx);
    if (ctx.kind === 'list-graphql') return parseInstagramGraphql(data, ctx);
    return parseInstagramRest(data, ctx) || parseInstagramGraphql(data, ctx);
  }

  return {
    id: 'instagram',
    label: 'Instagram',
    hostnames: ['instagram.com'],
    hostPatterns: ['*://*.instagram.com/*'],
    parseRouteUrl: parseRouteUrl,
    matchRequest: matchRequest,
    parseResponse: parseResponse,
    parseInstagramRest: parseInstagramRest,
    parseInstagramGraphql: parseInstagramGraphql,
    parseInstagramProfile: parseInstagramProfile
  };
});
