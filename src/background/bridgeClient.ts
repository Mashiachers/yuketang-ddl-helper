import type { CourseInfo, PlatformInfo } from '../types';
import { detectPlatform, isAllowedSlideCdnOrigin, parseSafeHttpsUrl } from '../core/platform/detector';
import { sanitizeMetadata, sanitizeResourceUrl } from '../core/resources/adapter';
import { redactCredentialText } from '../core/resources/naming';
import {
  BRIDGE_AUTH_TIMEOUT_MS,
  BRIDGE_DISCOVERY_TIMEOUT_MS,
  BRIDGE_FETCH_TIMEOUT_MS,
  BRIDGE_MAX_FRAME_BYTES,
  BRIDGE_MAX_MATERIAL_BYTES,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_REQUEST_TIMEOUT_MS,
  BRIDGE_STORAGE_KEY,
  BRIDGE_WS_PATH,
  type BridgeAction,
  type BridgeClientMessage,
  type BridgeDiscoverResourcesResult,
  type BridgeErrorCode,
  type BridgeTabClientMessage,
  type BridgeTabServerMessage,
  type ExtensionBridgeConfig,
  type ExtensionBridgeStatus,
} from '../types/bridge';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const AUTH_FAILED_KEY = BRIDGE_STORAGE_KEY + ':auth-failed';
const RECONNECT_DELAYS = [2000, 5000, 10000, 20000];
const TAB_ERRORS = new Set<unknown>([
  'unauthorized', 'not-found', 'size-limit-exceeded', 'network-error', 'http-error', 'invalid-response',
]);
const REQUEST_TIMEOUTS: Record<BridgeAction, number> = {
  list_courses: BRIDGE_REQUEST_TIMEOUT_MS,
  discover_resources: BRIDGE_DISCOVERY_TIMEOUT_MS,
  fetch_material_bytes: BRIDGE_FETCH_TIMEOUT_MS,
};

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
  executeDirect?: (
    platform: PlatformInfo,
    request: BridgeTabServerMessage,
    signal: AbortSignal,
  ) => Promise<BridgeTabClientMessage>;
}

interface Connection {
  socket: Socket;
  opened: boolean;
  authenticated: boolean;
  authTimer: ReturnType<typeof setTimeout>;
}

interface PendingRequest {
  id: string;
  action: BridgeAction;
  port?: chrome.runtime.Port;
  controller?: AbortController;
  platform: PlatformInfo;
  timer: ReturnType<typeof setTimeout>;
}

