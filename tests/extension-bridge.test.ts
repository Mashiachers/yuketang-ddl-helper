import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBackgroundBridge, parsePairingCode } from '../src/background/bridgeClient';
import { createBackgroundDirectExecutor, createBackgroundFetch } from '../src/background/directExecutor';
import { startBridgeTabClient } from '../src/content/bridgeTab';
import { YuketangApiError } from '../src/core/api/client';
import type { discoverCourseResources } from '../src/core/resources/adapter';
import type { ResourceDiscoveryResult } from '../src/types/resources';
import {
  BRIDGE_DISCOVERY_TIMEOUT_MS,
  BRIDGE_FETCH_TIMEOUT_MS,
  BRIDGE_MAX_FRAME_BYTES,
  BRIDGE_MAX_MATERIAL_BYTES,
  BRIDGE_REQUEST_TIMEOUT_MS,
  type BridgeAction,
  BRIDGE_STORAGE_KEY,
  BRIDGE_TAB_PORT_NAME,
} from '../src/types/bridge';

const MAIN = 'https://www.yuketang.cn';
const CHANGJIANG = 'https://changjiang.yuketang.cn';
const SLIDE_CDN = 'https://yangtse-pri-ups.yuketang.cn';
const MATERIAL_URL = MAIN + '/materials/file.pdf?signature=signed';
const TOKEN = 'abcdefghijklmnopqrstuvwxyz_1234567890-';
const PAIRING_CODE = 'ykt1:24680:' + TOKEN;

class TestSocket extends EventTarget {
  readonly send = vi.fn<(frame: string) => void>();
  readonly close = vi.fn(() => this.dispatchEvent(new Event('close')));

  open() {
    this.dispatchEvent(new Event('open'));
  }

  receive(message: object) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  }

  lastSent() {
    const call = this.send.mock.lastCall;
    return call && JSON.parse(call[0]);
  }
}

function testBackground() {
  const stored: Record<string, unknown> = {};
  const sockets: TestSocket[] = [];
  const deps = {
    storage: {
      get: vi.fn(async (keys: string[]) => Object.fromEntries(keys.map(key => [key, stored[key]]))),
      set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(stored, items); }),
      remove: vi.fn(async (keys: string[]) => { for (const key of keys) delete stored[key]; }),
    },
    createWebSocket: vi.fn((_url: string) => {
      const socket = new TestSocket();
      sockets.push(socket);
      return socket;
    }),
    getExtensionVersion: () => '0.2.0',
  };
  const bridge = createBackgroundBridge(deps);
  return {
    bridge, stored, sockets, deps,
    async openAuthenticated() {
      await bridge.pair(PAIRING_CODE);
      const socket = sockets[0];
      socket.open();
      socket.receive({ type: 'auth_ok', version: 1 });
      return socket;
    },
  };
}

function testPort(origin = MAIN) {
  const messages: Array<(message: unknown) => void> = [];
  const disconnects: Array<() => void> = [];
  const postMessage = vi.fn<(message: Record<string, unknown>) => void>();
  const disconnect = vi.fn(() => disconnects.forEach(listener => listener()));
  const port = {
    name: BRIDGE_TAB_PORT_NAME,
    sender: { url: origin + '/v2/web/index' },
    postMessage,
    disconnect,
    onMessage: { addListener: (listener: (message: unknown) => void) => messages.push(listener) },
    onDisconnect: { addListener: (listener: () => void) => disconnects.push(listener) },
  } as unknown as chrome.runtime.Port;
  return {
    port, postMessage, disconnect,
    receive: (message: unknown) => messages.forEach(listener => listener(message)),
    hello() { this.receive({ type: 'TAB_HELLO', origin }); },
    requestId() { return postMessage.mock.lastCall?.[0].id; },
  };
}

const listRequest = (id: string, origin?: string) => ({ type: 'request', id, action: 'list_courses', origin });
const responseError = (id: string, errorCode: string, action: BridgeAction = 'list_courses') => ({
  type: 'response', id, action, ok: false, errorCode,
});

const discoveryRequest = (courseIds?: unknown) => ({
  type: 'request', id: 'discover', action: 'discover_resources' as const, ...(courseIds === undefined ? {} : { courseIds }),
});
const fetchRequest = (url: unknown = MATERIAL_URL) => ({
  type: 'request', id: 'fetch', action: 'fetch_material_bytes' as const, origin: MAIN, url,
});

const discoveryData = {
  origin: MAIN, sourcePlatform: '雨课堂', syncedAt: '2026-12-01T00:00:00.000Z',
  courses: [], materials: [], assignments: [], exams: [], announcements: [], failedCourses: 0,
};

