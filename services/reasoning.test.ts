import { describe, test, expect, afterEach } from 'bun:test';
import {
  isReasoningModel,
  isReasoningBudgetExhausted,
  firstTokenTimeoutFor,
  reasoningTokenReserve,
  withReasoningReserve,
} from './reasoning';

const ENV_KEYS = [
  'REASONING_MODEL_PATTERNS',
  'REASONING_TOKEN_RESERVE',
  'REASONING_FIRST_TOKEN_TIMEOUT_MS',
] as const;

afterEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
});

describe('reasoning', () => {
  describe('isReasoningModel', () => {
    // These are the exact model ids measured against this gateway's providers.
    test.each([
      'gpt-oss-120b',
      'openai/gpt-oss-20b:free',
      'zai-glm-4.7',
      '@cf/zai-org/glm-5.2',
      'nvidia/nemotron-3-super-120b-a12b:free',
      'deepseek/deepseek-r1-0528',
      '@cf/qwen/qwq-32b',
      'gemini-2.5-flash',
    ])('%s reasons', (model) => {
      expect(isReasoningModel(model)).toBe(true);
    });

    test.each([
      'llama-3.3-70b-versatile',
      '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      'gemma-4-31b',
      'llama-3.1-8b-instant',
    ])('%s does not reason', (model) => {
      expect(isReasoningModel(model)).toBe(false);
    });

    test('case-insensitive', () => {
      expect(isReasoningModel('GPT-OSS-120B')).toBe(true);
    });

    test('null/undefined/empty are not reasoning models', () => {
      expect(isReasoningModel(undefined)).toBe(false);
      expect(isReasoningModel(null)).toBe(false);
      expect(isReasoningModel('')).toBe(false);
    });

    test('patterns are overridable via env', () => {
      process.env.REASONING_MODEL_PATTERNS = 'my-custom-model';
      expect(isReasoningModel('my-custom-model-v2')).toBe(true);
      expect(isReasoningModel('gpt-oss-120b')).toBe(false); // defaults replaced
    });

    test('a blank env override falls back to the defaults', () => {
      process.env.REASONING_MODEL_PATTERNS = '   ,  ,';
      expect(isReasoningModel('gpt-oss-120b')).toBe(true);
    });
  });

  describe('reasoningTokenReserve', () => {
    test('defaults to 1024', () => {
      expect(reasoningTokenReserve()).toBe(1024);
    });

    test('honours a valid override', () => {
      process.env.REASONING_TOKEN_RESERVE = '2048';
      expect(reasoningTokenReserve()).toBe(2048);
    });

    test('ignores garbage and negatives', () => {
      process.env.REASONING_TOKEN_RESERVE = 'nope';
      expect(reasoningTokenReserve()).toBe(1024);
      process.env.REASONING_TOKEN_RESERVE = '-5';
      expect(reasoningTokenReserve()).toBe(1024);
    });
  });

  describe('withReasoningReserve', () => {
    test('the bug this fixes: a 20-token cap on a reasoning model', () => {
      // Measured: gpt-oss-120b spent 108 reasoning tokens before 12 of content.
      // Forwarding max_tokens:20 verbatim yields empty content + finish=length.
      const out = withReasoningReserve({ max_tokens: 20 }, 'gpt-oss-120b');
      expect(out.max_tokens).toBe(20 + 1024);
    });

    test('leaves non-reasoning models untouched', () => {
      const opts = { max_tokens: 20 };
      expect(withReasoningReserve(opts, 'llama-3.3-70b-versatile')).toEqual(opts);
    });

    test('leaves requests without max_tokens untouched', () => {
      const opts: { max_tokens?: number; temperature: number } = { temperature: 0.5 };
      expect(withReasoningReserve(opts, 'gpt-oss-120b')).toEqual(opts);
    });

    test('does not touch an already-generous cap', () => {
      // 4x the reserve: the caller clearly budgeted for thinking themselves.
      const opts = { max_tokens: 4096 };
      expect(withReasoningReserve(opts, 'gpt-oss-120b')).toEqual(opts);
    });

    test('a zero reserve disables the behaviour', () => {
      process.env.REASONING_TOKEN_RESERVE = '0';
      const opts = { max_tokens: 20 };
      expect(withReasoningReserve(opts, 'gpt-oss-120b')).toEqual(opts);
    });

    test('does not mutate the input', () => {
      const opts = { max_tokens: 20 };
      withReasoningReserve(opts, 'gpt-oss-120b');
      expect(opts.max_tokens).toBe(20);
    });

    // The Cerebras path: sanitizeOptions() collapses the caller's max_tokens into
    // max_completion_tokens BEFORE the base class runs, so a reserve that only
    // looked at max_tokens did nothing and the model got a 30-token ceiling that
    // its thinking consumed whole (measured: 27 reasoning tokens, finish=length).
    test('extends max_completion_tokens when that is the key present', () => {
      const out = withReasoningReserve({ max_completion_tokens: 30 }, 'gpt-oss-120b');
      expect(out.max_completion_tokens).toBe(30 + 1024);
    });

    test('keeps the key the provider expects — does not switch spellings', () => {
      type Caps = { max_tokens?: number; max_completion_tokens?: number };
      const modern: Caps = { max_completion_tokens: 30 };
      expect(withReasoningReserve(modern, 'gpt-oss-120b').max_tokens).toBeUndefined();
      const legacy: Caps = { max_tokens: 30 };
      expect(withReasoningReserve(legacy, 'gpt-oss-120b').max_completion_tokens).toBeUndefined();
    });

    test('max_completion_tokens wins when both are present', () => {
      const out = withReasoningReserve(
        { max_tokens: 30, max_completion_tokens: 40 },
        'gpt-oss-120b',
      );
      expect(out.max_completion_tokens).toBe(40 + 1024);
      expect(out.max_tokens).toBe(30);
    });

    test('a generous max_completion_tokens is left alone', () => {
      const opts = { max_completion_tokens: 40960 };
      expect(withReasoningReserve(opts, 'gpt-oss-120b')).toEqual(opts);
    });

    test('ignores non-positive and non-finite caps', () => {
      expect(withReasoningReserve({ max_tokens: 0 }, 'gpt-oss-120b').max_tokens).toBe(0);
      expect(withReasoningReserve({ max_tokens: -1 }, 'gpt-oss-120b').max_tokens).toBe(-1);
      expect(withReasoningReserve({ max_tokens: NaN }, 'gpt-oss-120b').max_tokens).toBeNaN();
    });
  });

  describe('firstTokenTimeoutFor', () => {
    // Measured: openai/gpt-oss-20b:free failed with "First token timeout after
    // 5000ms" on every call, because it thinks for seconds before emitting content.
    test('extends the budget for a reasoning model', () => {
      expect(firstTokenTimeoutFor(5000, 'openai/gpt-oss-20b:free')).toBe(20000);
    });

    test('leaves non-reasoning models on the base budget', () => {
      expect(firstTokenTimeoutFor(5000, 'llama-3.3-70b-versatile')).toBe(5000);
    });

    test('honours the env override', () => {
      process.env.REASONING_FIRST_TOKEN_TIMEOUT_MS = '45000';
      expect(firstTokenTimeoutFor(5000, 'gpt-oss-120b')).toBe(45000);
    });

    test('never shortens the operator budget', () => {
      process.env.REASONING_FIRST_TOKEN_TIMEOUT_MS = '1000';
      expect(firstTokenTimeoutFor(30000, 'gpt-oss-120b')).toBe(30000);
    });

    test('a disabled timeout stays disabled', () => {
      expect(firstTokenTimeoutFor(0, 'gpt-oss-120b')).toBe(0);
      expect(firstTokenTimeoutFor(-1, 'gpt-oss-120b')).toBe(-1);
    });

    test('garbage overrides fall back to the default', () => {
      process.env.REASONING_FIRST_TOKEN_TIMEOUT_MS = 'soon';
      expect(firstTokenTimeoutFor(5000, 'gpt-oss-120b')).toBe(20000);
    });

    test('an unknown model gets the base budget', () => {
      expect(firstTokenTimeoutFor(5000, undefined)).toBe(5000);
    });
  });

  describe('isReasoningBudgetExhausted', () => {
    test('reasoning + finish=length means the budget was eaten', () => {
      expect(isReasoningBudgetExhausted({ sawReasoning: true, finishReason: 'length' })).toBe(true);
    });

    test('needs both signals', () => {
      expect(isReasoningBudgetExhausted({ sawReasoning: false, finishReason: 'length' })).toBe(false);
      expect(isReasoningBudgetExhausted({ sawReasoning: true, finishReason: 'stop' })).toBe(false);
      expect(isReasoningBudgetExhausted({ sawReasoning: true, finishReason: null })).toBe(false);
      expect(isReasoningBudgetExhausted({ sawReasoning: true, finishReason: undefined })).toBe(false);
    });
  });
});
