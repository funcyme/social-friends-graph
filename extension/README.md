# Browser extension: all scanning happens here

Bluesky and Mastodon have public APIs, so they are scanned directly from
the popup: enter usernames, choose the settings in normal language
(**Usernames to scan**, **Connections to collect**, **How deep to scan**,
**Maximum people to scan**, **People to skip**, and so on), then press
**Start scan**. Requests are sent only after that click, pagination is
followed to the end, and complete lists already collected are reused
unless you choose to scan people again. A custom Mastodon server can be
entered; Firefox will ask for access to that server when the scan starts.

Facebook, Instagram, X and TikTok have no suitable public API for this,
so they are collected passively: **the extension automates nothing
there.** It never clicks, scrolls, navigates, or sends list requests to
those sites. You browse friends / followers / following lists yourself,
exactly as you normally would, and the extension quietly records the JSON
responses the page itself already fetched while you were looking at the
list. On Facebook and TikTok it also records the profile links already
visible in the list section, because they server-render the first chunk
of cards and no JSON response exists for them. No CSS classes, no
calibration, no stored cookies or sessions.

Python no longer scans anything. It only imports `capture.json` into a
database and generates the Obsidian graph.

## Code layout: one module per service

Everything service-specific lives in [`services/`](services/) — one file
per supported service, all behind one small contract. The shared
plumbing and the registry sit next to it in the `extension/` root:

| File | Service |
|---|---|
| `services/facebook.js` | Facebook (GraphQL lists + visible-card DOM fallback) |
| `services/instagram.js` | Instagram (REST + GraphQL lists, profile) |
| `services/x.js` | X (GraphQL timelines, profile) |
| `services/tiktok.js` | TikTok (list API, profile API + server-rendered profile/fallback cards) |
| `shared.js` | Service-independent plumbing (tolerant JSON walk, user normalisation) |
| `registry.js` | Dispatches routes/requests/responses to the right module; also exposes the historical `SFGParsers` API |
| `api.js` | Bluesky/Mastodon public-API scanning (pagination, breadth-first depth, progress/cancel) |

`background.js` (storage, response filtering, requests), `content.js`
(route reporting + DOM extraction plumbing), `popup.*` and `store.js`
(aggregation, completeness rules) are service-agnostic and go through
the registry. To add a service: drop a new `services/<name>.js`
implementing the registry contract, register it in `registry.js` and
add the file to the script lists in `manifest.json`.

## Settings

Settings have normal names, not command-line argument names.

API scan settings:

- **Service**, **Usernames to scan** and, for Mastodon, **Mastodon
  server**.
- **Connections to collect** — people they follow, people who follow
  them, or both.
- **How deep to scan** — 1 scans only the starting people; 2 also scans
  the people found in their lists, and so on.
- **Maximum people to scan**, **People to skip**, **Scan people again
  even if their lists are already complete**, **Stop scanning when an
  error occurs**, and **Delay between requests**.

Collection settings:

- **Connections to collect passively** — all connections, people they
  follow, people who follow them, or friends and mutual friends. This
  applies to Facebook/Instagram/X/TikTok lists you browse; responses for
  other connection types are not touched.
- **Ignore the maximum below and download profile pictures again**.
- **Save profile pictures** — turn this off to keep only picture links.
- **Maximum people stored** — `0` means no limit; people beyond it are
  counted in the diagnostics instead of stored.

Older saved settings that used argument-style names are migrated
automatically when the extension loads.

## Profile pictures + database size

Unless **Save profile pictures** is turned off, the extension downloads
each collected profile-picture URL once (no credentials, 2 MB cap per
picture) and stores it next to the collected data in local storage.
Pictures travel inside `capture.json` (`profile_pics`) and
`import_capture.py` writes them to the database's
`images/<username>.png`.

The popup shows the size of the built database — total bytes in local
storage (people/lists data + profile pictures), broken down by part.

Tests (no dependencies): `node --test "extension/tests/*.test.js"`.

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

