# Urdu → Roman Urdu Transliterator

A Chrome extension (Manifest V3) that rewrites **Urdu (Nastaʿlīq script) into colloquial,
texting-style Roman Urdu** directly on the web pages you read — backed by a self-growing
dictionary and a Gemini fallback on Google Cloud Vertex AI.

![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)
![Vertex AI](https://img.shields.io/badge/Google%20Cloud-Vertex%20AI-4285F4?logo=googlecloud&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-ES%20Modules-F7DF1E?logo=javascript&logoColor=black)
![No build step](https://img.shields.io/badge/build-none-brightgreen)

---

## What it does

Plenty of people speak Urdu fluently but read the Latin alphabet faster than the native script.
This extension closes that gap **in place**: on a page of Urdu, known words are swapped to Roman
inline, unknown words are resolved on demand, and every word the tool learns is cached so the next
page is faster and cheaper. A one-click toggle flips between Roman and the original text.

The transliteration pipeline is **cheapest-first**:

1. **Dictionary lookup** — a cached `{ "اردو": "urdu", … }` map. Instant, offline, free, deterministic.
2. **ASCII passthrough** — English / code-switched tokens are left untouched.
3. **LLM fallback** — words not in the dictionary go to **Gemini 3.1 Flash-Lite on Vertex AI**, and
   the answers are merged back into the dictionary — a **self-growing cache**.

## Highlights

- **Self-growing, shared vocabulary.** Results are merged back (merge-on-write) into a single
  source-of-truth dictionary in Cloud Storage, so the vocabulary compounds across sessions and
  devices instead of being relearned each time.
- **Two resolution modes, under your control.**
  - **Batch** — unknown words collected across many pages are sent as one asynchronous
    *Vertex Batch Prediction* job (~50% cheaper); results arrive in the background and a
    notification fires when the dictionary grows.
  - **Instant** — resolves the current page's unknown words synchronously via `generateContent`,
    with bounded (6-way) concurrency, when you want the page readable immediately.
- **Inline replace with an instant toggle.** Known words are swapped in place; one click restores
  the original Urdu. Transliterated blocks are flipped to left-to-right so Roman reads naturally on
  an otherwise right-to-left page.
- **Keyless, backend-less auth.** A service-account key is exchanged for a short-lived access token
  **entirely in the browser** — an RS256 JWT signed with the WebCrypto API, traded for an OAuth2
  token — then Vertex AI and Cloud Storage are called directly. No proxy server to run or secure.
- **Deliberately explicit.** Nothing runs on page load; transliteration, batch submission, and
  dictionary sync are all user-triggered from the popup, so you control exactly what is sent and
  when money is spent.
- **Dependency-free.** Pure ES modules, no framework and no build step; the transliteration core
  and the auth layer are environment-agnostic and unit-tested under Node.

## How it works

```
┌─────────────┐   SA key → RS256 JWT (WebCrypto) → OAuth2 token
│  Service    │ ───────────────────────────────────────────────► Vertex AI  (Gemini batch + online)
│  worker     │                                                    Cloud Storage (dictionary + I/O)
└─────┬───────┘
      │ messages (scan / instant / batch / sync)
┌─────┴───────┐        ┌───────────────┐
│  Popup UI   │        │ Content script│  wraps each Urdu word, renders Roman or original,
│  (controls) │        │ (click-only)  │  collects unknown words, fills them in when learned
└─────────────┘        └───────────────┘
```

- The **service worker** owns the access token and orchestrates dictionary sync, the collection
  queue, batch jobs, the instant path, job polling + dictionary growth, and notifications.
- The **content script** is purely click-driven. On request it wraps each Urdu word in a span
  carrying its original text and (when known) its Roman, so toggling between the two is just a
  re-render — no re-scan.
- Batch output is correlated back to each source word via a marker embedded in the request, since
  batch results arrive unordered.

See [`docs/architecture.md`](docs/architecture.md) for the full design and
[`docs/file-structure.md`](docs/file-structure.md) for the file map.

## Tech stack

| Area | Choice |
|---|---|
| Platform | Chrome Extension, **Manifest V3** (service worker, content scripts, `chrome.storage`, `chrome.alarms`, `chrome.notifications`) |
| Language | Modern JavaScript (ES modules), no framework, no bundler |
| Auth | Service-account key → RS256 JWT via **WebCrypto** → OAuth2 access token |
| AI | **Google Cloud Vertex AI** — Gemini 3.1 Flash-Lite (Batch Prediction + `generateContent`) |
| Storage | **Google Cloud Storage** (shared dictionary + batch I/O), `chrome.storage.local` cache |
| Testing | Pure, `chrome.*`-free core and auth modules exercised under Node 20 |

## Getting started

> This runs as a personal, unpacked extension against your own Google Cloud project.

**Prerequisites**

- A Google Cloud project with the **Vertex AI API** enabled.
- A Cloud Storage bucket holding a dictionary at `dictionary/urdu_roman_dict.json`
  (a flat `{ native: roman }` JSON object; an empty `{}` is a fine starting point).
- A service account with `roles/aiplatform.user` and `roles/storage.objectAdmin` (scoped to that
  bucket), and a JSON key for it.

**Install**

1. Put the service-account key at `config/sa-key.json` (gitignored — it never enters the repo).
2. Set your project / bucket / model in [`src/lib/constants.js`](src/lib/constants.js).
3. Open `chrome://extensions`, enable **Developer mode**, and **Load unpacked** → this folder.
4. Open the popup → **Test auth** → **Sync now** to pull the dictionary.
5. On any Urdu page: **Transliterate Now** (free, local), then **Instant Request** or
   **Batch Request** for unknown words. Toggle **Show Roman** to switch between Roman and the
   original text.

## Security

- The service-account key lives only on your machine, loaded at runtime from a **gitignored** path;
  `.gitignore` excludes `*-key.json`, `sa-key*.json`, `credentials*.json`, `.env`, and similar.
- The service account is **least-privilege** — Vertex user plus object-admin on a single bucket.
- Keep it **unpacked / personal**. Publishing to the Chrome Web Store would ship the key to users,
  so this is intentionally not a store extension.

## Project structure

```
manifest.json            MV3 manifest (entry points, permissions)
src/
  background.js          Service worker: auth, collection, batch, instant, poll + grow, notify
  content.js             Content script: click-triggered wrap/replace + toggle (no auto-run)
  popup.{html,js}        Controls: Show Roman toggle, Transliterate / Instant / Batch, Sync
  options.{html,js}      Read-only GCP target
  lib/
    auth.js              SA key → JWT → OAuth2 token (WebCrypto; Node-testable)
    translit.js          Dictionary + ASCII tiers, Urdu-aware tokenizer (pure; Node-testable)
    batch.js             Prompt/schema, JSONL, GCS, Vertex batch REST + online transliterate
    constants.js         Fixed GCP target
docs/                    Architecture & file-structure references
CHANGELOG.md             Keep a Changelog history
```

## Status

Core functionality is complete and verified end-to-end against live Vertex AI and Cloud Storage —
auth, dictionary sync, both resolution modes, dictionary growth, and the in-page rendering. It is
built and maintained as a personal reading tool.
