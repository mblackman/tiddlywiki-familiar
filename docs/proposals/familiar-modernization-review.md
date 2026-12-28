# Modernization Review: `tiddlywiki-familiar` & Serverless In-Browser Architecture

**Status:** Proposal / Read-Only Architectural Review  
**Scope:** Audit of `tiddlywiki-familiar` v0.18.0 (`plugins/mblackman/familiar/` + `app/`), feasibility of eliminating the custom FastAPI gateway, modern TiddlyWiki-aware retrieval and agentic upgrades, and target architecture options.  
**Methodology:** Grounded in direct source inspection, live browser-style `OPTIONS` + `POST` CORS probes against cloud/local endpoints, and local V8 typed-array and BM25 microbenchmarks. No source code was modified.

---

## Executive Summary

1. **Can we kill the custom server?** **Yes - as a requirement.** Nearly all of the Python gateway's current complexity (the 400-line client sync state machine, `NoteCache` SQLite table, `EmbedPrewarmer`, chunking, and ranking) exists only because the server is remote from `$tw.wiki`. Moving retrieval into the browser gives direct, zero-latency access to TiddlyWiki's filter engine, link/backlink graph, tags, and custom fields, while direct browser `fetch()` works with OpenAI, Gemini, OpenRouter, and Anthropic (verified live on both `https://` and `file://` `Origin: null`). The only genuine reasons to keep a tiny optional proxy or reverse proxy (such as Caddy or Tailscale Serve) are bridging HTTPS/Safari clients to plain-HTTP LAN Ollama, hiding API keys on shared/public wikis, or sharing a pre-warmed vector cache across devices.
2. **How should we upgrade the AI architecture?** Move beyond fixed 2,000-char chunking + top-8 cosine lookup to a **TiddlyWiki-native hybrid and agentic architecture**:
   - **Stage 1 (Zero-Index Core - Option C):** MIME-filtered, pure-string wikitext normalization + field-weighted **BM25F** in a Web Worker (~250 ms full build at 20,000 notes, <10 MB RAM) paired with a bounded **agentic tool loop** (`search_wiki`, `run_filter`, `get_tiddler`, `get_connections`, `list_taxonomy`) that lets the LLM explore the wiki like a TiddlyWiki power user and eliminates the serial `_rewrite_query()` LLM call.
   - **Stage 2 (Optional Semantic Layer - Option B):** Pluggable dense embeddings (Direct Embedding API with Matryoshka 512d vectors, or desktop-only lazy-loaded Transformers.js v3) stored in IndexedDB and scanned as contiguous `Int8Array`/`Float32Array` buffers (25,000 x 512d Int8 = **12.2 MB RAM, ~14 ms exact scan**), fused with BM25F via **Reciprocal Rank Fusion (RRF)** and 1-hop graph expansion.
3. **High-Impact Fixes Found in Audit:** Stock TW5 installations without `$:/plugins/tiddlywiki/markdown` render answers as raw `<pre>` (and fail to link `[[Tiddler]]` without `prettylink`); base64 images/PDFs/JSON tiddlers are currently synced and embedded as text noise; `GATEWAY_API_KEY` crashes the server if unset despite docs calling it optional; and API keys are stored inside a wiki tiddler (`$:/config/mblackman/familiar/APIKey`), risking accidental leaks in HTML exports, git commits, or sync.

---

## Phase 1: Audit of the Current Implementation

### 1.1 Current Pipeline (v0.18.0)

Git history (`7f93acd`, `ac4e4e6` -> `9854fd0`) already removed server-side Playwright scraping; the gateway holds no wiki credentials and never connects back to TiddlyWiki. All note content is pushed from the browser plugin on startup, on edits, or inline with queries.

```text
Browser ($tw.wiki)                                   FastAPI Gateway (app/)                      External
------------------                                   ----------------------                      --------
1. Startup scan ([!is[system]])
   - 25-note idle slices, JS SHA-256
   - localStorage hash map
   - POST /notes/check (1k/req) -------------------> NoteCache (note_cache.sqlite3, 30d TTL)
   - POST /notes/sync  (100/req, 500k cap) --------> EmbedPrewarmer (asyncio.Queue, batch 16) -> Ollama /api/embed
                                                     Embedder (embeddings.sqlite3 + dict RAM)    (nomic-embed-text)
2. User Ask / Search / Related
   - localPayload(): up to 20k refs + 500 fulls ---> Resolve refs via NoteCache
     (retry once on 409)                             (Follow-ups: serial _rewrite_query LLM call)
                                                     Chunk 2000c/200c -> Embed misses (cap 100)
                                                     NumPy cosine + 0.35 * keyword -> top-8
3. Generation & Commands
   - SSE stream (delta / done) <-------------------- google.genai / Ollama /api/chat (8k hist)-> Gemini / Ollama
   - /generate (rendered text/plain) <-------------- summarize / tags / tasks / digest
```

Step-by-step trace with exact source references:

1. **Startup Scan & Background Sync** (`plugins/mblackman/familiar/src/startup.js:437-735`):
   - `startInitialScan()` (`startup.js:646-679`) evaluates `[!is[system]]` in 25-tiddler `requestIdleCallback` slices.
   - Reuses `{hash, synced, modified}` entries from `localStorage` (`startup.js:465-487`); otherwise computes a pure-JS SHA-256 (`startup.js:362-413`) over `title + "\0" + text + "\0" + tags` (truncating text at 50,000 chars in `readNote()`, `startup.js:423-435`).
   - `warmServer()` checks `/notes/check` (1,000 hashes per request) and uploads missing notes to `/notes/sync` (100 notes / 500k chars per batch).
   - A `$tw.wiki` `"change"` listener (`startup.js:622-639`) debounces edits by 5 seconds with 5x backoff on errors.
2. **Server Ingestion & Pre-Warm** (`app/main.py:247-328`, `app/note_cache.py`, `app/prewarm.py`):
   - `NoteCache` stores uploaded notes in SQLite WAL (`profiles/note_cache.sqlite3`, 30-day TTL).
   - `EmbedPrewarmer` drains an `asyncio.Queue` (max 10,000 items) in batches of 16, chunking and embedding via Ollama into `profiles/embeddings.sqlite3`.
3. **Query Packaging** (`startup.js:742-999`, `app/main.py:111-114,330-441`):
   - `localPayload()` packages up to `20,000` candidate tiddlers as bare `{hash}` refs plus up to `500` full `{title, text}` notes (2,000,000 char ceiling).
   - `localFetch()` retries once on HTTP `409` if the server reports missing hashes from `NoteCache`.
