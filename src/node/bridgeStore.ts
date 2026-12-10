import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BRIDGE_PROTOCOL_VERSION, DEFAULT_BRIDGE_PORT, type BridgePairingState } from '../types/bridge';

const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/;

export function isBridgePort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1024 && port <= 65535;
}

export function isBridgeExtensionOrigin(origin: unknown): origin is string {
  return typeof origin === 'string' && /^chrome-extension:\/\/[a-p]{32}$/.test(origin);
}

type PairingCode = Pick<BridgePairingState, 'port' | 'token'>;

export function formatPairingCode({ port, token }: PairingCode): string {
  if (!isBridgePort(port) || typeof token !== 'string' || !tokenPattern.test(token)) {
    throw new Error('Invalid bridge pairing state');
  }
  return `ykt1:${port}:${token}`;
}

export function parsePairingCode(input: string): PairingCode | null {
  const match = /^ykt1:([0-9]{4,5}):([A-Za-z0-9_-]{32,128})$/.exec(input);
  if (!match) return null;
  const port = Number(match[1]);
  return isBridgePort(port) && String(port) === match[1] ? { port, token: match[2] } : null;
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

async function readState(file: string): Promise<BridgePairingState | undefined> {
  let data: string;
  try {
    data = await readFile(file, 'utf8');
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }

  let parsed: Partial<BridgePairingState> | null;
  try {
    parsed = JSON.parse(data);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (!parsed || parsed.version !== BRIDGE_PROTOCOL_VERSION || !isBridgePort(parsed.port) ||
      typeof parsed.token !== 'string' || !tokenPattern.test(parsed.token) ||
      (parsed.pairedExtensionOrigin !== undefined && !isBridgeExtensionOrigin(parsed.pairedExtensionOrigin)) ||
      typeof parsed.createdAt !== 'string' || !Number.isFinite(Date.parse(parsed.createdAt)) ||
      typeof parsed.updatedAt !== 'string' || !Number.isFinite(Date.parse(parsed.updatedAt))) return undefined;

  return {
    version: parsed.version, port: parsed.port, token: parsed.token,
    createdAt: parsed.createdAt, updatedAt: parsed.updatedAt,
    ...(parsed.pairedExtensionOrigin ? { pairedExtensionOrigin: parsed.pairedExtensionOrigin } : {}),
  };
}

const STALE_LOCK_MS = 30_000;

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return hasCode(error, 'EPERM');
  }
}

async function isStaleLock(path: string): Promise<boolean> {
  try {
    const content = await readFile(path, 'utf8');
    const parsed = JSON.parse(content) as { pid?: unknown; ts?: unknown };
    if (typeof parsed.ts === 'number' && Date.now() - parsed.ts > STALE_LOCK_MS) return true;
    if (typeof parsed.pid === 'number' && !isProcessAlive(parsed.pid)) return true;
    return false;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return false;
    try {
      const info = await stat(path);
      return Date.now() - info.mtimeMs > STALE_LOCK_MS;
    } catch {
      return false;
    }
  }
}

async function acquireLock(path: string) {
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      const handle = await open(path, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8');
      } catch (writeError) {
        await handle.close().catch(() => {});
        await rm(path, { force: true }).catch(() => {});
        throw writeError;
      }
      return handle;
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
      if (await isStaleLock(path)) {
        await rm(path, { force: true }).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) throw error;
      await delay(50);
    }
  }
}

async function saveState(file: string, state: BridgePairingState): Promise<void> {
  const tempPath = file + '.' + randomUUID() + '.tmp';
  try {
    const temp = await open(tempPath, 'wx', 0o600);
    try {
      await temp.writeFile(JSON.stringify(state) + '\n', 'utf8');
      await temp.sync();
    } finally {
      await temp.close();
    }
    await rename(tempPath, file);
  } finally {
    await rm(tempPath, { force: true }).catch(() => {});
  }
}

async function updateState(
  stateDir: string, update: (previous?: BridgePairingState) => BridgePairingState,
): Promise<BridgePairingState> {
  const file = join(stateDir, 'bridge.json');
  const lockPath = file + '.lock';
  try {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const lock = await acquireLock(lockPath);
    try {
      const previous = await readState(file);
      const next = update(previous);
      if (next !== previous) await saveState(file, next);
      else if (process.platform !== 'win32') await chmod(file, 0o600);
      return next;
    } finally {
      try {
        await lock.close();
      } finally {
        await rm(lockPath, { force: true });
      }
    }
  } catch {
    throw new Error('Unable to update local bridge pairing state');
  }
}

function newState(port: number): BridgePairingState {
  const now = new Date().toISOString();
  return {
    version: BRIDGE_PROTOCOL_VERSION, port, token: randomBytes(32).toString('base64url'),
    createdAt: now, updatedAt: now,
  };
}

export async function loadOrCreateBridgePairingState(stateDir: string, requestedPort?: number): Promise<BridgePairingState> {
  if (requestedPort !== undefined && !isBridgePort(requestedPort)) throw new Error('Invalid bridge port');
  return updateState(stateDir, previous => {
    if (!previous) return newState(requestedPort ?? DEFAULT_BRIDGE_PORT);
    if (requestedPort === undefined || requestedPort === previous.port) return previous;
    return { ...previous, port: requestedPort, updatedAt: new Date().toISOString() };
  });
}

export async function resetBridgePairingState(stateDir: string, requestedPort?: number): Promise<BridgePairingState> {
  if (requestedPort !== undefined && !isBridgePort(requestedPort)) throw new Error('Invalid bridge port');
  return updateState(stateDir, previous => newState(requestedPort ?? previous?.port ?? DEFAULT_BRIDGE_PORT));
}

export async function bindBridgeExtensionOrigin(
  stateDir: string, extensionOrigin: string, expectedToken?: string,
): Promise<BridgePairingState> {
  if (!isBridgeExtensionOrigin(extensionOrigin)) throw new Error('Invalid bridge extension origin');
  return updateState(stateDir, previous => {
    if (!previous || (expectedToken !== undefined && previous.token !== expectedToken) ||
        (previous.pairedExtensionOrigin && previous.pairedExtensionOrigin !== extensionOrigin)) {
      throw new Error('Bridge pairing changed');
    }
    if (previous.pairedExtensionOrigin) return previous;
    return { ...previous, pairedExtensionOrigin: extensionOrigin, updatedAt: new Date().toISOString() };
  });
}