async function testBackgroundWithTab() {
  vi.useFakeTimers();
  const { bridge, openAuthenticated } = testBackground();
  const socket = await openAuthenticated();
  const tab = testPort();
  bridge.registerTabPort(tab.port);
  tab.hello();
  return { socket, tab };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('parsePairingCode', () => {
  it('accepts the protocol code and both port/token length boundaries', () => {
    expect(parsePairingCode(' ' + PAIRING_CODE + '\n')).toEqual({ port: 24680, token: TOKEN });
    expect(parsePairingCode('ykt1:1024:' + 'a'.repeat(32))?.port).toBe(1024);
    expect(parsePairingCode('ykt1:65535:' + 'a'.repeat(128))?.port).toBe(65535);
  });

  it.each([
    '', 'ykt2:24680:' + TOKEN, 'ykt1:1023:' + TOKEN, 'ykt1:65536:' + TOKEN,
    'ykt1:2468.5:' + TOKEN, 'ykt1:+24680:' + TOKEN,
    'ykt1:24680:' + 'a'.repeat(31), 'ykt1:24680:' + 'a'.repeat(129),
    'ykt1:24680:' + TOKEN + '=', 'ykt1:24680:' + TOKEN + ':extra',
  ])('rejects invalid input %s', input => {
    expect(parsePairingCode(input)).toBeNull();
  });
});

describe('background bridge', () => {
  it('pairs, authenticates and handles heartbeat without exposing the token in status', async () => {
    vi.useFakeTimers();
    const { bridge, deps, stored, sockets } = testBackground();

    expect(await bridge.pair(PAIRING_CODE)).toMatchObject({ paired: true, enabled: true, connected: false, port: 24680 });
    expect(stored[BRIDGE_STORAGE_KEY]).toEqual({ enabled: true, port: 24680, token: TOKEN });
    expect(deps.createWebSocket).toHaveBeenCalledExactlyOnceWith('ws://127.0.0.1:24680/bridge');
    const socket = sockets[0];
    socket.open();
    expect(socket.lastSent()).toEqual({ type: 'auth', version: 1, token: TOKEN, extensionVersion: '0.2.0' });

    socket.receive({ type: 'auth_ok', version: 1 });
    const status = await bridge.getStatus();
    expect(status).toMatchObject({ connected: true, lastConnectedAt: expect.any(String) });
    expect(status).not.toHaveProperty('token');
    expect(JSON.stringify(status)).not.toContain(TOKEN);

    socket.receive({ type: 'ping', ts: 42 });
    expect(socket.lastSent()).toEqual({ type: 'pong', ts: 42 });
  });

  it('stops reconnecting after rejected auth across worker restarts and resumes after re-pair', async () => {
    vi.useFakeTimers();
    const { bridge, sockets, deps } = testBackground();
    await bridge.pair(PAIRING_CODE);
    sockets[0].open();
    sockets[0].receive({ type: 'auth_error', errorCode: 'bridge-auth-failed' });
    expect(sockets[0].close).toHaveBeenCalledOnce();
    expect(await bridge.getStatus()).toMatchObject({ connected: false, lastError: 'bridge-auth-failed' });

    const restarted = createBackgroundBridge(deps);
    await restarted.ensureConnected();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await restarted.getStatus()).toMatchObject({ connected: false, lastError: 'bridge-auth-failed' });
    expect(sockets).toHaveLength(1);

    expect(await restarted.pair(PAIRING_CODE)).toMatchObject({ lastError: undefined });
    expect(sockets).toHaveLength(2);
  });

  it('retries offline sockets on capped backoff and clears pending reconnect when disabled', async () => {
    vi.useFakeTimers();
    const { bridge, stored, sockets } = testBackground();
    await bridge.pair(PAIRING_CODE);
    const delays = [2000, 5000, 10000, 20000, 20000];
    for (const [index, delay] of delays.entries()) {
      sockets[index].dispatchEvent(new Event('error'));
      await bridge.ensureConnected();
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(sockets).toHaveLength(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets).toHaveLength(index + 2);
    }

    sockets.at(-1)?.dispatchEvent(new Event('close'));
    expect(await bridge.disconnect()).toMatchObject({ paired: false, enabled: false, connected: false, lastError: undefined });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(stored).toEqual({});
    expect(sockets).toHaveLength(delays.length + 1);
  });

  it('routes an exact origin or the latest eligible tab and only relays course fields', async () => {
    vi.useFakeTimers();
    const { bridge, openAuthenticated } = testBackground();
    const socket = await openAuthenticated();
    const main = testPort();
    const changjiang = testPort(CHANGJIANG);
    bridge.registerTabPort(main.port);
    bridge.registerTabPort(changjiang.port);

    main.receive({ type: 'TAB_HELLO', origin: CHANGJIANG });
    expect(await bridge.getStatus()).toMatchObject({ activeTabs: 0 });
    main.hello();
    changjiang.hello();
    expect(await bridge.getStatus()).toMatchObject({ activeTabs: 2, activeOrigins: [MAIN, CHANGJIANG] });

    socket.receive(listRequest('exact', MAIN));
    expect(changjiang.postMessage).not.toHaveBeenCalled();
    expect(main.postMessage).toHaveBeenCalledWith({ type: 'TAB_REQUEST', id: expect.any(String), action: 'list_courses' });

    const tabResponse = {
      type: 'TAB_RESPONSE', id: main.requestId(), ok: true, action: 'list_courses',
      origin: MAIN, sourcePlatform: 'untrusted', cookie: 'sessionid=response-secret',
      courses: [{
        id: '1', name: '线性代数', teacher: '名称 token=embedded-secret',
        url: MAIN + '/v2/web/studentLog/123?sessionid=url-secret#fragment-secret',
        token: 'extra-secret', raw: { cookie: 'nested-secret' },
      }],
    };
    changjiang.receive(tabResponse);
    expect(socket.lastSent()).toMatchObject({ type: 'auth' });
    main.receive(tabResponse);
    expect(socket.lastSent()).toEqual({
      type: 'response', id: 'exact', ok: true, action: 'list_courses', origin: MAIN, sourcePlatform: '雨课堂',
      courses: [{ id: '1', name: '线性代数', teacher: '名称 [已省略凭据]', url: MAIN + '/v2/web/studentLog/123' }],
    });

    socket.receive(listRequest('latest'));
    expect(changjiang.postMessage).toHaveBeenCalledOnce();
    changjiang.receive({
      type: 'TAB_RESPONSE', id: changjiang.requestId(), ok: false, action: 'list_courses', errorCode: 'unauthorized',
    });
    expect(socket.lastSent()).toEqual(responseError('latest', 'unauthorized'));
  });

  it('rejects missing tabs and actions outside the read-only whitelist', async () => {
    vi.useFakeTimers();
    const { bridge, openAuthenticated } = testBackground();
    const socket = await openAuthenticated();
    const main = testPort();
    bridge.registerTabPort(main.port);
    main.hello();

    socket.receive(listRequest('missing', CHANGJIANG));
    expect(socket.lastSent()).toEqual(responseError('missing', 'yuketang-tab-not-open'));
    socket.receive({ type: 'request', id: 'unsupported', action: 'auto_submit' });
    expect(socket.lastSent()).toEqual(responseError('unsupported', 'bridge-unsupported-action'));
    expect(main.postMessage).not.toHaveBeenCalled();
  });

  it('ignores pre-auth requests and keeps replies from earlier sockets isolated', async () => {
    vi.useFakeTimers();
    const { bridge, sockets } = testBackground();
    const tab = testPort();
    bridge.registerTabPort(tab.port);
    tab.hello();
    await bridge.pair(PAIRING_CODE);

    const first = sockets[0];
    first.open();
    first.receive(listRequest('reused'));
    expect(tab.postMessage).not.toHaveBeenCalled();

    first.receive({ type: 'auth_ok', version: 1 });
    first.receive(listRequest('reused'));
    const previousId = tab.requestId();
    first.dispatchEvent(new Event('close'));
    await vi.advanceTimersByTimeAsync(2000);

    const second = sockets[1];
    second.open();
    second.receive({ type: 'auth_ok', version: 1 });
    second.receive(listRequest('reused'));

    const reply = { type: 'TAB_RESPONSE', action: 'list_courses', ok: true, origin: MAIN, courses: [] };
    tab.receive({ ...reply, id: previousId });
    expect(second.lastSent()).toMatchObject({ type: 'auth' });

    tab.receive({ ...reply, id: tab.requestId() });
    expect(second.lastSent()).toMatchObject({ type: 'response', id: 'reused', ok: true, courses: [] });
  });


  it('cleans up timed-out, abandoned and disconnected tab requests', async () => {
    vi.useFakeTimers();
    const { bridge, openAuthenticated } = testBackground();
    const socket = await openAuthenticated();
    const first = testPort();
    bridge.registerTabPort(first.port);
    first.hello();

    socket.receive(listRequest('timeout'));
    await vi.advanceTimersByTimeAsync(BRIDGE_REQUEST_TIMEOUT_MS);
    expect(socket.lastSent()).toEqual(responseError('timeout', 'bridge-timeout'));
    first.receive({ type: 'TAB_RESPONSE', id: first.requestId(), action: 'list_courses', ok: true, origin: MAIN, courses: [] });
    expect(socket.lastSent()).toEqual(responseError('timeout', 'bridge-timeout'));

    socket.receive(listRequest('tab-closed'));
    first.disconnect();
    expect(socket.lastSent()).toEqual(responseError('tab-closed', 'yuketang-tab-not-open'));
    expect(await bridge.getStatus()).toMatchObject({ activeTabs: 0 });

    const second = testPort();
    bridge.registerTabPort(second.port);
    second.hello();
    socket.receive(listRequest('disabled'));
    await bridge.disconnect();
    expect(socket.lastSent()).toEqual(responseError('disabled', 'bridge-offline'));
    expect(socket.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([undefined, ['course-1', 'classroom-2']])('forwards discovery with courseIds %j', async courseIds => {
    const { socket, tab } = await testBackgroundWithTab();
    socket.receive(discoveryRequest(courseIds));
    expect(tab.postMessage).toHaveBeenCalledExactlyOnceWith({
      type: 'TAB_REQUEST', id: expect.any(String), action: 'discover_resources',
      ...(courseIds === undefined ? {} : { courseIds }),
    });

    const sourceUrl = MAIN + '/courses/1?sessionid=url-secret#private';
    const slideUrl = SLIDE_CDN + '/slides/1.jpg?signature=signed-image';
    const material = {
      id: 'm1', resourceKey: '1:pdf:m1', courseId: '1', type: 'pdf', downloadStatus: 'not_downloaded',
      title: 'Lecture files', sourceUrl, sourcePlatform: discoveryData.sourcePlatform, downloadUrl: MATERIAL_URL,
      slideImages: [
        { index: 0, url: slideUrl, note: 'note csrftoken=slide-secret' },
        { index: 1, url: 'https://outside.example/slide.jpg' },
        { index: 2, url: SLIDE_CDN + '/slides/2.jpg?csrfToken=cdn-secret' },
      ],
      metadata: { slidesCount: 1, authorization: 'metadata-secret' },
      cookie: 'cookie-secret',
    };
    const discovery = {
      ...discoveryData, sourcePlatform: 'untrusted',
      courses: [{
        id: '1', name: 'Course', description: 'see token=description-secret', sourceUrl, teacher: 'cookie=teacher-secret',
      }],
      materials: [material],
      announcements: [{
        id: 'a1', title: 'Files', content: 'Authorization: Bearer announcement-secret', attachments: [material],
      }],
      diagnostics: [{ note: 'diagnostic-secret' }],
    };
    tab.receive({ type: 'TAB_RESPONSE', id: tab.requestId(), action: 'discover_resources', ok: true, discovery });

    const reply = socket.lastSent();
    expect(reply).toMatchObject({
      type: 'response', id: 'discover', action: 'discover_resources', ok: true,
      discovery: {
        ...discoveryData,
        courses: [{ id: '1', name: 'Course', description: 'see [已省略凭据]', sourceUrl: MAIN + '/courses/1' }],
        materials: [{
          id: 'm1', sourceUrl: MAIN + '/courses/1', downloadUrl: MATERIAL_URL,
          slideImages: [{ index: 0, url: slideUrl, note: 'note [已省略凭据]' }],
          metadata: { slidesCount: 1 },
        }],
        announcements: [{
          id: 'a1', content: '[已省略凭据]',
          attachments: [{ id: 'm1', sourceUrl: MAIN + '/courses/1', downloadUrl: MATERIAL_URL }],
        }],
      },
    });
    expect(reply.discovery.materials[0].slideImages).toHaveLength(1);
    expect(JSON.stringify(reply)).not.toMatch(/secret|diagnostics|outside\.example/);
  });

  it.each([
    { ids: null },
    { ids: 'course-1' },
    { ids: [42] },
    { ids: [''] },
    { ids: [' '] },
    { ids: ['course\u0085id'] },
    { ids: ['a'.repeat(129)] },
    { ids: Array(201).fill('1') },
  ])('rejects malformed course IDs before forwarding %#', async ({ ids }) => {
    const { socket, tab } = await testBackgroundWithTab();
    socket.receive(discoveryRequest(ids));
    expect(socket.lastSent()).toEqual(responseError('discover', 'invalid-response', 'discover_resources'));
    expect(tab.postMessage).not.toHaveBeenCalled();
  });

  it.each(['origin', 'token', 'oversize'])('rejects discovery with an invalid %s', async issue => {
    const { socket, tab } = await testBackgroundWithTab();
    socket.receive(discoveryRequest());
    const discovery = { ...discoveryData, courses: [{ id: '1', name: 'Course' }] };
    if (issue === 'origin') discovery.origin = CHANGJIANG;
    if (issue === 'token') discovery.courses[0].name = TOKEN;
    if (issue === 'oversize') discovery.courses[0].name = '课'.repeat(Math.ceil(BRIDGE_MAX_FRAME_BYTES / 3));

    tab.receive({ type: 'TAB_RESPONSE', id: tab.requestId(), action: 'discover_resources', ok: true, discovery });
    expect(socket.lastSent()).toEqual(responseError('discover', 'invalid-response', 'discover_resources'));
    expect(socket.send.mock.lastCall?.[0]).not.toContain(TOKEN);
  });

  it.each([
    CHANGJIANG + '/file.pdf', 'http://www.yuketang.cn/file.pdf', 'https://user:pass@www.yuketang.cn/file.pdf',
    'https://@www.yuketang.cn/file.pdf', 'https://www.yuketang.cn:443/file.pdf', '/file.pdf',
  ])('rejects invalid download URL before forwarding %s', async url => {
    const { socket, tab } = await testBackgroundWithTab();
    socket.receive(fetchRequest(url));
    expect(socket.lastSent()).toEqual(responseError('fetch', 'invalid-response', 'fetch_material_bytes'));
    expect(tab.postMessage).not.toHaveBeenCalled();
  });

  it('forwards a same-origin HTTPS download and relays only the material bytes and MIME type', async () => {
    const { socket, tab } = await testBackgroundWithTab();
    socket.receive(fetchRequest());
    expect(tab.postMessage).toHaveBeenCalledExactlyOnceWith({
      type: 'TAB_REQUEST', id: expect.any(String), action: 'fetch_material_bytes', url: MATERIAL_URL,
    });

    const result = { status: 200, mimeType: 'application/pdf', bytesBase64: 'JVBERg==' };
    tab.receive({
      type: 'TAB_RESPONSE', id: tab.requestId(), ok: true, action: 'fetch_material_bytes',
      ...result, cookie: 'response-secret',
    });
    expect(socket.lastSent()).toEqual({ type: 'response', id: 'fetch', ok: true, action: 'fetch_material_bytes', ...result });
  });

  it.each([
    { status: 206 }, { mimeType: 'text/html' }, { mimeType: 'application/pdf\r\n' },
    { bytesBase64: '' }, { bytesBase64: '!bad' }, { bytesBase64: 'AAA=AAAA' },
    { mimeType: 'application/' + TOKEN },
    { bytesBase64: 'AAAA'.repeat(Math.ceil(BRIDGE_MAX_MATERIAL_BYTES / 3) + 1) },
  ])('rejects invalid material payload %#', async overrides => {
    const { socket, tab } = await testBackgroundWithTab();
    socket.receive(fetchRequest());
    tab.receive({
      type: 'TAB_RESPONSE', id: tab.requestId(), ok: true, action: 'fetch_material_bytes',
      status: 200, mimeType: 'application/pdf', bytesBase64: 'AAAA', ...overrides,
    });
    expect(socket.lastSent()).toEqual(responseError('fetch', 'invalid-response', 'fetch_material_bytes'));
    expect(socket.send.mock.lastCall?.[0]).not.toContain(TOKEN);
  });

  it.each(['not-found', 'size-limit-exceeded'])('relays a material error %s with its action', async errorCode => {
    const { socket, tab } = await testBackgroundWithTab();
    socket.receive(fetchRequest());
    tab.receive({ type: 'TAB_RESPONSE', id: tab.requestId(), ok: false, action: 'fetch_material_bytes', errorCode });
    expect(socket.lastSent()).toEqual(responseError('fetch', errorCode, 'fetch_material_bytes'));
  });

  it.each([
    { request: discoveryRequest(), timeout: BRIDGE_DISCOVERY_TIMEOUT_MS },
    { request: fetchRequest(), timeout: BRIDGE_FETCH_TIMEOUT_MS },
  ])('uses a separate timeout for $request.action', async ({ request, timeout }) => {
    const { socket, tab } = await testBackgroundWithTab();
    socket.receive(request);
    tab.receive({ type: 'TAB_RESPONSE', id: tab.requestId(), action: 'list_courses', ok: false, errorCode: 'unauthorized' });
    await vi.advanceTimersByTimeAsync(timeout - 1);
    expect(socket.lastSent()).toMatchObject({ type: 'auth' });
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.lastSent()).toEqual(responseError(request.id, 'bridge-timeout', request.action));
  });
});

describe('content bridge tab', () => {
  function testTab() {
    const ports: ReturnType<typeof testPort>[] = [];
    const connect = vi.fn((_info: { name: string }) => {
      const tab = testPort();
      ports.push(tab);
      return tab.port;
    });
    const listCourses = vi.fn(async () => [{ id: '2', name: '概率论' }]);
    const createClient = vi.fn(() => ({ listCourses }));
    const getCookie = vi.fn(() => 'csrftoken=initial');
    const isRuntimeAvailable = vi.fn(() => true);
    const getOrigin = vi.fn(() => MAIN);
    const discoverResources = vi.fn<typeof discoverCourseResources>();
    const fetchImpl = vi.fn<typeof fetch>();
    const client = startBridgeTabClient({
      getOrigin, getCookie, connect, createClient, isRuntimeAvailable, discoverResources, fetchImpl,
    });
    return { client, connect, ports, listCourses, createClient, getOrigin, getCookie, isRuntimeAvailable, discoverResources, fetchImpl };
  }

  it('uses the current page credentials only for the browser API client', async () => {
    const { ports, getCookie, connect, createClient, listCourses, client } = testTab();
    expect(connect).toHaveBeenCalledExactlyOnceWith({ name: BRIDGE_TAB_PORT_NAME });
    expect(ports[0].postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'TAB_HELLO', origin: MAIN });

    getCookie.mockReturnValue('csrftoken=refreshed');
    ports[0].receive({ type: 'TAB_REQUEST', id: 'course-list', action: 'list_courses' });
    await vi.waitFor(() => expect(ports[0].postMessage).toHaveBeenLastCalledWith({
      type: 'TAB_RESPONSE', id: 'course-list', ok: true, action: 'list_courses',
      origin: MAIN, sourcePlatform: '雨课堂', courses: [{ id: '2', name: '概率论' }],
    }));
    expect(createClient).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ origin: MAIN }), { cookie: 'csrftoken=refreshed' });
    expect(listCourses).toHaveBeenCalledOnce();
    expect(JSON.stringify(ports[0].postMessage.mock.calls)).not.toContain('csrftoken=');
    client.stop();
  });

  it('maps unauthorized and rejects unsupported actions before calling the API', async () => {
    const { ports, listCourses, client } = testTab();
    listCourses.mockRejectedValueOnce(new YuketangApiError('unauthorized'));
    ports[0].receive({ type: 'TAB_REQUEST', id: 'unauthorized', action: 'list_courses' });
    await vi.waitFor(() => expect(ports[0].postMessage).toHaveBeenLastCalledWith({
      type: 'TAB_RESPONSE', id: 'unauthorized', ok: false, action: 'list_courses', errorCode: 'unauthorized',
    }));
    ports[0].receive({ type: 'TAB_REQUEST', id: 'unsupported', action: 'download_material' });
    await vi.waitFor(() => expect(ports[0].postMessage).toHaveBeenLastCalledWith({
      type: 'TAB_RESPONSE', id: 'unsupported', ok: false, action: 'list_courses', errorCode: 'bridge-unsupported-action',
    }));
    expect(listCourses).toHaveBeenCalledOnce();
    client.stop();
  });

  it('reconnects after a worker disconnect, stopping when the extension context is invalid', async () => {
    vi.useFakeTimers();
    const { ports, connect, client, isRuntimeAvailable } = testTab();
    ports[0].disconnect();
    await vi.advanceTimersByTimeAsync(1999);
    expect(connect).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(ports[1].postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'TAB_HELLO', origin: MAIN });

    isRuntimeAvailable.mockReturnValue(false);
    ports[1].disconnect();
    await vi.advanceTimersByTimeAsync(2000);
    expect(connect).toHaveBeenCalledTimes(2);
    client.stop();
  });

  it('uses refreshed credentials to discover selected courses and returns the public result fields', async () => {
    const { ports, getCookie, discoverResources, client } = testTab();
    const result: ResourceDiscoveryResult = {
      ...discoveryData, source: 'live', diagnostics: [],
      courses: [{ id: '1', name: 'Course', sourcePlatform: discoveryData.sourcePlatform, sourceOrigin: MAIN }],
    };
    discoverResources.mockResolvedValueOnce(result);
    getCookie.mockReturnValue('csrftoken=refreshed');
    const courseIds = ['1'];
    ports[0].receive({ type: 'TAB_REQUEST', id: 'discover', action: 'discover_resources', courseIds });

    await vi.waitFor(() => expect(ports[0].postMessage).toHaveBeenLastCalledWith({
      type: 'TAB_RESPONSE', id: 'discover', action: 'discover_resources', ok: true,
      discovery: { ...discoveryData, courses: result.courses },
    }));
    expect(discoverResources).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ origin: MAIN }), {
      cookie: 'csrftoken=refreshed', courseIds, signal: expect.any(AbortSignal),
    });
    expect(JSON.stringify(ports[0].postMessage.mock.calls)).not.toContain('csrftoken=');
    client.stop();
  });

  it.each([
    ['unauthorized', 'unauthorized'], ['not-found', 'not-found'], ['http-error', 'http-error'],
    ['invalid-response', 'invalid-response'], ['cors-blocked', 'network-error'], ['network-error', 'network-error'],
  ] as const)('maps discovery error %s to %s', async (error, errorCode) => {
    const { ports, discoverResources, client } = testTab();
    discoverResources.mockResolvedValueOnce({ ...discoveryData, source: 'live', diagnostics: [], error });
    ports[0].receive({ type: 'TAB_REQUEST', id: 'discover', action: 'discover_resources' });
    await vi.waitFor(() => expect(ports[0].postMessage).toHaveBeenLastCalledWith({
      type: 'TAB_RESPONSE', id: 'discover', action: 'discover_resources', ok: false, errorCode,
    }));
    client.stop();
  });

  it('rejects discovery after the tab changes origin', async () => {
    const { ports, getOrigin, discoverResources, client } = testTab();
    getOrigin.mockReturnValue(CHANGJIANG);
    ports[0].receive({ type: 'TAB_REQUEST', id: 'discover', action: 'discover_resources' });
    await vi.waitFor(() => expect(ports[0].postMessage).toHaveBeenLastCalledWith({
      type: 'TAB_RESPONSE', id: 'discover', action: 'discover_resources', ok: false, errorCode: 'unauthorized',
    }));
    expect(discoverResources).not.toHaveBeenCalled();
    client.stop();
  });

  it('reads binary PDF bytes from a permitted CDN redirect and encodes across chunk boundaries', async () => {
    const { ports, fetchImpl, getCookie, client } = testTab();
    const bytes = Uint8Array.from({ length: 0x8003 }, (_, index) => index % 256);
    bytes.set(new TextEncoder().encode('%PDF-1.7'));
    const response = new Response(bytes, { headers: { 'Content-Type': 'Application/PDF; charset=binary' } });
    Object.defineProperty(response, 'url', { value: SLIDE_CDN + '/file.pdf' });
    fetchImpl.mockResolvedValueOnce(response);

    ports[0].receive({ type: 'TAB_REQUEST', id: 'fetch', action: 'fetch_material_bytes', url: MATERIAL_URL });
    await vi.waitFor(() => expect(ports[0].postMessage).toHaveBeenLastCalledWith({
      type: 'TAB_RESPONSE', id: 'fetch', action: 'fetch_material_bytes',
      ok: true, status: 200, mimeType: 'application/pdf', bytesBase64: Buffer.from(bytes).toString('base64'),
    }));
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(MATERIAL_URL, {
      method: 'GET', credentials: 'same-origin', redirect: 'follow', referrerPolicy: 'no-referrer',
      signal: expect.any(AbortSignal),
    });
    expect(getCookie).toHaveBeenCalledOnce();
    client.stop();
  });

  it('falls back to arrayBuffer and octet-stream when the response has no body stream or MIME header', async () => {
    const { ports, fetchImpl, client } = testTab();
    const response = new Response(null);
    vi.spyOn(response, 'arrayBuffer').mockResolvedValueOnce(Uint8Array.of(0, 255, 128, 1).buffer);
    fetchImpl.mockResolvedValueOnce(response);
    ports[0].receive({ type: 'TAB_REQUEST', id: 'fetch', action: 'fetch_material_bytes', url: MATERIAL_URL });
    await vi.waitFor(() => expect(ports[0].postMessage).toHaveBeenLastCalledWith({
      type: 'TAB_RESPONSE', id: 'fetch', action: 'fetch_material_bytes',
      ok: true, status: 200, mimeType: 'application/octet-stream', bytesBase64: 'AP+AAQ==',
    }));
    client.stop();
  });

  it.each([
    CHANGJIANG + '/file.pdf', 'http://www.yuketang.cn/file.pdf', 'https://user@www.yuketang.cn/file.pdf',
    'https://www.yuketang.cn:443/file.pdf',
  ])('rechecks the initial URL before any fetch %s', async url => {
    const { ports, fetchImpl, client } = testTab();
    ports[0].receive({ type: 'TAB_REQUEST', id: 'fetch', action: 'fetch_material_bytes', url });
    await vi.waitFor(() => expect(ports[0].postMessage).toHaveBeenLastCalledWith({
      type: 'TAB_RESPONSE', id: 'fetch', action: 'fetch_material_bytes', ok: false, errorCode: 'invalid-response',
    }));
    expect(fetchImpl).not.toHaveBeenCalled();
    client.stop();
  });

  it.each<{ url?: string; headers?: HeadersInit; status?: number; errorCode: string }>([
    { url: CHANGJIANG + '/sso/login.html', errorCode: 'unauthorized' },
    { url: MAIN + '/#/sign-in?next=file', errorCode: 'unauthorized' },
    { url: 'https://outside.example/file.pdf', errorCode: 'invalid-response' },
    { url: 'https://outside.example/login', errorCode: 'invalid-response' },
    { url: 'https://www.yuketang.cn:443/file.pdf', errorCode: 'invalid-response' },
    { headers: { 'Content-Type': 'text/html; charset=UTF-8' }, errorCode: 'invalid-response' },
    { headers: { 'Content-Type': 'application/xhtml+xml' }, errorCode: 'invalid-response' },
    { headers: { 'Content-Length': String(BRIDGE_MAX_MATERIAL_BYTES + 1) }, errorCode: 'size-limit-exceeded' },
    { status: 401, errorCode: 'unauthorized' },
    { status: 403, errorCode: 'unauthorized' },
    { status: 404, errorCode: 'not-found' },
    { status: 410, errorCode: 'not-found' },
    { status: 500, errorCode: 'http-error' },
  ])('cancels rejected material responses %#', async ({ url, headers, status, errorCode }) => {
    const { ports, fetchImpl, client } = testTab();
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), { status, headers });
    Object.defineProperty(response, 'url', { value: url ?? MATERIAL_URL });
    fetchImpl.mockResolvedValueOnce(response);
    ports[0].receive({ type: 'TAB_REQUEST', id: 'fetch', action: 'fetch_material_bytes', url: MATERIAL_URL });

    await vi.waitFor(() => expect(ports[0].postMessage).toHaveBeenLastCalledWith({
      type: 'TAB_RESPONSE', id: 'fetch', action: 'fetch_material_bytes', ok: false, errorCode,
    }));
    expect(cancel).toHaveBeenCalledOnce();
    client.stop();
  });

  it('cancels a material stream that grows past the byte limit without a Content-Length header', async () => {
    const { ports, fetchImpl, client } = testTab();
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(BRIDGE_MAX_MATERIAL_BYTES));
        controller.enqueue(Uint8Array.of(1));
      },
      cancel,
    }));
    fetchImpl.mockResolvedValueOnce(response);
    ports[0].receive({ type: 'TAB_REQUEST', id: 'fetch', action: 'fetch_material_bytes', url: MATERIAL_URL });

    await vi.waitFor(() => expect(ports[0].postMessage).toHaveBeenLastCalledWith({
      type: 'TAB_RESPONSE', id: 'fetch', action: 'fetch_material_bytes', ok: false, errorCode: 'size-limit-exceeded',
    }));
    expect(cancel).toHaveBeenCalledOnce();
    client.stop();
  });

  it('rejects an empty material response', async () => {
    const { ports, fetchImpl, client } = testTab();
    fetchImpl.mockResolvedValueOnce(new Response(new Uint8Array(0)));
    ports[0].receive({ type: 'TAB_REQUEST', id: 'fetch', action: 'fetch_material_bytes', url: MATERIAL_URL });
    await vi.waitFor(() => expect(ports[0].postMessage).toHaveBeenLastCalledWith({
      type: 'TAB_RESPONSE', id: 'fetch', action: 'fetch_material_bytes', ok: false, errorCode: 'invalid-response',
    }));
    client.stop();
  });
});

