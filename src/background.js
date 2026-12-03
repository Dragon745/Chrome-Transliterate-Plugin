// MV3 service worker.
//
// Phase 1 responsibility: own the GCP auth token. Load the gitignored SA key from
// the extension bundle, mint access tokens via lib/auth.js, cache them (in memory
// + chrome.storage.session so they survive worker restarts but never hit disk),
// and answer messages from the popup/content script.
//
// No transliteration or network calls to Vertex/GCS yet — that is Phase 3/4.

import { fetchAccessToken } from "./lib/auth.js";
import { SCOPES, SA_KEY_PATH, BUCKET, DICT_PATH } from "./lib/constants.js";
import {
  buildBatchJsonl,
  gcsUpload,
  submitBatchJob,
  getBatchJob,
  readBatchResults,
  transliterateOnline,
} from "./lib/batch.js";

const INSTANT_CONCURRENCY = 6; // parallel online calls per instant request

// 1x1 PNG — a valid iconUrl so chrome.notifications.create() never rejects.
const NOTIF_ICON =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** Toast when new Roman words land in the dictionary (batch completion / instant). */
function notifyWords(count, source) {
  if (!count) return;
  try {
    chrome.notifications.create({
      type: "basic",
      iconUrl: NOTIF_ICON,
      title: "Urdu Transliterator",
      message: `${count} new word${count === 1 ? "" : "s"} added to your dictionary (${source}).`,
    });
  } catch (e) {
    console.warn("[translit] notify:", e);
  }
}

const TOKEN_SKEW_MS = 60_000; // refresh a minute before expiry

let saPromise = null;
let cachedToken = null; // { accessToken, expiresAt }

/** Load the service-account key JSON from the extension bundle (once). */
function loadServiceAccount() {
  if (!saPromise) {
    saPromise = fetch(chrome.runtime.getURL(SA_KEY_PATH))
      .then((r) => {
        if (!r.ok) {
          throw new Error(
            `Could not read ${SA_KEY_PATH} (HTTP ${r.status}). ` +
              `Place your service-account key there (it is gitignored).`,
          );
        }
        return r.json();
      })
      .catch((e) => {
        saPromise = null; // allow retry after a fix
        throw e;
      });
  }
  return saPromise;
}

function tokenIsFresh(tok) {
  return tok && tok.expiresAt - TOKEN_SKEW_MS > Date.now();
}

/** Get a valid access token, minting/refreshing as needed. */
export async function getToken(force = false) {
  if (!force && tokenIsFresh(cachedToken)) return cachedToken;

  if (!force) {
    try {
      const { token } = await chrome.storage.session.get("token");
      if (tokenIsFresh(token)) {
        cachedToken = token;
        return cachedToken;
      }
    } catch {
      /* session storage may be unavailable; fall through to mint */
    }
  }

  const sa = await loadServiceAccount();
  const tok = await fetchAccessToken(sa, SCOPES);
  cachedToken = tok;
  try {
    await chrome.storage.session.set({ token: tok });
  } catch {
    /* non-fatal: we still hold it in memory */
  }
  return tok;
}

// ---- Dictionary sync (Phase 2) ----

