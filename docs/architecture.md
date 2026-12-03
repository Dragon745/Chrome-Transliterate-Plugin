# Architecture

A personal Chrome extension (Manifest V3) that transliterates **Urdu (native script) → Roman
Urdu** on pages the user reads, backed by a self-growing dictionary and a Gemini fallback on
Vertex AI. See `PLAN.md` for the full plan and rationale; this document tracks the implemented
system.

## Components

- **Service worker (`src/background.js`)** — the privileged core. Owns the GCP access token;
  orchestrates dictionary sync, the Collection queue, batch jobs, the Instant (online) path,
  job polling + dictionary growth, and desktop notifications. Message-driven.
- **Content script (`src/content.js`)** — click-triggered only (no auto-run, no observer). On a
  `SCAN_PAGE` message it wraps each Urdu word in a `<span class="tl">` holding the original text
  (`data-word`) and, when known, the Roman (`data-roman`); unknown words are queued. A per-word
  **Show Roman** toggle (`romanMode`) decides whether each span displays its Roman (replacing the
  original) or the original; while Roman is shown, the transliterated blocks are flipped to
  left-to-right (`translit-ltr`) so lines read naturally. Answers `COLLECT_MISSES` for Instant;
  fills tagged words when the dictionary grows.
- **Popup** — the three actions (Transliterate Now / Instant Request / Batch Request), plus
  Sync, Test auth, dictionary + Collection counts. **Options** — read-only GCP target.
- **`src/lib/auth.js`** — pure auth logic (no `chrome.*`): SA key → RS256 JWT → OAuth2 token.
- **`src/lib/translit.js`** — pure transliteration core: tiers 1 & 2 + Urdu-aware tokenizer.
- **`src/lib/batch.js`** — prompt/schema, JSONL builder, GCS upload, Vertex batch submit/get,
  output correlation, and `transliterateOnline()` (one synchronous `generateContent` call for the
  Instant path). Portable (token passed in).
- **`src/lib/constants.js`** — fixed GCP target (project, region, model, bucket, dict path).

## Authentication (implemented, Phase 1)

The extension authenticates to GCP as a dedicated **service account**, not the user:

```
config/sa-key.json  (gitignored, in the bundle)
      │
      ▼  background.js: fetch(chrome.runtime.getURL("config/sa-key.json"))
service-account JSON
      │
      ▼  auth.js: build JWT { iss, scope=cloud-platform, aud=token_uri, iat, exp }
      │           sign RS256 via WebCrypto (crypto.subtle)
signed JWT (assertion)
      │
      ▼  POST token_uri  grant_type=jwt-bearer
access token (~1h)  ──►  cached in memory + chrome.storage.session (never on disk)
```

Tokens are refreshed ~60s before expiry. The access token authorizes both Vertex AI Batch
Prediction and Cloud Storage calls in later phases.

**Security model:** personal tool, loaded unpacked. The key lives only on the user's machine and
is gitignored. Never publish to the Chrome Web Store (that would ship the key). `aiplatform.user`
is project-level (Vertex has no per-resource scoping); `storage.objectAdmin` is scoped to the one
bucket.

## Dictionary sync + core (implemented, Phase 2)

- **Sync:** `background.js` downloads `gs://<bucket>/dictionary/urdu_roman_dict.json` (GCS media
  download, bearer token) into `chrome.storage.local` under `dictionary` + `dictMeta`. Runs on
  `onInstalled`/`onStartup` and on demand (`SYNC_DICT`). The popup shows the entry count.
- **Core (`lib/translit.js`):** `transliterateText(text, dict)` tokenizes losslessly, applies
  tier 1 (dictionary hit) and tier 2 (ASCII passthrough), returns `pieces` (with `kind` ∈
  sep|empty|ascii|hit|miss) plus the unique `missing` Urdu words to queue for the fallback.
  Matching is exact-string, per the mechanism doc.

## Data flow

Nothing happens until the user clicks. All three actions are popup buttons.

1. **Transliterate Now (free, local):** the popup sends `SCAN_PAGE` to the active tab. The content
   script wraps each Urdu word in a `<span class="tl">` (original + Roman-when-known) and sends the
   unknown ones (with context) to the background **Collection** queue in `chrome.storage.local`. The
   **Show Roman** toggle then decides whether known words display their Roman (replacing the Urdu
   inline) or the original. No API call, no money. The Collection accumulates across pages/sessions.

Unknown words are then resolved by one of **two user-chosen mechanisms**:

2a. **Batch Request (cheaper, async):** when the user presses **Batch Request** (`FLUSH_NOW`), the
   background writes a JSONL to `gs://<bucket>/translit/batch/input/`, submits a Vertex Batch
   Prediction job (Gemini 3.1 Flash-Lite, one word + context per line, `{"r":...}` schema), and
   records it under `jobs`. Output correlates back to each word via the `«word»` marker in the
   echoed request. `pollJobs` (install/startup, a 5-min `alarms` timer, popup open, or `POLL_JOBS`)
   later reads the succeeded job's output and grows the dictionary.

2b. **Instant Request (full price, synchronous):** the popup first scans the page (`SCAN_PAGE`),
   then sends `INSTANT_NOW` with the active tab id. The background asks that tab for its current
   misses (`COLLECT_MISSES`), resolves them **online** via `transliterateOnline()` with bounded
   concurrency (6 parallel `generateContent` calls, no batch job), grows the dictionary, and prunes
   those words from the Collection (so they are never also paid for in a batch). Used when the page
   needs to be readable immediately.

3. **Grow + render + notify:** both mechanisms funnel into `growDictionary` — merge
   `{native: roman}` into the dictionary (merge-on-write), write it back to GCS, and refresh the
   local cache; a desktop notification reports how many new words landed. Content scripts fill
   already-tagged unknown words in place (`fillMisses`) when the dictionary changes — no reload.

## Model location

Gemini 3.1 Flash-Lite is served on Vertex's **global** endpoint (`aiplatform.googleapis.com`, no
region prefix), not a regional one — regional calls (`us-central1`, `us-east1`) return 404 / "not
enabled". So `REGION = "global"` and `aiplatformHost()` omits the region prefix for global. No
Model Garden enablement step was needed. The GCS bucket stays `us-central1`; GCS access is not
region-bound. Verified with a live online `generateContent` call returning `{"r":"mohabbat"}`.

## Target (fixed)

| Setting | Value |
|---|---|
| Project | `twenty4seven-495610` |
| Region (Vertex) | `global` (Gemini 3.1 is served on the global endpoint) |
| Model | `gemini-3.1-flash-lite` |
| Bucket | `video-to-shorts-twenty4seven-usc1` |
| Dictionary | `dictionary/urdu_roman_dict.json` (7,418 entries at Phase 0) |
