import type {
  TiddlerFields,
  TwGlobal,
  TwTiddler,
  TwWikiChange,
  TwWidgetEvent
} from "../../../src/types/tw";

class MockTiddler implements TwTiddler {
  fields: TiddlerFields;

  constructor(...sources: Array<TwTiddler | Partial<TiddlerFields> | null | undefined>) {
    const merged: Record<string, unknown> = {};
    for (const src of sources) {
      if (!src) continue;
      const f = "fields" in src && src.fields ? src.fields : src;
      Object.assign(merged, f);
    }
    this.fields = merged as TiddlerFields;
  }
}

export function createMockTw(initial: TiddlerFields[] = []): {
  tw: TwGlobal;
  dispatch: (type: string, param?: string) => void;
  story: string[];
} {
  const store = new Map<string, TwTiddler>();
  for (const f of initial) {
    store.set(f.title, new MockTiddler(f));
  }
  const changeListeners: Array<(changes: Record<string, TwWikiChange>) => void> = [];
  const widgetListeners = new Map<string, Array<(event: TwWidgetEvent) => void>>();
  const story: string[] = [];

  const emitChange = (title: string, change: TwWikiChange) => {
    for (const fn of changeListeners) {
      fn({ [title]: change });
    }
  };

  const extractLinks = (text: string): string[] => {
    const out: string[] = [];
    const rx = /\[\[([^\]]+)\]\]/g;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(text)) !== null) {
      const inner = m[1] || "";
      const target = (inner.includes("|") ? inner.split("|")[1] : inner)?.trim();
      if (target && !out.includes(target)) out.push(target);
    }
    return out;
  };

  const getTags = (tid: TwTiddler): string[] => {
    const raw = tid.fields.tags;
    if (!raw) return [];
    if (Array.isArray(raw)) return raw.map(String);
    return String(raw).split(/\s+/).filter(Boolean);
  };

  const filterTiddlers = (expr: string): string[] => {
    const trimmed = expr.trim();
    const all = Array.from(store.keys());

    if (trimmed === "[!is[system]]") {
      return all.filter((t) => !t.startsWith("$:/"));
    }
    if (trimmed === "[!is[system]!has[draft.of]]") {
      return all.filter((t) => !t.startsWith("$:/") && !store.get(t)?.fields["draft.of"]);
    }
    if (trimmed === "[tags[]!is[system]sort[title]]" || trimmed === "[tags[]]") {
      const set = new Set<string>();
      for (const tid of store.values()) {
        for (const tag of getTags(tid)) {
          if (trimmed.includes("!is[system]") && tag.startsWith("$:/")) continue;
          set.add(tag);
        }
      }
      return Array.from(set).sort();
    }
    const prefixSortMatch = trimmed.match(/^\[prefix\[([^\]]+)\](sort\[title\])?\]$/);
    if (prefixSortMatch && prefixSortMatch[1]) {
      const p = prefixSortMatch[1];
      const matched = all.filter((t) => t.startsWith(p));
      return prefixSortMatch[2] ? matched.sort() : matched;
    }
    const tagMatch = trimmed.match(/^\[tag\[([^\]]+)\]\]$/);
    if (tagMatch && tagMatch[1]) {
      const tag = tagMatch[1];
      return all.filter((t) => getTags(store.get(t)!).includes(tag));
    }
    const tagNotSysMatch = trimmed.match(/^\[tag\[([^\]]+)\]!prefix\[\$:\/\]\]$/);
    if (tagNotSysMatch && tagNotSysMatch[1]) {
      const tag = tagNotSysMatch[1];
      return all.filter((t) => !t.startsWith("$:/") && getTags(store.get(t)!).includes(tag));
    }
    const exactMatch = trimmed.match(/^\[\[([^\]]+)\]\]$/);
    if (exactMatch && exactMatch[1]) {
      return store.has(exactMatch[1]) ? [exactMatch[1]] : [];
    }
    return all;
  };

  const tw: TwGlobal = {
    Tiddler: MockTiddler as unknown as TwGlobal["Tiddler"],
    wiki: {
      getTiddler: (title) => store.get(title),
      getTiddlerText: (title, def) => {
        const t = store.get(title);
        return t ? String(t.fields.text ?? "") : def;
      },
      tiddlerExists: (title) => store.has(title),
      addTiddler: (tiddler) => {
        const inst = "fields" in tiddler && tiddler.fields ? (tiddler as TwTiddler) : new MockTiddler(tiddler);
        store.set(inst.fields.title, inst);
        emitChange(inst.fields.title, { modified: true });
      },
      deleteTiddler: (title) => {
        if (store.delete(title)) {
          emitChange(title, { deleted: true });
        }
      },
      filterTiddlers,
      getTiddlerLinks: (title) => {
        const t = store.get(title);
        return t ? extractLinks(String(t.fields.text || "")) : [];
      },
      getTiddlerBacklinks: (title) => {
        const out: string[] = [];
        for (const [k, v] of store.entries()) {
          if (k !== title && extractLinks(String(v.fields.text || "")).includes(title)) {
            out.push(k);
          }
        }
        return out;
      },
      getTiddlersWithTag: (tag) =>
        Array.from(store.values())
          .filter((t) => getTags(t).includes(tag))
          .map((t) => t.fields.title),
      renderTiddler: (_type, title) => String(store.get(title)?.fields.text || ""),
      getCreationFields: () => ({ created: new Date("2026-12-28T10:00:00Z") }),
      getModificationFields: () => ({ modified: new Date("2026-12-28T10:00:00Z") }),
      addEventListener: (_type, listener) => {
        changeListeners.push(listener);
      },
      addToStory: (title) => {
        story.push(title);
      },
      addToHistory: () => {}
    },
    rootWidget: {
      addEventListener: (type, listener) => {
        const list = widgetListeners.get(type) ?? [];
        list.push(listener);
        widgetListeners.set(type, list);
      }
    },
    utils: {
      stringifyList: (list) => {
        if (!list) return "";
        const arr = Array.isArray(list) ? list : [list];
        return arr.map((s) => (/\s/.test(s) ? `[[${s}]]` : s)).join(" ");
      },
      formatDateString: (date, template) => {
        const y = date.getUTCFullYear();
        const m = String(date.getUTCMonth() + 1).padStart(2, "0");
        const d = String(date.getUTCDate()).padStart(2, "0");
        const hh = String(date.getUTCHours()).padStart(2, "0");
        const mm = String(date.getUTCMinutes()).padStart(2, "0");
        return template
          .replace("YYYY", String(y))
          .replace("0MM", m)
          .replace("0DD", d)
          .replace("0hh", hh)
          .replace("0mm", mm);
      },
      stringifyDate: (date) => (date instanceof Date ? date.toISOString() : String(date))
    }
  };

  return {
    tw,
    story,
    dispatch: (type, param) => {
      for (const fn of widgetListeners.get(type) ?? []) {
        fn({ param });
      }
    }
  };
}
