#!/usr/bin/env node
// Node/CI mirror of the in-page SelfTest (14 pure-module fixtures + 9 mocked GitHub scenarios).
// Runs against the shipped src/*.js files with no browser, no network, and no token.
//   node src/tools/fixtures.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, "..");

globalThis.window = globalThis;
if (!globalThis.localStorage) {
  const mem = new Map();
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
  };
}
if (!globalThis.atob) globalThis.atob = (s) => Buffer.from(s, "base64").toString("binary");
if (!globalThis.btoa) globalThis.btoa = (s) => Buffer.from(s, "binary").toString("base64");

const FILES = [
  "github.js", "gh-queue.js", "validators.js", "playbooks.js", "change-set.js",
  "repo-index.js", "context-budget.js", "runs.js", "perchance.js", "perchdiff.js",
  "agent-tools.js", "agent-loop.js", "agent.js", "pack.js", "health.js", "resolver.js",
  "selftest.js",
];
for (const f of FILES) {
  // Classic-script evaluation, same as the browser / Perchance loader.
  new Function(fs.readFileSync(path.join(srcDir, f), "utf8"))();
}

let failed = 0;
for (const [label, result, key] of [
  ["fixtures", await window.SelfTest.runFixtures(), "results"],
  ["scenarios", await window.SelfTest.runScenarios(), "scenarios"],
]) {
  for (const r of result[key]) {
    console.log((r.ok ? "PASS" : "FAIL") + "  [" + label + "]  " + r.name + (r.ok ? "" : "  -> " + (r.detail || r.error)));
    if (!r.ok) failed++;
  }
  console.log(label + ": " + result.passed + " passed, " + result.failed + " failed");
}
console.log(failed === 0 ? "ALL CHECKS PASSED" : "CHECKS FAILED: " + failed);
process.exit(failed === 0 ? 0 : 1);
