import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBackgroundBridge, parsePairingCode } from '../src/background/bridgeClient';
import { startBridgeTabClient } from '../src/content/bridgeTab';
import { YuketangApiError } from '../src/core/api/client';
import {
  BRIDGE_REQUEST_TIMEOUT_MS,
  BRIDGE_STORAGE_KEY,
  BRIDGE_TAB_PORT_NAME,
} from '../src/types/bridge';

const MAIN = 'https://www.yuketang.cn';
const CHANGJIANG = 'https://changjiang.yuketang.cn';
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
const responseError = (id: string, errorCode: string) => ({ type: 'response', id, action: 'list_courses', ok: false, errorCode });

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

  it('rejects missing tabs and actions outside the phase 1 whitelist', async () => {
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
    const client = startBridgeTabClient({ getOrigin: () => MAIN, getCookie, connect, createClient, isRuntimeAvailable });
    return { client, connect, ports, listCourses, createClient, getCookie, isRuntimeAvailable };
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
});
