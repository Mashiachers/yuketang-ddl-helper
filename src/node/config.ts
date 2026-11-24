import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function readConfig(env: NodeJS.ProcessEnv) {
  return {
    origin: env.YUKETANG_ORIGIN,
    cookie: env.YUKETANG_COOKIE,
    profile: env.YUKETANG_PROFILE,
    demo: env.YUKETANG_DEMO === '1',
    stateDir: resolve(env.YUKETANG_STATE_DIR || join(homedir(), '.yuketang-connector')),
    outputDir: resolve(env.YUKETANG_OUTPUT_DIR || join(homedir(), 'Yuketang-exports')),
  };
}
