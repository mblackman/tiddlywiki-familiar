import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createMockTw } from "./helpers/mockWiki";

describe("Compiled dist/startup.js TW5 CommonJS module contract", () => {
  it("exports name, platforms, and startup on module.exports and handles tm-familiar-set-key + tm-familiar-test-connection", () => {
    const bundlePath = path.join(
      __dirname,
      "..",
      "..",
      "plugins",
      "mblackman",
      "familiar",
      "dist",
      "startup.js"
    );
    const code = fs.readFileSync(bundlePath, "utf8");

    const { tw, dispatch } = createMockTw([
      { title: "$:/config/mblackman/familiar/Provider", text: "gemini" }
    ]);

    const storageData = new Map<string, string>();
    const fakeLocalStorage = {
      get length() {
        return storageData.size;
      },
      key: (i: number) => Array.from(storageData.keys())[i] ?? null,
      getItem: (k: string) => storageData.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageData.set(k, v);
      },
      removeItem: (k: string) => {
        storageData.delete(k);
      }
    };

    const mod: { exports: Record<string, unknown> } = { exports: {} };
    const fn = new Function("module", "exports", "require", "$tw", "window", "location", code);
    fn(
      mod,
      mod.exports,
      () => ({}),
      tw,
      { localStorage: fakeLocalStorage },
      { origin: "http://127.0.0.1:8080", pathname: "/", protocol: "http:" }
    );

    expect(mod.exports.name).toBe("tiddly-familiar");
    expect(mod.exports.platforms).toEqual(["browser"]);
    expect(typeof mod.exports.startup).toBe("function");

    (mod.exports.startup as () => void)();

    // Verify Save key flow end-to-end
    tw.wiki.addTiddler({
      title: "$:/temp/volatile/familiar/api-key-draft",
      text: "AIzaSy-test-key-9876"
    });
    dispatch("tm-familiar-set-key");

    expect(tw.wiki.getTiddlerText("$:/temp/familiar/key-status")).toBe("stored");
    expect(tw.wiki.getTiddler("$:/temp/familiar/key-status")?.fields.masked).toBe("...9876");
    expect(tw.wiki.tiddlerExists("$:/temp/volatile/familiar/api-key-draft")).toBe(false);
    expect(storageData.get("familiar:v1:key:http://127.0.0.1:8080/:gemini")).toBe("AIzaSy-test-key-9876");

    // Verify Test connection starts immediately and updates status tiddler
    dispatch("tm-familiar-test-connection");
    expect(tw.wiki.getTiddler("$:/temp/familiar/connection-test")?.fields.status).toBe("testing");
  });
});
