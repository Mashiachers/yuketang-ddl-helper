#!/usr/bin/env node
import process from 'node:process';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createApplication, formatPublicError } from './application';
import { readConfig } from './config';
import { createMcpServer } from './mcpServer';

async function main(): Promise<void> {
  const server = createMcpServer(createApplication(readConfig(process.env)));
  const transport = new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 64 * 1024 });

  function shutdown() {
    void server.close().catch(() => {
      process.stderr.write('Could not close the Yuketang MCP server.\n');
      process.exitCode = 1;
    });
  }

  function handleStreamError() {
    process.exitCode = 1;
    shutdown();
  }

  server.onclose = () => {
    process.stdin.off('end', shutdown);
    process.stdin.off('close', shutdown);
    process.stdin.off('error', handleStreamError);
    process.stdout.off('error', handleStreamError);
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
  };

  process.stdin.once('end', shutdown);
  process.stdin.once('close', shutdown);
  process.stdin.once('error', handleStreamError);
  process.stdout.once('error', handleStreamError);
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  await server.connect(transport);
}

main().catch(error => {
  process.stderr.write(`Could not start the Yuketang MCP server. ${formatPublicError(error)}\n`);
  process.exitCode = 1;
});
