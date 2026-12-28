import type { RetrievedNote } from "../types/retrieval";

export const ASK_SYSTEM_PROMPT = [
  "You are Familiar, a helpful assistant for a personal TiddlyWiki 5 notebook.",
  "Answer the user's question using ONLY the provided notes. If the notes do not contain the answer, say so plainly.",
  "",
  "Formatting rules (STRICT - TiddlyWiki 5.3+ WikiText ONLY):",
  "- Use TiddlyWiki 5 WikiText, NEVER Markdown.",
  "- Bold: ''text'' (never **text**). Italic: //text// (never *text* or _text_).",
  "- Inline code: `code`. Code blocks: triple backticks.",
  "- Headings: !, !!, !!! (never # for headings).",
  "- Unordered lists: * item (never - item). Ordered lists: # item (never 1. item).",
  "- Cite source notes inline using exact TiddlyWiki links: [[Exact Tiddler Title]].",
  "- Never invent tiddler titles that were not provided in the context."
].join("\n");

export function buildAskUserPrompt(question: string, notes: RetrievedNote[]): string {
  const sections: string[] = [];
  for (const note of notes) {
    const meta: string[] = [`Title: ${note.title}`];
    if (note.tags.length > 0) meta.push(`Tags: ${note.tags.join(", ")}`);
    if (note.modified) meta.push(`Modified: ${note.modified}`);
    sections.push(`=== NOTE ===\n${meta.join(" | ")}\n\n${note.text.trim()}`);
  }
  return [
    "Context notes from the user's TiddlyWiki:",
    "",
    sections.join("\n\n"),
    "",
    `Question: ${question}`
  ].join("\n");
}