/** Download the master dictionary object from GCS (media download). */
async function downloadDictionary(accessToken) {
  const url =
    `https://storage.googleapis.com/storage/v1/b/${BUCKET}/o/` +
    `${encodeURIComponent(DICT_PATH)}?alt=media`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Dictionary download failed: HTTP ${res.status} ${detail}`.trim());
  }
  const dict = await res.json();
  if (!dict || typeof dict !== "object" || Array.isArray(dict)) {
    throw new Error("Dictionary is not a JSON object.");
  }
  return dict;
}

/** Pull the dictionary into chrome.storage.local; returns the entry count. */
async function syncDictionary() {
  const { accessToken } = await getToken();
  const dict = await downloadDictionary(accessToken);
  const count = Object.keys(dict).length;
  await chrome.storage.local.set({
    dictionary: dict,
    dictMeta: { count, syncedAt: Date.now() },
  });
  return count;
}

// ---- Missing-word queue + batch flush (Phase 3) ----

/**
 * Merge {word, context} items into the pending batch queue. Collection only —
 * the queue accumulates across pages and sessions and is NEVER flushed
 * automatically; the user submits it explicitly (popup "Send batch" / FLUSH_NOW).
 */
async function queueMissing(items) {
  const { queue = {} } = await chrome.storage.local.get("queue");
  let added = 0;
  for (const it of items || []) {
    if (it && it.word && !(it.word in queue)) {
      queue[it.word] = it.context || it.word;
      added++;
    }
  }
  await chrome.storage.local.set({ queue });
  return { added, size: Object.keys(queue).length };
}

let flushing = false;

/** Build a JSONL batch, upload to GCS, submit a Vertex batch job, record it. */
async function flushQueue() {
  if (flushing) return { skipped: true };
  flushing = true;
  try {
    const { queue = {} } = await chrome.storage.local.get("queue");
    const words = Object.keys(queue);
    if (words.length === 0) return { count: 0 };

    const items = words.map((w) => ({ word: w, context: queue[w] }));
    const jsonl = buildBatchJsonl(items);
    const { accessToken } = await getToken();

    const ts = Date.now();
    const inputPath = `translit/batch/input/${ts}.jsonl`;
    const inputUri = `gs://${BUCKET}/${inputPath}`;
    const outputPrefix = `gs://${BUCKET}/translit/batch/output/${ts}/`;

    await gcsUpload(accessToken, inputPath, jsonl, "application/x-ndjson");
    const job = await submitBatchJob(accessToken, {
      inputUri,
      outputPrefix,
      displayName: `translit-${ts}`,
    });

    const { jobs = [] } = await chrome.storage.local.get("jobs");
    jobs.push({
      name: job.name,
      state: job.state,
      submittedAt: ts,
      words,
      inputUri,
      outputPrefix,
    });
    await chrome.storage.local.set({ jobs, queue: {} }); // clear the queue
    return { count: words.length, job: job.name, state: job.state };
  } finally {
    flushing = false;
  }
}

// ---- Poll jobs + grow dictionary (Phase 4) ----

const TERMINAL_STATES = new Set([
  "JOB_STATE_SUCCEEDED",
  "JOB_STATE_FAILED",
  "JOB_STATE_CANCELLED",
  "JOB_STATE_EXPIRED",
  "JOB_STATE_PAUSED",
]);

/** Merge batch results into the dictionary (merge-on-write) and refresh the cache. */
async function growDictionary(results) {
  const words = Object.keys(results);
  if (words.length === 0) return 0;
  const { accessToken } = await getToken();
  const latest = await downloadDictionary(accessToken); // re-read so we merge on top
  let added = 0;
  for (const w of words) {
    if (latest[w] !== results[w]) {
      latest[w] = results[w];
      added++;
    }
  }
  await gcsUpload(accessToken, DICT_PATH, JSON.stringify(latest), "application/json");
  await chrome.storage.local.set({
    dictionary: latest,
    dictMeta: { count: Object.keys(latest).length, syncedAt: Date.now() },
  });
  return added;
}

/** Poll recorded jobs; grow the dictionary from any that have succeeded. */
async function pollJobs() {
  const { jobs = [] } = await chrome.storage.local.get("jobs");
  const active = jobs.filter((j) => !j.grown);
  if (active.length === 0) return { grown: 0, active: 0 };
  const { accessToken } = await getToken();
  let grown = 0;
  let changed = false;
  for (const rec of jobs) {
    if (rec.grown) continue;
    let job;
    try {
      job = await getBatchJob(accessToken, rec.name);
    } catch (e) {
      console.warn("[translit] poll:", e);
      continue;
    }
    if (job.state !== rec.state) {
      rec.state = job.state;
      changed = true;
    }
    if (job.state === "JOB_STATE_SUCCEEDED") {
      try {
        const results = await readBatchResults(accessToken, rec.outputPrefix);
        grown += await growDictionary(results);
        rec.grown = true;
        rec.grownCount = Object.keys(results).length;
        changed = true;
      } catch (e) {
        console.warn("[translit] grow:", e);
      }
    } else if (TERMINAL_STATES.has(job.state)) {
      rec.grown = true; // terminal but not succeeded — stop polling it
      changed = true;
    }
  }
  if (changed) await chrome.storage.local.set({ jobs });
  if (grown > 0) notifyWords(grown, "batch");
  return { grown, active: active.length };
}

// ---- Instant (synchronous, no batch) ----

/**
 * Resolve a list of {word, context} online, right now, with bounded concurrency.
 * Words already in the local dictionary are skipped (no redundant API cost).
 * Results grow the shared dictionary and are pruned from the pending batch queue
 * so the same word is never also paid for in a batch.
 */
