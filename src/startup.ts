import type { ChatMessage, ProviderId } from "./types/provider";
import type { TwGlobal } from "./types/tw";
import {
  SecretStore,
  defaultWikiScope,
  deleteLegacyKeyTiddlers,
  findLegacyKeyTiddlers
} from "./config/secrets";
import { loadSettings, resolveEmbeddingConfig, resolveProviderConfig } from "./config/settings";
import { createProvider, isProviderId } from "./providers/registry";
import { Int8VectorStore } from "./embeddings/vectorStore";
import { Bm25WorkerEngine } from "./retrieval/workerClient";
import { HybridRetrievalEngine } from "./retrieval/hybridEngine";
import { AgenticAskOrchestrator } from "./ask/agenticOrchestrator";
import { detectFilterError } from "./ask/wikiTools";
import { isIndexableTiddler } from "./retrieval/mimeFilter";
import {
  CHAT_PREFIX,
  ChatTranscriptManager,
  NEW_TITLE_STATE,
  expandTitleTemplate,
  migrateLegacyChatTurns,
  padTurn,
  uniqueTitle
} from "./chat/transcript";
import { ChatStreamController, formatAskError } from "./chat/controller";
import { NoteCommandRunner } from "./commands/noteCommands";
import { WikiCapabilities } from "./capabilities/wikiCapabilities";

declare const $tw: TwGlobal;

const SEARCH_RESULT_PREFIX = "$:/temp/familiar/search/result/";
const HEALTH_ORPHAN_PREFIX = "$:/temp/familiar/health/orphan/";
const HEALTH_TAG_PREFIX = "$:/temp/familiar/health/tag/";
const DIGEST_DEBOUNCE_MS = 4000;
const SEARCH_DEBOUNCE_MS = 150;

export const name = "tiddly-familiar";
export const platforms = ["browser"];
export const after = ["startup"];
export const before = ["render"];
export const synchronous = true;

