import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../config.js";
import { killProc } from "../proc.js";

// Subscription path (D35): run the local Claude Code CLI headless (`claude -p`), so the
// call is billed to the owner's Claude plan instead of the API key. Slower to start
// (~4–5 s) than the SDK, so it suits the meeting summary, not the live refine pass.
//
// The child is stripped down to a plain text-in/text-out model call: no tools, no MCP,
// no hooks or settings (--setting-sources ""), no saved session, and a fresh empty cwd
// so no project CLAUDE.md is picked up. Any API key / gateway env is removed, or
// `claude` would bill the key (or a gateway set in the env) instead of the subscription.

const STRIP_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDECODE"];

/** "~/x" → "/Users/me/x". */
export function expandHome(p) {
  return typeof p === "string" && p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

/** argv for one headless call. The prompt itself goes on stdin (transcripts are long). */
export function claudeArgs({ model, system }) {
  const args = [
    "-p",
    "--output-format", "json",
    "--tools", "",
    "--setting-sources", "",
    "--strict-mcp-config",
    "--no-session-persistence",
  ];
  if (model) args.push("--model", model);
  if (system) args.push("--system-prompt", system);
  return args;
}

/** Child env: the parent's, minus anything that would bypass the subscription. */
export function claudeEnv(env = process.env, { configDir } = {}) {
  const out = { ...env };
  for (const k of STRIP_ENV) delete out[k];
  if (configDir) out.CLAUDE_CONFIG_DIR = expandHome(configDir);
  return out;
}

/**
 * `claude -p --output-format json` stdout → { output, usage, model }. Throws on an
 * error result (plan limit hit, not logged in, …) so the caller keeps the transcript.
 */
export function parseClaudeResult(stdout) {
  let j;
  try {
    j = JSON.parse(String(stdout).trim().split("\n").pop());
  } catch {
    throw new Error(`claude: unreadable output: ${String(stdout).slice(0, 200)}`);
  }
  if (j.is_error || j.subtype !== "success") {
    throw new Error(`claude: ${j.result || j.subtype || "error"}`);
  }
  const model = Object.keys(j.modelUsage || {})[0] || null;
  return { output: j.result || "", usage: j.usage || {}, model };
}

/** One model call through the subscription → { output, usage, model }. */
export function subscriptionGenerate({ system, prompt, model, timeoutMs } = {}) {
  const sub = (config.models && config.models.subscription) || {};
  const bin = expandHome(sub.bin || "claude");
  const cwd = mkdtempSync(join(tmpdir(), "brain-claude-"));
  const limit = timeoutMs ?? sub.timeoutMs ?? 300000;
  return new Promise((resolve, reject) => {
    const child = spawn(bin, claudeArgs({ model: model || sub.model, system }), {
      cwd,
      env: claudeEnv(process.env, { configDir: sub.configDir }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => killProc(child, "SIGKILL"), limit);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-2000)));
    const done = (fn) => {
      clearTimeout(timer);
      rmSync(cwd, { recursive: true, force: true });
      fn();
    };
    child.on("error", (e) => done(() => reject(new Error(`claude not runnable (${bin}): ${e.message}`))));
    child.on("close", (code, signal) =>
      done(() => {
        if (signal) return reject(new Error(`claude: killed (${signal}) after ${limit} ms`));
        try {
          resolve(parseClaudeResult(stdout));
        } catch (e) {
          reject(code ? new Error(`${e.message}${stderr ? ` — ${stderr.trim()}` : ""}`) : e);
        }
      }),
    );
    child.stdin.on("error", () => {}); // child died before reading — close/error report it
    child.stdin.end(prompt || "");
  });
}
