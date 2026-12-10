import type {
  Announcement,
  CourseInfo,
  CourseMaterial,
  DownloadBatchOptions,
  DownloadBatchResult,
  DownloadItemResult,
  DownloadProgress,
  DownloadStatus,
  ExportManifest,
  ExportMode,
  HomeworkItem,
  MaterialType,
  PlatformInfo,
  ResourceDiscoveryResult,
  SyncStatusReport,
} from '../../types';

export const MATERIAL_TYPE_LABELS: Record<MaterialType, string> = {
  slides: '课件',
  image_slides: '图片课件',
  pdf: 'PDF',
  ppt: 'PPT',
  document: '文档',
  attachment: '附件',
  announcement_attachment: '公告附件',
  video_meta: '视频元信息',
  other: '其他',
};

export const DOWNLOAD_STATUS_LABELS: Record<DownloadStatus, string> = {
  not_downloaded: '未下载',
  downloading: '下载中',
  downloaded: '已下载',
  updated: '有更新',
  failed: '失败',
  unavailable: '仅链接',
};

export interface ExportModeOption {
  id: ExportMode;
  name: string;
  extension: string;
  hint: string;
  includesBinaries: boolean;
}

export const EXPORT_MODE_OPTIONS: readonly ExportModeOption[] = [
  {
    id: 'knowledge-base',
    name: '完整课程知识库',
    extension: '.zip',
    hint: '按学期与课程目录归档课件、作业、公告、deadlines.ics 与 manifest.json',
    includesBinaries: true,
  },
  {
    id: 'json-only',
    name: '结构化 JSON',
    extension: '.json',
    hint: '标准课程与资源数据，适合脚本或 MCP 客户端直接读取',
    includesBinaries: false,
  },
  {
    id: 'markdown-only',
    name: '课程索引 Markdown',
    extension: '.md',
    hint: '单文件课程与资料总览，适合归档与检索',
    includesBinaries: false,
  },
];

export interface ResourceSyncRequest {
  platform: PlatformInfo;
  useDemoMode: boolean;
  force?: boolean;
  existingCourses?: CourseInfo[];
  existingHomework?: HomeworkItem[];
  signal?: AbortSignal;
  onProgress?: (completed: number, total: number) => void;
}

export interface ResourceDownloadSingleRequest {
  material: CourseMaterial;
  useDemoMode: boolean;
  mergeSlideImagesToPdf: boolean;
  forceRedownload?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: DownloadProgress) => void;
}

export interface ResourceDownloadBatchRequest {
  materials: CourseMaterial[];
  useDemoMode: boolean;
  options: DownloadBatchOptions;
}

export interface ResourceExportRequest {
  mode: ExportMode;
  courseIds: string[];
  discovery: ResourceDiscoveryResult;
  useDemoMode: boolean;
  mergeSlideImagesToPdf: boolean;
  includeAssignments?: boolean;
  includeAnnouncements?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: DownloadProgress) => void;
}

export interface ResourceExportResponse {
  filename: string;
  manifest: ExportManifest;
  bytesLength: number;
}

export interface ResourceCenterBackend {
  syncResources(req: ResourceSyncRequest): Promise<ResourceDiscoveryResult>;
  downloadSingle(req: ResourceDownloadSingleRequest): Promise<DownloadItemResult>;
  downloadBatch(req: ResourceDownloadBatchRequest): Promise<DownloadBatchResult>;
  exportBundle(req: ResourceExportRequest): Promise<ResourceExportResponse>;
  getSyncStatus?(platform: PlatformInfo, useDemoMode: boolean): Promise<SyncStatusReport | null>;
  clearResourceIndex?(platform: PlatformInfo, useDemoMode: boolean): Promise<void>;
}

export interface ResourceNotice {
  id: number;
  text: string;
  tone: 'info' | 'error';
}

export interface ResourceStats {
  totalCount: number;
  newCount: number;
  updatedCount: number;
  downloadedCount: number;
  failedCount: number;
  unavailableCount: number;
  downloadableCount: number;
  knownTotalBytes: number;
}

export interface UseResourceCenterOptions {
  backend?: ResourceCenterBackend;
  autoSync?: boolean;
}

let registeredBackend: ResourceCenterBackend | null = null;

export function registerResourceCenterBackend(backend: ResourceCenterBackend | null): void {
  registeredBackend = backend;
}

export function getRegisteredResourceCenterBackend(): ResourceCenterBackend | null {
  return registeredBackend;
}

