# File structure

```
Chrome-Transliterate-Plugin/
├── manifest.json              # MV3 manifest (entry points, permissions)
├── PLAN.md                    # Project plan & decisions
├── CHANGELOG.md               # Keep a Changelog history
├── README.md
├── transliterate_mechanism.md # Ported mechanism spec from the source project
├── .gitignore                 # Excludes credentials from the public repo
├── config/
│   └── sa-key.json            # GCP service-account key — GITIGNORED, local only
├── src/
│   ├── background.js          # Service worker: auth, Collection, batch, instant, poll+grow, notify
│   ├── content.js             # Content script: SCAN_PAGE (wrap+replace) + COLLECT_MISSES (click-only)
│   ├── popup.html / popup.js  # Popup: Show Roman toggle, Transliterate Now / Instant / Batch, Sync
│   ├── options.html / options.js  # Options: GCP target (read-only; no batch settings)
│   └── lib/
│       ├── auth.js            # SA key → JWT → OAuth2 token (WebCrypto; Node-testable)
│       ├── translit.js        # Tiers 1 & 2 + tokenizer (pure; Node-testable)
│       ├── batch.js           # Prompt/schema + JSONL + GCS + Vertex batch REST + transliterateOnline
│       └── constants.js       # Shared GCP/target constants (no chrome.* — portable)
└── docs/
    ├── file-structure.md      # This file
    └── architecture.md        # System architecture & data flow
```

## Notes

- `config/sa-key.json` is **not** committed (matched by `.gitignore`). On a fresh clone it must be
  placed there manually. The extension loads it at runtime from the bundle.
- `src/lib/auth.js` and `src/lib/constants.js` avoid all browser-only globals so they can be
  imported and tested from Node (see the Phase 1 verification in `CHANGELOG.md`).
- Load the extension via `chrome://extensions` → Developer mode → **Load unpacked** → repo root.
  Do not publish to the Chrome Web Store (that would ship the key).
