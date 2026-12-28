import type { TwTiddler } from "../types/tw";

const ALLOWED_TEXT_MIMES = new Set<string>([
  "",
  "text/vnd.tiddlywiki",
  "text/markdown",
  "text/x-markdown",
  "text/plain",
  "text/html"
]);

export function isIndexableMimeType(type: unknown): boolean {
  const normalized = String(type ?? "")
    .trim()
    .toLowerCase()
    .split(";")[0]
    ?.trim() ?? "";
  return ALLOWED_TEXT_MIMES.has(normalized);
}

export function isIndexableTiddler(
  tiddler: TwTiddler | undefined,
  opts?: { allowSystem?: boolean }
): boolean {
  if (!tiddler || !tiddler.fields) return false;
  const title = tiddler.fields.title;
  if (!title) return false;
  if (tiddler.fields["draft.of"]) return false;
  if (!opts?.allowSystem && title.startsWith("$:/")) return false;
  return isIndexableMimeType(tiddler.fields.type);
}

export function extractTags(tiddler: TwTiddler): string[] {
  const raw = tiddler.fields.tags;
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((t) => String(t).trim()).filter(Boolean);
  }
  // Simple fallback parser if tags arrive as a string list.
  const out: string[] = [];
  const regex = /\[\[([^\]]+)\]\]|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(String(raw))) !== null) {
    const val = (m[1] || m[2] || "").trim();
    if (val) out.push(val);
  }
  return out;
}
