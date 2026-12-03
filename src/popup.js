// Popup controller.
//
// Everything is click-triggered — there is no auto-run on page load.
//   Transliterate Now -> scan the active tab: render known words, collect unknown
//   Instant Request   -> scan, then resolve this page's unknown words online now
//   Batch Request     -> submit everything collected across pages (Vertex batch)
//   Sync / Test auth  -> dictionary refresh / auth check

const $ = (id) => document.getElementById(id);
const statusEl = $("status");

function setStatus(text, kind) {
  statusEl.textContent = text;
  statusEl.className = kind || "";
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

// ---- Show Roman (replace) toggle — default ON ----
chrome.storage.local.get("romanMode").then(({ romanMode }) => {
  $("roman").checked = romanMode !== false; // undefined -> on
});
$("roman").addEventListener("change", async (e) => {
  const on = e.target.checked;
  // Persist (for other tabs + next load) and tell the active tab directly so it
  // swaps immediately even if it missed the storage event.
  chrome.storage.local.set({ romanMode: on });
  try {
    const tab = await activeTab();
    if (tab?.id) await chrome.tabs.sendMessage(tab.id, { type: "SET_MODE", romanMode: on });
    setStatus(on ? "Showing Roman." : "Showing original Urdu.");
  } catch {
    setStatus("Toggled — reload this tab if the page didn’t change.", "err");
  }
});

// ---- Dictionary status + manual sync ----
const dictInfo = $("dict-info");
function showDict(meta) {
  if (meta && meta.count != null) {
    dictInfo.textContent = `Dictionary: ${meta.count} words`;
    dictInfo.title = meta.syncedAt ? `synced ${new Date(meta.syncedAt).toLocaleString()}` : "";
  } else {
    dictInfo.textContent = "Dictionary: not synced";
  }
}
chrome.runtime
  .sendMessage({ type: "DICT_META" })
  .then((r) => showDict(r?.meta))
  .catch(() => showDict(null));

$("sync").addEventListener("click", async () => {
  const btn = $("sync");
  btn.disabled = true;
  setStatus("Syncing dictionary…");
  try {
    const res = await chrome.runtime.sendMessage({ type: "SYNC_DICT" });
    if (res?.ok) {
      setStatus(`Dictionary synced — ${res.count} words.`, "ok");
      showDict({ count: res.count, syncedAt: Date.now() });
    } else {
      setStatus(`Sync failed: ${res?.error || "unknown error"}`, "err");
    }
  } catch (e) {
    setStatus(`Sync failed: ${String(e?.message || e)}`, "err");
  } finally {
    btn.disabled = false;
  }
});

// ---- Collection status ----
const queueInfo = $("queue-info");
function showQueue(meta) {
  if (meta && meta.pending != null) {
    queueInfo.textContent = `Collected: ${meta.pending} · Jobs: ${meta.jobs}`;
  }
}
async function refreshQueue() {
  try {
    const r = await chrome.runtime.sendMessage({ type: "QUEUE_META" });
    if (r?.ok) showQueue(r);
  } catch {
    /* ignore */
  }
}
// On open: poll jobs (grow dict from any that finished), then show counts.
(async () => {
  try {
    await chrome.runtime.sendMessage({ type: "POLL_JOBS" });
  } catch {
    /* ignore */
  }
  refreshQueue();
})();

// ---- Transliterate Now: scan this page (render known + collect unknown) ----
$("scan").addEventListener("click", async () => {
  const btn = $("scan");
  btn.disabled = true;
  setStatus("Scanning this page…");
  try {
    const tab = await activeTab();
    if (!tab?.id) return setStatus("No active tab.", "err");
    const res = await chrome.tabs.sendMessage(tab.id, { type: "SCAN_PAGE" });
    if (res?.ok) {
      setStatus(`Shown ${res.hits} known · ${res.misses} unknown collected.`, res.misses || res.hits ? "ok" : "");
      refreshQueue();
    } else {
      setStatus(res?.error || "Scan failed.", "err");
    }
  } catch (e) {
    setStatus(`Can’t reach this page (try a normal web page, not a chrome:// tab). ${String(e?.message || e)}`, "err");
  } finally {
    btn.disabled = false;
  }
});

// ---- Instant Request: scan, then resolve this page's unknowns online now ----
$("instant").addEventListener("click", async () => {
  const btn = $("instant");
  btn.disabled = true;
  setStatus("Transliterating this page (online)…");
  try {
    const tab = await activeTab();
    if (!tab?.id) return setStatus("No active tab.", "err");
    // Make sure the page is scanned so its unknown words are tagged.
    await chrome.tabs.sendMessage(tab.id, { type: "SCAN_PAGE" });
    const res = await chrome.runtime.sendMessage({ type: "INSTANT_NOW", tabId: tab.id });
    if (res?.ok) {
      if (res.resolved) {
        const tail = res.failed ? ` (${res.failed} failed)` : "";
        setStatus(`Done — ${res.resolved} word${res.resolved === 1 ? "" : "s"} added${tail}.`, "ok");
      } else {
        setStatus(res.failed ? `No words resolved (${res.failed} failed).` : "No unknown words on this page.");
      }
      refreshQueue();
    } else {
      setStatus(`Instant failed: ${res?.error || "unknown error"}`, "err");
    }
  } catch (e) {
    setStatus(`Instant failed: ${String(e?.message || e)}`, "err");
  } finally {
    btn.disabled = false;
  }
});

// ---- Batch Request: submit everything collected ----
$("process").addEventListener("click", async () => {
  const btn = $("process");
  btn.disabled = true;
  setStatus("Submitting batch job…");
  try {
    const res = await chrome.runtime.sendMessage({ type: "FLUSH_NOW" });
    if (res?.ok) {
      setStatus(
        res.count ? `Batch submitted — ${res.count} words (${res.state}).` : "Nothing collected to send.",
        res.count ? "ok" : "",
      );
      refreshQueue();
    } else {
      setStatus(`Submit failed: ${res?.error || "unknown error"}`, "err");
    }
  } catch (e) {
    setStatus(`Submit failed: ${String(e?.message || e)}`, "err");
  } finally {
    btn.disabled = false;
  }
});

// ---- Auth test ----
$("test").addEventListener("click", async () => {
  const btn = $("test");
  btn.disabled = true;
  setStatus("Minting token…");
  try {
    const res = await chrome.runtime.sendMessage({ type: "AUTH_TEST" });
    if (res?.ok) {
      setStatus(`Auth OK — token valid for ~${res.expiresInSec}s.`, "ok");
    } else {
      setStatus(`Auth failed: ${res?.error || "unknown error"}`, "err");
    }
  } catch (e) {
    setStatus(`Auth failed: ${String(e?.message || e)}`, "err");
  } finally {
    btn.disabled = false;
  }
});
