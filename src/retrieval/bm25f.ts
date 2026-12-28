import { normalizeWikitext } from "./wikitextNormalizer";

export interface Bm25Document {
  title: string;
  text: string;
  tags: string[];
  caption?: string;
  modified?: string;
}

export interface Bm25Hit {
  title: string;
  rawScore: number;
  score: number; // normalized 0..1
  snippet: string;
  matchedFields: string[];
}

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "from", "has",
  "have", "how", "i", "in", "is", "it", "me", "my", "not", "of", "on", "or",
  "that", "the", "this", "to", "was", "we", "what", "when", "where", "which",
  "who", "why", "with", "you", "your"
]);

const FIELD_WEIGHTS = {
  title: 3.0,
  tags: 2.5,
  caption: 2.0,
  body: 1.0
} as const;

const K1 = 1.2;
const B = 0.75;

export function stemToken(word: string): string {
  if (word.length <= 3 || /\d/.test(word)) return word;
  let w = word;

  if (w.endsWith("ies") && w.length > 4) {
    w = w.slice(0, -3) + "y";
  } else if (w.endsWith("ves") && w.length > 4) {
    w = w.slice(0, -3) + "f";
  } else if (/(?:s|x|z|ch|sh)es$/.test(w) && w.length > 4) {
    w = w.slice(0, -2);
  } else if (w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && !w.endsWith("is") && w.length > 3) {
    w = w.slice(0, -1);
  }

  if (w.endsWith("ation") && w.length > 6) {
    w = w.slice(0, -3);
  } else if (w.endsWith("tion") && w.length > 5) {
    w = w.slice(0, -3);
  } else if (w.endsWith("ing") && w.length > 5) {
    w = w.slice(0, -3);
    if (/([bcdfghjklmnpqrstvwxyz])\1$/.test(w)) w = w.slice(0, -1);
  } else if (w.endsWith("ed") && w.length > 4) {
    w = w.slice(0, -2);
    if (/([bcdfghjklmnpqrstvwxyz])\1$/.test(w)) w = w.slice(0, -1);
  } else if (w.endsWith("ly") && w.length > 5) {
    w = w.slice(0, -2);
  }

  if (w.endsWith("e") && w.length >= 4 && !w.endsWith("ee")) {
    w = w.slice(0, -1);
  }

  return w;
}

export function tokenizeBm25(input: string): string[] {
  const lower = input.toLowerCase();
  const matches = lower.match(/[a-z0-9][a-z0-9_-]*/g) ?? [];
  const out: string[] = [];
  for (const raw of matches) {
    const parts = raw.includes("-") || raw.includes("_")
      ? [raw, ...raw.split(/[-_]+/)]
      : [raw];
    for (const tok of parts) {
      if (tok.length < 2) continue;
      if (STOP_WORDS.has(tok)) continue;
      out.push(stemToken(tok));
    }
  }
  return out;
}

interface StoredDoc {
  title: string;
  snippetSource: string;
  length: number;
  termWeights: Map<string, number>;
  fieldMasks: Map<string, number>; // bit 1=title, 2=tags, 4=caption, 8=body
}

const MASK_TITLE = 1;
const MASK_TAGS = 2;
const MASK_CAPTION = 4;
const MASK_BODY = 8;

function decodeFieldMask(mask: number): string[] {
  const out: string[] = [];
  if (mask & MASK_TITLE) out.push("title");
  if (mask & MASK_TAGS) out.push("tags");
  if (mask & MASK_CAPTION) out.push("caption");
  if (mask & MASK_BODY) out.push("body");
  return out;
}

function extractSnippet(text: string, queryTerms: string[], maxLen = 220): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  if (compact.length <= maxLen) return compact;
  const lower = compact.toLowerCase();
  let start = 0;
  for (const term of queryTerms) {
    const idx = lower.indexOf(term);
    if (idx !== -1) {
      start = Math.max(0, idx - 50);
      break;
    }
  }
  const slice = compact.slice(start, start + maxLen).trim();
  return (start > 0 ? "..." : "") + slice + (start + maxLen < compact.length ? "..." : "");
}

export class Bm25FIndex {
  private readonly docs = new Map<string, StoredDoc>();
  private readonly postings = new Map<string, Set<string>>();
  private totalDocLength = 0;

  get size(): number {
    return this.docs.size;
  }