export function startup(): void {
  const dbg = (msg: string, isError = false) => {
    if (isError || ($tw.wiki.getTiddlerText("$:/config/mblackman/familiar/Debug") || "").trim() === "yes") {
      $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/temp/familiar/debug", text: msg }));
    }
    if (isError) console.error("[familiar]", msg);
    else console.log("[familiar]", msg);
  };

  try {
    const secrets = new SecretStore();
    const purgedSync = secrets.purgeLegacySyncState();
    if (purgedSync > 0) {
      dbg(`purged ${purgedSync} legacy localStorage syncState key(s)`);
    }

    migrateLegacyChatTurns($tw);

    const getProvider = () => createProvider(resolveProviderConfig($tw.wiki, secrets));
    const lexicalEngine = new Bm25WorkerEngine($tw.wiki);
    const vectorStore = new Int8VectorStore(defaultWikiScope());
    const retrieval = new HybridRetrievalEngine({
      wiki: $tw.wiki,
      lexical: lexicalEngine,
      vectorStore,
      isEmbeddingsEnabled: () => loadSettings($tw.wiki, secrets).embeddingsEnabled,
      getEmbeddingConfig: () => resolveEmbeddingConfig($tw.wiki, secrets),
      onProgress: (p) => {
        $tw.wiki.addTiddler(
          new $tw.Tiddler({
            title: "$:/temp/familiar/vector-status",
            state: p.state,
            indexed: String(p.indexed),
            total: String(p.total),
            text: p.message || `${p.indexed} / ${p.total}`
          })
        );
      }
    });
    const orchestrator = new AgenticAskOrchestrator({
      wiki: $tw.wiki,
      getProvider,
      retrieval,
      getBudget: () => {
        const s = loadSettings($tw.wiki, secrets);
        return { topK: s.ragTopK, maxTotalChars: s.contextBudgetChars, maxCharsPerNote: 4000 };
      },
      maxToolSteps: 5
    });

    const digestTimers = new Map<string, ReturnType<typeof setTimeout>>();

    const noteCommands = new NoteCommandRunner({
      tw: $tw,
      getProvider,
      retrieval,
      getRelatedCount: () => loadSettings($tw.wiki, secrets).relatedCount,
      dbg
    });

    const capabilities = new WikiCapabilities({
      tw: $tw,
      getProvider,
      retrieval
    });

    const refreshDigest = async (note: string, force = false): Promise<void> => {
      if (!$tw.wiki.tiddlerExists(note)) return;
      const titles = transcript.turnTitles(transcript.turnPrefixFor(note));
      if (titles.length === 0) return;
      const noteTid = $tw.wiki.getTiddler(note);
      if (!noteTid) return;
      const mark = String(noteTid.fields["digest-turns"] || "");
      if (!force) {
        if (String(noteTid.fields.text || "").trim() && !mark) return;
        if (Number.parseInt(mark || "0", 10) === titles.length) return;
      }
      const plain = transcript.buildTranscriptPlainText(note);
      if (!plain) return;
      try {
        const data = await noteCommands.generateText(note, "digest", plain);
        const summary = (data.result || "").trim();
        const cur = $tw.wiki.getTiddler(note);
        if (!summary || !cur) return;
        $tw.wiki.addTiddler(
          new $tw.Tiddler(
            cur,
            { text: summary, "digest-turns": String(titles.length) },
            $tw.wiki.getModificationFields()
          )
        );
        dbg(`digest updated for ${JSON.stringify(note)} (${titles.length} turns)`);
      } catch (err) {
        dbg(`digest failed for ${JSON.stringify(note)} (${formatAskError(err)}) - non-fatal`);
      }
    };

    const scheduleDigest = (note: string) => {
      if (!loadSettings($tw.wiki, secrets).autoDigest) return;
      const existing = digestTimers.get(note);
      if (existing) clearTimeout(existing);
      digestTimers.set(
        note,
        setTimeout(() => {
          digestTimers.delete(note);
          void refreshDigest(note, false);
        }, DIGEST_DEBOUNCE_MS)
      );
    };

    const transcript = new ChatTranscriptManager($tw, {
      onAssistantTurnSaved: scheduleDigest
    });

    const streamController = new ChatStreamController({
      tw: $tw,
      orchestrator,
      transcript,
      dbg
    });

    const syncSettingsStatusTiddlers = () => {
      const settings = loadSettings($tw.wiki, secrets);
      const keyStatus = secrets.getKeyStatus(settings.provider);
      $tw.wiki.addTiddler(
        new $tw.Tiddler({
          title: "$:/temp/familiar/key-status",
          text: keyStatus.present ? "stored" : "missing",
          provider: settings.provider,
          mode: keyStatus.mode,
          masked: keyStatus.masked
        })
      );

      const override = secrets.getDeviceOverride();
      $tw.wiki.addTiddler(
        new $tw.Tiddler({
          title: "$:/temp/familiar/device-override",
          text: override.enabled ? "yes" : "no",
          provider: override.provider || "",
          model: override.model || "",
          baseUrl: override.baseUrl || ""
        })
      );

      const legacyKeys = findLegacyKeyTiddlers($tw.wiki);
      $tw.wiki.addTiddler(
        new $tw.Tiddler({
          title: "$:/temp/familiar/legacy-key-present",
          text: legacyKeys.length > 0 ? "yes" : "no",
          tiddlers: $tw.utils.stringifyList(legacyKeys)
        })
      );
    };

    syncSettingsStatusTiddlers();

    // Refresh status tiddlers whenever the user changes the active provider in Settings.
    $tw.wiki.addEventListener("change", (changes) => {
      if (
        changes["$:/config/mblackman/familiar/Provider"] ||
        changes["$:/config/mblackman/familiar/APIKey"] ||
        changes["$:/config/mblackman/ai-gateway/APIKey"]
      ) {
        if (changes["$:/config/mblackman/familiar/Provider"]) {
          $tw.wiki.deleteTiddler("$:/temp/familiar/connection-test");
        }
        syncSettingsStatusTiddlers();
      }
    });

    // Keep chat logs pinned to the newest message only when the user is already near the bottom.
    let scrollPending = false;
    const scrollChatLogs = () => {
      scrollPending = false;
      if (typeof document === "undefined") return;
      const logs = document.querySelectorAll(".fam-chat-log");
      logs.forEach((el) => {
        const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (distFromBottom < 96) {
          el.scrollTop = el.scrollHeight;
        }
      });
    };
    $tw.wiki.addEventListener("change", (changes) => {
      if (scrollPending) return;
      for (const title in changes) {
        if (
          title.startsWith(CHAT_PREFIX) ||
          title.includes("/turn/") ||
          title === "$:/state/familiar/answer" ||
          title === "$:/state/familiar/asking"
        ) {
          scrollPending = true;
          setTimeout(scrollChatLogs, 50);
          return;
        }
      }
    });

    const clearSearchResults = () => {
      for (const t of $tw.wiki.filterTiddlers(`[prefix[${SEARCH_RESULT_PREFIX}]]`)) {
        $tw.wiki.deleteTiddler(t);
      }
    };

    const clearHealthResults = () => {
      for (const t of $tw.wiki.filterTiddlers(`[prefix[${HEALTH_ORPHAN_PREFIX}]]`)) {
        $tw.wiki.deleteTiddler(t);
      }
      for (const t of $tw.wiki.filterTiddlers(`[prefix[${HEALTH_TAG_PREFIX}]]`)) {
        $tw.wiki.deleteTiddler(t);
      }
    };

    let searchSeq = 0;
    let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;

    const executeSearch = (allowEmptyHint: boolean) => {
      const query = ($tw.wiki.getTiddlerText("$:/temp/volatile/familiar/question") || "").trim();
      const filter = ($tw.wiki.getTiddlerText("$:/temp/volatile/familiar/filter") || "").trim();
      const seq = ++searchSeq;
      if (!query) {
        clearSearchResults();
        $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/state/familiar/searching", text: "" }));
        $tw.wiki.addTiddler(
          new $tw.Tiddler({
            title: "$:/state/familiar/search-results",
            text: allowEmptyHint ? "//Type something to search for.//" : ""
          })
        );
        return;
      }
      $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/state/familiar/searching", text: "yes" }));
      $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/state/familiar/search-results", text: "" }));
      const limit = loadSettings($tw.wiki, secrets).searchResultCount;
      void retrieval
        .search(query, { filter: filter || undefined, limit })
        .then((data) => {
          if (seq !== searchSeq) return;
          clearSearchResults();
          data.results.forEach((r, idx) => {
            const matchedFields = Array.isArray(r.matchedFields) ? r.matchedFields : [];
            $tw.wiki.addTiddler(
              new $tw.Tiddler({
                title: SEARCH_RESULT_PREFIX + padTurn(idx + 1),
                caption: r.title,
                score: String(Math.round(Math.min(1, Math.max(0, r.score)) * 100)),
                "matched-fields": $tw.utils.stringifyList(matchedFields),
                snippet: (r.snippet || "").replace(/\s+/g, " ").trim()
              })
            );
          });
          const note = data.results.length === 0 ? "//No matches.//" : "";
          $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/state/familiar/search-results", text: note }));
          $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/state/familiar/searching", text: "" }));
        })
        .catch((err) => {
          if (seq !== searchSeq) return;
          $tw.wiki.addTiddler(
            new $tw.Tiddler({
              title: "$:/state/familiar/search-results",
              text: `//${formatAskError(err)}//`
            })
          );
          $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/state/familiar/searching", text: "" }));
        });
    };

    const syncFilterStatus = () => {
      const expr = ($tw.wiki.getTiddlerText("$:/temp/volatile/familiar/filter") || "").trim();
      if (!expr) {
        $tw.wiki.addTiddler(
          new $tw.Tiddler({
            title: "$:/temp/familiar/filter-status",
            state: "all",
            count: "0",
            text: "All notes"
          })
        );
        return;
      }
      try {
        const matched = $tw.wiki.filterTiddlers(expr);
        const filterErr = detectFilterError(matched);
        if (filterErr) {
          $tw.wiki.addTiddler(
            new $tw.Tiddler({
              title: "$:/temp/familiar/filter-status",
              state: "error",
              count: "0",
              text: filterErr
            })
          );
          return;
        }
        const validNotes = matched.filter(
          (t) => !t.startsWith("$:/") && isIndexableTiddler($tw.wiki.getTiddler(t), { allowSystem: false })
        );
        const n = validNotes.length;
        $tw.wiki.addTiddler(
          new $tw.Tiddler({
            title: "$:/temp/familiar/filter-status",
            state: n > 0 ? "ok" : "empty",
            count: String(n),
            text: n === 1 ? "1 note" : `${n} notes`
          })
        );
      } catch (err) {
        $tw.wiki.addTiddler(
          new $tw.Tiddler({
            title: "$:/temp/familiar/filter-status",
            state: "error",
            count: "0",
            text: err instanceof Error ? err.message : String(err)
          })
        );
      }
    };

    syncFilterStatus();

    // Debounced as-you-type local search when in Search mode (zero LLM cost),
    // plus live filter validation & match count whenever the filter changes.
    $tw.wiki.addEventListener("change", (changes) => {
      if (changes["$:/temp/volatile/familiar/filter"]) {
        syncFilterStatus();
      }
      if (!changes["$:/temp/volatile/familiar/question"] && !changes["$:/temp/volatile/familiar/filter"]) {
        return;
      }
      if (($tw.wiki.getTiddlerText("$:/state/familiar/mode") || "") !== "search") {
        return;
      }
      if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(() => {
        searchDebounceTimer = null;
        executeSearch(false);
      }, SEARCH_DEBOUNCE_MS);
    });

    const runWikiHealth = async () => {
      $tw.wiki.addTiddler(
        new $tw.Tiddler({
          title: "$:/temp/familiar/health/status",
          text: "scanning",
          orphans: "0",
          tags: "0",
          turns: "0"
        })
      );
      try {
        const report = await capabilities.auditGraphWithSuggestions(30);
        clearHealthResults();
        report.orphans.forEach((item, idx) => {
          $tw.wiki.addTiddler(
            new $tw.Tiddler({
              title: HEALTH_ORPHAN_PREFIX + padTurn(idx + 1),
              note: item.title,
              suggestions: $tw.utils.stringifyList(item.suggestions)
            })
          );
        });
        report.fragmentedTags.forEach((group, idx) => {
          $tw.wiki.addTiddler(
            new $tw.Tiddler({
              title: HEALTH_TAG_PREFIX + padTurn(idx + 1),
              canonical: group.canonical,
              variants: $tw.utils.stringifyList(group.variants.map((v) => v.tag)),
              summary: group.variants.map((v) => `${v.tag} (${v.count})`).join(" / ")
            })
          );
        });
        $tw.wiki.addTiddler(
          new $tw.Tiddler({
            title: "$:/temp/familiar/health/turns",
            count: String(report.orphanChatTurns.length),
            text: $tw.utils.stringifyList(report.orphanChatTurns)
          })
        );
        $tw.wiki.addTiddler(
          new $tw.Tiddler({
            title: "$:/temp/familiar/health/status",
            text: "ready",
            orphans: String(report.orphans.length),
            tags: String(report.fragmentedTags.length),
            turns: String(report.orphanChatTurns.length)
          })
        );
      } catch (err) {
        $tw.wiki.addTiddler(
          new $tw.Tiddler({
            title: "$:/temp/familiar/health/status",
            text: "error",
            error: formatAskError(err)
          })
        );
      }
    };

    // Public JS API on $tw.Familiar
    $tw.Familiar = {
      ask: (question: string, filter?: string, history?: ChatMessage[]) =>
        orchestrator.ask({ question, filter, history }),
      askStream: (
        question: string,
        filter: string | undefined,
        history: ChatMessage[] | undefined,
        handlers: { onDelta: (t: string) => void; onDone?: (d: unknown) => void }
      ) =>
        orchestrator.askStream({ question, filter, history }, handlers).then((res) => {
          handlers.onDone?.(res);
          return res;
        }),
      cancel: (target = "sidebar") => streamController.cancel(target),
      generate: (title: string, command: "summarize" | "tags" | "tasks" | "digest" | "title") =>
        noteCommands.generateForTiddler(title, command),
      generateText: (
        title: string,
        command: "summarize" | "tags" | "tasks" | "digest" | "title",
        text: string
      ) => noteCommands.generateText(title, command, text),
      related: (title: string, k?: number) =>
        retrieval.related(title, k ?? loadSettings($tw.wiki, secrets).relatedCount),
      search: (query: string, filter?: string, k?: number) =>
        retrieval.search(query, {
          filter,
          limit: k ?? loadSettings($tw.wiki, secrets).searchResultCount
        }),
      testConnection: () => getProvider().testConnection(),
      setApiKey: (provider: ProviderId, key: string) => {
        const status = secrets.setApiKey(provider, key);
        syncSettingsStatusTiddlers();
        return status;
      },
      clearApiKey: (provider: ProviderId) => {
        secrets.clearApiKey(provider);
        syncSettingsStatusTiddlers();
      },
      hasApiKey: (provider?: ProviderId) => {
        const p = provider ?? loadSettings($tw.wiki, secrets).provider;
        return secrets.getKeyStatus(p).present;
      },
      nlToFilter: (description: string) => capabilities.nlToFilter(description),
      synthesizeFilter: (filter: string, topic?: string) => capabilities.synthesizeFilter(filter, topic),
      draftFromRoughNote: (roughInput: string) => capabilities.draftFromRoughNote(roughInput),
      findUnlinkedMentions: (title: string) => capabilities.findUnlinkedMentions(title),
      applyAutoLink: (title: string, target: string) => capabilities.applyAutoLink(title, target),
      auditGraph: () => capabilities.auditGraph()
    };

    // --- Widget Message Handlers ---

    $tw.rootWidget.addEventListener("tm-ask-ai", () => {
      if (streamController.isActive("sidebar")) return;
      const question = ($tw.wiki.getTiddlerText("$:/temp/volatile/familiar/question") || "").trim();
      const filter = ($tw.wiki.getTiddlerText("$:/temp/volatile/familiar/filter") || "").trim();
      if (!question) {
        $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/state/familiar/answer", text: "//Type a question first.//" }));
        return;
      }
      const note = transcript.boundChatNote();
      const history = transcript.historyFor(transcript.turnPrefixFor(note));
      transcript.appendTurn("user", question, undefined, note);
      $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/temp/volatile/familiar/question", text: "" }));
      $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/state/familiar/asking", text: "yes" }));
      $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/state/familiar/answer", text: "" }));
      void streamController.runStream({
        key: "sidebar",
        question,
        filter: filter || undefined,
        history,
        note,
        answerState: "$:/state/familiar/answer",
        askingState: "$:/state/familiar/asking",
        traceState: "$:/state/familiar/trace"
      });
    });

    $tw.rootWidget.addEventListener("tm-ask-ai-note", (event) => {
      const note = event.param || "";
      if (!note || !$tw.wiki.tiddlerExists(note)) return;
      const key = `note:${note}`;
      if (streamController.isActive(key)) return;
      const qState = `$:/temp/volatile/familiar/note-question/${note}`;
      const askingState = `$:/state/familiar/note-asking/${note}`;
      const answerState = `$:/state/familiar/note-answer/${note}`;
      const traceState = `$:/state/familiar/note-trace/${note}`;
      const question = ($tw.wiki.getTiddlerText(qState) || "").trim();
      if (!question) return;
      const history = transcript.historyFor(transcript.turnPrefixFor(note));
      transcript.appendTurn("user", question, undefined, note);
      $tw.wiki.addTiddler(new $tw.Tiddler({ title: qState, text: "" }));
      $tw.wiki.addTiddler(new $tw.Tiddler({ title: askingState, text: "yes" }));
      $tw.wiki.addTiddler(new $tw.Tiddler({ title: answerState, text: "" }));
      $tw.wiki.addTiddler(new $tw.Tiddler({ title: traceState, text: "" }));
      void streamController.runStream({
        key,
        question,
        history,
        note,
        answerState,
        askingState,
        traceState
      });
    });

    $tw.rootWidget.addEventListener("tm-familiar-cancel", (event) => {
      const target = (event.param || "sidebar").trim();
      const key = target === "sidebar" ? "sidebar" : `note:${target}`;
      streamController.cancel(key);
    });

    $tw.rootWidget.addEventListener("tm-save-chat", () => {
      transcript.saveSidebarChat();
    });

    $tw.rootWidget.addEventListener("tm-new-chat-title", () => {
      const tpl = loadSettings($tw.wiki, secrets).chatNoteTemplate;
      $tw.wiki.addTiddler(
        new $tw.Tiddler({
          title: NEW_TITLE_STATE,
          text: uniqueTitle($tw, expandTitleTemplate($tw, tpl))
        })
      );
    });

    $tw.rootWidget.addEventListener("tm-new-chat-note", () => {
      const proposed = $tw.wiki.getTiddlerText(NEW_TITLE_STATE) || "";
      const tpl = loadSettings($tw.wiki, secrets).chatNoteTemplate;
      transcript.createNewChatNote(proposed, tpl);
    });

    $tw.rootWidget.addEventListener("tm-resume-chat", (event) => {
      transcript.resumeChat(event.param || "");
    });

    $tw.rootWidget.addEventListener("tm-familiar-refresh-digest", (event) => {
      const note = event.param || "";
      if (note) void refreshDigest(note, true);
    });

    $tw.rootWidget.addEventListener("tm-summarize-tiddler", (event) => {
      void noteCommands.runSummarize(event.param || "");
    });

    $tw.rootWidget.addEventListener("tm-suggest-tags", (event) => {
      void noteCommands.runSuggestTags(event.param || "");
    });

    $tw.rootWidget.addEventListener("tm-extract-tasks", (event) => {
      void noteCommands.runExtractTasks(event.param || "");
    });

    $tw.rootWidget.addEventListener("tm-related-notes", (event) => {
      void noteCommands.runRelatedNotes(event.param || "");
    });

    $tw.rootWidget.addEventListener("tm-insert-summary", (event) => {
      noteCommands.insertSummary(event.param || "");
    });

    $tw.rootWidget.addEventListener("tm-insert-tasks", (event) => {
      noteCommands.insertTasks(event.param || "");
    });

    $tw.rootWidget.addEventListener("tm-familiar-unlinked-mentions", (event) => {
      const title = event.param || "";
      if (!title) return;
      const stateTitle = `$:/temp/familiar/mentions/${title}`;
      const mentions = capabilities.findUnlinkedMentions(title);
      $tw.wiki.addTiddler(
        new $tw.Tiddler({
          title: stateTitle,
          text: $tw.utils.stringifyList(mentions.map((m) => m.target))
        })
      );
    });

    $tw.rootWidget.addEventListener("tm-familiar-link-mention", (event) => {
      const title = event.paramObject?.title || "";
      const target = event.paramObject?.target || "";
      if (!title || !target) return;
      if (capabilities.applyAutoLink(title, target)) {
        const remaining = capabilities.findUnlinkedMentions(title);
        $tw.wiki.addTiddler(
          new $tw.Tiddler({
            title: `$:/temp/familiar/mentions/${title}`,
            text: $tw.utils.stringifyList(remaining.map((m) => m.target))
          })
        );
      }
    });

    const triggerNlFilter = () => {
      const filterBox = ($tw.wiki.getTiddlerText("$:/temp/volatile/familiar/filter") || "").trim();
      const composerBox = ($tw.wiki.getTiddlerText("$:/temp/volatile/familiar/question") || "").trim();
      // Prefer plain-English text typed directly in the filter box; fall back to the bottom composer.
      const desc =
        filterBox && !filterBox.startsWith("[")
          ? filterBox
          : composerBox || filterBox;
      if (!desc) {
        $tw.wiki.addTiddler(
          new $tw.Tiddler({
            title: "$:/temp/familiar/nl-filter-status",
            text: "Describe which notes to match in the filter box first (e.g. 'notes tagged Baking')."
          })
        );
        return;
      }
      $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/temp/familiar/nl-filter-status", text: "Translating into TW5 filter..." }));
      void capabilities
        .nlToFilter(desc)
        .then((res) => {
          if (res.filter && !res.error) {
            $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/temp/volatile/familiar/filter", text: res.filter }));
            $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/state/familiar/filter-open", text: "yes" }));
            syncFilterStatus();
          }
          $tw.wiki.addTiddler(
            new $tw.Tiddler({
              title: "$:/temp/familiar/nl-filter-status",
              text: res.error ? res.error : `Applied filter (${res.matchCount} match${res.matchCount === 1 ? "" : "es"})`
            })
          );
        })
        .catch((err) => {
          $tw.wiki.addTiddler(
            new $tw.Tiddler({
              title: "$:/temp/familiar/nl-filter-status",
              text: formatAskError(err)
            })
          );
        });
    };

    $tw.rootWidget.addEventListener("tm-familiar-nl-filter", triggerNlFilter);

    $tw.rootWidget.addEventListener("tm-familiar-filter-enter", () => {
      const expr = ($tw.wiki.getTiddlerText("$:/temp/volatile/familiar/filter") || "").trim();
      if (expr && !expr.startsWith("[") && !$tw.wiki.tiddlerExists(expr)) {
        triggerNlFilter();
        return;
      }
      syncFilterStatus();
      if (($tw.wiki.getTiddlerText("$:/state/familiar/mode") || "") === "search") {
        executeSearch(false);
      }
    });

    $tw.rootWidget.addEventListener("tm-familiar-synthesize", () => {
      const filter = ($tw.wiki.getTiddlerText("$:/temp/volatile/familiar/filter") || "").trim();
      const topic = ($tw.wiki.getTiddlerText("$:/temp/volatile/familiar/question") || "").trim();
      $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/state/familiar/mode", text: "ask" }));
      $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/state/familiar/asking", text: "yes" }));
      void capabilities
        .synthesizeFilter(filter, topic || undefined)
        .then((res) => {
          $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/state/familiar/asking", text: "no" }));
          dbg(`synthesized new note ${JSON.stringify(res.title)}`);
        })
        .catch((err) => {
          $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/state/familiar/asking", text: "no" }));
          $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/state/familiar/answer", text: `//${formatAskError(err)}//` }));
        });
    });

    $tw.rootWidget.addEventListener("tm-familiar-open-filter-matches", () => {
      const filter = ($tw.wiki.getTiddlerText("$:/temp/volatile/familiar/filter") || "").trim();
      if (!filter) return;
      try {
        const matched = $tw.wiki.filterTiddlers(filter);
        if (detectFilterError(matched)) return;
        const titles = matched.filter((t) => !t.startsWith("$:/")).slice(0, 15);
        for (const title of titles) {
          $tw.wiki.addToStory?.(title);
        }
        if (titles[0]) $tw.wiki.addToHistory?.(titles[0]);
      } catch {
        // ignore invalid filter
      }
    });

    $tw.rootWidget.addEventListener("tm-familiar-search", () => {
      if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
      }
      executeSearch(true);
    });

    $tw.rootWidget.addEventListener("tm-familiar-open-search-results", () => {
      const mode = ($tw.wiki.getTiddlerText("$:/state/familiar/mode") || "").trim();
      let titles: string[] = [];
      if (mode === "search") {
        titles = $tw.wiki
          .filterTiddlers(`[prefix[${SEARCH_RESULT_PREFIX}]sort[title]]`)
          .map((t) => String($tw.wiki.getTiddler(t)?.fields.caption || "").trim())
          .filter(Boolean);
      }
      if (titles.length === 0) {
        const filter = ($tw.wiki.getTiddlerText("$:/temp/volatile/familiar/filter") || "").trim();
        if (filter) {
          try {
            const matched = $tw.wiki.filterTiddlers(filter);
            if (!(matched.length === 1 && matched[0]?.startsWith("Filter error:"))) {
              titles = matched.filter((t) => !t.startsWith("$:/"));
            }
          } catch {
            titles = [];
          }
        }
      }
      for (const title of titles.slice(0, 15)) {
        $tw.wiki.addToStory?.(title);
      }
      if (titles[0]) $tw.wiki.addToHistory?.(titles[0]);
    });

    $tw.rootWidget.addEventListener("tm-familiar-open-advanced-search", () => {
      const filter = ($tw.wiki.getTiddlerText("$:/temp/volatile/familiar/filter") || "").trim();
      const query = ($tw.wiki.getTiddlerText("$:/temp/volatile/familiar/question") || "").trim();
      if (filter) {
        $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/temp/advancedsearch/input", text: filter }));
        $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/temp/advancedsearch", text: filter }));
        $tw.wiki.addTiddler(
          new $tw.Tiddler({
            title: "$:/state/tab--1498284803",
            text: "$:/core/ui/AdvancedSearch/Filter"
          })
        );
      } else if (query) {
        $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/temp/advancedsearch/input", text: query }));
        $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/temp/advancedsearch", text: query }));
      }
      $tw.wiki.addToStory?.("$:/AdvancedSearch");
      $tw.wiki.addToHistory?.("$:/AdvancedSearch");
    });

    $tw.rootWidget.addEventListener("tm-familiar-focus-search", () => {
      $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/state/sidebar", text: "yes" }));
      $tw.wiki.addTiddler(
        new $tw.Tiddler({
          title: "$:/state/tab/sidebar--595412856",
          text: "$:/plugins/mblackman/familiar/ui/SidebarPanel"
        })
      );
      for (const tabState of $tw.wiki.filterTiddlers("[prefix[$:/state/tab/sidebar]]")) {
        $tw.wiki.addTiddler(
          new $tw.Tiddler({
            title: tabState,
            text: "$:/plugins/mblackman/familiar/ui/SidebarPanel"
          })
        );
      }
      $tw.wiki.addTiddler(new $tw.Tiddler({ title: "$:/state/familiar/mode", text: "search" }));
      if (typeof document !== "undefined") {
        setTimeout(() => {
          const input = document.querySelector<HTMLElement>(".fam-composer .fam-input");
          input?.focus();
        }, 40);
      }
    });

    $tw.rootWidget.addEventListener("tm-familiar-open-health", () => {
      const healthTitle = "$:/plugins/mblackman/familiar/ui/WikiHealth";
      $tw.wiki.addToStory?.(healthTitle);
      $tw.wiki.addToHistory?.(healthTitle);
      if (($tw.wiki.getTiddlerText("$:/temp/familiar/health/status") || "") !== "scanning") {
        void runWikiHealth();
      }
    });

    $tw.rootWidget.addEventListener("tm-familiar-run-health", () => {
      if (($tw.wiki.getTiddlerText("$:/temp/familiar/health/status") || "") === "scanning") return;
      void runWikiHealth();
    });

    $tw.rootWidget.addEventListener("tm-familiar-health-link-orphan", (event) => {
      const orphan = String(event.paramObject?.orphan || "").trim();
      const neighbor = String(event.paramObject?.neighbor || "").trim();
      if (!orphan || !neighbor) return;
      if (capabilities.linkOrphanToNeighbor(orphan, neighbor)) {
        void runWikiHealth();
      }
    });

    $tw.rootWidget.addEventListener("tm-familiar-health-merge-tag", (event) => {
      const keep = String(event.paramObject?.keep || "").trim();
      const variantsRaw = String(event.paramObject?.variants || "").trim();
      if (!keep || !variantsRaw) return;
      const variants = $tw.utils.parseStringArray?.(variantsRaw) ?? variantsRaw.split(/\s+/);
      if (capabilities.mergeTag(keep, variants) > 0) {
        void runWikiHealth();
      }
    });

    $tw.rootWidget.addEventListener("tm-familiar-health-cleanup-turns", () => {
      const removed = capabilities.cleanupOrphanChatTurns();
      if (removed > 0) {
        void runWikiHealth();
      }
    });

    // --- Settings Actions: Browser-Local Keys, Device Override, Connection Test ---

    $tw.rootWidget.addEventListener("tm-familiar-set-key", () => {
      const settings = loadSettings($tw.wiki, secrets);
      const draft = ($tw.wiki.getTiddlerText("$:/temp/volatile/familiar/api-key-draft") || "").trim();
      if (!draft) return;
      secrets.setApiKey(settings.provider, draft);
      $tw.wiki.deleteTiddler("$:/temp/volatile/familiar/api-key-draft");
      $tw.wiki.deleteTiddler("$:/temp/volatile/familiar/api-key-visible");
      syncSettingsStatusTiddlers();
      dbg(`saved browser-local API key for ${settings.provider}`);
    });

    $tw.rootWidget.addEventListener("tm-familiar-clear-key", () => {
      const settings = loadSettings($tw.wiki, secrets);
      secrets.clearApiKey(settings.provider);
      $tw.wiki.deleteTiddler("$:/temp/volatile/familiar/api-key-draft");
      $tw.wiki.deleteTiddler("$:/temp/volatile/familiar/api-key-visible");
      syncSettingsStatusTiddlers();
      dbg(`cleared browser-local API key for ${settings.provider}`);
    });

    $tw.rootWidget.addEventListener("tm-familiar-delete-legacy-keys", () => {
      const deleted = deleteLegacyKeyTiddlers($tw.wiki);
      syncSettingsStatusTiddlers();
      dbg(`deleted legacy key tiddler(s): ${deleted.join(", ")}`);
    });

    $tw.rootWidget.addEventListener("tm-familiar-set-override", () => {
      const rawProv = ($tw.wiki.getTiddlerText("$:/temp/volatile/familiar/override-provider") || "").trim();
      const model = ($tw.wiki.getTiddlerText("$:/temp/volatile/familiar/override-model") || "").trim();
      const baseUrl = ($tw.wiki.getTiddlerText("$:/temp/volatile/familiar/override-baseurl") || "").trim();
      const provider: ProviderId = isProviderId(rawProv) ? rawProv : "openai-compatible";
      secrets.setDeviceOverride({ enabled: true, provider, model: model || undefined, baseUrl: baseUrl || undefined });
      $tw.wiki.deleteTiddler("$:/temp/familiar/connection-test");
      syncSettingsStatusTiddlers();
      dbg(`enabled browser-local device override (${provider})`);
    });

    $tw.rootWidget.addEventListener("tm-familiar-clear-override", () => {
      secrets.clearDeviceOverride();
      $tw.wiki.deleteTiddler("$:/temp/familiar/connection-test");
      syncSettingsStatusTiddlers();
      dbg("cleared browser-local device override");
    });

    $tw.rootWidget.addEventListener("tm-familiar-index-vectors", () => {
      void retrieval.indexWikiVectors();
    });

    $tw.rootWidget.addEventListener("tm-familiar-clear-vectors", () => {
      void retrieval.clearVectorCache();
    });

    $tw.rootWidget.addEventListener("tm-familiar-test-connection", () => {
      $tw.wiki.addTiddler(
        new $tw.Tiddler({
          title: "$:/temp/familiar/connection-test",
          status: "testing",
          text: "Testing connection..."
        })
      );
      void getProvider()
        .testConnection()
        .then((res) => {
          $tw.wiki.addTiddler(
            new $tw.Tiddler({
              title: "$:/temp/familiar/connection-test",
              status: res.ok ? "ok" : "error",
              text: res.ok ? `${res.message} (${res.latencyMs}ms)` : res.message
            })
          );
        });
    });

    const activeSettings = loadSettings($tw.wiki, secrets);
    dbg(`ready (serverless) - provider=${activeSettings.provider} model=${activeSettings.model}`);
  } catch (e) {
    dbg(`STARTUP ERROR: ${e instanceof Error && e.stack ? e.stack : String(e)}`, true);
  }
}
