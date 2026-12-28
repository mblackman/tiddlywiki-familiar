import { describe, expect, it, vi } from "vitest";
import { DirectEmbedClient, applyEmbeddingPrefix } from "../../src/embeddings/embedClient";
import { Int8VectorStore, cosineInt8, quantizeL2ToInt8 } from "../../src/embeddings/vectorStore";
import { HybridRetrievalEngine, fuseReciprocalRank } from "../../src/retrieval/hybridEngine";
import { Bm25WorkerEngine } from "../../src/retrieval/workerClient";
import { createMockTw } from "./helpers/mockWiki";

describe("Int8VectorStore & Quantization", () => {
  it("preserves cosine similarity accurately under L2 Int8 quantization", () => {
    const a = new Float32Array([0.8, 0.2, -0.5, 0.1]);
    const b = new Float32Array([0.78, 0.22, -0.48, 0.12]);
    const c = new Float32Array([-0.8, -0.2, 0.5, -0.1]);

    const qa = quantizeL2ToInt8(a);
    const qb = quantizeL2ToInt8(b);
    const qc = quantizeL2ToInt8(c);

    expect(cosineInt8(qa, qb)).toBeGreaterThan(0.99);
    expect(cosineInt8(qa, qc)).toBeLessThan(-0.99);
  });

  it("indexes and ranks by cosine similarity in memory when IndexedDB is unavailable", async () => {
    const store = new Int8VectorStore("test-scope");
    await store.open("gemini-embedding-001", 4);
    await store.put("Burnout Log", "h1", [0.9, 0.1, 0, 0]);
    await store.put("Pizza Dough", "h2", [0, 0, 0.9, 0.1]);

    expect(store.hasFresh("Burnout Log", "h1")).toBe(true);
    const hits = store.search([0.88, 0.12, 0, 0], { limit: 2 });
    expect(hits[0]?.title).toBe("Burnout Log");
  });
});

describe("DirectEmbedClient", () => {
  it("applies Nomic asymmetric prefixes and sends minimal CORS headers", async () => {
    expect(applyEmbeddingPrefix("nomic-embed-text", "hello", "document")).toBe("search_document: hello");
    expect(applyEmbeddingPrefix("nomic-embed-text", "hello", "query")).toBe("search_query: hello");
    expect(applyEmbeddingPrefix("text-embedding-3-small", "hello", "query")).toBe("hello");

    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toContain(":batchEmbedContents");
      const headers = init?.headers as Record<string, string>;
      expect(Object.keys(headers).sort()).toEqual(["Content-Type", "x-goog-api-key"]);
      const body = JSON.parse(String(init?.body)) as { requests: Array<{ outputDimensionality: number }> };
      expect(body.requests[0]?.outputDimensionality).toBe(512);
      return new Response(JSON.stringify({ embeddings: [{ values: [1, 0, 0, 0] }] }), { status: 200 });
    });

    const client = new DirectEmbedClient(
      {
        provider: "gemini",
        adapter: "gemini-native",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "k",
        requiresApiKey: true,
        model: "gemini-embedding-001",
        dimensions: 512
      },
      fetchMock as typeof fetch
    );
    const vecs = await client.embedBatch(["test note"], "document");
    expect(vecs.length).toBe(1);
  });
});

describe("HybridRetrievalEngine & RRF", () => {
  it("surfaces pure synonym matches via RRF when semantic layer is enabled", async () => {
    const { tw } = createMockTw([
      { title: "On-Call Exhaustion", tags: ["Journal"], text: "Feeling completely drained after night pager duty." },
      { title: "Sourdough", tags: ["Baking"], text: "75% hydration flour and water." }
    ]);

    const embedFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      const data = body.input.map((text, index) => ({
        index,
        embedding:
          text.includes("drained") || text.includes("burned out")
            ? [1, 0, 0, 0]
            : [0, 1, 0, 0]
      }));
      return new Response(JSON.stringify({ data }), { status: 200 });
    });

    const lexical = new Bm25WorkerEngine(tw.wiki, { disableWorker: true });
    const store = new Int8VectorStore("test-hybrid");
    const hybrid = new HybridRetrievalEngine({
      wiki: tw.wiki,
      lexical,
      vectorStore: store,
      isEmbeddingsEnabled: () => true,
      getEmbeddingConfig: () => ({
        provider: "openai",
        adapter: "openai-compat",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test",
        requiresApiKey: true,
        model: "text-embedding-3-small",
        dimensions: 4
      }),
      fetchFn: embedFetch as typeof fetch
    });

    await hybrid.indexWikiVectors();

    // Query has zero lexical overlap with "On-Call Exhaustion" ("burned out" vs "drained")
    const res = await hybrid.search("burned out", { limit: 5 });
    expect(res.results[0]?.title).toBe("On-Call Exhaustion");
    expect(res.results[0]?.matchedFields).toContain("semantic");
    expect(res.results[0]!.score).toBeLessThanOrEqual(1);
  });

  it("fuses lexical and semantic rankings cleanly with bounded 0..1 RRF scores", () => {
    const fused = fuseReciprocalRank(
      [{ title: "A", score: 1, snippet: "sA", matchedFields: ["title"] }],
      [
        { title: "B", cosine: 0.95 },
        { title: "A", cosine: 0.9 }
      ]
    );
    expect(fused[0]?.title).toBe("A");
    expect(fused[0]!.score).toBe(1);
    expect(fused[0]?.matchedFields).toEqual(["title", "semantic"]);
  });
});