### Bluesky / Mastodon API scan

1. Click the extension icon, choose the service, enter usernames and
   press **Start scan**. The scan continues in the background if the
   popup closes; reopen it to see progress or press **Stop scan**.
2. Every finished list is saved immediately.

### Facebook / Instagram / X / TikTok passive capture

1. Log in to the service in Firefox as yourself.
2. Open someone's friends / followers / following list and **scroll it to
   the very end**. The popup shows progress per list
   (`complete` / `partial`, captured vs. expected count when known).
3. Repeat for other profiles — the graph grows from what you actually visit.

### Export and import

1. Click the extension icon → **Export capture.json**. The export opens in
   a tab (a download started from the popup dies with the popup) and saves
   `capture.json`.
2. Import it into a project database:

   ```sh
   python3 import_capture.py capture.json --database mygraph
   python3 database.py mygraph --generate   # Obsidian graph, as before
   ```

   A capture with several services is split into `mygraph-bluesky`,
   `mygraph-mastodon`, `mygraph-facebook`, and so on (project databases
   are per-service), or use `--service bluesky` to import one service into
   exactly the named database. See `python3 import_capture.py --help`
   (`--no-profile-pictures` skips profile pictures).

A list is `complete` only if it was downloaded through an API to the
last page, or seen from its first page to a page with no next page in one
uninterrupted scroll. Partial lists only ever *add*
connections on import; complete lists replace the previous list, so removed
connections disappear.

## Privacy / data minimisation

- Bluesky/Mastodon API requests are sent only after you press **Start
  scan**, to the public Bluesky API or the Mastodon server you selected.
  No account, token or API key is used.
- Only a whitelist of list/profile endpoints on `facebook.com`,
  `instagram.com`, `x.com`/`twitter.com`, `tiktok.com` is observed
  passively; every other request is left completely untouched.
- Response bytes are passed to the page unchanged; the extension parses a
  copy and **discards the raw payload immediately**. Tokens, cookies and
  headers are never read or stored. Exported `source_url_pattern` values
  contain no query strings.
- Collected people/lists live only in the extension's local storage
  (`browser.storage.local`) until you export or clear them. Apart from
  API scans you start, the only requests the extension sends itself are
  profile-picture downloads from their CDNs (no credentials; disable with
  **Save profile pictures**). Collection can be paused per service.

## Honest limitations

- **Terms of service:** passivity does not make this compliant with Meta's
  or X's terms, which restrict automated *collection* of data outside their
  official APIs regardless of who clicks. The practical difference is that
  the extension generates zero traffic beyond your own browsing — but the
  decision and the account risk are yours. Bluesky/Mastodon scans use
  their public APIs, so keep depth, maximum people and request delay
  reasonable.
- **Coverage is what you visit.** Lists you never open are not in the
  graph, and other people's privacy settings decide what you can see.
  Partial lists are labelled partial; do not read them as complete.
- **First page / SSR:** some platforms embed the first chunk of a list in
  the initial HTML instead of fetching it as JSON. Facebook and TikTok
  lists get a semantic-DOM fallback for that chunk (visible profile links
  inside the list section/dialog, no CSS-class selectors, always
  `partial`). On other services a server-rendered first page that is
  never refetched can still be missed, leaving the list `partial` — the
  safe failure mode.
- **TikTok pagination** is read from the list API's `hasMore` field when
  present; shapes without it fall back to a page-size heuristic. If
  TikTok changes its web API, unknown shapes are counted in the popup
  diagnostics like everywhere else.
- **Payload shapes change.** Parsers are tolerant (they search for
  user-shaped objects instead of following rigid paths) and unknown shapes
  are counted in the popup diagnostics instead of being stored, but a
  platform redesign of its internal API can still break a parser until it
  is updated. Facebook's GraphQL shapes in particular vary by surface.
- X lists typically need one scroll past the last person (an empty final
  page) before the list counts as complete.
