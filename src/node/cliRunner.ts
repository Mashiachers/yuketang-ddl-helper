import { parseArgs } from 'node:util';
import { createApplication, formatPublicError } from './application';
import { type ToolName, toolNames } from './commands';
import { readConfig } from './config';
import { runQrLogin } from './qrLogin';
import { clearSession, loadSession } from './sessionStore';

const options = {
  help: { type: 'boolean', short: 'h' },
  demo: { type: 'boolean' },
  'output-dir': { type: 'string' },
  'course-id': { type: 'string' },
  'resource-key': { type: 'string' },
  'within-hours': { type: 'string' },
  since: { type: 'string' },
  mode: { type: 'string' },
  query: { type: 'string' },
  limit: { type: 'string' },
  refresh: { type: 'boolean' },
  'include-files': { type: 'boolean' },
} as const;

type CommandOption = Exclude<keyof typeof options, 'help' | 'demo' | 'output-dir'>;

interface CommandHelp {
  summary: string;
  required?: readonly CommandOption[];
  optional?: readonly CommandOption[];
}

const commands: Record<ToolName, CommandHelp> = {
  list_courses: { summary: 'List accessible courses.', optional: ['query', 'limit', 'refresh'] },
  get_course: { summary: 'Show one course.', required: ['course-id'], optional: ['refresh'] },
  list_assignments: { summary: 'List assignments and exams.', required: ['course-id'], optional: ['query', 'limit', 'refresh'] },
  get_upcoming_deadlines: { summary: 'List upcoming deadlines.', optional: ['within-hours', 'refresh'] },
  list_course_materials: { summary: 'List course materials.', required: ['course-id'], optional: ['query', 'limit', 'refresh'] },
  download_material: { summary: 'Download an authorized material to the local output directory.', required: ['course-id', 'resource-key'], optional: ['refresh'] },
  export_course: { summary: 'Export a course as a local ZIP. Use --include-files to fetch authorized files in knowledge-base mode.', required: ['course-id'], optional: ['mode', 'include-files', 'refresh'] },
  get_sync_status: { summary: 'Show status from the local resource index.' },
  get_changes_since: { summary: 'List changes since an ISO timestamp.', required: ['since'], optional: ['refresh'] },
};

const optionHelp: Record<CommandOption, string> = {
  'course-id': '<id>',
  'resource-key': '<key>',
  'within-hours': '<hours>',
  since: '<ISO-8601-timestamp>',
  mode: '<knowledge-base|json-only|markdown-only>',
  query: '<keyword>',
  limit: '<count>',
  refresh: '',
  'include-files': '',
};

function cliName(name: ToolName): string {
  return name.replaceAll('_', '-');
}

function printOption(name: CommandOption): string {
  const value = optionHelp[name];
  return value ? `--${name} ${value}` : `--${name}`;
}

function usage(name?: ToolName): string {
  if (name) {
    const { summary, required = [], optional = [] } = commands[name];
    const syntax = [
      'Usage: yuketang', cliName(name), ...required.map(printOption),
      ...optional.map(option => `[${printOption(option)}]`), '[global options]',
    ];
    return `${syntax.join(' ')}\n\n${summary}\n`;
  }
  return [
    'Usage: yuketang <command> [options]',
    '',
    'Commands',
    '  login                    Sign in via WeChat QR code and store the session locally (0600).',
    '  logout                   Remove the locally saved QR login session.',
    ...toolNames.map(name => `  ${cliName(name).padEnd(24)} ${commands[name].summary}`),
    '',
    'Global options',
    '  --demo                   Use offline sample data.',
    '  --output-dir <directory> Save local downloads and exports here.',
    '  -h, --help               Show help. Use <command> --help for command options.',
    '',
    'Successful commands print JSON. Local configuration comes from YUKETANG_ORIGIN,',
    'YUKETANG_COOKIE, YUKETANG_PROFILE, YUKETANG_DEMO, YUKETANG_STATE_DIR, and YUKETANG_OUTPUT_DIR.',
    '',
  ].join('\n');
}

