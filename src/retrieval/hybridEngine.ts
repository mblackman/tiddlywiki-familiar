import type {
  RetrievalEngine,
  RetrievedNote,
  SearchHit,
  SearchOptions,
  SearchResult
} from "../types/retrieval";
import type { TwWiki } from "../types/tw";
import { DirectEmbedClient, type EmbeddingConfig } from "../embeddings/embedClient";
import { Int8VectorStore, contentHashHex } from "../embeddings/vectorStore";
import { extractTags, isIndexableTiddler } from "./mimeFilter";
import { detectFilterError } from "../ask/wikiTools";
import { buildContextualChunkHeader, normalizeWikitext } from "./wikitextNormalizer";

export interface VectorIndexProgress {
  state: "idle" | "indexing" | "ready" | "error";
  indexed: number;
  total: number;
  message?: string;
}

export interface HybridEngineOptions {
  wiki: TwWiki;
  lexical: RetrievalEngine;
  vectorStore: Int8VectorStore;
  isEmbeddingsEnabled: () => boolean;
  getEmbeddingConfig: () => EmbeddingConfig;
  fetchFn?: typeof fetch;
  onProgress?: (p: VectorIndexProgress) => void;
}

const RRF_K = 60;

export function fuseReciprocalRank(
  lexicalHits: SearchHit[],
  vectorHits: Array<{ title: string; cosine: number }>,
  opts?: { wLex?: number; wVec?: number; limit?: number }
): Array<{ title: string; score: number; snippet: string; matchedFields: string[] }> {
  const wLex = opts?.wLex ?? 1.0;
  const wVec = opts?.wVec ?? 1.2;
  const limit = opts?.limit ?? 10;

  const scores = new Map<string, { rrf: number; snippet: string; fields: Set<string> }>();

  lexicalHits.forEach((hit, idx) => {
    const entry = scores.get(hit.title) ?? {
      rrf: 0,
      snippet: hit.snippet,
      fields: new Set<string>()
    };
    entry.rrf += wLex / (RRF_K + idx + 1);
    for (const f of hit.matchedFields ?? []) entry.fields.add(f);
    if (!entry.snippet && hit.snippet) entry.snippet = hit.snippet;
    scores.set(hit.title, entry);
  });

  vectorHits.forEach((hit, idx) => {
    const entry = scores.get(hit.title) ?? {
      rrf: 0,
      snippet: "",
      fields: new Set<string>()
    };
    entry.rrf += wVec / (RRF_K + idx + 1);
    entry.fields.add("semantic");
    scores.set(hit.title, entry);
  });

  const sorted = Array.from(scores.entries())
    .sort((a, b) => b[1].rrf - a[1].rrf || a[0].localeCompare(b[0]))
    .slice(0, limit);

  const maxRrf = sorted[0]?.[1].rrf ?? 1;
  return sorted.map(([title, info]) => ({
    title,
    score: Math.min(1, Math.max(0, info.rrf / Math.max(maxRrf, 0.0001))),
    snippet: info.snippet,
    matchedFields: Array.from(info.fields)
  }));
}

export class HybridRetrievalEngine implements RetrievalEngine {
  private readonly wiki: TwWiki;
  private readonly lexical: RetrievalEngine;
  private readonly store: Int8VectorStore;
  private readonly isEnabled: () => boolean;
  private readonly getConfig: () => EmbeddingConfig;
  private readonly fetchFn?: typeof fetch;
  private readonly onProgress?: (p: VectorIndexProgress) => void;

  constructor(opts: HybridEngineOptions) {
    this.wiki = opts.wiki;
    this.lexical = opts.lexical;
    this.store = opts.vectorStore;
    this.isEnabled = opts.isEmbeddingsEnabled;
    this.getConfig = opts.getEmbeddingConfig;
    this.fetchFn = opts.fetchFn;
    this.onProgress = opts.onProgress;
  }

  private buildEmbedPayload(title: string): { text: string; hash: string } | null {
    const tid = this.wiki.getTiddler(title);
    if (!isIndexableTiddler(tid)) return null;
    const header = buildContextualChunkHeader({
      title,
      tags: extractTags(tid!),
      modified: tid!.fields.modified ? String(tid!.fields.modified).slice(0, 10) : undefined
    });
    const body = normalizeWikitext(String(tid!.fields.text || "")).slice(0, 3500);
    const full = `${header}\n\n${body}`.trim();
    return { text: full, hash: contentHashHex(full) };
  }

