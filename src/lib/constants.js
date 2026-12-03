// Shared constants. Plain ES module — no chrome.* or browser-only APIs, so this
// can be imported from both the extension service worker and Node test scripts.

export const SCOPES = "https://www.googleapis.com/auth/cloud-platform";

// GCP target (set during Phase 0).
export const PROJECT_ID = "twenty4seven-495610";
export const REGION = "global"; // Gemini 3.1 is served on Vertex's global endpoint
export const MODEL = "gemini-3.1-flash-lite";

// Dictionary storage.
export const BUCKET = "video-to-shorts-twenty4seven-usc1";
export const DICT_PATH = "dictionary/urdu_roman_dict.json";

// Where the service-account key is expected inside the extension bundle.
// (gitignored; see .gitignore and docs/architecture.md)
export const SA_KEY_PATH = "config/sa-key.json";
