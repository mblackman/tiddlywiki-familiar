export interface TextChunk {
  section: string;
  text: string;
  index: number;
}

/**
 * Fast pure-string TW5 wikitext normalizer for bulk indexing.
 * Never calls $tw.wiki.renderTiddler() so 20k-tiddler wikis never freeze the main thread
 * and dashboard transclusions never leak unrelated notes into the index.
 */
export function normalizeWikitext(raw: string): string {
  if (!raw) return "";
  let s = raw.replace(/\r\n/g, "\n");
  // Drop TW5 pragma lines (\define, \procedure, \function, \rules, \whitespace, \import, \end)
  s = s.replace(/^\\(?:define|procedure|function|widget|rules|whitespace|import|end)\b.*$/gm, " ");
  // Convert [[Display|Target]] -> Display Target and [[Target]] -> Target
  s = s.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$1 $2");
  s = s.replace(/\[\[([^\]]+)\]\]/g, "$1");
  // Convert [ext[Display|url]] -> Display
  s = s.replace(/\[ext\[([^\]|]+)(?:\|[^\]]+)?\]\]/g, "$1");
  // Strip transclusions {{...}} and filtered transclusions {{{...}}}
  s = s.replace(/\{\{\{[^}]*\}\}\}/g, " ");
  s = s.replace(/\{\{[^}]*\}\}/g, " ");
  // Strip TW5 widgets (<$list ...>, </$list>) and HTML tags
  s = s.replace(/<\/?\$[a-z0-9-]+(?:\s[^>]*)?>/gi, " ");
  s = s.replace(/<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?>/gi, " ");
  // Strip macro calls <<foo ...>>
  s = s.replace(/<<[^>]*>>/g, " ");
  // Strip inline formatting delimiters while keeping inner text
  s = s.replace(/''|\/\/|__|~~|\^\^|,,/g, "");
  s = s.replace(/@@\.?[a-zA-Z0-9_.:; -]*\s*/g, " ");
  s = s.replace(/@@/g, " ");
  // Normalize headings and list markers cleanly while preserving line structure
  s = s.replace(/^[!#]{1,6}\s*/gm, "");
  s = s.replace(/^\s*[*#;:]+\s+/gm, "");
  s = s.replace(/[ \t]+/g, " ");
  s = s.replace(/\n{3,}/g, "\n\n");
  return s.trim();
}

/**
 * Section-aware chunker splitting along TW5 (!, !!, !!!) and Markdown (#, ##, ###) headings
 * into ~1200-1800 char chunks with ~150 char overlap.
 */
export function chunkNoteBySections(
  rawText: string,
  opts?: { maxChunkChars?: number; overlapChars?: number }
): TextChunk[] {
  const maxChars = opts?.maxChunkChars ?? 1600;
  const overlap = opts?.overlapChars ?? 150;
  const lines = (rawText || "").replace(/\r\n/g, "\n").split("\n");

  const sections: Array<{ heading: string; body: string }> = [];
  let currentHeading = "";
  let currentLines: string[] = [];

  const flush = () => {
    const normalized = normalizeWikitext(currentLines.join("\n"));
    if (normalized) {
      sections.push({ heading: currentHeading, body: normalized });
    }
    currentLines = [];
  };

  for (const line of lines) {
    const twHeading = line.match(/^(!{1,6})\s+(.+)$/);
    const mdHeading = line.match(/^(#{1,6})\s+(.+)$/);
    if (twHeading && twHeading[2]) {
      flush();
      currentHeading = twHeading[2].trim();
      continue;
    }
    if (mdHeading && mdHeading[2]) {
      flush();
      currentHeading = mdHeading[2].trim();
      continue;
    }
    currentLines.push(line);
  }
  flush();

  if (sections.length === 0) {
    const normalized = normalizeWikitext(rawText);
    return normalized ? [{ section: "", text: normalized.slice(0, maxChars), index: 0 }] : [];
  }

  const chunks: TextChunk[] = [];
  for (const sec of sections) {
    if (sec.body.length <= maxChars) {
      chunks.push({ section: sec.heading, text: sec.body, index: chunks.length });
      continue;
    }
    let start = 0;
    while (start < sec.body.length) {
      const end = Math.min(start + maxChars, sec.body.length);
      const slice = sec.body.slice(start, end).trim();
      if (slice) {
        chunks.push({ section: sec.heading, text: slice, index: chunks.length });
      }
      if (end >= sec.body.length) break;
      start = Math.max(start + 1, end - overlap);
    }
  }
  return chunks;
}

export function buildContextualChunkHeader(meta: {
  title: string;
  tags: string[];
  modified?: string;
  section?: string;
}): string {
  const parts = [`Title: ${meta.title}`];
  if (meta.tags.length > 0) parts.push(`Tags: ${meta.tags.join(", ")}`);
  if (meta.modified) parts.push(`Modified: ${meta.modified}`);
  if (meta.section) parts.push(`Section: ${meta.section}`);
  return parts.join(" | ");
}
