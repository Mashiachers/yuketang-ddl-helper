import { resolve } from 'node:path';
import { createYuketangClient } from '../core/api/client';
import {
  detectPlatform, isAllowedSlideCdnOrigin, isYuketangHost, parseSafeHttpsUrl,
} from '../core/platform/detector';
import { discoverCourseResources } from '../core/resources/adapter';
import { createDemoFileBytes, createDemoResourceDiscovery } from '../core/resources/demoResources';
import { createDownloadService } from '../core/resources/downloadService';
import type { SlideImageConverter } from '../core/resources/pdf';
import { createResourceService, type ResourceSyncOptions } from '../core/resources/resourceService';
import {
  BRIDGE_FETCH_TIMEOUT_MS, type BridgeDiscoverResourcesResult, type BridgeFetchMaterialBytesResult,
  type BridgeListCoursesResult,
} from '../types/bridge';
import type { CourseMaterial, DownloadBatchOptions, ResourceDiscoveryResult } from '../types/resources';
import { BridgeOperationError } from './bridgeServer';
import { createIndexStorage } from './indexStorage';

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
  if (!isHttps(platform) || !isYuketangHost(platform.hostname) || platform.origin !== origin || isAllowedSlideCdnOrigin(origin)) {
    throw new Error('Expected a Yuketang HTTPS origin');
  }
  const allowed = (url: URL): boolean => isHttps(url) &&
    (url.origin === origin || (purpose === 'download' && isAllowedSlideCdnOrigin(url.origin)));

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
  let sharp: typeof import('sharp');
  try {
    ({ default: sharp } = await import('sharp'));
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
    if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {
      throw Object.assign(new Error('sharp is required for slide image conversion'), { code: 'sharp-missing' });
    }
    throw error;
  }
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
  bridge?: {
    listCourses(origin: string, signal?: AbortSignal): Promise<BridgeListCoursesResult>;
    discoverResources?(origin: string, courseIds?: string[], signal?: AbortSignal): Promise<BridgeDiscoverResourcesResult>;
    fetchMaterialBytes?(origin: string, url: string, signal?: AbortSignal): Promise<BridgeFetchMaterialBytesResult>;
  };
}

type NodeBridge = NonNullable<NodeServiceOptions['bridge']>;
type NodeSyncOptions = ResourceSyncOptions & { coursesOnly?: boolean };

export function createBridgeDownloadFetch(origin: string, bridge: NodeBridge): typeof fetch {
  const downloadAnonymously = createNodeFetch(origin, '', 'download');
  return async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    if (method !== 'GET' || init?.body != null || request?.body != null) return new Response(null, { status: 405 });
    const url = parseSafeHttpsUrl(request?.url ?? String(input));
    if (!url) return new Response(null, { status: 400 });
    const signal = init?.signal ?? request?.signal ?? undefined;
    if (isAllowedSlideCdnOrigin(url.origin)) return downloadAnonymously(url, { signal });
    if (url.origin !== origin) return new Response(null, { status: 400 });
    if (!bridge.fetchMaterialBytes) return new Response(null, { status: 501 });
    try {
      const result = await bridge.fetchMaterialBytes(origin, url.href, signal);
      return new Response(Buffer.from(result.bytesBase64, 'base64'), {
        status: 200, headers: { 'Content-Type': result.mimeType },
      });
    } catch (error) {
      if (!(error instanceof BridgeOperationError)) throw error;
      switch (error.code) {
        case 'unauthorized': return new Response(null, { status: 401 });
        case 'not-found': return new Response(null, { status: 404 });
        case 'size-limit-exceeded':
          return new Response(null, { status: 200, headers: { 'Content-Length': String(Number.MAX_SAFE_INTEGER) } });
        case 'invalid-response': return new Response('', { status: 200, headers: { 'Content-Type': 'text/html' } });
        case 'http-error': return new Response(null, { status: 502 });
        default: throw error;
      }
    }
  };
}

function createBridgeDownloadService(origin: string, bridge: NodeBridge) {
  const bridgeFetch = createBridgeDownloadFetch(origin, bridge);
  async function downloadBatch(materials: readonly CourseMaterial[], options: DownloadBatchOptions = {}) {
    const operation = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, operation.signal]) : operation.signal;
    const service = createDownloadService({
      origin, imageConverter: convertSlideImage,
      async fetchImpl(input, init) {
        try {
          return await bridgeFetch(input, init);
        } catch (error) {
          // The shared downloader classifies thrown fetch errors as retryable network failures.
          // Cancel the batch and surface terminal bridge errors to MCP outside that classification.
          if (error instanceof BridgeOperationError && error.code !== 'network-error') operation.abort(error);
          throw error;
        }
      },
    });
    const result = await service.downloadBatch(materials, {
      timeoutMs: BRIDGE_FETCH_TIMEOUT_MS + 1000, ...options, signal,
    });
    operation.signal.throwIfAborted();
    return result;
  }
  return {
    downloadBatch,
    async downloadMaterial(material: CourseMaterial, options?: DownloadBatchOptions) {
      return (await downloadBatch([material], options)).items[0];
    },
  };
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

  const discoverFn = async (options: NodeSyncOptions): Promise<ResourceDiscoveryResult> => {
    if (demo) return createDemoResourceDiscovery(Date.now(), origin);
    if (!bridge) {
      if (options.coursesOnly) {
        const listed = await createYuketangClient(platform, { cookie, fetchImpl: metadataFetch }).listCourses(options.signal);
        const courses = listed.map(({ id, name, classroomId, teacher, term }) => ({
          id, name, classroomId, teacher, term, sourceOrigin: origin, sourcePlatform,
        }));
        return {
          origin, sourcePlatform, source: 'live', syncedAt: new Date().toISOString(), courses,
          materials: [], assignments: [], exams: [], announcements: [], diagnostics: [], failedCourses: 0,
        };
      }
      return discoverCourseResources(platform, { ...options, cookie, fetchImpl: metadataFetch });
    }
    if (bridge.discoverResources && !options.coursesOnly) {
      const result = await bridge.discoverResources(origin, options.courseIds, options.signal);
      if (result.origin !== origin || detectPlatform(result.origin)?.origin !== origin) {
        throw new BridgeOperationError('invalid-response');
      }
      const snapshot = { ...result, sourcePlatform, source: 'live' as const, diagnostics: [] };
      if (!options.courseIds?.length) return snapshot;
      const requestedIds = new Set(options.courseIds);
      const courses = snapshot.courses.filter(course =>
        requestedIds.has(course.id) || (course.classroomId !== undefined && requestedIds.has(course.classroomId)));
      const discoveredIds = new Set(courses.map(course => course.id));
      const inScope = (item: { courseId: string }) => discoveredIds.has(item.courseId);
      return {
        ...snapshot, courses,
        materials: snapshot.materials.filter(inScope), assignments: snapshot.assignments.filter(inScope),
        exams: snapshot.exams.filter(inScope), announcements: snapshot.announcements.filter(inScope),
      };
    }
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
  function syncBridgeCourses(signal?: AbortSignal) {
    const options: NodeSyncOptions = { coursesOnly: true, signal };
    return resource.syncResources(options);
  }
  const download = !demo && bridge ? createBridgeDownloadService(origin, bridge) : createDownloadService({
    origin, imageConverter: convertSlideImage,
    fetchImpl: demo ? async () => new Response(null, { status: 404 }) : createNodeFetch(origin, cookie, 'download'),
    demoByteResolver: demo ? createDemoFileBytes : undefined,
  });
  return { origin, sourcePlatform, resource, download, loadIndex, saveIndex, syncBridgeCourses };
}
