import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { detectPlatform } from '../core/platform/detector';
import { redactCredentialText } from '../core/resources/naming';
import type { CourseInfo } from '../types';
import {
  BRIDGE_AUTH_TIMEOUT_MS, BRIDGE_HEARTBEAT_INTERVAL_MS, BRIDGE_MAX_FRAME_BYTES,
  BRIDGE_PROTOCOL_VERSION, BRIDGE_REQUEST_TIMEOUT_MS, BRIDGE_WS_PATH,
  type BridgeErrorCode, type BridgeListCoursesResult, type BridgeServerMessage,
} from '../types/bridge';
import {
  bindBridgeExtensionOrigin, formatPairingCode, isBridgeExtensionOrigin, loadOrCreateBridgePairingState,
} from './bridgeStore';

const websocketGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const forbidden = 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
const responseErrorCodes: ReadonlySet<string> = new Set<BridgeErrorCode>([
  'bridge-offline', 'bridge-auth-failed', 'bridge-timeout', 'bridge-unsupported-action',
  'yuketang-tab-not-open', 'unauthorized', 'network-error', 'http-error', 'invalid-response',
]);

function rejectHttp(_: IncomingMessage, response: ServerResponse): void {
  response.writeHead(403, { 'Content-Length': '0', Connection: 'close' }).end();
}

function rejectUpgrade(socket: Duplex): void {
  socket.end(forbidden, () => socket.destroy());
}

export class BridgeOperationError extends Error {
  constructor(readonly code: BridgeErrorCode) {
    super(code);
    this.name = 'BridgeOperationError';
  }
}

interface ClientFrame {
  opcode: number;
  final: boolean;
  body: Buffer;
}

function serverFrame(opcode: number, body: Buffer): Buffer {
  const length = body.length;
  const header = Buffer.allocUnsafe(length < 126 ? 2 : length <= 65535 ? 4 : 10);
  header[0] = 0x80 | opcode;
  if (header.length === 2) {
    header[1] = length;
  } else if (header.length === 4) {
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, body]);
}

class ClientFrameReader {
  private readonly header = Buffer.allocUnsafe(14);
  private headerBytes = 0;
  private frame?: ClientFrame;
  private frameBytes = 0;

  constructor(
    private readonly receive: (frame: ClientFrame) => boolean,
    private readonly fail: (code: number) => void,
  ) {}

  private createFrame(lengthBytes: number): ClientFrame | undefined {
    const first = this.header[0];
    const opcode = first & 0xf;
    const final = (first & 0x80) !== 0;
    const length = this.header[1] & 0x7f;
    if ((first & 0x70) !== 0 || !(this.header[1] & 0x80) ||
        ![0, 1, 2, 8, 9, 10].includes(opcode) || (opcode >= 8 && (!final || length > 125))) {
      this.fail(1002);
      return;
    }

    const size = lengthBytes === 0 ? BigInt(length) : lengthBytes === 2
      ? BigInt(this.header.readUInt16BE(2)) : this.header.readBigUInt64BE(2);
    if ((lengthBytes === 2 && size < 126n) || (lengthBytes === 8 && (size <= 65535n || size >= 2n ** 63n))) {
      this.fail(1002);
      return;
    }
    if (size > BRIDGE_MAX_FRAME_BYTES) {
      this.fail(1009);
      return;
    }
    return { opcode, final, body: Buffer.allocUnsafe(Number(size)) };
  }

