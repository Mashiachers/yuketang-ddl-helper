#!/usr/bin/env node
import process from 'node:process';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createApplication, formatPublicError } from './application';
import { createBridgeServer } from './bridgeServer';
import { formatPairingCode, loadOrCreateBridgePairingState, resetBridgePairingState } from './bridgeStore';
import { readConfig } from './config';
import { createMcpServer } from './mcpServer';

async function main(): Promise<void> {
  const config = readConfig(process.env);
  const args = process.argv.slice(2);
  if (args.includes('--pair') || args.includes('--reset-pair')) {
    if (args.length !== 1) throw new Error('Expected a single pairing command');
    const getPairingState = args[0] === '--pair' ? loadOrCreateBridgePairingState : resetBridgePairingState;
    const state = await getPairingState(config.stateDir, config.bridgePort);
    process.stdout.write(formatPairingCode(state) + '\n');
    return;
  }

  const bridge = config.bridge && !config.demo
    ? await createBridgeServer({ stateDir: config.stateDir, port: config.bridgePort })
    : undefined;
  try {
    const server = createMcpServer(createApplication({ ...config, bridge }));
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
};

main().catch(error => {
  const code = formatPublicError(error);
  const hint = startupHints[code];
  process.stderr.write(`Could not start the Yuketang MCP server. ${code}${hint ? ` (${hint})` : ''}\n`);
  process.exitCode = 1;
});