async function resolveInstant(items) {
  const { dictionary = {} } = await chrome.storage.local.get("dictionary");
  const seen = new Set();
  const list = [];
  for (const it of items || []) {
    const word = it && it.word;
    if (!word || seen.has(word) || word in dictionary) continue;
    seen.add(word);
    list.push({ word, context: it.context || word });
  }
  if (list.length === 0) return { resolved: 0, failed: 0, added: 0, skipped: true };

  const { accessToken } = await getToken();
  const results = {};
  let failed = 0;
  let idx = 0;
  async function worker() {
    while (idx < list.length) {
      const it = list[idx++];
      try {
        const roman = await transliterateOnline(accessToken, it.word, it.context);
        if (roman) results[it.word] = roman;
        else failed++;
      } catch (e) {
        failed++;
        console.warn("[translit] instant:", e);
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(INSTANT_CONCURRENCY, list.length) }, worker),
  );

  const added = await growDictionary(results); // local + GCS master, refreshes cache

  const resolvedWords = Object.keys(results);
  if (resolvedWords.length) {
    const { queue = {} } = await chrome.storage.local.get("queue");
    let pruned = false;
    for (const w of resolvedWords) {
      if (w in queue) {
        delete queue[w];
        pruned = true;
      }
    }
    if (pruned) await chrome.storage.local.set({ queue });
  }
  if (added > 0) notifyWords(added, "instant");
  return { resolved: resolvedWords.length, failed, added };
}

/** Ask the given tab's content script for its current page misses, then resolve them now. */
async function instantForTab(tabId) {
  let items;
  try {
    items = await chrome.tabs.sendMessage(tabId, { type: "COLLECT_MISSES" });
  } catch {
    throw new Error("No transliterator on this page — enable it and reload, then try again.");
  }
  return resolveInstant(Array.isArray(items) ? items : []);
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "AUTH_TEST") {
    // Verify the full SA-key -> token path. Never return the token itself.
    getToken(true)
      .then((tok) =>
        sendResponse({
          ok: true,
          expiresInSec: Math.max(0, Math.round((tok.expiresAt - Date.now()) / 1000)),
        }),
      )
      .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true; // async response
  }

  if (msg.type === "GET_TOKEN") {
    // Internal use (later phases). Returns the token for authorized callers.
    getToken()
      .then((tok) => sendResponse({ ok: true, token: tok.accessToken, expiresAt: tok.expiresAt }))
      .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }

  if (msg.type === "SYNC_DICT") {
    syncDictionary()
      .then((count) => sendResponse({ ok: true, count }))
      .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }

  if (msg.type === "DICT_META") {
    chrome.storage.local
      .get("dictMeta")
      .then(({ dictMeta }) => sendResponse({ ok: true, meta: dictMeta || null }))
      .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }

  if (msg.type === "QUEUE_MISSING") {
    queueMissing(Array.isArray(msg.items) ? msg.items : [])
      .then((r) => sendResponse({ ok: true, ...r }))
      .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }

  if (msg.type === "FLUSH_NOW") {
    flushQueue()
      .then((r) => sendResponse({ ok: true, ...r }))
      .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }

  if (msg.type === "QUEUE_META") {
    chrome.storage.local
      .get(["queue", "jobs"])
      .then(({ queue = {}, jobs = [] }) =>
        sendResponse({ ok: true, pending: Object.keys(queue).length, jobs: jobs.length }),
      )
      .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }

  if (msg.type === "INSTANT_NOW") {
    instantForTab(msg.tabId)
      .then((r) => sendResponse({ ok: true, ...r }))
      .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }

  if (msg.type === "POLL_JOBS") {
    pollJobs()
      .then((r) => sendResponse({ ok: true, ...r }))
      .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }
});

// Best-effort: sync the dictionary + poll jobs on install/startup, and poll
// periodically so finished jobs grow the dictionary even without opening the popup.
function bootstrap() {
  syncDictionary().catch((e) => console.warn("[translit] dict sync:", e));
  pollJobs().catch((e) => console.warn("[translit] poll jobs:", e));
}
chrome.runtime.onInstalled.addListener(() => {
  bootstrap();
  chrome.alarms.create("pollJobs", { periodInMinutes: 5 });
});
chrome.runtime.onStartup.addListener(() => {
  bootstrap();
  chrome.alarms.create("pollJobs", { periodInMinutes: 5 });
});
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "pollJobs") pollJobs().catch((e) => console.warn("[translit] alarm poll:", e));
});
