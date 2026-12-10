import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CourseMaterial,
  DownloadBatchResult,
  DownloadProgress,
  ExportManifest,
  ExportMode,
  MaterialType,
  ResourceDiscoveryResult,
  SyncStatusReport,
} from '../../types';
import { useDebouncedValue } from '../utils/format';
import {
  buildBatchDownloadUpdates,
  buildExportMaterialUpdates,
  buildFallbackSyncStatus,
  collectFailedMaterials,
  computeResourceStats,
  filterAnnouncements,
  filterMaterials,
  formatBatchDownloadNotice,
  getRegisteredResourceCenterBackend,
  isMaterialDownloadable,
  reconcileExportCourseIds,
  resolveSingleDownloadOutcome,
  UNREGISTERED_BACKEND,
  type ResourceCenterBackend,
  type ResourceNotice,
  type UseResourceCenterOptions,
} from './resourceHelpers';
import type { DdlAppController } from './useDdlApp';

export {
  DOWNLOAD_STATUS_LABELS,
  EXPORT_MODE_OPTIONS,
  formatFileSize,
  getRegisteredResourceCenterBackend,
  isMaterialDownloadable,
  isSafeHttpUrl,
  MATERIAL_TYPE_LABELS,
  registerResourceCenterBackend,
  type ExportModeOption,
  type ResourceCenterBackend,
  type ResourceDownloadBatchRequest,
  type ResourceDownloadSingleRequest,
  type ResourceExportRequest,
  type ResourceExportResponse,
  type ResourceNotice,
  type ResourceStats,
  type ResourceSyncRequest,
  type UseResourceCenterOptions,
} from './resourceHelpers';

