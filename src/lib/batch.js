// Vertex AI Batch Prediction helpers + the transliteration prompt/schema.
//
// Portable (no chrome.*): all network calls take an access token argument, so
// this runs in both the MV3 service worker and Node tests.
//
// Design (from transliterate_mechanism.md + verified Vertex batch docs):
//   - ONE Urdu word per request line (preserves per-word quality), with a context
//     line so the model can resolve dropped short vowels.
//   - Output is schema-constrained to {"r":"<roman>"}.
//   - Batch output order is NOT guaranteed and there is no per-line id field, so
//     the target word is embedded as «word» in the prompt and recovered from the
//     echoed request to correlate each response back to its word.

import { PROJECT_ID, REGION, MODEL, BUCKET } from "./constants.js";

export const TRANSLIT_SYSTEM =
  'You are a transliteration API. Output raw valid JSON only, exactly of the form {"r":"<roman urdu>"}.';

export function buildPrompt(line, word) {
  return (
    "Transliterate ONE Urdu word into colloquial, texting-style Roman Urdu. Use the " +
    "line only for context (correct vowels / pronunciation); transliterate ONLY the " +
    "marked word, not the whole line. Return just that one word.\n\n" +
    `Line: ${line}\n` +
    `Marked word: «${word}»`
  );
}

// Gemini responseSchema (OpenAPI subset; REST uses UPPERCASE type names).
export const TRANSLIT_SCHEMA = {
  type: "OBJECT",
  properties: { r: { type: "STRING" } },
  required: ["r"],
};

/** Build one batch-input request object for {word, context}. */
export function buildRequestLine({ word, context }) {
  const line = (context || word).replace(/\s+/g, " ").trim();
  const text = `${TRANSLIT_SYSTEM}\n\n${buildPrompt(line, word)}`;
  return {
    request: {
      contents: [{ role: "user", parts: [{ text }] }],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 40,
        responseMimeType: "application/json",
        responseSchema: TRANSLIT_SCHEMA,
      },
    },
  };
}

/** items: [{word, context}] -> JSONL string (one request per line). */
export function buildBatchJsonl(items) {
  return items.map((it) => JSON.stringify(buildRequestLine(it))).join("\n") + "\n";
}

/** Recover the «marked word» from an echoed request (output correlation). */
export function wordFromRequest(request) {
  try {
    const text = (request?.contents?.[0]?.parts || []).map((p) => p.text || "").join("");
    const m = text.match(/Marked word:\s*«([^»]+)»/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/** Parse one output JSONL line -> {word, roman, ok}. */
export function parseOutputLine(obj) {
  const word = wordFromRequest(obj?.request || {});
  let roman = null;
  try {
    const text = (obj?.response?.candidates?.[0]?.content?.parts || [])
      .map((p) => p.text || "")
      .join("");
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.r === "string") roman = parsed.r.trim();
  } catch {
    /* leave roman null */
  }
  return { word, roman, ok: Boolean(word && roman) };
}

// ---- GCS + Vertex REST (require an access token) ----

export async function gcsUpload(token, objectPath, body, contentType = "application/json") {
  const url =
    `https://storage.googleapis.com/upload/storage/v1/b/${BUCKET}/o` +
    `?uploadType=media&name=${encodeURIComponent(objectPath)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": contentType },
    body,
  });
  if (!res.ok) {
    throw new Error(`GCS upload failed: HTTP ${res.status} ${await res.text().catch(() => "")}`.trim());
  }
  return res.json();
}

function aiplatformHost() {
  // The global endpoint has no region prefix; regional endpoints do.
  return REGION === "global"
    ? "https://aiplatform.googleapis.com"
    : `https://${REGION}-aiplatform.googleapis.com`;
}

export async function submitBatchJob(token, { inputUri, outputPrefix, displayName }) {
  const url =
    `${aiplatformHost()}/v1/projects/${PROJECT_ID}/locations/${REGION}/batchPredictionJobs`;
  const body = {
    displayName: displayName || `translit-${Date.now()}`,
    model: `publishers/google/models/${MODEL}`,
    inputConfig: { instancesFormat: "jsonl", gcsSource: { uris: [inputUri] } },
    outputConfig: {
      predictionsFormat: "jsonl",
      gcsDestination: { outputUriPrefix: outputPrefix },
    },
  };
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Batch submit failed: HTTP ${res.status} ${await res.text().catch(() => "")}`.trim());
  }
  return res.json(); // { name, state, ... }
}

/**
 * Instant (synchronous) transliteration of ONE word via `generateContent` — no
 * batch job, so the caller gets the answer in a single round trip. Reuses the
 * exact prompt/schema of the batch path, so quality matches. Returns the Roman
 * string, or null if the model's output could not be parsed.
 */
export async function transliterateOnline(token, word, context) {
  const { request } = buildRequestLine({ word, context });
  const url =
    `${aiplatformHost()}/v1/projects/${PROJECT_ID}/locations/${REGION}` +
    `/publishers/google/models/${MODEL}:generateContent`;
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });
  if (!res.ok) {
    throw new Error(`Online transliterate failed: HTTP ${res.status} ${await res.text().catch(() => "")}`.trim());
  }
  const data = await res.json();
  try {
    const text = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.r === "string") return parsed.r.trim();
  } catch {
    /* fall through */
  }
  return null;
}

/** GET a batch job by full resource name (projects/.../batchPredictionJobs/ID). */
export async function getBatchJob(token, jobName) {
  const res = await fetch(`${aiplatformHost()}/v1/${jobName}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Error(`Batch get failed: HTTP ${res.status} ${await res.text().catch(() => "")}`.trim());
  }
  return res.json();
}

/** List object names under a prefix (prefix may be a gs:// URI or a bare path). */
export async function gcsList(token, prefix) {
  const p = prefix.replace(/^gs:\/\/[^/]+\//, "");
  const url =
    `https://storage.googleapis.com/storage/v1/b/${BUCKET}/o?prefix=${encodeURIComponent(p)}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    throw new Error(`GCS list failed: HTTP ${res.status} ${await res.text().catch(() => "")}`.trim());
  }
  const data = await res.json();
  return (data.items || []).map((o) => o.name);
}

export async function gcsDownloadText(token, objectName) {
  const url =
    `https://storage.googleapis.com/storage/v1/b/${BUCKET}/o/` +
    `${encodeURIComponent(objectName)}?alt=media`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    throw new Error(`GCS download failed: HTTP ${res.status} ${await res.text().catch(() => "")}`.trim());
  }
  return res.text();
}

export async function gcsDownloadJson(token, objectPath) {
  return JSON.parse(await gcsDownloadText(token, objectPath));
}

/** Read all prediction .jsonl under a job's outputPrefix -> { word: roman }. */
export async function readBatchResults(token, outputPrefix) {
  const names = (await gcsList(token, outputPrefix)).filter((n) => n.endsWith(".jsonl"));
  const out = {};
  for (const name of names) {
    const body = await gcsDownloadText(token, name);
    for (const line of body.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      let obj;
      try {
        obj = JSON.parse(t);
      } catch {
        continue;
      }
      const { word, roman, ok } = parseOutputLine(obj);
      if (ok) out[word] = roman;
    }
  }
  return out;
}
