# Passive capture extension (Firefox prototype)

An alternative to Selenium scraping for closed platforms (Facebook,
Instagram, X): **the extension automates nothing.** It never clicks,
scrolls, navigates, or sends requests. You browse friends / followers /
following lists yourself, exactly as you normally would, and the extension
quietly records the JSON responses the page itself already fetched while
you were looking at the list. On Facebook it also records the profile
links already visible in the list section, because Facebook
server-renders the first chunk of cards and no JSON response exists for
them. No CSS classes, no calibration, no stored cookies or sessions.

## Install (temporary, for development)

1. Open Firefox and go to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and select `extension/manifest.json`
   from this repository.
3. The extension icon appears in the toolbar; the badge shows how many
   people have been captured so far. Requires Firefox 127+ (earlier
   versions do not grant MV3 host permissions at install). If site access
   was revoked in `about:addons`, the popup shows a **Grant site access**
   button to restore it.

A temporary add-on disappears when Firefox restarts. Permanent installation
outside the add-on store requires a signed package (Mozilla signs add-ons
submitted to AMO, including "unlisted" ones for self-distribution); store
review may reject tools that collect data from these platforms, so treat
this as a personal/self-hosted tool.

Firefox only for now: reading response bodies uses Firefox's
`webRequest.filterResponseData`. Chrome's Manifest V3 has no equivalent API
(it would need a page-context `fetch`/XHR wrapper instead).

## Use

1. Log in to Facebook / Instagram / X in Firefox as yourself.
2. Open someone's friends / followers / following list and **scroll it to
   the very end**. The popup shows progress per list
   (`complete` / `partial`, captured vs. expected count when known).
3. Repeat for other profiles — the graph grows from what you actually visit.
4. Click the extension icon → **Export capture.json**. The export opens in
   a tab (a download started from the popup dies with the popup) and saves
   `capture.json`.
5. Import it into a project database:

   ```sh
   python3 import_capture.py capture.json --database mygraph
   python3 database.py mygraph --generate   # Obsidian graph, as before
   ```

   A capture with several services is split into `mygraph-facebook`,
   `mygraph-instagram`, `mygraph-x` databases (project databases are
   per-service), or use `--service instagram` to import one service into
   exactly the named database. See `python3 import_capture.py --help`.

A list is `complete` only if it was seen from its first page to a page with
no next page, in one uninterrupted scroll. Partial lists only ever *add*
connections on import; complete lists replace the previous list, so removed
connections disappear.

## Privacy / data minimisation

- Only a whitelist of list/profile endpoints on `facebook.com`,
  `instagram.com`, `x.com`/`twitter.com` is observed; every other request
  is left completely untouched.
- Response bytes are passed to the page unchanged; the extension parses a
  copy and **discards the raw payload immediately**. Tokens, cookies and
  headers are never read or stored. Exported `source_url_pattern` values
  contain no query strings.
- Captured people/lists live only in the extension's local storage
  (`browser.storage.local`) until you export or clear them. Nothing is sent
  anywhere. Per-service capture can be paused in the popup.

## Honest limitations

- **Terms of service:** passivity does not make this compliant with Meta's
  or X's terms, which restrict automated *collection* of data outside their
  official APIs regardless of who clicks. The practical difference is that
  the extension generates zero traffic beyond your own browsing — but the
  decision and the account risk are yours.
- **Coverage is what you visit.** Lists you never open are not in the
  graph, and other people's privacy settings decide what you can see.
  Partial lists are labelled partial; do not read them as complete.
- **First page / SSR:** some platforms embed the first chunk of a list in
  the initial HTML instead of fetching it as JSON. Facebook lists get a
  semantic-DOM fallback for that chunk (visible profile links inside the
  list section, no CSS-class selectors, always `partial`). On other
  services a server-rendered first page that is never refetched can still
  be missed, leaving the list `partial` — the safe failure mode.
- **Payload shapes change.** Parsers are tolerant (they search for
  user-shaped objects instead of following rigid paths) and unknown shapes
  are counted in the popup diagnostics instead of being stored, but a
  platform redesign of its internal API can still break a parser until it
  is updated. Facebook's GraphQL shapes in particular vary by surface.
- X lists typically need one scroll past the last person (an empty final
  page) before the list counts as complete.

## Development

No build step, no dependencies.

```sh
node --test "extension/tests/*.test.js"          # parser + aggregation tests (fixtures)
python3 -m unittest discover -s tests # importer tests
```

`parsers.js` and `store.js` are pure modules shared between the background
script and the Node tests. `background.js` owns the Firefox APIs.
`content.js` reports the tab's current URL (for SPA route context) and, on
Facebook list pages only, the profile links visible in the list section;
it never reads CSS classes.
