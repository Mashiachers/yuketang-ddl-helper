import type { CourseInfo, PlatformInfo } from '../types';
import { detectPlatform } from '../core/platform/detector';
import { sanitizeResourceUrl } from '../core/resources/adapter';
import { redactCredentialText } from '../core/resources/naming';
import {
  BRIDGE_AUTH_TIMEOUT_MS,
  BRIDGE_MAX_FRAME_BYTES,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_REQUEST_TIMEOUT_MS,
  BRIDGE_STORAGE_KEY,
  BRIDGE_WS_PATH,
  type BridgeClientMessage,
  type BridgeErrorCode,
  type BridgeTabServerMessage,
  type ExtensionBridgeConfig,
  type ExtensionBridgeStatus,
} from '../types/bridge';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const AUTH_FAILED_KEY = BRIDGE_STORAGE_KEY + ':auth-failed';
const RECONNECT_DELAYS = [2000, 5000, 10000, 20000];
const TAB_ERRORS = new Set<unknown>(['unauthorized', 'network-error', 'http-error', 'invalid-response']);

type Socket = Pick<WebSocket, 'addEventListener' | 'send' | 'close'>;

interface BridgeStorage {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string[]): Promise<void>;
}

interface BackgroundBridgeDeps {
  storage: BridgeStorage;
  createWebSocket: (url: string) => Socket;
  getExtensionVersion: () => string;
  setTimeout: typeof globalThis.setTimeout;
  clearTimeout: typeof globalThis.clearTimeout;
}

interface Connection {
  socket: Socket;
  opened: boolean;
  authenticated: boolean;
  authTimer: ReturnType<typeof setTimeout>;
}

interface PendingRequest {
  id: string;
  port: chrome.runtime.Port;
  platform: PlatformInfo;
  timer: ReturnType<typeof setTimeout>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function validPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1024 && port <= 65535;
}

export function parsePairingCode(input: string): { port: number; token: string } | null {
  const parts = typeof input === 'string' ? /^ykt1:(\d{4,5}):([A-Za-z0-9_-]{32,128})$/.exec(input.trim()) : null;
  if (!parts) return null;
  const port = Number(parts[1]);
  return validPort(port) ? { port, token: parts[2] } : null;
}

function readConfig(input: unknown): ExtensionBridgeConfig | undefined {
  const config = asRecord(input);
  if (config?.enabled !== true || !validPort(config.port) ||
    typeof config.token !== 'string' || !TOKEN_PATTERN.test(config.token)) return;
  return { enabled: true, port: config.port, token: config.token };
}

function safeCourseUrl(value: unknown, origin: string): string | undefined {
  const safeUrl = sanitizeResourceUrl(value, origin);
  if (!safeUrl) return;
  const url = new URL(safeUrl);
  // Course links can carry session or tracking parameters.
  url.search = '';
  url.hash = '';
  try {
    const path = decodeURIComponent(url.pathname);
    if (redactCredentialText(path) === path) return url.href;
  } catch {
    // Ignore malformed URL escapes.
  }
}

function projectCourse(value: unknown, origin: string): CourseInfo | undefined {
  const course = asRecord(value);
  if (typeof course?.id !== 'string' || !course.id || typeof course.name !== 'string' || !course.name) return;
  const field = (key: string) => {
    const value = course[key];
    return typeof value === 'string' ? redactCredentialText(value) : undefined;
  };
  return {
    id: redactCredentialText(course.id),
    name: redactCredentialText(course.name),
    classroomId: field('classroomId'),
    teacher: field('teacher'),
    term: field('term'),
    url: safeCourseUrl(course.url, origin),
  };
}

function failure(id: string, errorCode: BridgeErrorCode): BridgeClientMessage {
  return { type: 'response', id, ok: false, action: 'list_courses', errorCode };
}