4. **Retrieval & Ranking** (`app/ai.py:29-314,354-380`, `app/embeddings.py:40-197`):
   - Multi-turn follow-ups trigger a serial `_rewrite_query()` LLM call (`ai.py:354-380`) before retrieval begins.
   - `_chunk_text()` (`ai.py:81-93`) slices raw text into fixed 2,000-char windows with 200-char overlap; `_embed_text()` (`ai.py:96-100`) prepends `title + "\n"`.
   - `Embedder.embed_documents()` (`embeddings.py:161-197`) embeds cache misses in batches of 32 via Ollama `/api/embed` (`nomic-embed-text`), bounded by `max_embed=100` per request.
   - `embeddings.rank()` builds a fresh NumPy `float32` matrix on every request, computes cosine similarity, and ranks by `cos[i] + 0.35 * kw[ci]` (`ai.py:182`). Top-`k` (default `8`) notes are excerpted to 4,000 chars per note and 24,000 chars total (`ai.py:34-35`).
5. **Generation & Note Commands** (`app/ai.py:335-747`, `app/service.py`, `app/main.py:84-93`):
   - Calls Gemini (`google.genai.Client`, default `gemini-2.5-flash-lite`) or Ollama (`/api/chat`, default `llama3.2`) with up to 10 prior turns / 8,000 chars of history.
   - Streams SSE (`event: delta` / `event: done`). `_extract_citations()` (`ai.py:568-576`) regex-matches `[[Title]]` against retrieved note titles.
   - `/generate` supports `summarize`, `tags`, `title` (unused by UI), `tasks`, and `digest` over client-rendered `text/plain` (`startup.js:944`).

---

### 1.2 Server Responsibilities Audit

| Server Responsibility | Exact Files | Still Requires a Custom Server Today? | Analysis |
|---|---|---|---|
| **API key isolation & `GATEWAY_API_KEY` auth** | `app/config.py:31-33`, `app/main.py:66-81` | **Only for shared/public wikis.** Personal wikis: **No.** | For single-user wikis, the plugin already puts `GATEWAY_API_KEY` into a browser-visible tiddler (`ui/Settings.tid:13`). `app/main.py:56-58` explicitly notes keys are not secret from the browser. |
| **LLM calls & SSE streaming** | `app/ai.py:426-566`, `app/main.py:84-93` | **No** for OpenAI, Gemini, OpenRouter, Anthropic, or HTTPS+CORS local endpoints. **Yes** only when bridging HTTPS/Safari -> plain-HTTP LAN Ollama. | Live CORS probes confirm direct browser `fetch()` works for all major cloud providers on both `https://` and `file://`. |
| **Embedding generation (`nomic-embed-text`)** | `app/embeddings.py:118-197`, `docker-compose.yml:30-44` | **No** for cloud embedding APIs or desktop Transformers.js. **Helpful** only for offloading mobile local-only indexing on >5k-note wikis. | Cloud APIs embed 20,000 notes once for ~$0.05-0.10 and cache in IndexedDB. |
| **Persistent vector store (`embeddings.sqlite3`)** | `app/embeddings.py:77-116` | **No** for single-device use (IndexedDB). **Yes** only for a **shared warm vector cache across devices**. | Keyed by `(wikiId, modelId, dim, contentHash)`. |
| **Note cache & hash sync (`/notes/check`, `/notes/sync`)** | `app/note_cache.py`, `app/main.py:247-328` | **No - 100% self-inflicted server artifact.** | The browser already has the full `$tw.wiki` in memory. Deleting the server deletes ~400 lines of client sync state and `note_cache.py`. |
| **Background pre-warming (`EmbedPrewarmer`)** | `app/prewarm.py` | **No** while the wiki tab is open (Web Worker). **Yes** only for closed-tab indexing. | Incremental Worker indexing on `$tw.wiki` edits keeps the index warm with near-zero latency. |
| **Chunking, ranking, query rewrite, prompting** | `app/ai.py:29-449`, `app/service.py` | **No - strictly worse on the server.** | Server only sees flat `{title, text}` strings; the browser has live `$tw.wiki` filters, tags, links, backlinks, and custom fields. |
| **Permissive CORS middleware** | `app/main.py:59-64` | **Only for plain-HTTP LAN / non-CORS local LLMs.** | `docker-compose.yml:23-25,58-60` already uses Caddy on `lab-cc`, which can front Ollama with TLS + CORS directly without a Python app. |

---

### 1.3 Dated Patterns, Bugs & Bottlenecks

#### SDK & Dependency Baseline
- **Modern where expected:** `requirements.txt` uses current `fastapi>=0.111`, `uvicorn[standard]>=0.30`, `google-genai>=1.0` (not the deprecated `google-generativeai`), `numpy>=1.26`, and `httpx>=0.27`.
- **Dated architecture & tooling:** The client is a single **1,417-line ES5 IIFE monolith** (`plugins/mblackman/familiar/src/startup.js`) with zero module boundaries, zero JS unit tests, and a manual file-concatenation build script (`scripts/build-plugin.js`). On the server, `app/ai.py:458,523` instantiates a new `genai.Client` and `httpx.AsyncClient` on every request instead of reusing pooled clients.

#### Critical Bugs & Architectural Bottlenecks
1. **Broken `text/markdown` & `[[Title]]` Citations on Stock TW5:**
   - `startup.js` writes `type: "text/markdown"` on chat/answer tiddlers (`L200, 1049, 1086, 1123, 1258`) and `app/ai.py:338-340` instructs the LLM to output Markdown with `[[Title]]` wikilinks.
   - However, `plugins/mblackman/familiar/plugin.info` declares **no dependency** on `$:/plugins/tiddlywiki/markdown` (and `Dockerfile.tw-dev` does not install it). On a stock TW5 wiki, answers render inside raw `<pre>` blocks. Even with the official Markdown plugin installed, `[[Title]]` fails to render as a clickable link unless `$:/config/markdown/renderWikiTextPragma` enables `prettylink`.
2. **Base64 Binary & Non-Text Tiddler Pollution:**
   - `startInitialScan()` (`startup.js:649`) and `localPayload()` (`startup.js:743`) default to `[!is[system]]`. `readNote()` (`startup.js:423-435`) slices up to 50,000 chars of raw `text` with **zero MIME type filtering**.
   - Embedded PNG/JPEG/PDF/JSON tiddlers get SHA-256 hashed, uploaded to `/notes/sync`, sliced into ~28 chunks of base64 garbage, and sent to Ollama for embedding - wasting bandwidth, disk, and retrieval precision.
