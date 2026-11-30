# Feed for Obsidian

**Feed** is a Material 3 RSS reader plugin for Obsidian inspired by [Shelf](https://github.com/andypandy1189/shelf-obsidian), built so your subscriptions, folders, read/starred/saved states, and pinned articles sync seamlessly across desktop and mobile devices with **Obsidian Sync**.

## Features

- **Hybrid Obsidian Sync (`data.json` + IndexedDB):** Stores subscriptions, folders, per-article states (`read`, `starred`, `savedNotePath`), and pinned starred/saved articles in a compact `data.json` synced via Obsidian Sync (with deterministic IDs, deletion tombstones, per-field timestamp merging, and `onExternalSettingsChange()` live reload), while caching regular fetched article bodies locally per device in vault-scoped IndexedDB so `data.json` stays tiny and well below Obsidian Sync Standard's 5 MB file limit.
- **RSS, Atom & JSON Feeds:** Supports RSS 2.0, RSS 1.0 (RDF), Atom 1.0, and JSON Feed 1.0/1.1 with automatic feed discovery from regular website URLs — powered by Obsidian's cross-platform `requestUrl` (no CORS issues on Desktop or Mobile).
- **Material 3 UI & Mobile-Friendly Layout:** Adapts natively to your Obsidian theme with Card Grid and Compact List views, collapsible folder sidebar (slide-over drawer on mobile), dedicated **All Articles**, **Unread**, **Read**, **Starred**, and **Saved Articles** views, and a distraction-free, resizable **Reader View** with keyboard navigation (`←` / `→` / `Esc`) and one-click link sharing.
- **Save Articles to Vault:** Convert any article to clean Obsidian Markdown using a customizable template, save it to any vault folder, and stay automatically in sync if the note is renamed or deleted.
- **OPML Import & Export:** Migrate subscriptions and folder hierarchies in or out with standard OPML 2.0 files.

## Installation

### From Obsidian Community Plugins
1. Open **Settings → Community plugins → Browse**.
2. Search for **Feed**, click **Install**, and then **Enable**.

### Manual Installation
1. Download `main.js`, `manifest.json`, and `styles.css` from the latest GitHub Release.
2. Place them in `<your-vault>/.obsidian/plugins/feed/`.
3. Reload Obsidian and enable **Feed** in **Settings → Community plugins**.

## Obsidian Sync Setup

To sync your subscriptions, folders, read/starred/saved states, and starred/saved articles across devices, enable:

> **Settings → Sync → Vault configuration → Installed community plugins**

When you subscribe to a new feed on one device, your other devices automatically detect and fetch it into their local IndexedDB cache on sync.

## Development

```bash
npm install
npm run dev      # Watch & compile main.js
npm run build    # Typecheck + production bundle
npm test         # Run sync merge & feed parser unit tests
```

## License

This project is [MIT](LICENSE) licensed.