interface TabEntry {
  platform: PlatformInfo;
  consecutiveFailures: number;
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

function safeCourseUrl(value: unknown, origin: string, redact = redactCredentialText): string | undefined {
  const safeUrl = sanitizeResourceUrl(value, origin);
  if (!safeUrl) return;
  const url = new URL(safeUrl);
  // Course links can carry session or tracking parameters.
  url.search = '';
  url.hash = '';
  try {
    const path = decodeURIComponent(url.pathname);
    if (redact(path) === path) return url.href;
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

function isCourseIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 200 && value.every(id =>
    typeof id === 'string' && id.trim().length > 0 && id.length <= 128 && !/\p{Cc}/u.test(id),
  );
}

function redactDiscoveryText(value: string): string {
  return redactCredentialText(value.replace(/\b(?:cookie|set-cookie)\s*=\s*[^\r\n]*/gi, '[\u5df2\u7701\u7565\u51ed\u636e]'));
}

function safeDownloadUrl(value: unknown, origin: string): value is string {
  const url = parseSafeHttpsUrl(value);
  if (!url || (url.origin !== origin && !isAllowedSlideCdnOrigin(url.origin))) return false;
  // Keep signed download URLs intact, but never relay session/cookie fields.
  try {
    const pathAndFragment = decodeURIComponent(url.pathname + url.hash);
    if (redactDiscoveryText(pathAndFragment) !== pathAndFragment) return false;
    for (const [key, value] of url.searchParams) {
      if (/^(?:cookie|set-cookie|csrf[-_]?token|session[-_]?id|authorization|password)$/i.test(key) ||
          redactDiscoveryText(value) !== value) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const DISCOVERY_FIELDS = new Set([
  'id', 'classroomId', 'name', 'teacher', 'term', 'description', 'sourcePlatform', 'sourceOrigin',
  'updatedAt', 'resourceKey', 'courseId', 'courseName', 'chapterId', 'chapterTitle', 'title',
  'type', 'publishedAt', 'mimeType', 'filename', 'size', 'checksum', 'localPath', 'downloadStatus',
  'experimental', 'isNew', 'kind', 'status', 'deadline', 'isCustomDeadline', 'summary', 'score',
  'totalScore', 'content', 'index', 'width', 'height', 'note',
]);

function projectResourceFields(row: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (DISCOVERY_FIELDS.has(key)) {
      if (typeof value === 'string') fields[key] = redactDiscoveryText(value);
      else if (value === null || typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value))) fields[key] = value;
    }
  }
  return fields;
}

function projectResource(row: Record<string, unknown>, origin: string, includeAttachments = false) {
  const fields = projectResourceFields(row);
  const sourceUrl = safeCourseUrl(row.sourceUrl, origin, redactDiscoveryText);
  if (sourceUrl) fields.sourceUrl = sourceUrl;
  if (safeDownloadUrl(row.downloadUrl, origin)) fields.downloadUrl = row.downloadUrl;
  if (Array.isArray(row.slideImages)) {
    fields.slideImages = row.slideImages.flatMap(value => {
      const slide = asRecord(value);
      return slide && safeDownloadUrl(slide.url, origin)
        ? [{ ...projectResourceFields(slide), url: slide.url }]
        : [];
    });
  }
  if (includeAttachments && Array.isArray(row.attachments)) {
    fields.attachments = row.attachments.flatMap(value => {
      const attachment = asRecord(value);
      return attachment ? [projectResource(attachment, origin)] : [];
    });
  }
  const metadata = sanitizeMetadata(asRecord(row.metadata));
  if (metadata) fields.metadata = Object.fromEntries(Object.entries(metadata).map(([key, value]) => [
    key, typeof value === 'string' ? redactDiscoveryText(value) : value,
  ]));
  return fields;
}

function projectDiscovery(value: unknown, platform: PlatformInfo): BridgeDiscoverResourcesResult | undefined {
  const discovery = asRecord(value);
  if (!discovery || discovery.origin !== platform.origin || typeof discovery.syncedAt !== 'string' ||
      typeof discovery.failedCourses !== 'number' || !Number.isSafeInteger(discovery.failedCourses) ||
      discovery.failedCourses < 0) return;

  const result = {
    origin: platform.origin,
    sourcePlatform: platform.label,
    syncedAt: redactDiscoveryText(discovery.syncedAt),
    failedCourses: discovery.failedCourses,
  };
  const rows: Record<string, Record<string, unknown>[]> = {};
  for (const key of ['courses', 'materials', 'assignments', 'exams', 'announcements']) {
    const entries = discovery[key];
    if (!Array.isArray(entries)) return;
    const projected = [];
    for (const value of entries) {
      const row = asRecord(value);
      if (!row) return;
      projected.push(projectResource(row, platform.origin, key === 'announcements'));
    }
    rows[key] = projected;
  }
  return { ...result, ...rows } as BridgeDiscoverResourcesResult;
}

function isSafeMimeType(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 255 && value === value.trim() &&
    /^[\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+$/.test(value) &&
    !/^(?:text\/html|application\/xhtml\+xml)$/i.test(value);
}

function isMaterialBase64(value: unknown): value is string {
  if (typeof value !== 'string' || !value.length || value.length % 4 !== 0 ||
      value.length > Math.ceil(BRIDGE_MAX_MATERIAL_BYTES / 3) * 4) return false;
  const padding = value.endsWith('==') ? 2 : Number(value.endsWith('='));
  return value.length / 4 * 3 - padding <= BRIDGE_MAX_MATERIAL_BYTES &&
    !/[^A-Za-z0-9+/]/.test(value.slice(0, value.length - padding));
}

function withinUtf8ByteLimit(text: string, maxBytes: number): boolean {
  if (text.length > maxBytes) return false;
  if (text.length * 3 <= maxBytes) return true;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) return false;
  }
  return true;
}

function failure(id: string, errorCode: BridgeErrorCode, action: BridgeAction = 'list_courses'): BridgeClientMessage {
  return { type: 'response', id, ok: false, action, errorCode };
}

export function createBackgroundBridge(deps: Partial<BackgroundBridgeDeps> = {}) {
  const storage = deps.storage ?? chrome.storage.local;
  const createWebSocket = deps.createWebSocket ?? (url => new WebSocket(url));
  const getExtensionVersion = deps.getExtensionVersion ?? (() => chrome.runtime.getManifest().version);
  const setTimer = deps.setTimeout ?? globalThis.setTimeout.bind(globalThis);
  const clearTimer = deps.clearTimeout ?? globalThis.clearTimeout.bind(globalThis);
  const executeDirect = deps.executeDirect;

  let config: ExtensionBridgeConfig | undefined;
  let loaded = false;
  let storageQueue = Promise.resolve();
  let connection: Connection | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectStep = 0;
  let lastConnectedAt: string | undefined;
  let lastError: BridgeErrorCode | undefined;
  let nextTabRequestId = 0;
  const tabs = new Map<chrome.runtime.Port, TabEntry>();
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
      activeOrigins: [...new Set([...tabs.values()].map(entry => entry.platform.origin))],
      lastConnectedAt,
      lastError,
    };
  }

  function selectTab(origin: unknown): [chrome.runtime.Port, PlatformInfo] | undefined {
    let best: [chrome.runtime.Port, TabEntry] | undefined;
    let bestScore = -1;
    for (const [port, entry] of tabs) {
      if (origin !== undefined && entry.platform.origin !== origin) continue;
      // Prefer healthy tabs (no consecutive timeouts) and active tabs; break ties by latest registered.
      const score = (entry.consecutiveFailures === 0 ? 2 : 0) + (port.sender?.tab?.active ? 1 : 0);
      if (score >= bestScore) {
        best = [port, entry];
        bestScore = score;
      }
    }
    return best ? [best[0], best[1].platform] : undefined;
  }

  function isSafeResponseFrame(frame: string): boolean {
    return withinUtf8ByteLimit(frame, BRIDGE_MAX_FRAME_BYTES) && (!config || !frame.includes(config.token));
  }

  function send(current: Connection, message: BridgeClientMessage) {
    if (connection !== current || !current.opened) return;
    let frame = JSON.stringify(message);
    if (message.type === 'response' && !isSafeResponseFrame(frame)) {
      frame = JSON.stringify(failure(message.id, 'invalid-response', message.action));
      if (!isSafeResponseFrame(frame)) return;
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
    request.controller?.abort();
    return request;
  }

  function finishRequest(tabRequestId: string, errorCode: BridgeErrorCode) {
    const request = takeRequest(tabRequestId);
    if (!request || !connection) return;
    if (errorCode === 'bridge-timeout' && request.port) {
      const entry = tabs.get(request.port);
      if (entry) entry.consecutiveFailures += 1;
    }
    if (errorCode === 'yuketang-tab-not-open') lastError = errorCode;
    send(connection, failure(request.id, errorCode, request.action));
  }

  function closeConnection() {
    const current = connection;
    connection = undefined;
    for (const tabRequestId of pending.keys()) takeRequest(tabRequestId);
    if (!current) return;
    clearTimer(current.authTimer);
    try { current.socket.close(); } catch { /* ignore close error on already-closed socket */ }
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
    if (action !== 'list_courses' && action !== 'discover_resources' && action !== 'fetch_material_bytes') {
      send(current, failure(id, 'bridge-unsupported-action'));
      return;
    }
    const { courseIds, url } = message;
    // A late response from an earlier socket must never satisfy a new request.
    const tabRequestId = String(++nextTabRequestId);
    const requestBase = { type: 'TAB_REQUEST', id: tabRequestId } as const;
    let request: BridgeTabServerMessage;
    let downloadOrigin: string | undefined;
    if (action === 'discover_resources' && courseIds !== undefined) {
      if (!isCourseIdList(courseIds)) {
        send(current, failure(id, 'invalid-response', action));
        return;
      }
      request = { ...requestBase, action, courseIds };
    } else if (action === 'fetch_material_bytes') {
      const parsedUrl = parseSafeHttpsUrl(url);
      if (typeof url !== 'string' || !parsedUrl || (origin !== undefined && parsedUrl.origin !== origin)) {
        send(current, failure(id, 'invalid-response', action));
        return;
      }
      downloadOrigin = parsedUrl.origin;
      request = { ...requestBase, action, url };
    } else {
      request = { ...requestBase, action };
    }

    const tab = selectTab(origin);
    if (!tab) {
      const directPlatform = typeof origin === 'string' ? detectPlatform(origin) : null;
      if (executeDirect && directPlatform && (downloadOrigin === undefined || downloadOrigin === directPlatform.origin)) {
        const controller = new AbortController();
        const timer = setTimer(() => finishRequest(tabRequestId, 'bridge-timeout'), REQUEST_TIMEOUTS[action]);
        pending.set(tabRequestId, { id, action, controller, platform: directPlatform, timer });
        void executeDirect(directPlatform, request, controller.signal).then(
          result => settleDirectResponse(tabRequestId, current, asRecord(result)),
          () => settleDirectResponse(tabRequestId, current, undefined),
        );
        return;
      }
      lastError = 'yuketang-tab-not-open';
      send(current, failure(id, lastError, action));
      return;
    }
    const [port, platform] = tab;
    if (downloadOrigin !== undefined && downloadOrigin !== platform.origin) {
      send(current, failure(id, 'invalid-response', action));
      return;
    }

    const timer = setTimer(() => finishRequest(tabRequestId, 'bridge-timeout'), REQUEST_TIMEOUTS[action]);
    pending.set(tabRequestId, { id, action, port, platform, timer });
    try {
      port.postMessage(request);
    } catch {
      unregisterTab(port);
    }
  }

  function onFrame(current: Connection, data: unknown, pairing: ExtensionBridgeConfig) {
    if (connection !== current || !current.opened || typeof data !== 'string' ||
      !withinUtf8ByteLimit(data, BRIDGE_MAX_FRAME_BYTES)) return;
    let message: Record<string, unknown> | undefined;
    try {
      message = asRecord(JSON.parse(data));
    } catch {
      return;
    }
    if (!message) return;

    if (message.type === 'auth_error') {
      lastError = 'bridge-auth-failed';
      cancelReconnect();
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

  function buildSafeResponse(
    id: string,
    action: BridgeAction,
    platform: PlatformInfo,
    message: Record<string, unknown>,
  ): BridgeClientMessage {
    let response = failure(id, 'invalid-response', action);
    if (message.ok === false && TAB_ERRORS.has(message.errorCode)) {
      response = failure(id, message.errorCode as BridgeErrorCode, action);
    } else if (message.ok === true) {
      if (action === 'list_courses' && message.origin === platform.origin && Array.isArray(message.courses)) {
        const courses = message.courses.map(course => projectCourse(course, platform.origin));
        if (courses.every(course => course !== undefined)) {
          response = {
            type: 'response', id, ok: true, action,
            origin: platform.origin, sourcePlatform: platform.label, courses,
          };
        }
      } else if (action === 'discover_resources') {
        const discovery = projectDiscovery(message.discovery, platform);
        if (discovery) response = { type: 'response', id, ok: true, action, discovery };
      } else if (action === 'fetch_material_bytes') {
        const { status, mimeType, bytesBase64 } = message;
        if (status === 200 && isSafeMimeType(mimeType) && isMaterialBase64(bytesBase64)) {
          response = { type: 'response', id, ok: true, action, status, mimeType, bytesBase64 };
        }
      }
    }
    return response;
  }

  function settleDirectResponse(tabRequestId: string, originConn: Connection, message: Record<string, unknown> | undefined) {
    const request = pending.get(tabRequestId);
    if (!request || request.port !== undefined || connection !== originConn || !originConn.authenticated) return;
    takeRequest(tabRequestId);
    const response = message && message.action === request.action
      ? buildSafeResponse(request.id, request.action, request.platform, message)
      : failure(request.id, 'network-error', request.action);
    if (response.type === 'response' && response.ok && lastError === 'yuketang-tab-not-open') lastError = undefined;
    send(originConn, response);
  }

  function relayTabResponse(port: chrome.runtime.Port, message: Record<string, unknown>) {
    if (typeof message.id !== 'string') return;
    const request = pending.get(message.id);
    if (request?.port !== port || message.action !== request.action || !connection?.authenticated) return;
    takeRequest(message.id);
    const response = buildSafeResponse(request.id, request.action, request.platform, message);
    if (response.type === 'response' && response.ok) {
      const entry = tabs.get(port);
      if (entry) entry.consecutiveFailures = 0;
      if (lastError === 'yuketang-tab-not-open') lastError = undefined;
    }
    send(connection, response);
  }

  function registerTabPort(port: chrome.runtime.Port) {
    const platform = detectPlatform(port.sender?.url ?? '');
    if (!platform) return;
    port.onMessage.addListener((input: unknown) => {
      const message = asRecord(input);
      if (message?.type === 'TAB_HELLO' && message.origin === platform.origin && !tabs.has(port)) {
        tabs.set(port, { platform, consecutiveFailures: 0 });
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
