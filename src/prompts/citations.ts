function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Converts stray Markdown syntax emitted by small/fast LLMs (**bold**, # headings,
 * - bullets, [label](https://...)) into native TiddlyWiki 5 WikiText while preserving
 * fenced code blocks and inline code spans verbatim.
 */
export function sanitizeWikitextOutput(raw: string): string {
  if (!raw) return raw;
  const segments = raw.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  return segments
    .map((seg) => {
      if (seg.startsWith("`")) return seg;
      let out = seg;
      // Markdown headings (# H1, ## H2, ### H3) -> TW5 (! H1, !! H2, !!! H3)
      out = out.replace(/^(#{1,6})\s+(.+)$/gm, (_m, hashes: string, heading: string) => {
        return `${"!".repeat(hashes.length)} ${heading}`;
      });
      // Markdown unordered bullets (- item or + item) -> TW5 (* item), preserving nesting
      out = out.replace(/^([ \t]*)[-+]\s+/gm, (_m, indent: string) => {
        const level = Math.floor(indent.replace(/\t/g, "  ").length / 2) + 1;
        return `${"*".repeat(level)} `;
      });
      // Markdown bold (**text**) -> TW5 (''text'')
      out = out.replace(/\*\*([^*\n]+?)\*\*/g, "''$1''");
      // Markdown external links ([label](https://...)) -> TW5 ([[label|https://...]])
      out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "[[$1|$2]]");
      return out;
    })
    .join("");
}

/**
 * Ensures any retrieved tiddler titles mentioned in an LLM answer (whether quoted
 * like "Weekend Bake Log", backticked like `Weekend Bake Log`, or bare text) are
 * converted into clickable TiddlyWiki [[Title]] links, while leaving existing
 * [[...]] links and fenced code blocks untouched.
 */
export function linkifyKnownTitles(answer: string, allowedTitles: Iterable<string>): string {
  const titles = Array.from(new Set(allowedTitles))
    .map((t) => t.trim())
    .filter((t) => t.length >= 3)
    .sort((a, b) => b.length - a.length);

  if (!answer || titles.length === 0) return answer;

  // Split around fenced code blocks (```...```) and existing [[...]] links so we never double-wrap.
  const segments = answer.split(/(```[\s\S]*?```|\[\[[^\]]+\]\])/g);

  return segments
    .map((seg) => {
      if (seg.startsWith("```") || seg.startsWith("[[")) return seg;
      let out = seg;
      for (const title of titles) {
        const escaped = escapeRegExp(title);
        // Replace quoted ("Title", 'Title', `Title`) or bare boundary-delimited occurrences.
        const rx = new RegExp(
          `(?:"${escaped}"|\`${escaped}\`|(?<![A-Za-z0-9_\\[])${escaped}(?![A-Za-z0-9_\\]]))`,
          "g"
        );
        // Re-split around any [[...]] introduced by earlier (longer) titles in this loop.
        out = out
          .split(/(\[\[[^\]]+\]\])/g)
          .map((sub) => (sub.startsWith("[[") ? sub : sub.replace(rx, `[[${title}]]`)))
          .join("");
      }
      return out;
    })
    .join("");
}

export function extractCitations(answer: string, allowedTitles: Iterable<string>): string[] {
  const allowed = allowedTitles instanceof Set ? allowedTitles : new Set(allowedTitles);
  const seen = new Set<string>();
  const out: string[] = [];
  const regex = /\[\[([^\]]+)\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(answer)) !== null) {
    const inner = match[1];
    if (!inner) continue;
    const pipeIdx = inner.indexOf("|");
    const target = (pipeIdx === -1 ? inner : inner.slice(pipeIdx + 1)).trim();
    if (!target || seen.has(target)) continue;
    if (allowed.has(target)) {
      seen.add(target);
      out.push(target);
    }
  }
  return out;
}
