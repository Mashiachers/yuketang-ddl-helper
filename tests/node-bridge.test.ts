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
import { createDemoFileBytes } from '../src/core/resources/demoResources';
import { readZipEntryNames } from '../src/core/resources/zip';
import { createBridgeDownloadFetch } from '../src/node/adapters';
import { createApplication, formatPublicError } from '../src/node/application';
import { BridgeOperationError, createBridgeServer } from '../src/node/bridgeServer';
import {
  bindBridgeExtensionOrigin, formatPairingCode, loadOrCreateBridgePairingState,
  parsePairingCode, resetBridgePairingState,
} from '../src/node/bridgeStore';
import { readConfig } from '../src/node/config';
import { createMcpServer } from '../src/node/mcpServer';
import {
  BRIDGE_AUTH_TIMEOUT_MS, BRIDGE_DISCOVERY_TIMEOUT_MS, BRIDGE_FETCH_TIMEOUT_MS,
  BRIDGE_HEARTBEAT_INTERVAL_MS, BRIDGE_MAX_FRAME_BYTES, BRIDGE_MAX_MATERIAL_BYTES,
  BRIDGE_REQUEST_TIMEOUT_MS, DEFAULT_BRIDGE_PORT, type BridgeDiscoverResourcesResult,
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
  vi.unstubAllGlobals();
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

const courseId = 'course-1';
const materialKey = courseId + ':pdf:notes';
const slideKey = courseId + ':image_slides:slides';
const materialUrl = origin + '/notes.pdf';
const cdn = 'https://yangtse-pri-ups.yuketang.cn';
const slideUrls = [cdn + '/slides/1.png', cdn + '/slides/2.png'];
const fixedTimestamp = '2026-12-01T08:30:00.000Z';

function resourceDiscovery(): BridgeDiscoverResourcesResult {
  const courseName = 'Signal Processing';
  const deadline = new Date(Date.now() + 3600_000).toISOString();
  const entity = { courseId, courseName, sourcePlatform, sourceUrl: origin + '/course/1' };
  const schedule = { ...entity, status: 'pending' as const, deadline };
  return {
    origin, sourcePlatform, syncedAt: fixedTimestamp, failedCourses: 0,
    courses: [{ id: courseId, name: courseName, sourcePlatform, sourceOrigin: origin }],
    materials: [
      { ...entity, id: 'notes', resourceKey: materialKey, title: 'Notes', type: 'pdf',
        downloadStatus: 'not_downloaded', downloadUrl: materialUrl, mimeType: 'application/pdf' },
      { ...entity, id: 'slides', resourceKey: slideKey, title: 'Slides', type: 'image_slides',
        downloadStatus: 'not_downloaded',
        slideImages: slideUrls.map((url, index) => ({ index: index + 1, url, mimeType: 'image/png' })).reverse() },
    ],
    assignments: [{ ...schedule, id: 'hw', resourceKey: courseId + ':assignment:hw', title: 'Homework', kind: 'homework' }],
    exams: [{ ...schedule, id: 'exam', resourceKey: courseId + ':exam:exam', title: 'Exam' }],
    announcements: [{ ...entity, id: 'notice', resourceKey: courseId + ':announcement:notice', title: 'Announcement' }],
  };
}

function reply(raw: Awaited<ReturnType<typeof connectRaw>>, request: RequestMessage, fields: object) {
  raw.sendJson({ id: request.id, action: request.action, type: 'response', ok: true, ...fields });
}

describe('Phase 2 wire protocol', () => {
  it('projects full and scoped discovery and filters optional URLs', async () => {
    const { bridge } = await startBridge();
    const raw = await authenticate(bridge);
    const token = parsePairingCode(bridge.pairingCode)!.token;
    const discovery = resourceDiscovery();
    Object.assign(discovery.courses[0], {
      name: 'Signal\t\r\nProcessing', teacher: 'Teacher\nOne', term: '2026\tFall',
      description: 'Line 1\r\nLine\t \u202e2\u0000', cookie: 'private-cookie', token,
      sourceUrl: origin + '/course/1',
    });
    Object.assign(discovery.materials[0], { chapterTitle: 'Lab\r\nOne', filename: 'Lab\tNotes.pdf',
      sourceUrl: 'https://external.example/notes.pdf', downloadUrl: materialUrl, metadata: { token },
    });
    Object.assign(discovery.materials[1], {
      downloadUrl: origin + '/download?%74oken=private-url-token',
      slideImages: [
        ...discovery.materials[1].slideImages!,
        ...['http://changjiang.yuketang.cn/image.png', origin + ':443/image.png',
          'https://user@changjiang.yuketang.cn/image.png', 'https://external.example/image.png',
          cdn + '/slides/3.png?' + token, cdn + '/slides/4.png?cookie=private-cookie',
          cdn + '/slides/5.png?e=1760000000&token=signed-cdn-value'].map((url, index) => ({ index: index + 3, url })),
      ],
    });
    discovery.assignments[0].summary = 'First\nSecond\u0001';
    discovery.announcements[0].content = 'Before\r\nAfter\u2066';
    for (const courseIds of [undefined, [courseId]]) {
      const result = bridge.discoverResources(origin, courseIds);
      const request = await raw.readJson();
      expect(request).toEqual({
        id: expect.any(String), type: 'request', action: 'discover_resources', origin,
        ...(courseIds ? { courseIds } : {}),
      });
      reply(raw, request, { discovery, token });
      const projected = await result;
      expect(projected).toMatchObject({
        origin, sourcePlatform, syncedAt: fixedTimestamp, failedCourses: 0,
        courses: [{ name: 'Signal Processing', teacher: 'Teacher One', term: '2026 Fall',
          description: 'Line 1\nLine 2', sourceUrl: origin + '/course/1' }],
        materials: [
          { chapterTitle: 'Lab One', filename: 'Lab Notes.pdf', downloadUrl: materialUrl, sourceUrl: undefined },
          { downloadUrl: undefined, slideImages: [{ url: slideUrls[1] }, { url: slideUrls[0] }, { url: cdn + '/slides/5.png?e=1760000000&token=signed-cdn-value' }] },
        ],
        assignments: [{ summary: 'First\nSecond' }], exams: [{ title: 'Exam' }],
        announcements: [{ content: 'Before\nAfter' }],
      });
      expect(JSON.stringify(projected)).not.toMatch(/private|external\.example/);
      expect(JSON.stringify(projected)).not.toContain(token);
    }
  });

  it('rejects unsafe IDs, malformed discovery, and credentials in projected text', async () => {
    const { bridge } = await startBridge();
    const raw = await authenticate(bridge);
    const token = parsePairingCode(bridge.pairingCode)!.token;
    for (const id of ['', 'a\nb', origin, token]) {
      await expect(bridge.discoverResources(origin, [id])).rejects.toMatchObject({ code: 'invalid-response' });
    }
    const discovery = resourceDiscovery();
    for (const invalid of [
      { ...discovery, origin: 'https://other.yuketang.cn' },
      { ...discovery, syncedAt: '2026-02-30T12:00:00Z' },
      { ...discovery, failedCourses: -1 },
      { ...discovery, exams: {} },
      { ...discovery, courses: [{ ...discovery.courses[0], name: 'Course ' + token }] },
      { ...discovery, assignments: [{ ...discovery.assignments[0], summary: 'Cookie: private-cookie' }] },
      { ...discovery, announcements: [{ ...discovery.announcements[0], content: 'to\u202eken=private-secret' }] },
    ]) {
      const result = bridge.discoverResources(origin);
      const failure = expect(result).rejects.toMatchObject({ code: 'invalid-response' });
      const request = await raw.readJson();
      expect(request.action).toBe('discover_resources');
      reply(raw, request, { discovery: invalid });
      await failure;
    }
  });

  it.each([
    ['discover_resources', BRIDGE_DISCOVERY_TIMEOUT_MS, (bridge: Awaited<ReturnType<typeof createBridgeServer>>, signal?: AbortSignal) =>
      bridge.discoverResources(origin, undefined, signal)],
    ['fetch_material_bytes', BRIDGE_FETCH_TIMEOUT_MS, (bridge: Awaited<ReturnType<typeof createBridgeServer>>, signal?: AbortSignal) =>
      bridge.fetchMaterialBytes(origin, materialUrl, signal)],
  ] as const)('cleans up cancelled and timed-out %s requests', async (action, timeout, call) => {
    const { bridge } = await startBridge();
    const raw = await authenticate(bridge);
    const abort = new AbortController();
    const failure = expect(call(bridge, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
    const cancelled = await raw.readJson();
    expect(cancelled.action).toBe(action);
    abort.abort();
    await failure;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const timedOut = expect(call(bridge)).rejects.toMatchObject({ code: 'bridge-timeout' });
    const request = await raw.readJson();
    expect(request).toMatchObject({ action });
    reply(raw, cancelled, {});
    await vi.advanceTimersByTimeAsync(timeout);
    await timedOut;
  });

  it('accepts canonical same-origin material bytes and rejects other URLs before sending', async () => {
    const { bridge } = await startBridge();
    const raw = await authenticate(bridge);
    for (const url of ['http://changjiang.yuketang.cn/notes.pdf', slideUrls[0], 'https://example.com/',
      origin + ':443/notes.pdf', 'https://user@changjiang.yuketang.cn/notes.pdf']) {
      await expect(bridge.fetchMaterialBytes(origin, url)).rejects.toMatchObject({ code: 'invalid-response' });
    }
    const result = bridge.fetchMaterialBytes(origin, materialUrl);
    const request = await raw.readJson();
    expect(request).toEqual({ id: expect.any(String), type: 'request', action: 'fetch_material_bytes', origin, url: materialUrl });
    const data = { status: 200, mimeType: 'application/pdf', bytesBase64: Buffer.from('%PDF-1.4\n').toString('base64') };
    reply(raw, request, data);
    expect(await result).toEqual(data);
  });

  it('rejects malformed base64, unsafe MIME metadata, wrong status/action and oversized bytes', async () => {
    const { bridge } = await startBridge();
    const raw = await authenticate(bridge);
    const valid = { status: 200, mimeType: 'application/pdf', bytesBase64: 'Zg==' };
    for (const changes of [
      { bytesBase64: '' }, { bytesBase64: 'Zg' }, { bytesBase64: 'Zh==' }, { bytesBase64: 'Z_==' },
      { bytesBase64: 'Zg==\n' }, { mimeType: 'application/pdf\r\nCookie: secret' }, { mimeType: 'not-a-mime-type' },
      { status: 206 }, { action: 'discover_resources' },
    ]) {
      const failure = expect(bridge.fetchMaterialBytes(origin, materialUrl)).rejects.toMatchObject({ code: 'invalid-response' });
      reply(raw, await raw.readJson(), { ...valid, ...changes });
      await failure;
    }
    const tooLarge = expect(bridge.fetchMaterialBytes(origin, materialUrl)).rejects.toMatchObject({ code: 'size-limit-exceeded' });
    reply(raw, await raw.readJson(), {
      ...valid, bytesBase64: Buffer.alloc(BRIDGE_MAX_MATERIAL_BYTES + 1).toString('base64'),
    });
    await tooLarge;
  });

  it('maps remote material errors into the shared downloader response contract', async () => {
    const { bridge } = await startBridge();
    const raw = await authenticate(bridge);
    const fetchImpl = createBridgeDownloadFetch(origin, bridge);
    for (const [code, status, headers] of [
      ['unauthorized', 401, {}], ['not-found', 404, {}],
      ['size-limit-exceeded', 200, { 'Content-Length': String(Number.MAX_SAFE_INTEGER) }],
      ['invalid-response', 200, { 'Content-Type': 'text/html' }],
      ['http-error', 502, {}],
    ] as const) {
      const result = fetchImpl(materialUrl);
      reply(raw, await raw.readJson(), { ok: false, errorCode: code });
      const response = await result;
      expect(response.status).toBe(status);
      for (const [key, value] of Object.entries(headers)) expect(response.headers.get(key)).toBe(value);
    }
    expect((await fetchImpl(materialUrl, { method: 'POST' })).status).toBe(405);
    expect((await fetchImpl(materialUrl, { body: 'data' })).status).toBe(405);
    expect((await fetchImpl('https://external.example/')).status).toBe(400);
    expect((await fetchImpl(origin + ':443/notes.pdf')).status).toBe(400);
    expect((await createBridgeDownloadFetch(origin, { listCourses: bridge.listCourses })(materialUrl)).status).toBe(501);
  });
});

describe('Phase 2 application and MCP bridge mode', () => {
  it('keeps list-only, scoped and full sync paths distinct across all nine tools', async () => {
    const { bridge, stateDir } = await startBridge();
    const raw = await authenticate(bridge);
    const { default: sharp } = await import('sharp');
    const png = await sharp({ create: { width: 12, height: 8, channels: 4, background: 'white' } }).png().toBuffer();
    const cdnFetch = vi.fn<typeof fetch>(async () => new Response(png, { headers: { 'Content-Type': 'image/png' } }));
    vi.stubGlobal('fetch', cdnFetch);

    const outputDir = join(stateDir, 'output');
    const app = createApplication({ origin, bridge, stateDir, outputDir });
    const server = createMcpServer(app);
    const client = new Client({ name: 'phase-two-bridge-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    cleanups.push(async () => { await client.close(); await server.close(); });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const tools = await client.listTools();
    expect(tools.tools).toHaveLength(9);

    const call = (name: string, args?: Record<string, unknown>) => client.callTool({ name, arguments: args });
    const data = (result: Awaited<ReturnType<typeof call>>) =>
      (result.structuredContent as { data?: unknown } | undefined)?.data;
    const courses = Array.from({ length: 72 }, (_, index) => ({ id: 'course-' + (index + 1), name: 'Course ' + (index + 1) }));
    const discovery = resourceDiscovery();
    const secondId = 'course-72';
    const otherCourse = { ...discovery.courses[0], id: secondId, name: 'Last Course' };
    const sendCourseList = async () => {
      const request = await raw.readJson();
      expect(request).toMatchObject({ action: 'list_courses', origin });
      reply(raw, request, { origin, sourcePlatform, courses });
    };
    const sendDiscovery = async (ids?: string[], data = discovery) => {
      const request = await raw.readJson();
      expect(request).toEqual({
        type: 'request', id: expect.any(String), action: 'discover_resources', origin,
        ...(ids ? { courseIds: ids } : {}),
      });
      reply(raw, request, { discovery: data });
    };
    const pdf = Buffer.from(createDemoFileBytes(discovery.materials[0]).bytes);
    const sendPdf = async (fields: object = {}) => {
      const request = await raw.readJson();
      expect(request).toMatchObject({ action: 'fetch_material_bytes', origin, url: materialUrl });
      reply(raw, request, { status: 200, mimeType: 'application/pdf', bytesBase64: pdf.toString('base64'), ...fields });
    };

    expect((await call('get_sync_status')).structuredContent).toMatchObject({ data: { lastSyncedAt: null, knownMaterials: 0 } });
    const initialList = call('list_courses');
    await sendCourseList();
    expect(data(await initialList)).toHaveLength(72);
    expect((await call('get_course', { courseId: secondId })).structuredContent).toMatchObject({ data: { id: secondId } });
    expect(await call('list_course_materials', { courseId: 'missing' })).toMatchObject({
      isError: true, content: [{ text: 'course-not-found' }],
    });

    const materials = call('list_course_materials', { courseId });
    await sendDiscovery([courseId]);
    expect(data(await materials)).toHaveLength(2);
    expect(data(await call('list_courses'))).toHaveLength(72);
    expect((await call('list_assignments', { courseId })).structuredContent).toMatchObject({
      data: { assignments: [{ title: 'Homework' }], exams: [{ title: 'Exam' }] },
    });

    const differentCourse = call('list_assignments', { courseId: secondId });
    await sendDiscovery([secondId], {
      ...discovery, courses: [otherCourse], materials: [], exams: [], announcements: [],
      assignments: [{ ...discovery.assignments[0], courseId: secondId, resourceKey: secondId + ':assignment:hw', title: 'Last Course Homework' }],
    });
    expect((await differentCourse).structuredContent).toMatchObject({
      data: { assignments: [{ title: 'Last Course Homework' }], exams: [] },
    });

    for (const code of ['not-found', 'size-limit-exceeded', 'unauthorized', 'yuketang-tab-not-open', 'bridge-offline']) {
      const rejected = call('download_material', { courseId, resourceKey: materialKey });
      await sendPdf({ ok: false, errorCode: code });
      expect(await rejected).toMatchObject({ isError: true, content: [{ text: code }] });
    }
    const pendingPdf = call('download_material', { courseId, resourceKey: materialKey });
    await sendPdf();
    const downloadedPdf = data(await pendingPdf) as { path: string };
    expect(downloadedPdf.path).toContain(outputDir);
    expect(await readFile(downloadedPdf.path)).toEqual(pdf);

    const downloadedSlides = data(await call('download_material', { courseId, resourceKey: slideKey })) as { path: string };
    expect(downloadedSlides.path).toContain(outputDir);
    const merged = (await readFile(downloadedSlides.path)).toString('latin1');
    expect(merged).toMatch(/^%PDF-1\.4/);
    expect(merged).toContain('/Count 2');
    expect(cdnFetch.mock.calls.map(([url]) => String(url))).toEqual(slideUrls);
    for (const [, init] of cdnFetch.mock.calls) {
      expect(init).toMatchObject({ method: 'GET', credentials: 'omit' });
      expect([...new Headers(init?.headers)]).toEqual([]);
    }
    expect((await call('get_sync_status')).structuredContent).toMatchObject({
      data: { knownMaterials: 2, downloadedMaterials: 2, failedMaterials: 0 },
    });

    const exportResult = call('export_course', { courseId, includeFiles: true });
    await sendPdf();
    const exported = data(await exportResult) as { path: string };
    expect(exported.path).toContain(outputDir);
    const entries = readZipEntryNames(await readFile(exported.path));
    for (const entry of ['Notes.pdf', 'Slides.pdf', 'manifest.json']) {
      expect(entries.some(name => name.endsWith('/' + entry))).toBe(true);
    }

    const fullDiscovery = { ...discovery, courses: courses.map(course => ({ ...course, sourceOrigin: origin, sourcePlatform })) };
    const deadlines = call('get_upcoming_deadlines');
    await sendDiscovery(undefined, fullDiscovery);
    expect((await deadlines).structuredContent).toMatchObject({
      data: [{ title: 'Homework' }, { title: 'Exam' }],
    });
    expect(data(await call('get_upcoming_deadlines'))).toHaveLength(2);
    const changes = call('get_changes_since', { since: '2026-01-01T00:00:00Z' });
    await sendDiscovery(undefined, fullDiscovery);
    expect((await changes).structuredContent).toMatchObject({
      data: { newMaterials: [{ resourceKey: materialKey }, { resourceKey: slideKey }],
        upcomingAssignments: [{ title: 'Homework' }], upcomingExams: [{ title: 'Exam' }] },
    });
    const refreshed = call('get_course', { courseId, refresh: true });
    await sendCourseList();
    expect((await refreshed).structuredContent).toMatchObject({ data: { id: courseId } });
    const rehydrated = call('list_course_materials', { courseId });
    await sendDiscovery([courseId]);
    expect(data(await rehydrated)).toHaveLength(2);
  }, 15_000);

  it('supports bridges implementing only the Phase 1 listCourses contract', async () => {
    const stateDir = await stateDirectory();
    const listCourses = vi.fn(async () => ({ origin, sourcePlatform, courses: [{ id: courseId, name: 'Course One' }] }));
    const app = createApplication({ origin, stateDir, outputDir: join(stateDir, 'output'), bridge: { listCourses } });
    await expect(app.run('list_course_materials', { courseId })).resolves.toEqual([]);
    await expect(app.run('list_courses')).resolves.toMatchObject([{ id: courseId }]);
    expect(listCourses).toHaveBeenCalledTimes(1);
  });

  it('recovers stale bridge.json.lock files (expired timestamp or dead PID) automatically', async () => {
    const stateDir = await stateDirectory();
    await loadOrCreateBridgePairingState(stateDir);
    const lockPath = join(stateDir, 'bridge.json.lock');
    // Stale by timestamp (> 30s ago)
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, ts: Date.now() - 60_000 }), 'utf8');
    const recovered1 = await loadOrCreateBridgePairingState(stateDir);
    expect(recovered1.port).toBe(DEFAULT_BRIDGE_PORT);
    // Stale by dead PID
    await writeFile(lockPath, JSON.stringify({ pid: 999_999_999, ts: Date.now() }), 'utf8');
    const recovered2 = await resetBridgePairingState(stateDir);
    expect(recovered2.token).not.toBe(recovered1.token);
  });

  it('unmasks WebSocket payloads cleanly across unaligned TCP chunks with the 32-bit XOR fast path', async () => {
    const { bridge } = await startBridge();
    const raw = await authenticate(bridge);
    const pending = bridge.listCourses(origin);
    const request = await raw.readJson();
    // Construct a payload with non-4-byte-aligned length and split across odd TCP chunk sizes (1, 3, 7, 13, rest)
    const courses = Array.from({ length: 40 }, (_, i) => ({
      id: `course-${i + 1}`,
      name: `信号与系统第${i + 1}讲-ABC`,
    }));
    const payload = Buffer.from(JSON.stringify({
      type: 'response', id: request.id, action: 'list_courses', ok: true,
      origin, sourcePlatform, courses,
    }), 'utf8');
    const mask = randomBytes(4);
    const header = Buffer.alloc(4 + 4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
    mask.copy(header, 4);
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
    const wire = Buffer.concat([header, masked]);
    const cuts = [1, 4, 7, 11, 24, 57, wire.length];
    let prev = 0;
    for (const cut of cuts) {
      raw.socket.write(wire.subarray(prev, cut));
      prev = cut;
    }
    const result = await pending;
    expect(result.courses).toHaveLength(40);
    expect(result.courses[39]).toEqual({ id: 'course-40', name: '信号与系统第40讲-ABC' });
  });
});
