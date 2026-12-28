import { Bm25FIndex, type Bm25Document } from "./bm25f";

type WorkerRequest =
  | { id: number; type: "bulkUpsert"; docs: Bm25Document[] }
  | { id: number; type: "upsert"; doc: Bm25Document }
  | { id: number; type: "remove"; title: string }
  | {
      id: number;
      type: "search";
      query: string;
      limit: number;
      allowedTitles?: string[];
      excludeTitle?: string;
    }
  | { id: number; type: "stats" };

const index = new Bm25FIndex();

const workerScope = self as unknown as {
  onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (msg: unknown) => void;
};

workerScope.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  try {
    if (msg.type === "bulkUpsert") {
      for (const doc of msg.docs) index.upsert(doc);
      workerScope.postMessage({ id: msg.id, ok: true, size: index.size });
    } else if (msg.type === "upsert") {
      index.upsert(msg.doc);
      workerScope.postMessage({ id: msg.id, ok: true, size: index.size });
    } else if (msg.type === "remove") {
      index.remove(msg.title);
      workerScope.postMessage({ id: msg.id, ok: true, size: index.size });
    } else if (msg.type === "search") {
      const allowed = msg.allowedTitles ? new Set(msg.allowedTitles) : undefined;
      const hits = index.search(msg.query, {
        limit: msg.limit,
        allowedTitles: allowed,
        excludeTitle: msg.excludeTitle
      });
      workerScope.postMessage({ id: msg.id, ok: true, hits });
    } else if (msg.type === "stats") {
      workerScope.postMessage({ id: msg.id, ok: true, size: index.size });
    }
  } catch (err) {
    workerScope.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    });
  }
};
