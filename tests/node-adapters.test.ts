import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDemoResourceDiscovery } from '../src/core/resources/demoResources';
import { createNodeFetch, createNodeServices } from '../src/node/adapters';

const origin = 'https://changjiang.yuketang.cn';
const cdn = 'https://yangtse-pri-ups.yuketang.cn';
const cookie = 'sessionid=fixture-session; csrftoken=fixture-csrf';
const tempDirs: string[] = [];

async function stateDirectory() {
  const dir = await mkdtemp(join(tmpdir(), 'yuketang-node-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('Node request boundaries', () => {
  it('adds session headers only on the selected origin and handles the approved CDN anonymously', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: cdn + '/deck.jpg' } }))
      .mockResolvedValueOnce(new Response('fixture'));
    const fetch = createNodeFetch(origin, cookie, 'download', fetchImpl);
    const response = await fetch(origin + '/material', {
      headers: { 'x-csrftoken': 'fixture-csrf', authorization: 'Bearer fixture' },
    });
    expect(await response.text()).toBe('fixture');
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([origin + '/material', cdn + '/deck.jpg']);
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ redirect: 'manual', credentials: 'omit', method: 'GET' });
    const [initial, external] = fetchImpl.mock.calls.map(([, init]) => new Headers(init?.headers));
    expect(initial.get('cookie')).toBe(cookie);
    expect(initial.get('x-csrftoken')).toBe('fixture-csrf');
    expect(initial.has('authorization')).toBe(false);
    expect([...external]).toEqual([]);
  });

  it('blocks off-policy URLs, writes and redirect destinations before the request', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, {
      status: 302, headers: { location: 'https://unapproved.example/login' },
    }));
    const fetch = createNodeFetch(origin, cookie, 'download', fetchImpl);
    expect((await fetch(origin + '/material')).status).toBe(400);
    expect((await fetch(origin + '/material', { method: 'POST' })).status).toBe(405);
    expect((await fetch('http://changjiang.yuketang.cn/material')).status).toBe(400);
    expect((await fetch('https://user:password@changjiang.yuketang.cn/material')).status).toBe(400);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('recognizes a login redirect and keeps metadata requests on their original origin', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, {
      status: 302, headers: { location: 'https://www.yuketang.cn/v2/web/login?next=ignored' },
    }));
    const fetch = createNodeFetch(origin, cookie, 'metadata', fetchImpl);
    expect((await fetch(origin + '/metadata')).status).toBe(401);
    expect((await fetch(cdn + '/metadata')).status).toBe(400);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('keeps demo discovery offline and converts Node PNG and WebP slides', async () => {
    const { default: sharp } = await import('sharp');
    const image = sharp({ create: { width: 12, height: 8, channels: 4, background: 'white' } });
    const png = await image.clone().png().toBuffer();
    const webp = await image.webp().toBuffer();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => new Response(Uint8Array.from(png), { headers: { 'Content-Type': 'image/png' } }))
      .mockImplementationOnce(async () => new Response(Uint8Array.from(webp), { headers: { 'Content-Type': 'image/webp' } }));
    vi.stubGlobal('fetch', fetch);
    const stateDir = await stateDirectory();
    const demo = createNodeServices({ stateDir, demo: true });
    const course = (await demo.resource.listCourses())[0];
    const slides = (await demo.resource.listMaterials(course.id)).find(item => item.type === 'image_slides')!;
    const demoResult = await demo.download.downloadMaterial(slides);
    expect(demoResult.status).toBe('downloaded');
    expect(fetch).not.toHaveBeenCalled();
    const live = createNodeServices({ stateDir, origin, cookie });
    const result = await live.download.downloadMaterial({
      ...slides, sourcePlatform: live.sourcePlatform,
      slideImages: slides.slideImages!.map((page, index) => ({ ...page, url: cdn + '/' + index, width: undefined, height: undefined })),
    });
    expect(result.status).toBe('downloaded');
    expect(Buffer.from(result.bytes!).toString('ascii')).toContain('/Count 2');
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('local resource index', () => {
  it('merges independent saves and isolates profiles and demo', async () => {
    const stateDir = await stateDirectory();
    const first = createNodeServices({ stateDir, origin, cookie });
    const second = createNodeServices({ stateDir, origin, cookie });
    const otherProfile = createNodeServices({ stateDir, origin, cookie, profile: 'second' });
    const demo = createNodeServices({ stateDir, demo: true });
    const read = (services: typeof first) => services.loadIndex(services.origin, services.sourcePlatform);
    const [a, b] = await Promise.all([read(first), read(second)]);
    await Promise.all([
      first.saveIndex({ ...a, knownResourceKeys: ['class-a:slides:file-1'] }),
      second.saveIndex({ ...b, knownResourceKeys: ['class-b:slides:file-2'] }),
    ]);
    expect((await read(first)).knownResourceKeys.sort()).toEqual(['class-a:slides:file-1', 'class-b:slides:file-2']);
    expect((await read(otherProfile)).knownResourceKeys).toEqual([]);
    expect((await read(demo)).knownResourceKeys).toEqual([]);
    const files = await readdir(stateDir);
    expect(files).toHaveLength(1);
    const file = join(stateDir, files[0]);
    const text = await readFile(file, 'utf8');
    expect(text).not.toContain('fixture-session');
    const dirty = JSON.parse(text);
    dirty.knownResourceKeys.push('sessionid=fixture-old');
    dirty.records['class-c:slides:file-1'] = { url: 'https://invalid.example/?token=secret' };
    dirty.materialHistory['class-z:slides:file-3'] = { firstSeenAt: '2026-11-01', token: 'fixture-old' };
    await writeFile(file, JSON.stringify(dirty), 'utf8');
    const clean = await read(first);
    await first.saveIndex(clean);
    expect(clean.knownResourceKeys).not.toContain('sessionid=fixture-old');
    expect(clean.records).toEqual({});
    expect(await readFile(file, 'utf8')).not.toContain('fixture-old');
  });

  it('persists material history for change queries after restarting a demo session', async () => {
    const stateDir = await stateDirectory();
    const first = createNodeServices({ stateDir, demo: true });
    const cutoff = new Date(Date.now() - 60_000).toISOString();
    await first.resource.listCourses();
    const second = createNodeServices({ stateDir, demo: true });
    const recent = await second.resource.getChangesSince(cutoff);
    expect(recent.newMaterials).toHaveLength(createDemoResourceDiscovery().materials.length);
  });
});
