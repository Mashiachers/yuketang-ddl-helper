import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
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
    const second = await app.run('download_material', selection) as { path: string };
    expect(second.path).not.toBe(first.path);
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
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
