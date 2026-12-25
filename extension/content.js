/*
 * Route reporter + visible-card fallback (Facebook lists only).
 *
 * This content script does not click, scroll, navigate or send requests to
 * the site, and it never looks at CSS classes. It does two passive things:
 *
 *   1. tells the background script which page (URL) this tab is showing, so
 *      JSON responses can be attributed to a list owner/relation;
 *   2. on a Facebook friends/followers/following page, reports the profile
 *      links already visible in the list section. Facebook server-renders
 *      the first chunk of cards, so no JSON response exists for them; the
 *      visible semantic anchors (href + link text) are the only trace.
 *      These observations are always partial.
 *
 * SPA navigations do not reload the page, so the URL is polled.
 */
(function () {
  'use strict';
  var lastReported = null;
  var lastDomSignature = null;

  function report() {
    var url = window.location.href;
    if (url === lastReported) return;
    lastReported = url;
    lastDomSignature = null;
    try {
      browser.runtime.sendMessage({ type: 'route', url: url });
    } catch (e) {
      /* background may be restarting; next poll will retry */
      lastReported = null;
    }
  }

  /* ---- Facebook visible-card extraction (semantic anchors only) ---- */

  var FB_RELATIONS = {
    friends: 'friends',
    friends_mutual: 'mutual_friends',
    mutual_friends: 'mutual_friends',
    followers: 'followers',
    following: 'following'
  };
  var FB_RESERVED = [
    'watch', 'groups', 'events', 'marketplace', 'gaming', 'login', 'photo',
    'photos', 'videos', 'stories', 'friends', 'followers', 'following',
    'notifications', 'messages', 'search', 'settings', 'help', 'profile.php',
    'people', 'me'
  ];
  var LIST_HEADING = /^(znajomi|wspólni znajomi|obserwowani|obserwujący|friends|mutual friends|followers|following)\b/i;
  var NOT_A_NAME = /wspólnych znajomych|mutual friends|obserwuj|follow|dodaj znajomego|add friend|wiadomość|message|znajomi|friends/i;

  function fbRoute() {
    var u = window.location;
    if (!/(^|\.)facebook\.com$/.test(u.hostname)) return null;
    var segments = u.pathname.split('/').filter(Boolean).map(function (s) {
      try { return decodeURIComponent(s); } catch (e) { return s; }
    });
    if (segments[0] === 'people' && segments[2] && /^\d+$/.test(segments[2])) {
      return { ownerId: segments[2], ownerUsername: null, relation: FB_RELATIONS[segments[3]] || null };
    }
    if (segments[0] === 'profile.php') {
      return {
        ownerId: new URLSearchParams(u.search).get('id'),
        ownerUsername: null,
        relation: FB_RELATIONS[segments[1]] || null
      };
    }
    if (!segments.length || FB_RESERVED.indexOf(segments[0]) !== -1) return null;
    return {
      ownerId: null,
      ownerUsername: segments[0],
      relation: FB_RELATIONS[segments[1]] || null
    };
  }

  function profileFromHref(href, owner) {
    var u;
    try { u = new URL(href, window.location.href); } catch (e) { return null; }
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
    } else if (segments.length === 1 && FB_RESERVED.indexOf(segments[0]) === -1 &&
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

  function cleanText(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  function candidateUsers(container, owner) {
    var byKey = {};
    var order = [];
    var anchors = container.querySelectorAll('a[href]');
    for (var i = 0; i < anchors.length; i++) {
      var a = anchors[i];
      var profile = profileFromHref(a.getAttribute('href'), owner);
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

  function scanVisibleCards() {
    var owner = fbRoute();
    if (!owner || !owner.relation || !document.body) return;
    // Scope to the list section: smallest ancestor of the list heading
    // that already contains profile cards. This keeps suggestions and
    // other page furniture out without consulting any CSS class.
    var headings = document.querySelectorAll('h1, h2, h3, [role="heading"]');
    var users = null;
    for (var i = 0; i < headings.length && !users; i++) {
      if (!LIST_HEADING.test(cleanText(headings[i].textContent))) continue;
      var node = headings[i];
      for (var depth = 0; depth < 8 && node.parentElement; depth++) {
        node = node.parentElement;
        if (node === document.body) break;
        var found = candidateUsers(node, owner);
        if (found.length) { users = found; break; }
      }
    }
    if (!users || !users.length) return;
    var signature = window.location.pathname + '|' +
      users.map(function (u) { return u.id || u.username; }).sort().join(',');
    if (signature === lastDomSignature) return;
    lastDomSignature = signature;
    try {
      browser.runtime.sendMessage({
        type: 'domObservation',
        url: window.location.href,
        users: users
      });
    } catch (e) {
      lastDomSignature = null;
    }
  }

  function tick() {
    report();
    try { scanVisibleCards(); } catch (e) { /* never break the page */ }
  }

  tick();
  window.addEventListener('popstate', tick);
  window.addEventListener('hashchange', tick);
  window.setInterval(tick, 1000);
})();
