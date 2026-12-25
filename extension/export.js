'use strict';

/*
 * Export runs in a normal tab, not in the popup: a Blob URL created by the
 * popup dies when the popup closes (which the save dialog causes), so the
 * download started and then failed. This page stays alive until the user
 * closes it, so the Blob URL remains valid.
 */
function el(id) { return document.getElementById(id); }

browser.runtime.sendMessage({ type: 'exportCapture' })
  .then(function (capture) {
    var blob = new Blob([JSON.stringify(capture, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var link = el('download');
    link.href = url;
    link.hidden = false;
    el('status').textContent =
      'Ready: ' + capture.nodes.length + ' people, ' + capture.lists.length +
      ' lists. If the download did not start, use the button.';
    link.click();
  })
  .catch(function (err) {
    el('status').textContent = 'Export failed: ' + (err && err.message ? err.message : err);
  });
