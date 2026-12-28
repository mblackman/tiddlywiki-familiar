#!/usr/bin/env node
"use strict";

const path = require("path");
const esbuild = require("esbuild");

async function main() {
  const root = path.join(__dirname, "..");

  // 1. Bundle the BM25F Web Worker into a compact self-contained string.
  const workerBuild = await esbuild.build({
    entryPoints: [path.join(root, "src", "retrieval", "workerEntry.ts")],
    bundle: true,
    write: false,
    minify: true,
    format: "iife",
    platform: "browser",
    target: "es2020"
  });
  const workerSource = workerBuild.outputFiles[0].text;

  // 2. Bundle the main TiddlyWiki startup module as CommonJS so TW5 receives
  //    module.exports.{name, platforms, after, before, synchronous, startup}.
  await esbuild.build({
    entryPoints: [path.join(root, "src", "startup.ts")],
    bundle: true,
    minify: true,
    format: "cjs",
    platform: "browser",
    target: "es2020",
    define: {
      __FAMILIAR_WORKER_SOURCE__: JSON.stringify(workerSource)
    },
    outfile: path.join(root, "plugins", "mblackman", "familiar", "dist", "startup.js")
  });

  console.log(
    `Bundled dist/startup.js (inline BM25F worker: ${(workerSource.length / 1024).toFixed(1)} KB)`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
