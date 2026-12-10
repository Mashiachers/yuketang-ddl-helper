import { randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { exportAsZip, sanitizeData } from '../core/resources/exportService';
import { recordDownloadOutcome } from '../core/resources/indexStore';
import { neutralizeActiveExtension, sanitizeFilename, sanitizePathSegment } from '../core/resources/naming';
import type { ExportMode } from '../types/resources';
import { createNodeServices } from './adapters';
import { toolDefinitions, type ToolName } from './commands';

class ApplicationError extends Error {}

const errorCodes = new Set([
  'unauthorized', 'not-found', 'http-error', 'network-error', 'invalid-response',
  'cors-blocked', 'timeout', 'cancelled', 'size-limit-exceeded', 'unsupported-format',
  'bridge-offline', 'bridge-auth-failed', 'bridge-timeout', 'bridge-unsupported-action', 'yuketang-tab-not-open',
  'port-in-use', 'sharp-missing', 'permission-denied', 'index-locked',
]);

function resourceError(code: string) {
  return new ApplicationError(errorCodes.has(code) ? code : 'resource-operation-failed');
}

export function formatPublicError(error: unknown): string {
  if (error instanceof ApplicationError) return error.message;
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    if (errorCodes.has(error.code)) return error.code;
    if (error.code === 'EADDRINUSE') return 'port-in-use';
    if (error.code === 'EACCES' || error.code === 'EPERM') return 'permission-denied';
    if ((error.code === 'ERR_MODULE_NOT_FOUND' || error.code === 'MODULE_NOT_FOUND') &&
        error instanceof Error && /\bsharp\b/i.test(error.message)) return 'sharp-missing';
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError') return 'cancelled';
    if (error.message === 'The local resource index is locked') return 'index-locked';
    const discovery = /^Resource discovery failed: ([a-z-]+)$/.exec(error.message);
    if (discovery) return resourceError(discovery[1]).message;
  }
  return 'operation-failed';
}

interface CommandArgs {
  courseId?: string;
  resourceKey?: string;
  refresh?: boolean;
  withinHours?: number;
  since?: string;
  mode?: ExportMode;
  includeFiles?: boolean;
  query?: string;
  limit?: number;
}

interface Rule {
  type: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  format?: string;
  enum?: readonly string[];
}

function matchesRule(value: unknown, rule: Rule): boolean {
  if (rule.type === 'boolean') return typeof value === 'boolean';
  if (rule.type === 'integer') {
    return typeof value === 'number' && Number.isInteger(value) &&
      value >= rule.minimum! && value <= rule.maximum!;
  }
  if (typeof value !== 'string' || !value.trim() || value.length < (rule.minLength ?? 1) ||
    value.length > (rule.maxLength ?? 128)) return false;
  if (rule.enum) return rule.enum.includes(value);
  if (rule.format === 'date-time') {
    return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
      && Number.isFinite(Date.parse(value));
  }
  return true;
}

function parseArgs(name: ToolName, input: unknown): CommandArgs {
  const schema = toolDefinitions[name].inputSchema;
  if (input === null || typeof input !== 'object' || Array.isArray(input) ||
      schema.required?.some(key => !Object.hasOwn(input, key)) ||
      Object.entries(input).some(([key, value]) => !Object.hasOwn(schema.properties, key) ||
        !matchesRule(value, schema.properties[key] as Rule))) throw new ApplicationError('invalid-arguments');
  return { ...input };
}

// Keep operational URLs and arbitrary upstream metadata inside the connector.
function publicData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicData);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) =>
    /(?:url|href)$/i.test(key) || ['metadata', 'slideImages', 'localPath'].includes(key)
      ? [] : [[key, publicData(item)]]));
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function splitOutputName(filename: string): [string, string] {
  const dot = filename.lastIndexOf('.');
  return dot > 0 && filename.length - dot <= 32 ? [filename.slice(0, dot), filename.slice(dot)] : [filename, ''];
}

async function saveOutput(
  outputDir: string, courseName: string | undefined, name: string, bytes: Uint8Array, signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  const targetDir = courseName ? join(outputDir, sanitizePathSegment(courseName, 'course')) : outputDir;
  if (targetDir !== outputDir) await mkdir(targetDir, { recursive: true, mode: 0o700 });
  const safeName = neutralizeActiveExtension(sanitizeFilename(name));
  const [base, ext] = splitOutputName(safeName);

  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    const candidate = attempt === 1
      ? safeName
      : attempt <= 100 ? `${base}-${attempt}${ext}` : `${base}-${randomUUID().slice(0, 8)}${ext}`;
    const path = join(targetDir, candidate);
    try {
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600, signal });
      return { path };
    } catch (error) {
      if (hasErrorCode(error, 'EEXIST')) continue;
      await unlink(path).catch(() => {});
      throw error;
    }
  }
}

async function removeOutput({ path }: { path: string }) {
  await unlink(path).catch(() => {});
}

