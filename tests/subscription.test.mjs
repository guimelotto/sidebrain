// Subscription path (D35, src/llm/subscription.js): `claude -p` billed to the Claude
// plan. The child must never see an API key or gateway env (or it would bill those),
// must run with no tools/hooks/settings, and must read the prompt from stdin. A fake
// `claude` shell script stands in — no real CLI, no network.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { freshHome, cleanup } from "./helpers.mjs";

const home = freshHome();
const fakeBin = join(home, "claude");
const configDir = join(home, "claude-config");
writeFileSync(
  join(home, "config.json"),
  JSON.stringify({
    ...JSON.parse(readFileSync(join(home, "config.json"), "utf8")),
    models: { subscription: { bin: fakeBin, configDir, model: "sonnet" } },
  }),
);
const sub = await import("../src/llm/subscription.js");
after(() => cleanup(home));

const OK = JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: false,
  result: "# Notes\n\n- done",
  usage: { input_tokens: 1200, output_tokens: 80 },
  modelUsage: { "claude-sonnet-5-5": {} },
});

function fake(body) {
  writeFileSync(fakeBin, `#!/bin/sh\n${body}\n`);
  chmodSync(fakeBin, 0o755);
}

test("claudeArgs: print mode, JSON out, no tools / settings / MCP / session", () => {
  const a = sub.claudeArgs({ model: "sonnet", system: "SYS" });
  assert.deepEqual(a, [
    "-p", "--output-format", "json", "--tools", "", "--setting-sources", "",
    "--strict-mcp-config", "--no-session-persistence", "--model", "sonnet", "--system-prompt", "SYS",
  ]);
  assert.ok(!a.includes("--bare"), "--bare only accepts an API key, never the subscription");
});

test("claudeEnv strips every key / gateway var and sets CLAUDE_CONFIG_DIR", () => {
  const env = sub.claudeEnv(
    { PATH: "/bin", ANTHROPIC_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "t", ANTHROPIC_BASE_URL: "https://gw", CLAUDECODE: "1" },
    { configDir: "~/.claude-work" },
  );
  assert.equal(env.PATH, "/bin");
  for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDECODE"]) {
    assert.ok(!(k in env), `${k} leaked`);
  }
  assert.ok(env.CLAUDE_CONFIG_DIR.endsWith("/.claude-work") && !env.CLAUDE_CONFIG_DIR.startsWith("~"));
});

test("parseClaudeResult: output + usage + model; an error result throws", () => {
  const r = sub.parseClaudeResult(OK);
  assert.equal(r.output, "# Notes\n\n- done");
  assert.equal(r.model, "claude-sonnet-5-5");
  assert.equal(r.usage.input_tokens, 1200);
  assert.throws(
    () => sub.parseClaudeResult(JSON.stringify({ subtype: "success", is_error: true, result: "usage limit reached" })),
    /usage limit reached/,
  );
  assert.throws(() => sub.parseClaudeResult("not json"), /unreadable/);
});

test("subscriptionGenerate: prompt on stdin, clean env, empty cwd", async () => {
  const seen = join(home, "seen");
  fake(
    `cat > ${seen}.stdin\n` +
      `echo "key=\${ANTHROPIC_API_KEY:-none} dir=$CLAUDE_CONFIG_DIR" > ${seen}.env\n` +
      `ls -A | wc -l | tr -d ' ' > ${seen}.cwd\n` +
      `echo "$@" > ${seen}.args\n` +
      `cat <<'X'\n${OK}\nX`,
  );
  process.env.ANTHROPIC_API_KEY = "sk-should-not-leak";
  try {
    const r = await sub.subscriptionGenerate({ system: "SYS", prompt: "the transcript" });
    assert.equal(r.output, "# Notes\n\n- done");
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
  }
  assert.equal(readFileSync(`${seen}.stdin`, "utf8"), "the transcript");
  assert.equal(readFileSync(`${seen}.env`, "utf8").trim(), `key=none dir=${configDir}`);
  assert.equal(readFileSync(`${seen}.cwd`, "utf8").trim(), "0", "cwd must be empty (no CLAUDE.md)");
  assert.match(readFileSync(`${seen}.args`, "utf8"), /--model sonnet --system-prompt SYS/);
});

test("subscriptionGenerate: a non-zero exit rejects with the error text", async () => {
  fake(`cat >/dev/null\necho '{"subtype":"success","is_error":true,"result":"Not logged in"}'\nexit 1`);
  await assert.rejects(sub.subscriptionGenerate({ prompt: "x" }), /Not logged in/);
});

test("subscriptionGenerate: a hung CLI is killed at the timeout", async () => {
  fake("exec sleep 30");
  const t = Date.now();
  await assert.rejects(sub.subscriptionGenerate({ prompt: "x", timeoutMs: 200 }), /killed/);
  assert.ok(Date.now() - t < 3000);
});
