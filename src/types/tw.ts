export interface TiddlerFields {
  title: string;
  text?: string;
  type?: string;
  tags?: string[] | string;
  caption?: string;
  created?: Date | string;
  modified?: Date | string;
  summary?: string;
  sources?: string;
  role?: string;
  "draft.of"?: string;
  [key: string]: unknown;
}

export interface TwTiddler {
  fields: TiddlerFields;
}

export interface TwTiddlerConstructor {
  new (...sources: Array<TwTiddler | Partial<TiddlerFields> | null | undefined>): TwTiddler;
}

export interface TwWikiChange {
  modified?: boolean;
  deleted?: boolean;
}

export interface TwWiki {
  getTiddler(title: string): TwTiddler | undefined;
  getTiddlerText(title: string, defaultText?: string): string | undefined;
  tiddlerExists(title: string): boolean;
  addTiddler(tiddler: TwTiddler | Partial<TiddlerFields>): void;
  deleteTiddler(title: string): void;
  filterTiddlers(filter: string, widget?: unknown, source?: unknown): string[];
  getTiddlerLinks?(title: string): string[];
  getTiddlerBacklinks?(title: string): string[];
  getTiddlersWithTag?(tag: string): string[];
  renderTiddler?(outputType: string, title: string, options?: Record<string, unknown>): string;
  getCreationFields(): Partial<TiddlerFields>;
  getModificationFields(): Partial<TiddlerFields>;
  addEventListener(type: "change", listener: (changes: Record<string, TwWikiChange>) => void): void;
  addToStory?(title: string): void;
  addToHistory?(title: string): void;
}

export interface TwWidgetEvent {
  param?: string;
  paramObject?: Record<string, string>;
}

export interface TwRootWidget {
  addEventListener(type: string, listener: (event: TwWidgetEvent) => void): void;
}

export interface TwUtils {
  stringifyList(list: string[] | string | undefined): string;
  parseStringArray?(value: string): string[] | null;
  formatDateString(date: Date, template: string): string;
  stringifyDate(date: Date | string): string;
}

export interface TwGlobal {
  wiki: TwWiki;
  Tiddler: TwTiddlerConstructor;
  rootWidget: TwRootWidget;
  utils: TwUtils;
  Familiar?: Record<string, unknown>;
}
