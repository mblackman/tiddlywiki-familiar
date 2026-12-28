import type {
  RetrievalEngine,
  RetrievedNote,
  SearchHit,
  SearchOptions,
  SearchResult
} from "../types/retrieval";
import type { TwTiddler, TwWiki } from "../types/tw";
import { Bm25FIndex, type Bm25Document, type Bm25Hit } from "./bm25f";
import { extractTags, isIndexableTiddler } from "./mimeFilter";

declare const __FAMILIAR_WORKER_SOURCE__: string | undefined;

function toBm25Doc(tid: TwTiddler): Bm25Document {
  return {
    title: tid.fields.title,
    text: String(tid.fields.text || ""),
    tags: extractTags(tid),
    caption: tid.fields.caption ? String(tid.fields.caption) : undefined,
    modified: tid.fields.modified ? String(tid.fields.modified) : undefined
  };
}

function formatModified(value: unknown): string | undefined {
  if (!value) return undefined;
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  const s = String(value).trim();
  if (/^\d{8}/.test(s)) {
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  }
  return s || undefined;
}

interface PendingRpc {
  resolve: (data: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

export class Bm25WorkerEngine implements RetrievalEngine {
  private readonly wiki: TwWiki;
  private worker: Worker | null = null;
  private workerUrl: string | null = null;
  private readonly fallbackIndex = new Bm25FIndex();
  private readonly pending = new Map<number, PendingRpc>();
  private nextId = 1;
  private readyPromise: Promise<void>;
  private usingWorker = false;
  private indexedCount = 0;

  constructor(wiki: TwWiki, opts?: { disableWorker?: boolean }) {
    this.wiki = wiki;
    if (!opts?.disableWorker) {
      this.tryStartWorker();
    }
    this.readyPromise = this.initialIndex();
    this.bindWikiChanges();
  }

  get isWorkerActive(): boolean {
    return this.usingWorker;
  }

  private tryStartWorker(): void {
    try {
      const source =
        typeof __FAMILIAR_WORKER_SOURCE__ === "string" ? __FAMILIAR_WORKER_SOURCE__ : "";
      if (!source || typeof Worker === "undefined" || typeof Blob === "undefined" || typeof URL === "undefined") {
        return;
      }
      const blob = new Blob([source], { type: "application/javascript" });
      const url = URL.createObjectURL(blob);
      const w = new Worker(url);
      w.onmessage = (ev: MessageEvent<{ id: number; ok: boolean; error?: string } & Record<string, unknown>>) => {
        const msg = ev.data;
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.ok) entry.resolve(msg);
        else entry.reject(new Error(msg.error || "Worker error"));
      };
      w.onerror = () => {
        // Fallback transparently to main-thread BM25F if Worker crashes or CSP blocks it.
        this.teardownWorker();
      };
      this.worker = w;
      this.workerUrl = url;
      this.usingWorker = true;
    } catch {
      this.teardownWorker();
    }
  }

  private teardownWorker(): void {
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // ignore
      }
      this.worker = null;
    }
    if (this.workerUrl) {
      try {
        URL.revokeObjectURL(this.workerUrl);
      } catch {
        // ignore
      }
      this.workerUrl = null;
    }
    this.usingWorker = false;
    for (const p of this.pending.values()) {
      p.reject(new Error("Worker unavailable"));
    }
    this.pending.clear();
  }

  private callWorker(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.worker || !this.usingWorker) {
      return Promise.reject(new Error("Worker unavailable"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.worker!.postMessage({ ...payload, id });
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async initialIndex(): Promise<void> {
    const titles = this.wiki.filterTiddlers("[!is[system]!has[draft.of]]");
    const docs: Bm25Document[] = [];
    for (const title of titles) {
      const tid = this.wiki.getTiddler(title);
      if (isIndexableTiddler(tid)) {
        docs.push(toBm25Doc(tid!));
      }
    }

    this.indexedCount = docs.length;

    if (this.usingWorker) {
      try {
        await this.callWorker({ type: "bulkUpsert", docs });
        return;
      } catch {
        this.teardownWorker();
      }
    }

    // Main-thread idle-sliced fallback (zero jank even on 20k notes)
    const sliceSize = 250;
    for (let i = 0; i < docs.length; i += sliceSize) {
      const slice = docs.slice(i, i + sliceSize);
      for (const doc of slice) this.fallbackIndex.upsert(doc);
      if (i + sliceSize < docs.length && typeof requestIdleCallback === "function") {
        await new Promise<void>((r) => requestIdleCallback(() => r()));
      }
    }
  }

  private bindWikiChanges(): void {
    this.wiki.addEventListener("change", (changes) => {
      for (const title in changes) {
        if (title.startsWith("$:/")) continue;
        const change = changes[title];
        if (!change) continue;
        if (change.deleted) {
          if (this.usingWorker) {
            void this.callWorker({ type: "remove", title }).catch(() => {
              this.fallbackIndex.remove(title);
            });
          } else {
            this.fallbackIndex.remove(title);
          }
          continue;
        }
        const tid = this.wiki.getTiddler(title);
        if (!isIndexableTiddler(tid)) {
          if (this.usingWorker) {
            void this.callWorker({ type: "remove", title }).catch(() => {
              this.fallbackIndex.remove(title);
            });
          } else {
            this.fallbackIndex.remove(title);
          }
          continue;
        }
        const doc = toBm25Doc(tid!);
        if (this.usingWorker) {
          void this.callWorker({ type: "upsert", doc }).catch(() => {
            this.fallbackIndex.upsert(doc);
          });
        } else {
          this.fallbackIndex.upsert(doc);
        }
      }
    });
  }

  private resolveAllowedTitles(filter?: string): string[] | undefined {
    const trimmed = (filter || "").trim();
    if (!trimmed) return undefined;
    const matched = this.wiki.filterTiddlers(trimmed);
    const out: string[] = [];
    for (const title of matched) {
      const tid = this.wiki.getTiddler(title);
      if (isIndexableTiddler(tid, { allowSystem: true })) {
        out.push(title);
      }
    }
    return out;
  }

  async search(query: string, opts?: SearchOptions): Promise<SearchResult> {
    await this.readyPromise;
    const limit = opts?.limit ?? 10;
    const allowedTitles = this.resolveAllowedTitles(opts?.filter);

    let hits: Bm25Hit[] = [];
    if (this.usingWorker) {
      try {
        const res = await this.callWorker({
          type: "search",
          query,
          limit,
          allowedTitles,
          excludeTitle: opts?.excludeTitle
        });
        hits = (res.hits as Bm25Hit[]) ?? [];
      } catch {
        this.teardownWorker();
        await this.initialIndex();
      }
    }
    if (!this.usingWorker) {
      hits = this.fallbackIndex.search(query, {
        limit,
        allowedTitles: allowedTitles ? new Set(allowedTitles) : undefined,
        excludeTitle: opts?.excludeTitle
      });
    }

    const results: SearchHit[] = hits.map((h) => ({
      title: h.title,
      score: h.score,
      snippet: h.snippet,
      matchedFields: h.matchedFields
    }));

    return {
      results,
      totalCandidates: allowedTitles
        ? allowedTitles.length
        : this.usingWorker
          ? this.indexedCount
          : this.fallbackIndex.size,
      truncated: false
    };
  }

  async retrieveForAsk(
    query: string,
    opts?: { filter?: string; topK?: number; maxCharsPerNote?: number; maxTotalChars?: number }
  ): Promise<{ notes: RetrievedNote[]; totalCandidates: number; truncated: boolean }> {
    const topK = opts?.topK ?? 8;
    const maxCharsPerNote = opts?.maxCharsPerNote ?? 4000;
    const maxTotalChars = opts?.maxTotalChars ?? 24000;

    const searchRes = await this.search(query, { filter: opts?.filter, limit: topK });
    let hits = searchRes.results;

    if (hits.length === 0 && opts?.filter && opts.filter.trim()) {
      const allowed = (this.resolveAllowedTitles(opts.filter) ?? []).slice(0, topK);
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
        modified: formatModified(tid.fields.modified)
      });
    }

    return { notes, totalCandidates: searchRes.totalCandidates, truncated };
  }

  async related(title: string, limit = 5): Promise<SearchResult> {
    await this.readyPromise;
    const target = this.wiki.getTiddler(title);
    if (!target) return { results: [], totalCandidates: 0, truncated: false };

    const targetTags = extractTags(target);
    const querySeed = `${title} ${targetTags.join(" ")} ${String(target.fields.text || "").slice(0, 600)}`;
    const lexical = await this.search(querySeed, { limit: limit * 3, excludeTitle: title });

    const links = new Set(this.wiki.getTiddlerLinks?.(title) ?? []);
    const backlinks = new Set(this.wiki.getTiddlerBacklinks?.(title) ?? []);
    const targetTagSet = new Set(targetTags.map((t) => t.toLowerCase()));

    const scoreMap = new Map<string, { score: number; snippet: string }>();
    for (const hit of lexical.results) {
      scoreMap.set(hit.title, { score: hit.score, snippet: hit.snippet });
    }

    // 1-hop graph boost (links, backlinks, shared tags)
    const graphNeighbors = new Set<string>([...links, ...backlinks]);
    for (const tag of targetTags) {
      for (const sibling of this.wiki.getTiddlersWithTag?.(tag) ?? []) {
        if (sibling !== title) graphNeighbors.add(sibling);
      }
    }

    for (const neighbor of graphNeighbors) {
      if (neighbor === title) continue;
      const tid = this.wiki.getTiddler(neighbor);
      if (!isIndexableTiddler(tid)) continue;
      const prev = scoreMap.get(neighbor) ?? {
        score: 0,
        snippet: String(tid!.fields.text || "").replace(/\s+/g, " ").trim().slice(0, 180)
      };
      let boost = 0;
      if (links.has(neighbor) || backlinks.has(neighbor)) boost += 0.35;
      const sharedTags = extractTags(tid!).filter((t) => targetTagSet.has(t.toLowerCase())).length;
      boost += Math.min(sharedTags, 3) * 0.2;
      scoreMap.set(neighbor, { score: prev.score + boost, snippet: prev.snippet });
    }

    const sorted = Array.from(scoreMap.entries())
      .sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]))
      .slice(0, limit);
    const maxScore = sorted[0]?.[1].score ?? 1;

    return {
      results: sorted.map(([t, info]) => ({
        title: t,
        score: Math.min(1, Math.max(0, info.score / Math.max(maxScore, 0.0001))),
        snippet: info.snippet
      })),
      totalCandidates: lexical.totalCandidates,
      truncated: false
    };
  }

  dispose(): void {
    this.teardownWorker();
  }
}
