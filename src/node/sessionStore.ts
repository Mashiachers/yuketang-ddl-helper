import { randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { detectPlatform, parseSafeHttpsUrl } from '../core/platform/detector';

const SESSION_VERSION = 1 as const;
const PROFILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const COOKIE_PATTERN = /^[\x20-\x7e]{1,16384}$/;

export interface StoredSession {
  version: typeof SESSION_VERSION;
  origin: string;
  cookie: string;
  savedAt: string;
}

function sessionPath(stateDir: string, profile: string): string {
  if (!PROFILE_PATTERN.test(profile)) throw new Error('Invalid local profile name');
  return join(stateDir, `session.${profile}.json`);
}

function normalizeOrigin(origin: string): string {
  const parsed = parseSafeHttpsUrl(origin);
  const platform = parsed ? detectPlatform(parsed.origin) : null;
  if (!parsed || !platform || parsed.origin !== platform.origin) {
    throw new Error('Expected a Yuketang HTTPS origin');
  }
  return platform.origin;
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

export async function saveSession(
  stateDir: string,
  profile: string,
  origin: string,
  cookie: string,
): Promise<StoredSession> {
  const safeOrigin = normalizeOrigin(origin);
  const trimmed = cookie.trim();
  if (!COOKIE_PATTERN.test(trimmed) || !trimmed.includes('=')) {
    throw new Error('Invalid session cookie');
  }

  const file = sessionPath(stateDir, profile);
  const tempPath = `${file}.${randomUUID()}.tmp`;
  const record: StoredSession = {
    version: SESSION_VERSION,
    origin: safeOrigin,
    cookie: trimmed,
    savedAt: new Date().toISOString(),
  };

  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  try {
    const handle = await open(tempPath, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(record) + '\n', 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tempPath, file);
    if (process.platform !== 'win32') await chmod(file, 0o600).catch(() => {});
    return record;
  } finally {
    await rm(tempPath, { force: true }).catch(() => {});
  }
}

export async function loadSession(
  stateDir: string,
  profile: string,
  expectedOrigin?: string,
): Promise<StoredSession | undefined> {
  const file = sessionPath(stateDir, profile);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }

  let parsed: Partial<StoredSession> | null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (
    !parsed ||
    parsed.version !== SESSION_VERSION ||
    typeof parsed.origin !== 'string' ||
    typeof parsed.cookie !== 'string' ||
    typeof parsed.savedAt !== 'string' ||
    !COOKIE_PATTERN.test(parsed.cookie) ||
    !parsed.cookie.includes('=')
  ) {
    return undefined;
  }

  let safeOrigin: string;
  try {
    safeOrigin = normalizeOrigin(parsed.origin);
  } catch {
    return undefined;
  }

  if (expectedOrigin) {
    const normalizedExpected = normalizeOrigin(expectedOrigin);
    if (safeOrigin !== normalizedExpected) return undefined;
  }

  return {
    version: SESSION_VERSION,
    origin: safeOrigin,
    cookie: parsed.cookie.trim(),
    savedAt: parsed.savedAt,
  };
}

export async function clearSession(stateDir: string, profile: string): Promise<boolean> {
  const file = sessionPath(stateDir, profile);
  try {
    await rm(file);
    return true;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return false;
    throw error;
  }
}
