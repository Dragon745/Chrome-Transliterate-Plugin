# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `PLAN.md` — full project plan (mechanism, architecture, phased build order, decisions).
- `.gitignore` — excludes credential files (keys, `.env`, `credentials*.json`) from the public repo.
- GCP IAM: service account `translit-extension@twenty4seven-495610.iam.gserviceaccount.com`
  with `roles/aiplatform.user` (project) and `roles/storage.objectAdmin` scoped to bucket
  `video-to-shorts-twenty4seven-usc1`. Key stored at `config/sa-key.json` (gitignored).
- Phase 1 — MV3 extension skeleton:
  - `manifest.json` (Manifest V3; storage permission; googleapis host permissions).
  - `src/background.js` — service worker that owns the GCP auth token.
  - `src/lib/auth.js` — service-account key → RS256 JWT → OAuth2 access token (WebCrypto + fetch,
    environment-agnostic so it is unit-testable in Node).
  - `src/lib/constants.js` — shared GCP/target constants.
  - `src/content.js` — inert content-script skeleton.
  - `src/popup.{html,js}` — enable toggle + "Test auth" button (verifies the SA-key→token path).
  - `src/options.{html,js}` — batch flush threshold + fixed GCP target display.
- `docs/file-structure.md`, `docs/architecture.md` — living documentation.
- Phase 2 (partial) — dictionary + transliteration core:
  - `src/lib/translit.js` — tiers 1 & 2 (dictionary lookup + ASCII passthrough), Urdu-aware
    tokenizer, lossless `transliterateText` returning pieces + unique `missing` words.
  - `src/background.js` — dictionary sync from GCS into `chrome.storage.local`, auto-sync on
    install/startup, `SYNC_DICT` / `DICT_META` messages.
  - `src/popup.*` — "Sync" button + live word count.
  - `manifest.json` — added `unlimitedStorage` (dictionary grows over time).
  - `src/content.js` — on-page **ruby annotation**: known Urdu words wrapped as
    `<ruby>word<rt>roman</rt></ruby>` (Roman shown above); unknown Urdu words tagged
    `.translit-miss[data-word]` for the Phase 3/4 fallback; a MutationObserver handles
    dynamically added content; gated by the enable toggle.
  - `manifest.json` — `web_accessible_resources` exposes `src/lib/translit.js` so the content
    script can dynamically import the core.
- Phase 3 — batch submission:
  - `src/lib/batch.js` — transliteration prompt + `{"r":...}` response schema, JSONL builder
    (one word + context per request), GCS upload, Vertex `batchPredictionJobs` submit/get, and
    output parsing/correlation (recovers the `«word»` from each echoed request).
  - `src/background.js` — pending-word queue in `chrome.storage.local`, auto-flush at the
    configurable threshold, and `QUEUE_MISSING` / `FLUSH_NOW` / `QUEUE_META` messages. A flush
    builds the JSONL, uploads it, submits the job, and records it under `jobs`.
  - `src/content.js` — collects unknown Urdu words with local context and sends them to the
    queue (debounced).
  - `src/popup.*` — pending/job counts + a "Process" button to submit a batch now.
