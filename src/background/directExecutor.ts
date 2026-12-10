import { createYuketangClient, YuketangApiError } from '../core/api/client';
import { isAllowedSlideCdnOrigin, isYuketangHost, parseSafeHttpsUrl } from '../core/platform/detector';
import { discoverCourseResources } from '../core/resources/adapter';
import type { CourseInfo, PlatformInfo } from '../types';
import {
  BRIDGE_MAX_MATERIAL_BYTES,
  type BridgeErrorCode,
  type BridgeTabClientMessage,
  type BridgeTabServerMessage,
} from '../types/bridge';

export interface DirectExecutorDeps {
  getCsrfToken?: (origin: string) => Promise<string>;
  createClient?: (platform: PlatformInfo, options: { cookie: string; fetchImpl: typeof fetch }) => {
    listCourses(signal?: AbortSignal): Promise<CourseInfo[]>;
  };
  discoverResources?: typeof discoverCourseResources;
  fetchImpl?: typeof fetch;
}

function apiErrorCode(error: unknown): BridgeErrorCode {
  if (error instanceof YuketangApiError) {
    switch (error.outcome) {
      case 'unauthorized':
      case 'http-error':
      case 'invalid-response':
        return error.outcome;
    }
  }
  return 'network-error';
}

function discoveryErrorCode(error: string): BridgeErrorCode {
  switch (error) {
    case 'unauthorized':
    case 'not-found':
    case 'http-error':
    case 'network-error':
    case 'invalid-response':
      return error;
    default:
      return 'network-error';
  }
}

function isLoginUrl(url: URL): boolean {
  return isYuketangHost(url.hostname) &&
    (/(?:^|\/)(?:login|log-in|sign-?in|sso)(?:[/.]|$)/i.test(url.pathname) ||
      /^#\/(?:login|sign-?in)(?:[/?]|$)/i.test(url.hash));
}

function materialResponseError(response: Response, origin: string): BridgeErrorCode | undefined {
  if (response.url) {
    const finalUrl = parseSafeHttpsUrl(response.url);
    if (!finalUrl) return 'invalid-response';
    if (isLoginUrl(finalUrl)) return 'unauthorized';
    if (finalUrl.origin !== origin && !isAllowedSlideCdnOrigin(finalUrl.origin)) return 'invalid-response';
  }
  if (response.status === 401 || response.status === 403) return 'unauthorized';
  if (response.status === 404 || response.status === 410) return 'not-found';
  if (!response.ok) return 'http-error';
  if (Number(response.headers.get('Content-Length')) > BRIDGE_MAX_MATERIAL_BYTES) return 'size-limit-exceeded';
}

async function readMaterialBody(response: Response): Promise<Uint8Array | undefined> {
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    return buffer.byteLength <= BRIDGE_MAX_MATERIAL_BYTES ? new Uint8Array(buffer) : undefined;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > BRIDGE_MAX_MATERIAL_BYTES) {
        await reader.cancel().catch(() => {});
        return;
      }
      if (value.byteLength) chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 1) return chunks[0];
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

const nativeToBase64 = (Uint8Array.prototype as Uint8Array & { toBase64?: () => string }).toBase64;

function encodeBase64(bytes: Uint8Array): string {
  if (typeof nativeToBase64 === 'function') return nativeToBase64.call(bytes);
  const chunkSize = 0x6000;
  const parts: string[] = [];
  for (let start = 0; start < bytes.length; start += chunkSize) {
    const slice = bytes.subarray(start, Math.min(start + chunkSize, bytes.length));
    parts.push(btoa(String.fromCharCode.apply(null, slice as unknown as number[])));
  }
  return parts.join('');
}

async function readCsrfCookie(origin: string): Promise<string> {
  try {
    const cookie = await globalThis.chrome?.cookies?.get({ url: origin + '/', name: 'csrftoken' });
    const value = cookie?.value?.trim();
    return value && /^[\x21-\x7e]+$/.test(value) ? `csrftoken=${value}` : '';
  } catch {
    return '';
  }
}

