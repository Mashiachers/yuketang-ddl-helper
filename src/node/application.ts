import { mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { exportAsZip, sanitizeData } from '../core/resources/exportService';
import { recordDownloadOutcome } from '../core/resources/indexStore';
import { neutralizeActiveExtension, sanitizeFilename } from '../core/resources/naming';
import type { ExportMode } from '../types/resources';
import { createNodeServices } from './adapters';
import { toolDefinitions, type ToolName } from './commands';

class ApplicationError extends Error {}

const errorCodes = new Set([
  'unauthorized', 'not-found', 'http-error', 'network-error', 'invalid-response',
  'cors-blocked', 'timeout', 'cancelled', 'size-limit-exceeded', 'unsupported-format',
  'bridge-offline', 'bridge-auth-failed', 'bridge-timeout', 'bridge-unsupported-action', 'yuketang-tab-not-open',
]);

function resourceError(code: string) {
  return new ApplicationError(errorCodes.has(code) ? code : 'resource-operation-failed');
}

export function formatPublicError(error: unknown): string {
  if (error instanceof ApplicationError) return error.message;
  if (typeof error === 'object' && error !== null && 'code' in error &&
      typeof error.code === 'string' && errorCodes.has(error.code)) return error.code;
  if (error instanceof Error) {
    if (error.name === 'AbortError') return 'cancelled';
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

async function saveOutput(outputDir: string, name: string, bytes: Uint8Array, signal?: AbortSignal) {
  signal?.throwIfAborted();
  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  const runDir = await mkdtemp(join(outputDir, 'yuketang-'));
  const path = join(runDir, neutralizeActiveExtension(sanitizeFilename(name)));
  try {
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600, signal });
    return { path, runDir };
  } catch (error) {
    await removeOutput({ path, runDir });
    throw error;
  }
}

async function removeOutput({ path, runDir }: { path: string; runDir: string }) {
  await unlink(path).catch(() => {});
  await rmdir(runDir).catch(() => {});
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
  let queue = Promise.resolve();

  async function requireCourse(id: string, signal?: AbortSignal) {
    const course = await resource.getCourse(id, signal);
    if (!course) throw new ApplicationError('course-not-found');
    return course;
  }

  async function ensureBridgeCourses(refresh?: boolean, signal?: AbortSignal) {
    if (coursesLoaded && !refresh) return;
    const snapshot = await syncBridgeCourses(signal);
    if (snapshot.error) throw resourceError(snapshot.error);
    coursesLoaded = true;
    hydratedCourses.clear();
    fullSynced = false;
  }

  async function requireHydratedCourse(id: string, refresh?: boolean, signal?: AbortSignal) {
    if (lazyBridgeSync) await ensureBridgeCourses(false, signal);
    const course = await requireCourse(id, signal);
    if (!lazyBridgeSync || (!refresh && (fullSynced || hydratedCourses.has(id)))) return course;
    const snapshot = await resource.syncResources({ courseIds: [id], signal });
    if (snapshot.error) throw resourceError(snapshot.error);
    if (!snapshot.failedCourses && snapshot.courses.some(item => item.id === id)) {
      hydratedCourses.add(id);
      return requireCourse(id, signal);
    }
    fullSynced = false;
    hydratedCourses.delete(id);
    return course;
  }

  async function execute(name: ToolName, args: CommandArgs, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    if (lazyBridgeSync) {
      if (name === 'list_courses' || name === 'get_course') {
        await ensureBridgeCourses(args.refresh, signal);
      } else if ((name === 'get_upcoming_deadlines' && (args.refresh || !fullSynced)) ||
          (name === 'get_changes_since' && (args.refresh !== false || !fullSynced))) {
        const snapshot = await resource.syncResources({ signal });
        if (snapshot.error) throw resourceError(snapshot.error);
        coursesLoaded = true;
        fullSynced = snapshot.failedCourses === 0;
        if (fullSynced) hydratedCourses.clear();
      }
    } else if (args.refresh ?? (name === 'get_changes_since')) {
      const snapshot = await resource.syncResources({ signal });
      if (snapshot.error) throw resourceError(snapshot.error);
    }

    switch (name) {
      case 'list_courses': return resource.listCourses(signal);
      case 'get_course': return requireCourse(args.courseId!, signal);
      case 'list_assignments': {
        const { id } = await requireHydratedCourse(args.courseId!, args.refresh, signal);
        const [assignments, exams] = await Promise.all([resource.listAssignments(id, signal), resource.listExams(id, signal)]);
        return { assignments, exams };
      }
      case 'get_upcoming_deadlines': return resource.getUpcomingDeadlines(args.withinHours, signal);
      case 'list_course_materials': {
        const { id } = await requireHydratedCourse(args.courseId!, args.refresh, signal);
        return resource.listMaterials(id, signal);
      }
      case 'get_sync_status': return resource.getSyncStatus();
      case 'get_changes_since': return resource.getChangesSince(args.since!, signal);
      case 'download_material': {
        const { id } = await requireHydratedCourse(args.courseId!, args.refresh, signal);
        const material = (await resource.listMaterials(id, signal)).find(item => item.resourceKey === args.resourceKey);
        if (!material) throw new ApplicationError('material-not-found');
        const result = await download.downloadMaterial(material, { signal, mergeSlideImagesToPdf: true, skipAlreadyDownloaded: false });
        signal?.throwIfAborted();
        const index = await loadIndex(origin, sourcePlatform);
        if (result.status !== 'downloaded' || !result.bytes || !result.filename) {
          await saveIndex(recordDownloadOutcome(index, result));
          throw resourceError(result.errorCode ?? 'invalid-response');
        }
        const output = await saveOutput(outputDir, result.filename, result.bytes, signal);
        try {
          await saveIndex(recordDownloadOutcome(index, result));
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
        const { path } = await saveOutput(outputDir, bundle.filename, bundle.zipBytes, signal);
        return { path, manifest: bundle.manifest };
      }
    }
  }

  return {
    async run(name: ToolName, args: unknown = {}, signal?: AbortSignal): Promise<unknown> {
      if (!Object.hasOwn(toolDefinitions, name)) throw new ApplicationError('unknown-command');
      const parsed = parseArgs(name, args);
      const result = queue.then(() => execute(name, parsed, signal));
      queue = result.then(() => {}, () => {});
      const data = await result;
      // Preserve the exact local output path for callers opening the file.
      const sanitized = sanitizeData(publicData(data));
      if (data && typeof data === 'object' && 'path' in data) return { ...sanitized as object, path: data.path };
      return sanitized;
    },
  };
}
