I'll find the transliteration code and dictionary in this project so I can describe them accurately.

Now the LLM prompt/schema side in clipper.py:

Here's the whole transliteration + dictionary mechanism, self-contained so you can paste it into the other project.

---

## Overview

**Goal:** Urdu (native script) → **colloquial, texting-style Roman Urdu**, word by word, while preserving each word's timestamps (we only *add* fields to a word, never reorder).

**Strategy (3 tiers, cheapest first):**
1. **Dictionary lookup** — a cached `{native_word: roman_word}` JSON map. Instant, free, deterministic.
2. **Pure-ASCII passthrough** — tokens that are all ASCII (English / code-switching) are kept as-is, never transliterated.
3. **LLM fallback** — any Urdu word *not* in the dictionary is sent to an LLM (Gemma via llama.cpp's `llama-server`, OpenAI-compatible endpoint), **one word per call with surrounding context**, grammar-constrained to return exactly `{"r":"<roman>"}`. Each answer is written back into the dictionary, so the dictionary is a **self-growing cache** — it learns one clean entry per spelling and the LLM is consulted less over time.

IndicXlit (a dedicated transliteration model) was evaluated and rejected in favor of this dictionary-first + LLM-fill approach.

---

## 1. The core transliterator (`translit.py`)

The dictionary file is just a JSON object: `{ "اردو": "urdu", "لفظ": "lafz", ... }`. It starts as `{}` and grows.

```python
"""Urdu -> Roman Urdu transliteration.

  * Dictionary first: a cached {native: roman} map.
  * Pure-ASCII tokens (English / code-switching) pass through unchanged.
  * Unknown Urdu words are left native and COLLECTED into a missing list,
    to be filled by an LLM and merged back into the dictionary.

Word timestamps are preserved: we only add fields to each word, never reorder.
"""
from __future__ import annotations
import json, re
from pathlib import Path

_ASCII = re.compile(r"^[\x00-\x7f]+$")  # all-ASCII token -> treat as English, keep as-is


class Transliterator:
    def __init__(self, dict_path):
        self.dict_path = Path(dict_path)
        if self.dict_path.exists():
            self.d = json.loads(self.dict_path.read_text(encoding="utf-8"))
        else:
            self.d = {}
        self.missing: dict[str, bool] = {}

    def word(self, w: str) -> tuple[str, bool]:
        w = (w or "").strip()
        if not w or _ASCII.match(w):
            return w, False                 # empty or English -> unchanged
        if w in self.d:
            return self.d[w], False          # dictionary hit
        self.missing[w] = True
        return w, True                       # unknown -> keep native, flag it

    def apply_segments(self, segments):
        """Each segment is {"words": [{"word": "..."}, ...]}.
        Adds word_roman + translit_missing to every word."""
        for seg in segments:
            for wd in seg.get("words", []):
                roman, miss = self.word(wd.get("word", ""))
                wd["word_roman"] = roman
                wd["translit_missing"] = miss
        return segments

    def missing_list(self) -> list[str]:
        return sorted(self.missing)
```

Each word ends up with two new fields: `word_roman` (the romanization, or the native word if still unknown) and `translit_missing` (bool). A clip's full roman text is just `" ".join(w["word_roman"] for w in words)`.

---

## 2. The LLM fill — prompt, schema, client

The key design decisions: **one word per request** (the model can't drop or invent words — the failure mode of batch calls), **context-aware** (Urdu script drops short vowels, so neighboring words disambiguate the reading), **grammar-constrained output**, and a **stable prefix** for KV-cache reuse (instruction text is byte-identical every call and comes first; the variable `Line:`/`Marked word:` come last).

```python
TRANSLIT_WORD_SYSTEM = ('You are a transliteration API. Output raw valid JSON only, '
                        'exactly of the form {"r":"<roman urdu>"}.')

# Grammar-forces output to exactly {"r": "<one roman word>"}.
# maxLength is a safety belt so the model can't stuff the whole line into r.
TRANSLIT_WORD_SCHEMA = {
    "type": "object",
    "properties": {"r": {"type": "string", "maxLength": 40}},
    "required": ["r"],
    "additionalProperties": False,
}

def build_translit_word_prompt(line, word) -> str:
    # Stable instruction prefix FIRST (cache-friendly); variable parts LAST.
    return ("Transliterate ONE Urdu word into colloquial, texting-style Roman Urdu. Use the "
            "line only for context (correct vowels / pronunciation); transliterate ONLY the "
            "marked «word», not the whole line. Return just that one word.\n\n"
            f"Line: {line}\n"
            f"Marked word: «{word}»")
```

The llama-server client (OpenAI-compatible `/v1/chat/completions`). `fmt` as a dict → schema-constrained decoding; as `"json"` → free JSON-object mode.

```python
def llama_chat(host, model, prompt, fmt, temperature, system=None, timeout=900,
               max_tokens=None, chat_template_kwargs=None, log_usage=False):
    import requests, json
    messages = []
    if system:
        messages.append({"role": "system", "content": system})
    messages.append({"role": "user", "content": prompt})
    if isinstance(fmt, dict):
        response_format = {"type": "json_schema",
                           "json_schema": {"name": "schema", "schema": fmt, "strict": True}}
    else:
        response_format = {"type": "json_object"}
    payload = {"model": model, "messages": messages, "temperature": temperature,
               "response_format": response_format, "stream": False}
    if max_tokens is not None:
        payload["max_tokens"] = int(max_tokens)
    if chat_template_kwargs:
        payload["chat_template_kwargs"] = chat_template_kwargs  # e.g. {"enable_thinking": False}
    r = requests.post(f"{host}/v1/chat/completions", json=payload, timeout=timeout)
    r.raise_for_status()
    data = r.json()
    return json.loads(data["choices"][0]["message"]["content"])
```

---

## 3. The orchestration — fill-then-grow (from `stage_c.py`)

Run the dictionary pass first to collect misses, then one LLM call per unique unknown word (with a context window of ±12 words around its first occurrence), write each result into the dictionary, then re-apply so every word gets its final `word_roman`.

```python
def _context_line(words, i, window=12):
    """Native-script context around words[i], target marked with «»."""
    lo, hi = max(0, i - window), min(len(words), i + window + 1)
    parts = []
    for j in range(lo, hi):
        t = (words[j].get("word") or "").strip()
        if not t:
            continue
        parts.append(f"«{t}»" if j == i else t)
    return " ".join(parts)

def transliterate_clips(clips, translit, cfg):
    translit.missing = {}                               # count misses for THIS batch only
    for c in clips:
        translit.apply_segments([{"words": c["words"]}])
    missing = translit.missing_list()
    if missing:
        # one representative context line per unique unknown word (first occurrence)
        ctx = {}
        for c in clips:
            ws = c["words"]
            for i, w in enumerate(ws):
                t = (w.get("word") or "").strip()
                if t in translit.missing and t not in ctx:
                    ctx[t] = _context_line(ws, i)
        for word in missing:
            line = ctx.get(word) or word
            roman = None
            for _ in range(2):                          # one retry on transient failure
                try:
                    res = llama_chat(HOST, MODEL,
                                     build_translit_word_prompt(line, word),
                                     TRANSLIT_WORD_SCHEMA, 0.1,
                                     system=TRANSLIT_WORD_SYSTEM,
                                     max_tokens=32,       # one word ≪ 32 tokens (hard brake)
                                     chat_template_kwargs={"enable_thinking": False})
                    r = (res or {}).get("r")
                    if isinstance(r, str) and r.strip():
                        roman = r.strip()
                        break
                except Exception:
                    pass
            if roman:
                translit.d[word] = roman                # grow the cache
    # final pass: every word now gets its romanization (dict is fully populated)
    for c in clips:
        for w in c["words"]:
            w["word_roman"], w["translit_missing"] = translit.word(w.get("word", ""))
        c["text_roman"] = " ".join((w.get("word_roman") or "").strip()
                                    for w in c["words"]).strip()
    return clips
```

**Persistence / resumability (adapt to your storage):** load any grown dictionary over the baked-in seed at startup (`translit.d.update(remote)`), and **save after every unit of work** (not just at the end), so a mid-run crash never discards learned words. Save only when it changed (`len(translit.d) > last_saved_n`), and write with `json.dumps(translit.d, ensure_ascii=False, sort_keys=True)`.

---

## Notes if you're porting it

- **LLM-agnostic**: anything with an OpenAI-compatible `/v1/chat/completions` works. If your backend doesn't support JSON-schema `response_format`, use free `json_object` mode and validate the returned `r` yourself.
- **`enable_thinking: False`** is Gemma-specific (suppresses its reasoning preamble for the trivial per-word call); drop or swap it for your model.
- **Language-agnostic core**: the only Urdu-specific assumption is `_ASCII` = "keep as English." For a non-Latin-script source language the same code works; just rewrite the two prompt strings.
- **Current dictionary** in this repo is empty (`{}`) — it's a pure runtime cache that fills on first use, so there's no seed word-list to copy; the mechanism *is* the deliverable.

Want me to also drop this into a single standalone `.py` + `README` file in the scratchpad (or in the other project's folder if you point me at it) so you can drop it in directly?