export const UNREGISTERED_BACKEND: ResourceCenterBackend = {
  async syncResources(req) {
    return {
      origin: req.platform.origin,
      sourcePlatform: req.useDemoMode ? 'demo' : req.platform.label,
      source: req.useDemoMode ? 'demo' : 'live',
      syncedAt: new Date().toISOString(),
      courses: [],
      materials: [],
      assignments: [],
      exams: [],
      announcements: [],
      diagnostics: [],
      failedCourses: 0,
      error: 'network-error',
    };
  },
  async downloadSingle(req) {
    return {
      material: req.material,
      status: 'failed',
      errorCode: 'network-error',
      errorMessage: '资源下载后端未初始化',
    };
  },
  async downloadBatch(req) {
    return {
      items: req.materials.map(material => ({
        material,
        status: 'failed' as const,
        errorCode: 'network-error' as const,
        errorMessage: '资源下载后端未初始化',
      })),
      succeeded: 0,
      skipped: 0,
      failed: req.materials.length,
      cancelled: false,
      totalBytes: 0,
    };
  },
  async exportBundle() {
    throw new Error('资源导出后端未初始化');
  },
};

export function formatFileSize(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '大小未知';
  if (bytes === 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb < 10 ? 2 : 1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function isSafeHttpUrl(raw?: string): boolean {
  if (!raw || typeof raw !== 'string') return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

export function isMaterialDownloadable(material: CourseMaterial): boolean {
  if (material.downloadStatus === 'unavailable' || material.type === 'video_meta') return false;
  return Boolean(material.downloadUrl || (material.slideImages && material.slideImages.length > 0));
}

export interface MaterialFilterCriteria {
  selectedCourseId: string;
  typeFilter: 'all' | MaterialType;
  onlyNewOrUndownloaded: boolean;
  searchQuery: string;
}

export function filterMaterials(
  materials: readonly CourseMaterial[],
  criteria: MaterialFilterCriteria,
): CourseMaterial[] {
  const q = criteria.searchQuery.trim().toLowerCase();
  return materials.filter(m => {
    if (criteria.selectedCourseId !== 'all' && m.courseId !== criteria.selectedCourseId) return false;
    if (criteria.typeFilter !== 'all') {
      if (criteria.typeFilter === 'slides') {
        if (m.type !== 'slides' && m.type !== 'image_slides') return false;
      } else if (m.type !== criteria.typeFilter) {
        return false;
      }
    }
    if (criteria.onlyNewOrUndownloaded && m.downloadStatus === 'downloaded' && !m.isNew) {
      return false;
    }
    if (q) {
      const hay = `${m.courseName ?? ''} ${m.chapterTitle ?? ''} ${m.title} ${m.filename ?? ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function filterAnnouncements(
  announcements: readonly Announcement[],
  selectedCourseId: string,
  searchQuery: string,
): Announcement[] {
  const q = searchQuery.trim().toLowerCase();
  return announcements.filter(ann => {
    if (selectedCourseId !== 'all' && ann.courseId !== selectedCourseId) return false;
    if (q) {
      const hay = `${ann.courseName} ${ann.title} ${ann.content ?? ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function computeResourceStats(
  materials: readonly CourseMaterial[],
  selectedCourseId: string,
): ResourceStats {
  const pool = selectedCourseId === 'all' ? materials : materials.filter(m => m.courseId === selectedCourseId);
  let newCount = 0;
  let updatedCount = 0;
  let downloadedCount = 0;
  let failedCount = 0;
  let unavailableCount = 0;
  let downloadableCount = 0;
  let knownTotalBytes = 0;

  for (const m of pool) {
    if (m.isNew) newCount++;
    if (m.downloadStatus === 'updated') updatedCount++;
    if (m.downloadStatus === 'downloaded') downloadedCount++;
    if (m.downloadStatus === 'failed' && isMaterialDownloadable(m)) failedCount++;
    if (m.downloadStatus === 'unavailable' || !isMaterialDownloadable(m)) unavailableCount++;
    if (isMaterialDownloadable(m)) downloadableCount++;
    if (typeof m.size === 'number' && Number.isFinite(m.size) && m.size > 0) {
      knownTotalBytes += m.size;
    }
  }

  return {
    totalCount: pool.length,
    newCount,
    updatedCount,
    downloadedCount,
    failedCount,
    unavailableCount,
    downloadableCount,
    knownTotalBytes,
  };
}

export function collectFailedMaterials(
  materials: readonly CourseMaterial[],
  lastBatchResult: DownloadBatchResult | null,
): CourseMaterial[] {
  const map = new Map<string, CourseMaterial>();
  for (const m of materials) {
    if (m.downloadStatus === 'failed' && isMaterialDownloadable(m)) map.set(m.resourceKey, m);
  }
  if (lastBatchResult) {
    for (const item of lastBatchResult.items) {
      if (item.status === 'failed' && item.errorCode !== 'cancelled' && isMaterialDownloadable(item.material)) {
        map.set(item.material.resourceKey, item.material);
      }
    }
  }
  return [...map.values()];
}

export function reconcileExportCourseIds(prevIds: readonly string[], courses: readonly CourseInfo[]): string[] {
  const validIds = new Set(courses.map(c => c.id));
  const kept = prevIds.filter(id => validIds.has(id));
  return kept.length > 0 ? kept : courses.map(c => c.id);
}

export function buildFallbackSyncStatus(result: ResourceDiscoveryResult): SyncStatusReport {
  return {
    origin: result.origin,
    sourcePlatform: result.sourcePlatform,
    lastSyncedAt: result.syncedAt,
    knownMaterials: result.materials.length,
    downloadedMaterials: result.materials.filter(m => m.downloadStatus === 'downloaded').length,
    failedMaterials: result.materials.filter(m => m.downloadStatus === 'failed').length,
  };
}

export function buildBatchDownloadUpdates(result: DownloadBatchResult): Map<string, Partial<CourseMaterial>> {
  const updates = new Map<string, Partial<CourseMaterial>>();
  for (const item of result.items) {
    if (item.errorCode === 'cancelled') continue;
    if (item.status === 'downloaded') {
      updates.set(item.material.resourceKey, {
        downloadStatus: 'downloaded',
        isNew: false,
        size: item.size ?? item.material.size,
        checksum: item.checksum ?? item.material.checksum,
        localPath: item.relativePath ?? item.material.localPath,
      });
    } else if (item.status === 'failed') {
      updates.set(item.material.resourceKey, { downloadStatus: 'failed' });
    }
  }
  return updates;
}

export function buildExportMaterialUpdates(manifest: ExportManifest): Map<string, Partial<CourseMaterial>> {
  const updates = new Map<string, Partial<CourseMaterial>>();
  for (const entry of manifest.files) {
    if (entry.kind === 'material' && entry.status === 'included' && entry.resourceKey) {
      updates.set(entry.resourceKey, {
        downloadStatus: 'downloaded',
        isNew: false,
        checksum: entry.checksum,
        localPath: entry.relativePath,
      });
    }
  }
  return updates;
}

export interface NoticeSpec {
  text: string;
  tone: 'info' | 'error';
  durationMs?: number;
}

export function resolveSingleDownloadOutcome(
  material: CourseMaterial,
  previousStatus: DownloadStatus,
  res: DownloadItemResult,
  aborted: boolean,
): { patch: Partial<CourseMaterial>; notice: NoticeSpec } {
  if (res.errorCode === 'cancelled' || aborted) {
    return {
      patch: { downloadStatus: previousStatus },
      notice: { text: '已取消下载', tone: 'info' },
    };
  }
  if (res.status === 'downloaded') {
    return {
      patch: {
        downloadStatus: 'downloaded',
        isNew: false,
        size: res.size ?? material.size,
        checksum: res.checksum ?? material.checksum,
        localPath: res.relativePath ?? material.localPath,
      },
      notice: { text: `已下载「${res.filename ?? material.title}」`, tone: 'info' },
    };
  }
  if (res.status === 'skipped') {
    return {
      patch: { downloadStatus: 'downloaded' },
      notice: { text: `已跳过已下载文件「${material.title}」`, tone: 'info' },
    };
  }
  return {
    patch: { downloadStatus: 'failed' },
    notice: { text: res.errorMessage || `下载「${material.title}」失败`, tone: 'error', durationMs: 5000 },
  };
}

export function formatBatchDownloadNotice(result: DownloadBatchResult): NoticeSpec {
  if (result.cancelled) {
    return { text: `批量下载已取消（已完成 ${result.succeeded} 份，跳过 ${result.skipped} 份）`, tone: 'info' };
  }
  if (result.failed > 0) {
    return {
      text: `批量下载完成：成功 ${result.succeeded}，跳过 ${result.skipped}，失败 ${result.failed}`,
      tone: 'error',
      durationMs: 5000,
    };
  }
  return {
    text: `批量下载完成：成功 ${result.succeeded} 份${result.skipped > 0 ? `，跳过已下载 ${result.skipped} 份` : ''}`,
    tone: 'info',
  };
}
