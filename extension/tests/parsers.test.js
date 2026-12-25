'use strict';
/* Run with: node --test "extension/tests/*.test.js"  (no dependencies) */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const parsers = require('../parsers.js');
const store = require('../store.js');

function fixture(name) {
  return fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
}

test('instagram REST followers page', () => {
  const ctx = parsers.matchRequest(
    'https://www.instagram.com/api/v1/friendships/999/followers/?count=12',
    parsers.parseRoute('https://www.instagram.com/owner.example/followers/'),
    null
  );
  assert.equal(ctx.service, 'instagram');
  assert.equal(ctx.relation, 'followers');
  assert.equal(ctx.owner.id, '999');
  assert.equal(ctx.owner.username, 'owner.example');
  assert.equal(ctx.isFirstPage, true);
  assert.ok(!ctx.urlPattern.includes('count='));

  const obs = parsers.parseResponse(fixture('instagram-followers.json'), ctx);
  assert.equal(obs.users.length, 2);
  assert.equal(obs.users[0].username, 'alice.example');
  assert.equal(obs.users[1].is_private, true);
  assert.equal(obs.has_next, true);
});

test('instagram continuation page is not a first page', () => {
  const ctx = parsers.matchRequest(
    'https://www.instagram.com/api/v1/friendships/999/following/?max_id=abc',
    null, null
  );
  assert.equal(ctx.relation, 'following');
  assert.equal(ctx.isFirstPage, false);
});

test('instagram GraphQL edge_followed_by', () => {
  const data = JSON.parse(fixture('instagram-graphql.json'));
  const obs = parsers.parseInstagramGraphql(data, {
    service: 'instagram', relation: 'followers',
    owner: { id: null, username: null, display_name: null },
    isFirstPage: true, urlPattern: 'instagram.com/graphql/query'
  });
  assert.equal(obs.owner.username, 'owner.example');
  assert.equal(obs.expected_count, 2);
  assert.equal(obs.has_next, false);
  assert.deepEqual(obs.users.map(u => u.username), ['alice.example', 'bob.example']);
});

test('x followers timeline with bottom cursor', () => {
  const route = parsers.parseRoute('https://x.com/owner_x/followers');
  const ctx = parsers.matchRequest(
    'https://x.com/i/api/graphql/AbCdEf123456/Followers?variables=%7B%7D',
    route, null
  );
  assert.equal(ctx.service, 'x');
  assert.equal(ctx.relation, 'followers');
  assert.equal(ctx.owner.username, 'owner_x');
  assert.ok(!ctx.urlPattern.includes('AbCdEf123456'));

  const obs = parsers.parseResponse(fixture('x-followers.json'), ctx);
  assert.deepEqual(obs.users.map(u => u.username), ['alice_x', 'bob_x']);
  assert.equal(obs.users[0].id, '101');
  assert.equal(obs.users[1].display_name, 'Bob X');
  assert.equal(obs.has_next, true);
});

test('facebook multi-line GraphQL stream', () => {
  const route = parsers.parseRoute('https://www.facebook.com/owner.example?sk=friends_all');
  assert.equal(route.relation, 'friends');
  const ctx = parsers.matchRequest(
    'https://www.facebook.com/api/graphql/',
    route,
    { formData: { fb_api_req_friendly_name: ['ProfileCometFriendsListQuery'] } }
  );
  assert.equal(ctx.service, 'facebook');
  assert.equal(ctx.owner.username, 'owner.example');

  const obs = parsers.parseResponse(fixture('facebook-friends.txt'), ctx);
  assert.equal(obs.users.length, 2);
  assert.equal(obs.users[0].username, 'alice.example');
  assert.equal(obs.users[1].username, null); // profile.php?id=... has no username
  assert.equal(obs.users[1].id, '1002');
  assert.equal(obs.expected_count, 2);
});

test('facebook path-based list routes are recognised', () => {
  // Regression: modern FB list URLs are /<username>/friends etc., not
  // ?sk=friends. The first live test opened /<username>/friends and the
  // extension captured nothing because the route had no relation.
  assert.deepEqual(
    parsers.parseRoute('https://www.facebook.com/owner.example/friends'),
    { service: 'facebook', ownerUsername: 'owner.example', ownerId: null, relation: 'friends' });
  assert.equal(
    parsers.parseRoute('https://www.facebook.com/owner.example/friends_mutual').relation,
    'mutual_friends');
  assert.equal(
    parsers.parseRoute('https://www.facebook.com/owner.example/following').relation,
    'following');
  assert.equal(
    parsers.parseRoute('https://www.facebook.com/owner.example/followers').relation,
    'followers');
  assert.deepEqual(
    parsers.parseRoute('https://www.facebook.com/people/Owner-Example/1001/friends'),
    { service: 'facebook', ownerUsername: null, ownerId: '1001', relation: 'friends' });

  // On a recognised list route, GraphQL responses are captured even when
  // the friendly_name does not mention friends.
  const ctx = parsers.matchRequest(
    'https://www.facebook.com/api/graphql/',
    parsers.parseRoute('https://www.facebook.com/owner.example/friends'),
    { formData: { fb_api_req_friendly_name: ['ProfileCometAppSectionQuery'] } }
  );
  assert.equal(ctx.service, 'facebook');
  assert.equal(ctx.relation, 'friends');
  assert.equal(ctx.owner.username, 'owner.example');
});

