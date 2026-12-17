// Config layering (D41): config.json is shared and generic; config.local.json is one
// person's settings, deep-merged on top. The shared file must never carry personal paths.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { freshHome, cleanup } from "./helpers.mjs";

const home = freshHome({ meeting: { owner: null, exportDir: null, maxMinutes: 180 } });
writeFileSync(
  join(home, "config.local.json"),
  JSON.stringify({ app: { device: ":Desk Mic" }, meeting: { owner: "Test Owner" }, dictate: { languages: ["en"] } }),
);
const { config, mergeConfig } = await import("../src/config.js");
after(() => cleanup(home));

test("config.local.json is deep-merged over config.json", () => {
  assert.equal(config.app.device, ":Desk Mic");
  assert.equal(config.app.minHoldMs, 1000); // untouched sibling survives
  assert.equal(config.meeting.owner, "Test Owner");
  assert.equal(config.meeting.maxMinutes, 180);
  assert.deepEqual(config.dictate.languages, ["en"]); // arrays replace, not concat
  assert.equal(config.paths.data, join(home, "data"));
});

test("mergeConfig — objects merge, arrays and scalars replace, null wins", () => {
  assert.deepEqual(mergeConfig({ a: { b: 1, c: 2 }, l: [1, 2] }, { a: { c: 3 }, l: [9] }), {
    a: { b: 1, c: 3 },
    l: [9],
  });
  assert.deepEqual(mergeConfig({ a: { b: 1 } }, { a: null }), { a: null });
  assert.deepEqual(mergeConfig({ a: 1 }, {}), { a: 1 });
});

test("the shared repo config.json carries no personal paths or names", () => {
  const text = readFileSync(new URL("../config.json", import.meta.url), "utf8");
  assert.doesNotMatch(text, /\/Users\/|~\/\.claude-/);
  const c = JSON.parse(text);
  assert.equal(c.meeting.owner, null);
  assert.equal(c.meeting.exportDir, null);
  assert.equal(c.models.subscription.configDir, null);
  assert.equal(c.app.device, null);
});

test("app.appId — neutral shared default; scripts/app-id.mjs prints the local override", async () => {
  const shared = JSON.parse(readFileSync(new URL("../config.json", import.meta.url), "utf8"));
  assert.equal(shared.app.appId, "app.sidebrain.local");
  const { execFileSync } = await import("node:child_process");
  const script = fileURLToPath(new URL("../scripts/app-id.mjs", import.meta.url));
  const run = (h) => execFileSync(process.execPath, [script], { env: { ...process.env, BRAIN_HOME: h }, encoding: "utf8" });
  const prev = process.env.BRAIN_HOME;
  const other = freshHome({ app: { appId: "app.sidebrain.local" } });
  process.env.BRAIN_HOME = prev;
  writeFileSync(join(other, "config.local.json"), JSON.stringify({ app: { appId: "io.example.brain" } }));
  assert.equal(run(other), "io.example.brain");
  cleanup(other);
});
