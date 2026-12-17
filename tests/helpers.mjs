// Test harness helpers. Each test FILE runs in its own child process (node --test
// isolation), so we build a throwaway BRAIN_HOME, set it BEFORE importing any src
// module (config.js reads BRAIN_HOME at import time), and dynamic-import from there.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Minimal-but-complete config every module can load against. Differs from the real
// one only where tests need determinism: a known pricing row for the cost math and
// a blank enhancePrompt so the built-in default is exercised.
const TEST_CONFIG = {
  paths: { data: "data" },
  whisper: { bin: "whisper-cli", model: "models/ggml-large-v3-turbo.bin", prompt: "" },
  models: { cloud: { provider: "anthropic", model: "claude-sonnet-4-6" } },
  app: { device: ":0", minHoldMs: 1000, dictateKeycode: null, nodePath: null },
  dictate: {
    defaultLanguage: "en",
    languages: ["en", "pt"],
    defaultEnhance: false,
    keepAudio: true,
    historyLimit: 10,
    menuRecentCount: 5,
    enhancePrompt: "",
  },
  pricing: {
    "claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  },
};

/**
 * Create an isolated BRAIN_HOME and point env at it. Call BEFORE load().
 * `extra` adds/replaces top-level config sections (e.g. { meeting: {…} }).
 */
export function freshHome(extra = {}) {
  const home = mkdtempSync(join(tmpdir(), "brain-test-"));
  mkdirSync(join(home, "data"), { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify({ ...TEST_CONFIG, ...extra }, null, 2));

  process.env.TZ = "America/Chicago"; // deterministic local-time math
  process.env.BRAIN_HOME = home;
  delete process.env.ANTHROPIC_API_KEY; // keep the refine path hermetic (never calls out)
  return home;
}

/** Dynamic-import the src modules AFTER env is set, so they bind to the temp home. */
export async function load() {
  const [dictate, dictationHistory, usage] = await Promise.all([
    import("../src/dictate.js"),
    import("../src/dictation-history.js"),
    import("../src/usage.js"),
  ]);
  return { dictate, dictationHistory, usage };
}

export function cleanup(home) {
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
