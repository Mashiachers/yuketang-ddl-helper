import { createYuketangClient, YuketangApiError } from '../core/api/client';
import { detectPlatform, isAllowedSlideCdnOrigin, isYuketangHost, parseSafeHttpsUrl } from '../core/platform/detector';
import { discoverCourseResources } from '../core/resources/adapter';
import type { CourseInfo, PlatformInfo } from '../types';
import {
  BRIDGE_MAX_MATERIAL_BYTES,
  BRIDGE_TAB_PORT_NAME,
  type BridgeErrorCode,
  type BridgeTabClientMessage,
} from '../types/bridge';

interface BridgeTabDeps {
  getOrigin: () => string;
  getCookie: () => string;
  connect: (info: { name: string }) => chrome.runtime.Port;
  isRuntimeAvailable: () => boolean;
  createClient: (platform: PlatformInfo, options: { cookie: string }) => {
    listCourses(signal?: AbortSignal): Promise<CourseInfo[]>;
  };
  discoverResources: typeof discoverCourseResources;
  fetchImpl: typeof fetch;
  setTimeout: typeof globalThis.setTimeout;
  clearTimeout: typeof globalThis.clearTimeout;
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

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

type Uint8ArrayWithBase64 = Uint8Array & { toBase64?: () => string };

function encodeBase64(bytes: Uint8Array): string {
  const nativeToBase64 = (bytes as Uint8ArrayWithBase64).toBase64;
  if (typeof nativeToBase64 === 'function') return nativeToBase64.call(bytes);
  // Align chunks on groups of three to keep padding at the end only.
  const chunkSize = 0x6000;
  if (bytes.length <= chunkSize) {
    return btoa(String.fromCharCode.apply(null, bytes as unknown as number[]));
  }
  const parts: string[] = [];
  for (let start = 0; start < bytes.length; start += chunkSize) {
    const chunk = bytes.subarray(start, Math.min(start + chunkSize, bytes.length));
    parts.push(btoa(String.fromCharCode.apply(null, chunk as unknown as number[])));
  }
  return parts.join('');
}

export function startBridgeTabClient(deps: Partial<BridgeTabDeps> = {}) {
  const getOrigin = deps.getOrigin ?? (() => location.origin);
  const getCookie = deps.getCookie ?? (() => document.cookie);
  const openPort = deps.connect ?? (info => chrome.runtime.connect(info));
  const isRuntimeAvailable = deps.isRuntimeAvailable ?? (() => Boolean(globalThis.chrome?.runtime?.id));
  const createClient = deps.createClient ?? createYuketangClient;
  const discoverResources = deps.discoverResources ?? discoverCourseResources;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const setTimer = deps.setTimeout ?? globalThis.setTimeout.bind(globalThis);
  const clearTimer = deps.clearTimeout ?? globalThis.clearTimeout.bind(globalThis);

  let stopped = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let closePort: (() => void) | undefined;

  function scheduleReconnect() {
    if (stopped || reconnectTimer !== undefined || !isRuntimeAvailable()) return;
    reconnectTimer = setTimer(() => {
      reconnectTimer = undefined;
      connect();
    }, 2000);
  }

  async function readCourses(id: string, action: unknown, origin: string, signal: AbortSignal): Promise<BridgeTabClientMessage> {
    const response = { type: 'TAB_RESPONSE', id, action: 'list_courses' } as const;
    if (action !== 'list_courses') return { ...response, ok: false, errorCode: 'bridge-unsupported-action' };

    try {
      const cookie = getCookie();
      const platform = detectPlatform(getOrigin(), cookie);
      if (!platform || platform.origin !== origin) return { ...response, ok: false, errorCode: 'unauthorized' };
      const courses = await createClient(platform, { cookie }).listCourses(signal);
      return { ...response, ok: true, origin: platform.origin, sourcePlatform: platform.label, courses };
    } catch (error) {
      return { ...response, ok: false, errorCode: apiErrorCode(error) };
    }
  }

  async function readDiscovery(
    id: string, courseIds: unknown, origin: string, signal: AbortSignal,
  ): Promise<BridgeTabClientMessage> {
    const response = { type: 'TAB_RESPONSE', id, action: 'discover_resources' } as const;
    try {
      const cookie = getCookie();
      const platform = detectPlatform(getOrigin(), cookie);
      if (!platform || platform.origin !== origin) return { ...response, ok: false, errorCode: 'unauthorized' };
      if (courseIds !== undefined && (!Array.isArray(courseIds) || !courseIds.every(id => typeof id === 'string'))) {
        return { ...response, ok: false, errorCode: 'invalid-response' };
      }
      const result = await discoverResources(platform, { cookie, courseIds, signal });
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

  async function readMaterial(
    id: string, url: unknown, origin: string, signal: AbortSignal,
  ): Promise<BridgeTabClientMessage> {
    const reply = { type: 'TAB_RESPONSE', id, action: 'fetch_material_bytes' } as const;
    const fail = (errorCode: BridgeErrorCode) => ({ ...reply, ok: false as const, errorCode });
    const parsedUrl = parseSafeHttpsUrl(url);
    if (typeof url !== 'string' || parsedUrl?.origin !== origin || getOrigin() !== origin) {
      return fail('invalid-response');
    }

    try {
      const response = await fetchImpl(url, {
        method: 'GET', credentials: 'same-origin', redirect: 'follow', referrerPolicy: 'no-referrer', signal,
      });
      const mimeType = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase()
        || 'application/octet-stream';
      const error = materialResponseError(response, origin)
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
  }

  function connect() {
    if (stopped || !isRuntimeAvailable()) return;
    const platform = detectPlatform(getOrigin(), getCookie());
    if (!platform) return;

    let port: chrome.runtime.Port;
    try {
      port = openPort({ name: BRIDGE_TAB_PORT_NAME });
    } catch {
      scheduleReconnect();
      return;
    }
    const controller = new AbortController();

    function onDisconnect() {
      // Read lastError in the event callback to acknowledge a worker shutdown.
      void globalThis.chrome?.runtime?.lastError;
      if (controller.signal.aborted) return;
      controller.abort();
      closePort = undefined;
      scheduleReconnect();
    }

    closePort = () => {
      controller.abort();
      port.disconnect();
    };

    function post(message: BridgeTabClientMessage) {
      if (controller.signal.aborted) return;
      try {
        port.postMessage(message);
      } catch {
        onDisconnect();
        try { port.disconnect(); } catch { /* ignore already-closed port */ }
      }
    }

    const origin = platform.origin;
    port.onDisconnect.addListener(onDisconnect);
    port.onMessage.addListener((input: unknown) => {
      if (controller.signal.aborted || !input || typeof input !== 'object') return;
      const message = input as Record<string, unknown>;
      if (message.type !== 'TAB_REQUEST' || typeof message.id !== 'string' || !message.id) return;
      const { action, id } = message;
      const { signal } = controller;
      if (action === 'discover_resources') {
        void readDiscovery(id, message.courseIds, origin, signal).then(post);
      } else if (action === 'fetch_material_bytes') {
        void readMaterial(id, message.url, origin, signal).then(post);
      } else {
        void readCourses(id, action, origin, signal).then(post);
      }
    });
    post({ type: 'TAB_HELLO', origin });
  }

  connect();
  return {
    stop() {
      stopped = true;
      if (reconnectTimer !== undefined) {
        clearTimer(reconnectTimer);
        reconnectTimer = undefined;
      }
      closePort?.();
      closePort = undefined;
    },
  };
}