3. **Structure-Blind Chunking, Ranking & Score Display Bug:**
   - Fixed 2,000-char slicing (`ai.py:81-93`) cuts mid-paragraph/mid-heading and strips custom fields, links, and backlinks; `_embed_text()` (`ai.py:96-100`) even omits `tags`.
   - `embeddings.py:125-128` embeds with `nomic-embed-text` without Nomic's required asymmetric task prefixes (`search_document: ` / `search_query: `), degrading retrieval recall.
   - `_keyword_score()` drops 1-2 character tokens (`AI`, `Go`, `S3`, `IP`, `DB`, `UI`, `PR`) and lacks BM25/IDF term weighting.
   - Hybrid score `cos[i] + 0.35 * kw[ci]` (`ai.py:182`) ranges up to `1.35`, which `ui/SidebarPanel.tid:91` renders literally as **`135%`**.
4. **Sync State Machine & `localStorage` Limit:**
   - ~400 lines of `startup.js:348-840` maintain a fragile sync protocol. Storing `{hash, synced, modified}` per note in `localStorage` reaches ~2.6-3.2 MB at 20,000 notes (dangerously close to the 5 MB origin limit shared with other plugins).
   - `localPayload()` (`startup.js:751`) drops the `modified` field when updating entries, breaking hash reuse across page reloads.
5. **Server Scaling & SQLite Concurrency Hazards:**
   - `embeddings.py:81` opens SQLite without `check_same_thread=False` or WAL mode, runs synchronous disk I/O directly on FastAPI's asyncio event loop, loads every vector into `dict[str, list[float]]` (~7x RAM bloat vs `float32` ndarray), and contradicts its own docstring (`L61-63`: claims title-independent caching, while `ai.py:96-100` hashes `title + "\n" + chunk`).
   - `embed_documents()` (`embeddings.py:174-188`) does not deduplicate identical chunks within a batch, double-embedding repeated text.
   - Every `/ask` and `/search` request re-chunks, re-hashes, and rebuilds the NumPy matrix in O(N) time.
6. **Provider, Prompting & Client UX Debt:**
   - Tiny 24k-char total context cap (`ai.py:35`) despite modern 128k-1M token models; serial `_rewrite_query()` adds 1-2s of latency before retrieval starts.
   - Fragile regex/line-splitting parses tags and tasks (`app/service.py:170-178`, `startup.js:1336-1339`) instead of structured JSON schemas.
   - API key stored inside wiki tiddler `$:/config/mblackman/familiar/APIKey` (`ui/Settings.tid:13`), leaking whenever a single-file wiki is saved, shared, or committed.
   - No `AbortController` to cancel streaming answers; `$:/state/familiar/summary-error` (`startup.js:1224`) is written on error but never rendered in any `.tid` template; `data.truncated` is ignored on `/ask`; single-slot loading states (`startup.js:1216-1287`) race if invoked on two open notes; `$:/state/familiar/sources` (`SidebarPanel.tid:143-153`) is global rather than per-turn.
7. **Configuration Crash, Doc Drift & Weak Eval Suite:**
   - `.env.example:3-4`, `README.md:86`, and `ui/Settings.tid:11` claim `GATEWAY_API_KEY` is optional, but `app/config.py:32` raises `KeyError` on startup if unset and `app/main.py:66-73` always returns `403` on empty keys.
   - `README.md:42` still claims summaries appear "above the body" (moved to `InfoPanel.tid` in commit `520137e`).
   - `tests/eval/corpus.json` contains only 17 short notes and 14 mostly lexical queries - testing neither synonym retrieval, multi-chunk splitting, graph traversal, nor binary-tiddler resistance.

---

## Phase 2: Can We Kill the Server? (Feasibility & Trade-offs)

### 2.1 In-Browser Embeddings & Vector Search

#### Embedding Generation: Transformers.js v3 vs. Direct Embedding API

| Dimension | In-Browser ONNX (Transformers.js v3, WebGPU/WASM) | Direct Embedding API (`/v1/embeddings` or Gemini) |
|---|---|---|
| **Plugin Bundle Impact** | Must **never** bundle into `familiar.tid` (would bloat single-file HTML by tens of MB). Lazy-load pinned ESM/WASM + weights from CDN into the browser Cache API. | ~2 KB of `fetch()` code. Zero extra assets. |
| **Model Download Sizes (q8)** | `all-MiniLM-L6-v2` / `snowflake-arctic-embed-xs` (~25-30 MB, 384d); `bge-small-en-v1.5` (~45 MB, 384d); `nomic-embed-text-v1.5` (~130-150 MB, 768d). | 0 MB download. |
| **Indexing Speed (1k / 20k notes)** | Desktop WebGPU: ~50-200 chunks/s (1k: ~5-20s; 20k: ~2-7 min). Desktop WASM: ~10-30 chunks/s (20k: ~12-35 min). | Cloud API (batched 64-128 chunks): 1k in ~3-8s; 20k in ~30-90s. Local CORS Ollama: 20k in ~1-3 min. |
| **Cost (20k notes, ~30k chunks)** | $0 (local CPU/GPU). | OpenAI `text-embedding-3-small` or Gemini `gemini-embedding-001` (Matryoshka `dimensions: 512`): **~$0.05-0.10 once**, then pennies/year for incremental edits. |
| **Mobile (iOS Safari / Android)** | **Unviable at 20k notes.** 30-100+ min runtime, severe thermal throttling, and frequent per-tab OOM crashes from JS ArrayBuffer + Metal WebGPU buffer duplication. | **Smooth.** Negligible CPU/battery; identical speed to desktop. |
| **Memory Hygiene** | Must run in a dedicated Web Worker and call `.dispose()` after idle timeout to release GPU/WASM buffers. | Minimal transient JSON buffers. |

#### In-Browser Vector Storage & Search (1,000 to 25,000 Tiddlers)

At TiddlyWiki scales (1k-25k tiddlers, ~2k-40k chunks), approximate nearest-neighbor indexes (HNSW) add memory overhead and incremental-delete complexity that **exact contiguous typed-array cosine search does not need**.

**Measured Node.js V8 Benchmarks** (single-threaded JS, L2-normalized vectors, exact dot product; 20k synthetic notes at ~120 words each):

