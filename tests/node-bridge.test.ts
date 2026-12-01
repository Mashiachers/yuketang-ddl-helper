import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectPlatform } from '../src/core/platform/detector';
import { createApplication, formatPublicError } from '../src/node/application';
import { BridgeOperationError, createBridgeServer } from '../src/node/bridgeServer';
import {
  bindBridgeExtensionOrigin, formatPairingCode, loadOrCreateBridgePairingState,
  parsePairingCode, resetBridgePairingState,
} from '../src/node/bridgeStore';
import { readConfig } from '../src/node/config';
import { createMcpServer } from '../src/node/mcpServer';
import {
  BRIDGE_AUTH_TIMEOUT_MS, BRIDGE_HEARTBEAT_INTERVAL_MS, BRIDGE_MAX_FRAME_BYTES,
  BRIDGE_REQUEST_TIMEOUT_MS, DEFAULT_BRIDGE_PORT,
} from '../src/types/bridge';

const origin = 'https://changjiang.yuketang.cn';
const sourcePlatform = detectPlatform(origin)!.label;
const extensionOrigin = 'chrome-extension://' + 'a'.repeat(32);
const otherExtensionOrigin = 'chrome-extension://' + 'b'.repeat(32);
const temps: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

async function stateDirectory() {
  const dir = await mkdtemp(join(tmpdir(), 'yuketang-bridge-test-'));
  temps.push(dir);
  return join(dir, 'state');
}

