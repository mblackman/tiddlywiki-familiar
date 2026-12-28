import type { ChatMessage } from "../types/provider";
import type { TwGlobal } from "../types/tw";

export const CHAT_PREFIX = "$:/temp/familiar/chat/";
export const SAVED_CHAT_PREFIX = "$:/familiar/chat/";
export const CHAT_NOTE_STATE = "$:/state/familiar/chat-note";
export const NEW_TITLE_STATE = "$:/temp/volatile/familiar/new-chat-title";
export const NEW_NOTE_OPEN_STATE = "$:/state/familiar/new-note-open";
export const CHAT_TAG = "ai-chat";
export const CHAT_TURN_TAG = "ai-chat-turn";
export const MAX_TURNS = 10;

const NAME_ADJECTIVES = [
  "amber", "bold", "brisk", "calm", "clever", "cosmic", "deft", "dusky",
  "eager", "gentle", "keen", "lively", "lucid", "mellow", "nimble", "quiet",
  "ruby", "silver", "sunny", "swift", "tidy", "vivid", "wandering", "witty"
];
const NAME_NOUNS = [
  "badger", "beacon", "comet", "falcon", "fern", "glacier", "harbor", "heron",
  "lantern", "maple", "meadow", "nebula", "otter", "pebble", "pine", "quill",
  "raven", "river", "sparrow", "thicket", "tide", "walnut", "willow", "wren"
];

export function padTurn(n: number): string {
  return String(n).padStart(6, "0");
}

export function sanitizeTitle(s: string): string {
  return (s || "").replace(/[\[\]{}|<>]/g, " ").replace(/\s+/g, " ").trim();
}

export function uniqueTitle(tw: TwGlobal, base: string): string {
  let title = base;
  let n = 1;
  while (tw.wiki.tiddlerExists(title)) {
    n += 1;
    title = `${base} (${n})`;
  }
  return title;
}

export function randomName(): string {
  const adj = NAME_ADJECTIVES[Math.floor(Math.random() * NAME_ADJECTIVES.length)] ?? "calm";
  const noun = NAME_NOUNS[Math.floor(Math.random() * NAME_NOUNS.length)] ?? "heron";
  return `${adj}-${noun}`;
}

export function expandTitleTemplate(tw: TwGlobal, template: string): string {
  const tpl = template.trim() || "AI Chat: {name}";
  const now = new Date();
  const title = sanitizeTitle(
    tpl
      .replace(/\{name\}/g, randomName)
      .replace(/\{date\}/g, tw.utils.formatDateString(now, "YYYY-0MM-0DD"))
      .replace(/\{time\}/g, tw.utils.formatDateString(now, "0hh:0mm"))
  );
  return title || `AI Chat: ${randomName()}`;
}

export function chatNoteTitleFor(tw: TwGlobal, firstQuestion: string): string {
  let slug = sanitizeTitle(firstQuestion).slice(0, 40).trim();
  if (!slug) slug = tw.utils.formatDateString(new Date(), "YYYY-0MM-0DD 0hh:0mm");
  return uniqueTitle(tw, `AI Chat: ${slug}`);
}

export function migrateLegacyChatTurns(tw: TwGlobal): number {
  let migrated = 0;
  for (const oldTitle of tw.wiki.filterTiddlers(`[tag[${CHAT_TURN_TAG}]!prefix[$:/]]`)) {
    const newTitle = SAVED_CHAT_PREFIX + oldTitle;
    if (tw.wiki.tiddlerExists(newTitle)) continue;
    const tid = tw.wiki.getTiddler(oldTitle);
    if (!tid) continue;
    tw.wiki.addTiddler(new tw.Tiddler(tid.fields, { title: newTitle }));
    tw.wiki.deleteTiddler(oldTitle);
    migrated++;
  }
  return migrated;
}

