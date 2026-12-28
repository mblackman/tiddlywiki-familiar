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
