import type { LLMProvider } from "../types/provider";
import type { RetrievalEngine } from "../types/retrieval";
import type { TwGlobal, TwTiddler } from "../types/tw";
import {
  COMMAND_SPECS,
  normalizeTasksWikitext,
  parseTagSuggestions,
  type NoteCommand
} from "../prompts/commands";
import { formatAskError } from "../chat/controller";

export function loadingStateTitle(command: "summarize" | "tags" | "tasks" | "related", title: string): string {
  return `$:/state/familiar/loading/${command}/${title}`;
}

export function summaryErrorTitle(title: string): string {
  return `$:/temp/familiar/summary-error/${title}`;
}

export function noteIsMarkdown(tiddler: TwTiddler): boolean {
  const ty = String(tiddler.fields.type || "").toLowerCase();
  return ty === "text/markdown" || ty === "text/x-markdown";
}

export interface NoteCommandRunnerOptions {
  tw: TwGlobal;
  getProvider: () => LLMProvider;
  retrieval: RetrievalEngine;
  getRelatedCount: () => number;
  dbg?: (msg: string) => void;
}

export class NoteCommandRunner {
  private readonly tw: TwGlobal;
  private readonly getProvider: () => LLMProvider;
  private readonly retrieval: RetrievalEngine;
  private readonly getRelatedCount: () => number;
  private readonly dbg: (msg: string) => void;

  constructor(opts: NoteCommandRunnerOptions) {
    this.tw = opts.tw;
    this.getProvider = opts.getProvider;
    this.retrieval = opts.retrieval;
    this.getRelatedCount = opts.getRelatedCount;
    this.dbg = opts.dbg ?? (() => {});
  }

  private setState(title: string, text: string, extra?: Record<string, unknown>): void {
    this.tw.wiki.addTiddler(new this.tw.Tiddler({ title, text, ...extra }));
  }

  private setLoading(command: "summarize" | "tags" | "tasks" | "related", title: string, active: boolean): void {
    const stateTitle = loadingStateTitle(command, title);
    if (active) {
      this.setState(stateTitle, "yes");
    } else {
      this.tw.wiki.deleteTiddler(stateTitle);
    }
  }

  async generateText(
    title: string,
    command: NoteCommand,
    text: string,
    signal?: AbortSignal
  ): Promise<{ result: string; tags?: string[] }> {
    const spec = COMMAND_SPECS[command];
    const vocabulary =
      command === "tags" ? this.tw.wiki.filterTiddlers("[tags[]!is[system]sort[title]]").slice(0, 200) : undefined;
    const provider = this.getProvider();
    const res = await provider.complete(
      {
        system: spec.system,
        messages: [{ role: "user", content: spec.buildPrompt(title, text, vocabulary) }],
        maxOutputTokens: spec.maxOutputTokens,
        temperature: 0.2
      },
      signal
    );
    const raw = res.text.trim();
    if (command === "tags") {
      const tags = parseTagSuggestions(raw);
      return { result: raw, tags };
    }
    if (command === "tasks") {
      return { result: normalizeTasksWikitext(raw) };
    }
    return { result: raw };
  }

  async generateForTiddler(
    title: string,
    command: NoteCommand,
    signal?: AbortSignal
  ): Promise<{ result: string; tags?: string[] }> {
    const t = this.tw.wiki.getTiddler(title);
    if (!t) {
      throw new Error(`Tiddler '${title}' not found`);
    }
    let text = "";
    try {
      text = (this.tw.wiki.renderTiddler?.("text/plain", title) || "").trim();
    } catch {
      text = "";
    }
    if (!text) text = String(t.fields.text || "").trim();
    return this.generateText(title, command, text, signal);
  }

  async runSummarize(title: string): Promise<void> {
    if (!title) return;
    this.tw.wiki.deleteTiddler(summaryErrorTitle(title));
    this.setLoading("summarize", title, true);
    try {
      const data = await this.generateForTiddler(title, "summarize");
      const current = this.tw.wiki.getTiddler(title);
      if (current) {
        this.tw.wiki.addTiddler(new this.tw.Tiddler(current, { summary: data.result || "" }));
      }
      this.dbg(`summarize ok for ${JSON.stringify(title)}`);
    } catch (err) {
      const msg = formatAskError(err);
      this.setState(summaryErrorTitle(title), msg);
      this.dbg(`summarize FAILED for ${JSON.stringify(title)}: ${msg}`);
    } finally {
      this.setLoading("summarize", title, false);
    }
  }

