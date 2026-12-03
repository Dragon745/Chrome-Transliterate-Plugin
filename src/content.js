// Content script — CLICK-TRIGGERED transliteration with a REPLACE toggle.
//
// Nothing runs on page load and there is no live MutationObserver: the page is
// only ever scanned when the user clicks a popup button. The popup drives
// everything via messages:
//   SCAN_PAGE      -> wrap each Urdu word in a <span class="tl"> holding its
//                     original text (data-word) and, if known, its Roman
//                     (data-roman); unknown words are queued to the Collection.
//   COLLECT_MISSES -> report this page's still-unknown words (+context) for the
//                     Instant path.
//
// Display is governed by a single toggle (`romanMode`, persisted in storage):
//   ON  -> each known word shows its ROMAN, REPLACING the original inline.
//   OFF -> every word shows its ORIGINAL Urdu text.
// Toggling just re-renders the existing spans (applyMode) — no re-scan. When the
// dictionary grows (batch/instant), tagged unknown words gain a Roman and render.
//
// Classic content scripts can't use static import(), so the already-tested pure
// core (lib/translit.js) is pulled in via dynamic import() from
// web_accessible_resources.

(async () => {
  const SKIP_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "CODE", "PRE", "KBD", "SAMP",
  ]);
  const WORD_CLASS = "tl"; // every word we wrap gets this
  const LTR_CLASS = "translit-ltr"; // flips a block to left-to-right while Roman is shown
  // Block-level ancestors that hold a line of text; used to flip direction.
  const BLOCK_TAGS = new Set([
    "P", "DIV", "LI", "UL", "OL", "H1", "H2", "H3", "H4", "H5", "H6", "TD", "TH",
    "BLOCKQUOTE", "SECTION", "ARTICLE", "FIGCAPTION", "DD", "DT", "PRE", "MAIN",
    "ASIDE", "HEADER", "FOOTER", "CAPTION",
  ]);

  let dict = null;
  let core = null;
  let romanMode = true; // default: show Roman (replace)
  const ltrHosts = new Set(); // block elements we transliterated into (to flip LTR)

  async function ensureReady() {
    const { dictionary, romanMode: rm } = await chrome.storage.local.get(["dictionary", "romanMode"]);
    if (!dictionary || typeof dictionary !== "object") {
      throw new Error("No dictionary synced yet — open the popup and press Sync.");
    }
    dict = dictionary;
    romanMode = rm !== false; // undefined -> true
    if (!core) core = await import(chrome.runtime.getURL("src/lib/translit.js"));
    injectStyle();
  }

  // Collect unknown Urdu words (with local context) into the background queue.
  const pendingMisses = new Map();
  let sendTimer = null;
  function queueMiss(word, context) {
    if (!pendingMisses.has(word)) {
      pendingMisses.set(word, (context || "").replace(/\s+/g, " ").trim().slice(0, 400));
    }
    clearTimeout(sendTimer);
    sendTimer = setTimeout(flushMisses, 300);
  }
  async function flushMisses() {
    if (pendingMisses.size === 0) return;
    const items = [...pendingMisses.entries()].map(([word, context]) => ({ word, context }));
    pendingMisses.clear();
    try {
      await chrome.runtime.sendMessage({ type: "QUEUE_MISSING", items });
    } catch {
      /* background may be asleep; words reappear on the next scan */
    }
  }

  function shouldSkip(textNode) {
    for (let el = textNode.parentElement; el; el = el.parentElement) {
      if (SKIP_TAGS.has(el.tagName)) return true;
      if (el.isContentEditable) return true;
      if (el.classList && el.classList.contains(WORD_CLASS)) return true; // already wrapped
    }
    return false;
  }

  // Nearest block-level ancestor that holds this text's line (so flipping its
  // direction reorders the whole line, not just one word).
  function blockHost(el) {
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      if (BLOCK_TAGS.has(n.tagName)) return n;
    }
    return el && el !== document.body ? el : null; // never the whole <body>
  }

  function injectStyle() {
    if (document.getElementById("translit-style")) return;
    const s = document.createElement("style");
    s.id = "translit-style";
    s.textContent = `
      span.${WORD_CLASS}-roman { color: #1d4ed8; }
      @media (prefers-color-scheme: dark) {
        span.${WORD_CLASS}-roman { color: #93c5fd; }
      }
      span.${WORD_CLASS}-pending { text-decoration: underline dotted rgba(180, 60, 60, 0.55); }
      .${LTR_CLASS} { direction: ltr !important; text-align: left !important; }
    `;
    (document.head || document.documentElement).appendChild(s);
  }

  // Set a wrapped word's visible text + class according to the current mode.
  function renderSpan(span) {
    const orig = span.dataset.word;
    const roman = span.dataset.roman;
    if (romanMode && roman) {
      span.textContent = roman;
      span.className = `${WORD_CLASS} ${WORD_CLASS}-roman`;
    } else if (romanMode && !roman) {
      span.textContent = orig; // unknown: show original, mark as pending
      span.className = `${WORD_CLASS} ${WORD_CLASS}-pending`;
    } else {
      span.textContent = orig; // toggle OFF: original text, no styling
      span.className = WORD_CLASS;
    }
  }

  // Re-render every wrapped word and flip host blocks LTR while Roman is shown
  // (used on a mode toggle — no re-scan).
  function applyMode() {
    for (const span of document.querySelectorAll("span." + WORD_CLASS)) renderSpan(span);
    for (const host of ltrHosts) {
      if (host.isConnected) host.classList.toggle(LTR_CLASS, romanMode);
    }
  }

  function makeWordSpan(orig, roman) {
    const span = document.createElement("span");
    span.className = WORD_CLASS;
    span.dataset.word = orig;
    if (roman) span.dataset.roman = roman;
    renderSpan(span);
    return span;
  }

  function annotateTextNode(node) {
    const text = node.nodeValue;
    if (!text || !core.isUrduWord(text)) return;
    const { pieces } = core.transliterateText(text, dict);
    if (!pieces.some((p) => p.kind === "hit" || p.kind === "miss")) return;

    const parent = node.parentNode;
    const frag = document.createDocumentFragment();
    for (const p of pieces) {
      if (p.kind === "hit") {
        frag.appendChild(makeWordSpan(p.text, p.roman));
      } else if (p.kind === "miss") {
        frag.appendChild(makeWordSpan(p.text, null));
        queueMiss(p.text, text);
      } else {
        frag.appendChild(document.createTextNode(p.text));
      }
    }
    parent.replaceChild(frag, node);
    const host = blockHost(parent);
    if (host) ltrHosts.add(host);
  }

  function collectTextNodes(root) {
    const nodes = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (!n.nodeValue || !core.isUrduWord(n.nodeValue)) return NodeFilter.FILTER_REJECT;
        if (shouldSkip(n)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let n;
    while ((n = walker.nextNode())) nodes.push(n); // collect first; we mutate after
    return nodes;
  }

  // Scan the whole page once: wrap known + unknown words, queue the unknown ones.
  // Idempotent — re-running skips already-wrapped nodes.
  async function scanPage() {
    await ensureReady();
    for (const node of collectTextNodes(document.body)) annotateTextNode(node);
    applyMode(); // flip host blocks LTR (and render words) for the current mode
    await flushMisses(); // push collected words now, don't wait for the debounce
    const spans = [...document.querySelectorAll("span." + WORD_CLASS)];
    const hits = spans.filter((s) => s.dataset.roman).length;
    const missWords = new Set(spans.filter((s) => !s.dataset.roman).map((s) => s.dataset.word));
    return { hits, misses: missWords.size };
  }

  // Gather this page's still-unresolved misses (word + local context) for Instant.
  function collectPageMisses() {
    if (!dict) return [];
    const seen = new Set();
    const items = [];
    for (const span of document.querySelectorAll("span." + WORD_CLASS + ":not([data-roman])")) {
      const word = span.dataset.word;
      if (!word || seen.has(word) || dict[word]) continue;
      seen.add(word);
      const ctx = (span.parentElement?.textContent || word).replace(/\s+/g, " ").trim().slice(0, 400);
      items.push({ word, context: ctx });
    }
    return items;
  }

  // When the dictionary grows, give newly-known words their Roman and re-render.
  function fillMisses() {
    if (!dict) return;
    for (const span of document.querySelectorAll("span." + WORD_CLASS + ":not([data-roman])")) {
      const roman = dict[span.dataset.word];
      if (!roman) continue;
      span.dataset.roman = roman;
      renderSpan(span);
    }
  }

  // Popup-driven actions.
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "SCAN_PAGE") {
      scanPage()
        .then((r) => sendResponse({ ok: true, ...r }))
        .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
      return true; // async
    }
    if (msg.type === "COLLECT_MISSES") {
      sendResponse(collectPageMisses());
      return false; // responded synchronously
    }
    if (msg.type === "SET_MODE") {
      // Direct, immediate toggle of this tab (does not depend on the storage event).
      romanMode = msg.romanMode !== false;
      applyMode();
      sendResponse({ ok: true });
      return false;
    }
  });

  // React to storage changes: dictionary growth fills misses; toggling the mode
  // swaps all wrapped words between Roman and original with no re-scan.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.dictionary && changes.dictionary.newValue && dict) {
      dict = changes.dictionary.newValue;
      fillMisses();
    }
    if (changes.romanMode) {
      romanMode = changes.romanMode.newValue !== false;
      applyMode();
    }
  });
})();
