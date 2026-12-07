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
  version: '0.3.1-beta',
  private: true,
  engines: { node: '>=22' },
  bin: { yuketang: './cli.mjs', 'yuketang-mcp': './mcp.mjs' },
  files: ['cli.mjs', 'mcp.mjs', 'README.md', 'LICENSE'],
  dependencies: { '@modelcontextprotocol/sdk': project.devDependencies['@modelcontextprotocol/sdk'] },
  optionalDependencies: { sharp: project.devDependencies.sharp },
}, null, 2) + '\n');
await copyFile('LICENSE', outdir + '/LICENSE');
await copyFile('docs/NODE_CONNECTOR.md', outdir + '/README.md');
