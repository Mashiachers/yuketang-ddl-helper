import type { ResourceEndpointDiagnostic, ResourceErrorCode } from '../../types';
import { sleepWithAbort } from '../queue/rateLimitedQueue';
import type { ResourceEndpointCandidate } from './endpoints';
import { sanitizeDiagnosticNote } from './sanitize';

const AUTH_BUSINESS_CODES = new Set<string>(['401', '403', '50000', '401002', '10005']);
const NOT_FOUND_BUSINESS_CODES = new Set<string>(['404', '80019', '20007', '20009']);

export type FetchJsonResult =
  | {
      ok: true;
      data: unknown;
      status: number;
      outcome: 'ok';
      durationMs: number;
      attempts: number;
      note?: string;
    }
  | {
      ok: false;
      data?: undefined;
      status?: number;
      outcome: ResourceErrorCode;
      durationMs: number;
      attempts: number;
      note?: string;
    };

export interface FetchWithRetryOptions {
  headers: HeadersInit;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
  timeoutMs: number;
  maxRetries: number;
  retryBaseDelayMs: number;
}

export function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function inspectBusinessStatus(data: unknown): { outcome: 'ok' | ResourceErrorCode; note?: string } {
  const obj = asRecord(data);
  if (!obj) {
    return Array.isArray(data) ? { outcome: 'ok' } : { outcome: 'invalid-response', note: 'non-object-json' };
  }

  // Family 1: { success: boolean, error_code?: ... }
  if (typeof obj.success === 'boolean') {
    if (obj.success) return { outcome: 'ok' };
    const code = String(obj.error_code ?? obj.sub_code ?? obj.code ?? '');
    if (AUTH_BUSINESS_CODES.has(code)) return { outcome: 'unauthorized', note: `business-code-${code}` };
    if (NOT_FOUND_BUSINESS_CODES.has(code)) return { outcome: 'not-found', note: `business-code-${code}` };
    return { outcome: 'invalid-response', note: code ? 'business-code-unrecognized' : 'success-false' };
  }

  // Family 2: { errcode: number | string }
  if (obj.errcode !== undefined && obj.errcode !== null) {
    const code = String(obj.errcode);
    if (code === '0') return { outcome: 'ok' };
    if (AUTH_BUSINESS_CODES.has(code)) return { outcome: 'unauthorized', note: `errcode-${code}` };
    if (NOT_FOUND_BUSINESS_CODES.has(code)) return { outcome: 'not-found', note: `errcode-${code}` };
    return { outcome: 'invalid-response', note: 'errcode-unrecognized' };
  }

  // Family 3: { code: number | string }
  if (obj.code !== undefined && obj.code !== null) {
    const code = String(obj.code);
    if (code === '0' || code === '200') return { outcome: 'ok' };
    if (AUTH_BUSINESS_CODES.has(code)) return { outcome: 'unauthorized', note: `code-${code}` };
    if (NOT_FOUND_BUSINESS_CODES.has(code)) return { outcome: 'not-found', note: `code-${code}` };
    return { outcome: 'invalid-response', note: 'code-unrecognized' };
  }

  return { outcome: 'ok' };
}

/**
 * Fetches a same-origin JSON endpoint with per-attempt timeout, AbortSignal cancellation,
 * and bounded retries on transient failures ONLY (network errors, timeouts, 429, 5xx).
 * Never retries 401/403/404, non-JSON responses, or cancellations.
 */