test('facebook visible-card DOM observation is partial and deduped', () => {
  const route = parsers.parseRoute('https://www.facebook.com/owner.example/friends');
  const obs = parsers.domObservation(route, [
    { username: 'alice.example', display_name: 'Alice Example' },
    { username: 'alice.example', display_name: 'Alice Example' },
    { username: 'owner.example', display_name: 'Owner Example' },
    { id: '1002', display_name: 'Bob Example' },
    { display_name: 'No Identity' }
  ], 'facebook.com/owner.example/friends');
  assert.equal(obs.relation, 'friends');
  assert.equal(obs.source, 'dom');
  assert.equal(obs.is_first_page, false);
  assert.equal(obs.has_next, true);
  assert.deepEqual(obs.users.map(u => u.username || u.id), ['alice.example', '1002']);
  assert.equal(parsers.domObservation(
    parsers.parseRoute('https://www.facebook.com/owner.example'),
    [{ username: 'alice.example', display_name: 'Alice' }], null), null);
});

test('non-whitelisted requests are ignored', () => {
  assert.equal(parsers.matchRequest('https://www.instagram.com/api/v1/feed/timeline/', null, null), null);
  assert.equal(parsers.matchRequest('https://x.com/i/api/graphql/AbCdEf123456/HomeTimeline', null, null), null);
  // Facebook GraphQL outside a friends context and without a friends
  // friendly_name must not be captured.
  assert.equal(parsers.matchRequest(
    'https://www.facebook.com/api/graphql/',
    parsers.parseRoute('https://www.facebook.com/owner.example'),
    { formData: { fb_api_req_friendly_name: ['CometFeedQuery'] } }
  ), null);
  assert.equal(parsers.matchRequest('https://example.com/api/v1/friendships/1/followers/', null, null), null);
});

test('unknown payload shape returns null instead of throwing', () => {
  const ctx = parsers.matchRequest(
    'https://www.instagram.com/api/v1/friendships/999/followers/', null, null);
  assert.equal(parsers.parseResponse('{"unexpected": true}', ctx), null);
  assert.equal(parsers.parseResponse('not json', ctx), null);
});

function obs(users, isFirstPage, hasNext) {
  return {
    type: 'list', service: 'instagram', relation: 'followers',
    owner: { id: '999', username: 'owner.example', display_name: 'Owner' },
    users: users.map(name => ({ id: name, username: name, display_name: name })),
    has_next: hasNext, expected_count: null, is_first_page: isFirstPage,
    captured_at: '2026-12-25T12:00:00.000Z', source_url_pattern: 'test'
  };
}

test('store: complete only for a full first-to-last run', () => {
  const state = store.createState();
  let list = store.applyObservation(state, obs(['a', 'b'], true, true));
  assert.equal(list.status, 'partial');
  list = store.applyObservation(state, obs(['c'], false, false));
  assert.equal(list.status, 'complete');
  assert.deepEqual(Object.keys(list.users).length, 3);

  // A new run that stops early: partial again, union keeps old users.
  list = store.applyObservation(state, obs(['a'], true, true));
  assert.equal(list.status, 'partial');
  assert.equal(Object.keys(list.users).length, 3);

  // Finishing that run replaces the snapshot (b and c were removed).
  list = store.applyObservation(state, obs(['d'], false, false));
  assert.equal(list.status, 'complete');
  assert.deepEqual(
    Object.values(list.users).map(u => u.username).sort(), ['a', 'd']);
});

test('store: reaching the end without the start stays partial', () => {
  const state = store.createState();
  const list = store.applyObservation(state, obs(['a'], false, false));
  assert.equal(list.status, 'partial');
});

test('store: disabled service is ignored and export has schema_version 1', () => {
  const state = store.createState();
  state.settings.instagram = false;
  assert.equal(store.applyObservation(state, obs(['a'], true, false)), null);
  assert.equal(state.diagnostics.ignored_disabled_service, 1);

  state.settings.instagram = true;
  store.applyObservation(state, obs(['a'], true, false));
  const capture = store.exportCapture(state, '2026-12-25T12:00:00.000Z');
  assert.equal(capture.schema_version, 1);
  assert.equal(capture.lists[0].status, 'complete');
  assert.equal(capture.lists[0].users[0].username, 'a');
  assert.ok(capture.nodes.length >= 2);
});
