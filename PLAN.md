# Chrome Transliterate Plugin — Plan

> Status: **implemented.** This document captures the original mechanism, architecture, and
> decisions that shaped the build; every open decision below has since been resolved (see the
> ✅ notes). For the current system see [`docs/architecture.md`](docs/architecture.md); for the
> build history see [`CHANGELOG.md`](CHANGELOG.md).

## 1. What it does

A Chrome extension that transliterates **Urdu (native script) → colloquial, texting-style
Roman Urdu** on pages you read, reusing and growing the self-filling dictionary from the earlier
video-to-shorts project. (Decided: reading direction, native → Roman.)

Carried over from `transliterate_mechanism.md` (3-tier, cheapest-first):

1. **Dictionary lookup** — a cached `{ "اردو": "urdu", ... }` JSON map. Instant, free, deterministic.
2. **Pure-ASCII passthrough** — tokens that are all ASCII (English / code-switching) kept as-is.
3. **API fallback** — Urdu words *not* in the dictionary are sent to Gemini **via GCP Batch
   Prediction**; answers are written back into the dictionary → **self-growing cache**.

## 2. Model & cost (decided)

- **Model:** Gemini **3.1 Flash-Lite** on Vertex AI — cheapest callable Gemini on GCP today
  (~$0.25 / $1M input, $1.50 / $1M output).
- **Batching = GCP Batch Prediction** (decided, **verified 2026-12-03**). Each unknown word is
  still its *own* request (one word + context per JSONL line), bundled into one async job — so
  per-word quality is preserved (not cramming many words into a single prompt). **50% cheaper**
  than online. Gemini 3.1 Flash-Lite batch inference is **GA on Vertex AI (since May 7, 2026)**.
  Caveat: batch is excluded from any SLA (fine for a personal tool).
- Output prompt returns **only** the romanization (output tokens cost 6× input).

## 3. Async batch flow (decided)

> **As built:** this async batch flow is one of **two** user-chosen resolution modes. The other is
> **Instant** — the current page's unknown words are resolved synchronously via `generateContent`
> (6-way concurrency, no batch job) for immediate reading. Both grow the same dictionary. All
> actions are user-triggered from the popup; nothing runs on page load.

Unknown words collected for **batch** are queued (across as many pages as you like), a batch job
runs async when you submit it, and results are merged on a later poll. UX consequence: a batched
word's first appearance shows native script; it becomes Roman once the job it was queued in
completes (minutes later) — whereas Instant fills the current page right away.

```
Startup ─► auth ─► pull master dictionary.json from GCS ─► local cache
Reading ─► tokenize Urdu ─► tier1 dict + tier2 ASCII ─► known = show Roman
                                                     └─ unknown = queue
Queue flush (N words or cadence):
   write input JSONL to GCS ─► submit Vertex Batch Prediction job ─► store job-id + pending words
Later open / periodic check:
   poll job status ─► done? read output JSONL ─► merge {native:roman} into master dict
                   ─► write updated dictionary.json back to GCS ─► refresh local cache
```

## 4. Architecture (decided: personal tool, direct-from-extension, service-account key)

