import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import project from '../package.json' with { type: 'json' };

const outdir = 'dist-node';
await build({
  entryPoints: { cli: 'src/node/cli.ts', mcp: 'src/node/mcp.ts' },
  outdir,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  packages: 'external',
  platform: 'node',
  target: 'node22',
  format: 'esm',
});

await mkdir(outdir, { recursive: true });
await writeFile(outdir + '/package.json', JSON.stringify({
  name: 'yuketang-connector',
  version: project.version,
  description: 'Local-first, cookie-free MCP server and CLI connector for Yuketang (雨课堂).',
  type: 'module',
  license: project.license,
  repository: project.repository,
  homepage: project.homepage,
  bugs: project.bugs,
  keywords: [
    'yuketang',
    'mcp',
    'model-context-protocol',
    'cli',
    'connector',
    'ddl',
    'course-materials',
    'local-first',
  ],
  engines: { node: '>=22' },
  publishConfig: { access: 'public' },
  bin: { 'yuketang-connector': './mcp.mjs', 'yuketang-mcp': './mcp.mjs', yuketang: './cli.mjs' },
  files: ['cli.mjs', 'mcp.mjs', 'README.md', 'LICENSE'],
  dependencies: { '@modelcontextprotocol/sdk': project.devDependencies['@modelcontextprotocol/sdk'] },
  optionalDependencies: { sharp: project.devDependencies.sharp },
}, null, 2) + '\n');
await copyFile('LICENSE', outdir + '/LICENSE');
await copyFile('docs/NODE_CONNECTOR.md', outdir + '/README.md');
