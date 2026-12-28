export interface VectorRecord {
  title: string;
  hash: string;
  model: string;
  dim: number;
  int8: Int8Array;
}

export interface VectorSearchHit {
  title: string;
  cosine: number;
}

/**
 * Fast deterministic 64-bit FNV-1a hex hash (no WebCrypto required; safe on file:// and http://).
 */
export function contentHashHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

/**
 * L2-normalize a Float32 vector and quantize uniformly to signed Int8 [-127, 127].
 * Reduces RAM and IndexedDB storage by 4x while preserving ~99% cosine rank fidelity.
 */
export function quantizeL2ToInt8(vec: Float32Array | number[]): Int8Array {
  const n = vec.length;
  let normSq = 0;
  for (let i = 0; i < n; i++) {
    const v = vec[i] ?? 0;
    normSq += v * v;
  }
  const invNorm = normSq > 0 ? 1 / Math.sqrt(normSq) : 0;
  const out = new Int8Array(n);
  for (let i = 0; i < n; i++) {
    const normalized = (vec[i] ?? 0) * invNorm;
    const scaled = Math.round(normalized * 127);
    out[i] = Math.max(-127, Math.min(127, scaled));
  }
  return out;
}

export function cosineInt8(a: Int8Array, b: Int8Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < len; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na * nb);
  return denom > 0 ? dot / denom : 0;
}

const DB_NAME = "tiddlywiki-familiar-vectors-v1";
const STORE_NAME = "vectors";

interface StoredIdbRow {
  key: string; // `${scope}\0${model}\0${dim}\0${title}`
  scope: string;
  model: string;
  dim: number;
  title: string;
  hash: string;
  bytes: ArrayBuffer;
}

export class Int8VectorStore {
  private readonly scope: string;
  private readonly records = new Map<string, VectorRecord>();
  private db: IDBDatabase | null = null;
  private activeModel = "";
  private activeDim = 0;
  private loadedKey = "";

  constructor(scope: string) {
    this.scope = scope;
  }

  get size(): number {
    return this.records.size;
  }

  get(title: string): VectorRecord | undefined {
    return this.records.get(title);
  }

  titles(): string[] {
    return Array.from(this.records.keys());
  }

  private idbKey(title: string, model: string, dim: number): string {
    return `${this.scope}\0${model}\0${dim}\0${title}`;
  }

  async open(model: string, dim: number): Promise<void> {
    const targetKey = `${model}\0${dim}`;
    if (this.activeModel !== model || this.activeDim !== dim) {
      this.records.clear();
      this.activeModel = model;
      this.activeDim = dim;
      this.loadedKey = "";
    }

    // Already loaded into memory for this (model, dim): skip redundant IndexedDB getAll().
    if (this.loadedKey === targetKey) return;

    if (typeof navigator !== "undefined" && navigator.storage?.persist) {
      void navigator.storage.persist().catch(() => {});
    }

    if (typeof indexedDB === "undefined") {
      this.loadedKey = targetKey;
      return;
    }

    if (!this.db) {
      this.db = await new Promise<IDBDatabase | null>((resolve) => {
        try {
          const req = indexedDB.open(DB_NAME, 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
              db.createObjectStore(STORE_NAME, { keyPath: "key" });
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    }

    if (!this.db) {
      this.loadedKey = targetKey;
      return;
    }

    await new Promise<void>((resolve) => {
      try {
        const tx = this.db!.transaction(STORE_NAME, "readonly");
        const store = tx.objectStore(STORE_NAME);
        const req = store.getAll();
        req.onsuccess = () => {
          const rows = (req.result as StoredIdbRow[]) ?? [];
          for (const row of rows) {
            // Match by scope + model (allow actual provider dim, e.g., Ollama 768d).
            if (row.scope === this.scope && row.model === model) {
              this.records.set(row.title, {
                title: row.title,
                hash: row.hash,
                model: row.model,
                dim: row.dim,
                int8: new Int8Array(row.bytes)
              });
            }
          }
          resolve();
        };
        req.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
    this.loadedKey = targetKey;
  }

  hasFresh(title: string, hash: string): boolean {
    const rec = this.records.get(title);
    return Boolean(rec && rec.hash === hash && rec.model === this.activeModel);
  }

  async put(title: string, hash: string, vec: Float32Array | number[]): Promise<void> {
    const int8 = quantizeL2ToInt8(vec);
    const actualDim = int8.length || this.activeDim;
    const rec: VectorRecord = {
      title,
      hash,
      model: this.activeModel,
      dim: actualDim,
      int8
    };
    this.records.set(title, rec);

    if (!this.db) return;
    const row: StoredIdbRow = {
      key: this.idbKey(title, rec.model, rec.dim),
      scope: this.scope,
      model: rec.model,
      dim: rec.dim,
      title,
      hash,
      bytes: int8.buffer.slice(int8.byteOffset, int8.byteOffset + int8.byteLength) as ArrayBuffer
    };
    await new Promise<void>((resolve) => {
      try {
        const tx = this.db!.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).put(row);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async remove(title: string): Promise<void> {
    const existing = this.records.get(title);
    this.records.delete(title);
    if (!this.db) return;
    const key = this.idbKey(title, existing?.model || this.activeModel, existing?.dim || this.activeDim);
    await new Promise<void>((resolve) => {
      try {
        const tx = this.db!.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async clear(): Promise<void> {
    this.records.clear();
    this.loadedKey = "";
    if (!this.db) return;
    // Scope-isolated clear: delete only records belonging to this wiki scope.
    await new Promise<void>((resolve) => {
      try {
        const tx = this.db!.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const req = store.getAll();
        req.onsuccess = () => {
          const rows = (req.result as StoredIdbRow[]) ?? [];
          for (const row of rows) {
            if (row.scope === this.scope) {
              store.delete(row.key);
            }
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  searchByInt8(
    qInt8: Int8Array,
    opts?: { limit?: number; allowedTitles?: Set<string>; excludeTitle?: string }
  ): VectorSearchHit[] {
    const limit = opts?.limit ?? 20;
    const scored: VectorSearchHit[] = [];

    for (const [title, rec] of this.records.entries()) {
      if (opts?.excludeTitle && title === opts.excludeTitle) continue;
      if (opts?.allowedTitles && !opts.allowedTitles.has(title)) continue;
      const cos = cosineInt8(qInt8, rec.int8);
      if (cos > 0) {
        scored.push({ title, cosine: cos });
      }
    }

    scored.sort((a, b) => b.cosine - a.cosine || a.title.localeCompare(b.title));
    return scored.slice(0, limit);
  }

  search(
    queryVec: Float32Array | number[],
    opts?: { limit?: number; allowedTitles?: Set<string>; excludeTitle?: string }
  ): VectorSearchHit[] {
    return this.searchByInt8(quantizeL2ToInt8(queryVec), opts);
  }
}
