import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/node/cliRunner';
import { toolNames } from '../src/node/commands';

const { run, createApplication, readConfig } = vi.hoisted(() => {
  const run = vi.fn();
  return {
    run,
    createApplication: vi.fn(() => ({ run })),
    readConfig: vi.fn(() => ({ stateDir: 'state', outputDir: 'default-output', demo: false })),
  };
});

vi.mock('../src/node/application', () => ({
  createApplication,
  formatPublicError: () => 'The operation failed.',
}));
vi.mock('../src/node/config', () => ({ readConfig }));

function terminal() {
  return { env: { YUKETANG_COOKIE: 'private-value' }, stdout: vi.fn(), stderr: vi.fn() };
}

beforeEach(() => {
  vi.clearAllMocks();
  run.mockReset();
});

describe('Node CLI argument handling', () => {
  it('lists all tool commands in the help without loading config', async () => {
    const io = terminal();
    expect(await runCli(['--help'], io)).toBe(0);
    for (const name of toolNames) {
      expect(io.stdout.mock.calls[0][0]).toContain(name.replaceAll('_', '-'));
    }
    expect(readConfig).not.toHaveBeenCalled();
  });

  it('shows the required options for a command without running it', async () => {
    const io = terminal();
    expect(await runCli(['download-material', '-h'], io)).toBe(0);
    expect(io.stdout.mock.calls[0][0]).toContain('--course-id <id> --resource-key <key>');
    expect(run).not.toHaveBeenCalled();
  });

  it('forwards parsed options and writes only JSON on success', async () => {
    const io = terminal();
    const signal = new AbortController().signal;
    run.mockResolvedValue([{ title: 'Demo' }]);
    expect(await runCli(['--demo', 'get-upcoming-deadlines', '--within-hours', '24', '--refresh'], io, signal)).toBe(0);
    expect(createApplication).toHaveBeenCalledWith({ stateDir: 'state', outputDir: 'default-output', demo: true });
    expect(run).toHaveBeenCalledWith('get_upcoming_deadlines', { withinHours: 24, refresh: true }, signal);
    expect(JSON.parse(io.stdout.mock.calls[0][0])).toEqual([{ title: 'Demo' }]);
    expect(io.stderr).not.toHaveBeenCalled();
  });

  it('accepts a local output directory override and passes export flags', async () => {
    const io = terminal();
    run.mockResolvedValue({ saved: true });
    expect(await runCli([
      'export-course', '--course-id', 'C1', '--mode', 'knowledge-base',
      '--include-files', '--output-dir', 'local output',
    ], io)).toBe(0);
    expect(createApplication).toHaveBeenCalledWith({ stateDir: 'state', outputDir: 'local output', demo: false });
    expect(run).toHaveBeenCalledWith('export_course', { courseId: 'C1', mode: 'knowledge-base', includeFiles: true }, undefined);
  });

  it.each([
    ['list-courses', '--cookie=private-value'],
    ['private-value'],
    ['get-course', '--course-id', 'C1', '--since', '2026-11-01'],
    ['get-course', '--course-id', 'C1', '--course-id', 'C2'],
    ['download-material', '--course-id', 'C1'],
    ['get-upcoming-deadlines', '--within-hours', '1e3'],
  ])('rejects invalid arguments without printing supplied values (%s)', async (...argv) => {
    const io = terminal();
    expect(await runCli(argv, io)).toBe(2);
    expect(io.stderr.mock.calls[0][0]).not.toContain('private-value');
    expect(io.stdout).not.toHaveBeenCalled();
    expect(readConfig).not.toHaveBeenCalled();
  });

  it('prints the public operational error and keeps stdout empty', async () => {
    const io = terminal();
    run.mockRejectedValue(new Error('private-value'));
    expect(await runCli(['list-courses'], io)).toBe(1);
    expect(io.stderr).toHaveBeenCalledWith('The operation failed.\n');
    expect(io.stdout).not.toHaveBeenCalled();
  });

  it('returns a cancellation code when interrupted during a command', async () => {
    const io = terminal();
    const controller = new AbortController();
    run.mockImplementation(() => {
      controller.abort();
      return [];
    });
    expect(await runCli(['list-courses'], io, controller.signal)).toBe(130);
    expect(io.stderr).toHaveBeenCalledWith('Operation cancelled.\n');
    expect(io.stdout).not.toHaveBeenCalled();
  });
});