  async indexWikiVectors(signal?: AbortSignal): Promise<VectorIndexProgress> {
    const cfg = this.getConfig();
    await this.store.open(cfg.model, cfg.dimensions);
    const client = new DirectEmbedClient(cfg, this.fetchFn);

    const titles = this.wiki.filterTiddlers("[!is[system]!has[draft.of]]");
    const liveTitles = new Set<string>();
    const pending: Array<{ title: string; text: string; hash: string }> = [];
    let totalIndexable = 0;

    for (const title of titles) {
      const payload = this.buildEmbedPayload(title);
      if (!payload) continue;
      liveTitles.add(title);
      totalIndexable++;
      if (!this.store.hasFresh(title, payload.hash)) {
        pending.push({ title, text: payload.text, hash: payload.hash });
      }
    }

    // Prune deleted or non-indexable tiddlers from the vector store.
    for (const cachedTitle of this.store.titles()) {
      if (!liveTitles.has(cachedTitle)) {
        await this.store.remove(cachedTitle);
      }
    }

    let indexed = totalIndexable - pending.length;
    const emit = (state: VectorIndexProgress["state"], message?: string) => {
      const p: VectorIndexProgress = { state, indexed, total: totalIndexable, message };
      this.onProgress?.(p);
      return p;
    };

    emit("indexing", `Embedding ${pending.length} note(s)...`);

    const batchSize = 32;
    try {
      for (let i = 0; i < pending.length; i += batchSize) {
        if (signal?.aborted) break;
        const batch = pending.slice(i, i + batchSize);
        const vecs = await client.embedBatch(
          batch.map((b) => b.text),
          "document",
          signal
        );
        for (let j = 0; j < batch.length; j++) {
          const item = batch[j];
          const vec = vecs[j];
          if (item && vec) {
            await this.store.put(item.title, item.hash, vec);
            indexed++;
          }
        }
        emit("indexing", `Indexed ${indexed} / ${totalIndexable} notes`);
      }
      return emit("ready", `Indexed ${indexed} / ${totalIndexable} notes (${cfg.model})`);
    } catch (err) {
      return emit("error", err instanceof Error ? err.message : String(err));
    }
  }

  async clearVectorCache(): Promise<void> {
    await this.store.clear();
    this.onProgress?.({ state: "idle", indexed: 0, total: 0, message: "Vector cache cleared." });
  }

  async search(query: string, opts?: SearchOptions): Promise<SearchResult> {
    const limit = opts?.limit ?? 10;
    const lexRes = await this.lexical.search(query, {
      filter: opts?.filter,
      limit: Math.max(limit * 2, 20),
      excludeTitle: opts?.excludeTitle
    });

    if (!this.isEnabled()) {
      return { ...lexRes, results: lexRes.results.slice(0, limit) };
    }

    try {
      const cfg = this.getConfig();
      await this.store.open(cfg.model, cfg.dimensions);
      if (this.store.size === 0) {
        return { ...lexRes, results: lexRes.results.slice(0, limit) };
      }

      const client = new DirectEmbedClient(cfg, this.fetchFn);
      const [qVec] = await client.embedBatch([query], "query");
      if (!qVec) {
        return { ...lexRes, results: lexRes.results.slice(0, limit) };
      }

      let allowed: Set<string> | undefined;
      if (opts?.filter?.trim()) {
        const matched = this.wiki.filterTiddlers(opts.filter.trim());
        allowed = detectFilterError(matched) ? new Set<string>() : new Set(matched);
      }
      const vecHits = this.store.search(qVec, {
        limit: Math.max(limit * 2, 20),
        allowedTitles: allowed,
        excludeTitle: opts?.excludeTitle
      });

      const fused = fuseReciprocalRank(lexRes.results, vecHits, { limit });
      const results: SearchHit[] = fused.map((item) => {
        let snippet = item.snippet;
        if (!snippet) {
          const tid = this.wiki.getTiddler(item.title);
          snippet = normalizeWikitext(String(tid?.fields.text || "")).slice(0, 200);
        }
        return {
          title: item.title,
          score: item.score,
          snippet,
          matchedFields: item.matchedFields
        };
      });

      return {
        results,
        totalCandidates: lexRes.totalCandidates,
        truncated: false
      };
    } catch {
      // Graceful degradation: always fall back to BM25F if embedding API fails or is offline.
      return { ...lexRes, results: lexRes.results.slice(0, limit) };
    }
  }

