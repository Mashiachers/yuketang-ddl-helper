import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  compareByDeadline,
  copyTextToClipboard,
  createDemoData,
  DEFAULT_SETTINGS,
  ddlService,
  formatDateTime,
  formatRemainingTime,
  getItemKey,
  getStatsSummary,
  getUrgencyLevel,
} from '../core';
import type { ExtensionBridgeStatus, ExtensionMessage, ExtensionResponse, HomeworkItem, LocalOverrides, SyncResult, UserSettings } from '../types';
import { CalendarIcon, CheckIcon, DownloadIcon, ExternalLinkIcon, SparklesIcon } from '../ui/components/Icons';

const KNOWN_ORIGINS = [
  { label: '雨课堂主站', url: 'https://www.yuketang.cn/v2/web/index' },
  { label: '长江雨课堂', url: 'https://changjiang.yuketang.cn/v2/web/index' },
  { label: '荷塘雨课堂', url: 'https://pro.yuketang.cn/v2/web/index' },
];

type BridgePopupMessage = Extract<ExtensionMessage, { type: 'BRIDGE_GET_STATUS' | 'BRIDGE_PAIR' | 'BRIDGE_DISCONNECT' }>;

function BridgePanel() {
  const [bridge, setBridge] = useState<ExtensionBridgeStatus>();
  const [pairingCode, setPairingCode] = useState('');
  const [rePairing, setRePairing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const inFlight = useRef<{ quiet: boolean } | undefined>(undefined);

  const send = useCallback(async (message: BridgePopupMessage, quiet = false) => {
    if (inFlight.current && (quiet || !inFlight.current.quiet)) return;
    const request = { quiet };
    inFlight.current = request;
    if (!quiet) {
      setBusy(true);
      setError(undefined);
    }
    try {
      const response: ExtensionResponse | undefined = await chrome.runtime.sendMessage(message);
      if (inFlight.current !== request) return;
      if (response?.bridge) setBridge(response.bridge);
      if (!response?.ok || !response.bridge) {
        if (!quiet) setError(response?.ok === false && response.bridge && message.type === 'BRIDGE_PAIR'
          ? '配对码格式无效'
          : '状态更新失败，请重试');
        return;
      }
      if (message.type !== 'BRIDGE_GET_STATUS') {
        setRePairing(false);
        setPairingCode('');
      }
    } catch {
      if (inFlight.current === request && !quiet) setError('状态更新失败，请重试');
    } finally {
      if (inFlight.current === request) {
        inFlight.current = undefined;
        if (!quiet) setBusy(false);
      }
    }
  }, []);

  useEffect(() => {
    void send({ type: 'BRIDGE_GET_STATUS' });
  }, [send]);

  const authFailed = bridge?.lastError === 'bridge-auth-failed';
  const waiting = Boolean(bridge?.enabled && !bridge.connected && !authFailed);

  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => void send({ type: 'BRIDGE_GET_STATUS' }, true), 2000);
    return () => window.clearInterval(timer);
  }, [send, waiting]);

  const showForm = bridge && (!bridge.paired || rePairing);
  const statusText = bridge?.connected ? '已连接' : authFailed ? '配对失效' : waiting ? '等待连接' : '未配对';
  const badgeStyle = bridge?.connected ? 'connected' : authFailed ? 'error' : waiting ? 'waiting' : '';
  const tabMissing = Boolean(bridge && (bridge.activeTabs === 0 || bridge.lastError === 'yuketang-tab-not-open'));

  return (
    <section className="popup-bridge" aria-labelledby="popup-bridge-title">
      <div className="popup-bridge-row">
        <h2 id="popup-bridge-title">本机 MCP 桥接</h2>
        <button type="button" className="popup-bridge-link" onClick={() => void send({ type: 'BRIDGE_GET_STATUS' })} disabled={busy}>
          刷新
        </button>
      </div>
      {bridge && (
        <div className="popup-bridge-status" aria-live="polite">
          <div className="popup-bridge-row">
            <span className={'popup-bridge-badge ' + badgeStyle}>{statusText}</span>
            <span className="popup-bridge-meta tabular">
              {bridge.paired && `:${bridge.port}`}
              {bridge.paired && bridge.activeTabs > 0 && ' · '}
              {bridge.activeTabs > 0 && `${bridge.activeTabs} 页在线`}
            </span>
          </div>
          {authFailed ? (
            <div className="popup-bridge-error">配对码已失效，请重新配对</div>
          ) : tabMissing && bridge.paired ? (
            <div className="popup-bridge-hint">请保持一个已登录的雨课堂页面打开</div>
          ) : null}
        </div>
      )}
      {error && <div className="popup-bridge-error" role="alert">{error}</div>}
      {showForm && (
        <form className="popup-bridge-form" onSubmit={event => {
          event.preventDefault();
          void send({ type: 'BRIDGE_PAIR', pairingCode });
        }}>
          <input
            type="password"
            aria-label="配对码"
            placeholder="ykt1:..."
            autoComplete="off"
            spellCheck={false}
            maxLength={150}
            value={pairingCode}
            disabled={busy}
            onChange={event => setPairingCode(event.target.value)}
          />
          <button type="submit" className="popup-btn primary" disabled={busy || !pairingCode.trim()}>
            配对
          </button>
        </form>
      )}
      {bridge?.paired && bridge.enabled && (
        <div className="popup-bridge-actions">
          <button type="button" className="popup-bridge-link" disabled={busy} aria-expanded={rePairing} onClick={() => {
            setRePairing(!rePairing);
            setPairingCode('');
          }}>
            {rePairing ? '取消' : '重新配对'}
          </button>
          <button type="button" className="popup-bridge-link" disabled={busy} onClick={() => void send({ type: 'BRIDGE_DISCONNECT' })}>
            断开
          </button>
        </div>
      )}
    </section>
  );
}