async function startBridge() {
  const stateDir = await stateDirectory();
  const bridge = await createBridgeServer({ stateDir, port: 0 });
  cleanups.push(bridge.close);
  return { bridge, stateDir };
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
  await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

function clientFrame(body: Buffer, opcode = 1, final = true): Buffer {
  const sizeBytes = body.length < 126 ? 0 : body.length <= 65535 ? 2 : 8;
  const header = Buffer.alloc(2 + sizeBytes + 4);
  header[0] = (final ? 0x80 : 0) | opcode;
  header[1] = 0x80 | (sizeBytes === 0 ? body.length : sizeBytes === 2 ? 126 : 127);
  if (sizeBytes === 2) header.writeUInt16BE(body.length, 2);
  if (sizeBytes === 8) header.writeBigUInt64BE(BigInt(body.length), 2);
  const key = randomBytes(4);
  key.copy(header, 2 + sizeBytes);
  const masked = body.map((byte, i) => byte ^ key[i & 3]);
  return Buffer.concat([header, masked]);
}

type RequestMessage = { type: 'request'; id: string; action: 'list_courses'; origin: string };

async function connectRaw(port: number, requestOrigin = extensionOrigin, path = '/bridge') {
  const socket: Socket = createConnection({ host: '127.0.0.1', port });
  cleanups.push(() => { socket.destroy(); });
  const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
  const stream = socket[Symbol.asyncIterator]();
  let buffered: Buffer = Buffer.alloc(0);

  async function readMore() {
    const result = await stream.next();
    if (result.done) throw new Error('Bridge closed before the response was complete');
    buffered = Buffer.concat([buffered, result.value]);
  }

  async function readBytes(size: number) {
    while (buffered.length < size) await readMore();
    const data = buffered.subarray(0, size);
    buffered = buffered.subarray(size);
    return data;
  }

  async function readFrame() {
    const [op, size] = await readBytes(2);
    expect(op & 0xf0).toBe(0x80);
    expect(size & 0x80).toBe(0);
    const length = size < 126 ? size
      : size === 126 ? (await readBytes(2)).readUInt16BE() : Number((await readBytes(8)).readBigUInt64BE());
    return { opcode: op & 0xf, body: await readBytes(length) };
  }

  await once(socket, 'connect');
  socket.write([
    'GET ' + path + ' HTTP/1.1', 'Host: 127.0.0.1:' + port,
    'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: ' + randomBytes(16).toString('base64'), 'Origin: ' + requestOrigin, '', '',
  ].join('\r\n'));
  while (buffered.indexOf('\r\n\r\n') === -1) await readMore();
  const headers = (await readBytes(buffered.indexOf('\r\n\r\n') + 4)).toString();
  return {
    socket, closed, headers, readFrame,
    async readJson() {
      const { opcode, body } = await readFrame();
      expect(opcode).toBe(1);
      return JSON.parse(body.toString());
    },
    async readCloseCode() {
      const { opcode, body } = await readFrame();
      expect(opcode).toBe(8);
      return body.readUInt16BE();
    },
    sendJson(message: object) { socket.write(clientFrame(Buffer.from(JSON.stringify(message)))); },
  };
}

async function authenticate(bridge: Awaited<ReturnType<typeof createBridgeServer>>) {
  const raw = await connectRaw(bridge.port);
  expect(raw.headers).toMatch(/^HTTP\/1.1 101 /);
  const state = parsePairingCode(bridge.pairingCode)!;
  expect(state.port).toBe(bridge.port);
  raw.sendJson({ type: 'auth', version: 1, token: state.token });
  expect(await raw.readJson()).toEqual({ type: 'auth_ok', version: 1 });
  expect(bridge.isConnected()).toBe(true);
  return raw;
}

function sendCourses(raw: Awaited<ReturnType<typeof connectRaw>>, request: RequestMessage) {
  raw.sendJson({
    type: 'response', id: request.id, ok: true, action: request.action, origin, sourcePlatform,
    courses: [{
      id: 'course-1', name: '数字信号处理\n(秋)', classroomId: 'room-1',
      cookie: 'private-cookie', token: 'private-token', url: 'https://changjiang.yuketang.cn/?token=private-url-token',
    }],
  });
}

describe('local pairing configuration', () => {
  it('round-trips pairing codes and rejects malformed input', () => {
    const token = 'Az-_'.repeat(8);
    for (const port of [1024, 65535]) {
      const state = { port, token };
      expect(parsePairingCode(formatPairingCode(state))).toEqual(state);
    }
    for (const bad of [
      'ykt2:1024:' + token, 'ykt1:1023:' + token, 'ykt1:65536:' + token,
      'ykt1:01234:' + token, 'ykt1:1e4:' + token, 'ykt1:1024:' + token + '=',
      'ykt1:1024:' + token.slice(1), 'ykt1:1024:' + 'a'.repeat(129),
      'ykt1:1024:' + token + '\n', ' ykt1:1024:' + token,
    ]) expect(parsePairingCode(bad)).toBeNull();
    expect(() => formatPairingCode({ port: 0, token })).toThrow('Invalid bridge pairing state');
  });

  it('creates once under contention, updates the port, binds one origin, and resets the token', async () => {
    const stateDir = await stateDirectory();
    const [first, concurrent] = await Promise.all([
      loadOrCreateBridgePairingState(stateDir), loadOrCreateBridgePairingState(stateDir),
    ]);
    expect(first).toEqual(concurrent);
    expect(first.port).toBe(DEFAULT_BRIDGE_PORT);
    expect(Buffer.from(first.token, 'base64url')).toHaveLength(32);
    const file = join(stateDir, 'bridge.json');
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(first);
    if (process.platform !== 'win32') {
      expect((await stat(stateDir)).mode & 0o777).toBe(0o700);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }

    const port = 25001;
    expect(await loadOrCreateBridgePairingState(stateDir, port)).toMatchObject({ port, token: first.token });
    expect(await bindBridgeExtensionOrigin(stateDir, extensionOrigin)).toMatchObject({
      pairedExtensionOrigin: extensionOrigin, port, token: first.token,
    });
    await expect(bindBridgeExtensionOrigin(stateDir, otherExtensionOrigin)).rejects.toThrow('Unable to update');
    const reset = await resetBridgePairingState(stateDir);
    expect(reset.port).toBe(port);
    expect(reset.token).not.toBe(first.token);
    expect(reset).not.toHaveProperty('pairedExtensionOrigin');
    await expect(bindBridgeExtensionOrigin(stateDir, extensionOrigin, first.token)).rejects.toThrow('Unable to update');

    await writeFile(file, '{broken');
    const recovered = await loadOrCreateBridgePairingState(stateDir, port);
    expect(recovered.token).not.toBe(reset.token);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(recovered);
    expect(await readdir(stateDir)).toEqual(['bridge.json']);
  });

  it('enables bridge through either environment setting and validates the port', () => {
    expect(readConfig({})).toMatchObject({ bridge: false, bridgePort: undefined });
    expect(readConfig({ YUKETANG_AUTH_MODE: 'bridge' }).bridge).toBe(true);
    expect(readConfig({ YUKETANG_BRIDGE: '1', YUKETANG_BRIDGE_PORT: '65535' })).toMatchObject({
      bridge: true, bridgePort: 65535,
    });
    for (const port of ['', '0', '1e4', '65536', '1024.0', ' 1024', '1024\n']) {
      expect(() => readConfig({ YUKETANG_BRIDGE_PORT: port })).toThrow('YUKETANG_BRIDGE_PORT must be an integer');
    }
  });
});

describe('loopback WebSocket bridge', () => {
  it('rejects plain HTTP and disallowed WebSocket handshakes with no CORS headers', async () => {
    const { bridge } = await startBridge();
    const response = await fetch('http://127.0.0.1:' + bridge.port + '/bridge', { headers: { Origin: origin } });
    expect(response.status).toBe(403);
    expect(response.headers.has('access-control-allow-origin')).toBe(false);
    expect(await response.text()).toBe('');
    const badOrigin = await connectRaw(bridge.port, origin);
    expect(badOrigin.headers).toBe('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    const badPath = await connectRaw(bridge.port, extensionOrigin, '/bridge?query=1');
    expect(badPath.headers).toMatch(/^HTTP\/1.1 403 /);
  });

  it('rejects an invalid token, persists the first valid origin, and rejects other extension origins', async () => {
    const { bridge, stateDir } = await startBridge();
    const wrong = await connectRaw(bridge.port);
    wrong.sendJson({ type: 'auth', version: 1, token: 'x' });
    expect(await wrong.readJson()).toEqual({ type: 'auth_error', errorCode: 'bridge-auth-failed' });
    expect(await wrong.readCloseCode()).toBe(1008);
    await wrong.closed;
    expect(bridge.isConnected()).toBe(false);

    await authenticate(bridge);
    expect(await loadOrCreateBridgePairingState(stateDir)).toMatchObject({ pairedExtensionOrigin: extensionOrigin });
    const denied = await connectRaw(bridge.port, otherExtensionOrigin);
    expect(denied.headers).toMatch(/^HTTP\/1.1 403 /);
    const wrongSameLength = await connectRaw(bridge.port);
    wrongSameLength.sendJson({ type: 'auth', version: 1, token: '!'.repeat(parsePairingCode(bridge.pairingCode)!.token.length) });
    expect(await wrongSameLength.readJson()).toEqual({ type: 'auth_error', errorCode: 'bridge-auth-failed' });
    expect(await wrongSameLength.readCloseCode()).toBe(1008);
    expect(bridge.isConnected()).toBe(true);
  });

  it.each([['unmasked', 1002], ['oversized', 1009]] as const)('rejects a %s client frame', async (kind, code) => {
    const { bridge } = await startBridge();
    const raw = await connectRaw(bridge.port);
    const header = kind === 'unmasked' ? Buffer.of(0x81, 0) : Buffer.alloc(14);
    if (kind === 'oversized') {
      header.set([0x81, 0xff]);
      header.writeBigUInt64BE(BigInt(BRIDGE_MAX_FRAME_BYTES) + 1n, 2);
    }
    raw.socket.write(header);
    expect(await raw.readCloseCode()).toBe(code);
    await raw.closed;
  });

  it('handles split and fragmented text, control ping/pong, and a masked close', async () => {
    const { bridge } = await startBridge();
    const raw = await connectRaw(bridge.port);
    const auth = Buffer.from(JSON.stringify({ type: 'auth', version: 1, token: parsePairingCode(bridge.pairingCode)!.token }));
    const first = clientFrame(auth.subarray(0, 20), 1, false);
    raw.socket.write(first.subarray(0, 1));
    raw.socket.write(Buffer.concat([
      first.subarray(1),
      clientFrame(Buffer.from('ping payload'), 9),
      clientFrame(auth.subarray(20), 0),
    ]));
    const pong = await raw.readFrame();
    expect(pong.opcode).toBe(10);
    expect(pong.body.toString()).toBe('ping payload');
    expect(await raw.readJson()).toEqual({ type: 'auth_ok', version: 1 });
    raw.socket.write(clientFrame(Buffer.of(3, 232), 8));
    expect(await raw.readCloseCode()).toBe(1000);
    await raw.closed;
    expect(bridge.isConnected()).toBe(false);
  });

  it('caps aggregate fragmented messages', async () => {
    const { bridge } = await startBridge();
    const raw = await authenticate(bridge);
    raw.socket.write(clientFrame(Buffer.alloc(BRIDGE_MAX_FRAME_BYTES), 1, false));
    raw.socket.write(clientFrame(Buffer.of(0x20), 0));
    expect(await raw.readCloseCode()).toBe(1009);
  });

  it('expires unauthenticated sockets and requires a matching heartbeat response', async () => {
    const { bridge } = await startBridge();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const silent = await connectRaw(bridge.port);
    await vi.advanceTimersByTimeAsync(BRIDGE_AUTH_TIMEOUT_MS);
    expect(await silent.readJson()).toEqual({ type: 'auth_error', errorCode: 'bridge-auth-failed' });
    expect(await silent.readCloseCode()).toBe(1008);

    const peer = await authenticate(bridge);
    await vi.advanceTimersByTimeAsync(BRIDGE_HEARTBEAT_INTERVAL_MS);
    const ping = await peer.readJson();
    expect(ping).toMatchObject({ type: 'ping', ts: expect.any(Number) });
    peer.sendJson({ type: 'pong', ts: ping.ts });
    peer.socket.write(clientFrame(Buffer.from('barrier'), 9));
    expect((await peer.readFrame()).opcode).toBe(10);
    await vi.advanceTimersByTimeAsync(BRIDGE_HEARTBEAT_INTERVAL_MS);
    expect(await peer.readJson()).toMatchObject({ type: 'ping' });
    await vi.advanceTimersByTimeAsync(BRIDGE_HEARTBEAT_INTERVAL_MS);
    expect(await peer.readCloseCode()).toBe(1008);
  });

  it('returns only projected course fields from a matching response', async () => {
    const { bridge } = await startBridge();
    const raw = await authenticate(bridge);
    const result = bridge.listCourses(origin);
    const request: RequestMessage = await raw.readJson();
    expect(request).toEqual({ type: 'request', id: expect.any(String), action: 'list_courses', origin });
    raw.sendJson({ type: 'response', id: 'unrelated', ok: false, action: 'list_courses', errorCode: 'unauthorized' });
    sendCourses(raw, request);
    expect(await result).toEqual({
      origin, sourcePlatform, courses: [{ id: 'course-1', name: '数字信号处理 (秋)', classroomId: 'room-1' }],
    });
  });

  it('reports offline, remote, invalid-response, cancellation, and timeout errors', async () => {
    const { bridge } = await startBridge();
    await expect(bridge.listCourses(origin)).rejects.toMatchObject({ code: 'bridge-offline' });
    const raw = await authenticate(bridge);

    for (const code of ['yuketang-tab-not-open', 'unauthorized', 'bridge-unsupported-action', 'unknown-secret']) {
      const result = bridge.listCourses(origin);
      const failure = expect(result).rejects.toMatchObject({
        code: code === 'unknown-secret' ? 'invalid-response' : code,
      });
      const request = await raw.readJson();
      raw.sendJson({ ...request, type: 'response', ok: false, errorCode: code });
      await failure;
    }
    for (const response of [
      { origin: origin + '/path', courses: [] },
      { origin, courses: [{ id: 'course', name: 'Cookie: private-cookie' }] },
      { origin, courses: [{ id: 123, name: 'Course' }] },
    ]) {
      const result = bridge.listCourses(origin);
      const failure = expect(result).rejects.toMatchObject({ code: 'invalid-response' });
      const request = await raw.readJson();
      raw.sendJson({ ...request, type: 'response', ok: true, sourcePlatform, ...response });
      await failure;
    }

    const abort = new AbortController();
    const cancelled = bridge.listCourses(origin, abort.signal);
    const failure = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    await raw.readJson();
    abort.abort('private abort reason');
    await failure;
    await expect(bridge.listCourses(origin, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const result = bridge.listCourses(origin);
      const timedOut = expect(result).rejects.toMatchObject({ code: 'bridge-timeout' });
      await raw.readJson();
      await vi.advanceTimersByTimeAsync(BRIDGE_REQUEST_TIMEOUT_MS);
      await timedOut;
    } finally {
      vi.useRealTimers();
    }
  });

  it('replaces an authenticated peer and rejects its in-flight requests', async () => {
    const { bridge } = await startBridge();
    const first = await authenticate(bridge);
    const result = bridge.listCourses(origin);
    const disconnected = expect(result).rejects.toMatchObject({ code: 'bridge-offline' });
    await first.readJson();
    const second = await authenticate(bridge);
    expect(await first.readCloseCode()).toBe(1000);
    await disconnected;
    const next = bridge.listCourses(origin);
    sendCourses(second, await second.readJson());
    expect((await next).courses).toHaveLength(1);
  });
});

describe('application and MCP bridge mode', () => {
  it('lists courses and reports sync status without a Cookie', async () => {
    const { bridge, stateDir } = await startBridge();
    const app = createApplication({ origin, bridge, stateDir, outputDir: join(stateDir, 'output') });
    const server = createMcpServer(app);
    const client = new Client({ name: 'bridge-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    cleanups.push(async () => { await client.close(); await server.close(); });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const offline = await client.callTool({ name: 'list_courses' });
    expect(offline).toMatchObject({
      isError: true, content: [{ type: 'text', text: 'bridge-offline' }],
    });
    const raw = await authenticate(bridge);
    const result = client.callTool({ name: 'list_courses' });
    sendCourses(raw, await raw.readJson());
    expect((await result).structuredContent).toEqual({
      data: [{ id: 'course-1', name: '数字信号处理 (秋)', classroomId: 'room-1', sourceOrigin: origin, sourcePlatform }],
    });
    const status = await client.callTool({ name: 'get_sync_status' });
    expect(status.structuredContent).toEqual({
      data: { origin, sourcePlatform, lastSyncedAt: expect.any(String), knownMaterials: 0, downloadedMaterials: 0, failedMaterials: 0 },
    });
    const refreshed = client.callTool({ name: 'list_courses', arguments: { refresh: true } });
    const request = await raw.readJson();
    raw.sendJson({ ...request, type: 'response', ok: false, errorCode: 'yuketang-tab-not-open' });
    expect(await refreshed).toMatchObject({
      isError: true, content: [{ type: 'text', text: 'yuketang-tab-not-open' }],
    });
  });

  it('formats public codes without propagating messages or unrecognized codes', () => {
    expect(formatPublicError(new BridgeOperationError('bridge-auth-failed'))).toBe('bridge-auth-failed');
    expect(formatPublicError({ code: 'unauthorized', message: 'private' })).toBe('unauthorized');
    expect(formatPublicError({ code: 'private', message: 'private' })).toBe('operation-failed');
  });
});
