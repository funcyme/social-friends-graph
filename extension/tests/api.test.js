'use strict';
/* Run with: node --test "extension/tests/*.test.js" (no dependencies) */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const api = require('../api.js');
const store = require('../store.js');

function jsonResponse(data, link) {
  return {
    ok: true,
    status: 200,
    headers: { get: name => name.toLowerCase() === 'link' ? link || null : null },
    text: async () => JSON.stringify(data)
  };
}

function noSleep() { return Promise.resolve(); }

test('scan settings use descriptive names and safe defaults', () => {
  const settings = api.normalizeScanSettings({
    service: 'mastodon',
    usernames: '@alice@example.social, bob',
    connections: 'followers',
    depth: 99,
    mastodonServer: 'https://Example.Social/some/path'
  });
  assert.equal(settings.usernames, 'alice@example.social bob');
  assert.equal(settings.depth, 10);
  assert.equal(settings.mastodonServer, 'example.social');
  assert.equal(settings.keepProfilePictureLinks, true);
});

test('popup settings have normal labels, not command-line argument names', () => {
  const popup = fs.readFileSync(path.join(__dirname, '..', 'popup.html'), 'utf8');
  for (const label of [
    'Usernames to scan',
    'Connections to collect',
    'How deep to scan',
    'Maximum people to scan',
    'People to skip',
    'Save profile pictures',
    'Connections to collect passively',
    'Maximum people stored',
    'Ignore the maximum below and download profile pictures again',
    'Stop scanning when an error occurs'
  ]) {
    assert.ok(popup.includes(label), label);
  }
  for (const argumentName of [
    '--depth', '--force', '--nopfp', '--blacklist',
    '--limit', '--autosave', '--debug'
  ]) {
    assert.ok(!popup.includes(argumentName), argumentName);
  }
});

test('Bluesky scan follows cursor pagination and stores a complete list', async () => {
  const requested = [];
  const profiles = {
    'alice.bsky.social': {
      did: 'did:alice', handle: 'alice.bsky.social', displayName: 'Alice',
      avatar: 'https://example.test/alice.png',
      followersCount: 1, followsCount: 2
    }
  };
  async function fakeFetch(url) {
    requested.push(url);
    if (url.includes('app.bsky.actor.getProfile')) {
      return jsonResponse(profiles['alice.bsky.social']);
    }
    if (url.includes('cursor=page-2')) {
      return jsonResponse({
        subject: profiles['alice.bsky.social'],
        follows: [{ did: 'did:carol', handle: 'carol.bsky.social' }]
      });
    }
    return jsonResponse({
      subject: profiles['alice.bsky.social'],
      follows: [{ did: 'did:bob', handle: 'bob.bsky.social', displayName: 'Bob' }],
      cursor: 'page-2'
    });
  }

  const state = store.createState();
  const status = await api.scan({
    fetch: fakeFetch,
    sleep: noSleep,
    settings: {
      service: 'bluesky',
      usernames: 'alice.bsky.social',
      connections: 'following',
      depth: 1,
      requestDelayMs: 0
    },
    callbacks: {
      applyProfile: profile => store.applyProfile(state, profile),
      applyObservation: observation => store.applyObservation(state, observation)
    }
  });

  assert.equal(status.peopleScanned, 1);
  assert.equal(status.listsScanned, 1);
  assert.equal(requested.filter(url => url.includes('getFollows')).length, 2);
  const capture = store.exportCapture(state);
  assert.equal(capture.lists[0].service, 'bluesky');
  assert.equal(capture.lists[0].status, 'complete');
  assert.deepEqual(
    capture.lists[0].users.map(user => user.username),
    ['bob.bsky.social', 'carol.bsky.social']);
  assert.equal(capture.lists[0].expected_count, 2);
});

