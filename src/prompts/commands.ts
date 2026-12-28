export type NoteCommand = "summarize" | "tags" | "tasks" | "digest" | "title";

export const COMMAND_INPUT_BUDGET = 24000;

export interface CommandSpec {
  system: string;
  buildPrompt: (title: string, text: string, vocabulary?: string[]) => string;
  maxOutputTokens: number;
}

export const COMMAND_SPECS: Record<NoteCommand, CommandSpec> = {
  summarize: {
    system: [
      "You summarize notes from a personal TiddlyWiki 5 notebook.",
      "Reply with only a 2-3 sentence summary in plain TiddlyWiki 5 WikiText.",
      "No preamble, no headings, no Markdown (**bold** or # headings)."
    ].join(" "),
    buildPrompt: (title, text) =>
      `Summarize the following note in 2-3 sentences.\n\nTitle: ${title}\n\n${text.slice(0, COMMAND_INPUT_BUDGET)}`,
    maxOutputTokens: 320
  },
  tags: {
    system: [
      "You suggest tags for notes in a personal TiddlyWiki 5 notebook.",
      "Reply with one tag per line, at most 5 lines, no bullets, numbering, quotes, or commentary.",
      "Prefer reusing tags from the existing vocabulary when they fit; only invent a new tag when nothing existing applies.",
      "Tags may contain spaces."
    ].join(" "),
    buildPrompt: (title, text, vocabulary) =>
      `Existing tags in this wiki: ${(vocabulary && vocabulary.length > 0 ? vocabulary.join(", ") : "(none yet)")}\n\nSuggest tags for the following note.\n\nTitle: ${title}\n\n${text.slice(0, COMMAND_INPUT_BUDGET)}`,
    maxOutputTokens: 160
  },
  tasks: {
    system: [
      "You extract open action items from notes in a personal TiddlyWiki 5 notebook.",
      "Reply with a TiddlyWiki 5 unordered bullet list using `* ` (never `- ` or Markdown), one task per line, most urgent first.",
      "If there are no open action items, reply with exactly: (no tasks found)"
    ].join(" "),
    buildPrompt: (title, text) =>
      `Extract the open action items from the following note.\n\nTitle: ${title}\n\n${text.slice(0, COMMAND_INPUT_BUDGET)}`,
    maxOutputTokens: 512
  },
  digest: {
    system: [
      "You write a compact digest of a chat conversation from a personal TiddlyWiki 5 notebook so it can be found later.",
      "Reply with 2-4 plain sentences capturing what was asked and the key conclusions or facts.",
      "Keep any [[Tiddler Title]] links intact as TiddlyWiki links (never replace them with quotes).",
      "No preamble, no headings, no bullet lists, no Markdown."
    ].join(" "),
    buildPrompt: (title, text) =>
      `Digest the following conversation.\n\nTitle: ${title}\n\n${text.slice(0, COMMAND_INPUT_BUDGET)}`,
    maxOutputTokens: 280
  },
  title: {
    system:
      "You write titles for notes in a personal TiddlyWiki 5 notebook. Reply with a single concise title of at most 60 characters, no quotes or commentary.",
    buildPrompt: (_title, text) =>
      `Suggest a title for the following note.\n\n${text.slice(0, COMMAND_INPUT_BUDGET)}`,
    maxOutputTokens: 64
  }
};

export function parseTagSuggestions(raw: string, maxTags = 5): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const cleaned = rawLine
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
      .replace(/^["'`#]+|["'`]+$/g, "")
      .replace(/[\[\]{}|<>]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= maxTags) break;
  }
  return out;
}

export function normalizeTasksWikitext(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /^\(no tasks found\)$/i.test(trimmed)) {
    return "(no tasks found)";
  }
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const m = line.match(/^(?:[-*+]|\d+[.)])\s+(.*)$/);
      if (m && m[1]) return `* ${m[1].trim()}`;
      return line.startsWith("*") ? line : `* ${line}`;
    });
  return lines.length > 0 ? lines.join("\n") : "(no tasks found)";
}