function filterAndLimit<T>(
  items: T[], query: string | undefined, limit: number | undefined, getFields: (item: T) => Array<string | undefined>,
): T[] {
  let result = items;
  if (query !== undefined) {
    const needle = query.trim().toLowerCase();
    result = result.filter(item => getFields(item).some(field => field?.toLowerCase().includes(needle)));
  }
  return limit !== undefined ? result.slice(0, limit) : result;
}

interface SingleflightEntry<T> {
  promise: Promise<T>;
  controller: AbortController;
  waiters: number;
}

function awaitFlight<T>(entry: SingleflightEntry<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  entry.waiters++;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.waiters--;
      if (entry.waiters === 0) entry.controller.abort(signal?.reason);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    void entry.promise.then(
      value => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        entry.waiters--;
        resolve(value);
      },
      error => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        entry.waiters--;
        reject(error);
      },
    );
  });
}

type ServiceOptions = Parameters<typeof createNodeServices>[0];
type ApplicationOptions = Omit<ServiceOptions, 'bridge'> & {
  bridge?: ServiceOptions['bridge'] | boolean;
  outputDir: string;
};

export function createApplication(options: ApplicationOptions) {
  // The CLI passes the environment configuration directly. MCP resolves the flag to a running bridge.
  if (options.bridge === true && !options.demo) throw resourceError('bridge-offline');
  const bridge = typeof options.bridge === 'object' ? options.bridge : undefined;
  const { origin, sourcePlatform, resource, download, loadIndex, saveIndex, syncBridgeCourses } =
    createNodeServices({ ...options, bridge });
  const lazyBridgeSync = !options.demo && !!bridge?.discoverResources;
  let coursesLoaded = false;
  let fullSynced = false;
  const hydratedCourses = new Set<string>();
  const outputDir = resolve(options.outputDir);
  let coursesFlight: SingleflightEntry<void> | undefined;
  let fullSyncFlight: SingleflightEntry<void> | undefined;
  const hydrationFlights = new Map<string, SingleflightEntry<void>>();
  let indexWriteQueue = Promise.resolve();

  function withIndexWriteLock<T>(task: () => Promise<T>): Promise<T> {
    const result = indexWriteQueue.then(task);
    indexWriteQueue = result.then(() => {}, () => {});
    return result;
  }

  function runSingleflight(
    getEntry: () => SingleflightEntry<void> | undefined,
    setEntry: (entry: SingleflightEntry<void> | undefined) => void,
    task: (signal: AbortSignal) => Promise<void>,
    refresh?: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (!refresh) {
      const existing = getEntry();
      if (existing) return awaitFlight(existing, signal);
    }
    const controller = new AbortController();
    const entry: SingleflightEntry<void> = {
      controller,
      waiters: 0,
      promise: Promise.resolve(),
    };
    const promise = task(controller.signal).finally(() => {
      if (getEntry() === entry) setEntry(undefined);
    });
    // Prevent unhandled rejection if all callers abort before the shared task settles.
    promise.catch(() => {});
    entry.promise = promise;
    setEntry(entry);
    return awaitFlight(entry, signal);
  }

  async function requireCourse(id: string, signal?: AbortSignal) {
    const course = await resource.getCourse(id, signal);
    if (!course) throw new ApplicationError('course-not-found');
    return course;
  }

  async function ensureBridgeCourses(refresh?: boolean, signal?: AbortSignal) {
    if (coursesLoaded && !refresh) return;
    await runSingleflight(
      () => coursesFlight,
      entry => { coursesFlight = entry; },
      async sharedSignal => {
        const snapshot = await syncBridgeCourses(sharedSignal);
        if (snapshot.error) throw resourceError(snapshot.error);
        coursesLoaded = true;
        hydratedCourses.clear();
        fullSynced = false;
      },
      refresh,
      signal,
    );
  }

  async function runFullSync(refresh?: boolean, signal?: AbortSignal) {
    await runSingleflight(
      () => fullSyncFlight,
      entry => { fullSyncFlight = entry; },
      async sharedSignal => {
        const snapshot = await resource.syncResources({ signal: sharedSignal });
        if (snapshot.error) throw resourceError(snapshot.error);
        if (lazyBridgeSync) {
          coursesLoaded = true;
          fullSynced = snapshot.failedCourses === 0;
          if (fullSynced) hydratedCourses.clear();
        }
      },
      refresh,
      signal,
    );
  }

  async function requireHydratedCourse(id: string, refresh?: boolean, signal?: AbortSignal) {
    if (lazyBridgeSync) await ensureBridgeCourses(false, signal);
    const course = await requireCourse(id, signal);
    if (!lazyBridgeSync || (!refresh && (fullSynced || hydratedCourses.has(id)))) return course;
    await runSingleflight(
      () => hydrationFlights.get(id),
      entry => {
        if (entry) hydrationFlights.set(id, entry);
        else hydrationFlights.delete(id);
      },
      async sharedSignal => {
        const snapshot = await resource.syncResources({ courseIds: [id], signal: sharedSignal });
        if (snapshot.error) throw resourceError(snapshot.error);
        if (!snapshot.failedCourses && snapshot.courses.some(item => item.id === id)) {
          hydratedCourses.add(id);
        } else {
          fullSynced = false;
          hydratedCourses.delete(id);
        }
      },
      refresh,
      signal,
    );
    return hydratedCourses.has(id) ? requireCourse(id, signal) : course;
  }

  async function execute(name: ToolName, args: CommandArgs, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    if (lazyBridgeSync) {
      if (name === 'list_courses' || name === 'get_course') {
        await ensureBridgeCourses(args.refresh, signal);
      } else if ((name === 'get_upcoming_deadlines' && (args.refresh || !fullSynced)) ||
          (name === 'get_changes_since' && (args.refresh !== false || !fullSynced))) {
        await runFullSync(args.refresh, signal);
      }
    } else if (args.refresh ?? (name === 'get_changes_since')) {
      await runFullSync(args.refresh, signal);
    }

    switch (name) {
      case 'list_courses': {
        const courses = await resource.listCourses(signal);
        return filterAndLimit(courses, args.query, args.limit,
          course => [course.name, course.id, course.teacher, course.term, course.description]);
      }
      case 'get_course': return requireCourse(args.courseId!, signal);
      case 'list_assignments': {
        const { id } = await requireHydratedCourse(args.courseId!, args.refresh, signal);
        const [assignments, exams] = await Promise.all([resource.listAssignments(id, signal), resource.listExams(id, signal)]);
        return {
          assignments: filterAndLimit(assignments, args.query, args.limit,
            item => [item.title, item.summary, item.courseName, item.kind]),
          exams: filterAndLimit(exams, args.query, args.limit,
            item => [item.title, item.summary, item.courseName]),
        };
      }
      case 'get_upcoming_deadlines': return resource.getUpcomingDeadlines(args.withinHours, signal);
      case 'list_course_materials': {
        const { id } = await requireHydratedCourse(args.courseId!, args.refresh, signal);
        const materials = await resource.listMaterials(id, signal);
        return filterAndLimit(materials, args.query, args.limit,
          item => [item.title, item.filename, item.chapterTitle, item.type]);
      }
      case 'get_sync_status': return resource.getSyncStatus();
      case 'get_changes_since': return resource.getChangesSince(args.since!, signal);
      case 'download_material': {
        const course = await requireHydratedCourse(args.courseId!, args.refresh, signal);
        const material = (await resource.listMaterials(course.id, signal)).find(item => item.resourceKey === args.resourceKey);
        if (!material) throw new ApplicationError('material-not-found');
        const result = await download.downloadMaterial(material, { signal, mergeSlideImagesToPdf: true, skipAlreadyDownloaded: false });
        signal?.throwIfAborted();
        if (result.status !== 'downloaded' || !result.bytes || !result.filename) {
          await withIndexWriteLock(async () => {
            const index = await loadIndex(origin, sourcePlatform);
            await saveIndex(recordDownloadOutcome(index, result));
          });
          throw resourceError(result.errorCode ?? 'invalid-response');
        }
        const output = await saveOutput(outputDir, course.name, result.filename, result.bytes, signal);
        try {
          await withIndexWriteLock(async () => {
            const index = await loadIndex(origin, sourcePlatform);
            await saveIndex(recordDownloadOutcome(index, result));
          });
        } catch (error) {
          await removeOutput(output);
          throw error;
        }
        return { path: output.path, resourceKey: material.resourceKey, size: result.size, checksum: result.checksum };
      }
      case 'export_course': {
        const course = await requireHydratedCourse(args.courseId!, args.refresh, signal);
        const mode = args.mode ?? 'knowledge-base';
        const [materials, assignments, exams, announcements] = await Promise.all([
          resource.listMaterials(course.id, signal), resource.listAssignments(course.id, signal),
          resource.listExams(course.id, signal), resource.listAnnouncements(course.id, signal),
        ]);
        const includeFiles = args.includeFiles && (mode === 'knowledge-base' || mode === 'notebooklm');
        const downloadedItems = includeFiles
          ? (await download.downloadBatch(materials, { signal, mergeSlideImagesToPdf: true, skipAlreadyDownloaded: false })).items
          : undefined;
        signal?.throwIfAborted();
        const exportData = { courses: [course], materials, assignments, exams, announcements };
        const bundle = await exportAsZip({
          ...publicData(exportData) as typeof exportData,
          mode, sourceOrigin: origin, sourcePlatform, downloadedItems, signal,
        });
        const { path } = await saveOutput(outputDir, course.name, bundle.filename, bundle.zipBytes, signal);
        return { path, manifest: bundle.manifest };
      }
    }
  }

  return {
    async run(name: ToolName, args: unknown = {}, signal?: AbortSignal): Promise<unknown> {
      if (!Object.hasOwn(toolDefinitions, name)) throw new ApplicationError('unknown-command');
      const parsed = parseArgs(name, args);
      const data = await execute(name, parsed, signal);
      // Preserve the exact local output path for callers opening the file.
      const sanitized = sanitizeData(publicData(data));
      if (data && typeof data === 'object' && 'path' in data) return { ...sanitized as object, path: data.path };
      return sanitized;
    },
  };
}
