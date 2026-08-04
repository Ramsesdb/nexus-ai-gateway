import { describe, test, expect } from 'bun:test';
import { reconcileOutputCaps } from './token-caps';

describe('token-caps', () => {
  describe('the Cerebras bug', () => {
    // Measured: api.cerebras.ai rejects a body carrying both parameters with
    // 'Setting "max_tokens" and "max_completion_tokens" at the same time is not
    // supported'. cerebras.ts declares max_completion_tokens: 40960 in
    // extraCreateParams, so any caller max_tokens produced a malformed request.
    const CEREBRAS_EXTRA = {
      max_completion_tokens: 40960,
      temperature: 0.6,
      top_p: 0.95,
    };

    test('never emits both parameters', () => {
      const out = reconcileOutputCaps(CEREBRAS_EXTRA, { max_tokens: 1054 });
      const keys = Object.keys(out);
      expect(keys).toContain('max_completion_tokens');
      expect(keys).not.toContain('max_tokens');
    });

    test("the caller's cap wins, written under the provider's parameter", () => {
      const out = reconcileOutputCaps(CEREBRAS_EXTRA, { max_tokens: 1054 });
      expect(out.max_completion_tokens).toBe(1054);
    });

    test('provider defaults survive when the caller sends no cap', () => {
      const out = reconcileOutputCaps(CEREBRAS_EXTRA, { temperature: 0.2 });
      expect(out.max_completion_tokens).toBe(40960);
      expect(out.max_tokens).toBeUndefined();
    });

    test('other extraCreateParams are preserved', () => {
      const out = reconcileOutputCaps(CEREBRAS_EXTRA, { max_tokens: 100 });
      expect(out.temperature).toBe(0.6);
      expect(out.top_p).toBe(0.95);
    });

    test('caller options still override provider defaults', () => {
      const out = reconcileOutputCaps(CEREBRAS_EXTRA, { max_tokens: 100, temperature: 0.9 });
      expect(out.temperature).toBe(0.9);
    });
  });

  describe('providers that use the legacy parameter', () => {
    test('a max_tokens provider keeps max_tokens', () => {
      const out = reconcileOutputCaps({ max_tokens: 8000 }, { max_tokens: 50 });
      expect(out.max_tokens).toBe(50);
      expect(out.max_completion_tokens).toBeUndefined();
    });

    test('a provider with no cap at all defaults to max_tokens', () => {
      const out = reconcileOutputCaps({ temperature: 0.7 }, { max_tokens: 50 });
      expect(out.max_tokens).toBe(50);
      expect(out.max_completion_tokens).toBeUndefined();
    });

    test('a caller max_completion_tokens is translated for a legacy provider', () => {
      const out = reconcileOutputCaps({ max_tokens: 8000 }, { max_completion_tokens: 77 });
      expect(out.max_tokens).toBe(77);
      expect(out.max_completion_tokens).toBeUndefined();
    });
  });

  describe('edge cases', () => {
    test('no caps anywhere leaves both absent', () => {
      const out = reconcileOutputCaps({ temperature: 0.5 }, { top_p: 0.9 });
      expect(out.max_tokens).toBeUndefined();
      expect(out.max_completion_tokens).toBeUndefined();
      expect(out.temperature).toBe(0.5);
    });

    test('non-positive and non-finite caller caps fall back to the provider default', () => {
      for (const bad of [0, -5, NaN, Infinity]) {
        const out = reconcileOutputCaps(CEREBRAS_LIKE, { max_tokens: bad });
        expect(out.max_completion_tokens).toBe(40960);
        expect(out.max_tokens).toBeUndefined();
      }
    });

    test('a caller cap that is not a number is ignored', () => {
      const out = reconcileOutputCaps(CEREBRAS_LIKE, { max_tokens: '100' });
      expect(out.max_completion_tokens).toBe(40960);
    });

    test('when the caller sends both, the current parameter wins', () => {
      const out = reconcileOutputCaps({ temperature: 1 }, {
        max_tokens: 10,
        max_completion_tokens: 99,
      });
      expect(out.max_tokens).toBe(99);
      expect(out.max_completion_tokens).toBeUndefined();
    });

    test('does not mutate its inputs', () => {
      const extra = { max_completion_tokens: 40960 };
      const opts = { max_tokens: 30 };
      reconcileOutputCaps(extra, opts);
      expect(extra.max_completion_tokens).toBe(40960);
      expect(opts.max_tokens).toBe(30);
    });
  });
});

const CEREBRAS_LIKE = { max_completion_tokens: 40960 };