export function generateChatId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export class ChatTranscriptManager {
  private readonly tw: TwGlobal;
  private readonly onAssistantTurnSaved?: (note: string) => void;

  constructor(tw: TwGlobal, opts?: { onAssistantTurnSaved?: (note: string) => void }) {
    this.tw = tw;
    this.onAssistantTurnSaved = opts?.onAssistantTurnSaved;
  }

  boundChatNote(): string | null {
    const title = (this.tw.wiki.getTiddlerText(CHAT_NOTE_STATE) || "").trim();
    return title && this.tw.wiki.tiddlerExists(title) ? title : null;
  }

  turnPrefixFor(note: string | null): string {
    if (!note) return CHAT_PREFIX;
    const tid = this.tw.wiki.getTiddler(note);
    const chatId = String(tid?.fields["chat-id"] || "").trim();
    return `${SAVED_CHAT_PREFIX}${chatId || note}/turn/`;
  }

  turnTitles(prefix: string): string[] {
    return this.tw.wiki.filterTiddlers(`[prefix[${prefix}]sort[title]]`);
  }

  historyFor(prefix: string): ChatMessage[] {
    return this.turnTitles(prefix)
      .map((title) => {
        const t = this.tw.wiki.getTiddler(title);
        const role = t?.fields.role === "assistant" ? ("assistant" as const) : ("user" as const);
        return {
          role,
          content: String(t?.fields.text || "")
        };
      })
      .slice(-MAX_TURNS);
  }

  appendTurn(
    role: "user" | "assistant",
    content: string,
    sources?: string[],
    note?: string | null,
    traceText?: string
  ): string {
    const targetNote = note === undefined ? this.boundChatNote() : note;
    const prefix = this.turnPrefixFor(targetNote);
    const existing = this.turnTitles(prefix);
    const lastTitle = existing[existing.length - 1];
    const lastNum = lastTitle ? Number.parseInt(lastTitle.slice(prefix.length), 10) || 0 : 0;
    const title = prefix + padTurn(lastNum + 1);

    // Native TW5 wikitext: explicitly omit text/markdown so stock TW5 renders [[Tiddler]] links.
    const fields: Record<string, unknown> = {
      title,
      text: content,
      role
    };
    if (sources && sources.length > 0) {
      fields.sources = this.tw.utils.stringifyList(sources);
    }
    if (traceText && traceText.trim()) {
      fields.trace = traceText.trim();
    }

    if (targetNote) {
      fields.tags = [CHAT_TURN_TAG];
      this.tw.wiki.addTiddler(
        new this.tw.Tiddler(
          this.tw.wiki.getCreationFields(),
          fields,
          this.tw.wiki.getModificationFields()
        )
      );
      const noteTid = this.tw.wiki.getTiddler(targetNote);
      if (noteTid) {
        this.tw.wiki.addTiddler(new this.tw.Tiddler(noteTid, this.tw.wiki.getModificationFields()));
      }
      if (role === "assistant") {
        this.onAssistantTurnSaved?.(targetNote);
      }
      return title;
    }

    this.tw.wiki.addTiddler(new this.tw.Tiddler(fields));
    const updated = this.turnTitles(prefix);
    while (updated.length > MAX_TURNS) {
      const oldest = updated.shift();
      if (oldest) this.tw.wiki.deleteTiddler(oldest);
    }
    return title;
  }

  saveSidebarChat(): string | null {
    if (this.boundChatNote()) return null;
    const titles = this.turnTitles(CHAT_PREFIX);
    if (titles.length === 0) return null;
    let firstQuestion = "";
    for (const t of titles) {
      const tid = this.tw.wiki.getTiddler(t);
      if (tid && tid.fields.role !== "assistant") {
        firstQuestion = String(tid.fields.text || "");
        break;
      }
    }
    const noteTitle = chatNoteTitleFor(this.tw, firstQuestion);
    const chatId = generateChatId();
    this.tw.wiki.addTiddler(
      new this.tw.Tiddler(
        this.tw.wiki.getCreationFields(),
        { title: noteTitle, tags: [CHAT_TAG], "chat-id": chatId, text: "" },
        this.tw.wiki.getModificationFields()
      )
    );
    titles.forEach((t, idx) => {
      const tid = this.tw.wiki.getTiddler(t);
      if (!tid) return;
      this.tw.wiki.addTiddler(
        new this.tw.Tiddler(
          this.tw.wiki.getCreationFields(),
          tid.fields,
          {
            title: this.turnPrefixFor(noteTitle) + padTurn(idx + 1),
            tags: [CHAT_TURN_TAG]
          },
          this.tw.wiki.getModificationFields()
        )
      );
      this.tw.wiki.deleteTiddler(t);
    });
    this.tw.wiki.addTiddler(new this.tw.Tiddler({ title: CHAT_NOTE_STATE, text: noteTitle }));
    this.onAssistantTurnSaved?.(noteTitle);
    return noteTitle;
  }

  createNewChatNote(proposedTitle: string, template: string): string {
    let title = sanitizeTitle(proposedTitle);
    if (!title) title = expandTitleTemplate(this.tw, template);
    title = uniqueTitle(this.tw, title);
    const chatId = generateChatId();
    this.tw.wiki.addTiddler(
      new this.tw.Tiddler(
        this.tw.wiki.getCreationFields(),
        { title, tags: [CHAT_TAG], "chat-id": chatId, text: "" },
        this.tw.wiki.getModificationFields()
      )
    );
    for (const t of this.turnTitles(CHAT_PREFIX)) {
      this.tw.wiki.deleteTiddler(t);
    }
    this.tw.wiki.addTiddler(new this.tw.Tiddler({ title: CHAT_NOTE_STATE, text: title }));
    this.tw.wiki.addTiddler(new this.tw.Tiddler({ title: "$:/state/familiar/answer", text: "" }));
    this.tw.wiki.addTiddler(new this.tw.Tiddler({ title: NEW_TITLE_STATE, text: "" }));
    this.tw.wiki.addTiddler(new this.tw.Tiddler({ title: NEW_NOTE_OPEN_STATE, text: "no" }));
    if (this.tw.wiki.addToStory) {
      this.tw.wiki.addToStory(title);
      this.tw.wiki.addToHistory?.(title);
    }
    return title;
  }

  resumeChat(noteTitle: string): boolean {
    if (!noteTitle || !this.tw.wiki.tiddlerExists(noteTitle)) return false;
    for (const t of this.turnTitles(CHAT_PREFIX)) {
      this.tw.wiki.deleteTiddler(t);
    }
    this.tw.wiki.addTiddler(new this.tw.Tiddler({ title: CHAT_NOTE_STATE, text: noteTitle }));
    this.tw.wiki.addTiddler(new this.tw.Tiddler({ title: "$:/state/familiar/answer", text: "" }));
    return true;
  }

  buildTranscriptPlainText(noteTitle: string, maxChars = 24000): string {
    const titles = this.turnTitles(this.turnPrefixFor(noteTitle));
    return titles
      .map((t) => {
        const f = this.tw.wiki.getTiddler(t)?.fields;
        if (!f) return "";
        const prefix = f.role === "assistant" ? "Assistant: " : "User: ";
        return prefix + String(f.text || "").trim();
      })
      .filter(Boolean)
      .join("\n\n")
      .slice(0, maxChars);
  }
}
