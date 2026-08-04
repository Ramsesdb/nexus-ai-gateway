import { describe, test, expect, afterEach } from 'bun:test';
import {
  isReasoningModel,
  isReasoningBudgetExhausted,
  reasoningTokenReserve,
  withReasoningReserve,
} from './reasoning';

const ENV_KEYS = ['REASONING_MODEL_PATTERNS', 'REASONING_TOKEN_RESERVE'] as const;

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

    test('ignores non-positive and non-finite caps', () => {
      expect(withReasoningReserve({ max_tokens: 0 }, 'gpt-oss-120b').max_tokens).toBe(0);
      expect(withReasoningReserve({ max_tokens: -1 }, 'gpt-oss-120b').max_tokens).toBe(-1);
      expect(withReasoningReserve({ max_tokens: NaN }, 'gpt-oss-120b').max_tokens).toBeNaN();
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
