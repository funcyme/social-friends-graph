/*
 * Route reporter + per-service DOM extraction.
 *
 * This content script does not click, scroll, navigate or send requests
 * to the site, and it never looks at CSS classes. It does three passive
 * things:
 *
 *   1. tells the background script which page (URL) this tab is showing,
 *      so JSON responses can be attributed to a list owner/relation;
 *   2. asks the current service's module (services/<service>.js, via
 *      registry.js) for profile links already visible in a list
 *      (Facebook/TikTok server-render a first chunk with no JSON
 *      response; those observations are always partial);
 *   3. asks the service module for server-rendered profile data already
 *      embedded in the page (TikTok rehydration JSON).
 *
 * SPA navigations do not reload the page, so the URL is polled.
 */
/* global SFGParsers */
(function () {
  'use strict';
  var lastReported = null;
  var sentSignatures = {};

  function report() {
    var url = window.location.href;
    if (url === lastReported) return;
    lastReported = url;
    sentSignatures = {};
    try {
      browser.runtime.sendMessage({ type: 'route', url: url });
    } catch (e) {
      /* background may be restarting; next poll will retry */
      lastReported = null;
    }
  }

  function signatureFor(message) {
    if (message.type === 'domObservation') {
      return message.type + '|' + window.location.pathname + '|' +
        message.users.map(function (u) { return u.id || u.username; }).sort().join(',');
    }
    var profile = message.profile || {};
    var user = profile.user || {};
    var counts = profile.counts || {};
    return message.type + '|' + window.location.pathname + '|' +
      (user.id || user.username || '') + '|' +
      (user.profile_pic_url || '') + '|' +
      counts.followers + '/' + counts.following + '/' + counts.friends;
  }

  function extractDom() {
    if (!window.SFGParsers || !document.body) return;
    var messages = SFGParsers.extractDom(document, window);
    messages.forEach(function (message) {
      var signature = signatureFor(message);
      if (sentSignatures[signature]) return;
      sentSignatures[signature] = true;
      message.url = window.location.href;
      try {
        browser.runtime.sendMessage(message);
      } catch (e) {
        delete sentSignatures[signature];
      }
    });
  }

  function tick() {
    report();
    try { extractDom(); } catch (e) { /* never break the page */ }
  }

  tick();
  window.addEventListener('popstate', tick);
  window.addEventListener('hashchange', tick);
  window.setInterval(tick, 1000);
})();
