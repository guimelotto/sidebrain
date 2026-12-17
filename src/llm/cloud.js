import { config } from "../config.js";

// Cloud path (Claude) — the only LLM in the project. Used by the dictation refine
// pass (tone + grammar). Lazy-imports the SDK so transcription-only runs never
// touch it and never need an API key.
export async function cloudGenerate({ system, prompt, maxTokens = 4096, model = null, effort = null }) {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error("ANTHROPIC_API_KEY not set — the refine pass needs it. Put it in .env.");
  }

  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const client = new Anthropic();

  const cloud = config.models.cloud;
  const req = {
    model: model || cloud.model, // `brain learn` asks for a bigger model (D51)
    max_tokens: maxTokens,
    messages: [{ role: "user", content: prompt }],
    // Sonnet 5.5 thinks by default; low effort keeps the refine pass fast. Haiku: none.
    ...((model ? effort : cloud.effort) ? { output_config: { effort: model ? effort : cloud.effort } } : {}),
    // If the model declines, the API retries on a fallback model in the same call
    // (Sonnet 5.5 / Opus 5.5 only — off for Haiku).
    ...(cloud.fallback && !model ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } : {}),
  };
  if (system) req.system = system;

  const res = await client.beta.messages.create(req);
  // Whole chain declined → no rewrite. Caller falls back to the raw transcript.
  if (res.stop_reason === "refusal") throw new Error("refine declined by the model (refusal)");
  const output = res.content.find((b) => b.type === "text")?.text ?? "";
  return { output, usage: res.usage, model: res.model };
}