export async function fetchWithTimeoutAndRetry(
  url: URL,
  options: FetchWithRetryOptions,
): Promise<FetchJsonResult> {
  const { headers, fetchImpl, signal, timeoutMs, maxRetries, retryBaseDelayMs } = options;
  const started = performance.now();
  const boundedRetries = clampInt(maxRetries, 2, 0, 5);
  const boundedTimeout = clampInt(timeoutMs, 12_000, 100, 60_000);

  let lastResult: FetchJsonResult = {
    ok: false,
    outcome: 'network-error',
    durationMs: 0,
    attempts: 0,
  };

  for (let attempt = 0; attempt <= boundedRetries; attempt++) {
    if (signal?.aborted) {
      return {
        ok: false,
        outcome: 'cancelled',
        durationMs: Math.round(performance.now() - started),
        attempts: attempt,
      };
    }

    const attemptController = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => attemptController.abort();
    signal?.addEventListener('abort', onExternalAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      attemptController.abort();
    }, boundedTimeout);

    try {
      const response = await fetchImpl(url, {
        credentials: 'include',
        mode: 'same-origin',
        redirect: 'manual',
        headers,
        signal: attemptController.signal,
      });

      const status = response.status;
      if (status === 401 || status === 403 || response.type === 'opaqueredirect') {
        return {
          ok: false,
          status,
          outcome: 'unauthorized',
          durationMs: Math.round(performance.now() - started),
          attempts: attempt + 1,
        };
      }
      if (status === 404) {
        return {
          ok: false,
          status,
          outcome: 'not-found',
          durationMs: Math.round(performance.now() - started),
          attempts: attempt + 1,
        };
      }
      if (!response.ok) {
        const retryable = status >= 500 || status === 429;
        lastResult = {
          ok: false,
          status,
          outcome: 'http-error',
          durationMs: Math.round(performance.now() - started),
          attempts: attempt + 1,
          note: `http-${status}`,
        };
        if (!retryable || attempt === boundedRetries) return lastResult;
      } else {
        const text = await response.text();
        if (!text.trim()) {
          return {
            ok: false,
            status,
            outcome: 'invalid-response',
            durationMs: Math.round(performance.now() - started),
            attempts: attempt + 1,
            note: 'empty-body',
          };
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          const looksLikeHtmlLogin = /<!doctype\s+html|<html\b/i.test(text) && /login|signin|登录/i.test(text);
          return {
            ok: false,
            status,
            outcome: looksLikeHtmlLogin ? 'unauthorized' : 'invalid-response',
            durationMs: Math.round(performance.now() - started),
            attempts: attempt + 1,
            note: looksLikeHtmlLogin ? 'html-login-page' : 'non-json-response',
          };
        }

        const biz = inspectBusinessStatus(parsed);
        if (biz.outcome !== 'ok') {
          return {
            ok: false,
            status,
            outcome: biz.outcome,
            durationMs: Math.round(performance.now() - started),
            attempts: attempt + 1,
            note: biz.note,
          };
        }

        return {
          ok: true,
          data: parsed,
          status,
          outcome: 'ok',
          durationMs: Math.round(performance.now() - started),
          attempts: attempt + 1,
        };
      }
    } catch {
      if (signal?.aborted) {
        return {
          ok: false,
          outcome: 'cancelled',
          durationMs: Math.round(performance.now() - started),
          attempts: attempt + 1,
        };
      }
      lastResult = {
        ok: false,
        outcome: timedOut ? 'timeout' : 'network-error',
        durationMs: Math.round(performance.now() - started),
        attempts: attempt + 1,
      };
      if (attempt === boundedRetries) return lastResult;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }

    const backoffMs = Math.min(3000, Math.max(0, retryBaseDelayMs) * 2 ** attempt);
    try {
      await sleepWithAbort(backoffMs, signal);
    } catch {
      return {
        ok: false,
        outcome: 'cancelled',
        durationMs: Math.round(performance.now() - started),
        attempts: attempt + 1,
      };
    }
  }

  return lastResult;
}

export function recordDiagnostic(
  diagnostics: ResourceEndpointDiagnostic[],
  candidate: ResourceEndpointCandidate,
  res: FetchJsonResult,
  itemCount?: number,
  extraNote?: string,
): void {
  const combinedNote = [res.note, extraNote].filter(Boolean).join('; ');
  diagnostics.push({
    endpoint: candidate.label,
    scope: candidate.scope,
    outcome: res.outcome,
    experimental: candidate.experimental,
    status: res.status,
    itemCount,
    durationMs: res.durationMs,
    note: sanitizeDiagnosticNote(combinedNote || undefined),
  });
}
