/**
 * Nexus AI Gateway - Output-cap reconciliation.
 *
 * WHY THIS EXISTS
 * ---------------
 * OpenAI deprecated `max_tokens` in favour of `max_completion_tokens`, and
 * providers landed on different sides of that split. Some providers configure the
 * newer name in `extraCreateParams` while callers keep sending the older one, so
 * both end up in the same request body.
 *
 * Cerebras rejects that outright — measured against api.cerebras.ai:
 *
 *   {"message":"Setting \"max_tokens\" and \"max_completion_tokens\" at the
 *    same time is not supported"}
 *
 * So every request that reached Cerebras carrying a caller `max_tokens` was
 * malformed before it left the gateway. This module guarantees exactly one output
 * cap survives, expressed in whichever parameter the provider actually wants,
 * while still honouring the caller's number.
 */

export type CapParam = 'max_tokens' | 'max_completion_tokens';

function positive(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Merge provider `extraParams` with per-request `options`, collapsing the two
 * output-cap parameters into one.
 *
 * Precedence:
 *   1. A cap the caller sent wins over the provider's configured default — the
 *      caller is asking for a shorter (or longer) answer and that intent matters.
 *   2. The surviving cap is written under the parameter the PROVIDER uses, so a
 *      caller's `max_tokens` becomes `max_completion_tokens` for providers that
 *      declare the newer name.
 *   3. With no caller cap, the provider's configured default is left untouched.
 *
 * Never returns an object carrying both keys.
 */
export function reconcileOutputCaps<
  E extends Record<string, unknown>,
  O extends Record<string, unknown>,
>(extraParams: E, options: O): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...extraParams, ...options };

  const providerUsesCompletionTokens =
    'max_completion_tokens' in extraParams && !('max_tokens' in extraParams);
  const target: CapParam = providerUsesCompletionTokens
    ? 'max_completion_tokens'
    : 'max_tokens';

  // The caller's intent, under either spelling. `max_completion_tokens` wins when
  // the caller sent both, since it is the current parameter.
  const callerCap =
    positive(options.max_completion_tokens) ?? positive(options.max_tokens);
  const providerCap =
    positive(extraParams.max_completion_tokens) ?? positive(extraParams.max_tokens);

  const effective = callerCap ?? providerCap;

  delete merged.max_tokens;
  delete merged.max_completion_tokens;
  if (effective !== null) merged[target] = effective;

  return merged;
}
