import { describe, test, expect } from 'bun:test';
import { classifyUpstreamError } from './retry-classifier';

const PROVIDER = 'TestProvider (Key #1)';

describe('retry-classifier', () => {
  // Regression suite for the failover-killing bug: a stale gateway-owned model
  // id (e.g. an OpenRouter default whose `:free` variant was retired) made every
  // request that touched that provider first return 400 to the client instead of
  // rotating — `auto` included.
  describe('404/410 ownership', () => {
    test('gateway-owned 404 -> retryable (rotate, do not blame the client)', () => {
      const decision = classifyUpstreamError({
        status: 404,
        bodyText:
          '{"error":{"message":"This model is unavailable for free. The paid version is available now - use this slug instead: openai/gpt-oss-120b"}}',
        providerName: 'OpenRouter (Key #1)',
        modelOwnedByGateway: true,
      });
      expect(decision.kind).toBe('retryable');
    });

    test('gateway-owned 410 -> retryable (provider retired our default)', () => {
      const decision = classifyUpstreamError({
        status: 410,
        providerName: 'Cloudflare (Key #3)',
        modelOwnedByGateway: true,
      });
      expect(decision.kind).toBe('retryable');
    });

    test('client-supplied 404 -> failFast 400 (do not burn the pool)', () => {
      const decision = classifyUpstreamError({
        status: 404,
        bodyText: '{"error":{"message":"model does not exist"}}',
        providerName: 'OpenRouter (Key #1)',
        modelOwnedByGateway: false,
      });
      expect(decision.kind).toBe('failFast');
      if (decision.kind !== 'failFast') return;
      expect(decision.httpStatus).toBe(400);
      expect(decision.errorCode).toBe('INVALID_REQUEST');
      expect(decision.surfaceMessage).toBe('model does not exist');
    });

    test('client-supplied 410 -> failFast 400', () => {
      const decision = classifyUpstreamError({
        status: 410,
        providerName: 'Cloudflare (Key #1)',
        modelOwnedByGateway: false,
      });
      expect(decision.kind).toBe('failFast');
    });

    test('omitting the flag keeps the conservative failFast default', () => {
      const decision = classifyUpstreamError({ status: 404, providerName: PROVIDER });
      expect(decision.kind).toBe('failFast');
    });
  });

  describe('empty completions', () => {
    test('zero content chunks -> retryable, never success', () => {
      // Measured: cerebras zai-glm-4.7 with max_tokens:20 returns 200 + [DONE]
      // and no content at all, because reasoning ate the budget.
      const decision = classifyUpstreamError({
        status: 200,
        providerName: 'Cerebras (Key #1)',
        errorKind: 'empty-completion',
      });
      expect(decision.kind).toBe('retryable');
      if (decision.kind !== 'retryable') return;
      expect(decision.reason).toContain('no content');
    });
  });

  describe('failFast: client-side errors', () => {
    test('400 -> failFast INVALID_REQUEST status 400', () => {
      const decision = classifyUpstreamError({
        status: 400,
        bodyText: '{"error":{"message":"messages must be array"}}',
        providerName: PROVIDER,
      });
      expect(decision.kind).toBe('failFast');
      if (decision.kind !== 'failFast') return;
      expect(decision.httpStatus).toBe(400);
      expect(decision.errorCode).toBe('INVALID_REQUEST');
      expect(decision.surfaceMessage).toBe('messages must be array');
    });

    test('422 -> failFast INVALID_REQUEST mapped to status 400', () => {
      const decision = classifyUpstreamError({
        status: 422,
        bodyText: '{"error":{"message":"unprocessable"}}',
        providerName: PROVIDER,
      });
      expect(decision.kind).toBe('failFast');
      if (decision.kind !== 'failFast') return;
      expect(decision.httpStatus).toBe(400);
      expect(decision.errorCode).toBe('INVALID_REQUEST');
    });

    test('413 -> failFast INVALID_REQUEST status preserved as 413', () => {
      const decision = classifyUpstreamError({
        status: 413,
        bodyText: '{"error":{"message":"payload too large"}}',
        providerName: PROVIDER,
      });
      expect(decision.kind).toBe('failFast');
      if (decision.kind !== 'failFast') return;
      expect(decision.httpStatus).toBe(413);
      expect(decision.errorCode).toBe('INVALID_REQUEST');
      expect(decision.surfaceMessage).toBe('payload too large');
    });

    test('404 -> failFast INVALID_REQUEST status 400', () => {
      const decision = classifyUpstreamError({
        status: 404,
        bodyText: '{"error":{"message":"model not found"}}',
        providerName: PROVIDER,
      });
      expect(decision.kind).toBe('failFast');
      if (decision.kind !== 'failFast') return;
      expect(decision.httpStatus).toBe(400);
      expect(decision.errorCode).toBe('INVALID_REQUEST');
    });
  });

  describe('failFast: upstream auth errors', () => {
    test('401 -> failFast UPSTREAM_ERROR status 502 with generic message', () => {
      const sensitiveBody = '{"error":{"message":"Invalid API key sk-bigwise-leaked-1234"}}';
      const decision = classifyUpstreamError({
        status: 401,
        bodyText: sensitiveBody,
        providerName: PROVIDER,
      });
      expect(decision.kind).toBe('failFast');
      if (decision.kind !== 'failFast') return;
      expect(decision.httpStatus).toBe(502);
      expect(decision.errorCode).toBe('UPSTREAM_ERROR');
      expect(decision.surfaceMessage).toBe('Upstream provider authentication failed');
      expect(decision.surfaceMessage).not.toContain('sk-bigwise-leaked-1234');
      expect(decision.surfaceMessage).not.toContain('Invalid API key');
    });

    test('403 -> failFast UPSTREAM_ERROR status 502 with generic message', () => {
      const decision = classifyUpstreamError({
        status: 403,
        bodyText: 'Forbidden: token sk-secret-abc',
        providerName: PROVIDER,
      });
      expect(decision.kind).toBe('failFast');
      if (decision.kind !== 'failFast') return;
      expect(decision.httpStatus).toBe(502);
      expect(decision.errorCode).toBe('UPSTREAM_ERROR');
      expect(decision.surfaceMessage).toBe('Upstream provider authentication failed');
      expect(decision.surfaceMessage).not.toContain('sk-secret-abc');
    });
  });

  describe('retryable: transient HTTP errors', () => {
    test('408 request timeout -> retryable', () => {
      const decision = classifyUpstreamError({ status: 408, providerName: PROVIDER });
      expect(decision.kind).toBe('retryable');
    });

    test('429 rate limit -> retryable', () => {
      const decision = classifyUpstreamError({ status: 429, providerName: PROVIDER });
      expect(decision.kind).toBe('retryable');
    });

    test('5xx (500, 502, 503, 504) -> retryable', () => {
      for (const status of [500, 502, 503, 504]) {
        const decision = classifyUpstreamError({ status, providerName: PROVIDER });
        expect(decision.kind).toBe('retryable');
      }
    });
  });

  describe('retryable: non-HTTP errors', () => {
    test('network error -> retryable', () => {
      const decision = classifyUpstreamError({
        status: 0,
        providerName: PROVIDER,
        errorKind: 'network',
      });
      expect(decision.kind).toBe('retryable');
    });

    test('timeout -> retryable', () => {
      const decision = classifyUpstreamError({
        status: 0,
        providerName: PROVIDER,
        errorKind: 'timeout',
      });
      expect(decision.kind).toBe('retryable');
    });

    test('first-token-timeout -> retryable', () => {
      const decision = classifyUpstreamError({
        status: 0,
        providerName: PROVIDER,
        errorKind: 'first-token-timeout',
      });
      expect(decision.kind).toBe('retryable');
      if (decision.kind !== 'retryable') return;
      expect(decision.reason).toContain('first-token');
    });
  });

  describe('body extraction (surfaceMessage)', () => {
    test('valid JSON {error:{message:...}} -> message extracted', () => {
      const decision = classifyUpstreamError({
        status: 400,
        bodyText: '{"error":{"message":"bad model"}}',
        providerName: PROVIDER,
      });
      if (decision.kind !== 'failFast') throw new Error('expected failFast');
      expect(decision.surfaceMessage).toBe('bad model');
    });

    test('invalid JSON -> generic fallback', () => {
      const decision = classifyUpstreamError({
        status: 400,
        bodyText: '<html>Bad Request</html>',
        providerName: PROVIDER,
      });
      if (decision.kind !== 'failFast') throw new Error('expected failFast');
      expect(decision.surfaceMessage).toBe('Provider rejected request');
    });

    test('empty body -> generic fallback', () => {
      const decision = classifyUpstreamError({
        status: 400,
        bodyText: '',
        providerName: PROVIDER,
      });
      if (decision.kind !== 'failFast') throw new Error('expected failFast');
      expect(decision.surfaceMessage).toBe('Provider rejected request');
    });

    test('undefined body -> generic fallback', () => {
      const decision = classifyUpstreamError({
        status: 400,
        providerName: PROVIDER,
      });
      if (decision.kind !== 'failFast') throw new Error('expected failFast');
      expect(decision.surfaceMessage).toBe('Provider rejected request');
    });

    test('JSON with top-level message field -> extracted', () => {
      const decision = classifyUpstreamError({
        status: 400,
        bodyText: '{"message":"top level msg"}',
        providerName: PROVIDER,
      });
      if (decision.kind !== 'failFast') throw new Error('expected failFast');
      expect(decision.surfaceMessage).toBe('top level msg');
    });

    test('JSON with error as string -> extracted', () => {
      const decision = classifyUpstreamError({
        status: 400,
        bodyText: '{"error":"plain error string"}',
        providerName: PROVIDER,
      });
      if (decision.kind !== 'failFast') throw new Error('expected failFast');
      expect(decision.surfaceMessage).toBe('plain error string');
    });
  });
});