export function PopupApp() {
  const [result, setResult] = useState<SyncResult | null>(null);
  const [overrides, setOverrides] = useState<LocalOverrides>({ completedIds: [], ignoredIds: [] });
  const [settings, setSettings] = useState<UserSettings>(DEFAULT_SETTINGS);
  const [notice, setNotice] = useState<string | null>(null);
  const [now] = useState(() => Date.now());

  useEffect(() => {
    (async () => {
      const [loadedOverrides, loadedSettings] = await Promise.all([
        ddlService.getOverrides(),
        ddlService.getSettings(),
      ]);
      setOverrides(loadedOverrides);
      setSettings(loadedSettings);

      for (const site of KNOWN_ORIGINS) {
        const cached = await ddlService.getCachedResult(new URL(site.url).origin);
        if (cached) {
          setResult(cached);
          return;
        }
      }

      if (loadedSettings.useDemoMode) {
        const demo = createDemoData(Date.now(), 'https://www.yuketang.cn');
        setResult({
          origin: 'https://www.yuketang.cn',
          source: 'demo',
          syncedAt: Date.now(),
          ...demo,
          diagnostics: {
            origin: 'https://www.yuketang.cn',
            startedAt: Date.now(),
            finishedAt: Date.now(),
            endpoints: [],
            failedCourses: 0,
          },
        });
      }
    })();
  }, []);

  const effectiveItems = useMemo<HomeworkItem[]>(() => {
    if (!result) return [];
    return ddlService.filterItemsByAge(ddlService.getEffectiveItems(result.items, overrides, now), settings, now);
  }, [result, overrides, settings, now]);

  const stats = useMemo(() => getStatsSummary(effectiveItems, now), [effectiveItems, now]);

  const topPending = useMemo(() => {
    return effectiveItems
      .filter(i => {
        const u = getUrgencyLevel(i, now);
        return u === 'critical' || u === 'warning' || u === 'normal' || u === 'tbd';
      })
      .sort(compareByDeadline)
      .slice(0, 5);
  }, [effectiveItems, now]);

  const openUrl = (url: string) => {
    if (globalThis.chrome?.runtime?.id) {
      void chrome.runtime.sendMessage({ type: 'OPEN_URL', url });
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  };

  const loadDemoPreview = () => {
    const demo = createDemoData(Date.now(), 'https://www.yuketang.cn');
    setResult({
      origin: 'https://www.yuketang.cn',
      source: 'demo',
      syncedAt: Date.now(),
      ...demo,
      diagnostics: {
        origin: 'https://www.yuketang.cn',
        startedAt: Date.now(),
        finishedAt: Date.now(),
        endpoints: [],
        failedCourses: 0,
      },
    });
    setNotice('已加载演示数据');
  };

  const handleExport = async () => {
    const target = topPending.length ? effectiveItems.filter(i => i.status === 'pending') : effectiveItems;
    const exportable = target.filter(i => i.deadline !== null);
    if (!exportable.length) {
      setNotice('当前任务均未设截止时间，可在雨课堂页内手动设置');
      return;
    }
    await ddlService.exportIcs(exportable);
    const skipped = target.length - exportable.length;
    setNotice(skipped > 0 ? `已导出 ${exportable.length} 条日历事件（跳过 ${skipped} 条未设截止任务）` : `已导出 ${exportable.length} 条日历事件 (.ics)`);
  };

  const handleCopyPrompt = async () => {
    const target = topPending.length ? effectiveItems.filter(i => i.status === 'pending') : effectiveItems;
    if (!target.length) return;
    const text = await ddlService.buildPrompt(target);
    await copyTextToClipboard(text);
    setNotice(`已复制 ${target.length} 条任务的 AI 排期 Prompt`);
  };

  return (
    <div className="popup-shell">
      <header className="popup-header">
        <div className="popup-brand">
          <div className="popup-logo">
            <CalendarIcon size={16} />
          </div>
          <div>
            <div className="popup-title">雨课堂 DDL 助手</div>
            <div className="popup-sub tabular">
              {result
                ? `${result.source === 'demo' ? '演示数据' : '最近同步'} · ${formatDateTime(result.syncedAt)}`
                : '打开任意雨课堂网页自动同步'}
            </div>
          </div>
        </div>
      </header>

      <div className="popup-stats tabular">
        <div className="popup-stat">
          <div className="popup-stat-num critical">{stats.urgent}</div>
          <div className="popup-stat-label">24h 紧急</div>
        </div>
        <div className="popup-stat">
          <div className="popup-stat-num accent">{stats.pending}</div>
          <div className="popup-stat-label">全部未交</div>
        </div>
        <div className="popup-stat">
          <div className="popup-stat-num success">{stats.submitted}</div>
          <div className="popup-stat-label">已完成</div>
        </div>
      </div>

      {notice && (
        <div className="popup-notice">
          <CheckIcon size={14} />
          <span>{notice}</span>
        </div>
      )}

      {topPending.length > 0 ? (
        <div className="popup-list">
          {topPending.map(item => {
            const urgency = getUrgencyLevel(item, now);
            return (
              <a
                key={getItemKey(item)}
                href={item.url}
                className="popup-item"
                onClick={e => {
                  e.preventDefault();
                  openUrl(item.url);
                }}
              >
                <div className="popup-item-main">
                  <div className="popup-item-course">{item.courseName}</div>
                  <div className="popup-item-title">{item.title}</div>
                  <div className="popup-item-time tabular">{formatDateTime(item.deadline)}</div>
                </div>
                <span className={`popup-pill tabular ${urgency === 'critical' ? 'critical' : urgency === 'warning' ? 'warning' : ''}`}>
                  {formatRemainingTime(item.deadline, now)}
                </span>
              </a>
            );
          })}
        </div>
      ) : (
        <div className="popup-empty">
          <div>暂无未交作业缓存</div>
          <div>打开已登录的雨课堂页面即可自动同步</div>
          <button type="button" className="popup-btn" onClick={loadDemoPreview}>
            预览演示数据
          </button>
        </div>
      )}

      <div className="popup-actions">
        <button
          type="button"
          className="popup-btn"
          disabled={effectiveItems.length === 0}
          onClick={() => void handleExport()}
        >
          <DownloadIcon size={14} /> 导出日历 .ics
        </button>
        <button
          type="button"
          className="popup-btn primary"
          disabled={effectiveItems.length === 0}
          onClick={() => void handleCopyPrompt()}
        >
          <SparklesIcon size={14} /> 复制给 AI
        </button>
      </div>

      {globalThis.chrome?.runtime?.id && <BridgePanel />}

      <div className="popup-links">
        {KNOWN_ORIGINS.map(site => (
          <button key={site.url} type="button" className="popup-link-chip" onClick={() => openUrl(site.url)}>
            {site.label} <ExternalLinkIcon size={11} />
          </button>
        ))}
      </div>
    </div>
  );
}
