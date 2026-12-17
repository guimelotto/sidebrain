import { config } from "./config.js";
import { cloudGenerate } from "./llm/cloud.js";
import { recordUsage } from "./usage.js";
import { dictionaryHint, loadDictionary } from "./dictionary.js";

// Inline-dictation refine pass. The hold-to-talk hotkey transcribes speech and
// pastes it at the cursor; when "refine" is on (Left ⌥ + Page Down), the raw
// transcript first goes through Claude, which fixes grammar/phrasing and reshapes
// tone (config.dictate.enhancePrompt). Transcription is always local (whisper);
// this pass is the only thing that leaves the machine. Every call is written to
// the cost ledger.

const LANGUAGE_NAMES = { en: "English", pt: "Portuguese", auto: "the same language" };

/** Human name for a whisper language code, for prompt interpolation. */
export function languageName(code) {
  return LANGUAGE_NAMES[code] || code;
}

const DEFAULT_PROMPT =
  "You are a dictation cleanup assistant. Rewrite the user's dictated text in clear, " +
  "natural, well-formed {language}. Fix grammar, spelling, punctuation, and awkward " +
  "phrasing. Preserve the original meaning and intent — do NOT add new information, " +
  "answer questions, or add greetings/commentary. Output ONLY the rewritten text.";

/**
 * Build the system prompt for the refine pass. Pure (no I/O) so it's unit-tested.
 * Blank/whitespace custom prompt → the built-in default. `{language}` is replaced
 * with the active language's human name in either case. A non-empty personal
 * dictionary adds its own paragraph after the prompt; the prompt text itself is
 * never touched.
 */
export function buildEnhanceSystem({ language = "en", customPrompt = "", dictionary } = {}) {
  const base = customPrompt && customPrompt.trim() ? customPrompt : DEFAULT_PROMPT;
  const system = base.replaceAll("{language}", languageName(language));
  const hint = dictionary ? dictionaryHint(dictionary) : "";
  return hint ? `${system}\n\n${hint}` : system;
}

/**
 * Refine a raw transcript with Claude.
 * Returns { provider, output, usage, model, cost }. With no API key the raw text
 * comes straight back (provider "none") — dictation keeps working offline, it just
 * pastes what whisper heard.
 */
export async function enhanceText(text, { language = "en", dictionary = loadDictionary() } = {}) {
  if (!process.env.ANTHROPIC_API_KEY) {
    return { provider: "none", output: text, usage: null, model: null, cost: 0 };
  }
  const dconf = config.dictate || {};
  const system = buildEnhanceSystem({
    language,
    customPrompt: dconf.enhancePrompt,
    dictionary,
  });
  const r = await cloudGenerate({ system, prompt: text });
  const cost = recordUsage({
    command: "dictate",
    provider: "cloud",
    model: r.model,
    usage: r.usage,
  });
  return { provider: "cloud", ...r, cost };
}
