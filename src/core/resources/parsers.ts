import type {
  Announcement,
  Assignment,
  Course,
  CourseInfo,
  CourseMaterial,
  DownloadStatus,
  Exam,
  HomeworkItem,
  MaterialType,
  PlatformInfo,
  SlidePageAsset,
} from '../../types';
import { normalizeCourses, parseTimestamp, unwrapRows } from '../normalizer/normalizer';
import { sanitizeMetadata, sanitizeResourceUrl, stripHtmlToText } from './sanitize';

export type Row = Record<string, unknown>;

export function asRecord(value: unknown): Row | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : undefined;
}

export function firstValue(row: Row, ...keys: string[]): string | number | undefined {
  for (const key of keys) {
    const field = row[key];
    if (typeof field === 'string' && field.trim()) return field.trim();
    if (typeof field === 'number' && Number.isFinite(field)) return field;
  }
  return undefined;
}

export function firstString(row: Row, ...keys: string[]): string {
  const found = firstValue(row, ...keys);
  return found === undefined ? '' : String(found);
}

function firstNumber(row: Row, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const field = row[key];
    if (typeof field === 'number' && Number.isFinite(field)) return field;
    if (typeof field === 'string' && field.trim() !== '') {
      const parsed = Number(field.trim());
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function toIsoTimestamp(input: unknown): string | undefined {
  if (input === 0 || input === '0' || input === null || input === undefined) return undefined;
  const ms = parseTimestamp(input);
  if (ms === undefined || ms <= 0) return undefined;
  return new Date(ms).toISOString();
}

export function buildMaterialKey(courseId: string, type: MaterialType, id: string): string {
  return `${courseId.trim()}:${type}:${id.trim()}`;
}

function buildEntityKey(courseId: string, kind: 'assignment' | 'exam' | 'announcement', id: string): string {
  return `${courseId.trim()}:${kind}:${id.trim()}`;
}

function extractExtension(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const withoutQuery = value.split(/[?#]/)[0] ?? '';
  const match = /\.([a-zA-Z0-9]{1,8})$/.exec(withoutQuery.trim());
  return match ? match[1].toLowerCase() : undefined;
}

function inferMimeFromExtension(ext: string | undefined): string | undefined {
  switch (ext) {
    case 'pdf':
      return 'application/pdf';
    case 'ppt':
      return 'application/vnd.ms-powerpoint';
    case 'pptx':
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    case 'doc':
      return 'application/msword';
    case 'docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case 'xls':
      return 'application/vnd.ms-excel';
    case 'xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    case 'md':
      return 'text/markdown';
    case 'txt':
      return 'text/plain';
    case 'csv':
      return 'text/csv';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    case 'zip':
      return 'application/zip';
    default:
      return undefined;
  }
}

function inferMaterialType(input: {
  explicitType?: unknown;
  rawType?: string | number;
  leafType?: number;
  mimeType?: string;
  filename?: string;
  downloadUrl?: string;
  hasSlideImages?: boolean;
  defaultType?: MaterialType;
}): MaterialType {
  if (input.defaultType === 'announcement_attachment') return 'announcement_attachment';
  if (input.hasSlideImages) return 'image_slides';
  if (input.leafType === 8) return 'slides';

  const explicit = typeof input.explicitType === 'string' ? input.explicitType.trim().toLowerCase() : '';
  if (explicit === 'announcement_attachment') return 'announcement_attachment';
  if (explicit === 'image_slides') return 'image_slides';
  if (explicit === 'pdf') return 'pdf';
  if (explicit === 'ppt' || explicit === 'pptx') return 'ppt';
  if (explicit === 'slides' || explicit === 'presentation' || explicit === 'courseware') return 'slides';
  if (explicit === 'document' || explicit === 'doc' || explicit === 'docx' || explicit === 'word') return 'document';
  if (explicit === 'video_meta' || explicit === 'video') return 'video_meta';
  if (explicit === 'attachment' || explicit === 'file') return 'attachment';

  const ext = extractExtension(input.filename) ?? extractExtension(input.downloadUrl);
  const mime = (input.mimeType ?? '').toLowerCase();

  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (ext === 'ppt' || ext === 'pptx' || mime.includes('powerpoint') || mime.includes('presentationml')) {
    return 'ppt';
  }
  if (
    ext === 'doc' ||
    ext === 'docx' ||
    ext === 'md' ||
    ext === 'txt' ||
    ext === 'rtf' ||
    ext === 'xls' ||
    ext === 'xlsx' ||
    ext === 'csv' ||
    mime.includes('msword') ||
    mime.includes('wordprocessingml') ||
    mime.includes('spreadsheetml') ||
    mime.startsWith('text/')
  ) {
    return 'document';
  }
  if (
    ext === 'zip' ||
    ext === 'rar' ||
    ext === '7z' ||
    ext === 'tar' ||
    ext === 'gz' ||
    ext === 'py' ||
    ext === 'c' ||
    ext === 'cpp' ||
    ext === 'java' ||
    ext === 'ipynb' ||
    ext === 'json' ||
    ext === 'xml'
  ) {
    return 'attachment';
  }

  if (input.rawType === 17 || input.rawType === '17' || input.leafType === 0) return 'video_meta';
  if (input.rawType === 2 || input.rawType === '2' || input.rawType === 14 || input.rawType === '14') {
    return 'slides';
  }
  if (input.leafType === 3 || input.leafType === 7) return 'document';
  if (
    input.rawType === 10 ||
    input.rawType === '10' ||
    input.rawType === 11 ||
    input.rawType === '11' ||
    input.rawType === 12 ||
    input.rawType === '12'
  ) {
    return 'attachment';
  }

  if (/slide|ppt|课件|讲义/i.test(explicit)) return 'slides';
  if (/pdf/i.test(explicit)) return 'pdf';
  if (/doc|word|文档|阅读|图文/i.test(explicit)) return 'document';
  if (/attach|file|资料|附件/i.test(explicit)) return 'attachment';
  if (/video|回放|视频/i.test(explicit)) return 'video_meta';

  return input.defaultType ?? 'other';
}

function buildFallbackCourseUrl(course: Pick<Course, 'id' | 'classroomId'>, origin: string): string | undefined {
  const target = course.classroomId || course.id;
  if (!target) return undefined;
  return sanitizeResourceUrl(`/v2/web/studentLog/${encodeURIComponent(target)}`, origin, false);
}

/**
 * Normalizes course list payloads into unified Course models.
 */
export function normalizeResourceCourses(input: unknown, platform: PlatformInfo): Course[] {
  const courses = new Map<string, Course>();

  // Seed with v0.1 course normalizer for backward-compatible field extraction.
  for (const base of normalizeCourses(input, platform.origin)) {
    const key = base.classroomId || base.id;
    courses.set(key, {
      id: base.id,
      classroomId: base.classroomId,
      name: stripHtmlToText(base.name) || base.name,
      teacher: base.teacher ? stripHtmlToText(base.teacher) : undefined,
      term: base.term,
      sourcePlatform: platform.label,
      sourceOrigin: platform.origin,
      sourceUrl: sanitizeResourceUrl(base.url, platform.origin, false),
    });
  }

  // Enrich with nested teacher objects, descriptions, and updatedAt from v2/v3/mooc payloads.
  for (const entry of unwrapRows(input) ?? []) {
    const nestedCourse = asRecord(entry.course) ?? asRecord(entry.course_info);
    const nestedClassroom = asRecord(entry.classroom);
    const row: Row = { ...entry, ...nestedCourse };

    const classroomId =
      firstString(entry, 'classroomId', 'classroom_id', 'class_id', 'classroomid') ||
      firstString(nestedClassroom ?? {}, 'id', 'classroom_id');
    const id = firstString(row, 'courseId', 'course_id', 'courseid', 'id') || classroomId;
    const rawName = firstString(row, 'courseName', 'course_name', 'name', 'title', 'classroom_name', 'sku_name');
    const name = stripHtmlToText(rawName);
    if (!id || !name) continue;

    const teacherObj = asRecord(entry.teacher) ?? asRecord(row.teacher);
    const teacherName = stripHtmlToText(
      firstString(row, 'teacher_name', 'teacherName', 'instructor') ||
        (typeof entry.teacher === 'string' ? entry.teacher : '') ||
        (teacherObj ? firstString(teacherObj, 'name', 'teacher_name', 'nickname') : ''),
    );
    const term = firstString(entry, 'term', 'semester', 'term_name') || firstString(row, 'term', 'semester', 'term_name');
    const rawDesc = firstString(row, 'description', 'intro', 'brief', 'course_intro');
    const description = rawDesc ? stripHtmlToText(rawDesc) : undefined;
    const updatedAt = toIsoTimestamp(firstValue(row, 'updatedAt', 'updated_at', 'update_time', 'modify_time'));
    const rawUrl =
      firstString(row, 'sourceUrl', 'source_url', 'url', 'course_url') ||
      (classroomId ? `/v2/web/studentLog/${encodeURIComponent(classroomId)}` : '');

    const key = classroomId || id;
    const existing = courses.get(key);
    courses.set(key, {
      id: existing?.id || id,
      classroomId: existing?.classroomId || classroomId || undefined,
      name: existing?.name || name,
      teacher: teacherName || existing?.teacher || undefined,
      term: term || existing?.term || undefined,
      description: description || existing?.description || undefined,
      sourcePlatform: platform.label,
      sourceOrigin: platform.origin,
      sourceUrl: sanitizeResourceUrl(rawUrl, platform.origin, false) || existing?.sourceUrl,
      updatedAt: updatedAt || existing?.updatedAt,
    });
  }

  return [...courses.values()];
}

export function mapExistingCourses(courses: readonly CourseInfo[], platform: PlatformInfo): Course[] {
  return courses.map(c => ({
    id: c.id,
    classroomId: c.classroomId,
    name: stripHtmlToText(c.name) || c.name,
    teacher: c.teacher ? stripHtmlToText(c.teacher) : undefined,
    term: c.term,
    sourcePlatform: platform.label,
    sourceOrigin: platform.origin,
    sourceUrl: sanitizeResourceUrl(c.url, platform.origin, false) ?? buildFallbackCourseUrl(c, platform.origin),
  }));
}

/**
 * Normalizes slide/presentation payloads into an ordered list of sanitized SlidePageAsset entries.
 */
export function normalizeSlidePages(input: unknown, origin: string): SlidePageAsset[] {
  const candidates: unknown[] = [];

  function collect(node: unknown, depth = 0): void {
    if (depth > 4 || node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (const item of node) candidates.push(item);
      return;
    }
    const obj = asRecord(node);
    if (!obj) return;
    const arrayKeys = ['slides', 'slide_list', 'pages', 'images', 'list', 'items', 'cards', 'results'];
    let matched = false;
    for (const key of arrayKeys) {
      if (Array.isArray(obj[key])) {
        matched = true;
        for (const item of obj[key] as unknown[]) candidates.push(item);
      }
    }
    if (!matched && obj.data !== undefined) {
      collect(obj.data, depth + 1);
    }
  }

  collect(input);

  const byIndex = new Map<number, SlidePageAsset>();
  const seenUrls = new Set<string>();

  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i];
    if (typeof item === 'string') {
      const url = sanitizeResourceUrl(item, origin, true);
      if (!url || seenUrls.has(url)) continue;
      seenUrls.add(url);
      const index = i + 1;
      byIndex.set(index, {
        index,
        url,
        mimeType: inferMimeFromExtension(extractExtension(url)) ?? 'image/jpeg',
      });
      continue;
    }

    const row = asRecord(item);
    if (!row) continue;

    const rawUrl = firstString(
      row,
      'cover',
      'cover_url',
      'image',
      'image_url',
      'imageUrl',
      'img',
      'pic',
      'url',
      'src',
      'thumbnail',
    );
    const url = sanitizeResourceUrl(rawUrl, origin, true);
    if (!url || seenUrls.has(url)) continue;
    seenUrls.add(url);

    const rawIndex = firstNumber(row, 'index', 'page', 'page_num', 'pageIndex', 'order', 'sort');
    const index = rawIndex !== undefined && rawIndex > 0 ? Math.floor(rawIndex) : i + 1;
    const width = firstNumber(row, 'width', 'w');
    const height = firstNumber(row, 'height', 'h');
    const mimeType =
      firstString(row, 'mimeType', 'mime_type', 'content_type') ||
      inferMimeFromExtension(extractExtension(url)) ||
      'image/jpeg';
    const rawNote = firstString(row, 'note', 'remark', 'caption', 'text');
    const note = rawNote ? stripHtmlToText(rawNote) : undefined;

    if (!byIndex.has(index)) {
      byIndex.set(index, {
        index,
        url,
        width: width && width > 0 ? Math.round(width) : undefined,
        height: height && height > 0 ? Math.round(height) : undefined,
        mimeType,
        note: note || undefined,
      });
    }
  }

  return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

function isAnnouncementRow(row: Row, rawType: string | number | undefined): boolean {
  if (rawType === 6 || rawType === '6' || rawType === 9 || rawType === '9' || rawType === 15 || rawType === '15') {
    return true;
  }
  const typeText = firstString(row, 'type', 'kind', 'activity_type', 'object_type');
  return /^(?:announcement|notice|公告|通知)$/i.test(typeText);
}

function isHomeworkOnlyRow(row: Row, rawType: string | number | undefined): boolean {
  if (rawType === 4 || rawType === '4' || rawType === 5 || rawType === '5' || rawType === 19 || rawType === '19') {
    return true;
  }
  const leafType = firstNumber(row, 'leaf_type', 'leafType');
  if (leafType === 4 || leafType === 6) return true;
  const typeText = firstString(row, 'type', 'kind', 'activity_type');
  return /^(?:homework|exam|quiz|paper|assignment|discussion)$/i.test(typeText);
}

function extractAttachmentsFromRow(
  row: Row,
  course: Course,
  origin: string,
  opts: {
    parentId: string;
    experimental?: boolean;
    chapterId?: string;
    chapterTitle?: string;
    defaultType?: MaterialType;
    publishedAt?: string;
  },
): CourseMaterial[] {
  const lists = [row.attachments, row.files, row.file_list, row.enclosures, asRecord(row.content)?.attachments, asRecord(row.content)?.files];
  const materials: CourseMaterial[] = [];

  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (let idx = 0; idx < list.length; idx++) {
      const entry = asRecord(list[idx]);
      if (!entry) continue;
      const rawDownload = firstString(entry, 'downloadUrl', 'download_url', 'file_url', 'url', 'href', 'link', 'src');
      const downloadUrl = sanitizeResourceUrl(rawDownload, origin, true);
      const filename = firstString(entry, 'filename', 'file_name', 'name', 'title') || undefined;
      const title = stripHtmlToText(firstString(entry, 'title', 'name', 'filename', 'file_name')) || filename || `附件 ${idx + 1}`;
      const id = firstString(entry, 'id', 'file_id', 'attachment_id') || `${opts.parentId}-att-${idx + 1}`;
      const mimeType =
        firstString(entry, 'mimeType', 'mime_type', 'content_type') ||
        inferMimeFromExtension(extractExtension(filename) ?? extractExtension(downloadUrl));
      const type = inferMaterialType({
        explicitType: entry.type,
        mimeType,
        filename,
        downloadUrl,
        defaultType: opts.defaultType ?? 'attachment',
      });
      const size = firstNumber(entry, 'size', 'file_size', 'filesize');
      const downloadStatus: DownloadStatus = downloadUrl ? 'not_downloaded' : 'unavailable';

      materials.push({
        id,
        resourceKey: buildMaterialKey(course.id, type, id),
        courseId: course.id,
        classroomId: course.classroomId,
        courseName: course.name,
        chapterId: opts.chapterId,
        chapterTitle: opts.chapterTitle,
        title,
        type,
        sourcePlatform: course.sourcePlatform,
        sourceUrl: sanitizeResourceUrl(firstString(entry, 'sourceUrl', 'source_url'), origin, false) ?? buildFallbackCourseUrl(course, origin),
        downloadUrl,
        publishedAt: toIsoTimestamp(firstValue(entry, 'publishedAt', 'publish_time', 'create_time', 'created_at')) ?? opts.publishedAt,
        updatedAt: toIsoTimestamp(firstValue(entry, 'updatedAt', 'updated_at', 'update_time')),
        mimeType,
        filename,
        size: size !== undefined && size > 0 ? Math.round(size) : undefined,
        downloadStatus,
        experimental: opts.experimental,
        metadata: sanitizeMetadata({
          fileExt: extractExtension(filename) ?? extractExtension(downloadUrl),
        }),
      });
    }
  }

  return materials;
}

export function mergeMaterials(existing: CourseMaterial, incoming: CourseMaterial): CourseMaterial {
  const slideImages =
    incoming.slideImages && incoming.slideImages.length > (existing.slideImages?.length ?? 0)
      ? incoming.slideImages
      : existing.slideImages;
  const downloadUrl = incoming.downloadUrl || existing.downloadUrl;
  const type = slideImages?.length ? 'image_slides' : existing.type === 'other' ? incoming.type : existing.type;
  const downloadStatus: DownloadStatus =
    downloadUrl || (slideImages && slideImages.length > 0)
      ? existing.downloadStatus === 'downloaded'
        ? 'downloaded'
        : 'not_downloaded'
      : existing.downloadStatus;

  return {
    ...existing,
    chapterId: existing.chapterId || incoming.chapterId,
    chapterTitle: existing.chapterTitle || incoming.chapterTitle,
    title: existing.title || incoming.title,
    type,
    sourceUrl: existing.sourceUrl || incoming.sourceUrl,
    downloadUrl,
    slideImages,
    publishedAt: existing.publishedAt || incoming.publishedAt,
    updatedAt: incoming.updatedAt || existing.updatedAt,
    mimeType: existing.mimeType || incoming.mimeType,
    filename: existing.filename || incoming.filename,
    size: existing.size ?? incoming.size,
    downloadStatus,
    experimental:
      (incoming.experimental && (Boolean(incoming.downloadUrl) || Boolean(incoming.slideImages?.length))) ||
      (existing.experimental && (Boolean(existing.downloadUrl) || Boolean(existing.slideImages?.length)))
        ? true
        : existing.experimental === false || incoming.experimental === false
          ? false
          : existing.experimental ?? incoming.experimental,
    metadata: sanitizeMetadata({ ...existing.metadata, ...incoming.metadata }),
  };
}

function normalizeMaterialRow(
  entry: Row,
  course: Course,
  origin: string,
  options: { experimental?: boolean; chapterId?: string; chapterTitle?: string },
): CourseMaterial[] {
  const contentObj = asRecord(entry.content);
  const payload = asRecord(entry.material) ?? asRecord(entry.courseware) ?? asRecord(entry.object) ?? asRecord(entry.file);
  const row: Row = { ...entry, ...payload };

  const id = firstString(
    row,
    'id',
    'material_id',
    'file_id',
    'leaf_id',
    'presentation_id',
    'courseware_id',
    'lesson_id',
    'activity_id',
    'log_id',
  );
  const rawTitle = firstString(row, 'title', 'name', 'file_name', 'filename', 'courseware_name', 'lesson_name', 'activity_name');
  const title = stripHtmlToText(rawTitle);
  const rawType = firstValue(row, 'type', 'activity_type', 'actype', 'log_type', 'object_type');
  const leafType = firstNumber(row, 'leaf_type', 'leafType');
  const chapterId = firstString(row, 'chapterId', 'chapter_id', 'section_id') || options.chapterId;
  const chapterTitleRaw = firstString(row, 'chapterTitle', 'chapter_title', 'section_name', 'chapter_name') || options.chapterTitle || '';
  const chapterTitle = chapterTitleRaw ? stripHtmlToText(chapterTitleRaw) : undefined;
  const publishedAt = toIsoTimestamp(
    firstValue(row, 'publishedAt', 'publish_time', 'pub_time', 'create_time', 'created_at', 'start_time', 'time'),
  );
  const updatedAt = toIsoTimestamp(firstValue(row, 'updatedAt', 'updated_at', 'update_time', 'modify_time'));

  const announcement = isAnnouncementRow(row, rawType);
  const attachments = extractAttachmentsFromRow(row, course, origin, {
    parentId: id || 'item',
    experimental: options.experimental,
    chapterId,
    chapterTitle,
    defaultType: announcement ? 'announcement_attachment' : 'attachment',
    publishedAt,
  });

  // Announcements themselves are handled by normalizeAnnouncements; only surface their attachments here.
  if (announcement) {
    return attachments;
  }

  // Homework/exam/discussion rows are surfaced as materials only via their downloadable attachments.
  if (isHomeworkOnlyRow(row, rawType) && !firstString(row, 'downloadUrl', 'download_url', 'file_url')) {
    return attachments;
  }

  if (!id || !title) {
    return attachments;
  }

  const slideSource =
    row.slideImages ??
    row.slide_images ??
    row.slides ??
    row.pages ??
    contentObj?.slides ??
    contentObj?.pages;
  const slideImages = slideSource ? normalizeSlidePages(slideSource, origin) : [];

  const rawDownload =
    firstString(row, 'downloadUrl', 'download_url', 'file_url', 'pdf_url', 'ppt_url', 'doc_url', 'attachment_url') ||
    firstString(contentObj ?? {}, 'download_url', 'file_url', 'pdf_url', 'url');
  const downloadUrl = sanitizeResourceUrl(rawDownload, origin, true);

  const rawSourceUrl = firstString(row, 'sourceUrl', 'source_url', 'url', 'link', 'detail_url');
  const sourceUrl = sanitizeResourceUrl(rawSourceUrl, origin, false) ?? buildFallbackCourseUrl(course, origin);

  const filename = firstString(row, 'filename', 'file_name') || undefined;
  const mimeType =
    firstString(row, 'mimeType', 'mime_type', 'content_type') ||
    inferMimeFromExtension(extractExtension(filename) ?? extractExtension(downloadUrl));

  const type = inferMaterialType({
    explicitType: firstString(row, 'material_type', 'file_type', 'kind') || (typeof rawType === 'string' ? rawType : undefined),
    rawType,
    leafType,
    mimeType,
    filename,
    downloadUrl,
    hasSlideImages: slideImages.length > 0,
  });

  const size = firstNumber(row, 'size', 'file_size', 'filesize');
  const slidesCount = firstNumber(row, 'slidesCount', 'slides_count', 'page_count', 'pages_count') ?? (slideImages.length || undefined);
  const isLocked = row.is_locked === true || row.locked === true;
  const downloadStatus: DownloadStatus =
    !isLocked && (downloadUrl || slideImages.length > 0) ? 'not_downloaded' : 'unavailable';

  const coursewareId = firstString(row, 'courseware_id', 'coursewareId') || firstString(contentObj ?? {}, 'courseware_id');
  const leafLessonId = leafType === 8 ? String(firstValue(row, 'leafinfo_id') || id) : '';
  const metadata = sanitizeMetadata({
    rawType: rawType !== undefined ? rawType : undefined,
    leafType,
    coursewareId: coursewareId || undefined,
    lessonId:
      leafLessonId || firstString(row, 'lesson_id', 'lessonId') ||
      (rawType === 14 || rawType === '14' ? coursewareId || id : '') ||
      undefined,
    presentationId: firstString(row, 'presentation_id', 'presentationId') || undefined,
    slidesCount,
    duration: firstNumber(row, 'duration', 'video_duration'),
    isLocked: isLocked ? true : undefined,
    status: firstValue(asRecord(row.progress) ?? row, 'status'),
    fileExt: extractExtension(filename) ?? extractExtension(downloadUrl),
  });

  const primary: CourseMaterial = {
    id,
    resourceKey: buildMaterialKey(course.id, type, id),
    courseId: course.id,
    classroomId: course.classroomId,
    courseName: course.name,
    chapterId,
    chapterTitle,
    title,
    type,
    sourcePlatform: course.sourcePlatform,
    sourceUrl,
    downloadUrl,
    slideImages: slideImages.length > 0 ? slideImages : undefined,
    publishedAt,
    updatedAt,
    mimeType,
    filename,
    size: size !== undefined && size > 0 ? Math.round(size) : undefined,
    downloadStatus,
    experimental: options.experimental,
    metadata,
  };

  return [primary, ...attachments];
}

/**
 * Normalizes heterogeneous Yuketang resource payloads (learn logs, chapter progress trees,
 * presentations, and file/attachment arrays) into deduplicated CourseMaterial[].
 */
export function normalizeCourseMaterials(
  input: unknown,
  course: Course,
  origin: string,
  options: { experimental?: boolean; chapterId?: string; chapterTitle?: string } = {},
): CourseMaterial[] {
  const collected = new Map<string, CourseMaterial>();

  function addMaterial(mat: CourseMaterial): void {
    const existing = collected.get(mat.resourceKey);
    collected.set(mat.resourceKey, existing ? mergeMaterials(existing, mat) : mat);
  }

  function walkChapterTree(node: unknown, inheritedChapterId?: string, inheritedChapterTitle?: string, depth = 0): boolean {
    if (depth > 5 || node === null || node === undefined) return false;
    if (Array.isArray(node)) {
      let handled = false;
      for (const item of node) {
        if (walkChapterTree(item, inheritedChapterId, inheritedChapterTitle, depth + 1)) handled = true;
      }
      return handled;
    }

    const obj = asRecord(node);
    if (!obj) return false;

    // Unwrap top-level data wrapper if it contains chapter/progress trees.
    if (obj.data !== undefined && (asRecord(obj.data) || Array.isArray(obj.data))) {
      const inner = asRecord(obj.data);
      if (
        inner &&
        (Array.isArray(inner.course_progress) ||
          Array.isArray(inner.course_chapter) ||
          Array.isArray(inner.chapters) ||
          Array.isArray(inner.presentations))
      ) {
        return walkChapterTree(inner, inheritedChapterId, inheritedChapterTitle, depth + 1);
      }
    }

    // Handle lesson-summary presentations[].
    if (Array.isArray(obj.presentations)) {
      const lessonId = firstString(asRecord(obj.lesson) ?? obj, 'id', 'lesson_id', 'lessonId') || undefined;
      for (const rawPres of obj.presentations) {
        const pres = asRecord(rawPres);
        if (!pres) continue;
        const enriched: Row = {
          ...pres,
          presentation_id: firstString(pres, 'presentation_id', 'id'),
          lesson_id: lessonId,
          material_type: 'slides',
        };
        for (const mat of normalizeMaterialRow(enriched, course, origin, {
          experimental: options.experimental,
          chapterId: inheritedChapterId ?? options.chapterId,
          chapterTitle: inheritedChapterTitle ?? options.chapterTitle,
        })) {
          addMaterial(mat);
        }
      }
      return true;
    }

    const chapterContainerKeys = ['course_progress', 'course_chapter', 'chapters', 'sections'];
    let foundTree = false;
    for (const key of chapterContainerKeys) {
      if (!Array.isArray(obj[key])) continue;
      foundTree = true;
      for (const rawChapter of obj[key] as unknown[]) {
        const chapter = asRecord(rawChapter);
        if (!chapter) continue;
        const chapterId = firstString(chapter, 'id', 'chapter_id', 'section_id') || inheritedChapterId || options.chapterId;
        const chapterTitleRaw = firstString(chapter, 'name', 'title', 'chapter_name', 'section_name');
        const chapterTitle = chapterTitleRaw ? stripHtmlToText(chapterTitleRaw) : inheritedChapterTitle ?? options.chapterTitle;

        // Recurse if chapter contains nested sections.
        if (Array.isArray(chapter.sections) || Array.isArray(chapter.chapters)) {
          walkChapterTree(chapter, chapterId, chapterTitle, depth + 1);
        }

        const leafListKeys = ['section_leaf_list', 'leaf_list', 'leaves', 'materials', 'items', 'files'];
        for (const leafKey of leafListKeys) {
          if (!Array.isArray(chapter[leafKey])) continue;
          for (const rawLeaf of chapter[leafKey] as unknown[]) {
            const leaf = asRecord(rawLeaf);
            if (!leaf) continue;
            // Some MOOC chapter trees nest one extra `leaf_list` level inside a section node.
            if (Array.isArray(leaf.leaf_list)) {
              const subId = firstString(leaf, 'id', 'section_id') || chapterId;
              const subTitle = stripHtmlToText(firstString(leaf, 'name', 'title')) || chapterTitle;
              for (const subLeaf of leaf.leaf_list as unknown[]) {
                const subRow = asRecord(subLeaf);
                if (!subRow) continue;
                for (const mat of normalizeMaterialRow(subRow, course, origin, {
                  experimental: options.experimental,
                  chapterId: subId,
                  chapterTitle: subTitle,
                })) {
                  addMaterial(mat);
                }
              }
              continue;
            }
            for (const mat of normalizeMaterialRow(leaf, course, origin, {
              experimental: options.experimental,
              chapterId,
              chapterTitle,
            })) {
              addMaterial(mat);
            }
          }
        }
      }
    }

    return foundTree;
  }

  const handledAsTree = walkChapterTree(input, options.chapterId, options.chapterTitle);
  if (!handledAsTree) {
    const rows = unwrapRows(input) ?? (asRecord(input) ? [asRecord(input)!] : []);
    for (const row of rows) {
      for (const mat of normalizeMaterialRow(row, course, origin, options)) {
        addMaterial(mat);
      }
    }
  }

  return [...collected.values()];
}

/**
 * Normalizes announcement payloads (both discussion announcements API and learn log notices)
 * into sanitized plain-text Announcement[] without raw HTML.
 */
export function normalizeAnnouncements(
  input: unknown,
  course: Course,
  origin: string,
  options: { experimental?: boolean } = {},
): Announcement[] {
  const announcements = new Map<string, Announcement>();

  // Handle nested { data: { data: [...] } } from /v/discussion/v2/announcements/ as well as standard wrappers.
  const rows: Row[] = [];
  const root = asRecord(input);
  const rootData = asRecord(root?.data);
  if (rootData && Array.isArray(rootData.announcements)) {
    for (const item of rootData.announcements) {
      const r = asRecord(item);
      if (r) rows.push(r);
    }
  } else if (root && Array.isArray(root.announcements)) {
    for (const item of root.announcements) {
      const r = asRecord(item);
      if (r) rows.push(r);
    }
  } else {
    rows.push(...(unwrapRows(input) ?? (root ? [root] : [])));
  }

  for (const entry of rows) {
    const payload = asRecord(entry.announcement) ?? asRecord(entry.notice) ?? asRecord(entry.object);
    const row: Row = { ...entry, ...payload };
    const rawType = firstValue(row, 'type', 'activity_type', 'actype', 'log_type');

    // If this row came from mixed learn logs, only accept announcement-typed entries.
    if (
      rawType !== undefined &&
      !isAnnouncementRow(row, rawType) &&
      !('announcement_id' in row) &&
      !('notice_id' in row) &&
      !('bulletin_id' in row)
    ) {
      continue;
    }

    const id = firstString(row, 'announcement_id', 'notice_id', 'bulletin_id', 'id', 'activity_id', 'log_id');
    const rawTitle = firstString(row, 'title', 'subject', 'name', 'activity_name');
    const title = stripHtmlToText(rawTitle);
    if (!id || !title) continue;

    const contentField =
      typeof row.content === 'string'
        ? row.content
        : firstString(asRecord(row.content) ?? {}, 'text', 'body', 'html', 'content', 'description') ||
          firstString(row, 'body', 'text', 'detail', 'description', 'html', 'summary');
    const content = contentField ? stripHtmlToText(contentField) : undefined;

    const publishedAt = toIsoTimestamp(
      firstValue(row, 'publishedAt', 'publish_time', 'pub_time', 'create_time', 'created_at', 'time'),
    );
    const updatedAt = toIsoTimestamp(firstValue(row, 'updatedAt', 'updated_at', 'update_time'));
    const sourceUrl =
      sanitizeResourceUrl(firstString(row, 'sourceUrl', 'source_url', 'url', 'link'), origin, false) ??
      buildFallbackCourseUrl(course, origin);

    const attachments = extractAttachmentsFromRow(row, course, origin, {
      parentId: id,
      defaultType: 'announcement_attachment',
      publishedAt,
      experimental: options.experimental,
    });

    const resourceKey = buildEntityKey(course.id, 'announcement', id);
    announcements.set(resourceKey, {
      id,
      resourceKey,
      courseId: course.id,
      courseName: course.name,
      title,
      content: content || undefined,
      publishedAt,
      updatedAt,
      sourcePlatform: course.sourcePlatform,
      sourceUrl,
      attachments: attachments.length > 0 ? attachments : undefined,
    });
  }

  return [...announcements.values()].sort((a, b) => {
    const ta = a.publishedAt ? Date.parse(a.publishedAt) : 0;
    const tb = b.publishedAt ? Date.parse(b.publishedAt) : 0;
    return tb - ta;
  });
}

function parseScorePair(item: HomeworkItem): { score?: number | null; totalScore?: number | null } {
  const hint = item.rawStatusHint;
  const score =
    hint && typeof hint.score === 'number' && Number.isFinite(hint.score) ? hint.score : undefined;
  const totalScore =
    hint && typeof hint.total_score === 'number' && Number.isFinite(hint.total_score)
      ? hint.total_score
      : undefined;
  return { score, totalScore };
}

/**
 * Maps HomeworkItem[] into Assignment[] and Exam[] domain models.
 */
export function mapHomeworkToDomain(
  items: readonly HomeworkItem[],
  platform: PlatformInfo,
): { assignments: Assignment[]; exams: Exam[] } {
  const assignments = new Map<string, Assignment>();
  const exams = new Map<string, Exam>();

  for (const item of items) {
    if (item.type === 'announcement') continue;
    const deadline =
      item.deadline !== null && Number.isFinite(item.deadline) && item.deadline > 0
        ? new Date(item.deadline).toISOString()
        : null;
    const publishedAt =
      item.startTime !== undefined && Number.isFinite(item.startTime) && item.startTime > 0
        ? new Date(item.startTime).toISOString()
        : undefined;
    const updatedAt =
      item.updatedAt !== undefined && Number.isFinite(item.updatedAt) && item.updatedAt > 0
        ? new Date(item.updatedAt).toISOString()
        : undefined;
    const sourceUrl = sanitizeResourceUrl(item.url, platform.origin, false);
    const title = stripHtmlToText(item.title) || item.title;
    const summary = item.summary ? stripHtmlToText(item.summary) || undefined : undefined;
    const { score, totalScore } = parseScorePair(item);

    if (item.type === 'exam') {
      const resourceKey = buildEntityKey(item.courseId, 'exam', item.id);
      exams.set(resourceKey, {
        id: item.id,
        resourceKey,
        courseId: item.courseId,
        courseName: stripHtmlToText(item.courseName) || item.courseName,
        title,
        status: item.status,
        deadline,
        publishedAt,
        updatedAt,
        isCustomDeadline: item.isCustomDeadline,
        sourcePlatform: platform.label,
        sourceUrl,
        summary,
        score,
        totalScore,
      });
    } else {
      const kind: Assignment['kind'] =
        item.type === 'homework' || item.type === 'quiz' ? item.type : 'other';
      const resourceKey = buildEntityKey(item.courseId, 'assignment', item.id);
      assignments.set(resourceKey, {
        id: item.id,
        resourceKey,
        courseId: item.courseId,
        courseName: stripHtmlToText(item.courseName) || item.courseName,
        title,
        kind,
        status: item.status,
        deadline,
        publishedAt,
        updatedAt,
        isCustomDeadline: item.isCustomDeadline,
        sourcePlatform: platform.label,
        sourceUrl,
        summary,
        score,
        totalScore,
      });
    }
  }

  return {
    assignments: [...assignments.values()],
    exams: [...exams.values()],
  };
}

export function normalizeType19HomeworkRows(
  rows: readonly Row[],
  course: Course,
  platform: PlatformInfo,
  now = Date.now(),
): Assignment[] {
  const out: Assignment[] = [];
  for (const row of rows) {
    const rawType = firstValue(row, 'type', 'activity_type', 'actype');
    if (rawType !== 19 && rawType !== '19') continue;
    const id = firstString(row, 'id', 'homework_id', 'activity_id', 'log_id');
    const title = stripHtmlToText(firstString(row, 'title', 'name', 'activity_name'));
    if (!id || !title) continue;
    const content = asRecord(row.content);
    const deadlineMs = parseTimestamp(firstValue(content ?? {}, 'score_d', 'deadline') ?? firstValue(row, 'deadline'));
    const publishedAt = toIsoTimestamp(firstValue(row, 'create_time', 'created_at', 'publish_time'));
    const assessed = row.is_finished === true || content?.is_assessed === true;
    const status: Assignment['status'] = assessed
      ? 'submitted'
      : deadlineMs !== undefined && deadlineMs > 0 && deadlineMs <= now
        ? 'expired'
        : 'pending';
    out.push({
      id,
      resourceKey: buildEntityKey(course.id, 'assignment', id),
      courseId: course.id,
      courseName: course.name,
      title,
      kind: 'homework',
      status,
      deadline: deadlineMs && deadlineMs > 0 ? new Date(deadlineMs).toISOString() : null,
      publishedAt,
      sourcePlatform: platform.label,
      sourceUrl: buildFallbackCourseUrl(course, platform.origin),
    });
  }
  return out;
}

export function pageSignature(rows: readonly Row[]): string {
  return rows
    .map((row, idx) => {
      const id = firstString(row, 'id', 'activity_id', 'log_id', 'courseware_id', 'homework_id');
      const title = firstString(row, 'title', 'name');
      return id || `${idx}:${title}`;
    })
    .join('|');
}
