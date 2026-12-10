import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { readZipEntryNames } from '../src/core/resources/zip';
import { createApplication, formatPublicError } from '../src/node/application';

it('runs the nine offline commands and includes previously downloaded files in exports', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'yuketang-application-'));
  try {
    const options = { demo: true, outputDir: join(directory, 'output'), stateDir: join(directory, 'state') };
    const app = createApplication(options);
    const courseId = 'demo-signals';
    const resourceKey = 'demo-signals:image_slides:slide-pages';
    const selection = { courseId, resourceKey };
    expect(await app.run('list_courses', {})).toMatchObject([{ id: courseId }, { id: 'demo-systems' }]);
    expect(await app.run('get_course', { courseId })).toMatchObject({ id: courseId });
    expect(await app.run('list_assignments', { courseId })).toMatchObject({ assignments: expect.any(Array), exams: expect.any(Array) });
    expect(await app.run('get_upcoming_deadlines', {})).toEqual(expect.any(Array));
    const materials = await app.run('list_course_materials', { courseId });
    expect(materials).toEqual(expect.arrayContaining([expect.objectContaining({ resourceKey })]));
    expect(JSON.stringify(materials)).not.toMatch(/downloadUrl|slideImages|sourceUrl/);

    const first = await app.run('download_material', selection) as { path: string };
    expect((await readFile(first.path)).subarray(0, 5).toString()).toBe('%PDF-');
    // Organized under course-named subdirectory (not random yuketang-xxxxxx clutter)
    expect(basename(dirname(first.path))).not.toMatch(/^yuketang-/);
    const second = await app.run('download_material', selection) as { path: string };
    expect(second.path).not.toBe(first.path);
    expect(dirname(second.path)).toBe(dirname(first.path));
    expect(basename(second.path)).toMatch(/-2\.pdf$/);
    const bundle = await app.run('export_course', { courseId, includeFiles: true }) as { path: string };
    const entries = readZipEntryNames(await readFile(bundle.path));
    expect(entries).toEqual(expect.arrayContaining([expect.stringMatching(/采样与量化图示\.pdf$/)]));

    const reopened = createApplication(options);
    expect(await reopened.run('get_sync_status')).toMatchObject({ downloadedMaterials: 1 });
    const since = '2020-01-01T00:00:00Z';
    expect(await reopened.run('get_changes_since', { since })).toMatchObject({
      since, newMaterials: expect.any(Array), updatedMaterials: expect.any(Array),
    });
    expect(await app.run('export_course', { courseId, outputDir: 'bad' }).catch(formatPublicError)).toBe('invalid-arguments');
    expect(await app.run('export_course', { courseId, mode: 'notebooklm' }).catch(formatPublicError)).toBe('invalid-arguments');
    expect(await app.run('export_course', { courseId, mode: 'ai-context' }).catch(formatPublicError)).toBe('invalid-arguments');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('supports query and limit filtering on list tools and rejects invalid limits', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'yuketang-query-limit-'));
  try {
    const app = createApplication({ demo: true, outputDir: join(directory, 'output'), stateDir: join(directory, 'state') });
    const limitedCourses = await app.run('list_courses', { limit: 1 }) as Array<{ id: string }>;
    expect(limitedCourses).toHaveLength(1);
    const queriedCourses = await app.run('list_courses', { query: 'systems' }) as Array<{ id: string }>;
    expect(queriedCourses).toEqual([expect.objectContaining({ id: 'demo-systems' })]);

    const limitedMaterials = await app.run('list_course_materials', { courseId: 'demo-signals', limit: 1 }) as unknown[];
    expect(limitedMaterials).toHaveLength(1);
    const queriedMaterials = await app.run('list_course_materials', { courseId: 'demo-signals', query: '采样' }) as Array<{ title: string }>;
    expect(queriedMaterials.length).toBeGreaterThanOrEqual(1);
    expect(queriedMaterials.every(item => item.title.includes('采样'))).toBe(true);

    const limitedAssignments = await app.run('list_assignments', { courseId: 'demo-signals', limit: 1 }) as {
      assignments: unknown[]; exams: unknown[];
    };
    expect(limitedAssignments.assignments.length).toBeLessThanOrEqual(1);
    expect(limitedAssignments.exams.length).toBeLessThanOrEqual(1);

    await expect(app.run('list_courses', { limit: 0 }).catch(formatPublicError)).resolves.toBe('invalid-arguments');
    await expect(app.run('list_courses', { limit: 501 }).catch(formatPublicError)).resolves.toBe('invalid-arguments');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('maps operational errors to actionable safe public error codes without leaking details', () => {
  expect(formatPublicError(Object.assign(new Error('listen EADDRINUSE 127.0.0.1:43127'), { code: 'EADDRINUSE' }))).toBe('port-in-use');
  expect(formatPublicError(Object.assign(new Error("Cannot find package 'sharp' imported from /secret/path"), { code: 'ERR_MODULE_NOT_FOUND' }))).toBe('sharp-missing');
  expect(formatPublicError(Object.assign(new Error('EACCES: permission denied, open /secret/file'), { code: 'EACCES' }))).toBe('permission-denied');
  expect(formatPublicError(new Error('The local resource index is locked'))).toBe('index-locked');
});

it('coalesces concurrent syncs via singleflight and only aborts shared work when all waiters abort', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'yuketang-singleflight-'));
  try {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let capturedSignal: AbortSignal | undefined;
    const listCourses = vi.fn(async (_origin: string, signal?: AbortSignal) => {
      capturedSignal = signal;
      await gate;
      return {
        origin: 'https://changjiang.yuketang.cn',
        sourcePlatform: '长江雨课堂',
        courses: [{ id: 'c1', name: 'Signal Processing' }],
      };
    });
    const app = createApplication({
      origin: 'https://changjiang.yuketang.cn',
      stateDir: join(directory, 'state'),
      outputDir: join(directory, 'output'),
      bridge: { listCourses, discoverResources: vi.fn() },
    });

    const abortOne = new AbortController();
    const first = app.run('list_courses', {}, abortOne.signal);
    const second = app.run('list_courses', {});
    abortOne.abort();
    await expect(first).rejects.toThrow();
    expect(capturedSignal?.aborted).toBe(false);
    release();
    await expect(second).resolves.toMatchObject([{ id: 'c1' }]);
    expect(listCourses).toHaveBeenCalledTimes(1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
