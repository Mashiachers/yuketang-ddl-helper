#!/usr/bin/env node
import { runCli } from './cliRunner';

const controller = new AbortController();
let interrupted: 'SIGINT' | 'SIGTERM' | undefined;

function interrupt(signal: 'SIGINT' | 'SIGTERM'): void {
  interrupted ??= signal;
  controller.abort();
}

const onSigint = () => interrupt('SIGINT');
const onSigterm = () => interrupt('SIGTERM');
process.on('SIGINT', onSigint);
process.on('SIGTERM', onSigterm);

try {
  const exitCode = await runCli(process.argv.slice(2), {
    env: process.env,
    stdout: text => { process.stdout.write(text); },
    stderr: text => { process.stderr.write(text); },
  }, controller.signal);
  process.exitCode = interrupted === 'SIGTERM' ? 143 : (interrupted ? 130 : exitCode);
} finally {
  process.off('SIGINT', onSigint);
  process.off('SIGTERM', onSigterm);
}
