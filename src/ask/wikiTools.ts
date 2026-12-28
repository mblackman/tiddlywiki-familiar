import type { ToolDefinition } from "../types/provider";
import type { RetrievalEngine } from "../types/retrieval";
import type { TwWiki } from "../types/tw";
import { extractTags, isIndexableTiddler } from "../retrieval/mimeFilter";

export const WIKI_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "search_wiki",
    description:
      "Search the user's TiddlyWiki using BM25F (and semantic search if enabled). Optionally restrict candidates with a TiddlyWiki filter expression.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search keywords or phrase." },
        filter: {
          type: "string",
          description: "Optional TiddlyWiki filter (e.g. [tag[Baking]])."
        },
        limit: { type: "number", description: "Max results (default 8, max 20)." }
      },
      required: ["query"]
    }
  },
  {
    name: "run_filter",
    description:
      "Evaluate a read-only TiddlyWiki filter expression to list matching tiddler titles, counts, tags, or custom fields.",
    parameters: {
      type: "object",
      properties: {
        filter: {
          type: "string",
          description: "Valid TiddlyWiki filter expression (e.g. [tag[Homelab]!is[system]])."
        },
        fields: {
          type: "array",
          items: { type: "string" },
          description: "Optional field names to include per tiddler (e.g. ['tags', 'status', 'modified'])."
        },
        limit: { type: "number", description: "Max tiddlers to return (default 30, max 50)." }
      },
      required: ["filter"]
    }
  },
  {
    name: "get_tiddler",
    description:
      "Read the full text, tags, and custom fields of a specific tiddler by exact title.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Exact tiddler title." },
        max_chars: { type: "number", description: "Max text chars (default 4000, max 8000)." },
        rendered: {
          type: "boolean",
          description: "If true, render transclusions/macros to plain text for this single note."
        }
      },
      required: ["title"]
    }
  },
  {
    name: "get_connections",
    description:
      "Inspect a tiddler's knowledge-graph neighborhood: outgoing [[links]], incoming backlinks, and sibling tiddlers sharing its tags.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Exact tiddler title." }
      },
      required: ["title"]
    }
  },
  {
    name: "list_taxonomy",
    description:
      "List the wiki's existing non-system tags and custom field names so you can write accurate TiddlyWiki filters.",
    parameters: {
      type: "object",
      properties: {
        prefix: { type: "string", description: "Optional case-insensitive prefix filter." },
        limit: { type: "number", description: "Max tags/fields to return (default 60)." }
      }
    }
  }
];

export interface ToolExecutionOutcome {
  output: string;
  summary: string;
  discoveredTitles: string[];
}

const STANDARD_FIELDS = new Set([
  "title", "text", "type", "tags", "created", "modified", "creator", "modifier", "draft.of", "draft.title"
]);

/**
 * TiddlyWiki 5's `filterTiddlers()` does not throw on syntax errors; it returns
 * a 1-element array containing `"Filter error: ..."`.
 */
export function detectFilterError(matches: string[]): string | null {
  if (matches.length === 1 && typeof matches[0] === "string" && matches[0].startsWith("Filter error:")) {
    return matches[0];
  }
  return null;
}

export class WikiToolExecutor {
  private readonly wiki: TwWiki;
  private readonly retrieval: RetrievalEngine;

  constructor(wiki: TwWiki, retrieval: RetrievalEngine) {
    this.wiki = wiki;
    this.retrieval = retrieval;
  }

  private resolveScopeSet(scopeFilter?: string): Set<string> | undefined {
    const trimmed = (scopeFilter || "").trim();
    if (!trimmed) return undefined;
    try {
      const matched = this.wiki.filterTiddlers(trimmed);
      if (detectFilterError(matched)) return new Set<string>();
      return new Set(matched.filter((t) => !t.startsWith("$:/")));
    } catch {
      return new Set<string>();
    }
  }

  async execute(
    name: string,
    argumentsJson: string,
    scopeFilter?: string
  ): Promise<ToolExecutionOutcome> {
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(argumentsJson || "{}") as Record<string, unknown>;
    } catch {
      return {
        output: JSON.stringify({ error: "Invalid JSON arguments." }),
        summary: "invalid JSON arguments",
        discoveredTitles: []
      };
    }

    const scopeSet = this.resolveScopeSet(scopeFilter);

