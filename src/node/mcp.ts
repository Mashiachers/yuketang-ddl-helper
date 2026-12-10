#!/usr/bin/env node
import process from 'node:process';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createApplication, formatPublicError } from './application';
import { createBridgeServer } from './bridgeServer';
import { formatPairingCode, loadOrCreateBridgePairingState, resetBridgePairingState } from './bridgeStore';
import { readConfig } from './config';
import { createMcpServer } from './mcpServer';
import { runQrLogin } from './qrLogin';
import { clearSession, loadSession } from './sessionStore';

async function main(): Promise<void> {
  const config = readConfig(process.env);
  const args = process.argv.slice(2);
  if (args.includes('--login')) {
    if (args.length !== 1) throw new Error('Expected a single --login command');
    const controller = new AbortController();
    const abort = () => controller.abort();
    process.once('SIGINT', abort);
    process.once('SIGTERM', abort);
    try {
      await runQrLogin({
        origin: config.origin,
        stateDir: config.stateDir,
        profile: config.profile,
        signal: controller.signal,
      });
    } finally {
      process.off('SIGINT', abort);
      process.off('SIGTERM', abort);
    }
    return;
  }
  if (args.includes('--logout')) {
    if (args.length !== 1) throw new Error('Expected a single --logout command');
    const removed = await clearSession(config.stateDir, config.profile ?? 'default');
    process.stdout.write(removed ? '已清除本机保存的雨课堂登录会话。\n' : '本机未保存雨课堂登录会话。\n');
    return;
  }
  if (args.includes('--pair') || args.includes('--reset-pair')) {
    if (args.length !== 1) throw new Error('Expected a single pairing command');
    const getPairingState = args[0] === '--pair' ? loadOrCreateBridgePairingState : resetBridgePairingState;
    const state = await getPairingState(config.stateDir, config.bridgePort);
    process.stdout.write(formatPairingCode(state) + '\n');
    return;
  }

  let effectiveCookie = config.cookie;
  let effectiveOrigin = config.origin;
  if (!config.demo && !config.bridge && !effectiveCookie) {
    const saved = await loadSession(config.stateDir, config.profile ?? 'default', config.origin);
    if (saved) {
      effectiveCookie = saved.cookie;
      effectiveOrigin ??= saved.origin;
    }
  }

  const bridge = config.bridge && !config.demo
    ? await createBridgeServer({ stateDir: config.stateDir, port: config.bridgePort })
    : undefined;
  try {
    const server = createMcpServer(createApplication({
      ...config,
      origin: effectiveOrigin,
      cookie: effectiveCookie,
      bridge,
    }));
    const transport = new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 64 * 1024 });
    let shutdownTask: Promise<void> | undefined;

    function reportShutdownError() {
      process.stderr.write('Could not close the Yuketang MCP server.\n');
      process.exitCode = 1;
    }

    function shutdown(): Promise<void> {
      shutdownTask ??= (async () => {
        try {
          await server.close();
        } finally {
          await bridge?.close();
        }
      })();
      return shutdownTask;
    }

    function requestShutdown() {
      void shutdown().catch(reportShutdownError);
    }

    function handleStreamError() {
      process.exitCode = 1;
      requestShutdown();
    }

    server.onclose = async () => {
      process.stdin.off('end', requestShutdown);
      process.stdin.off('close', requestShutdown);
      process.stdin.off('error', handleStreamError);
      process.stdout.off('error', handleStreamError);
      process.off('SIGINT', requestShutdown);
      process.off('SIGTERM', requestShutdown);
      try {
        await bridge?.close();
      } catch {
        reportShutdownError();
      }
    };

    process.stdin.once('end', requestShutdown);
    process.stdin.once('close', requestShutdown);
    process.stdin.once('error', handleStreamError);
    process.stdout.once('error', handleStreamError);
    process.once('SIGINT', requestShutdown);
    process.once('SIGTERM', requestShutdown);
    try {
      await server.connect(transport);
    } catch (error) {
      await shutdown().catch(reportShutdownError);
      throw error;
    }
  } catch (error) {
    await bridge?.close();
    throw error;
  }
}

const startupHints: Partial<Record<string, string>> = {
  'port-in-use': 'another process is using the bridge port; set YUKETANG_BRIDGE_PORT or stop the existing server',
  'permission-denied': 'check permissions on the state directory or configured bridge port',
  'sharp-missing': 'install the sharp dependency to enable slide image conversion',
  'operation-failed': 'run `yuketang-mcp --login` to sign in via WeChat QR, or set YUKETANG_BRIDGE=1 / YUKETANG_DEMO=1',
};

main().catch(error => {
  const code = formatPublicError(error);
  const hint = startupHints[code];
  process.stderr.write(`Could not start the Yuketang MCP server. ${code}${hint ? ` (${hint})` : ''}\n`);
  process.exitCode = 1;
});
