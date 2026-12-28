import type { LLMProvider } from "../types/provider";
import type { RetrievalEngine } from "../types/retrieval";
import type { TwGlobal } from "../types/tw";
import {
  PROTECTED_WIKITEXT_SPAN_RE,
  extractCitations,
  sanitizeWikitextOutput
} from "../prompts/citations";
import { detectFilterError } from "../ask/wikiTools";
import { extractTags, isIndexableTiddler } from "../retrieval/mimeFilter";
import { CHAT_TAG, SAVED_CHAT_PREFIX, sanitizeTitle, uniqueTitle } from "../chat/transcript";

export interface NlFilterResult {
  filter: string;
  matchCount: number;
  previewTitles: string[];
  error?: string;
}

export interface UnlinkedMention {
  target: string;
  matchedText: string;
}

export interface GraphAuditReport {
  orphans: string[];
  fragmentedTags: Array<{ canonical: string; variants: string[] }>;
}

export interface WikiHealthReport {
  orphans: Array<{ title: string; suggestions: string[] }>;
  fragmentedTags: Array<{ canonical: string; variants: Array<{ tag: string; count: number }> }>;
  orphanChatTurns: string[];
}

function isProtectedSpan(seg: string): boolean {
  return (
    seg.startsWith("`") ||
    seg.startsWith("[[") ||
    seg.startsWith("http://") ||
    seg.startsWith("https://") ||
    seg.startsWith("<")
  );
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractFirstJsonObject(raw: string): Record<string, unknown> | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export class WikiCapabilities {
  private readonly tw: TwGlobal;
  private readonly getProvider: () => LLMProvider;
  private readonly retrieval: RetrievalEngine;

  constructor(opts: {
    tw: TwGlobal;
    getProvider: () => LLMProvider;
    retrieval: RetrievalEngine;
  }) {
    this.tw = opts.tw;
    this.getProvider = opts.getProvider;
    this.retrieval = opts.retrieval;
  }

  /**
   * 1. Natural-Language to TiddlyWiki Filter (Live-Validated via $tw.wiki.filterTiddlers).
   */
  async nlToFilter(description: string, signal?: AbortSignal): Promise<NlFilterResult> {
    const tags = this.tw.wiki.filterTiddlers("[tags[]!is[system]sort[title]]").slice(0, 80);
    const system = [
      "You translate plain English queries into valid TiddlyWiki 5 filter expressions.",
      "Reply with ONLY the raw filter expression on a single line - no backticks, no explanation.",
      "Always include !is[system] unless the user explicitly asks for system tiddlers."
    ].join(" ");

    const provider = this.getProvider();
    const askOnce = async (prompt: string) => {
      const res = await provider.complete(
        {
          system,
          messages: [{ role: "user", content: prompt }],
          maxOutputTokens: 120,
          temperature: 0
        },
        signal
      );
      return res.text.trim().replace(/^`+|`+$/g, "").split(/\r?\n/)[0]?.trim() || "";
    };

    const basePrompt = `Existing tags: ${tags.join(", ") || "(none)"}\n\nRequest: ${description}`;
    let filter = await askOnce(basePrompt);
    let matches: string[] = [];
    let lastErr: string | undefined;

    for (let attempt = 0; attempt < 2; attempt++) {
      if (!filter) {
        lastErr = "Model returned an empty filter.";
      } else {
        try {
          matches = this.tw.wiki.filterTiddlers(filter);
          const filterErr = detectFilterError(matches);
          if (filterErr) {
            matches = [];
            lastErr = filterErr;
          } else {
            lastErr = undefined;
            if (matches.length > 0 || attempt === 1) break;
          }
        } catch (err) {
          matches = [];
          lastErr = err instanceof Error ? err.message : String(err);
        }
      }
      if (attempt === 0) {
        filter = await askOnce(
          `${basePrompt}\n\nPrevious attempt \`${filter}\` ${lastErr ? `failed with: ${lastErr}` : "matched 0 tiddlers"}. Return a corrected TW5 filter expression.`
        );
      }
    }

    return {
      filter,
      matchCount: matches.length,
      previewTitles: matches.slice(0, 10),
      error: lastErr
    };
  }

  /**
   * 2. Cross-Note Synthesis: summarize a TW5 filter scope into a new cited draft tiddler.
   */
  async synthesizeFilter(
    filter: string,
    topic?: string,
    signal?: AbortSignal
  ): Promise<{ title: string; sources: string[] }> {
    const expr = filter.trim() || "[!is[system]!has[draft.of]]";
    const rawMatched = this.tw.wiki.filterTiddlers(expr);
    const filterErr = detectFilterError(rawMatched);
    if (filterErr) {
      throw new Error(filterErr);
    }
    const titles = rawMatched
      .filter((t) => isIndexableTiddler(this.tw.wiki.getTiddler(t), { allowSystem: false }))
      .slice(0, 20);

    if (titles.length === 0) {
      throw new Error(`No text notes matched filter: ${expr}`);
    }

    const blocks: string[] = [];
    let budget = 24000;
    const includedTitles: string[] = [];
    for (const title of titles) {
      const tid = this.tw.wiki.getTiddler(title);
      if (!tid) continue;
      const body = String(tid.fields.text || "").slice(0, Math.min(2500, budget));
      if (!body) continue;
      budget -= body.length;
      includedTitles.push(title);
      blocks.push(`=== ${title} ===\n${body}`);
      if (budget <= 200) break;
    }

    const provider = this.getProvider();
    const res = await provider.complete(
      {
        system: [
          "You synthesize multiple notes from a personal TiddlyWiki 5 notebook into a cohesive brief.",
          "Write pure TiddlyWiki 5.3+ WikiText (use !/!! headings, * lists, ''bold'', and inline [[Exact Tiddler Title]] citations).",
          "Never use Markdown."
        ].join(" "),
        messages: [
          {
            role: "user",
            content: `${topic ? `Topic focus: ${topic}\n` : ""}Filter: ${expr}\n\nNotes:\n${blocks.join("\n\n")}`
          }
        ],
        maxOutputTokens: 1200,
        temperature: 0.2
      },
      signal
    );

    const body = sanitizeWikitextOutput(res.text.trim());
    const sources = extractCitations(body, includedTitles);
    const dateStamp = this.tw.utils.formatDateString(new Date(), "YYYY-0MM-0DD");
    const baseTitle = sanitizeTitle(topic ? `Synthesis: ${topic}` : `Synthesis (${dateStamp})`);
    const noteTitle = uniqueTitle(this.tw, baseTitle || `Synthesis (${dateStamp})`);

    this.tw.wiki.addTiddler(
      new this.tw.Tiddler(
        this.tw.wiki.getCreationFields(),
        {
          title: noteTitle,
          tags: ["Synthesis"],
          text: body,
          "familiar-filter": expr
        },
        this.tw.wiki.getModificationFields()
      )
    );
    this.tw.wiki.addToStory?.(noteTitle);
    this.tw.wiki.addToHistory?.(noteTitle);

    return { title: noteTitle, sources };
  }

  /**
   * 3. Convention-Aware Structured Capture / Tiddler Drafting.
   */
  async draftFromRoughNote(
    roughInput: string,
    signal?: AbortSignal
  ): Promise<{ title: string; tags: string[] }> {
    const similar = await this.retrieval.search(roughInput.slice(0, 300), { limit: 3 });
    const examples = similar.results
      .map((h) => {
        const tid = this.tw.wiki.getTiddler(h.title);
        if (!tid) return "";
        return `Title: ${h.title} | Tags: ${extractTags(tid).join(", ")}\n${String(tid.fields.text || "").slice(0, 500)}`;
      })
      .filter(Boolean)
      .join("\n\n");

    const provider = this.getProvider();
    const res = await provider.complete(
      {
        system: [
          "You turn rough notes into structured TiddlyWiki 5 tiddlers matching the wiki's conventions.",
          'Return ONLY a JSON object: {"title":"...","tags":["..."],"fields":{},"text":"..."}.',
          "The text field must use TiddlyWiki 5 WikiText (never Markdown)."
        ].join(" "),
        messages: [
          {
            role: "user",
            content: `${examples ? `Convention examples from this wiki:\n${examples}\n\n` : ""}Rough note:\n${roughInput.slice(0, 8000)}`
          }
        ],
        responseFormatJson: true,
        maxOutputTokens: 1000,
        temperature: 0.2
      },
      signal
    );

    const parsed = extractFirstJsonObject(res.text);
    const rawTitle = sanitizeTitle(String(parsed?.title || "Captured Note"));
    const title = uniqueTitle(this.tw, rawTitle || "Captured Note");
    const tags = Array.isArray(parsed?.tags) ? parsed.tags.map(String).filter(Boolean) : [];
    const extraFields: Record<string, string> = {};
    if (parsed?.fields && typeof parsed.fields === "object") {
      for (const [k, v] of Object.entries(parsed.fields as Record<string, unknown>)) {
        if (k && v !== undefined && v !== null && !["title", "tags", "text"].includes(k)) {
          extraFields[k] = String(v);
        }
      }
    }
    const text = sanitizeWikitextOutput(String(parsed?.text || roughInput).trim());

    this.tw.wiki.addTiddler(
      new this.tw.Tiddler(
        this.tw.wiki.getCreationFields(),
        { ...extraFields, title, tags, text },
        this.tw.wiki.getModificationFields()
      )
    );
    this.tw.wiki.addToStory?.(title);
    this.tw.wiki.addToHistory?.(title);

    return { title, tags };
  }

  /**
   * 4. Unlinked Mentions & One-Click Auto-Linking (100% local, zero LLM cost).
   */
  findUnlinkedMentions(title: string, limit = 10): UnlinkedMention[] {
    const tid = this.tw.wiki.getTiddler(title);
    if (!tid) return [];
    const text = String(tid.fields.text || "");
    if (!text.trim()) return [];

    // Strip protected spans (code blocks, inline code, existing links, URLs, widgets, macros)
    // so we never suggest or corrupt syntax inside them.
    const alreadyLinked = new Set(this.tw.wiki.getTiddlerLinks?.(title) ?? []);
    const stripped = text
      .split(PROTECTED_WIKITEXT_SPAN_RE)
      .map((seg) => (isProtectedSpan(seg) ? " " : seg))
      .join(" ");

    const allTitles = this.tw.wiki
      .filterTiddlers("[!is[system]!has[draft.of]]")
      .filter((t) => t !== title && t.length >= 3 && !alreadyLinked.has(t))
      .sort((a, b) => b.length - a.length);

    const mentions: UnlinkedMention[] = [];
    for (const candidate of allTitles) {
      if (!isIndexableTiddler(this.tw.wiki.getTiddler(candidate))) continue;
      const rx = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(candidate)}(?![A-Za-z0-9_])`, "i");
      const m = rx.exec(stripped);
      if (m && m[0]) {
        mentions.push({ target: candidate, matchedText: m[0] });
        if (mentions.length >= limit) break;
      }
    }
    return mentions;
  }

  applyAutoLink(title: string, targetTitle: string): boolean {
    const tid = this.tw.wiki.getTiddler(title);
    if (!tid || !targetTitle || title === targetTitle) return false;
    const text = String(tid.fields.text || "");
    const parts = text.split(PROTECTED_WIKITEXT_SPAN_RE);
    const rx = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(targetTitle)}(?![A-Za-z0-9_])`, "i");
    let replaced = false;
    const updated = parts
      .map((part) => {
        if (replaced || isProtectedSpan(part)) return part;
        const m = rx.exec(part);
        if (!m || !m[0]) return part;
        replaced = true;
        const replacement = m[0] === targetTitle ? `[[${targetTitle}]]` : `[[${m[0]}|${targetTitle}]]`;
        return part.slice(0, m.index) + replacement + part.slice(m.index + m[0].length);
      })
      .join("");

    if (!replaced) return false;
    this.tw.wiki.addTiddler(
      new this.tw.Tiddler(tid, { text: updated }, this.tw.wiki.getModificationFields())
    );
    return true;
  }

  /**
   * 5. Knowledge Graph Gardening Audit (100% local, zero LLM cost).
   */
  auditGraph(limit = 30): GraphAuditReport {
    const titles = this.tw.wiki
      .filterTiddlers("[!is[system]!has[draft.of]]")
      .filter((t) => isIndexableTiddler(this.tw.wiki.getTiddler(t)));

    const orphans: string[] = [];
    for (const title of titles) {
      const links = this.tw.wiki.getTiddlerLinks?.(title) ?? [];
      const backlinks = this.tw.wiki.getTiddlerBacklinks?.(title) ?? [];
      if (links.length === 0 && backlinks.length === 0) {
        orphans.push(title);
        if (orphans.length >= limit) break;
      }
    }

    const tags = this.tw.wiki.filterTiddlers("[tags[]!is[system]sort[title]]");
    const groups = new Map<string, string[]>();
    for (const tag of tags) {
      const norm = tag
        .toLowerCase()
        .replace(/[-_\s]+/g, "")
        .replace(/s$/, "");
      if (norm.length < 2) continue;
      const list = groups.get(norm) ?? [];
      list.push(tag);
      groups.set(norm, list);
    }

    const fragmentedTags: Array<{ canonical: string; variants: string[] }> = [];
    for (const [canonical, variants] of groups.entries()) {
      if (variants.length > 1) {
        fragmentedTags.push({ canonical, variants });
      }
    }

    return { orphans, fragmentedTags };
  }

  findOrphanChatTurns(): string[] {
    const activeKeys = new Set<string>();
    for (const title of this.tw.wiki.filterTiddlers(`[tag[${CHAT_TAG}]!is[system]!has[draft.of]]`)) {
      activeKeys.add(title);
      const tid = this.tw.wiki.getTiddler(title);
      const chatId = String(tid?.fields["chat-id"] || "").trim();
      if (chatId) activeKeys.add(chatId);
    }

    const allTurns = this.tw.wiki.filterTiddlers(`[prefix[${SAVED_CHAT_PREFIX}]]`);
    const orphans: string[] = [];
    for (const turnTitle of allTurns) {
      const rest = turnTitle.slice(SAVED_CHAT_PREFIX.length);
      const idx = rest.lastIndexOf("/turn/");
      if (idx <= 0) continue;
      const parentKey = rest.slice(0, idx);
      if (!activeKeys.has(parentKey)) {
        orphans.push(turnTitle);
      }
    }
    return orphans;
  }

  cleanupOrphanChatTurns(): number {
    const orphans = this.findOrphanChatTurns();
    for (const title of orphans) {
      this.tw.wiki.deleteTiddler(title);
    }
    return orphans.length;
  }

  async auditGraphWithSuggestions(limit = 30): Promise<WikiHealthReport> {
    const base = this.auditGraph(limit);
    const orphans: Array<{ title: string; suggestions: string[] }> = [];
    for (const title of base.orphans) {
      let suggestions: string[] = [];
      try {
        const rel = await this.retrieval.related(title, 3);
        suggestions = rel.results.map((r) => r.title);
      } catch {
        suggestions = [];
      }
      orphans.push({ title, suggestions });
    }

    const fragmentedTags = base.fragmentedTags.map((group) => ({
      canonical: group.canonical,
      variants: group.variants.map((tag) => ({
        tag,
        count: (this.tw.wiki.getTiddlersWithTag?.(tag) ?? []).filter((t) => !t.startsWith("$:/")).length
      }))
    }));

    const orphanChatTurns = this.findOrphanChatTurns();
    return { orphans, fragmentedTags, orphanChatTurns };
  }

  mergeTag(keepTag: string, variants: string[]): number {
    const target = keepTag.trim();
    if (!target) return 0;
    const toReplace = variants.filter((v) => v && v !== target);
    if (toReplace.length === 0) return 0;

    let updatedCount = 0;
    const seen = new Set<string>();
    for (const oldTag of toReplace) {
      const tagged = this.tw.wiki.getTiddlersWithTag?.(oldTag) ?? [];
      for (const title of tagged) {
        if (title.startsWith("$:/") || seen.has(title)) continue;
        const tid = this.tw.wiki.getTiddler(title);
        if (!tid) continue;
        seen.add(title);
        const currentTags = extractTags(tid);
        const nextTags = currentTags.filter((t) => !toReplace.includes(t));
        if (!nextTags.includes(target)) nextTags.push(target);
        this.tw.wiki.addTiddler(
          new this.tw.Tiddler(tid, { tags: nextTags }, this.tw.wiki.getModificationFields())
        );
        updatedCount++;
      }
    }
    return updatedCount;
  }

  linkOrphanToNeighbor(orphanTitle: string, neighborTitle: string): boolean {
    if (!orphanTitle || !neighborTitle || orphanTitle === neighborTitle) return false;
    if (this.applyAutoLink(orphanTitle, neighborTitle)) return true;

    const tid = this.tw.wiki.getTiddler(orphanTitle);
    if (!tid) return false;
    const existing = String(tid.fields.text || "");
    const link = `[[${neighborTitle}]]`;
    if (existing.includes(link)) return false;

    const trimmedEnd = existing.trimEnd();
    let updated: string;
    if (/(?:^|\n)Related:[^\n]*$/i.test(trimmedEnd)) {
      updated = `${trimmedEnd}, ${link}`;
    } else if (!trimmedEnd) {
      updated = `Related: ${link}`;
    } else {
      updated = `${trimmedEnd}\n\nRelated: ${link}`;
    }
    this.tw.wiki.addTiddler(
      new this.tw.Tiddler(tid, { text: updated }, this.tw.wiki.getModificationFields())
    );
    return true;
  }
}
