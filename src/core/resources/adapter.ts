import type {
  Announcement,
  Assignment,
  Course,
  CourseInfo,
  CourseMaterial,
  Exam,
  HomeworkItem,
  PlatformInfo,
  ResourceDiscoveryResult,
  ResourceEndpointDiagnostic,
  ResourceErrorCode,
} from '../../types';
import { normalizeHomework, unwrapRows } from '../normalizer/normalizer';
import { buildRequestHeaders, detectPlatform } from '../platform/detector';
import { runRateLimitedQueue } from '../queue/rateLimitedQueue';
import {
  announcementEndpoints,
  chapterEndpoints,
  courseResourceEndpoints,
  learnLogEndpoint,
  lessonSummaryEndpoint,
  presentationSlidesEndpoint,
  RESOURCE_ENDPOINT_SPECS,
} from './endpoints';
import { clampInt, fetchWithTimeoutAndRetry, recordDiagnostic, type FetchJsonResult, type FetchWithRetryOptions } from './http';
import {
  asRecord,
  buildMaterialKey,
  firstString,
  mapExistingCourses,
  mapHomeworkToDomain,
  mergeMaterials,
  normalizeAnnouncements,
  normalizeCourseMaterials,
  normalizeResourceCourses,
  normalizeSlidePages,
  normalizeType19HomeworkRows,
  pageSignature,
  type Row,
} from './parsers';
import { cleanDisplayTitle, sanitizeMetadata, sanitizeResourceUrl, stripHtmlToText } from './sanitize';

export {
  RESOURCE_ENDPOINT_SPECS,
  stripHtmlToText,
  sanitizeResourceUrl,
  sanitizeMetadata,
  cleanDisplayTitle,
  fetchWithTimeoutAndRetry,
  buildMaterialKey,
  normalizeResourceCourses,
  normalizeCourseMaterials,
  normalizeSlidePages,
  normalizeAnnouncements,
  mapHomeworkToDomain,
  type FetchJsonResult,
  type FetchWithRetryOptions,
};

export interface ResourceDiscoveryOptions {
  cookie?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  courseIds?: string[];
  maxPages?: number;
  timeoutMs?: number;
  maxRetries?: number;
  onProgress?: (completed: number, total: number) => void;
  existingCourses?: CourseInfo[];
  existingHomework?: HomeworkItem[];
  concurrency?: number;
  intervalMs?: number;
  retryBaseDelayMs?: number;
  pageSize?: number;
}

/**
 * Orchestrates read-only course, material, chapter, slide, announcement, and assignment/exam
 * discovery with pagination, rate-limited concurrency, timeouts, bounded retries,
 * AbortSignal cancellation, and credential-free diagnostics.
 */