  push(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      if (this.headerBytes < 2) {
        const copied = chunk.copy(this.header, this.headerBytes, offset, offset + 2 - this.headerBytes);
        offset += copied;
        this.headerBytes += copied;
        if (this.headerBytes < 2) return;
        // An unmasked frame has no mask key to wait for.
        if (!(this.header[1] & 0x80)) return this.fail(1002);
      }

      const length = this.header[1] & 0x7f;
      const lengthBytes = length < 126 ? 0 : length === 126 ? 2 : 8;
      const maskOffset = 2 + lengthBytes;
      const headerSize = maskOffset + 4;
      if (!this.frame) {
        const copied = chunk.copy(this.header, this.headerBytes, offset, offset + headerSize - this.headerBytes);
        offset += copied;
        this.headerBytes += copied;
        if (this.headerBytes < headerSize) return;
        this.frame = this.createFrame(lengthBytes);
        if (!this.frame) return;
      }

      const frame = this.frame;
      const copied = Math.min(chunk.length - offset, frame.body.length - this.frameBytes);
      for (let i = 0; i < copied; i++) {
        const position = this.frameBytes + i;
        frame.body[position] = chunk[offset + i] ^ this.header[maskOffset + (position & 3)];
      }
      offset += copied;
      this.frameBytes += copied;
      if (this.frameBytes < frame.body.length) return;
      this.frame = undefined;
      this.frameBytes = 0;
      this.headerBytes = 0;
      if (!this.receive(frame)) return;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseMessage(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
}

function validCloseCode(code: number): boolean {
  return (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) ||
    (code >= 3000 && code <= 4999);
}

function projectResponse(
  message: Record<string, unknown>, origin: string, pairingToken: string,
): BridgeListCoursesResult {
  const invalid = () => new BridgeOperationError('invalid-response');
  if (message.action !== 'list_courses') throw invalid();
  if (message.ok === false) {
    if (typeof message.errorCode !== 'string' || !responseErrorCodes.has(message.errorCode)) throw invalid();
    throw new BridgeOperationError(message.errorCode as BridgeErrorCode);
  }
  const platform = typeof message.origin === 'string' ? detectPlatform(message.origin) : null;
  if (message.ok !== true || message.origin !== origin || platform?.origin !== origin ||
      typeof message.sourcePlatform !== 'string' || !message.sourcePlatform.trim() ||
      !Array.isArray(message.courses)) throw invalid();

  const safeId = (value: unknown): value is string =>
    typeof value === 'string' && !!value.trim() && value.isWellFormed() &&
    !/[\p{Cc}\u202a-\u202e\u2066-\u2069]|(?:\/\/)[^\s/]*@/u.test(value) &&
    !value.includes('://') && !value.includes(pairingToken) && redactCredentialText(value) === value;
  const cleanText = (value: unknown): string | undefined => {
    if (typeof value !== 'string' || !value.isWellFormed()) return undefined;
    const normalized = value.replace(/[\t\r\n]+/g, ' ').trim();
    if (!normalized || /[\p{Cc}\u202a-\u202e\u2066-\u2069]|(?:\/\/)[^\s/]*@/u.test(normalized) ||
        normalized.includes(pairingToken) || redactCredentialText(normalized) !== normalized) return undefined;
    return normalized;
  };
  const courses = message.courses.map((course: unknown): CourseInfo => {
    const name = isRecord(course) ? cleanText(course.name) : undefined;
    if (!isRecord(course) || !safeId(course.id) || !name) throw invalid();
    const teacher = cleanText(course.teacher);
    const term = cleanText(course.term);
    return {
      id: course.id, name,
      ...(safeId(course.classroomId) ? { classroomId: course.classroomId } : {}),
      ...(teacher ? { teacher } : {}),
      ...(term ? { term } : {}),
    };
  });
  return { origin, sourcePlatform: platform.label, courses };
}

interface PendingRequest {
  accept: (message: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

interface Peer {
  send: (message: BridgeServerMessage) => void;
  disconnect: () => void;
  pending: Map<string, PendingRequest>;
}

export async function createBridgeServer({ stateDir, port }: { stateDir: string; port?: number }) {
  const state = await loadOrCreateBridgePairingState(stateDir, port === 0 ? undefined : port);
  const expectedToken = Buffer.from(state.token);
  let pairedOrigin = state.pairedExtensionOrigin;
  let active: Peer | undefined;
  let closing: Promise<void> | undefined;
  const peers = new Map<Socket, Promise<void>>();
  const authTasks = new Set<Promise<void>>();
  const server = createServer(rejectHttp);
  server.on('checkContinue', rejectHttp);
  server.on('checkExpectation', rejectHttp);
  server.on('connect', (_, socket) => {
    socket.on('error', () => socket.destroy());
    rejectUpgrade(socket);
  });
  server.on('upgrade', (request, socket, head) => {
    const { origin, upgrade, connection, 'sec-websocket-version': version, 'sec-websocket-key': key } = request.headers;
    socket.on('error', () => socket.destroy());
    if (!(socket instanceof Socket) || closing || request.method !== 'GET' || request.url !== BRIDGE_WS_PATH ||
        upgrade?.toLowerCase() !== 'websocket' ||
        !connection?.toLowerCase().split(',').some(value => value.trim() === 'upgrade') ||
        version !== '13' || typeof key !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(key) ||
        Buffer.from(key, 'base64').toString('base64') !== key ||
        !isBridgeExtensionOrigin(origin) || (pairedOrigin !== undefined && origin !== pairedOrigin)) {
      rejectUpgrade(socket);
      return;
    }

    const accept = createHash('sha1').update(key + websocketGuid).digest('base64');
    let phase: 'new' | 'binding' | 'authenticated' | 'closed' = 'new';
    let heartbeat: NodeJS.Timeout | undefined;
    let heartbeatTimestamp: number | undefined;
    let closeTimer: NodeJS.Timeout | undefined;
    let fragments: Buffer | undefined;
    let fragmentBytes = 0;
    const authTimer = setTimeout(authFailed, BRIDGE_AUTH_TIMEOUT_MS);
    const peer: Peer = {
      send(message) {
        socket.write(serverFrame(1, Buffer.from(JSON.stringify(message))));
      },
      disconnect: () => closePeer(1000),
      pending: new Map(),
    };

    function releasePeer() {
      phase = 'closed';
      clearTimeout(authTimer);
      clearInterval(heartbeat);
      fragments = undefined;
      if (active === peer) active = undefined;
      for (const pending of peer.pending.values()) pending.reject(new BridgeOperationError('bridge-offline'));
    }

    function closePeer(code?: number) {
      if (phase === 'closed') return;
      releasePeer();
      const payload = Buffer.alloc(code === undefined ? 0 : 2);
      if (code !== undefined) payload.writeUInt16BE(code);
      socket.end(serverFrame(8, payload));
      closeTimer = setTimeout(() => socket.destroy(), 1000);
      closeTimer.unref();
    }

    function authFailed() {
      if (phase === 'closed') return;
      peer.send({ type: 'auth_error', errorCode: 'bridge-auth-failed' });
      closePeer(1008);
    }

    async function authenticate(message: unknown) {
      if (!isRecord(message) || message.type !== 'auth' || message.version !== BRIDGE_PROTOCOL_VERSION ||
          typeof message.token !== 'string' || message.token.length !== expectedToken.length) {
        authFailed();
        return;
      }
      const token = Buffer.from(message.token);
      if (token.length !== expectedToken.length || !timingSafeEqual(token, expectedToken)) {
        authFailed();
        return;
      }

      phase = 'binding';
      clearTimeout(authTimer);
      try {
        await bindBridgeExtensionOrigin(stateDir, origin!, state.token);
      } catch {
        authFailed();
        return;
      }
      pairedOrigin = origin;
      if (closing || socket.destroyed || socket.writableEnded) return;
      phase = 'authenticated';
      active?.disconnect();
      active = peer;
      peer.send({ type: 'auth_ok', version: BRIDGE_PROTOCOL_VERSION });
      heartbeat = setInterval(() => {
        if (heartbeatTimestamp !== undefined) {
          closePeer(1008);
          return;
        }
        heartbeatTimestamp = Date.now();
        peer.send({ type: 'ping', ts: heartbeatTimestamp });
      }, BRIDGE_HEARTBEAT_INTERVAL_MS);
    }

    function receiveText(body: Buffer) {
      if (!isUtf8(body)) return closePeer(1007);
      const message = parseMessage(body);
      if (phase === 'new') {
        const task = authenticate(message);
        authTasks.add(task);
        void task.finally(() => authTasks.delete(task));
        return;
      }
      if (phase === 'binding') return authFailed();
      if (!isRecord(message)) return closePeer(1007);
      if (message.type === 'pong' && message.ts === heartbeatTimestamp) heartbeatTimestamp = undefined;
      if (message.type === 'response' && typeof message.id === 'string') {
        peer.pending.get(message.id)?.accept(message);
      }
    }

    function receiveFrame({ opcode, final, body }: ClientFrame): boolean {
      switch (opcode) {
        case 8:
          if (body.length === 1 || (body.length >= 2 && !validCloseCode(body.readUInt16BE()))) closePeer(1002);
          else if (!isUtf8(body.subarray(2))) closePeer(1007);
          else closePeer(body.length ? body.readUInt16BE() : undefined);
          return false;
        case 9:
          socket.write(serverFrame(10, body));
          return true;
        case 10:
          return true;
        case 2:
          closePeer(fragments ? 1002 : 1003);
          return false;
        case 1:
          if (fragments) {
            closePeer(1002);
            return false;
          }
          if (final) receiveText(body);
          else {
            fragments = body;
            fragmentBytes = body.length;
          }
          break;
        case 0: {
          if (!fragments) {
            closePeer(1002);
            return false;
          }
          const total = fragmentBytes + body.length;
          if (total > BRIDGE_MAX_FRAME_BYTES) {
            closePeer(1009);
            return false;
          }
          if (total > fragments.length) {
            const combined = Buffer.allocUnsafe(Math.min(BRIDGE_MAX_FRAME_BYTES, Math.max(total, fragments.length * 2)));
            fragments.copy(combined, 0, 0, fragmentBytes);
            fragments = combined;
          }
          body.copy(fragments, fragmentBytes);
          fragmentBytes = total;
          if (final) {
            const complete = fragments.subarray(0, total);
            fragments = undefined;
            receiveText(complete);
          }
          break;
        }
      }
      return phase !== 'closed';
    }

    const reader = new ClientFrameReader(receiveFrame, closePeer);
    peers.set(socket, new Promise(resolve => socket.once('close', () => {
      releasePeer();
      clearTimeout(closeTimer);
      peers.delete(socket);
      resolve();
    })));
    socket.on('data', chunk => { if (phase !== 'closed') reader.push(chunk); });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    if (head.length) reader.push(head);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = () => reject(new Error('Unable to start the local bridge'));
    server.once('error', onError);
    server.listen(port === 0 ? 0 : state.port, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Unable to start the local bridge');

  function close(): Promise<void> {
    closing ??= (async () => {
      const stopped = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      const disconnects = [...peers].map(([socket, closed]) => {
        socket.destroy();
        return closed;
      });
      await Promise.all([stopped, ...disconnects, ...authTasks]);
    })();
    return closing;
  }
  server.on('error', () => { void close(); });

  return {
    port: address.port,
    pairingCode: formatPairingCode({ port: address.port, token: state.token }),
    isConnected: () => active !== undefined && !closing,
    close,
    async listCourses(origin: string, signal?: AbortSignal): Promise<BridgeListCoursesResult> {
      const abortError = () => new DOMException('Bridge request cancelled', 'AbortError');
      if (signal?.aborted) throw abortError();
      const peer = active;
      if (!peer || closing) throw new BridgeOperationError('bridge-offline');
      if (detectPlatform(origin)?.origin !== origin || new URL(origin).port) {
        throw new BridgeOperationError('invalid-response');
      }
      return new Promise((resolve, reject) => {
        const id = randomUUID();
        const timer = setTimeout(() => fail(new BridgeOperationError('bridge-timeout')), BRIDGE_REQUEST_TIMEOUT_MS);
        const onAbort = () => fail(abortError());
        function cleanup() {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          peer!.pending.delete(id);
        }
        function fail(error: Error) {
          cleanup();
          reject(error);
        }
        peer.pending.set(id, {
          accept(message) {
            cleanup();
            try {
              resolve(projectResponse(message, origin, state.token));
            } catch (error) {
              reject(error);
            }
          },
          reject: fail,
        });
        signal?.addEventListener('abort', onAbort, { once: true });
        peer.send({ type: 'request', id, action: 'list_courses', origin });
      });
    },
  };
}
