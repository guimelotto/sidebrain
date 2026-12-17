// killProc (src/proc.js, D38): kill() on a child whose spawn failed signals pid 0 — the
// caller's whole process group. The scenario runs in a child node put in its OWN process
// group (perl setpgrp), so a regression kills only that child, never the test runner.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { killProc } from "../src/proc.js";

const PROC = fileURLToPath(new URL("../src/proc.js", import.meta.url));

function isolated(code) {
  return spawnSync("perl", ["-e", "setpgrp(0,0); exec @ARGV", process.execPath, "--input-type=module", "-e", code], {
    encoding: "utf8",
    timeout: 10000,
  });
}

test("killProc on a failed spawn is a no-op (raw kill() would SIGKILL the group)", () => {
  const r = isolated(`
    import { spawn } from "node:child_process";
    import { killProc } from ${JSON.stringify(PROC)};
    const c = spawn("/nonexistent/brain-bin", []);
    c.on("error", () => {});
    killProc(c, "SIGKILL");
    setTimeout(() => console.log("survived"), 100);
  `);
  assert.equal(r.status, 0, `child died (signal ${r.signal}) — the group was killed`);
  assert.match(r.stdout, /survived/);
});

test("killProc: kills a live child; ignores null, exited, or pid-less ones", () => {
  let called = 0;
  assert.equal(killProc(null), false);
  assert.equal(killProc({ pid: undefined, exitCode: null, signalCode: null, kill: () => called++ }), false);
  assert.equal(killProc({ pid: 5, exitCode: 0, signalCode: null, kill: () => called++ }), false);
  assert.equal(killProc({ pid: 5, exitCode: null, signalCode: null, kill: () => (called++, true) }), true);
  assert.equal(called, 1);
});
