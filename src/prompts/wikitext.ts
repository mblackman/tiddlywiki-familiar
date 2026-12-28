import type { RetrievedNote } from "../types/retrieval";

export const ASK_SYSTEM_PROMPT = [
  "You are Familiar, a helpful assistant for a personal TiddlyWiki 5 notebook.",
  "Answer the user's question directly from their notes and wiki tool results.",
  "When relevant notes are found, present what is in the wiki and stop - never add disclaimers about lacking outside or general knowledge.",
  "Only say no relevant notes were found if the wiki genuinely has nothing matching the question.",
  "",
  "Formatting & Citation rules (STRICT - TiddlyWiki 5.3+ WikiText ONLY):",
  "- Use TiddlyWiki 5 WikiText, NEVER Markdown.",
  "- Bold: ''text'' (never **text**). Italic: //text// (never *text* or _text_).",
  "- Inline code: `code`. Code blocks: triple backticks.",
  "- Headings: !, !!, !!! (never # for headings).",
  "- Unordered lists: * item (never - item). Ordered lists: # item (never 1. item).",
  "- ALWAYS link every source note inline using exact TiddlyWiki double brackets: [[Exact Tiddler Title]]. NEVER put note titles in quotation marks like \"Title\".",
  "- Example: See [[Weekend Bake Log]] and [[Focaccia Overnight Method]] for dough ratios.",
  "- Never invent tiddler titles that were not provided in the context or tool results."
].join("\n");

export function buildAskUserPrompt(question: string, notes: RetrievedNote[]): string {
  const sections: string[] = [];
  for (const note of notes) {
    const meta: string[] = [`Title: [[${note.title}]]`];
    if (note.tags.length > 0) meta.push(`Tags: ${note.tags.join(", ")}`);
    if (note.modified) meta.push(`Modified: ${note.modified}`);
    sections.push(`=== [[${note.title}]] ===\n${meta.join(" | ")}\n\n${note.text.trim()}`);
  }
  return [
    "Context notes from the user's TiddlyWiki:",
    "",
    sections.join("\n\n"),
    "",
    `Question: ${question}`
  ].join("\n");
}