- Phase 4 — poll & grow:
  - `src/lib/batch.js` — `gcsList`, `gcsDownloadText`, `gcsDownloadJson`, `readBatchResults`
    (read a job's output `.jsonl` → `{word: roman}`, correlating via the echoed request).
  - `src/background.js` — `pollJobs` + `growDictionary`: poll recorded jobs; on success merge
    results into the dictionary (merge-on-write), write it back to GCS, refresh the cache. Polls on
    install/startup, on an `alarms` timer (5 min), and on `POLL_JOBS`.
  - `src/content.js` — fills previously-unknown words in place (ruby) when the dictionary grows.
  - `src/popup.js` — polls jobs on open. `manifest.json` — added `alarms`.
- Click-triggered transliteration with three popup actions (no auto-run on page load):
  - **Transliterate Now** — `src/content.js` `SCAN_PAGE`: wrap each Urdu word in a
    `<span class="tl">` (carrying its original text + Roman when known), tag unknown words, and
    add them to the Collection (batch queue). Free, local only.
  - **Instant Request** — `src/lib/batch.js` `transliterateOnline()` (one `generateContent`
    call per word, same prompt/schema as batch) + `src/background.js` `resolveInstant()`:
    resolves this page's unknown words online with bounded concurrency (6 parallel calls),
    grows the dictionary, and prunes those words from the batch queue. `INSTANT_NOW` /
    `instantForTab()` / `COLLECT_MISSES`. `manifest.json` — added `activeTab`.
  - **Batch Request** — submits everything collected across pages as one Vertex batch job
    (`FLUSH_NOW`); async, ~50% cheaper.
- Desktop notification when new Roman words land in the dictionary (batch completion or
  instant), via `chrome.notifications` — `manifest.json` added `notifications`.
- **Show Roman (replace text)** popup toggle (`romanMode`, persisted, default on): ON replaces
  each known Urdu word with its Roman inline; OFF restores the original text. Flips instantly via
  `storage.onChanged` → `applyMode()` (and a direct `SET_MODE` message to the active tab) with no
  re-scan.
- Left-to-right reading for transliterated text: while Roman is shown, the block elements that
  were transliterated get a `translit-ltr` class (`direction: ltr; text-align: left`), so lines
  read left-to-right instead of following the page's RTL. Scoped to only the blocks we touched
  and removed cleanly when the toggle is off (`src/content.js` `blockHost()` / `ltrHosts`).

### Changed

- Rendering switched from **ruby annotations** (Roman above the Urdu) to an **inline replace**
  governed by the Show Roman toggle: known words are swapped for their Roman in place; unknown
  words stay as the original with a dotted underline until resolved.
- Transliteration is now 100% user-driven. The content script no longer runs on page load and
  no longer uses a live `MutationObserver`; the page is scanned only when the user clicks
  **Transliterate Now** (or **Instant Request**). Removed the "Enable on pages" toggle.
- Batch submission is fully manual: the Collection accumulates across pages/sessions and is sent
  only on **Batch Request**. Removed the threshold auto-flush and the options page's
  flush-threshold setting. Popup redesigned to the three buttons above.

### Fixed

- Show Roman toggle not reverting to the original text: the page only swapped on the
  `romanMode` `storage.onChanged` event, which a content script already running before the last
  extension reload can miss. The popup now also sends a direct `SET_MODE` message to the active
  tab (`src/content.js` handles it), so the toggle applies immediately and reliably both ways.
- Page hang / "very heavy" extension: the live `MutationObserver` re-processed the
  `.translit-miss` spans the content script itself inserted, re-wrapping each unknown word
  endlessly and pegging the page's main thread (which also made Instant hang, since the frozen
  page couldn't answer `COLLECT_MISSES`). Removed the auto-observer entirely (transliteration is
  now click-only) and hardened `shouldSkip()` to treat `.translit-miss` as already-handled.
- Batch output correlation: the prompt's literal marker text matched before the real target word;
  the instruction no longer uses guillemets and `wordFromRequest` anchors on `Marked word: «…»`.
- Region: Gemini 3.1 Flash-Lite is served on Vertex's **global** endpoint, not `us-central1`
  (regional calls returned 404 / "not enabled"). `REGION` is now `global` and `aiplatformHost()`
  omits the region prefix for global. No Model Garden enablement step was needed.

### Verified

- Auth plumbing end-to-end: `src/lib/auth.js` mints a valid access token and reads the dictionary
  object from GCS (HTTP 200), using the real service-account key, run under Node 20.
- Transliteration core: tiers 1 & 2, tokenizer, and lossless reconstruction asserted against the
  real 7,418-entry dictionary under Node 20 (all checks pass).
- Batch submission path: built JSONL → uploaded to GCS → submitted a real Vertex batch job
  (`JOB_STATE_PENDING`) and read it back via GET, under Node 20 with the real SA key.
- Output parsing (`parseOutputLine`): recovers the source word + `r` from a synthetic result line
  shaped per the docs (Node, passes).
- Live Vertex call (global endpoint, SA auth): a `generateContent` request for one word returned
  `{"r":"mohabbat"}` — confirms the model, prompt and `responseSchema` end-to-end. (Vertex AI, not
  AI Studio: `aiplatform.googleapis.com`, `Authorization: Bearer`.)
- Batch pipeline end-to-end: JSONL → GCS → Vertex batch job (global) reached `JOB_STATE_SUCCEEDED`
  (successfulCount 2); `readBatchResults` parsed the output to `{پاکستان: Pakistan, محبت: mohabbat}`.
  Confirms submission, schema output, and the output-read + correlation + grow path.
- Instant online path: `transliterateOnline()` resolved 3 words concurrently against the global
  endpoint (SA auth) → `{محبت: mohabbat, دوستی: dosti, خوبصورت: khoobsurat}` (Node 20). Confirms the
  no-batch synchronous path the popup's "Transliterate now" uses.

### Blocked / not yet verified

- In-browser behavior (content-script ruby rendering, sync/queue/poll through the extension,
  popup) is syntactically sound but not yet exercised in a real Chrome.