| Corpus Size & Precision | Vector Matrix RAM | Exact Brute-Force Scan Time |
|---|---|---|
| 2,000 x 384d (`Float32Array`) | 2.9 MB | 2.0 ms |
| 2,000 x 384d (`Int8Array` scalar quantized) | 0.7 MB | 1.8 ms |
| 10,000 x 384d (`Float32Array`) | 14.6 MB | 2.2 ms |
| 10,000 x 384d (`Int8Array`) | 3.7 MB | 2.2 ms |
| 25,000 x 384d (`Float32Array`) | 36.6 MB | 5.9 ms |
| 25,000 x 384d (`Int8Array`) | 9.2 MB | 6.0 ms |
| 25,000 x 512d (`Float32Array`) | 48.8 MB | 14.4 ms |
| 25,000 x 512d (`Int8Array`) | **12.2 MB** | **14.2 ms** |
| 25,000 x 768d (`Float32Array`) | 73.2 MB | 15.3 ms |
| 25,000 x 768d (`Int8Array`) | 18.3 MB | 11.2 ms |

**BM25 Inverted Index Benchmark** (20,000 notes, ~120 words each, 24,991 unique terms):
- **Cold full build:** `248 ms`
- **4-term query:** `2.82 ms`

**Storage Engine Comparison:**

| Engine | Bundle Weight | Incremental Edit Cost | TW5 Filter Pre-Filtering | Verdict |
|---|---|---|---|---|
| **Custom IndexedDB + Web Worker (`Int8`/`Float32` + BM25F)** | **~10-20 KB pure JS** (zero WASM) | **O(1)** single-record IndexedDB upsert/delete + in-memory slot update | **Trivial** bitmask over matching tiddler indices before dot product | **Winner.** Fast (<15 ms at 25k), tiny RAM (12.2 MB Int8 @ 512d), works in `file://` (with main-thread idle fallback if Blob Workers are CSP-blocked). |
| **Orama** | ~30-50 KB | Poor at 20k notes: IndexedDB persistence serializes full snapshots, causing heavy write amplification per tiddler edit. | Requires mapping TW5 filter sets into Orama schema filters | Good <5k notes, poor write behavior at 20k. |
| **`sqlite-vec` (WASM + OPFS)** | ~1-2 MB WASM binary | Good (SQLite row updates) | SQL `WHERE` joins | Overkill under 50k chunks; OPFS + SharedArrayBuffer/COOP-COEP headers are fragile or broken on `file://` and default static hosts. |

**Persistence & Eviction Constraints:**
- Request durable storage via `navigator.storage.persist()`.
- Key cached records by `(wikiId, modelId, dimensions, contentHash)` so switching embedding models or editing tiddlers never serves stale vectors.
- **Safari ITP caveat:** Uninstalled browser tabs on Safari/iOS evict IndexedDB after **7 days of inactivity** (installed **TiddlyPWA** home-screen apps are exempt). Therefore, IndexedDB must always be treated as a **rebuildable cache**, with instant BM25F available immediately while vectors rebuild in the background.

---

### 2.2 LLM Execution (Zero Custom Middleware)

#### 100% In-Browser LLMs vs. Direct Browser-to-API
- **WebLLM (WebGPU):** Requires 1.5-5 GB model downloads and 4-8 GB RAM/VRAM. Desktop-only (instant OOM crash on iOS/mobile Safari), drains laptop battery, and small 1B-4B models struggle with reliable multi-step tool calling and TiddlyWiki filter syntax.
- **Chrome Built-in AI (`LanguageModel` / Gemini Nano):** Reached open-web stable in Chrome 148+ (extensions in 138+), requiring desktop Chrome with >=22 GB free disk and >=16 GB RAM. Useful strictly as an optional zero-config fallback provider, never the primary runtime.
- **Direct Browser-to-API (`fetch()`):** Zero local RAM/GPU burden, full access to frontier models (Gemini, Claude, GPT, OpenRouter) or homelab Ollama/vLLM/Open WebUI, reliable tool calling, and native SSE streaming.

#### Live-Verified Direct Browser CORS Matrix

Verified with live `OPTIONS` preflight and `POST` probes simulating both `Origin: https://wiki.example` and `Origin: null` (single-file `file://` TiddlyWiki):

| Provider / Endpoint | `https://` Origin (`OPTIONS` + `POST`) | `file://` (`Origin: null`) | Required Headers / Gotchas |
|---|---|---|---|
| **OpenAI** (`/v1/chat/completions`, `/v1/embeddings`) | **PASS** (`200`/`401` + `ACAO`) | **PASS** (`ACAO` returned) | Standard `Authorization: Bearer ...` + `Content-Type: application/json`. |
| **Google Gemini** (`/v1beta/openai/*` & native) | **PASS** (`200`/`400` echoing origin) | **PASS** (echoes `null`) | **Strict header allowlist:** Sending extra SDK headers (e.g. `x-stainless-os`) triggers **`403`**. Use raw `fetch()` with only `Content-Type` and `Authorization` (or `x-goog-api-key`). |
| **OpenRouter** (`/api/v1/chat/completions`, `/embeddings`) | **PASS** (`204`/`401`, `ACAO: *`) | **PASS** (`ACAO: *`) | Single OpenAI-compatible key with spend limits across Gemini, Claude, GPT, DeepSeek, etc. |
| **Anthropic** (`/v1/messages`) | **PASS** (`200`/`401`, `ACAO: *`) | **PASS** (`200`/`401`, `ACAO: *`) | **Must include** `anthropic-dangerous-direct-browser-access: true` + `anthropic-version: 2023-06-01` + `x-api-key`. Omitting the opt-in header returns `400 Disallowed CORS origin`. |
| **Local Ollama** (`http://localhost:11434/v1/*`) | `http://localhost` only (`204`); **`403`** from HTTPS/LAN unless configured | **`403`** unless `OLLAMA_ORIGINS` includes `*` or `null` | **Mixed Content blocker:** HTTPS wikis (such as TiddlyPWA) calling `http://<lan-ip>:11434` are blocked by all browsers; Safari also blocks `https://` -> `http://localhost`. Fix requires TLS termination (Caddy / Tailscale Serve) + `OLLAMA_ORIGINS`. |