The extension authenticates with a **service-account key (JSON)**, kept in a **gitignored** local
file (never committed to the public repo). No interactive OAuth popup — "set and forget". The
extension exchanges the key for a short-lived access token **in-browser** (sign an RS256 JWT with
WebCrypto → POST to Google's OAuth2 token endpoint → `cloud-platform` access token), then calls
Vertex Batch Prediction + GCS directly. No backend proxy.

```
Extension ──(SA key → signed JWT → access token)──► Vertex Batch Prediction + GCS bucket
```

**Security model (personal tool):**
- Key lives only on your machine, loaded at runtime from a gitignored path (e.g.
  `config/sa-key.json`); `.gitignore` already excludes `*-key.json`, `sa-key*.json`,
  `credentials*.json`, `.env`, etc.
- Keep the extension **unpacked / personal** ("Load unpacked"). Do **not** publish to the Chrome
  Web Store — a published extension ships the key to users = leak. GitHub is protected by
  gitignore; the Web Store would not be.
- ⚠ IAM not yet created — see §6 Q0 (proposed SA + roles, awaiting approval).

## 5. Dictionary sync model (decided: single shared dictionary)

**Confirmed in bucket (Phase 0, 2026-12-03):**
- Path: `gs://video-to-shorts-twenty4seven-usc1/dictionary/urdu_roman_dict.json`
- Format: flat `{ native_urdu: roman }` (matches mechanism doc), all string values.
- **7,418 entries**, 169 KiB, last modified 2026-11-26. Max key 20 chars, max value 26 chars.
- 169 KiB loads into `chrome.storage.local` trivially (may add `unlimitedStorage` as it grows).

Sync:
- **Startup:** pull it, cache locally (`chrome.storage.local` / IndexedDB for large maps).
- **Lookups:** local cache first — instant, offline, free.
- **Growth:** batch-job results merged into the master dict and **persisted back to GCS**
  (merge-on-write so concurrent growth across devices/sessions doesn't clobber). Save after every
  completed job, per the mechanism doc's resumability rule.

## 6. Open decisions (need your call)

**Q0 — ✅ DONE (2026-12-03).** IAM created and verified:
- **Service account:** `translit-extension@twenty4seven-495610.iam.gserviceaccount.com`
- **Roles:** `roles/aiplatform.user` (project) + `roles/storage.objectAdmin` scoped to bucket
  `video-to-shorts-twenty4seven-usc1`.
- **Key:** `config/sa-key.json` — git-ignored (verified untracked). Key id `7d4bce9b…`.
- Verified: SA key authenticates and reads the dictionary object end-to-end.

**Q1 — ✅ RESOLVED: personal tool.** Direct-from-extension, service-account key, no proxy, no
interactive OAuth.

**Q2 — ✅ RESOLVED: fully manual.** Batch submission is 100% user-triggered — the collection
accumulates across pages/sessions and is sent only on the popup's **Batch Request** button (no
threshold or timer auto-flush), so words from several pages combine into one job. An **Instant**
mode was added for immediate, synchronous resolution of the current page.

**Q3 — ✅ RESOLVED: inline replace, toggled.** Known words are **replaced** in place by their
Roman, governed by a **Show Roman** toggle (on → Roman replaces the Urdu; off → original text).
While Roman is shown, transliterated blocks are flipped to left-to-right so Latin text reads
naturally on a right-to-left page.

## 7. Phased build order

> **All phases complete.** Phase 5 polish also added: click-only triggering, the Instant mode, the
> Show Roman replace toggle with left-to-right flipping, desktop notifications on dictionary growth,
> and a manual **Sync now** control.

- **Phase 0 — ✅ DONE.** Q1 resolved (personal tool). Auth refreshed; bucket dictionary located
  and inspected: `dictionary/urdu_roman_dict.json`, flat `{native:roman}`, 7,418 entries, 169 KiB.
- **Phase 1 — Extension skeleton.** Manifest V3, service worker, content script, popup/options.
  Auth plumbing: load gitignored SA key → WebCrypto RS256 JWT → OAuth2 token exchange → cached
  `cloud-platform` access token.
- **Phase 2 — Local dictionary + tiers 1 & 2.** Load/cache dict, ASCII passthrough, Urdu
  tokenization, DOM text handling + display mode. Fully offline, no API.
- **Phase 3 — Batch submission.** Collect misses → write JSONL to GCS (format in §9) → submit
  Vertex Batch Prediction job (Gemini 3.1 Flash-Lite, per-word + context, JSON-schema output) →
  store job id. (Confirm exact key casing against the official reference while implementing.)
- **Phase 4 — Poll + grow.** On open/periodic: poll job, read output, merge into master dict,
  write back to GCS, refresh local cache. End-to-end self-growing loop.
- **Phase 5 — Polish.** Startup sync, flush-trigger tuning, offline/error handling, settings.

## 8. Notes carried from the mechanism doc

- Structured/schema-constrained output so the model returns only the romanization.
- Stable instruction prefix first (cache-friendly), variable input last.
- Context matters: Urdu drops short vowels, so each batched word carries ±N words of context.
- Save the dictionary after every completed unit of work (resumability).

## 9. Verified Vertex Batch Prediction spec (2026-12-03)

- **Model supported:** Gemini 3.1 Flash-Lite — batch inference GA on Vertex AI since 2026-05-07.
- **Transport:** Vertex AI only (the Gemini Developer API's batch is separate) — matches our SA
  key / Vertex choice.
- **Input:** a **JSONL** file in GCS (`gs://.../input.jsonl`). One request per line; each line is a
  JSON object wrapping a `GenerateContentRequest`. One Urdu word (+context) per line:

  ```jsonl
  {"request":{"contents":[{"role":"user","parts":[{"text":"<prompt for word 1>"}]}],"generationConfig":{"responseMimeType":"application/json","responseSchema":{...}}}}
  {"request":{"contents":[{"role":"user","parts":[{"text":"<prompt for word 2>"}]}],"generationConfig":{...}}}
  ```

- **Output:** JSONL written to a GCS output prefix; each line echoes the request and adds the
  model `response`. We parse out `{"r":"<roman>"}`, map it back to its source word, merge into the
  dictionary.
- **Correlation:** since output order/line-up must be matched to input words, carry a stable id
  (either rely on line order or embed the word so we can re-key on parse). Decide the exact
  mechanism in Phase 3 against the official reference.
- **Pricing:** 50% of real-time rates; excluded from SLA (acceptable, personal tool).
- **Open implementation detail:** exact field casing (`generationConfig` vs `generation_config`,
  optional top-level `key`) to be confirmed against the official batch-prediction API reference
  when coding Phase 3 — does not affect the architecture.