  async runSuggestTags(title: string): Promise<void> {
    if (!title) return;
    const stateTitle = `$:/temp/familiar/tags/${title}`;
    this.setLoading("tags", title, true);
    try {
      const data = await this.generateForTiddler(title, "tags");
      this.setState(stateTitle, this.tw.utils.stringifyList(data.tags || []));
      this.dbg(`tags ok for ${JSON.stringify(title)} (${(data.tags || []).length})`);
    } catch (err) {
      const msg = formatAskError(err);
      this.setState(stateTitle, "", { error: msg });
      this.dbg(`tags FAILED for ${JSON.stringify(title)}: ${msg}`);
    } finally {
      this.setLoading("tags", title, false);
    }
  }

  async runExtractTasks(title: string): Promise<void> {
    if (!title) return;
    const stateTitle = `$:/temp/familiar/tasks/${title}`;
    this.setLoading("tasks", title, true);
    try {
      const data = await this.generateForTiddler(title, "tasks");
      // Native TW5 wikitext (never text/markdown)
      this.setState(stateTitle, data.result || "(no tasks found)");
      this.dbg(`tasks ok for ${JSON.stringify(title)}`);
    } catch (err) {
      const msg = formatAskError(err);
      this.setState(stateTitle, "", { error: msg });
      this.dbg(`tasks FAILED for ${JSON.stringify(title)}: ${msg}`);
    } finally {
      this.setLoading("tasks", title, false);
    }
  }

  async runRelatedNotes(title: string): Promise<void> {
    if (!title) return;
    const stateTitle = `$:/temp/familiar/related/${title}`;
    this.setLoading("related", title, true);
    try {
      const res = await this.retrieval.related(title, this.getRelatedCount());
      const items = res.results.map((r) => `* [[${r.title}]]`).join("\n");
      this.setState(stateTitle, items || "//No related notes found.//");
      this.dbg(`related ok for ${JSON.stringify(title)} (${res.results.length})`);
    } catch (err) {
      const msg = formatAskError(err);
      this.setState(stateTitle, `//${msg}//`);
      this.dbg(`related FAILED for ${JSON.stringify(title)}: ${msg}`);
    } finally {
      this.setLoading("related", title, false);
    }
  }

  insertSummary(title: string): boolean {
    const t = this.tw.wiki.getTiddler(title);
    if (!t) return false;
    const summary = String(t.fields.summary || "").trim();
    if (!summary) return false;
    const body = String(t.fields.text || "");
    if (body.includes(summary)) return false;

    const block = noteIsMarkdown(t)
      ? `> **AI summary:** ${summary.replace(/\n/g, "\n> ")}`
      : `<<<.tc-quote\n''AI summary''\n\n${summary}\n<<<`;
    this.tw.wiki.addTiddler(
      new this.tw.Tiddler(
        t,
        { text: block + (body ? `\n\n${body}` : "\n") },
        this.tw.wiki.getModificationFields()
      )
    );
    return true;
  }

  insertTasks(title: string): boolean {
    const t = this.tw.wiki.getTiddler(title);
    if (!t) return false;
    const tasks = String(this.tw.wiki.getTiddlerText(`$:/temp/familiar/tasks/${title}`) || "").trim();
    if (!tasks || tasks === "(no tasks found)") return false;

    const md = noteIsMarkdown(t);
    const bullet = md ? "- " : "* ";
    const items = tasks
      .split("\n")
      .map((line) => {
        const m = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.*)$/);
        return m && m[1] ? bullet + m[1] : line;
      })
      .join("\n");
    const block = `${md ? "## Tasks" : "!! Tasks"}\n\n${items}`;
    const body = String(t.fields.text || "");
    if (body.includes(items)) return false;

    this.tw.wiki.addTiddler(
      new this.tw.Tiddler(
        t,
        { text: `${body ? `${body.replace(/\s*$/, "")}\n\n` : ""}${block}\n` },
        this.tw.wiki.getModificationFields()
      )
    );
    return true;
  }
}