#### Security, Keys, Streaming, Caching & TiddlyPWA
- **API Key Storage:** Never store provider keys in `$:/config/...` wiki tiddlers (which serialize into single-file HTML, git commits, and sync backends). Store keys in **browser-local `localStorage` or IndexedDB** keyed by wiki/origin, with an explicit warning that any same-origin JS plugin can read browser storage (so users should configure **provider spend caps**).
- **Streaming & Cancellation:** Use raw `fetch()` + `ReadableStream` SSE parsing + `AbortController` (no heavy Node-oriented SDKs, avoiding Gemini's `x-stainless-*` CORS rejection).
- **Prompt Caching Economics:** OpenAI, Gemini, and Anthropic all support prefix prompt caching. Keeping the system prompt + tool definitions static and appending tool observations lets a 3-5 step agentic loop reuse cached input tokens at 50-90% lower cost and latency.
- **TiddlyPWA & Offline Compatibility:** TiddlyPWA runs over HTTPS with IndexedDB storage and Service Worker caching. A browser-first plugin works natively inside TiddlyPWA: BM25F and cached vector search work **100% offline**, and LLM asks work whenever online (or via Tailscale/Caddy HTTPS to homelab Ollama).

---

### 2.3 Verdict on Killing the Server

**Verdict: Eliminate the custom Python Familiar server as a required component.**

| What Is Gained | What Is Lost |
|---|---|
| **Zero-ops installation:** Drag `familiar.tid` into any TW5 wiki (single-file HTML, Node.js, TiddlyPWA, TiddlyHost), enter a key or endpoint, and go. | **Shared multi-device vector index:** Each browser/device caches its own embeddings in IndexedDB unless backed by an optional shared cache. |
| **Massive complexity deletion:** Removes ~400 lines of fragile client sync/hashing state, `NoteCache`, `EmbedPrewarmer`, Docker Compose, and the Python stack. | **Mobile offloading for local-only ONNX:** Users refusing cloud embedding APIs on >5k-note wikis cannot comfortably embed locally on a phone. |
| **Vastly richer wiki awareness:** Retrieval sees `$tw.wiki` filters, links, backlinks, tags, and custom fields at zero network cost. | **Server-side secret isolation:** Public or multi-user shared wikis cannot safely use browser-stored BYOK keys. |
| **True offline & TiddlyPWA search:** Instant BM25F + cached semantic search without any backend online. | **Zero-config HTTPS -> plain-HTTP LAN Ollama bridge:** Requires Caddy/Tailscale Serve + `OLLAMA_ORIGINS` (or an optional thin proxy). |
| **Multi-provider freedom:** Direct support for OpenAI, Gemini, Anthropic, OpenRouter, vLLM, Open WebUI, and Ollama. | **Closed-tab heavy ingestion:** Background OCR/PDF/audio extraction while no browser tab is open is not possible purely in-browser. |

---

## Phase 3: Modern AI & RAG Upgrades

### 3.1 TiddlyWiki-Aware Retrieval

Basic "slice raw text -> top-8 cosine -> stuff 24k chars into prompt" throws away everything that makes TiddlyWiki structured. Modernizing retrieval for TW5 rests on four pillars:

#### 1. MIME-Filtered, Section-Aware Indexing (No Main-Thread Freeze)
- **Strict MIME Filter:** Index only text tiddlers (`type` empty, `text/vnd.tiddlywiki`, `text/markdown`, `text/x-markdown`, `text/plain`, `text/html`). Never hash or embed binary images, PDFs, or JSON payloads.
- **Pure-String Worker Normalizer (Critical TW5 Perf Rule):** Calling `$tw.wiki.renderTiddler("text/plain", title)` across 20,000 tiddlers blocks the UI thread for tens of seconds and expands dashboard/transclusion tiddlers into unrelated content. Instead, run a fast pure-string TW5 wikitext normalizer inside the Web Worker (stripping widget markup and formatting while preserving readable text and `[[Display|Target]]` link text). Reserve `$tw.wiki.renderTiddler()` strictly for on-demand single-tiddler reads (`get_tiddler(title, rendered=true)`).
- **Section-Aware Chunking + Contextual Headers:** Split long notes along TW5 (`!`, `!!`, `!!!`) and Markdown (`#`, `##`, `###`) headings into ~1,200-1,800 char chunks (~150 char overlap). Prepend a compact contextual header to each chunk before embedding:
  ```text
  Title: <title> | Tags: <tags> | Modified: <YYYY-MM-DD> | Section: <heading>
  ```
  Apply model-specific asymmetric prefixes (`search_document:` / `search_query:` for Nomic, `task_type` for Gemini).

#### 2. True Hybrid Search (BM25F + Dense Cosine + RRF)
- **Field-Weighted BM25F:** Index `title` (3.0x), `tags` (2.5x), `caption` (2.0x), and `body` (1.0x). Preserve 2-character technical tokens (`AI`, `Go`, `S3`, `DB`, `UI`, `IP`, `PR`) and hyphenated identifiers.
- **Reciprocal Rank Fusion (RRF):** Replace the broken `cos + 0.35 * kw` sum (which yields `135%`) with scale-invariant RRF:
  $$\text{score}(d) = \frac{w_{\text{lex}}}{60 + r_{\text{lex}}(d)} + \frac{w_{\text{vec}}}{60 + r_{\text{vec}}(d)}$$
  Normalize display relevance cleanly to `0-100%` (or show match badges like `Title + Semantic` instead of misleading percentages).
- **Optional Reranking:** When an LLM or rerank endpoint is configured, optionally rerank the top 20-25 RRF candidates down to the final context set.

#### 3. Graph-Aware & Metadata Retrieval
Because retrieval runs inside the browser alongside `$tw.wiki`:
- **1-Hop Graph Expansion:** Pull direct links (`$tw.wiki.getTiddlerLinks(title)`), backlinks (`$tw.wiki.getTiddlerBacklinks(title)`), and shared-tag siblings for top hits, letting the ranker boost tightly clustered notes and pass lightweight neighborhood context ("Linked from: [[Project Alpha]]") to the LLM.
- **Custom Fields & Temporal Signals:** Expose user fields (`project`, `status`, `due`, `author`, `modified`, `created`) to filtering and optional recency decay for journal/task queries ("what did I work on last week?").

#### 4. Agentic Tool-Calling Search (Highest-Leverage Upgrade)
Instead of forcing every query through a single blind lookup (plus a slow serial `_rewrite_query()` call), give the LLM **read-only tools** executed locally in <5 ms inside the browser:

| Tool | Signature | Purpose |
|---|---|---|
| `search_wiki` | `(query, filter?, mode?: "hybrid"\|"lexical"\|"semantic", limit?)` | Runs BM25F + optional vector RRF scoped to an optional TW5 filter. |
| `run_filter` | `(filter, fields?, limit?)` | Executes `$tw.wiki.filterTiddlers(filter)` safely (read-only) to answer counting, tag, date-range, and custom-field queries accurately. |
| `get_tiddler` | `(title, max_chars?, rendered?)` | Reads full text + metadata of specific notes (optionally rendering transclusions/macros for single notes). |
| `get_connections` | `(title)` | Returns outgoing links, backlinks, and sibling notes sharing tags. |
| `list_taxonomy` | `(prefix?, limit?)` | Lists top tags and custom field names so the LLM writes valid TW5 filters without guessing schema. |

- **Guardrails:** Strictly read-only; bounded to max 4-6 tool steps; user-cancellable via `AbortController`; renders a compact collapsible live trace ("Searched 'homelab backups' -> Read 3 notes -> Checked backlinks").
- **Why this wins:** Eliminates `_rewrite_query()` (the LLM naturally formulates multi-turn search queries itself), solves aggregate/structural questions ("How many open tasks tagged `ProjectX` have no due date?"), and works even with **zero vector embeddings**.

---

### 3.2 Beyond Search: 6 High-Value Capabilities

1. **Grounded Answers with Guaranteed Clickable Citations:**
   - Replace the broken `text/markdown` assumption with either native TW5 wikitext output or a tiny built-in Markdown + `[[Tiddler]]` renderer so clickable story-river links work on **every stock TW5 wiki**.
   - Verify cited `[[Title]]` targets against actually retrieved tiddlers and store source pills **per turn** (fixing the global `$:/state/familiar/sources` bug) in both the sidebar and saved `ai-chat` notes.
2. **Semantic Related Notes + Unlinked Mention / Auto-Link Discovery:**
   - Upgrade the InfoPanel "Related" tool to combine hybrid similarity + graph distance while **excluding already-linked tiddlers** so suggestions surface genuinely new connections.
   - Add an "Unlinked mentions" check that spots exact/near matches to existing tiddler titles in the current note with one-click `[[wikilink]]` insertion, plus neighbor-informed tag suggestions.
3. **Cross-Note Synthesis & Scoped Rollups:**
   - One-click **"Synthesize to new note"** over any TW5 filter, tag, or date range (e.g., `[tag[Journal]days:created[-7]]` for a weekly rollup, or `[tag[ProjectA]]` for a status brief).
   - Opens a pre-populated draft tiddler with inline `[[Source]]` citations rather than overwriting user notes.
4. **Natural-Language to TiddlyWiki Filter (Live-Validated):**
   - Translates plain English ("notes tagged recipes modified this month without a rating field") into a TW5 filter expression by first inspecting `list_taxonomy()`.
   - Executes `$tw.wiki.filterTiddlers()` immediately in-browser to verify syntax and show a live match count + preview (auto-retrying once if empty or malformed), with one-click **Apply to Familiar**, **Open in Advanced Search**, or **Copy Filter**.
5. **Convention-Aware Structured Capture / Tiddler Drafting:**
   - Turns rough pasted notes, clips, or quick thoughts into a properly formatted tiddler matching the wiki's existing conventions.
   - Automatically samples 2-3 existing notes with similar tags/structure and uses JSON Schema structured outputs (`{title, tags, fields, text}`) to open a native TW5 edit draft for human approval.
6. **Knowledge Graph Gardening (On-Demand Maintenance):**
   - Optional maintenance view that audits the wiki for: (a) near-duplicate notes (vector cosine > 0.90), (b) orphan tiddlers paired with their top 3 semantic/lexical neighbors, and (c) fragmented/synonym tags (e.g., `k8s` vs `kubernetes`, `todo` vs `tasks`).

---

## Phase 4: Architecture Options, Comparison & Recommendation

### Option A: 100% In-Browser Local (Zero Server, Zero External APIs)

#### 1. Architecture & Data Flow
```text
Browser ($tw.wiki)
  |-- Worker 1: Pure-JS BM25F + IndexedDB Int8/Float32 Vectors + Lazy Transformers.js v3 (WebGPU/WASM)
  |-- Worker 2: WebLLM (WebGPU 1B-4B quantized model) OR Chrome 148+ LanguageModel (Gemini Nano)
  +-- Main Thread: TW5 UI + Tool Executor (run_filter, search_wiki, get_tiddler, get_connections)
```
Everything executes inside the user's browser. Model weights and ONNX runtimes are lazy-fetched once from a pinned CDN (or self-hosted static files) into the Cache API.

#### 2. UX & Setup Experience
Drag `familiar.tid` into TW5 -> click "Download Local Models" -> wait for **1.5-5 GB** download (LLM + embedding model) -> wait for initial indexing -> query fully offline with zero API keys or accounts.

#### 3. Performance & Resource Profile
- **Desktop (16+ GB RAM, WebGPU GPU):** 1k notes index in ~15s; 20k notes in ~3-7 min. LLM consumes **4-8 GB RAM/VRAM** and runs at 15-40 tok/s; noticeable fan/battery draw.
- **Mobile (iOS Safari / Android):** **Broken.** WebLLM immediately OOM-crashes mobile tabs; local ONNX indexing at 20k notes takes 30-100+ min with severe thermal throttling.

#### 4. Trade-offs & Failure Modes
- **Strengths:** Absolute privacy (zero network traffic after download), $0 ongoing cost, works completely offline.
- **Failure Modes:** Unusable on mobile; fragile WebGPU driver differences across browsers; small local 3B models hallucinate TW5 filter syntax and fail multi-step tool calls; Safari 7-day cache eviction wipes gigabytes of cached weights on non-PWA origins.

---

### Option B: Serverless Browser-First + Direct API (Zero Custom Server)

#### 1. Architecture & Data Flow
```text
Browser ($tw.wiki)
  |-- Indexing Worker (w/ main-thread idle fallback):
  |     MIME filter -> Pure-string normalizer -> Section chunker
  |     -> Incremental BM25F + IndexedDB Int8/Float32 Vector Store (RRF + 1-hop graph)
  |-- Embedding Provider (pluggable):
  |     [Default] Direct API (OpenAI / Gemini MRL 512d / OpenRouter / CORS Ollama)
  |     [Optional desktop] Lazy Transformers.js v3 WebGPU/WASM
  +-- LLM Provider (direct fetch SSE + AbortController):
        OpenAI-compatible (OpenAI, Gemini, OpenRouter, Ollama, vLLM) + Anthropic
        Running bounded read-only agentic tool loop against $tw.wiki
```

#### 2. UX & Setup Experience
Drag `familiar.tid` into TW5 -> open Settings -> pick provider (OpenRouter, Gemini, OpenAI, Anthropic, or local Ollama URL) -> paste API key (stored in browser `localStorage`, never in wiki tiddlers) -> **BM25F + agentic chat work immediately (<1s)**; vector embeddings warm quietly in the background (30-90s once for 20k notes via API).

#### 3. Performance & Resource Profile
- **Desktop (1k / 20k notes):** BM25F cold build ~25 ms / ~250 ms; 25k x 512d Int8 vector store = **12.2 MB RAM**, **14 ms** exact scan. Zero local LLM RAM.
- **Mobile / TiddlyPWA (1k / 20k notes):** **Viable and smooth** when using Direct Embedding API + Int8 vectors (12.2 MB RAM fits safely inside iOS tab limits). Only local ONNX embedding is disabled/discouraged on mobile.

#### 4. Trade-offs & Failure Modes
- **Strengths:** Zero custom server to run or maintain; full hybrid + semantic + graph + agentic quality; works offline for search in TiddlyPWA; supports all modern providers.
- **Failure Modes:**
  - HTTPS wikis (TiddlyPWA) cannot call plain-HTTP LAN Ollama due to Mixed Content (requires Caddy/Tailscale Serve HTTPS + `OLLAMA_ORIGINS`).
  - Per-device IndexedDB vector cache (switching from desktop to phone re-embeds once via API, ~$0.05).
  - Safari 7-day eviction on non-PWA origins forces cache rebuilds.
  - BYOK keys in browser storage are unsuitable for public or multi-user shared wikis.

---

### Option C: Agentic Filter/Tool-First (Zero Server, Zero Mandatory Vector Index)

#### 1. Architecture & Data Flow
```text
Browser ($tw.wiki)
  |-- Lightweight Worker (or idle main thread):
  |     MIME filter -> Pure-string normalizer -> Incremental BM25F (~250 ms @ 20k, <10 MB RAM)
  |-- Native $tw.wiki Graph & Filter Engine:
  |     filterTiddlers(), getTiddlerLinks(), getTiddlerBacklinks(), getTiddlersWithTag()
  +-- Direct Browser LLM Client (fetch SSE + Prompt Caching + AbortController):
        Bounded 4-6 step tool loop: search_wiki (BM25F), run_filter, get_tiddler,
        get_connections, list_taxonomy
        (Dense vector index is strictly an optional opt-in plugin layer)
```

#### 2. UX & Setup Experience
**Fastest possible onboarding:** Drag `familiar.tid` into TW5 -> paste provider API key or local endpoint URL -> start asking questions **immediately with zero indexing progress bar, zero model downloads, and zero embedding API setup**.

#### 3. Performance & Resource Profile
- **Desktop & Mobile (1k / 20k notes):** Identical tiny footprint: BM25F builds in ~25 ms (1k) to ~250 ms (20k), consumes **<10 MB RAM**, and executes queries in **<3 ms**. No IndexedDB vector bloat or Safari eviction pain.
- **Latency & Token Profile:** Multi-step tool calls add 1-2 extra LLM round-trips (~2-6s TTFT depending on model), largely offset by provider prompt caching and zero embedding-miss stalls.

#### 4. Trade-offs & Failure Modes
- **Strengths:** Lowest complexity and maintenance burden; unbeatable on mobile/TiddlyPWA; excels at exact, structural, temporal, tag, field, and multi-hop graph queries; zero embedding-model lock-in.
- **Failure Modes:**
  - Pure conceptual/synonym queries with zero lexical overlap ("notes about feeling burned out" when the note only says "exhausted from on-call rotation") require the LLM to guess synonyms across extra tool calls, and can miss dark corners of a 20k-note wiki.
  - "Related Notes" and "Near-Duplicate Gardening" rely on shared tags, links, and BM25F overlap unless the optional vector layer is enabled.

---

### Option D: Modernized Thin Server (Optional Companion)

#### 1. Architecture & Data Flow
```text
Browser ($tw.wiki) -- identical to Option C + Option B by default (zero server required)
        |
        | (Optional: enabled only if user points Settings at a Companion URL)
        v
Thin Companion (~150 lines FastAPI/Node OR Caddy + tiny vector cache)
  |-- 1. TLS / CORS / Auth Proxy -> hides cloud API keys & bridges HTTPS/Safari to LAN Ollama
  +-- 2. Shared Vector Cache API -> GET/PUT (modelId, dim, hash) -> quantized vector blobs
         (NO NoteCache, NO chunking, NO ranking, NO prompt logic on server)
```

#### 2. UX & Setup Experience
Identical to Option C/B out of the box (no server needed). Power users who run a homelab (`lab-cc`) or share a multi-user wiki can optionally deploy one tiny container (or a Caddyfile snippet) and paste its URL in Settings to unlock shared multi-device vector caching and server-held keys.

#### 3. Performance & Resource Profile
- **Desktop & Mobile:** Same fast in-browser BM25F + Int8 vector scan as Option B, except opening a second device (e.g., phone) downloads pre-computed Int8 vectors by hash in ~2-5 seconds instead of re-embedding.

#### 4. Trade-offs & Failure Modes
- **Strengths:** Solves every single edge case lost by killing the server (Safari -> LAN Ollama Mixed Content, multi-device warm vector sync, public/shared wiki key isolation) while keeping 95% of users server-free and deleting `note_cache.py`, `prewarm.py`, and `app/ai.py`.
- **Failure Modes:** Still leaves a small server artifact to version, document, and containerize (though an order of magnitude smaller than v0.18).

---

### Comparison Matrix

| Criterion | Current (v0.18) | Option A: 100% In-Browser Local | Option B: Serverless + Direct API | Option C: Agentic Tool-First | Option D: Browser-First + Thin Companion |
|---|---|---|---|---|---|
| **Setup Friction** | High (Docker + Ollama + `.env` + sync) | Medium (1.5-5 GB model downloads) | **Low** (drag plugin + API key) | **Lowest** (drag plugin + key, zero indexing) | **Low** (zero-server default; opt-in companion) |
| **Retrieval Quality** | Basic (2k slices, broken hybrid, no graph) | Fair-Good (weak 3B tool calling) | **Very High** (BM25F + Dense + RRF + Graph + Tools) | **High** (top structural/graph; weaker pure synonyms) | **Very High** |
| **New Capabilities** | Basic Q&A + 4 regex cmds | Limited (3B models fail structured/filter tasks) | **Full** (all 6 capabilities) | **Full** (except vector-based dedup gardening) | **Full** |
| **Privacy / Local-First Fit** | Good (LAN Ollama + Gemini) | **Maximum** (zero external calls) | High (BYOK or CORS local Ollama) | High (BYOK or CORS local Ollama) | **Highest Flexible** (local LAN + BYOK + shared-wiki safe) |
| **Mobile / TiddlyPWA Viability** | Good (server does work) | **Broken** (OOM crashes, thermal throttle) | **Good** (Direct API + 12 MB Int8 cache) | **Excellent** (<10 MB RAM, instant) | **Excellent** (instant warm sync across devices) |
| **Maintenance Burden** | High (Python + SQLite + 400L sync + ES5 monolith) | Medium-High (WebGPU/WASM breakage) | **Low** (single TypeScript plugin codebase) | **Lowest** (no vector store or embedding adapters) | Low-Medium (TS plugin + optional ~150L proxy) |

---

### Primary Recommendation & Phased Roadmap

**Primary Recommendation: Build Option C first, then layer Option B as an optional semantic module, with Caddy/Tailscale (or Option D's thin proxy) as an opt-in escape hatch.**

Why this progression is the strongest architectural fit for `tiddlywiki-familiar`:
1. **Immediate value with zero infrastructure:** Option C eliminates the custom server immediately, delivers a massive leap in answer quality via `$tw.wiki` filters, links/backlinks, and BM25F, and works cleanly on desktop, mobile, single-file `file://`, and TiddlyPWA with zero indexing wait.
2. **Clean separation of concerns:** Making dense embeddings an optional plug-in layer (Option B) means users who want zero-cost/zero-setup Q&A never pay embedding complexity, while power users with 5k-25k notes get true RRF hybrid search and semantic gardening via Direct Embedding API (512d Matryoshka + Int8 IndexedDB) or desktop Transformers.js.
3. **Homelab compatibility without maintaining a RAG backend:** Because `docker-compose.yml` already runs Caddy on `lab-cc`, documenting a 10-line Caddy/Tailscale recipe for HTTPS + `OLLAMA_ORIGINS` solves LAN Ollama access immediately - and if multi-device shared vector sync or server-held keys are still wanted later, Option D adds only a ~150-line proxy/cache instead of a full RAG server.

#### Phased Roadmap

- **Phase 1: Modular Foundation & Direct Providers (Serverless Parity)**
  - Replace the 1,417-line ES5 `startup.js` monolith with modular TypeScript bundled via `esbuild` into `familiar.tid`, backed by Vitest unit tests.
  - Build a lightweight, raw-`fetch()` direct LLM client supporting OpenAI-compatible endpoints (OpenAI, Gemini `/v1beta/openai/`, OpenRouter, Ollama, vLLM) and Anthropic (`anthropic-dangerous-direct-browser-access`), with SSE streaming and `AbortController` cancellation.
  - Move API keys from `$:/config/...` tiddlers to browser-local `localStorage` with spend-cap guidance.
  - Fix stock-TW5 rendering (built-in lightweight Markdown + `[[Tiddler]]` wikilink renderer or native wikitext), per-turn source pills, per-note loading state isolation, and unrendered `$:/state/familiar/summary-error`.
  - Run real-browser verification on `file://` (Chrome, Safari, Firefox) for Blob Workers, IndexedDB, and live `stream: true` CORS.

- **Phase 2: TiddlyWiki-Aware BM25F, Graph & Agentic Tools (Option C)**
  - Implement strict text-MIME filtering, a fast pure-string TW5 wikitext normalizer, and section-aware chunking inside a Web Worker (with main-thread idle fallback).
  - Build the incremental field-weighted BM25F index hooked into `$tw.wiki` `"change"` events.
  - Ship the bounded, read-only agentic tool loop (`search_wiki`, `run_filter`, `get_tiddler`, `get_connections`, `list_taxonomy`) with collapsible live tool trace; retire `_rewrite_query()`.
  - Expand `tests/eval/` from 17 short notes to 50-100 realistic queries covering synonyms, multi-chunk notes, binary-tiddler resistance, tags/fields, and backlinks.

- **Phase 3: Optional Semantic Vector Layer (Option B)**
  - Add IndexedDB vector persistence (`Int8Array` default / `Float32Array` option) keyed by `(wikiId, modelId, dim, contentHash)` with `navigator.storage.persist()`.
  - Support Direct Embedding APIs (OpenAI `text-embedding-3-small` / Gemini `gemini-embedding-001` at 512d, OpenRouter, CORS Ollama) and optional desktop-only lazy-loaded Transformers.js v3 WebGPU/WASM.
  - Fuse BM25F + dense cosine with RRF and 1-hop graph boost; fix score display (`0-100%` or match badges).

- **Phase 4: New Capabilities & Optional Companion (Option D / Decommission Legacy Server)**
  - Migrate Summarize, Tags, Tasks, and Digest to JSON Schema structured outputs.
  - Ship NL-to-Filter (live-validated), Cross-Note Synthesis ("Synthesize to new note"), Convention-Aware Drafting, Unlinked Mentions / Auto-Linking, and Knowledge Graph Gardening.
  - Document Caddy/Tailscale HTTPS+CORS recipe for homelab Ollama; optionally replace `app/` with a ~150-line thin proxy + shared vector cache, deprecating `note_cache.py`, `prewarm.py`, and `app/ai.py`.

---

## Open Questions Before Locking In the Design

1. **Primary LLM & Embedding Providers:** Do you primarily expect to use cloud APIs (Gemini, OpenRouter, OpenAI, Anthropic), your homelab Ollama instance (`lab-cc`), or a mix of both?
2. **Mobile & TiddlyPWA Priority:** How important is first-class iOS Safari / TiddlyPWA support (including reaching homelab Ollama from mobile)?
3. **Wiki Hosting & Security Model:** Are your target wikis strictly personal single-user wikis (where browser-local BYOK keys are safe), or do you also run shared/public wikis that require server-side API keys?
4. **LAN Ollama Bridging Preference:** For HTTPS wikis calling local Ollama, are you happy fronting Ollama via Caddy (already in `docker-compose.yml`) or Tailscale Serve with `OLLAMA_ORIGINS`, or do you want an optional thin companion proxy maintained in this repo?
5. **Markdown & Citation Rendering:** Should the plugin remain zero-dependency on stock TW5 (bundling a tiny Markdown + `[[wikilink]]` renderer or prompting native TW5 wikitext), or assume `$:/plugins/tiddlywiki/markdown` is always installed?

---

## Verification Gaps to Close in Phase 1

1. **Physical iOS Safari Memory Profiling:** WebGPU/ONNX OOM behavior and Safari 7-day ITP eviction were assessed from browser specs and field reports rather than profiled on a physical iPhone with a 20k-tiddler DOM.
2. **`file://` Browser Compatibility Matrix:** `Origin: null` CORS is verified live, but Blob Web Workers, dynamic CDN `import()`, and IndexedDB persistence on `file://` vary across Chrome, Safari, and Firefox and need a real-browser smoke matrix before finalizing Worker fallback rules.
3. **Authenticated `stream: true` + Tool-Calling Smoke Test:** Live probes verified `ACAO` headers on `OPTIONS` and `POST` (`400`/`401`); Phase 1 should run an authenticated end-to-end `text/event-stream` + tool-call check per provider.
4. **Expanded Retrieval Baseline:** `scripts/eval_retrieval.py` was not run against live Ollama; Phase 2 should expand `tests/eval/` first to measure before/after recall objectively.
