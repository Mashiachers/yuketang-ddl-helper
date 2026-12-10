import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseResourceIndex } from '../core/resources/indexStore';
import { buildSafeRelativePath, neutralizeActiveExtension, redactCredentialText } from '../core/resources/naming';
import type { CourseResourceIndex, DownloadRecord, ResourceErrorCode } from '../types/resources';

interface MaterialHistory {
  firstSeenAt: string;
  changedAt?: string;
  updatedAt?: string;
  size?: number;
  checksum?: string;
}

type NodeIndex = CourseResourceIndex & { materialHistory?: Record<string, MaterialHistory> };

const errorCodes = new Set<ResourceErrorCode>([
  'unauthorized', 'not-found', 'http-error', 'network-error', 'invalid-response',
  'cors-blocked', 'timeout', 'cancelled', 'size-limit-exceeded', 'unsupported-format',
]);

function hasCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function timestamp(value: unknown): string | undefined {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return undefined;
  return new Date(value).toISOString();
}

function isSafeIdentifier(value: string): boolean {
  return !!value && !/[\p{Cc}]/u.test(value) && !value.includes('://') &&
    redactCredentialText(value) === value;
}

function cleanRecord(record: DownloadRecord, key: string): DownloadRecord | undefined {
  const lastAttemptAt = timestamp(record.lastAttemptAt);
  if (!lastAttemptAt || record.resourceKey !== key ||
      ![key, record.courseId, record.materialId].every(isSafeIdentifier)) return undefined;
  const filename = neutralizeActiveExtension(record.filename);
  let relativePath = filename;
  if (redactCredentialText(record.relativePath) === record.relativePath) {
    try {
      const segments = record.relativePath.split('/');
      segments[segments.length - 1] = neutralizeActiveExtension(segments.at(-1)!);
      relativePath = buildSafeRelativePath(segments);
    } catch { /* Use the sanitized filename. */ }
  }
  return {
    resourceKey: key, courseId: record.courseId, materialId: record.materialId,
    filename, relativePath, status: record.status, retryCount: record.retryCount,
    lastAttemptAt, downloadedAt: timestamp(record.downloadedAt),
    sourceUpdatedAt: timestamp(record.sourceUpdatedAt), size: record.size, checksum: record.checksum,
    errorCode: record.errorCode && errorCodes.has(record.errorCode) ? record.errorCode : undefined,
  };
}

function projectIndex(raw: unknown, origin: string, sourcePlatform: string): NodeIndex {
  const parsed = parseResourceIndex(raw, origin, sourcePlatform) as NodeIndex;
  const records = new Map<string, DownloadRecord>();
  for (const [key, record] of Object.entries(parsed.records)) {
    const cleaned = cleanRecord(record, key);
    if (cleaned) records.set(key, cleaned);
  }
  const history = new Map<string, MaterialHistory>();
  for (const [key, entry] of Object.entries(parsed.materialHistory ?? {})) {
    const firstSeenAt = timestamp(entry.firstSeenAt);
    if (!isSafeIdentifier(key) || !firstSeenAt) continue;
    history.set(key, {
      firstSeenAt, changedAt: timestamp(entry.changedAt), updatedAt: timestamp(entry.updatedAt),
      size: typeof entry.size === 'number' && Number.isFinite(entry.size) && entry.size >= 0 ? entry.size : undefined,
      checksum: typeof entry.checksum === 'string' && /^[a-f\d]{64}$/i.test(entry.checksum) ? entry.checksum : undefined,
    });
  }
  return {
    ...parsed, lastSyncedAt: timestamp(parsed.lastSyncedAt) ?? '',
    knownResourceKeys: parsed.knownResourceKeys.filter(isSafeIdentifier),
    records: Object.fromEntries(records), materialHistory: Object.fromEntries(history),
  };
}