  upsert(doc: Bm25Document): void {
    if (this.docs.has(doc.title)) {
      this.remove(doc.title);
    }

    const normalizedBody = normalizeWikitext(doc.text);
    const termWeights = new Map<string, number>();
    const fieldMasks = new Map<string, number>();
    let docLength = 0;

    const addField = (content: string, weight: number, mask: number) => {
      const tokens = tokenizeBm25(content);
      docLength += tokens.length;
      for (const tok of tokens) {
        termWeights.set(tok, (termWeights.get(tok) ?? 0) + weight);
        fieldMasks.set(tok, (fieldMasks.get(tok) ?? 0) | mask);
      }
    };

    addField(doc.title, FIELD_WEIGHTS.title, MASK_TITLE);
    if (doc.tags.length > 0) addField(doc.tags.join(" "), FIELD_WEIGHTS.tags, MASK_TAGS);
    if (doc.caption) addField(doc.caption, FIELD_WEIGHTS.caption, MASK_CAPTION);
    if (normalizedBody) addField(normalizedBody, FIELD_WEIGHTS.body, MASK_BODY);

    const stored: StoredDoc = {
      title: doc.title,
      snippetSource: normalizedBody.slice(0, 1200),
      length: Math.max(1, docLength),
      termWeights,
      fieldMasks
    };

    this.docs.set(doc.title, stored);
    this.totalDocLength += stored.length;

    for (const term of termWeights.keys()) {
      let set = this.postings.get(term);
      if (!set) {
        set = new Set<string>();
        this.postings.set(term, set);
      }
      set.add(doc.title);
    }
  }

  remove(title: string): boolean {
    const existing = this.docs.get(title);
    if (!existing) return false;
    this.docs.delete(title);
    this.totalDocLength = Math.max(0, this.totalDocLength - existing.length);
    for (const term of existing.termWeights.keys()) {
      const set = this.postings.get(term);
      if (!set) continue;
      set.delete(title);
      if (set.size === 0) this.postings.delete(term);
    }
    return true;
  }

  clear(): void {
    this.docs.clear();
    this.postings.clear();
    this.totalDocLength = 0;
  }

  search(
    query: string,
    opts?: { limit?: number; allowedTitles?: Set<string>; excludeTitle?: string }
  ): Bm25Hit[] {
    const limit = opts?.limit ?? 10;
    const queryTerms = Array.from(new Set(tokenizeBm25(query)));
    const qLower = query.trim().toLowerCase();
    const docCount = this.docs.size;
    if (docCount === 0 || (queryTerms.length === 0 && !qLower)) return [];

    const avgdl = this.totalDocLength / docCount || 1;
    const scoreMap = new Map<string, number>();
    const maskMap = new Map<string, number>();

    const scorePosting = (term: string, posting: Set<string>, weightMultiplier: number) => {
      const df = posting.size;
      const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
      for (const title of posting) {
        if (opts?.excludeTitle && title === opts.excludeTitle) continue;
        if (opts?.allowedTitles && !opts.allowedTitles.has(title)) continue;
        const doc = this.docs.get(title);
        if (!doc) continue;
        const tf = doc.termWeights.get(term) ?? 0;
        const denom = tf + K1 * (1 - B + (B * doc.length) / avgdl);
        const termScore = idf * ((tf * (K1 + 1)) / denom) * weightMultiplier;
        scoreMap.set(title, (scoreMap.get(title) ?? 0) + termScore);
        maskMap.set(title, (maskMap.get(title) ?? 0) | (doc.fieldMasks.get(term) ?? 0));
      }
    };

    for (const term of queryTerms) {
      const exactPosting = this.postings.get(term);
      if (exactPosting && exactPosting.size > 0) {
        scorePosting(term, exactPosting, 1.0);
      }

      // Prefix matching for partial words (e.g. "sourd" -> "sourdough", "hydrat" -> "hydration")
      if (term.length >= 3) {
        let prefixMatches = 0;
        for (const [indexedTerm, posting] of this.postings.entries()) {
          if (indexedTerm === term || !indexedTerm.startsWith(term)) continue;
          scorePosting(indexedTerm, posting, 0.65);
          prefixMatches++;
          if (prefixMatches >= 24) break;
        }
      }
    }

    // Exact phrase/title bonus for direct title lookups
    if (qLower.length >= 2) {
      const titlesToScan = opts?.allowedTitles ? opts.allowedTitles : this.docs.keys();
      for (const title of titlesToScan) {
        if (opts?.excludeTitle && title === opts.excludeTitle) continue;
        if (title.toLowerCase().includes(qLower) && this.docs.has(title)) {
          scoreMap.set(title, (scoreMap.get(title) ?? 0) + 4.0);
          maskMap.set(title, (maskMap.get(title) ?? 0) | MASK_TITLE);
        }
      }
    }

    const ranked = Array.from(scoreMap.entries())
      .map(([title, rawScore]) => ({
        title,
        rawScore,
        mask: maskMap.get(title) ?? 0
      }))
      .sort((a, b) => b.rawScore - a.rawScore || a.title.localeCompare(b.title))
      .slice(0, limit);

    const maxScore = ranked[0]?.rawScore ?? 1;
    return ranked.map((item) => {
      const doc = this.docs.get(item.title);
      return {
        title: item.title,
        rawScore: item.rawScore,
        score: Math.min(1, Math.max(0, item.rawScore / Math.max(maxScore, 0.0001))),
        snippet: doc ? extractSnippet(doc.snippetSource, queryTerms) : "",
        matchedFields: decodeFieldMask(item.mask)
      };
    });
  }
}