    switch (name) {
      case "search_wiki":
        return this.runSearchWiki(args, scopeFilter, scopeSet);
      case "run_filter":
        return this.runFilter(args, scopeSet);
      case "get_tiddler":
        return this.runGetTiddler(args, scopeSet);
      case "get_connections":
        return this.runGetConnections(args, scopeSet);
      case "list_taxonomy":
        return this.runListTaxonomy(args);
      default:
        return {
          output: JSON.stringify({ error: `Unknown tool: ${name}` }),
          summary: `unknown tool ${name}`,
          discoveredTitles: []
        };
    }
  }

  private async runSearchWiki(
    args: Record<string, unknown>,
    scopeFilter?: string,
    scopeSet?: Set<string>
  ): Promise<ToolExecutionOutcome> {
    const query = String(args.query || "").trim();
    const argFilter = args.filter ? String(args.filter).trim() : undefined;
    const limit = Math.min(20, Math.max(1, Number(args.limit) || 8));
    if (!query) {
      return {
        output: JSON.stringify({ error: "query is required" }),
        summary: "empty query",
        discoveredTitles: []
      };
    }
    const effectiveFilter = scopeFilter?.trim() ? scopeFilter.trim() : argFilter;
    const res = await this.retrieval.search(query, {
      filter: effectiveFilter,
      limit: argFilter && scopeSet ? Math.min(50, limit * 3) : limit
    });
    let results = res.results.filter((r) => !r.title.startsWith("$:/"));
    if (scopeSet) {
      results = results.filter((r) => scopeSet.has(r.title));
    }
    if (argFilter && scopeSet) {
      try {
        const argMatches = this.wiki.filterTiddlers(argFilter);
        if (!detectFilterError(argMatches)) {
          const argSet = new Set(argMatches);
          results = results.filter((r) => argSet.has(r.title));
        }
      } catch {
        // ignore invalid secondary filter
      }
    }
    results = results.slice(0, limit);
    const discovered = results.map((r) => r.title);
    return {
      output: JSON.stringify({
        totalCandidates: scopeSet ? scopeSet.size : res.totalCandidates,
        results: results.map((r) => ({
          title: r.title,
          score: Number(r.score.toFixed(3)),
          snippet: r.snippet.slice(0, 220),
          matchedFields: r.matchedFields
        }))
      }),
      summary: `searched "${query}" -> ${results.length} hit(s)`,
      discoveredTitles: discovered
    };
  }

  private runFilter(
    args: Record<string, unknown>,
    scopeSet?: Set<string>
  ): ToolExecutionOutcome {
    const filter = String(args.filter || "").trim();
    const limit = Math.min(50, Math.max(1, Number(args.limit) || 30));
    const fields = Array.isArray(args.fields) ? args.fields.map(String) : [];
    if (!filter) {
      return {
        output: JSON.stringify({ error: "filter is required" }),
        summary: "empty filter",
        discoveredTitles: []
      };
    }
    let matched: string[] = [];
    try {
      matched = this.wiki.filterTiddlers(filter);
    } catch (err) {
      return {
        output: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
        summary: `filter error for ${filter}`,
        discoveredTitles: []
      };
    }

    const filterErr = detectFilterError(matched);
    if (filterErr) {
      return {
        output: JSON.stringify({ error: filterErr }),
        summary: `filter error for ${filter}`,
        discoveredTitles: []
      };
    }

    // Security & scope boundary: never expose $:/ system tiddlers and honor active sidebar filter.
    matched = matched.filter((t) => !t.startsWith("$:/") && (!scopeSet || scopeSet.has(t)));

    const slice = matched.slice(0, limit);
    const items = slice.map((title) => {
      if (fields.length === 0) return title;
      const tid = this.wiki.getTiddler(title);
      const row: Record<string, unknown> = { title };
      for (const f of fields) {
        if (f === "tags" && tid) row.tags = extractTags(tid);
        else if (tid && tid.fields[f] !== undefined) row[f] = tid.fields[f];
      }
      return row;
    });

    return {
      output: JSON.stringify({
        totalMatches: matched.length,
        returned: slice.length,
        truncated: matched.length > slice.length,
        items
      }),
      summary: `filter ${filter} -> ${matched.length} match(es)`,
      discoveredTitles: slice
    };
  }

  private runGetTiddler(
    args: Record<string, unknown>,
    scopeSet?: Set<string>
  ): ToolExecutionOutcome {
    const title = String(args.title || "").trim();
    const maxChars = Math.min(8000, Math.max(200, Number(args.max_chars) || 4000));
    const rendered = Boolean(args.rendered);
    if (!title) {
      return {
        output: JSON.stringify({ error: "title is required" }),
        summary: "missing title",
        discoveredTitles: []
      };
    }
    if (title.startsWith("$:/")) {
      return {
        output: JSON.stringify({ error: "System tiddlers ($:/) are restricted." }),
        summary: `blocked system tiddler ${title}`,
        discoveredTitles: []
      };
    }
    if (scopeSet && !scopeSet.has(title)) {
      return {
        output: JSON.stringify({ error: `Tiddler "${title}" is outside the active filter scope.` }),
        summary: `out of scope: ${title}`,
        discoveredTitles: []
      };
    }
    const tid = this.wiki.getTiddler(title);
    if (!tid) {
      return {
        output: JSON.stringify({ error: `Tiddler "${title}" does not exist.` }),
        summary: `not found: ${title}`,
        discoveredTitles: []
      };
    }
    if (!isIndexableTiddler(tid, { allowSystem: false })) {
      return {
        output: JSON.stringify({
          title,
          type: tid.fields.type,
          note: "Binary or non-text tiddler; text omitted."
        }),
        summary: `skipped binary tiddler ${title}`,
        discoveredTitles: [title]
      };
    }

    let text = "";
    if (rendered && this.wiki.renderTiddler) {
      try {
        text = (this.wiki.renderTiddler("text/plain", title) || "").trim();
      } catch {
        text = "";
      }
    }
    if (!text) text = String(tid.fields.text || "");

    const customFields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(tid.fields)) {
      if (!STANDARD_FIELDS.has(k) && v !== undefined && v !== "") {
        customFields[k] = v;
      }
    }

    return {
      output: JSON.stringify({
        title,
        tags: extractTags(tid),
        modified: tid.fields.modified ? String(tid.fields.modified) : undefined,
        fields: customFields,
        text: text.slice(0, maxChars),
        truncated: text.length > maxChars
      }),
      summary: `read [[${title}]] (${Math.min(text.length, maxChars)} chars)`,
      discoveredTitles: [title]
    };
  }

  private runGetConnections(
    args: Record<string, unknown>,
    scopeSet?: Set<string>
  ): ToolExecutionOutcome {
    const title = String(args.title || "").trim();
    if (title.startsWith("$:/")) {
      return {
        output: JSON.stringify({ error: "System tiddlers ($:/) are restricted." }),
        summary: `blocked system tiddler ${title}`,
        discoveredTitles: []
      };
    }
    if (scopeSet && !scopeSet.has(title)) {
      return {
        output: JSON.stringify({ error: `Tiddler "${title}" is outside the active filter scope.` }),
        summary: `out of scope: ${title}`,
        discoveredTitles: []
      };
    }
    const tid = this.wiki.getTiddler(title);
    if (!tid) {
      return {
        output: JSON.stringify({ error: `Tiddler "${title}" does not exist.` }),
        summary: `not found: ${title}`,
        discoveredTitles: []
      };
    }
    const isAllowed = (t: string) => !t.startsWith("$:/") && (!scopeSet || scopeSet.has(t));
    const links = (this.wiki.getTiddlerLinks?.(title) ?? []).filter(isAllowed).slice(0, 30);
    const backlinks = (this.wiki.getTiddlerBacklinks?.(title) ?? []).filter(isAllowed).slice(0, 30);
    const tags = extractTags(tid);
    const sharedTagSiblings = new Set<string>();
    for (const tag of tags) {
      for (const s of this.wiki.getTiddlersWithTag?.(tag) ?? []) {
        if (s !== title && isAllowed(s)) sharedTagSiblings.add(s);
        if (sharedTagSiblings.size >= 25) break;
      }
    }
    const siblings = Array.from(sharedTagSiblings);
    return {
      output: JSON.stringify({ title, tags, links, backlinks, sharedTagSiblings: siblings }),
      summary: `connections for [[${title}]]: ${links.length} links, ${backlinks.length} backlinks`,
      discoveredTitles: [title, ...links, ...backlinks, ...siblings]
    };
  }

  private runListTaxonomy(args: Record<string, unknown>): ToolExecutionOutcome {
    const prefix = String(args.prefix || "").trim().toLowerCase();
    const limit = Math.min(120, Math.max(10, Number(args.limit) || 60));

    let tags = this.wiki.filterTiddlers("[tags[]!is[system]sort[title]]");
    if (prefix) {
      tags = tags.filter((t) => t.toLowerCase().startsWith(prefix));
    }

    const fieldCounts = new Map<string, number>();
    const nonSys = this.wiki.filterTiddlers("[!is[system]!has[draft.of]]").slice(0, 1000);
    for (const title of nonSys) {
      const tid = this.wiki.getTiddler(title);
      if (!tid) continue;
      for (const k of Object.keys(tid.fields)) {
        if (STANDARD_FIELDS.has(k)) continue;
        if (prefix && !k.toLowerCase().startsWith(prefix)) continue;
        fieldCounts.set(k, (fieldCounts.get(k) ?? 0) + 1);
      }
    }
    const customFields = Array.from(fieldCounts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, limit)
      .map(([name, count]) => ({ name, count }));

    return {
      output: JSON.stringify({
        tags: tags.slice(0, limit),
        customFields
      }),
      summary: `listed ${Math.min(tags.length, limit)} tag(s), ${customFields.length} custom field(s)`,
      discoveredTitles: []
    };
  }
}