export async function discoverCourseResources(
  platform: PlatformInfo,
  options: ResourceDiscoveryOptions = {},
): Promise<ResourceDiscoveryResult> {
  if (!detectPlatform(platform.origin)) {
    throw new Error('无效的雨课堂来源');
  }

  const syncedAt = new Date().toISOString();
  const hostname = new URL(platform.origin).hostname;
  const diagnostics: ResourceEndpointDiagnostic[] = [];

  if (options.signal?.aborted) {
    return {
      origin: platform.origin,
      sourcePlatform: platform.label,
      source: 'live',
      syncedAt,
      courses: [],
      materials: [],
      assignments: [],
      exams: [],
      announcements: [],
      diagnostics,
      failedCourses: 0,
      error: 'cancelled',
    };
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const cookie = options.cookie ?? '';
  const signal = options.signal;
  const maxPages = clampInt(options.maxPages, 5, 1, 50);
  const pageSize = clampInt(options.pageSize, 50, 1, 200);
  const timeoutMs = clampInt(options.timeoutMs, 12_000, 100, 60_000);
  const maxRetries = clampInt(options.maxRetries, 2, 0, 5);
  const retryBaseDelayMs = options.retryBaseDelayMs ?? 200;
  const concurrency = clampInt(options.concurrency, 4, 1, 8);
  const intervalMs = options.intervalMs ?? 40;

  // Step 1: Resolve course list.
  let courses: Course[] = [];
  if (options.existingCourses && options.existingCourses.length > 0) {
    courses = mapExistingCourses(options.existingCourses, platform);
  } else {
    let courseError: ResourceErrorCode = 'not-found';
    let courseEndpointSucceeded = false;

    for (const candidate of courseResourceEndpoints(hostname)) {
      const res = await fetchWithTimeoutAndRetry(new URL(candidate.path, platform.origin), {
        headers: buildRequestHeaders(platform, cookie),
        fetchImpl,
        signal,
        timeoutMs,
        maxRetries,
        retryBaseDelayMs,
      });

      if (res.ok) {
        const normalized = normalizeResourceCourses(res.data, platform);
        recordDiagnostic(diagnostics, candidate, res, normalized.length);
        courses = normalized;
        courseEndpointSucceeded = true;
        if (normalized.length > 0) break;
      } else {
        recordDiagnostic(diagnostics, candidate, res);
        if (res.outcome === 'cancelled') {
          return {
            origin: platform.origin,
            sourcePlatform: platform.label,
            source: 'live',
            syncedAt,
            courses: [],
            materials: [],
            assignments: [],
            exams: [],
            announcements: [],
            diagnostics,
            failedCourses: 0,
            error: 'cancelled',
          };
        }
        if (
          res.outcome === 'unauthorized' ||
          (res.outcome !== 'not-found' && courseError !== 'unauthorized')
        ) {
          courseError = res.outcome;
        }
      }
    }

    if (!courseEndpointSucceeded) {
      return {
        origin: platform.origin,
        sourcePlatform: platform.label,
        source: 'live',
        syncedAt,
        courses: [],
        materials: [],
        assignments: [],
        exams: [],
        announcements: [],
        diagnostics,
        failedCourses: 0,
        error: courseError,
      };
    }
  }

  // Optional course filter.
  if (options.courseIds && options.courseIds.length > 0) {
    const allowed = new Set(options.courseIds.map(id => id.trim()));
    courses = courses.filter(c => allowed.has(c.id) || (c.classroomId !== undefined && allowed.has(c.classroomId)));
  }

  const materialsMap = new Map<string, CourseMaterial>();
  const assignmentsMap = new Map<string, Assignment>();
  const examsMap = new Map<string, Exam>();
  const announcementsMap = new Map<string, Announcement>();
  let failedCourses = 0;
  let sawUnauthorized = false;
  let sawCancelled = false;

  // Seed existing homework if provided by DDL board.
  if (options.existingHomework && options.existingHomework.length > 0) {
    const mapped = mapHomeworkToDomain(options.existingHomework, platform);
    for (const a of mapped.assignments) assignmentsMap.set(a.resourceKey, a);
    for (const e of mapped.exams) examsMap.set(e.resourceKey, e);
  }

  const courseTasks = courses.map(course => async (taskSignal?: AbortSignal) => {
    const classroomId = course.classroomId || course.id;
    const headers = buildRequestHeaders(platform, cookie, classroomId);
    let anyCourseSuccess = false;
    const logLessonKeys = new Map<string, string>();

    // 2A. Paginated learn logs.
    const allLogRows: Row[] = [];
    const seenPageSignatures = new Set<string>();
    let logUnauthorized = false;
    const firstLogCandidate = learnLogEndpoint(classroomId, 0, pageSize, hostname);

    for (let page = 0; page < maxPages; page++) {
      const candidate = page === 0 ? firstLogCandidate : learnLogEndpoint(classroomId, page, pageSize, hostname);
      const res = await fetchWithTimeoutAndRetry(new URL(candidate.path, platform.origin), {
        headers,
        fetchImpl,
        signal: taskSignal,
        timeoutMs,
        maxRetries,
        retryBaseDelayMs,
      });

      if (!res.ok) {
        recordDiagnostic(diagnostics, candidate, res, undefined, page > 0 ? `page=${page}` : undefined);
        if (res.outcome === 'cancelled') {
          sawCancelled = true;
          return;
        }
        if (res.outcome === 'unauthorized') {
          logUnauthorized = true;
          sawUnauthorized = true;
        }
        break;
      }

      anyCourseSuccess = true;
      const rows = unwrapRows(res.data) ?? [];
      const sig = pageSignature(rows);

      if (page > 0 && rows.length > 0 && seenPageSignatures.has(sig)) {
        recordDiagnostic(diagnostics, candidate, res, 0, `page=${page}; duplicate-page-stopped`);
        break;
      }

      recordDiagnostic(diagnostics, candidate, res, rows.length, page > 0 ? `page=${page}` : undefined);
      if (sig) seenPageSignatures.add(sig);
      allLogRows.push(...rows);

      if (rows.length < pageSize) break;
    }

    if (allLogRows.length > 0) {
      const courseMaterials = normalizeCourseMaterials(allLogRows, course, platform.origin, {
        experimental: firstLogCandidate.experimental,
      });
      for (const mat of courseMaterials) {
        const prev = materialsMap.get(mat.resourceKey);
        materialsMap.set(mat.resourceKey, prev ? mergeMaterials(prev, mat) : mat);
        if ((mat.type === 'slides' || mat.type === 'image_slides') && String(mat.metadata?.rawType) === '14') {
          for (const id of [mat.metadata?.lessonId, mat.metadata?.coursewareId]) {
            if (typeof id === 'string' && !logLessonKeys.has(id)) logLessonKeys.set(id, mat.resourceKey);
          }
        }
      }

      for (const ann of normalizeAnnouncements(allLogRows, course, platform.origin)) {
        announcementsMap.set(ann.resourceKey, ann);
      }

      const courseInfo: CourseInfo = {
        id: course.id,
        classroomId: course.classroomId,
        name: course.name,
        teacher: course.teacher,
        term: course.term,
        url: course.sourceUrl,
      };
      const homeworkItems = normalizeHomework(allLogRows, platform.origin, courseInfo);
      const mapped = mapHomeworkToDomain(homeworkItems, platform);
      for (const a of mapped.assignments) assignmentsMap.set(a.resourceKey, a);
      for (const e of mapped.exams) examsMap.set(e.resourceKey, e);
      for (const a19 of normalizeType19HomeworkRows(allLogRows, course, platform)) {
        if (!assignmentsMap.has(a19.resourceKey)) assignmentsMap.set(a19.resourceKey, a19);
      }
    }

    if (taskSignal?.aborted || sawCancelled) return;

    // 2B & 2C. Run chapter/progress tree and announcements discovery in parallel (both non-fatal).
    if (!logUnauthorized) {
      const discoverChapters = async () => {
        for (const candidate of chapterEndpoints(classroomId, course.id, hostname)) {
          if (taskSignal?.aborted || sawCancelled) return;
          const res = await fetchWithTimeoutAndRetry(new URL(candidate.path, platform.origin), {
            headers,
            fetchImpl,
            signal: taskSignal,
            timeoutMs,
            maxRetries,
            retryBaseDelayMs,
          });

          if (res.ok) {
            anyCourseSuccess = true;
            const chapterMaterials = normalizeCourseMaterials(res.data, course, platform.origin, {
              experimental: candidate.experimental,
            });
            recordDiagnostic(diagnostics, candidate, res, chapterMaterials.length);
            for (const mat of chapterMaterials) {
              const lessonId = mat.metadata?.lessonId;
              const logKey = mat.metadata?.leafType === 8 && typeof lessonId === 'string'
                ? logLessonKeys.get(lessonId)
                : undefined;
              const key = logKey ?? mat.resourceKey;
              const prev = materialsMap.get(key);
              const merged = prev ? mergeMaterials(prev, mat) : mat;
              if (logKey && merged.metadata && prev?.metadata?.lessonId !== undefined) {
                merged.metadata.lessonId = prev.metadata.lessonId;
              }
              materialsMap.set(key, merged);
            }
            break;
          }

          recordDiagnostic(diagnostics, candidate, res);
          if (res.outcome === 'cancelled') {
            sawCancelled = true;
            return;
          }
          if (res.outcome === 'unauthorized') {
            sawUnauthorized = true;
            break;
          }
        }
      };

      const discoverAnnouncements = async () => {
        for (const candidate of announcementEndpoints(classroomId, 20, 0, hostname)) {
          if (taskSignal?.aborted || sawCancelled) return;
          const res = await fetchWithTimeoutAndRetry(new URL(candidate.path, platform.origin), {
            headers,
            fetchImpl,
            signal: taskSignal,
            timeoutMs,
            maxRetries,
            retryBaseDelayMs,
          });

          if (res.ok) {
            anyCourseSuccess = true;
            const anns = normalizeAnnouncements(res.data, course, platform.origin, {
              experimental: candidate.experimental,
            });
            recordDiagnostic(diagnostics, candidate, res, anns.length);
            for (const ann of anns) {
              announcementsMap.set(ann.resourceKey, ann);
              for (const att of ann.attachments ?? []) {
                const prev = materialsMap.get(att.resourceKey);
                materialsMap.set(att.resourceKey, prev ? mergeMaterials(prev, att) : att);
              }
            }
            break;
          }

          recordDiagnostic(diagnostics, candidate, res);
          if (res.outcome === 'cancelled') {
            sawCancelled = true;
            return;
          }
        }
      };

      await Promise.all([discoverChapters(), discoverAnnouncements()]);
    }

    if (taskSignal?.aborted || sawCancelled) return;

    // 2D. Slide page hydration for discovered presentations/lessons lacking slideImages (concurrent bounded).
    if (!logUnauthorized) {
      const courseSlidesNeedingHydration = [...materialsMap.values()].filter(
        m =>
          m.courseId === course.id &&
          !m.downloadUrl &&
          (!m.slideImages || m.slideImages.length === 0) &&
          (m.type === 'slides' || m.type === 'image_slides') &&
          (typeof m.metadata?.presentationId === 'string' || typeof m.metadata?.lessonId === 'string'),
      );

      const hydrateTasks = courseSlidesNeedingHydration.slice(0, 20).map(mat => async (hydrateSignal?: AbortSignal) => {
        if (hydrateSignal?.aborted || sawCancelled) return;
        const explicitPresentationId =
          typeof mat.metadata?.presentationId === 'string' ? mat.metadata.presentationId : undefined;
        const lessonId =
          typeof mat.metadata?.lessonId === 'string' ? mat.metadata.lessonId : undefined;

        const presentationIds: Array<{ id: string; title?: string }> = [];
        if (explicitPresentationId) {
          presentationIds.push({ id: explicitPresentationId });
        } else if (lessonId) {
          const summaryCandidate = lessonSummaryEndpoint(lessonId, hostname);
          const summaryRes = await fetchWithTimeoutAndRetry(new URL(summaryCandidate.path, platform.origin), {
            headers,
            fetchImpl,
            signal: hydrateSignal,
            timeoutMs,
            maxRetries,
            retryBaseDelayMs,
          });
          if (summaryRes.ok) {
            const summaryData = asRecord(asRecord(summaryRes.data)?.data) ?? asRecord(summaryRes.data);
            const presentations = Array.isArray(summaryData?.presentations) ? summaryData.presentations : [];
            recordDiagnostic(diagnostics, summaryCandidate, summaryRes, presentations.length);
            for (const item of presentations) {
              const pres = asRecord(item);
              const pid = pres ? firstString(pres, 'id', 'presentation_id') : '';
              if (pid) presentationIds.push({ id: pid, title: pres ? firstString(pres, 'title', 'name') || undefined : undefined });
            }
          } else {
            recordDiagnostic(diagnostics, summaryCandidate, summaryRes);
            if (summaryRes.outcome === 'cancelled') {
              sawCancelled = true;
              return;
            }
          }
        }

        if (presentationIds.length === 0 || hydrateSignal?.aborted || sawCancelled) return;

        const slideResults = await Promise.all(
          presentationIds.map(async presEntry => {
            const slideCandidate = presentationSlidesEndpoint(presEntry.id, lessonId, hostname);
            const slideRes = await fetchWithTimeoutAndRetry(new URL(slideCandidate.path, platform.origin), {
              headers,
              fetchImpl,
              signal: hydrateSignal,
              timeoutMs,
              maxRetries,
              retryBaseDelayMs,
            });
            return { presEntry, slideCandidate, slideRes };
          }),
        );

        let upgradedLesson = false;
        for (let idx = 0; idx < slideResults.length; idx++) {
          const { presEntry, slideCandidate, slideRes } = slideResults[idx];
          if (slideRes.ok) {
            const pages = normalizeSlidePages(slideRes.data, platform.origin);
            recordDiagnostic(diagnostics, slideCandidate, slideRes, pages.length);
            if (pages.length > 0) {
              const itemId = upgradedLesson ? `${mat.id}-p${presEntry.id}` : mat.id;
              const nextKey = buildMaterialKey(mat.courseId, 'image_slides', itemId);
              const lessonTitle = cleanDisplayTitle(mat.title);
              const presentationTitle = cleanDisplayTitle(stripHtmlToText(presEntry.title ?? ''));
              const upgraded: CourseMaterial = {
                ...mat,
                id: itemId,
                resourceKey: nextKey,
                title: presentationTitle || (upgradedLesson ? `${lessonTitle} (${idx + 1})` : lessonTitle),
                chapterTitle: mat.chapterTitle || (presentationTitle && !presentationTitle.includes(lessonTitle) ? lessonTitle : undefined),
                type: 'image_slides',
                slideImages: pages,
                downloadStatus: 'not_downloaded',
                experimental: slideCandidate.experimental,
                metadata: sanitizeMetadata({ ...mat.metadata, presentationId: presEntry.id, slidesCount: pages.length }),
              };
              if (!upgradedLesson) materialsMap.delete(mat.resourceKey);
              materialsMap.set(nextKey, upgraded);
              upgradedLesson = true;
            }
          } else {
            recordDiagnostic(diagnostics, slideCandidate, slideRes);
            if (slideRes.outcome === 'cancelled') {
              sawCancelled = true;
              return;
            }
          }
        }
      });

      if (hydrateTasks.length > 0) {
        await runRateLimitedQueue(hydrateTasks, {
          concurrency: 6,
          intervalMs: 0,
          signal: taskSignal,
        });
      }
    }

    if (!anyCourseSuccess) {
      failedCourses++;
    }
  });

  if (courseTasks.length > 0) {
    await runRateLimitedQueue(courseTasks, {
      concurrency,
      intervalMs,
      signal,
      onProgress: options.onProgress,
    });
  }

  let topError: ResourceErrorCode | undefined;
  if (signal?.aborted || sawCancelled) {
    topError = 'cancelled';
  } else if (courses.length > 0 && failedCourses === courses.length) {
    topError = sawUnauthorized ? 'unauthorized' : 'network-error';
  }

  return {
    origin: platform.origin,
    sourcePlatform: platform.label,
    source: 'live',
    syncedAt,
    courses,
    materials: [...materialsMap.values()],
    assignments: [...assignmentsMap.values()],
    exams: [...examsMap.values()],
    announcements: [...announcementsMap.values()],
    diagnostics,
    failedCourses,
    error: topError,
  };
}
