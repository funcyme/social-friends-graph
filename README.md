# About
Create a relationship graph between friends using data from social media services.

All scanning happens in the browser extension:

- **Bluesky and Mastodon** are scanned through their public APIs after you
  enter usernames and press **Start scan** in the extension popup.
- **Facebook, Instagram, X and TikTok** are collected passively: you open
  and scroll friends / followers / following lists yourself, and the
  extension records the responses the page already fetched. It does not
  click, scroll, navigate or send list requests to those sites.

Python is only used afterwards to import the exported `capture.json` into a
database and generate the Obsidian graph.

### Features
- No **API keys** are needed.
- Data can be opened in **Obsidian** to show the [graph view](https://help.obsidian.md/Plugins/Graph+view) of connections between friends.
- Bluesky and Mastodon scans support following/followers, scan depth,
  people to skip, a maximum number of people, reusing complete lists and
  custom Mastodon servers.
- Facebook / Instagram / X / TikTok capture needs no CSS calibration or
  stored cookies/sessions.
- Profile pictures can be saved with the collected data.

### Supported services
- [Bluesky](https://bsky.app) — public API scan in the extension
- [Mastodon](https://mastodon.social) — public API scan in the extension,
  including other Mastodon servers
- Facebook / Instagram / [X](https://x.com) / TikTok — passive browser
  capture in the extension

# Requirements
- Firefox 127 or newer for the extension
- [Python 3](https://python.org) for importing and generating the graph
- [Obsidian](https://obsidian.md)

# Usage
1. Load `extension/manifest.json` as a temporary add-on in Firefox:
   `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…**.
   See [extension/README.md](extension/README.md) for details.
2. Scan Bluesky/Mastodon from the extension popup, and/or browse
   Facebook/Instagram/X/TikTok lists yourself to collect them passively.
3. Export `capture.json` from the extension.
4. Import it and generate the Obsidian graph:

```bash
python3 import_capture.py capture.json --database mygraph
python3 database.py mygraph --generate
```

A capture with several services is split into per-service databases such as
`mygraph-bluesky` and `mygraph-facebook`, unless `--service` is used to
import one service into exactly the named database.