interface CliIo {
  env: NodeJS.ProcessEnv;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export async function runCli(argv: string[], io: CliIo, signal?: AbortSignal): Promise<number> {
  const usageError = (message: string) => {
    io.stderr(`${message}\nRun yuketang --help for usage.\n`);
    return 2;
  };

  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, tokens: true });
  } catch {
    return usageError('Invalid command options.');
  }
  const { values, positionals, tokens } = parsed;
  if (positionals.length === 0 && values.help) {
    io.stdout(usage());
    return 0;
  }
  if (positionals.length === 1 && (positionals[0] === 'login' || positionals[0] === 'logout')) {
    if (values.help) {
      io.stdout(positionals[0] === 'login'
        ? 'Usage: yuketang login\n\nSign in via WeChat QR code and save the session locally (0600).\n'
        : 'Usage: yuketang logout\n\nRemove the locally saved QR login session.\n');
      return 0;
    }
    const config = readConfig(io.env);
    try {
      if (positionals[0] === 'logout') {
        const removed = await clearSession(config.stateDir, config.profile ?? 'default');
        io.stdout(removed ? '已清除本机保存的雨课堂登录会话。\n' : '本机未保存雨课堂登录会话。\n');
        return 0;
      }
      await runQrLogin({
        origin: config.origin,
        stateDir: config.stateDir,
        profile: config.profile,
        signal,
        stdout: io.stdout,
      });
      return 0;
    } catch (error) {
      if (signal?.aborted) {
        io.stderr('Operation cancelled.\n');
        return 130;
      }
      io.stderr(`${formatPublicError(error)}\n`);
      return 1;
    }
  }
  const name = toolNames.find(toolName => cliName(toolName) === positionals[0]);
  if (!name || positionals.length !== 1) return usageError('Specify exactly one supported command.');
  if (values.help) {
    io.stdout(usage(name));
    return 0;
  }

  const { required = [], optional = [] } = commands[name];
  const seen = new Set<string>();
  const allowed = new Set<string>(['demo', 'output-dir', ...required, ...optional]);
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (!allowed.has(token.name)) return usageError('An option is invalid for this command.');
    if (seen.has(token.name)) return usageError('Specify each option only once.');
    seen.add(token.name);
  }
  for (const key of required) {
    if (typeof values[key] !== 'string' || !values[key].trim()) {
      return usageError(`Missing required option --${key}.`);
    }
  }
  if (values['output-dir'] !== undefined && !values['output-dir'].trim()) {
    return usageError('The output directory cannot be empty.');
  }

  const args: Record<string, string | number | boolean> = {};
  if (values['course-id'] !== undefined) args.courseId = values['course-id'];
  if (values['resource-key'] !== undefined) args.resourceKey = values['resource-key'];
  if (values.since !== undefined) args.since = values.since;
  if (values.mode !== undefined) args.mode = values.mode;
  if (values.query !== undefined) args.query = values.query;
  if (values.limit !== undefined) {
    const limitValue = Number(values.limit);
    if (!/^\d+$/.test(values.limit) || !Number.isSafeInteger(limitValue) || limitValue < 1) {
      return usageError('The limit must be a positive integer.');
    }
    args.limit = limitValue;
  }
  if (values.refresh !== undefined) args.refresh = values.refresh;
  if (values['include-files'] !== undefined) args.includeFiles = values['include-files'];
  if (values['within-hours'] !== undefined) {
    const hours = Number(values['within-hours']);
    if (!/^\d+$/.test(values['within-hours']) || !Number.isSafeInteger(hours) || hours < 1) {
      return usageError('The deadline window must be a positive integer.');
    }
    args.withinHours = hours;
  }

  try {
    signal?.throwIfAborted();
    const config = readConfig(io.env);
    const demo = values.demo ?? config.demo;
    let effectiveCookie = config.cookie;
    let effectiveOrigin = config.origin;
    if (!demo && !config.bridge && !effectiveCookie) {
      const saved = await loadSession(config.stateDir, config.profile ?? 'default', config.origin);
      if (saved) {
        effectiveCookie = saved.cookie;
        effectiveOrigin ??= saved.origin;
      }
    }
    const app = createApplication({
      ...config,
      origin: effectiveOrigin,
      cookie: effectiveCookie,
      demo,
      outputDir: values['output-dir'] ?? config.outputDir,
    });
    const result = await app.run(name, args, signal);
    signal?.throwIfAborted();
    io.stdout(`${JSON.stringify(result ?? null, null, 2)}\n`);
    return 0;
  } catch (error) {
    if (signal?.aborted) {
      io.stderr('Operation cancelled.\n');
      return 130;
    }
    const message = formatPublicError(error);
    if (message === 'invalid-arguments') return usageError('Invalid command arguments.');
    io.stderr(`${message}\n`);
    return 1;
  }
}
