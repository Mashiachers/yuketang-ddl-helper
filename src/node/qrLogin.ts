import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { detectPlatform, parseSafeHttpsUrl } from '../core/platform/detector';
import { saveSession } from './sessionStore';

export interface QrLoginSocket {
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
  send(data: string): void;
  close(): void;
}

export interface QrLoginOptions {
  origin?: string;
  stateDir: string;
  profile?: string;
  openBrowser?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  stdout?: (text: string) => void;
  createWebSocket?: (url: string) => QrLoginSocket;
  fetchImpl?: typeof fetch;
  openUrl?: (url: string) => void;
}

export interface QrLoginResult {
  origin: string;
  platformLabel: string;
  savedAt: string;
}

const WEIXIN_QR_PREFIX = 'https://mp.weixin.qq.com/cgi-bin/showqrcode?ticket=';

export function isValidWeixinQrUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith(WEIXIN_QR_PREFIX)) return false;
  const parsed = parseSafeHttpsUrl(value);
  return Boolean(parsed && parsed.origin === 'https://mp.weixin.qq.com' && parsed.pathname === '/cgi-bin/showqrcode' && parsed.searchParams.get('ticket'));
}

export function extractSessionCookie(setCookieHeaders: readonly string[]): string {
  const pairs = new Map<string, string>();
  for (const header of setCookieHeaders) {
    const first = header.split(';', 1)[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (!name || !value || /[\x00-\x1f\x7f;]/.test(name) || /[\x00-\x1f\x7f;]/.test(value)) continue;
    if (/^(?:sessionid|csrftoken|uv_id|university_id)$/i.test(name)) {
      pairs.set(name, value);
    }
  }
  if (!pairs.has('sessionid')) {
    throw new Error('Login did not return a valid sessionid cookie');
  }
  return [...pairs.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function defaultOpenUrl(url: string): void {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' });
      child.unref();
    } else if (process.platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    } else {
      const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    }
  } catch {
    // Best-effort browser launch; URL is always printed to stdout.
  }
}

function renderQrPage(platformLabel: string, qrUrl: string, expireSeconds: number): string {
  const safeLabel = platformLabel.replace(/[<>&"']/g, '');
  const safeQr = qrUrl.replace(/[<>"']/g, '');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>雨课堂扫码登录 · Yuketang MCP</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    background: #faf9f5; color: #141413;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    body { background: #141413; color: #faf9f5; }
    .card { background: #1a1918; border-color: #30302e; }
    .sub, .meta { color: #b0aea5; }
    .qr-box { background: #ffffff; border-color: #30302e; }
  }
  .card {
    width: min(360px, 92vw); padding: 28px 24px; border-radius: 12px;
    background: #ffffff; border: 1px solid #dedcd1; text-align: center;
  }
  h1 { margin: 0 0 6px; font-family: Georgia, "Noto Serif SC", serif; font-size: 20px; font-weight: 500; }
  .sub { margin: 0 0 18px; font-size: 13px; color: #5e5d59; }
  .qr-box {
    width: 224px; height: 224px; margin: 0 auto 16px; padding: 10px;
    border-radius: 10px; border: 1px solid #e8e6dc; background: #ffffff;
    display: flex; align-items: center; justify-content: center;
  }
  .qr-box img { width: 204px; height: 204px; display: block; border-radius: 4px; }
  .status { font-size: 13px; font-weight: 500; margin-bottom: 6px; }
  .status.ok { color: #2f6f5b; }
  .status.err { color: #bf4d43; }
  .meta { font-size: 11.5px; color: #73726c; }
</style>
</head>
<body>
  <main class="card">
    <h1>${safeLabel} · 微信扫码登录</h1>
    <p class="sub">登录凭据仅加密保存在本机 <code>0600</code> 文件，绝不上传至任何第三方。</p>
    <div class="qr-box"><img src="${safeQr}" alt="雨课堂微信登录二维码" /></div>
    <div id="status" class="status">请使用微信扫描二维码（约 ${expireSeconds} 秒有效）</div>
    <div class="meta">Yuketang MCP Connector · 纯本地只读会话</div>
  </main>
  <script>
    const el = document.getElementById('status');
    async function poll() {
      try {
        const res = await fetch('/status');
        const data = await res.json();
        if (data.state === 'done') {
          el.className = 'status ok';
          el.textContent = '登录成功！已安全保存到本机，可关闭此页面。';
          return;
        }
        if (data.state === 'error') {
          el.className = 'status err';
          el.textContent = data.message || '登录已取消或超时，请重新运行命令。';
          return;
        }
      } catch {
        return;
      }
      setTimeout(poll, 1000);
    }
    setTimeout(poll, 1000);
  </script>
</body>
</html>`;
}

export async function runQrLogin(options: QrLoginOptions): Promise<QrLoginResult> {
  const originInput = options.origin ?? 'https://changjiang.yuketang.cn';
  const parsedOrigin = parseSafeHttpsUrl(originInput);
  const platform = parsedOrigin ? detectPlatform(parsedOrigin.origin) : null;
  if (!parsedOrigin || !platform || parsedOrigin.origin !== platform.origin) {
    throw new Error('Expected a Yuketang HTTPS origin');
  }

  const profile = options.profile ?? 'default';
  const stdout = options.stdout ?? (text => { process.stdout.write(text); });
  const createSocket = options.createWebSocket ?? (url => new WebSocket(url) as unknown as QrLoginSocket);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const openUrl = options.openUrl ?? defaultOpenUrl;
  const openBrowser = options.openBrowser ?? true;
  const timeoutMs = options.timeoutMs ?? 120_000;

  let pageState: { state: 'waiting' | 'done' | 'error'; message?: string } = { state: 'waiting' };
  let qrUrl = '';
  let expireSeconds = 60;
  let httpServer: ReturnType<typeof createServer> | undefined;

  async function startLocalQrPage(): Promise<string> {
    httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === '/status') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(pageState));
        return;
      }
      if (req.url === '/' || req.url?.startsWith('/?')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(renderQrPage(platform!.label, qrUrl, expireSeconds));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve, reject) => {
      httpServer!.once('error', reject);
      httpServer!.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = httpServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Unable to start local QR login page');
    return `http://127.0.0.1:${addr.port}/`;
  }

  const wsUrl = `wss://${parsedOrigin.hostname}/wsapp/`;
  const ws = createSocket(wsUrl);

  try {
    const credentials = await new Promise<{ userId: number; auth: string }>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error, value?: { userId: number; auth: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve(value!);
      };

      const onAbort = () => finish(new Error('cancelled'));
      options.signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => finish(new Error('timeout')), timeoutMs);

      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ op: 'requestlogin', role: 'web', version: 1.4, type: 'qrcode', from: 'web' }));
      });

      ws.addEventListener('message', event => {
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(String(event.data ?? '')) as Record<string, unknown>;
        } catch {
          return;
        }

        if (data.op === 'requestlogin' && !qrUrl) {
          if (!isValidWeixinQrUrl(data.ticket)) {
            finish(new Error('invalid-response'));
            return;
          }
          qrUrl = data.ticket;
          if (typeof data.expire_seconds === 'number' && data.expire_seconds > 0) {
            expireSeconds = Math.round(data.expire_seconds);
          }
          if (openBrowser) {
            void startLocalQrPage().then(localUrl => {
              stdout(`请在浏览器打开以下本机页面并用微信扫码登录（${platform.label}）：\n${localUrl}\n`);
              openUrl(localUrl);
            }).catch(() => {
              stdout(`请打开以下微信二维码链接扫码登录（${platform.label}）：\n${qrUrl}\n`);
            });
          } else {
            stdout(`QR_URL: ${qrUrl}\n`);
          }
          return;
        }

        if (data.op === 'loginsuccess') {
          const userId = typeof data.UserID === 'number' ? data.UserID : Number(data.UserID);
          const auth = typeof data.Auth === 'string' ? data.Auth : '';
          if (!Number.isSafeInteger(userId) || userId <= 0 || !auth) {
            finish(new Error('invalid-response'));
            return;
          }
          finish(undefined, { userId, auth });
        }
      });

      ws.addEventListener('error', () => finish(new Error('network-error')));
      ws.addEventListener('close', () => {
        if (!settled) finish(new Error('network-error'));
      });
    });

    const loginResponse = await fetchImpl(`${platform.origin}/pc/web_login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ UserID: credentials.userId, Auth: credentials.auth }),
      redirect: 'manual',
      signal: options.signal,
    });
    if (!loginResponse.ok) {
      throw new Error('unauthorized');
    }

    const rawSetCookies = typeof loginResponse.headers.getSetCookie === 'function'
      ? loginResponse.headers.getSetCookie()
      : (loginResponse.headers.get('set-cookie') ? [loginResponse.headers.get('set-cookie')!] : []);
    const cookie = extractSessionCookie(rawSetCookies);
    const saved = await saveSession(options.stateDir, profile, platform.origin, cookie);

    pageState = { state: 'done' };
    stdout(`登录成功！已将 ${platform.label} 会话安全保存至本机（profile: ${profile}，权限 0600）。\n`);
    // Give the browser status poller a brief moment to render the success state before closing.
    if (httpServer) await new Promise(resolve => setTimeout(resolve, 1200));

    return { origin: saved.origin, platformLabel: platform.label, savedAt: saved.savedAt };
  } catch (error) {
    pageState = { state: 'error', message: error instanceof Error ? error.message : '登录失败' };
    throw error;
  } finally {
    try { ws.close(); } catch { /* ignore */ }
    if (httpServer) {
      await new Promise<void>(resolve => httpServer!.close(() => resolve()));
    }
  }
}