  async retrieveForAsk(
    query: string,
    opts?: { filter?: string; topK?: number; maxCharsPerNote?: number; maxTotalChars?: number }
  ): Promise<{ notes: RetrievedNote[]; totalCandidates: number; truncated: boolean }> {
    if (!this.isEnabled()) {
      return this.lexical.retrieveForAsk(query, opts);
    }
    const topK = opts?.topK ?? 8;
    const maxCharsPerNote = opts?.maxCharsPerNote ?? 4000;
    const maxTotalChars = opts?.maxTotalChars ?? 24000;
    const searchRes = await this.search(query, { filter: opts?.filter, limit: topK });
    let hits = searchRes.results;
    if (hits.length === 0 && opts?.filter && opts.filter.trim()) {
      const matched = this.wiki.filterTiddlers(opts.filter.trim());
      const allowed = detectFilterError(matched)
        ? []
        : matched
            .filter((t) => isIndexableTiddler(this.wiki.getTiddler(t), { allowSystem: true }))
            .slice(0, topK);
      hits = allowed.map((title) => ({ title, score: 1, snippet: "" }));
    }
    const notes: RetrievedNote[] = [];
    let totalChars = 0;
    let truncated = false;

    for (const hit of hits) {
      const tid = this.wiki.getTiddler(hit.title);
      if (!tid) continue;
      const rawText = String(tid.fields.text || "");
      const remaining = maxTotalChars - totalChars;
      if (remaining <= 100) {
        truncated = true;
        break;
      }
      const allowed = Math.min(maxCharsPerNote, remaining);
      const text = rawText.slice(0, allowed);
      if (rawText.length > allowed) truncated = true;
      totalChars += text.length;
      notes.push({
        title: hit.title,
        text,
        tags: extractTags(tid),
        score: hit.score,
        modified: tid.fields.modified ? String(tid.fields.modified).slice(0, 10) : undefined
      });
    }

    return { notes, totalCandidates: searchRes.totalCandidates, truncated };
  }

  async related(title: string, limit = 5): Promise<SearchResult> {
    const lexRelated = await this.lexical.related(title, Math.max(limit * 2, 10));
    if (!this.isEnabled()) {
      return { ...lexRelated, results: lexRelated.results.slice(0, limit) };
    }
    try {
      const cfg = this.getConfig();
      await this.store.open(cfg.model, cfg.dimensions);
      const payload = this.buildEmbedPayload(title);
      if (!payload || this.store.size === 0) {
        return { ...lexRelated, results: lexRelated.results.slice(0, limit) };
      }
      const cached = this.store.get(title);
      let vecHits: Array<{ title: string; cosine: number }>;
      if (cached && cached.hash === payload.hash) {
        // Reuse cached Int8 vector with zero network call.
        vecHits = this.store.searchByInt8(cached.int8, {
          limit: Math.max(limit * 3, 15),
          excludeTitle: title
        });
      } else {
        const client = new DirectEmbedClient(cfg, this.fetchFn);
        const [qVec] = await client.embedBatch([payload.text], "document");
        if (!qVec) return { ...lexRelated, results: lexRelated.results.slice(0, limit) };
        vecHits = this.store.search(qVec, { limit: Math.max(limit * 3, 15), excludeTitle: title });
      }
      const alreadyConnected = new Set<string>([
        ...(this.wiki.getTiddlerLinks?.(title) ?? []),
        ...(this.wiki.getTiddlerBacklinks?.(title) ?? [])
      ]);
      const unlinkedVec = vecHits.filter((h) => !alreadyConnected.has(h.title));
      const fused = fuseReciprocalRank(
        lexRelated.results.filter((h) => !alreadyConnected.has(h.title)),
        unlinkedVec,
        { limit }
      );
      if (fused.length === 0) {
        return { ...lexRelated, results: lexRelated.results.slice(0, limit) };
      }
      return {
        results: fused.map((f) => ({
          title: f.title,
          score: f.score,
          snippet: f.snippet,
          matchedFields: f.matchedFields
        })),
        totalCandidates: lexRelated.totalCandidates,
        truncated: false
      };
    } catch {
      return { ...lexRelated, results: lexRelated.results.slice(0, limit) };
    }
  }

  dispose(): void {
    this.lexical.dispose?.();
  }
}