test('Mastodon scan follows Link pagination on a custom server', async () => {
  const requested = [];
  async function fakeFetch(url) {
    requested.push(url);
    if (url.includes('/accounts/lookup')) {
      return jsonResponse({
        id: '42', acct: 'alice', display_name: 'Alice',
        avatar: 'https://example.test/alice.png',
        followers_count: 2, following_count: 0
      });
    }
    if (url.includes('max_id=9')) {
      return jsonResponse([{ id: '9', acct: 'carol@other.social', display_name: 'Carol' }]);
    }
    return jsonResponse(
      [{ id: '7', acct: 'bob', display_name: 'Bob' }],
      '<https://example.social/api/v1/accounts/42/followers?limit=80&max_id=9>; rel="next"');
  }

  const state = store.createState();
  await api.scan({
    fetch: fakeFetch,
    sleep: noSleep,
    settings: {
      service: 'mastodon',
      mastodonServer: 'example.social',
      usernames: 'alice',
      connections: 'followers',
      depth: 1,
      requestDelayMs: 0
    },
    callbacks: {
      applyProfile: profile => store.applyProfile(state, profile),
      applyObservation: observation => store.applyObservation(state, observation)
    }
  });

  assert.ok(requested.every(url => url.startsWith('https://example.social/')));
  const capture = store.exportCapture(state);
  assert.equal(capture.lists[0].service, 'mastodon');
  assert.equal(capture.lists[0].status, 'complete');
  assert.deepEqual(
    capture.lists[0].users.map(user => user.id),
    ['example.social:7', 'example.social:9']);
});

test('depth, skipped people, maximum people and complete-list reuse', async () => {
  const profiles = {
    alice: { did: 'did:alice', handle: 'alice', followsCount: 2, followersCount: 0 },
    bob: { did: 'did:bob', handle: 'bob', followsCount: 1, followersCount: 0 },
    carol: { did: 'did:carol', handle: 'carol', followsCount: 0, followersCount: 0 },
    dave: { did: 'did:dave', handle: 'dave', followsCount: 0, followersCount: 0 }
  };
  const follows = {
    alice: [profiles.bob, profiles.carol],
    bob: [profiles.dave],
    carol: [],
    dave: []
  };
  let profileRequests = 0;
  async function fakeFetch(url) {
    const actor = new URL(url).searchParams.get('actor');
    if (url.includes('getProfile')) {
      profileRequests += 1;
      return jsonResponse(profiles[actor]);
    }
    return jsonResponse({ subject: profiles[actor], follows: follows[actor] });
  }

  const state = store.createState();
  const callbacks = {
    getExistingList: (service, relation, username) =>
      Object.values(state.lists).find(list =>
        list.service === service && list.relation === relation &&
        list.status === 'complete' && list.owner.username === username) || null,
    applyProfile: profile => store.applyProfile(state, profile),
    applyObservation: observation => store.applyObservation(state, observation)
  };
  const settings = {
    service: 'bluesky', usernames: 'alice', connections: 'following',
    depth: 2, peopleToSkip: 'carol', maximumPeople: 2, requestDelayMs: 0
  };

  const first = await api.scan({ fetch: fakeFetch, sleep: noSleep, settings, callbacks });
  assert.equal(first.peopleScanned, 2); // alice, then bob; carol is skipped
  assert.equal(profileRequests, 2);
  assert.equal(Object.keys(state.lists).length, 2);

  const second = await api.scan({ fetch: fakeFetch, sleep: noSleep, settings, callbacks });
  assert.equal(second.peopleScanned, 0);
  assert.equal(second.listsReused, 2);
  assert.equal(profileRequests, 2); // complete lists are reused, no new requests
});


test('old argument-named settings are migrated to normal names', () => {
  const settings = store.normalizeSettings({
    source: 'followers', force: true, nopfp: true, limit: 25
  });
  assert.equal(settings.connectionsToCollect, 'followers');
  assert.equal(settings.ignorePeopleLimitAndRedownloadProfilePictures, true);
  assert.equal(settings.saveProfilePictures, false);
  assert.equal(settings.maximumPeopleStored, 25);
  assert.equal(settings.source, undefined);
  assert.equal(settings.force, undefined);
  assert.equal(settings.nopfp, undefined);
  assert.equal(settings.limit, undefined);
  assert.equal(settings.tiktok, true);
  assert.equal(settings.bluesky, true);
  assert.equal(settings.mastodon, true);
});
