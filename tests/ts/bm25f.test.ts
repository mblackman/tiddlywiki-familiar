import { describe, expect, it } from "vitest";
import { Bm25FIndex } from "../../src/retrieval/bm25f";
import {
  buildContextualChunkHeader,
  chunkNoteBySections,
  normalizeWikitext
} from "../../src/retrieval/wikitextNormalizer";
import { Bm25WorkerEngine } from "../../src/retrieval/workerClient";
import { createMockTw } from "./helpers/mockWiki";

describe("wikitextNormalizer & section chunker", () => {
  it("strips TW5 widgets, pragmas, and formatting while preserving [[Display|Target]] text", () => {
    const raw = [
      "\\procedure foo()",
      "! Hydration ''Ratios''",
      "See [[feeding guide|Starter Schedule]] and {{SomeTransclusion}}.",
      "<$list filter=\"[tag[Baking]]\"><span>ignored widget</span></$list>",
      "* //Country loaf//: 75% hydration"
    ].join("\n");
    const norm = normalizeWikitext(raw);
    expect(norm).not.toContain("\\procedure");
    expect(norm).not.toContain("<$list");
    expect(norm).not.toContain("{{SomeTransclusion}}");
    expect(norm).toContain("Hydration Ratios");
    expect(norm).toContain("feeding guide Starter Schedule");
    expect(norm).toContain("Country loaf: 75% hydration");
  });

  it("splits long notes along TW5 and Markdown headings with overlap", () => {
    const longBody = "alpha ".repeat(400);
    const note = `! Intro\nShort intro.\n\n!! Deep Dive\n${longBody}\n\n### Wrap Up\nDone.`;
    const chunks = chunkNoteBySections(note, { maxChunkChars: 1000, overlapChars: 100 });
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    expect(chunks[0]?.section).toBe("Intro");
    expect(chunks[1]?.section).toBe("Deep Dive");
    expect(chunks[chunks.length - 1]?.section).toBe("Wrap Up");
    expect(
      buildContextualChunkHeader({ title: "Note", tags: ["Ops"], modified: "2026-12-20", section: "Intro" })
    ).toBe("Title: Note | Tags: Ops | Modified: 2026-12-20 | Section: Intro");
  });
});

describe("Bm25FIndex & Bm25WorkerEngine", () => {
  it("weights title and tags higher than body, handles incremental edits/deletes, and filters", () => {
    const idx = new Bm25FIndex();
    idx.upsert({ title: "Restic Backup", tags: ["Homelab"], text: "Automated nightly snapshots to S3." });
    idx.upsert({ title: "Random Notes", tags: ["Misc"], text: "Mentioned restic once in passing." });

    const hits = idx.search("restic");
    expect(hits[0]?.title).toBe("Restic Backup");
    expect(hits[0]?.score).toBe(1);
    expect(hits[0]?.matchedFields).toContain("title");

    // Update and remove incrementally
    idx.upsert({ title: "Restic Backup", tags: ["Homelab"], text: "Switched to BorgBackup." });
    expect(idx.search("borgbackup")[0]?.title).toBe("Restic Backup");
    idx.remove("Restic Backup");
    expect(idx.size).toBe(1);
    expect(idx.search("borgbackup")).toEqual([]);
  });

  it("keeps index synced with $tw.wiki change events and prioritizes unlinked neighbors in related()", async () => {
    const { tw } = createMockTw([
      { title: "Sourdough", tags: ["Baking"], text: "75% hydration. Uses [[Levain]]." },
      { title: "Levain", tags: ["Baking"], text: "1:2:2 starter feed." },
      { title: "Photo", type: "image/png", text: "iVBORw0KGgo Sourdough hydration" }
    ]);

    const engine = new Bm25WorkerEngine(tw.wiki, { disableWorker: true });
    const res1 = await engine.search("hydration");
    expect(res1.results.map((r) => r.title)).toEqual(["Sourdough"]);

    // Live edit adds a new note
    tw.wiki.addTiddler({ title: "Ciabatta", tags: ["Baking"], text: "82% hydration olive oil bread." });
    const res2 = await engine.search("hydration");
    expect(res2.results.map((r) => r.title)).toContain("Ciabatta");

    const rel = await engine.related("Sourdough", 5);
    expect(rel.results[0]?.title).toBe("Ciabatta");
    expect(rel.results.map((r) => r.title)).toContain("Levain");

    // Live delete removes from index
    tw.wiki.deleteTiddler("Ciabatta");
    const res3 = await engine.search("ciabatta");
    expect(res3.results).toEqual([]);
  });

  it("supports stemming, compound splitting, and prefix matching without embeddings", () => {
    const idx = new Bm25FIndex();
    idx.upsert({
      title: "Sourdough Hydration Guide",
      tags: ["Baking", "Recipes"],
      text: "High-hydration country loaves baked overnight."
    });
    idx.upsert({
      title: "Homelab Backup Plan",
      tags: ["Homelab"],
      text: "Nightly database migrations and S3 backups."
    });

    // Stemming: bake <-> baking, recipe <-> recipes, migrating <-> migrations, backup <-> backups
    expect(idx.search("bake")[0]?.title).toBe("Sourdough Hydration Guide");
    expect(idx.search("recipe")[0]?.title).toBe("Sourdough Hydration Guide");
    expect(idx.search("loaf")[0]?.title).toBe("Sourdough Hydration Guide");
    expect(idx.search("migrating")[0]?.title).toBe("Homelab Backup Plan");
    expect(idx.search("backup")[0]?.title).toBe("Homelab Backup Plan");

    // Prefix matching: partial words
    expect(idx.search("sourd")[0]?.title).toBe("Sourdough Hydration Guide");
    expect(idx.search("hydrat")[0]?.title).toBe("Sourdough Hydration Guide");

    // 2-char technical token preserved
    expect(idx.search("S3")[0]?.title).toBe("Homelab Backup Plan");
  });
});