describe('background direct executor fallback (no Yuketang tab required)', () => {
  it('rewrites same-origin fetch mode to cors with credentials:include and blocks off-origin URLs', async () => {
    const innerFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status: 200 }));
    const bgFetch = createBackgroundFetch(CHANGJIANG, innerFetch);

    await bgFetch(CHANGJIANG + '/v2/api/web/courses/list', { mode: 'same-origin', credentials: 'same-origin' });
    expect(innerFetch).toHaveBeenCalledWith(
      CHANGJIANG + '/v2/api/web/courses/list',
      expect.objectContaining({ mode: 'cors', credentials: 'include' }),
    );

    const blocked = await bgFetch('https://evil.example.com/steal', { mode: 'same-origin' });
    expect(blocked.status).toBe(400);
    expect(innerFetch).toHaveBeenCalledTimes(1);
  });

  it('serves list_courses via executeDirect when no Yuketang tab is open', async () => {
    const stored: Record<string, unknown> = { [BRIDGE_STORAGE_KEY]: { enabled: true, port: 24680, token: TOKEN } };
    const storage = {
      get: vi.fn(async (keys: string[]) => Object.fromEntries(keys.map(key => [key, stored[key]]))),
      set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(stored, items); }),
      remove: vi.fn(async (keys: string[]) => { for (const key of keys) delete stored[key]; }),
    };
    const sockets: TestSocket[] = [];
    const executeDirect = createBackgroundDirectExecutor({
      getCsrfToken: async () => 'csrftoken=safe-csrf',
      createClient: (_platform, opts) => ({
        listCourses: async () => {
          expect(opts.cookie).toBe('csrftoken=safe-csrf');
          return [{ id: 'c1', name: '数字信号处理', classroomId: 'cr1', term: '202601' }];
        },
      }),
    });
    const bridge = createBackgroundBridge({
      storage,
      createWebSocket: () => {
        const socket = new TestSocket();
        sockets.push(socket);
        return socket;
      },
      getExtensionVersion: () => '0.4.1',
      executeDirect,
    });
    await bridge.ensureConnected();
    sockets[0].open();
    sockets[0].receive({ type: 'auth_ok', version: 1 });

    // No tab registered at all -> falls back to Service Worker direct execution
    sockets[0].receive({ type: 'request', id: 'direct-1', action: 'list_courses', origin: CHANGJIANG });

    await vi.waitFor(() => expect(sockets[0].lastSent()).toEqual({
      type: 'response',
      id: 'direct-1',
      ok: true,
      action: 'list_courses',
      origin: CHANGJIANG,
      sourcePlatform: '长江雨课堂',
      courses: [{ id: 'c1', name: '数字信号处理', classroomId: 'cr1', term: '202601' }],
    }));
  });

  it('aborts in-flight executeDirect when the WebSocket disconnects', async () => {
    const stored: Record<string, unknown> = { [BRIDGE_STORAGE_KEY]: { enabled: true, port: 24680, token: TOKEN } };
    const storage = {
      get: vi.fn(async (keys: string[]) => Object.fromEntries(keys.map(key => [key, stored[key]]))),
      set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(stored, items); }),
      remove: vi.fn(async (keys: string[]) => { for (const key of keys) delete stored[key]; }),
    };
    const sockets: TestSocket[] = [];
    let observedSignal: AbortSignal | undefined;
    const bridge = createBackgroundBridge({
      storage,
      createWebSocket: () => {
        const socket = new TestSocket();
        sockets.push(socket);
        return socket;
      },
      getExtensionVersion: () => '0.4.1',
      executeDirect: async (_platform, _req, signal) => {
        observedSignal = signal;
        return await new Promise(() => {});
      },
    });
    await bridge.ensureConnected();
    sockets[0].open();
    sockets[0].receive({ type: 'auth_ok', version: 1 });
    sockets[0].receive({ type: 'request', id: 'direct-abort', action: 'list_courses', origin: CHANGJIANG });
    expect(observedSignal?.aborted).toBe(false);
    sockets[0].close();
    expect(observedSignal?.aborted).toBe(true);
  });
});
