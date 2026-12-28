# Familiar (`tiddlywiki-familiar`)

A **100% serverless, browser-first AI companion** for TiddlyWiki 5.3+. Drag `familiar.tid` into any single-file HTML wiki, Node.js wiki, or TiddlyPWA installation - no custom backend server, Docker stack, or note-sync middleware required.

## Highlights

- **Direct Browser-to-Provider Streaming:** Talks directly to **Google Gemini** (native REST), **OpenAI**, **OpenRouter**, or **OpenAI-compatible local endpoints** (Ollama, vLLM, Open WebUI) via raw `fetch()` SSE with live **Stop / Cancel** (`AbortController`).
- **TiddlyWiki-Aware Retrieval (Zero Mandatory Embeddings, Zero Idle Overhead):**
  - Strict text-MIME filtering (ignores base64 images, PDFs, JSON, and drafts).
  - Lazy-initialized field-weighted **BM25F** running inside an inline Blob Web Worker (with automatic main-thread idle fallback for `file://` / strict CSP) so normal reading/editing sessions pay zero startup cost.
  - **Upgraded Local Search (Zero LLM):** Debounced as-you-type search, `Title` / `Tag` / `Body` / `Semantic` match badges, "Open matches in Story" and "AdvancedSearch" handoffs, plus a customizable global keyboard shortcut (`alt-shift-F`).
  - **Pre-seeded Turn 1 + Scoped Read-Only Agentic Tools:** Fast local BM25F answers simple questions in 1 LLM call, while complex filter, counting, field, and backlink questions use 5 read-only `$tw.wiki` tools (`search_wiki`, `run_filter`, `get_tiddler`, `get_connections`, `list_taxonomy`) capped at 5 steps, strictly blocking `$:/` system tiddlers and honoring any active sidebar filter.
  - **Optional Semantic Vector Layer:** Opt-in Direct Embedding API (Gemini / OpenAI 512d Matryoshka or local Ollama) cached locally as compact **Int8** vectors in IndexedDB and fused with BM25F via **Reciprocal Rank Fusion (RRF)**.
- **Native TW5 WikiText & Clickable Citations:** Prompts and renders native TiddlyWiki 5.3+ WikiText with inline `[[Tiddler]]` links and per-turn source pills - works on stock TW5 with zero Markdown plugin dependency.
- **Beyond Q&A:** Single-note summaries (with ViewToolbar inline summary callout), tag suggestions, task extraction, unlinked-first related notes, **Unlinked Mentions** one-click auto-linking, live-validated **NL-to-Filter**, **Cross-Note Synthesis**, and an on-demand local **Wiki Health** tiddler (orphan notes with BM25F neighbor link suggestions, plural/fragmented tag merger, and orphan chat-turn cleanup). Additional helpers (`draftFromRoughNote`, `generate(title, "title")`) are also exposed on `$tw.Familiar`.
- **Privacy & Key Hygiene:** API keys are stored strictly in browser-local `localStorage` scoped by `origin + pathname` (never inside wiki tiddlers), with an optional browser-local device override so desktop can use local Ollama while mobile uses Gemini.

## Quick Start

1. Download `familiar.tid` from the latest Release (or build it locally with `npm run build-plugin`) and drag it into your TiddlyWiki, then save and reload.
2. Open **Control Panel -> Settings -> Familiar**.
3. Choose a provider (default: **Google Gemini** with `gemini-2.5-flash-lite`), paste your API key (we recommend setting a provider spend cap), and click **Save key** and **Test connection**.
4. Open the **Familiar** sidebar tab to ask questions, search notes, translate natural language into filters, or synthesize note sets.

### Using Local Ollama Over HTTPS (e.g. TiddlyPWA)

Browsers block `https://` pages from calling plain `http://` LAN endpoints (Mixed Content). To reach local Ollama from an HTTPS wiki:

1. Set `OLLAMA_ORIGINS="https://your-wiki.example"` (or `*`) on your Ollama host.
2. Terminate TLS in front of Ollama using **Tailscale Serve** (`tailscale serve --bg http://127.0.0.1:11434`) or **Caddy**:
   ```caddyfile
   ollama.lab.cc {
       reverse_proxy 127.0.0.1:11434
   }
   ```
3. In Familiar Settings (or under **Optional Browser-Local Device Override**), select **OpenAI-Compatible**, set Base URL to `https://ollama.lab.cc/v1`, and leave the API key blank.

## Development & Testing

```bash
npm install
npm run typecheck      # TypeScript strict checks
npm test               # Vitest unit and seam test suite
npm run build-plugin   # Bundles inline Worker + startup.js -> build/familiar.tid
npm run dev            # Launches local demo/ TiddlyWiki at http://127.0.0.1:8080
```

See [docs/proposals/familiar-modernization-review.md](docs/proposals/familiar-modernization-review.md) for the full architectural review and benchmarks.