function mergeIndex(previous: NodeIndex, next: NodeIndex): NodeIndex {
  const [older, newer] = previous.lastSyncedAt > next.lastSyncedAt ? [next, previous] : [previous, next];
  const records = new Map(Object.entries(previous.records));
  for (const [key, record] of Object.entries(next.records)) {
    if ((records.get(key)?.lastAttemptAt ?? '') <= record.lastAttemptAt) records.set(key, record);
  }
  const history = new Map(Object.entries(older.materialHistory ?? {}));
  for (const [key, incoming] of Object.entries(newer.materialHistory ?? {})) {
    const existing = history.get(key);
    history.set(key, {
      ...existing, ...incoming,
      firstSeenAt: existing && existing.firstSeenAt < incoming.firstSeenAt ? existing.firstSeenAt : incoming.firstSeenAt,
      changedAt: existing?.changedAt && existing.changedAt > (incoming.changedAt ?? '') ? existing.changedAt : incoming.changedAt,
    });
  }
  return {
    ...newer, records: Object.fromEntries(records), materialHistory: Object.fromEntries(history),
    knownResourceKeys: [...new Set([...previous.knownResourceKeys, ...next.knownResourceKeys])],
  };
}

export function createIndexStorage(stateDir: string, profile: string, origin: string, sourcePlatform: string) {
  const partition = createHash('sha256').update(JSON.stringify([profile, origin, sourcePlatform])).digest('hex');
  const file = join(stateDir, `index-${partition}.json`);
  const lockPath = file + '.lock';
  let cache: { mtimeMs: number; ctimeMs: number; size: number; index: NodeIndex } | undefined;

  async function readIndex(): Promise<NodeIndex> {
    let stats: { mtimeMs: number; ctimeMs: number; size: number };
    try {
      stats = await stat(file);
    } catch (error) {
      if (hasCode(error, 'ENOENT')) {
        cache = undefined;
        return projectIndex(undefined, origin, sourcePlatform);
      }
      throw new Error('Unable to read the local resource index');
    }
    if (cache && stats.mtimeMs === cache.mtimeMs && stats.ctimeMs === cache.ctimeMs && stats.size === cache.size) {
      return structuredClone(cache.index);
    }
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if (hasCode(error, 'ENOENT')) {
        cache = undefined;
        return projectIndex(undefined, origin, sourcePlatform);
      }
      throw new Error('Unable to read the local resource index');
    }
    try {
      const projected = projectIndex(JSON.parse(text), origin, sourcePlatform);
      cache = { mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs, size: stats.size, index: structuredClone(projected) };
      return projected;
    } catch {
      cache = undefined;
      throw new Error('The local resource index is invalid');
    }
  }

  async function lock() {
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        return await open(lockPath, 'wx', 0o600);
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error;
        if (Date.now() >= deadline) throw new Error('The local resource index is locked');
        await delay(50);
      }
    }
  }

  return {
    async loadIndex(requestOrigin: string, requestPlatform: string): Promise<CourseResourceIndex> {
      if (requestOrigin !== origin || requestPlatform !== sourcePlatform) throw new Error('Resource index partition mismatch');
      return readIndex();
    },
    async saveIndex(index: CourseResourceIndex): Promise<void> {
      if (index.origin !== origin || index.sourcePlatform !== sourcePlatform) throw new Error('Resource index partition mismatch');
      const tempPath = file + '.' + randomUUID() + '.tmp';
      try {
        await mkdir(stateDir, { recursive: true, mode: 0o700 });
        const handle = await lock();
        try {
          const next = mergeIndex(await readIndex(), projectIndex(index, origin, sourcePlatform));
          const temp = await open(tempPath, 'wx', 0o600);
          try {
            await temp.writeFile(JSON.stringify(next) + '\n', 'utf8');
            await temp.sync();
          } finally {
            await temp.close();
          }
          await rename(tempPath, file);
          try {
            const stats = await stat(file);
            cache = { mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs, size: stats.size, index: structuredClone(next) };
          } catch {
            cache = undefined;
          }
        } finally {
          try {
            await handle.close();
          } finally {
            await rm(lockPath, { force: true });
          }
        }
      } catch (error) {
        if (error instanceof Error && error.message === 'The local resource index is locked') throw error;
        throw new Error('Unable to save the local resource index');
      } finally {
        await rm(tempPath, { force: true }).catch(() => {});
      }
    },
  };
}
