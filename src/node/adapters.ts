import { resolve } from 'node:path';
import { detectPlatform, isYuketangHost } from '../core/platform/detector';
import { discoverCourseResources } from '../core/resources/adapter';
import { createDemoFileBytes, createDemoResourceDiscovery } from '../core/resources/demoResources';
import { createDownloadService } from '../core/resources/downloadService';
import type { SlideImageConverter } from '../core/resources/pdf';
import { createResourceService, type ResourceSyncOptions } from '../core/resources/resourceService';
import type { BridgeListCoursesResult } from '../types/bridge';
import type { ResourceDiscoveryResult } from '../types/resources';
import { BridgeOperationError } from './bridgeServer';
import { createIndexStorage } from './indexStorage';

const slideCdn = 'https://yangtse-pri-ups.yuketang.cn';
const redirects = new Set([301, 302, 303, 307, 308]);
const platformHeaderNames = ['accept', 'x-csrftoken', 'xtbz', 'university-id', 'classroom-id'];

function isHttps(url: URL): boolean {
  return url.protocol === 'https:' && !url.username && !url.password && !url.port;
}

function isLogin(url: URL): boolean {
  if (!isHttps(url) || !isYuketangHost(url.hostname)) return false;
  return /(?:^|\/)(?:login|log-in|sign-?in|sso)(?:[/.]|$)/i.test(url.pathname) ||
    /^#\/(?:login|sign-?in)(?:[/?]|$)/i.test(url.hash);
}

export function createNodeFetch(
  origin: string,
  cookie: string,
  purpose: 'metadata' | 'download',
  fetchImpl = globalThis.fetch,
): typeof fetch {
  const platform = new URL(origin);
  if (!isHttps(platform) || !isYuketangHost(platform.hostname) || platform.origin !== origin || origin === slideCdn) {
    throw new Error('Expected a Yuketang HTTPS origin');
  }
  const allowed = (url: URL): boolean => isHttps(url) &&
    (url.origin === origin || (purpose === 'download' && url.origin === slideCdn));

  return async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    if (method !== 'GET' || init?.body != null || request?.body != null) return new Response(null, { status: 405 });

    let url = new URL(request ? request.url : String(input));
    const platformHeaders = new Headers(init?.headers ?? request?.headers);
    const signal = init?.signal ?? request?.signal;
    for (let hops = 0; ; hops++) {
      signal?.throwIfAborted();
      if (!allowed(url)) return new Response(null, { status: 400 });
      const headers = new Headers();
      if (url.origin === origin) {
        for (const name of platformHeaderNames) {
          const value = platformHeaders.get(name);
          if (value) headers.set(name, value);
        }
        if (cookie) headers.set('Cookie', cookie);
      }
      const response = await fetchImpl(url, {
        method: 'GET', headers, signal, redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer',
      });
      if (!redirects.has(response.status)) return response;
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location) return new Response(null, { status: 400 });

      let target: URL;
      try { target = new URL(location, url); }
      catch { return new Response(null, { status: 400 }); }
      if (isLogin(target)) return new Response(null, { status: 401 });
      if (purpose !== 'download' || hops >= 3 || !allowed(target) ||
          (url.origin !== origin && target.origin === origin)) {
        return new Response(null, { status: 400 });
      }
      url = target;
    }
  };
}

const convertSlideImage: SlideImageConverter = async ({ bytes }) => {
  const png = bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((value, i) => bytes[i] === value);
  const webp = bytes.length >= 12 &&
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') === 'RIFF' &&
    Buffer.from(bytes.subarray(8, 12)).toString('ascii') === 'WEBP';
  if (!png && !webp) throw new Error('Unsupported slide image format');
  const { default: sharp } = await import('sharp');
  const { data, info } = await sharp(bytes, { limitInputPixels: 20_000_000 })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 92 })
    .toBuffer({ resolveWithObject: true });
  return { bytes: data, width: info.width, height: info.height };
};

export interface NodeServiceOptions {
  origin?: string;
  cookie?: string;
  demo?: boolean;
  stateDir: string;
  profile?: string;
  bridge?: { listCourses(origin: string, signal?: AbortSignal): Promise<BridgeListCoursesResult> };
}

export function createNodeServices({
  origin: originInput, cookie = '', demo = false, stateDir, profile = 'default', bridge,
}: NodeServiceOptions) {
  const requestedOrigin = demo ? 'https://demo.yuketang.cn' : originInput ?? 'https://changjiang.yuketang.cn';
  const platform = detectPlatform(requestedOrigin, demo || bridge ? '' : cookie);
  if (!platform || !isHttps(new URL(requestedOrigin)) ||
      ![platform.origin, platform.origin + '/'].includes(requestedOrigin)) {
    throw new Error('Expected a Yuketang HTTPS origin');
  }
  if (!demo && !bridge && (!/^[\x20-\x7e]{1,16384}$/.test(cookie) || !cookie.trim() || !cookie.includes('='))) {
    throw new Error('A valid local Yuketang Cookie is required');
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(profile)) throw new Error('Invalid local profile name');
  const origin = platform.origin;
  const sourcePlatform = demo ? 'demo' : platform.label;
  const { loadIndex, saveIndex } = createIndexStorage(resolve(stateDir), profile, origin, sourcePlatform);
  const metadataFetch = demo || bridge ? undefined : createNodeFetch(origin, cookie, 'metadata');

  const discoverFn = async (options: ResourceSyncOptions): Promise<ResourceDiscoveryResult> => {
    if (demo) return createDemoResourceDiscovery(Date.now(), origin);
    if (!bridge) return discoverCourseResources(platform, { ...options, cookie, fetchImpl: metadataFetch });
    const result = await bridge.listCourses(origin, options.signal);
    if (result.origin !== origin || detectPlatform(result.origin)?.origin !== origin) {
      throw new BridgeOperationError('invalid-response');
    }
    const courses = result.courses.map(({ id, name, classroomId, teacher, term }) => ({
      id, name, classroomId, teacher, term, sourceOrigin: origin, sourcePlatform,
    }));
    return {
      origin, sourcePlatform, source: 'live', syncedAt: new Date().toISOString(), courses,
      materials: [], assignments: [], exams: [], announcements: [], diagnostics: [], failedCourses: 0,
    };
  };

  const resource = createResourceService({
    origin, sourcePlatform, loadIndex, saveIndex, discoverFn,
  });
  const download = createDownloadService({
    origin, imageConverter: convertSlideImage,
    fetchImpl: demo || bridge
      ? async () => new Response(null, { status: demo ? 404 : 501 })
      : createNodeFetch(origin, cookie, 'download'),
    demoByteResolver: demo ? createDemoFileBytes : undefined,
  });
  return { origin, sourcePlatform, resource, download, loadIndex, saveIndex };
}
