import { createYuketangClient, YuketangApiError } from '../core/api/client';
import { detectPlatform } from '../core/platform/detector';
import type { CourseInfo, PlatformInfo } from '../types';
import { BRIDGE_TAB_PORT_NAME, type BridgeErrorCode, type BridgeTabClientMessage } from '../types/bridge';

interface BridgeTabDeps {
  getOrigin: () => string;
  getCookie: () => string;
  connect: (info: { name: string }) => chrome.runtime.Port;
  isRuntimeAvailable: () => boolean;
  createClient: (platform: PlatformInfo, options: { cookie: string }) => {
    listCourses(signal?: AbortSignal): Promise<CourseInfo[]>;
  };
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

export function startBridgeTabClient(deps: Partial<BridgeTabDeps> = {}) {
  const getOrigin = deps.getOrigin ?? (() => location.origin);
  const getCookie = deps.getCookie ?? (() => document.cookie);
  const openPort = deps.connect ?? (info => chrome.runtime.connect(info));
  const isRuntimeAvailable = deps.isRuntimeAvailable ?? (() => Boolean(globalThis.chrome?.runtime?.id));
  const createClient = deps.createClient ?? createYuketangClient;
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
        port.disconnect();
      }
    }

    const origin = platform.origin;
    port.onDisconnect.addListener(onDisconnect);
    port.onMessage.addListener((input: unknown) => {
      if (controller.signal.aborted || !input || typeof input !== 'object') return;
      const message = input as Record<string, unknown>;
      if (message.type !== 'TAB_REQUEST' || typeof message.id !== 'string' || !message.id) return;
      void readCourses(message.id, message.action, origin, controller.signal).then(post);
    });
    post({ type: 'TAB_HELLO', origin });
  }

  connect();
  return {
    stop() {
      stopped = true;
      if (reconnectTimer !== undefined) clearTimer(reconnectTimer);
      closePort?.();
      closePort = undefined;
    },
  };
}
