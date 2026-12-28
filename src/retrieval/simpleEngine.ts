import type {
  RetrievalEngine,
  RetrievedNote,
  SearchHit,
  SearchOptions,
  SearchResult
} from "../types/retrieval";
import type { TwWiki } from "../types/tw";
import { extractTags, isIndexableTiddler } from "./mimeFilter";

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "from", "has",
  "have", "how", "i", "in", "is", "it", "me", "my", "not", "of", "on", "or",
  "that", "the", "this", "to", "was", "we", "what", "when", "where", "which",
  "who", "why", "with", "you", "your"
]);

export function tokenize(input: string): string[] {
  const lower = input.toLowerCase();
  const matches = lower.match(/[a-z0-9][a-z0-9_-]*/g) ?? [];
  const tokens: string[] = [];
  for (const tok of matches) {
    // Keep 2-char technical tokens (AI, Go, S3, DB, IP, UI, PR) and numbers.
    if (tok.length < 2) continue;
    if (STOP_WORDS.has(tok)) continue;
    tokens.push(tok);
  }
  return tokens;
}

function makeSnippet(text: string, queryTokens: string[], maxLen = 220): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  if (compact.length <= maxLen) return compact;
  const lower = compact.toLowerCase();
  let bestPos = 0;
  for (const tok of queryTokens) {
    const idx = lower.indexOf(tok);
    if (idx !== -1) {
      bestPos = Math.max(0, idx - 50);
      break;
    }
  }
  const slice = compact.slice(bestPos, bestPos + maxLen).trim();
  return (bestPos > 0 ? "..." : "") + slice + (bestPos + maxLen < compact.length ? "..." : "");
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

export class SimpleRetrievalEngine implements RetrievalEngine {
  private readonly wiki: TwWiki;

  constructor(wiki: TwWiki) {
    this.wiki = wiki;
  }

  private getCandidateTitles(filter?: string): string[] {
    const trimmed = (filter || "").trim();
    const expr = trimmed || "[!is[system]!has[draft.of]]";
    const allowSystem = trimmed.length > 0;
    const rawTitles = this.wiki.filterTiddlers(expr);
    const out: string[] = [];
    for (const title of rawTitles) {
      const tid = this.wiki.getTiddler(title);
      if (isIndexableTiddler(tid, { allowSystem })) {
        out.push(title);
      }
    }
    return out;
  }

  async search(query: string, opts?: SearchOptions): Promise<SearchResult> {
    const limit = opts?.limit ?? 10;
    const candidates = this.getCandidateTitles(opts?.filter);
    const qTokens = Array.from(new Set(tokenize(query)));
    const qLower = query.trim().toLowerCase();

    if (qTokens.length === 0 && !qLower) {
      return { results: [], totalCandidates: candidates.length, truncated: false };
    }

    const rawScored: Array<{ title: string; rawScore: number; snippet: string; matchedFields: string[] }> = [];

    for (const title of candidates) {
      if (opts?.excludeTitle && title === opts.excludeTitle) continue;
      const tid = this.wiki.getTiddler(title);
      if (!tid) continue;

      const text = String(tid.fields.text || "");
      const caption = String(tid.fields.caption || "");
      const tags = extractTags(tid);
      const titleLower = title.toLowerCase();
      const captionLower = caption.toLowerCase();
      const tagsLower = tags.join(" ").toLowerCase();
      const bodyLower = text.toLowerCase();

      let score = 0;
      const matchedFields = new Set<string>();

      if (qLower && titleLower.includes(qLower)) {
        score += 6.0;
        matchedFields.add("title");
      }

      for (const tok of qTokens) {
        if (titleLower.includes(tok)) {
          score += 3.0;
          matchedFields.add("title");
        }
        if (tagsLower.includes(tok)) {
          score += 2.5;
          matchedFields.add("tags");
        }
        if (captionLower.includes(tok)) {
          score += 2.0;
          matchedFields.add("caption");
        }
        if (bodyLower.includes(tok)) {
          score += 1.0;
          matchedFields.add("body");
        }
      }

      if (score > 0) {
        rawScored.push({
          title,
          rawScore: score,
          snippet: makeSnippet(text, qTokens),
          matchedFields: Array.from(matchedFields)
        });
      }
    }

    rawScored.sort((a, b) => b.rawScore - a.rawScore || a.title.localeCompare(b.title));
    const top = rawScored.slice(0, limit);
    const maxRaw = top[0]?.rawScore ?? 1;

    const results: SearchHit[] = top.map((item) => ({
      title: item.title,
      score: Math.min(1, Math.max(0, item.rawScore / Math.max(maxRaw, 1))),
      snippet: item.snippet,
      matchedFields: item.matchedFields
    }));

    return {
      results,
      totalCandidates: candidates.length,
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

    // If a narrow explicit filter matched <= topK notes but lexical tokens didn't overlap
    // (e.g. "summarize this note" with filter pinned to one tiddler), include those notes directly.
    if (hits.length === 0 && opts?.filter && opts.filter.trim()) {
      const candidates = this.getCandidateTitles(opts.filter).slice(0, topK);
      hits = candidates.map((title) => ({ title, score: 1, snippet: "" }));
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

    return {
      notes,
      totalCandidates: searchRes.totalCandidates,
      truncated
    };
  }

  async related(title: string, limit = 5): Promise<SearchResult> {
    const target = this.wiki.getTiddler(title);
    if (!target) {
      return { results: [], totalCandidates: 0, truncated: false };
    }

    const targetTags = new Set(extractTags(target).map((t) => t.toLowerCase()));
    const targetLinks = new Set(this.wiki.getTiddlerLinks?.(title) ?? []);
    const targetBacklinks = new Set(this.wiki.getTiddlerBacklinks?.(title) ?? []);
    const targetTokens = new Set(tokenize(`${title} ${String(target.fields.text || "").slice(0, 4000)}`));

    const candidates = this.getCandidateTitles();
    const scored: Array<{ title: string; rawScore: number; snippet: string }> = [];

    for (const candTitle of candidates) {
      if (candTitle === title) continue;
      const tid = this.wiki.getTiddler(candTitle);
      if (!tid) continue;

      let score = 0;
      const candTags = extractTags(tid);
      for (const t of candTags) {
        if (targetTags.has(t.toLowerCase())) score += 2.5;
      }
      if (targetLinks.has(candTitle) || targetBacklinks.has(candTitle)) {
        score += 3.0;
      }
      const candTokens = tokenize(`${candTitle} ${String(tid.fields.text || "").slice(0, 2000)}`);
      let overlap = 0;
      const seenOverlap = new Set<string>();
      for (const tok of candTokens) {
        if (targetTokens.has(tok) && !seenOverlap.has(tok)) {
          seenOverlap.add(tok);
          overlap++;
        }
      }
      score += Math.min(overlap, 12) * 0.6;

      if (score > 0) {
        scored.push({
          title: candTitle,
          rawScore: score,
          snippet: makeSnippet(String(tid.fields.text || ""), Array.from(seenOverlap))
        });
      }
    }

    scored.sort((a, b) => b.rawScore - a.rawScore || a.title.localeCompare(b.title));
    const top = scored.slice(0, limit);
    const maxRaw = top[0]?.rawScore ?? 1;

    return {
      results: top.map((item) => ({
        title: item.title,
        score: Math.min(1, Math.max(0, item.rawScore / Math.max(maxRaw, 1))),
        snippet: item.snippet
      })),
      totalCandidates: candidates.length,
      truncated: false
    };
  }
}
