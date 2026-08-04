/**
 * Nexus AI Gateway - Reasoning-model awareness.
 *
 * WHY THIS EXISTS
 * ---------------
 * By 2026 most free-tier models are reasoning models: they spend a large share
 * of their completion budget on an internal `reasoning` stream before emitting
 * any visible `content`. Measured on this gateway's own providers:
 *
 *   cerebras   gpt-oss-120b                  108 reasoning tokens +  12 content
 *   openrouter openai/gpt-oss-20b:free       265 reasoning tokens
 *   openrouter nemotron-3-super-120b:free    352 reasoning tokens
 *
 * A caller that sends `max_tokens: 20` means "20 tokens of answer". Forwarding
 * that verbatim lets the reasoning stream consume the entire budget, so the
 * upstream returns `finish_reason: "length"` with **empty content** — and a
 * naive gateway reports that as a successful 200.
 *
 * Fix: for known reasoning models, treat the caller's `max_tokens` as a floor on
 * *visible* output and add a reserve for the thinking. The reserve is additive so
 * a caller asking for a long answer still gets it.
 */

/**
 * Model-id substrings that identify a reasoning model. Matched case-insensitively
 * against the resolved model string. Override with `REASONING_MODEL_PATTERNS`
 * (comma-separated) when a provider ships something not covered here.
 */
const DEFAULT_REASONING_PATTERNS = [
  'gpt-oss',      // openai open-weight (cerebras, groq, cloudflare, openrouter)
  'zai-glm',      // cerebras
  'glm-',         // cloudflare @cf/zai-org/glm-*
  'nemotron',     // openrouter / cloudflare
  'deepseek-r1',  // openrouter
  'qwq',          // cloudflare
  'o1-',
  'o3-',
  'o4-',
  'thinking',
  'reasoning',
  'gemini-2.5',   // gemini-2.5-flash is a thinking model
  'gemini-3',
];

function loadPatterns(): string[] {
  const raw = process.env.REASONING_MODEL_PATTERNS;
  if (!raw || raw.trim().length === 0) return DEFAULT_REASONING_PATTERNS;
  const parsed = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  return parsed.length > 0 ? parsed : DEFAULT_REASONING_PATTERNS;
}

/** Extra completion tokens granted to reasoning models on top of the caller's cap. */
export function reasoningTokenReserve(): number {
  const raw = Number(process.env.REASONING_TOKEN_RESERVE);
  if (!Number.isFinite(raw) || raw < 0) return 1024;
  return Math.floor(raw);
}

export function isReasoningModel(model: string | undefined | null): boolean {
  if (!model || typeof model !== 'string') return false;
  const m = model.toLowerCase();
  return loadPatterns().some((p) => m.includes(p));
}

/**
 * Add the reasoning reserve to `max_tokens` when the resolved model reasons.
 *
 * Returns the options unchanged when the model doesn't reason, when no
 * `max_tokens` was requested (no cap to blow), or when the cap is already
 * comfortably above the reserve — in that last case the caller has clearly
 * budgeted for thinking already.
 */
export function withReasoningReserve<T extends { max_tokens?: number }>(
  options: T,
  resolvedModel: string | undefined | null,
): T {
  const cap = options.max_tokens;
  if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 0) return options;
  if (!isReasoningModel(resolvedModel)) return options;

  const reserve = reasoningTokenReserve();
  if (reserve === 0) return options;
  // Already generous: the caller left room for thinking on their own.
  if (cap >= reserve * 4) return options;

  return { ...options, max_tokens: cap + reserve };
}

/**
 * True when an empty completion is explained by the reasoning stream having
 * eaten the whole budget. Used to decide whether one retry with a bigger
 * budget is worth it before rotating to another provider.
 */
export function isReasoningBudgetExhausted(input: {
  sawReasoning: boolean;
  finishReason: string | null | undefined;
}): boolean {
  return input.sawReasoning && input.finishReason === 'length';
}
