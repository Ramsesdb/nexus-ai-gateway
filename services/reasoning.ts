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
 * Add the reasoning reserve to whichever output cap the options carry.
 *
 * MUST inspect both spellings. Provider subclasses may normalize the caller's
 * `max_tokens` into `max_completion_tokens` before the base class runs — Cerebras
 * does exactly that in `sanitizeOptions()` — so a reserve that only looked at
 * `max_tokens` silently did nothing on that path, and a caller's `max_tokens: 30`
 * reached the model as a 30-token ceiling that the thinking consumed whole.
 *
 * Returns the options unchanged when the model doesn't reason, when no cap was
 * requested (nothing to blow), or when the cap already dwarfs the reserve — in
 * that last case the caller has clearly budgeted for thinking themselves.
 */
export function withReasoningReserve<
  T extends { max_tokens?: number; max_completion_tokens?: number },
>(options: T, resolvedModel: string | undefined | null): T {
  const usable = (v: number | undefined): v is number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0;

  // Whichever key is actually present is the one to extend; keep it, so a
  // provider that only accepts one spelling still gets the one it wants.
  const key: 'max_completion_tokens' | 'max_tokens' | null = usable(
    options.max_completion_tokens,
  )
    ? 'max_completion_tokens'
    : usable(options.max_tokens)
      ? 'max_tokens'
      : null;
  if (key === null) return options;
  if (!isReasoningModel(resolvedModel)) return options;

  const cap = options[key] as number;
  const reserve = reasoningTokenReserve();
  if (reserve === 0) return options;
  if (cap >= reserve * 4) return options;

  return { ...options, [key]: cap + reserve };
}

/**
 * First-token budget for a model that thinks before it speaks.
 *
 * `FIRST_TOKEN_TIMEOUT_MS` exists to abandon a provider that never starts
 * responding. A reasoning model, though, legitimately emits nothing for several
 * seconds while it works — measured on this gateway, OpenRouter's
 * `openai/gpt-oss-20b:free` blew a 5000ms budget every time and was recorded as
 * a failure even when the upstream was healthy. Reasoning models therefore get a
 * separate, longer budget; override with `REASONING_FIRST_TOKEN_TIMEOUT_MS`.
 *
 * Returns the base timeout untouched for non-reasoning models, and honours a
 * disabled timeout (`<= 0`) in both cases.
 */
export function firstTokenTimeoutFor(
  baseTimeoutMs: number,
  resolvedModel: string | undefined | null,
): number {
  if (baseTimeoutMs <= 0) return baseTimeoutMs; // disabled stays disabled
  if (!isReasoningModel(resolvedModel)) return baseTimeoutMs;

  const raw = Number(process.env.REASONING_FIRST_TOKEN_TIMEOUT_MS);
  const configured = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 20000;
  // Never shorten the operator's budget — only extend it.
  return Math.max(baseTimeoutMs, configured);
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
