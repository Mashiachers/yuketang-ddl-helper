import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import {
  DEFAULT_SLIDE_CDN_ORIGIN, detectPlatform, isAllowedSlideCdnOrigin, parseSafeHttpsUrl,
} from '../core/platform/detector';
import { redactCredentialText } from '../core/resources/naming';
import type { CourseInfo } from '../types';
import {
  BRIDGE_AUTH_TIMEOUT_MS, BRIDGE_DISCOVERY_TIMEOUT_MS, BRIDGE_FETCH_TIMEOUT_MS,
  BRIDGE_HEARTBEAT_INTERVAL_MS, BRIDGE_MAX_FRAME_BYTES, BRIDGE_MAX_MATERIAL_BYTES,
  BRIDGE_PROTOCOL_VERSION, BRIDGE_REQUEST_TIMEOUT_MS, BRIDGE_WS_PATH,
  type BridgeDiscoverResourcesResult, type BridgeErrorCode, type BridgeFetchMaterialBytesResult,
  type BridgeListCoursesResult, type BridgeServerMessage,
} from '../types/bridge';
import type { Announcement, Assignment, Course, CourseMaterial, Exam, SlidePageAsset } from '../types/resources';
import {
  bindBridgeExtensionOrigin, formatPairingCode, isBridgeExtensionOrigin, loadOrCreateBridgePairingState,
} from './bridgeStore';

const websocketGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const forbidden = 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
const responseErrorCodes: ReadonlySet<string> = new Set<BridgeErrorCode>([
  'bridge-offline', 'bridge-auth-failed', 'bridge-timeout', 'bridge-unsupported-action',
  'yuketang-tab-not-open', 'unauthorized', 'not-found', 'size-limit-exceeded',
  'network-error', 'http-error', 'invalid-response',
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
  const headerLen = length < 126 ? 2 : length <= 65535 ? 4 : 10;
  const out = Buffer.allocUnsafe(headerLen + length);
  out[0] = 0x80 | opcode;
  if (headerLen === 2) {
    out[1] = length;
  } else if (headerLen === 4) {
    out[1] = 126;
    out.writeUInt16BE(length, 2);
  } else {
    out[1] = 127;
    out.writeBigUInt64BE(BigInt(length), 2);
  }
  body.copy(out, headerLen);
  return out;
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
      const startPos = this.frameBytes;
      let i = 0;
      const lead = Math.min(copied, (4 - (startPos & 3)) & 3);
      for (; i < lead; i++) {
        const position = startPos + i;
        frame.body[position] = chunk[offset + i] ^ this.header[maskOffset + (position & 3)];
      }
      const end32 = copied - 3;
      if (i < end32) {
        const mask32 = this.header.readUInt32LE(maskOffset);
        for (; i < end32; i += 4) {
          frame.body.writeUInt32LE((chunk.readUInt32LE(offset + i) ^ mask32) >>> 0, startPos + i);
        }
      }
      for (; i < copied; i++) {
        const position = startPos + i;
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

const invalidResponse = () => new BridgeOperationError('invalid-response');
const unsafeCharacters = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u;
const userinfoText = /\/\/[^\s/]*@/u;
export const bridgeSlideCdn = DEFAULT_SLIDE_CDN_ORIGIN;
export const parseBridgeHttpsUrl = parseSafeHttpsUrl;

function hasCredential(value: string, pairingToken: string): boolean {
  return value.includes(pairingToken) || redactCredentialText(value) !== value || userinfoText.test(value) ||
    /\b(?:cookie|set-cookie|authorization|proxy-authorization)\s*=/i.test(value);
}

function isSafeId(value: unknown, pairingToken: string): value is string {
  return typeof value === 'string' && !!value.trim() && value.isWellFormed() &&
    !unsafeCharacters.test(value) && !value.includes('://') && !hasCredential(value, pairingToken);
}

function projectCourses(
  message: Record<string, unknown>, origin: string, pairingToken: string,
): BridgeListCoursesResult {
  const invalid = invalidResponse;
  const platform = typeof message.origin === 'string' ? detectPlatform(message.origin) : null;
  if (message.ok !== true || message.origin !== origin || platform?.origin !== origin ||
      typeof message.sourcePlatform !== 'string' || !message.sourcePlatform.trim() ||
      !Array.isArray(message.courses)) throw invalid();

  const safeId = (value: unknown): value is string => isSafeId(value, pairingToken);
  const cleanText = (value: unknown): string | undefined => {
    if (typeof value !== 'string' || !value.isWellFormed()) return undefined;
    const normalized = value.replace(/[\t\r\n]+/g, ' ').trim();
    if (!normalized || unsafeCharacters.test(normalized) || hasCredential(normalized, pairingToken)) return undefined;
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

function validated<T>(value: unknown, check: (value: unknown) => value is T): T {
  if (!check(value)) throw invalidResponse();
  return value;
}

function optional<T>(value: unknown, project: (value: unknown) => T): T | undefined {
  return value === undefined ? undefined : project(value);
}

function projectArray<T>(value: unknown, project: (value: unknown) => T): T[] {
  return validated(value, Array.isArray).map(project);
}

function oneOf<const T extends string>(values: readonly T[], value: unknown): T {
  return validated(value, (item): item is T => values.some(candidate => candidate === item));
}

const materialTypes = [
  'slides', 'pdf', 'ppt', 'document', 'attachment', 'image_slides',
  'video_meta', 'announcement_attachment', 'other',
] as const;
const downloadStatuses = ['not_downloaded', 'downloading', 'downloaded', 'updated', 'failed', 'unavailable'] as const;
const homeworkStatuses = ['pending', 'submitted', 'expired'] as const;

function isDateTime(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const date = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!date || !Number.isFinite(Date.parse(value))) return false;
  const day = new Date(date[1] + '-' + date[2] + '-' + date[3] + 'T00:00:00Z');
  return day.getUTCDate() === Number(date[3]);
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';
const isScore = (value: unknown): value is number | null =>
  value === null || (typeof value === 'number' && Number.isFinite(value));
const mimeTypePattern = /^[\w!#$%&'*+.^\x60|~-]+\/[\w!#$%&'*+.^\x60|~-]+(?: *; *[\w!#$%&'*+.^\x60|~-]+=(?:[\w!#$%&'*+.^\x60|~-]+|"[^"\\\r\n]*"))*$/;

function isSafeMimeType(value: unknown, pairingToken: string): value is string {
  return typeof value === 'string' && value.length <= 256 && /^[\x20-\x7e]+$/.test(value) &&
    mimeTypePattern.test(value) && !hasCredential(value, pairingToken);
}

function projectDiscovery(value: unknown, origin: string, pairingToken: string): BridgeDiscoverResourcesResult {
  const discovery = validated(value, isRecord);
  const platform = detectPlatform(origin);
  if (discovery.origin !== origin || platform?.origin !== origin) throw invalidResponse();

  function projectText(raw: unknown, multiline = false): string {
    if (typeof raw !== 'string' || !raw.isWellFormed() || hasCredential(raw, pairingToken)) throw invalidResponse();
    const cleaned = (multiline ? raw.replace(/\r\n?/g, '\n') : raw.replace(/[\t\r\n]+/g, ' '))
      .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, char => multiline && char === '\n' ? '\n' : '')
      .trim();
    if (hasCredential(cleaned, pairingToken)) throw invalidResponse();
    return cleaned;
  }

  function label(value: unknown): string {
    const cleaned = projectText(value);
    if (!cleaned) throw invalidResponse();
    return cleaned;
  }

  const id = (value: unknown) => validated(value, (item): item is string => isSafeId(item, pairingToken));
  const date = (value: unknown) =>
    validated(value, (item): item is string => isDateTime(item) && !hasCredential(item, pairingToken));
  const count = (value: unknown) => validated(value, isCount);
  const bool = (value: unknown) => validated(value, isBoolean);
  const mime = (value: unknown) => validated(value, (item): item is string => isSafeMimeType(item, pairingToken));
  const multiline = (value: unknown) => projectText(value, true);
  const sourcePlatform = platform.label;

  function safeUrl(raw: unknown): URL | undefined {
    if (typeof raw !== 'string' || raw.includes(pairingToken)) return;
    const url = parseSafeHttpsUrl(raw);
    const isSlideCdn = url !== undefined && isAllowedSlideCdnOrigin(url.origin);
    if (!url || (url.origin !== origin && !isSlideCdn)) return;
    // Allow signed CDN download query params on allowed slide CDNs, while strictly blocking credential params.
    try {
      const pathAndHash = decodeURIComponent(url.pathname + url.hash);
      if (hasCredential(pathAndHash, pairingToken)) return;
      const blockedKeys = isSlideCdn
        ? /^(?:cookie|set-cookie|csrf[-_]?token|session[-_]?id|authorization|password)$/i
        : /^(?:cookie|set-cookie|csrf[-_]?token|session[-_]?id|(?:access|refresh|auth)[-_]?token|token|authorization|password|secret|jwt|api[-_]?key)$/i;
      for (const [key, paramValue] of url.searchParams) {
        if (blockedKeys.test(key) || hasCredential(paramValue, pairingToken)) return;
      }
      return url;
    } catch {
      return;
    }
  }

  function projectPage(value: unknown): SlidePageAsset[] {
    const page = validated(value, isRecord);
    const url = safeUrl(page.url);
    if (!url) return [];
    return [{
      url: url.href, index: count(page.index), width: optional(page.width, count), height: optional(page.height, count),
      mimeType: optional(page.mimeType, mime), note: optional(page.note, projectText),
    }];
  }

  function entity(row: Record<string, unknown>) {
    return {
      id: id(row.id), resourceKey: id(row.resourceKey), courseId: id(row.courseId), title: label(row.title),
      sourcePlatform, sourceUrl: safeUrl(row.sourceUrl)?.href,
      updatedAt: optional(row.updatedAt, date), publishedAt: optional(row.publishedAt, date),
    };
  }

  function projectMaterial(value: unknown): CourseMaterial {
    const row = validated(value, isRecord);
    const pages = optional(row.slideImages, items => projectArray(items, projectPage).flat());
    return {
      ...entity(row),
      classroomId: optional(row.classroomId, id), courseName: optional(row.courseName, projectText),
      chapterId: optional(row.chapterId, id), chapterTitle: optional(row.chapterTitle, projectText),
      type: oneOf(materialTypes, row.type), downloadStatus: oneOf(downloadStatuses, row.downloadStatus),
      downloadUrl: safeUrl(row.downloadUrl)?.href, slideImages: pages?.length ? pages : undefined,
      mimeType: optional(row.mimeType, mime), filename: optional(row.filename, projectText),
      size: optional(row.size, count), checksum: optional(row.checksum, id),
      experimental: optional(row.experimental, bool), isNew: optional(row.isNew, bool),
    };
  }

  function projectDeadline(row: Record<string, unknown>): Exam {
    return {
      ...entity(row), courseName: label(row.courseName), status: oneOf(homeworkStatuses, row.status),
      deadline: row.deadline === null ? null : date(row.deadline), summary: optional(row.summary, multiline),
      isCustomDeadline: optional(row.isCustomDeadline, bool),
      score: optional(row.score, value => validated(value, isScore)),
      totalScore: optional(row.totalScore, value => validated(value, isScore)),
    };
  }

  label(discovery.sourcePlatform);
  const courses = projectArray(discovery.courses, (value): Course => {
    const row = validated(value, isRecord);
    return {
      id: id(row.id), name: label(row.name), classroomId: optional(row.classroomId, id),
      teacher: optional(row.teacher, projectText), term: optional(row.term, projectText),
      description: optional(row.description, multiline), sourcePlatform, sourceOrigin: origin,
      sourceUrl: safeUrl(row.sourceUrl)?.href, updatedAt: optional(row.updatedAt, date),
    };
  });
  const assignments = projectArray(discovery.assignments, (value): Assignment => {
    const row = validated(value, isRecord);
    return { ...projectDeadline(row), kind: oneOf(['homework', 'quiz', 'other'], row.kind) };
  });
  const exams = projectArray(discovery.exams, value => projectDeadline(validated(value, isRecord)));
  const announcements = projectArray(discovery.announcements, (value): Announcement => {
    const row = validated(value, isRecord);
    return {
      ...entity(row), courseName: label(row.courseName), content: optional(row.content, multiline),
      attachments: optional(row.attachments, items => projectArray(items, projectMaterial)),
    };
  });
  return {
    origin, sourcePlatform, syncedAt: date(discovery.syncedAt), failedCourses: count(discovery.failedCourses),
    courses, materials: projectArray(discovery.materials, projectMaterial), assignments, exams, announcements,
  };
}

function projectMaterialBytes(message: Record<string, unknown>, pairingToken: string): BridgeFetchMaterialBytesResult {
  const { status, mimeType, bytesBase64 } = message;
  if (status !== 200 || !isSafeMimeType(mimeType, pairingToken) ||
      typeof bytesBase64 !== 'string' || !bytesBase64.length || bytesBase64.length % 4 !== 0) throw invalidResponse();
  const padding = bytesBase64.endsWith('==') ? 2 : bytesBase64.endsWith('=') ? 1 : 0;
  const dataEnd = bytesBase64.length - padding;
  // Enforce canonical base64, including zero padding bits, without decoding twice.
  if (/[^A-Za-z0-9+/]/.test(padding ? bytesBase64.slice(0, dataEnd) : bytesBase64) ||
      (padding === 2 && !/[AQgw]/.test(bytesBase64[dataEnd - 1])) ||
      (padding === 1 && !/[AEIMQUYcgkosw048]/.test(bytesBase64[dataEnd - 1]))) throw invalidResponse();
  if (bytesBase64.length / 4 * 3 - padding > BRIDGE_MAX_MATERIAL_BYTES) {
    throw new BridgeOperationError('size-limit-exceeded');
  }
  return { status, mimeType, bytesBase64 };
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
        const json = JSON.stringify(message);
        const byteLen = Buffer.byteLength(json);
        const headerLen = byteLen < 126 ? 2 : byteLen <= 65535 ? 4 : 10;
        const out = Buffer.allocUnsafe(headerLen + byteLen);
        out[0] = 0x81;
        if (headerLen === 2) {
          out[1] = byteLen;
        } else if (headerLen === 4) {
          out[1] = 126;
          out.writeUInt16BE(byteLen, 2);
        } else {
          out[1] = 127;
          out.writeBigUInt64BE(BigInt(byteLen), 2);
        }
        out.write(json, headerLen, 'utf8');
        socket.write(out);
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
    const onError = (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        reject(Object.assign(new Error('Unable to start the local bridge'), { code: 'port-in-use' }));
      } else if (err.code === 'EACCES' || err.code === 'EPERM') {
        reject(Object.assign(new Error('Unable to start the local bridge'), { code: 'permission-denied' }));
      } else {
        reject(new Error('Unable to start the local bridge'));
      }
    };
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

  type RequestMessage = Extract<BridgeServerMessage, { type: 'request' }>;

  async function sendRequest(message: RequestMessage, timeoutMs: number, signal?: AbortSignal) {
    const abortError = () => new DOMException('Bridge request cancelled', 'AbortError');
    if (signal?.aborted) throw abortError();
    const peer = active;
    if (!peer || closing) throw new BridgeOperationError('bridge-offline');
    const { id, action, origin } = message;
    if (!origin || detectPlatform(origin)?.origin !== origin || !parseBridgeHttpsUrl(origin)) {
      throw invalidResponse();
    }
    const response = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => fail(new BridgeOperationError('bridge-timeout')), timeoutMs);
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
        accept(response) {
          cleanup();
          resolve(response);
        },
        reject: fail,
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        peer.send(message);
      } catch {
        fail(new BridgeOperationError('bridge-offline'));
      }
    });
    if (signal?.aborted) throw abortError();
    if (response.action !== action) throw invalidResponse();
    if (response.ok === false) {
      const { errorCode } = response;
      if (typeof errorCode !== 'string' || !responseErrorCodes.has(errorCode)) throw invalidResponse();
      throw new BridgeOperationError(errorCode as BridgeErrorCode);
    }
    if (response.ok !== true) throw invalidResponse();
    return response;
  }

  return {
    port: address.port,
    pairingCode: formatPairingCode({ port: address.port, token: state.token }),
    isConnected: () => active !== undefined && !closing,
    close,
    async listCourses(origin: string, signal?: AbortSignal): Promise<BridgeListCoursesResult> {
      const response = await sendRequest({
        type: 'request', id: randomUUID(), action: 'list_courses', origin,
      }, BRIDGE_REQUEST_TIMEOUT_MS, signal);
      return projectCourses(response, origin, state.token);
    },
    async discoverResources(origin: string, courseIds?: string[], signal?: AbortSignal): Promise<BridgeDiscoverResourcesResult> {
      if (courseIds !== undefined && (!Array.isArray(courseIds) ||
          !Array.from(courseIds).every(id => isSafeId(id, state.token)))) throw invalidResponse();
      const response = await sendRequest({
        type: 'request', id: randomUUID(), action: 'discover_resources', origin,
        ...(courseIds?.length ? { courseIds } : {}),
      }, BRIDGE_DISCOVERY_TIMEOUT_MS, signal);
      return projectDiscovery(response.discovery, origin, state.token);
    },
    async fetchMaterialBytes(origin: string, url: string, signal?: AbortSignal): Promise<BridgeFetchMaterialBytesResult> {
      const parsed = parseBridgeHttpsUrl(url);
      if (!parsed || parsed.origin !== origin) throw invalidResponse();
      const response = await sendRequest({
        type: 'request', id: randomUUID(), action: 'fetch_material_bytes', origin, url: parsed.href,
      }, BRIDGE_FETCH_TIMEOUT_MS, signal);
      return projectMaterialBytes(response, state.token);
    },
  };
}
