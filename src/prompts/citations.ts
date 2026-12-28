function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Regex matching spans that must never be mutated by linkification or auto-linking:
 * fenced code blocks, inline code, existing [[wikilinks]], external URLs,
 * TW5 widgets/HTML tags, and <<macros>>.
 */
export const PROTECTED_WIKITEXT_SPAN_RE =
  /(```[\s\S]*?```|`[^`\n]+`|\[\[[^\]]+\]\]|https?:\/\/[^\s\]<>"]+|<\/?\$?[A-Za-z][^>]*>|<<[^>]+>>)/g;

function isProtectedSpan(seg: string): boolean {
  return (
    seg.startsWith("`") ||
    seg.startsWith("[[") ||
    seg.startsWith("http://") ||
    seg.startsWith("https://") ||
    seg.startsWith("<")
  );
}

/**
 * Converts stray Markdown syntax emitted by small/fast LLMs (**bold**, ## headings,
 * - bullets, 1. numbered lists, [label](https://...)) into native TiddlyWiki 5 WikiText
 * while preserving valid TW5 `# item` ordered lists, fenced code blocks, and inline code spans.
 */
export function sanitizeWikitextOutput(raw: string): string {
  if (!raw) return raw;
  const segments = raw.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  return segments
    .map((seg) => {
      if (seg.startsWith("`")) return seg;
      const lines = seg.split("\n");
      let prevNonEmptyWasOrderedList = false;
      const outLines = lines.map((line) => {
        let out = line;

        // Markdown ordered lists (1. item, 2) item) -> TW5 (# item), preserving nesting
        const mdOrdered = /^([ \t]*)\d+[.)]\s+(.*)$/.exec(out);
        if (mdOrdered) {
          const indent = mdOrdered[1] ?? "";
          const item = mdOrdered[2] ?? "";
          const level = Math.floor(indent.replace(/\t/g, "  ").length / 2) + 1;
          out = `${"#".repeat(level)} ${item}`;
          prevNonEmptyWasOrderedList = true;
        } else if (/^#{1,6}\s+/.test(out)) {
          // Single `# item` is always a valid TW5 ordered list; never rewrite it to `!`.
          // Multi-hash `##+ text` is converted to `!!+ text` only when NOT continuing a TW5 `#` list.
          const multiHash = /^(#{2,6})\s+(.+)$/.exec(out);
          if (multiHash && multiHash[1] && multiHash[2] && !prevNonEmptyWasOrderedList) {
            out = `${"!".repeat(multiHash[1].length)} ${multiHash[2]}`;
            prevNonEmptyWasOrderedList = false;
          } else {
            prevNonEmptyWasOrderedList = true;
          }
        } else {
          if (out.trim().length > 0) prevNonEmptyWasOrderedList = false;
          // Markdown unordered bullets (- item or + item) -> TW5 (* item), preserving nesting
          out = out.replace(/^([ \t]*)[-+]\s+/, (_m, indent: string) => {
            const level = Math.floor(indent.replace(/\t/g, "  ").length / 2) + 1;
            return `${"*".repeat(level)} `;
          });
        }

        // Markdown bold (**text**) -> TW5 (''text'')
        out = out.replace(/\*\*([^*\n]+?)\*\*/g, "''$1''");
        // Markdown external links ([label](https://...)) -> TW5 ([[label|https://...]])
        out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "[[$1|$2]]");
        return out;
      });
      return outLines.join("\n");
    })
    .join("");
}

/**
 * Ensures any retrieved tiddler titles mentioned in an LLM answer (whether quoted
 * like "Weekend Bake Log" or bare text) are converted into clickable TiddlyWiki [[Title]]
 * links, while leaving existing [[...]] links, code blocks, inline code, URLs, widgets,
 * and macros untouched.
 */
export function linkifyKnownTitles(answer: string, allowedTitles: Iterable<string>): string {
  const titles = Array.from(new Set(allowedTitles))
    .map((t) => t.trim())
    .filter((t) => t.length >= 3)
    .sort((a, b) => b.length - a.length);

  if (!answer || titles.length === 0) return answer;

  const segments = answer.split(PROTECTED_WIKITEXT_SPAN_RE);

  return segments
    .map((seg) => {
      if (isProtectedSpan(seg)) return seg;
      let out = seg;
      for (const title of titles) {
        const escaped = escapeRegExp(title);
        // Replace quoted ("Title") or bare boundary-delimited occurrences (never inline `code`).
        const rx = new RegExp(
          `(?:"${escaped}"|(?<![A-Za-z0-9_\\[])${escaped}(?![A-Za-z0-9_\\]]))`,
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