export function createBackgroundBridge(deps: Partial<BackgroundBridgeDeps> = {}) {
  const storage = deps.storage ?? chrome.storage.local;
  const createWebSocket = deps.createWebSocket ?? (url => new WebSocket(url));
  const getExtensionVersion = deps.getExtensionVersion ?? (() => chrome.runtime.getManifest().version);
  const setTimer = deps.setTimeout ?? globalThis.setTimeout.bind(globalThis);
  const clearTimer = deps.clearTimeout ?? globalThis.clearTimeout.bind(globalThis);
  const encoder = new TextEncoder();

  let config: ExtensionBridgeConfig | undefined;
  let loaded = false;
  let storageQueue = Promise.resolve();
  let connection: Connection | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectStep = 0;
  let lastConnectedAt: string | undefined;
  let lastError: BridgeErrorCode | undefined;
  let nextTabRequestId = 0;
  const tabs = new Map<chrome.runtime.Port, PlatformInfo>();
  const pending = new Map<string, PendingRequest>();

  function withStorage<T>(operation: () => Promise<T>): Promise<T> {
    const result = storageQueue.then(operation);
    storageQueue = result.then(() => {}, () => {});
    return result;
  }

  async function loadConfig() {
    if (loaded) return;
    const stored = await storage.get([BRIDGE_STORAGE_KEY, AUTH_FAILED_KEY]);
    config = readConfig(stored[BRIDGE_STORAGE_KEY]);
    if (config && stored[AUTH_FAILED_KEY] === true) lastError = 'bridge-auth-failed';
    loaded = true;
  }

  function status(): ExtensionBridgeStatus {
    return {
      paired: Boolean(config),
      enabled: config?.enabled ?? false,
      connected: connection?.authenticated ?? false,
      port: config?.port,
      activeTabs: tabs.size,
      activeOrigins: [...new Set([...tabs.values()].map(tab => tab.origin))],
      lastConnectedAt,
      lastError,
    };
  }

  function send(current: Connection, message: BridgeClientMessage) {
    if (connection !== current || !current.opened) return;
    let frame = JSON.stringify(message);
    if (message.type === 'response' && message.ok &&
      (encoder.encode(frame).byteLength > BRIDGE_MAX_FRAME_BYTES || (config && frame.includes(config.token)))) {
      frame = JSON.stringify(failure(message.id, 'invalid-response'));
    }
    try {
      current.socket.send(frame);
    } catch {
      connectionLost(current);
    }
  }

  function takeRequest(tabRequestId: string) {
    const request = pending.get(tabRequestId);
    if (!request) return;
    pending.delete(tabRequestId);
    clearTimer(request.timer);
    return request;
  }

  function finishRequest(tabRequestId: string, errorCode: BridgeErrorCode) {
    const request = takeRequest(tabRequestId);
    if (!request || !connection) return;
    if (errorCode === 'yuketang-tab-not-open') lastError = errorCode;
    send(connection, failure(request.id, errorCode));
  }

  function closeConnection() {
    const current = connection;
    connection = undefined;
    for (const tabRequestId of pending.keys()) takeRequest(tabRequestId);
    if (!current) return;
    clearTimer(current.authTimer);
    current.socket.close();
  }

  function cancelReconnect() {
    if (reconnectTimer === undefined) return;
    clearTimer(reconnectTimer);
    reconnectTimer = undefined;
  }

  function scheduleReconnect() {
    if (!config?.enabled || lastError === 'bridge-auth-failed' || reconnectTimer !== undefined) return;
    const delay = RECONNECT_DELAYS[reconnectStep];
    reconnectStep = Math.min(reconnectStep + 1, RECONNECT_DELAYS.length - 1);
    reconnectTimer = setTimer(() => {
      reconnectTimer = undefined;
      connect();
    }, delay);
  }

  function connectionLost(current: Connection) {
    if (connection !== current) return;
    closeConnection();
    lastError = 'bridge-offline';
    scheduleReconnect();
  }

  function forwardRequest(current: Connection, message: Record<string, unknown>) {
    const { id, action, origin } = message;
    if (typeof id !== 'string' || !id) return;
    if (action !== 'list_courses') {
      send(current, failure(id, 'bridge-unsupported-action'));
      return;
    }
    const tab = [...tabs].reverse().find(([, platform]) => origin === undefined || platform.origin === origin);
    if (!tab) {
      lastError = 'yuketang-tab-not-open';
      send(current, failure(id, lastError));
      return;
    }
    const [port, platform] = tab;

    // A late response from an earlier socket must never satisfy a new request.
    const tabRequestId = String(++nextTabRequestId);
    const timer = setTimer(() => finishRequest(tabRequestId, 'bridge-timeout'), BRIDGE_REQUEST_TIMEOUT_MS);
    pending.set(tabRequestId, { id, port, platform, timer });
    const request: BridgeTabServerMessage = { type: 'TAB_REQUEST', id: tabRequestId, action };
    try {
      port.postMessage(request);
    } catch {
      unregisterTab(port);
    }
  }

  function onFrame(current: Connection, data: unknown, pairing: ExtensionBridgeConfig) {
    if (connection !== current || !current.opened || typeof data !== 'string' ||
      data.length > BRIDGE_MAX_FRAME_BYTES || encoder.encode(data).byteLength > BRIDGE_MAX_FRAME_BYTES) return;
    let message: Record<string, unknown> | undefined;
    try {
      message = asRecord(JSON.parse(data));
    } catch {
      return;
    }
    if (!message) return;

    if (message.type === 'auth_error') {
      lastError = 'bridge-auth-failed';
      closeConnection();
      // Keep the rejection across MV3 worker restarts until the user pairs again.
      void withStorage(async () => {
        if (config === pairing) await storage.set({ [AUTH_FAILED_KEY]: true });
      }).catch(() => {});
    } else if (message.type === 'auth_ok' && message.version === BRIDGE_PROTOCOL_VERSION && !current.authenticated) {
      clearTimer(current.authTimer);
      current.authenticated = true;
      lastConnectedAt = new Date().toISOString();
      lastError = undefined;
      reconnectStep = 0;
    } else if (message.type === 'ping' && typeof message.ts === 'number' && Number.isFinite(message.ts)) {
      send(current, { type: 'pong', ts: message.ts });
    } else if (message.type === 'request' && current.authenticated) {
      forwardRequest(current, message);
    }
  }

  function connect() {
    const pairing = config;
    if (!pairing?.enabled || connection || reconnectTimer !== undefined || lastError === 'bridge-auth-failed') return;
    let socket: Socket;
    try {
      socket = createWebSocket('ws://127.0.0.1:' + pairing.port + BRIDGE_WS_PATH);
    } catch {
      lastError = 'bridge-offline';
      scheduleReconnect();
      return;
    }
    const authTimer = setTimer(() => connectionLost(current), BRIDGE_AUTH_TIMEOUT_MS);
    const current: Connection = { socket, authTimer, opened: false, authenticated: false };
    connection = current;
    socket.addEventListener('open', () => {
      if (connection !== current) return;
      current.opened = true;
      send(current, {
        type: 'auth',
        version: BRIDGE_PROTOCOL_VERSION,
        token: pairing.token,
        extensionVersion: getExtensionVersion(),
      });
    });
    socket.addEventListener('message', event => onFrame(current, event.data, pairing));
    socket.addEventListener('close', () => connectionLost(current));
    socket.addEventListener('error', () => connectionLost(current));
  }

  async function ensureConnected() {
    try {
      await withStorage(loadConfig);
      connect();
    } catch {
      lastError = 'bridge-offline';
    }
  }

  function unregisterTab(port: chrome.runtime.Port) {
    tabs.delete(port);
    for (const [tabRequestId, request] of pending) {
      if (request.port === port) finishRequest(tabRequestId, 'yuketang-tab-not-open');
    }
  }

  function relayTabResponse(port: chrome.runtime.Port, message: Record<string, unknown>) {
    if (typeof message.id !== 'string' || message.action !== 'list_courses') return;
    const request = pending.get(message.id);
    if (request?.port !== port || !connection?.authenticated) return;
    takeRequest(message.id);
    const { id, platform } = request;
    let response = failure(id, 'invalid-response');
    if (message.ok === false && TAB_ERRORS.has(message.errorCode)) {
      response = failure(id, message.errorCode as BridgeErrorCode);
    } else if (message.ok === true && message.origin === platform.origin && Array.isArray(message.courses)) {
      const courses = message.courses.map(course => projectCourse(course, platform.origin));
      if (courses.every(course => course !== undefined)) {
        response = {
          type: 'response', id, ok: true, action: 'list_courses',
          origin: platform.origin, sourcePlatform: platform.label, courses,
        };
        if (lastError === 'yuketang-tab-not-open') lastError = undefined;
      }
    }
    send(connection, response);
  }

  function registerTabPort(port: chrome.runtime.Port) {
    const platform = detectPlatform(port.sender?.url ?? '');
    if (!platform) return;
    port.onMessage.addListener((input: unknown) => {
      const message = asRecord(input);
      if (message?.type === 'TAB_HELLO' && message.origin === platform.origin && !tabs.has(port)) {
        tabs.set(port, platform);
        if (lastError === 'yuketang-tab-not-open') lastError = undefined;
      } else if (message?.type === 'TAB_RESPONSE') {
        relayTabResponse(port, message);
      }
    });
    port.onDisconnect.addListener(() => unregisterTab(port));
    void ensureConnected();
  }

  function resetConnection() {
    cancelReconnect();
    for (const tabRequestId of pending.keys()) finishRequest(tabRequestId, 'bridge-offline');
    closeConnection();
    // Sending a final response may have discovered a closed socket.
    cancelReconnect();
    reconnectStep = 0;
    lastConnectedAt = undefined;
    lastError = undefined;
  }

  return {
    ensureConnected,
    registerTabPort,
    async pair(pairingCode: string) {
      const pairing = parsePairingCode(pairingCode);
      if (!pairing) throw new Error('invalid-pairing-code');
      return withStorage(async () => {
        const next: ExtensionBridgeConfig = { enabled: true, ...pairing };
        await storage.set({ [BRIDGE_STORAGE_KEY]: next, [AUTH_FAILED_KEY]: false });
        resetConnection();
        config = next;
        loaded = true;
        connect();
        return status();
      });
    },
    async disconnect() {
      return withStorage(async () => {
        await storage.remove([BRIDGE_STORAGE_KEY, AUTH_FAILED_KEY]);
        config = undefined;
        loaded = true;
        resetConnection();
        return status();
      });
    },
    async getStatus() {
      await ensureConnected();
      return status();
    },
  };
}
