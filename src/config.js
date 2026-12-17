import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Data/config root: BRAIN_HOME if set (the packaged menubar app sets it so data
// and config.json live in the project — never inside the .app bundle), otherwise
// the parent of src/ (normal CLI use).
export const ROOT = process.env.BRAIN_HOME
  ? resolve(process.env.BRAIN_HOME)
  : resolve(__dirname, "..");

// config.json is shared and generic (committed). config.local.json (gitignored) holds
// one person's settings — their mic, name, voice prompt, paths — and is deep-merged on
// top, so the shared file never carries anyone's paths or names (D41).
export const LOCAL_CONFIG_FILE = "config.local.json";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Deep-merge `over` onto `base`: objects merge key by key; arrays and scalars replace. */
export function mergeConfig(base, over) {
  if (!isObj(base) || !isObj(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = isObj(v) && isObj(base[k]) ? mergeConfig(base[k], v) : v;
  return out;
}

const shared = JSON.parse(readFileSync(join(ROOT, "config.json"), "utf8"));
const localPath = join(ROOT, LOCAL_CONFIG_FILE);
// A broken local file should fail loudly, not silently fall back to someone else's defaults.
const raw = existsSync(localPath)
  ? mergeConfig(shared, JSON.parse(readFileSync(localPath, "utf8")))
  : shared;

// Resolve paths relative to the project root.
export const config = {
  ...raw,
  paths: {
    data: resolve(ROOT, (raw.paths && raw.paths.data) || "data"),
  },
};