export function useResourceCenter(app: DdlAppController, options: UseResourceCenterOptions = {}) {
  const { backend: propBackend, autoSync = true } = options;

  const [discovery, setDiscovery] = useState<ResourceDiscoveryResult | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatusReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [clearingIndex, setClearingIndex] = useState(false);
  const [syncProgress, setSyncProgress] = useState<{ completed: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Filters & selection
  const [selectedCourseId, setSelectedCourseId] = useState<string>('all');
  const [typeFilter, setTypeFilter] = useState<'all' | MaterialType>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const debouncedSearch = useDebouncedValue(searchQuery, 180);
  const [onlyNewOrUndownloaded, setOnlyNewOrUndownloaded] = useState(false);
  const [selectedResourceKeys, setSelectedResourceKeys] = useState<Set<string>>(new Set());

  // Download & export options / states
  const [mergeSlidesToPdf, setMergeSlidesToPdf] = useState(true);
  const [skipDownloaded, setSkipDownloaded] = useState(true);
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgress | null>(null);
  const [busyMode, setBusyMode] = useState<'download' | 'export' | null>(null);
  const [activeMaterialKey, setActiveMaterialKey] = useState<string | null>(null);
  const [lastBatchResult, setLastBatchResult] = useState<DownloadBatchResult | null>(null);
  const [lastExportManifest, setLastExportManifest] = useState<ExportManifest | null>(null);
  const [lastExportFilename, setLastExportFilename] = useState<string | null>(null);
  const [notice, setNotice] = useState<ResourceNotice | null>(null);

  // Export selection state
  const [exportMode, setExportMode] = useState<ExportMode>('knowledge-base');
  const [exportCourseIds, setExportCourseIds] = useState<string[]>([]);

  const syncAbortRef = useRef<AbortController | null>(null);
  const taskAbortRef = useRef<AbortController | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const syncedKeyRef = useRef<string | null>(null);
  const clearingIndexRef = useRef(false);

  // Keep latest courses/effectiveItems in refs so 30s clock ticks never restart resource sync.
  const latestCoursesRef = useRef(app.syncResult?.courses);
  const latestHomeworkRef = useRef(app.effectiveItems);
  latestCoursesRef.current = app.syncResult?.courses;
  latestHomeworkRef.current = app.effectiveItems;

  const resolveBackend = useCallback((): ResourceCenterBackend => {
    return propBackend ?? getRegisteredResourceCenterBackend() ?? UNREGISTERED_BACKEND;
  }, [propBackend]);

  const showNotice = useCallback((text: string, tone: 'info' | 'error' = 'info', durationMs = 4000) => {
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    setNotice({ id: Date.now(), text, tone });
    noticeTimerRef.current = window.setTimeout(() => setNotice(null), durationMs);
  }, []);

  const clearNotice = useCallback(() => {
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    setNotice(null);
  }, []);

  const refreshSyncStatus = useCallback(
    async (useDemoMode: boolean, signal?: AbortSignal) => {
      const backend = resolveBackend();
      if (!backend.getSyncStatus) return;
      const status = await backend.getSyncStatus(app.platform, useDemoMode).catch(() => null);
      if (!signal?.aborted && status) setSyncStatus(status);
    },
    [app.platform, resolveBackend],
  );

  const refreshResources = useCallback(
    async (force = false) => {
      if (clearingIndexRef.current) return;
      syncAbortRef.current?.abort();
      const controller = new AbortController();
      syncAbortRef.current = controller;

      setLoading(true);
      setError(null);
      setSyncProgress({ completed: 0, total: 1 });

      const backend = resolveBackend();
      const useDemoMode = app.settings.useDemoMode || app.syncResult?.source === 'demo';

      try {
        const result = await backend.syncResources({
          platform: app.platform,
          useDemoMode,
          force,
          existingCourses: latestCoursesRef.current,
          existingHomework: latestHomeworkRef.current,
          signal: controller.signal,
          onProgress: (completed, total) => setSyncProgress({ completed, total }),
        });

        if (controller.signal.aborted) return;

        setDiscovery(result);
        setSelectedResourceKeys(new Set());
        setExportCourseIds(prev => reconcileExportCourseIds(prev, result.courses));

        if (backend.getSyncStatus) {
          await refreshSyncStatus(useDemoMode, controller.signal);
        } else {
          setSyncStatus(buildFallbackSyncStatus(result));
        }

        if (result.error) {
          setError(
            result.error === 'unauthorized'
              ? '未检测到雨课堂登录态，请先登录或切换至演示模式体验资源中心'
              : `课程资源同步遇到问题（${result.error}），可重试或在设置中查看诊断`,
          );
        } else if (force) {
          showNotice(
            result.source === 'demo'
              ? `已刷新演示课程资源（共 ${result.materials.length} 份）`
              : `已同步 ${result.courses.length} 门课，发现 ${result.materials.length} 份课程资料`,
          );
        }
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') return;
        setError((err as Error)?.message || '拉取课程资源失败，请稍后重试');
      } finally {
        if (syncAbortRef.current === controller) {
          syncAbortRef.current = null;
          setLoading(false);
          setSyncProgress(null);
        }
      }
    },
    [app.platform, app.settings.useDemoMode, app.syncResult?.source, refreshSyncStatus, resolveBackend, showNotice],
  );

  const clearResourceIndex = useCallback(async () => {
    const backend = resolveBackend();
    if (!backend.clearResourceIndex || clearingIndexRef.current || syncAbortRef.current || busyMode) return;

    const useDemoMode = app.settings.useDemoMode || app.syncResult?.source === 'demo';
    clearingIndexRef.current = true;
    setClearingIndex(true);
    try {
      await backend.clearResourceIndex(app.platform, useDemoMode);
      syncedKeyRef.current = null;
      setDiscovery(null);
      setSelectedCourseId('all');
      setSelectedResourceKeys(new Set());
      setExportCourseIds([]);
      setLastBatchResult(null);
      setLastExportManifest(null);
      setLastExportFilename(null);
      setSyncStatus(null);
      setError(null);
      showNotice('已清空当前站点的资源索引');
    } catch {
      showNotice('清空资源索引失败，请重试', 'error');
    } finally {
      clearingIndexRef.current = false;
      setClearingIndex(false);
    }
  }, [app.platform, app.settings.useDemoMode, app.syncResult?.source, busyMode, resolveBackend, showNotice]);

  // Auto-sync lazily once per (origin, mode) when user opens resources or diagnostics
  useEffect(() => {
    if (!autoSync || !app.isOpen || clearingIndexRef.current) return;
    const isRelevantView = app.view === 'resources' || (app.view === 'settings' && app.advancedOpen);
    if (!isRelevantView) return;

    const effectiveDemo = app.settings.useDemoMode || app.syncResult?.source === 'demo';
    const syncKey = `${app.platform.origin}|${effectiveDemo ? 'demo' : 'live'}`;
    if (syncedKeyRef.current === syncKey) return;
    syncedKeyRef.current = syncKey;
    void refreshResources(false);
  }, [
    autoSync,
    app.isOpen,
    app.view,
    app.advancedOpen,
    app.platform.origin,
    app.settings.useDemoMode,
    app.syncResult?.source,
    refreshResources,
  ]);

  useEffect(() => {
    return () => {
      syncAbortRef.current?.abort();
      taskAbortRef.current?.abort();
      if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    };
  }, []);

  const courses = discovery?.courses ?? [];
  const materials = discovery?.materials ?? [];
  const assignments = discovery?.assignments ?? [];
  const exams = discovery?.exams ?? [];
  const announcements = discovery?.announcements ?? [];
  const diagnostics = discovery?.diagnostics ?? [];
  const syncedAt = discovery?.syncedAt ?? null;

  const filteredMaterials = useMemo(
    () =>
      filterMaterials(materials, {
        selectedCourseId,
        typeFilter,
        onlyNewOrUndownloaded,
        searchQuery: debouncedSearch,
      }),
    [materials, selectedCourseId, typeFilter, onlyNewOrUndownloaded, debouncedSearch],
  );

  const filteredAnnouncements = useMemo(
    () => filterAnnouncements(announcements, selectedCourseId, debouncedSearch),
    [announcements, selectedCourseId, debouncedSearch],
  );

  const stats = useMemo(() => computeResourceStats(materials, selectedCourseId), [materials, selectedCourseId]);

  const selectedMaterials = useMemo(
    () => materials.filter(m => selectedResourceKeys.has(m.resourceKey)),
    [materials, selectedResourceKeys],
  );

  const failedMaterials = useMemo(
    () => collectFailedMaterials(materials, lastBatchResult),
    [materials, lastBatchResult],
  );

  const applyMaterialUpdates = useCallback((updates: Map<string, Partial<CourseMaterial>>) => {
    if (updates.size === 0) return;
    setDiscovery(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        materials: prev.materials.map(m => {
          const patch = updates.get(m.resourceKey);
          return patch ? { ...m, ...patch } : m;
        }),
      };
    });
  }, []);

  const toggleSelectResource = useCallback((resourceKey: string) => {
    setSelectedResourceKeys(prev => {
      const next = new Set(prev);
      if (next.has(resourceKey)) next.delete(resourceKey);
      else next.add(resourceKey);
      return next;
    });
  }, []);

  const selectAllVisible = useCallback(() => {
    setSelectedResourceKeys(new Set(filteredMaterials.filter(isMaterialDownloadable).map(m => m.resourceKey)));
  }, [filteredMaterials]);

  const clearSelection = useCallback(() => {
    setSelectedResourceKeys(new Set());
  }, []);

  const cancelActiveTask = useCallback(() => {
    if (taskAbortRef.current) {
      taskAbortRef.current.abort();
      taskAbortRef.current = null;
      showNotice('已请求取消当前任务');
    }
  }, [showNotice]);

  const downloadSingle = useCallback(
    async (material: CourseMaterial) => {
      if (busyMode || clearingIndexRef.current) return;
      if (!isMaterialDownloadable(material)) {
        showNotice('该资源不支持直接下载，请点击右侧链接在雨课堂打开', 'error');
        return;
      }

      const previousStatus = material.downloadStatus;
      const controller = new AbortController();
      taskAbortRef.current = controller;
      setBusyMode('download');
      setActiveMaterialKey(material.resourceKey);
      applyMaterialUpdates(new Map([[material.resourceKey, { downloadStatus: 'downloading' }]]));

      const backend = resolveBackend();
      const useDemoMode = app.settings.useDemoMode || discovery?.source === 'demo';

      try {
        const res = await backend.downloadSingle({
          material,
          useDemoMode,
          mergeSlideImagesToPdf: mergeSlidesToPdf,
          forceRedownload: previousStatus === 'downloaded',
          signal: controller.signal,
          onProgress: p => setDownloadProgress(p),
        });

        const outcome = resolveSingleDownloadOutcome(material, previousStatus, res, controller.signal.aborted);
        applyMaterialUpdates(new Map([[material.resourceKey, outcome.patch]]));
        showNotice(outcome.notice.text, outcome.notice.tone, outcome.notice.durationMs);
        await refreshSyncStatus(useDemoMode);
      } catch (err) {
        if ((err as Error)?.name === 'AbortError' || controller.signal.aborted) {
          applyMaterialUpdates(new Map([[material.resourceKey, { downloadStatus: previousStatus }]]));
          showNotice('已取消下载');
        } else {
          applyMaterialUpdates(new Map([[material.resourceKey, { downloadStatus: 'failed' }]]));
          showNotice((err as Error)?.message || `下载「${material.title}」失败`, 'error', 5000);
        }
      } finally {
        if (taskAbortRef.current === controller) taskAbortRef.current = null;
        setBusyMode(null);
        setActiveMaterialKey(null);
        setDownloadProgress(null);
      }
    },
    [app.settings.useDemoMode, applyMaterialUpdates, busyMode, discovery?.source, mergeSlidesToPdf, refreshSyncStatus, resolveBackend, showNotice],
  );

  const runBatchDownload = useCallback(
    async (targets: CourseMaterial[], forceRedownload = false) => {
      if (busyMode || clearingIndexRef.current) return;
      const downloadableTargets = targets.filter(isMaterialDownloadable);
      if (downloadableTargets.length === 0) {
        showNotice('没有可下载的课程资源', 'error');
        return;
      }

      const controller = new AbortController();
      taskAbortRef.current = controller;
      setBusyMode('download');
      setLastBatchResult(null);
      setDownloadProgress({
        phase: 'fetching',
        completed: 0,
        total: downloadableTargets.length,
        currentTitle: downloadableTargets[0]?.title,
        bytesProcessed: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
      });

      const backend = resolveBackend();
      const useDemoMode = app.settings.useDemoMode || discovery?.source === 'demo';

      try {
        const result = await backend.downloadBatch({
          materials: downloadableTargets,
          useDemoMode,
          options: {
            mergeSlideImagesToPdf: mergeSlidesToPdf,
            skipAlreadyDownloaded: forceRedownload ? false : skipDownloaded,
            forceRedownload,
            signal: controller.signal,
            onProgress: p => setDownloadProgress(p),
          },
        });

        applyMaterialUpdates(buildBatchDownloadUpdates(result));
        setLastBatchResult(result);
        await refreshSyncStatus(useDemoMode);

        const batchNotice = formatBatchDownloadNotice(result);
        showNotice(batchNotice.text, batchNotice.tone, batchNotice.durationMs);
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') {
          showNotice('已取消批量下载');
        } else {
          showNotice((err as Error)?.message || '批量下载失败，请稍后重试', 'error', 5000);
        }
      } finally {
        if (taskAbortRef.current === controller) taskAbortRef.current = null;
        setBusyMode(null);
        setDownloadProgress(null);
      }
    },
    [app.settings.useDemoMode, applyMaterialUpdates, busyMode, discovery?.source, mergeSlidesToPdf, refreshSyncStatus, resolveBackend, showNotice, skipDownloaded],
  );

  const downloadSelected = useCallback(async () => {
    const targets =
      selectedMaterials.length > 0
        ? selectedMaterials
        : filteredMaterials.filter(isMaterialDownloadable);
    await runBatchDownload(targets, false);
  }, [filteredMaterials, runBatchDownload, selectedMaterials]);

  const retryFailed = useCallback(async () => {
    if (failedMaterials.length === 0) return;
    await runBatchDownload(failedMaterials, true);
  }, [failedMaterials, runBatchDownload]);

  const exportBundle = useCallback(
    async (modeOverride?: ExportMode, courseIdsOverride?: string[]): Promise<ExportManifest | null> => {
      if (busyMode || clearingIndexRef.current) return null;
      if (!discovery) {
        showNotice('请先同步课程资源后再导出', 'error');
        return null;
      }

      const targetMode = modeOverride ?? exportMode;
      const targetCourseIds =
        courseIdsOverride ?? (exportCourseIds.length > 0 ? exportCourseIds : courses.map(c => c.id));

      if (targetCourseIds.length === 0) {
        showNotice('请至少选择 1 门课程进行导出', 'error');
        return null;
      }

      const controller = new AbortController();
      taskAbortRef.current = controller;
      setBusyMode('export');
      setDownloadProgress({
        phase: 'packaging-zip',
        completed: 0,
        total: Math.max(1, targetCourseIds.length),
        currentTitle: '正在整理课程结构与资料…',
        bytesProcessed: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
      });

      const backend = resolveBackend();
      const useDemoMode = app.settings.useDemoMode || discovery.source === 'demo';

      try {
        const res = await backend.exportBundle({
          mode: targetMode,
          courseIds: targetCourseIds,
          discovery,
          useDemoMode,
          mergeSlideImagesToPdf: mergeSlidesToPdf,
          includeAssignments: true,
          includeAnnouncements: true,
          signal: controller.signal,
          onProgress: p => setDownloadProgress(p),
        });

        setLastExportManifest(res.manifest);
        setLastExportFilename(res.filename);

        if (targetMode === 'knowledge-base') {
          applyMaterialUpdates(buildExportMaterialUpdates(res.manifest));
          await refreshSyncStatus(useDemoMode);
        }

        const missingTip =
          res.manifest.missingItems.length > 0
            ? `（含 ${res.manifest.missingItems.length} 项仅链接/缺失提醒，已写入 manifest）`
            : '';
        showNotice(`已导出「${res.filename}」${missingTip}`, 'info', 4800);
        return res.manifest;
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') {
          showNotice('已取消资料包导出');
        } else {
          showNotice((err as Error)?.message || '导出资料包失败，请稍后重试', 'error', 5000);
        }
        return null;
      } finally {
        if (taskAbortRef.current === controller) taskAbortRef.current = null;
        setBusyMode(null);
        setDownloadProgress(null);
      }
    },
    [app.settings.useDemoMode, applyMaterialUpdates, busyMode, courses, discovery, exportCourseIds, exportMode, mergeSlidesToPdf, refreshSyncStatus, resolveBackend, showNotice],
  );

  const toggleExportCourse = useCallback((courseId: string) => {
    setExportCourseIds(prev => (prev.includes(courseId) ? prev.filter(id => id !== courseId) : [...prev, courseId]));
  }, []);

  const selectAllExportCourses = useCallback(() => {
    setExportCourseIds(courses.map(c => c.id));
  }, [courses]);

  const clearExportCourses = useCallback(() => {
    setExportCourseIds([]);
  }, []);

  const clearLastBatchResult = useCallback(() => {
    setLastBatchResult(null);
  }, []);

  return {
    discovery,
    courses,
    materials,
    assignments,
    exams,
    announcements,
    diagnostics,
    syncedAt,
    syncStatus,
    loading,
    clearingIndex,
    syncProgress,
    error,

    selectedCourseId,
    setSelectedCourseId,
    typeFilter,
    setTypeFilter,
    searchQuery,
    setSearchQuery,
    onlyNewOrUndownloaded,
    setOnlyNewOrUndownloaded,

    selectedResourceKeys,
    selectedMaterials,
    toggleSelectResource,
    selectAllVisible,
    clearSelection,

    mergeSlidesToPdf,
    setMergeSlidesToPdf,
    skipDownloaded,
    setSkipDownloaded,

    downloadProgress,
    busyMode,
    activeMaterialKey,
    lastBatchResult,
    clearLastBatchResult,
    lastExportManifest,
    lastExportFilename,
    notice,
    clearNotice,

    exportMode,
    setExportMode,
    exportCourseIds,
    toggleExportCourse,
    selectAllExportCourses,
    clearExportCourses,

    filteredMaterials,
    filteredAnnouncements,
    stats,
    failedMaterials,

    refreshResources,
    clearResourceIndex,
    downloadSingle,
    downloadSelected,
    retryFailed,
    cancelActiveTask,
    exportBundle,
  };
}

export type ResourceCenterController = ReturnType<typeof useResourceCenter>;
