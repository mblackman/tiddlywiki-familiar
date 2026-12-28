import { describe, expect, it } from "vitest";
import { extractCitations, linkifyKnownTitles, sanitizeWikitextOutput } from "../../src/prompts/citations";
import { normalizeTasksWikitext, parseTagSuggestions } from "../../src/prompts/commands";
import { ASK_SYSTEM_PROMPT } from "../../src/prompts/wikitext";
import { isIndexableMimeType, isIndexableTiddler } from "../../src/retrieval/mimeFilter";
import { tokenizeBm25 } from "../../src/retrieval/bm25f";
import { Bm25WorkerEngine } from "../../src/retrieval/workerClient";
import { createMockTw } from "./helpers/mockWiki";

describe("MIME filter & Bm25WorkerEngine", () => {
  it("excludes base64 images, PDFs, JSON, and drafts from indexing", () => {
    expect(isIndexableMimeType(undefined)).toBe(true);
    expect(isIndexableMimeType("text/vnd.tiddlywiki")).toBe(true);
    expect(isIndexableMimeType("text/markdown")).toBe(true);
    expect(isIndexableMimeType("image/png")).toBe(false);
    expect(isIndexableMimeType("application/pdf")).toBe(false);
    expect(isIndexableMimeType("application/json")).toBe(false);

    const { tw } = createMockTw([
      { title: "S3 Backup", text: "Nightly AI and Go backup script to S3 bucket.", tags: ["Ops"] },
      { title: "Photo", type: "image/png", text: "iVBORw0KGgoAAAANSUhEUg S3 backup" },
      { title: "Draft of S3 Backup", "draft.of": "S3 Backup", text: "S3 backup draft" }
    ]);

    expect(isIndexableTiddler(tw.wiki.getTiddler("Photo"))).toBe(false);
    expect(isIndexableTiddler(tw.wiki.getTiddler("Draft of S3 Backup"))).toBe(false);
  });

  it("preserves 2-char tokens (AI, Go, S3) and normalizes scores to 0..1", async () => {
    expect(tokenizeBm25("AI Go S3 IP DB UI")).toEqual(["ai", "go", "s3", "ip", "db", "ui"]);

    const { tw } = createMockTw([
      { title: "S3 Backup", text: "Uses Go and S3 for backups.", tags: ["Homelab"] },
      { title: "Photo", type: "image/png", text: "S3 Go backup base64 noise" },
      { title: "Cooking", text: "Sourdough hydration 75%.", tags: ["Baking"] }
    ]);

    const engine = new Bm25WorkerEngine(tw.wiki, { disableWorker: true });
    expect(engine.isInitialized).toBe(false);
    const res = await engine.search("S3 Go");
    expect(engine.isInitialized).toBe(true);
    expect(res.results.map((r) => r.title)).toEqual(["S3 Backup"]);
    expect(res.results[0]!.score).toBeGreaterThan(0);
    expect(res.results[0]!.score).toBeLessThanOrEqual(1);
  });

  it("computes related notes excluding self and prioritizing unlinked shared-tag neighbors", async () => {
    const { tw } = createMockTw([
      { title: "Bread", text: "See [[Starter]] for feeding flour.", tags: ["Baking"] },
      { title: "Starter", text: "Feed flour and water.", tags: ["Baking"] },
      { title: "Brioche", text: "Enriched flour dough.", tags: ["Baking"] },
      { title: "Server", text: "Linux kernel tuning.", tags: ["Ops"] }
    ]);
    const engine = new Bm25WorkerEngine(tw.wiki, { disableWorker: true });
    const res = await engine.related("Bread", 5);
    // Unlinked neighbor "Brioche" ranks ahead of already-linked "Starter".
    expect(res.results[0]?.title).toBe("Brioche");
    expect(res.results.map((r) => r.title)).not.toContain("Bread");
  });
});

describe("Prompts & Citations", () => {
  it("extracts verified [[Title]] and [[Display|Title]] citations without hallucinations", () => {
    const answer = "Check [[Bread]] and [[feeding guide|Starter]] plus [[Made Up Note]]. Also [[Bread]] again.";
    expect(extractCitations(answer, ["Bread", "Starter"])).toEqual(["Bread", "Starter"]);
  });

  it("auto-linkifies quoted or bare retrieved titles into [[Title]] without double-wrapping", () => {
    const raw =
      'The notes mention "bread flour" in "Weekend Bake Log" and Focaccia Overnight Method, plus [[Weekend Bake Log]] and ```Weekend Bake Log```.';
    const linked = linkifyKnownTitles(raw, ["Weekend Bake Log", "Focaccia Overnight Method"]);
    expect(linked).toBe(
      'The notes mention "bread flour" in [[Weekend Bake Log]] and [[Focaccia Overnight Method]], plus [[Weekend Bake Log]] and ```Weekend Bake Log```.'
    );
    expect(extractCitations(linked, ["Weekend Bake Log", "Focaccia Overnight Method"])).toEqual([
      "Weekend Bake Log",
      "Focaccia Overnight Method"
    ]);
  });

  it("sanitizes stray Markdown bold, headings, and bullets into TW5 wikitext while keeping code blocks intact", () => {
    const md = "## Breads\n- **Focaccia:** high hydration\n  - nested\n```js\nconst x = **keep**;\n```\nSee `**inline**` and [TW](https://tiddlywiki.com).";
    expect(sanitizeWikitextOutput(md)).toBe(
      "!! Breads\n* ''Focaccia:'' high hydration\n** nested\n```js\nconst x = **keep**;\n```\nSee `**inline**` and [[TW|https://tiddlywiki.com]]."
    );
  });

  it("enforces native TW5 wikitext rules and bans outside-knowledge disclaimers in static system prompt", () => {
    expect(ASK_SYSTEM_PROMPT).toContain("NEVER Markdown");
    expect(ASK_SYSTEM_PROMPT).toContain("[[Exact Tiddler Title]]");
    expect(ASK_SYSTEM_PROMPT).toContain("never add disclaimers");
  });

  it("parses tag suggestions and normalizes task bullets to TW5 *", () => {
    expect(parseTagSuggestions("- Baking\n2. Sourdough Bread\n* baking\n\"Recipes\"")).toEqual([
      "Baking",
      "Sourdough Bread",
      "Recipes"
    ]);
    expect(normalizeTasksWikitext("- Buy rye flour\n2. Test cold proof")).toBe(
      "* Buy rye flour\n* Test cold proof"
    );
    expect(normalizeTasksWikitext("(no tasks found)")).toBe("(no tasks found)");
  });
});