/**
 * Service Worker origin is `chrome-extension://<id>`, so `mode: 'same-origin'` fails.
 * Strip `same-origin` while preserving `credentials: 'include'` and restricting targets
 * strictly to the requested Yuketang HTTPS origin (or approved slide CDN).
 */
export function createBackgroundFetch(origin: string, fetchImpl: typeof fetch): typeof fetch {
  return (input, init) => {
    const rawUrl = input instanceof Request ? input.url : String(input);
    const parsed = parseSafeHttpsUrl(rawUrl);
    if (!parsed || (parsed.origin !== origin && !isAllowedSlideCdnOrigin(parsed.origin))) {
      return Promise.resolve(new Response(null, { status: 400 }));
    }
    const nextInit: RequestInit = {
      ...init,
      credentials: 'include',
      mode: init?.mode === 'same-origin' ? 'cors' : init?.mode,
    };
    return fetchImpl(parsed.href, nextInit);
  };
}

export function createBackgroundDirectExecutor(deps: DirectExecutorDeps = {}) {
  const getCsrfToken = deps.getCsrfToken ?? readCsrfCookie;
  const createClient = deps.createClient ?? createYuketangClient;
  const discoverResources = deps.discoverResources ?? discoverCourseResources;
  const rawFetch = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);

  return async function executeDirect(
    platform: PlatformInfo,
    request: BridgeTabServerMessage,
    signal: AbortSignal,
  ): Promise<BridgeTabClientMessage> {
    const { id, action } = request;
    const bgFetch = createBackgroundFetch(platform.origin, rawFetch);

    if (action === 'list_courses') {
      const response = { type: 'TAB_RESPONSE', id, action: 'list_courses' } as const;
      try {
        const cookie = await getCsrfToken(platform.origin);
        const courses = await createClient(platform, { cookie, fetchImpl: bgFetch }).listCourses(signal);
        return { ...response, ok: true, origin: platform.origin, sourcePlatform: platform.label, courses };
      } catch (error) {
        return { ...response, ok: false, errorCode: apiErrorCode(error) };
      }
    }

    if (action === 'discover_resources') {
      const response = { type: 'TAB_RESPONSE', id, action: 'discover_resources' } as const;
      try {
        const cookie = await getCsrfToken(platform.origin);
        const result = await discoverResources(platform, {
          cookie,
          courseIds: request.courseIds,
          fetchImpl: bgFetch,
          signal,
        });
        if (result.error) return { ...response, ok: false, errorCode: discoveryErrorCode(result.error) };
        return {
          ...response,
          ok: true,
          discovery: {
            origin: platform.origin,
            sourcePlatform: platform.label,
            syncedAt: result.syncedAt,
            courses: result.courses,
            materials: result.materials,
            assignments: result.assignments,
            exams: result.exams,
            announcements: result.announcements,
            failedCourses: result.failedCourses,
          },
        };
      } catch (error) {
        return { ...response, ok: false, errorCode: apiErrorCode(error) };
      }
    }

    const reply = { type: 'TAB_RESPONSE', id, action: 'fetch_material_bytes' } as const;
    const fail = (errorCode: BridgeErrorCode) => ({ ...reply, ok: false as const, errorCode });
    const parsedUrl = parseSafeHttpsUrl(request.url);
    if (!parsedUrl || parsedUrl.origin !== platform.origin) return fail('invalid-response');

    try {
      const response = await bgFetch(parsedUrl.href, {
        method: 'GET',
        credentials: 'include',
        redirect: 'follow',
        referrerPolicy: 'no-referrer',
        signal,
      });
      const mimeType = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase()
        || 'application/octet-stream';
      const error = materialResponseError(response, platform.origin)
        ?? (mimeType === 'text/html' || mimeType === 'application/xhtml+xml' ? 'invalid-response' : undefined);
      if (error) {
        await response.body?.cancel().catch(() => {});
        return fail(error);
      }
      const bytes = await readMaterialBody(response);
      if (!bytes) return fail('size-limit-exceeded');
      if (!bytes.length) return fail('invalid-response');
      return { ...reply, ok: true, status: 200, mimeType, bytesBase64: encodeBase64(bytes) };
    } catch {
      return fail('network-error');
    }
  };
}
