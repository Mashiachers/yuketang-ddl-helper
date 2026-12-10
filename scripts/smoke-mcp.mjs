// Run after building the standalone Node entry points.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import pkg from '../package.json' with { type: 'json' };

const tempRoot = await realpath(tmpdir());
const sandboxPrefix = 'yuketang-mcp-smoke-';
const sandbox = await mkdtemp(join(tempRoot, sandboxPrefix));
const entry = fileURLToPath(new URL('../dist-node/mcp.mjs', import.meta.url));
const child = spawn(process.execPath, [entry], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: {
    ...process.env,
    YUKETANG_DEMO: '1',
    YUKETANG_ORIGIN: '',
    YUKETANG_COOKIE: '',
    YUKETANG_STATE_DIR: join(sandbox, 'state'),
    YUKETANG_OUTPUT_DIR: join(sandbox, 'output'),
  },
});
const closed = once(child, 'close');
void closed.catch(() => {});
const lines = createInterface({ input: child.stdout });
const messages = lines[Symbol.asyncIterator]();
const timeout = setTimeout(() => child.kill('SIGKILL'), 15_000);
let stderr = '';
child.stderr.setEncoding('utf8');
child.stderr.on('data', chunk => { stderr += chunk; });

function send(method, params, id) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
}

async function request(method, params, id) {
  send(method, params, id);
  const line = await messages.next();
  assert.equal(line.done, false, `The server closed before answering ${method}`);
  const message = JSON.parse(line.value);
  assert.equal(message.id, id);
  return message;
}

try {
  const initialized = await request('initialize', {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'yuketang-smoke', version: '1.0.0' },
  }, 1);
  assert.equal(initialized.result.serverInfo.version, pkg.version);
  send('notifications/initialized');

  const listed = await request('tools/list', {}, 2);
  assert.equal(listed.result.tools.length, 9);
  assert.equal(new Set(listed.result.tools.map(tool => tool.name)).size, 9);

  const called = await request('tools/call', { name: 'list_courses', arguments: {} }, 3);
  const { data } = called.result.structuredContent;
  assert.ok(Array.isArray(data) && data.length > 0);
  assert.deepEqual(JSON.parse(called.result.content[0].text), data);
  assert.match(called.result.content[1].text, /untrusted data/);

  const invalid = await request('tools/call', { name: 'get_course', arguments: {} }, 4);
  assert.equal(invalid.result.isError, true);
  assert.doesNotMatch(JSON.stringify(invalid), /stack|cookie|token/i);

  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);
  assert.equal(stderr, '');
  console.log('Yuketang MCP stdio smoke passed.');
} finally {
  clearTimeout(timeout);
  lines.close();
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  await closed.catch(() => {});
  const cleanupPath = await realpath(sandbox);
  assert.equal(dirname(cleanupPath), tempRoot);
  assert.ok(basename(cleanupPath).startsWith(sandboxPrefix));
  await rm(cleanupPath, { recursive: true, force: true });
}
