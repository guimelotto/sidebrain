// WhisperServer lifecycle (src/whisper-server.js) against a fake whisper-server: a tiny
// node script that only answers GET / on --port. No whisper binary, no model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WhisperServer, probeServer } from "../src/whisper-server.js";

const dir = mkdtempSync(join(tmpdir(), "brain-wsrv-"));
const FAKE = join(dir, "whisper-server");
writeFileSync(
  FAKE,
  `#!${process.execPath}
const a = process.argv.slice(2);
if (a[a.indexOf("--host") + 1] !== "127.0.0.1") process.exit(3);
require("node:http").createServer((q, s) => s.end("ok")).listen(Number(a[a.indexOf("--port") + 1]), "127.0.0.1");
`,
);
chmodSync(FAKE, 0o755);

function freePort() {
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}
const until = async (fn, ms = 5000) => {
  const t = Date.now();
  while (!(await fn())) {
    if (Date.now() - t > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
};

test("start → ready, crash → restarts, stop → gone", async () => {
  const port = await freePort();
  const logs = [];
  const s = new WhisperServer({ bin: FAKE, model: "m.bin", port, log: (m) => logs.push(m) });
  assert.equal(s.ready, false);
  await s.start();
  assert.equal(s.ready, true);
  assert.equal(await probeServer(port), true);

  s.child.kill("SIGKILL"); // dies on its own
  await until(() => !s.ready);
  await until(() => s.ready); // backoff 1 s, then back
  assert.ok(logs.some((l) => l.includes("exited")));

  s.stop();
  await until(async () => !(await probeServer(port)));
  assert.equal(s.ready, false);
});

test("a missing binary gives up quietly (whisper-cli covers it)", async () => {
  const logs = [];
  const s = new WhisperServer({ bin: join(dir, "nope"), model: "m.bin", port: await freePort(), log: (m) => logs.push(m) });
  await s.start();
  await until(() => s.gaveUp);
  assert.equal(s.ready, false);
  assert.equal(s.restartTimer, null);
  s.stop();
});

test("a port held by something else is left alone", async () => {
  const port = await freePort();
  const other = createServer().listen(port, "127.0.0.1");
  await new Promise((r) => other.once("listening", r));
  const logs = [];
  const s = new WhisperServer({ bin: FAKE, model: "m.bin", port, log: (m) => logs.push(m) });
  await s.start();
  assert.equal(s.child, null);
  assert.ok(logs.some((l) => l.includes("not starting")));
  s.stop();
  other.close();
});

test.after(() => rmSync(dir, { recursive: true, force: true }));
