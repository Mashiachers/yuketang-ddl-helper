import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isBridgePort } from './bridgeStore';

export function readConfig(env: NodeJS.ProcessEnv) {
  const rawBridgePort = env.YUKETANG_BRIDGE_PORT;
  const bridgePort = rawBridgePort === undefined ? undefined : Number(rawBridgePort);
  if (rawBridgePort !== undefined && (!/^\d{4,5}$/.test(rawBridgePort) || !isBridgePort(bridgePort))) {
    throw new Error('YUKETANG_BRIDGE_PORT must be an integer from 1024 to 65535');
  }
  return {
    origin: env.YUKETANG_ORIGIN,
    cookie: env.YUKETANG_COOKIE,
    profile: env.YUKETANG_PROFILE,
    demo: env.YUKETANG_DEMO === '1',
    bridge: env.YUKETANG_BRIDGE === '1' || env.YUKETANG_AUTH_MODE === 'bridge',
    bridgePort,
    stateDir: resolve(env.YUKETANG_STATE_DIR || join(homedir(), '.yuketang-connector')),
    outputDir: resolve(env.YUKETANG_OUTPUT_DIR || join(homedir(), 'Yuketang-exports')),
  };
}
