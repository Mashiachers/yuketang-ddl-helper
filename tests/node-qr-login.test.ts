import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractSessionCookie, isValidWeixinQrUrl, runQrLogin, type QrLoginSocket } from '../src/node/qrLogin';
import { clearSession, loadSession, saveSession } from '../src/node/sessionStore';

class FakeQrSocket implements QrLoginSocket {
  readonly sent: string[] = [];
  closed = false;
  private readonly listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();

  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
  }

  emit(type: string, data?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data });
    }
  }
}

describe('local QR session store & WeChat QR login', () => {
  const dirs: string[] = [];

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'ykt-qr-test-'));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('saves, loads (with origin matching), and clears local sessions safely', async () => {
    const stateDir = await tempDir();
    await saveSession(stateDir, 'default', 'https://changjiang.yuketang.cn', 'sessionid=abc123; csrftoken=xyz');

    const loaded = await loadSession(stateDir, 'default', 'https://changjiang.yuketang.cn');
    expect(loaded?.origin).toBe('https://changjiang.yuketang.cn');
    expect(loaded?.cookie).toBe('sessionid=abc123; csrftoken=xyz');

    // Origin mismatch must not leak session across Yuketang branches
    expect(await loadSession(stateDir, 'default', 'https://www.yuketang.cn')).toBeUndefined();

    expect(await clearSession(stateDir, 'default')).toBe(true);
    expect(await loadSession(stateDir, 'default')).toBeUndefined();
    expect(await clearSession(stateDir, 'default')).toBe(false);
  });

  it('validates WeChat QR URLs and extracts clean sessionid/csrftoken cookies', () => {
    expect(isValidWeixinQrUrl('https://mp.weixin.qq.com/cgi-bin/showqrcode?ticket=gQFO8TwAA')).toBe(true);
    expect(isValidWeixinQrUrl('https://evil.example.com/cgi-bin/showqrcode?ticket=abc')).toBe(false);
    expect(isValidWeixinQrUrl('http://mp.weixin.qq.com/cgi-bin/showqrcode?ticket=abc')).toBe(false);

    const cookie = extractSessionCookie([
      'sessionid=sess_999; Path=/; HttpOnly; Secure',
      'csrftoken=csrf_111; Path=/',
      'tracking=ignore_me; Path=/',
    ]);
    expect(cookie).toBe('sessionid=sess_999; csrftoken=csrf_111');
    expect(() => extractSessionCookie(['csrftoken=only_csrf; Path=/'])).toThrow();
  });

  it('completes WebSocket QR handshake, exchanges /pc/web_login cookie, and persists session', async () => {
    const stateDir = await tempDir();
    const socket = new FakeQrSocket();
    const outputs: string[] = [];

    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: {
          'set-cookie': 'sessionid=live_sess_42; Path=/; HttpOnly',
        },
      }),
    );

    const loginPromise = runQrLogin({
      origin: 'https://changjiang.yuketang.cn',
      stateDir,
      profile: 'student',
      openBrowser: false,
      stdout: text => outputs.push(text),
      createWebSocket: url => {
        expect(url).toBe('wss://changjiang.yuketang.cn/wsapp/');
        return socket;
      },
      fetchImpl,
    });

    socket.emit('open');
    expect(JSON.parse(socket.sent[0])).toEqual({
      op: 'requestlogin',
      role: 'web',
      version: 1.4,
      type: 'qrcode',
      from: 'web',
    });

    socket.emit('message', JSON.stringify({
      op: 'requestlogin',
      ticket: 'https://mp.weixin.qq.com/cgi-bin/showqrcode?ticket=gQTEST123',
      expire_seconds: 60,
    }));
    socket.emit('message', JSON.stringify({
      op: 'loginsuccess',
      UserID: 123456,
      Auth: 'auth_ticket_xyz',
    }));

    const result = await loginPromise;
    expect(result.origin).toBe('https://changjiang.yuketang.cn');
    expect(result.platformLabel).toBe('长江雨课堂');
    expect(socket.closed).toBe(true);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://changjiang.yuketang.cn/pc/web_login',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ UserID: 123456, Auth: 'auth_ticket_xyz' }),
      }),
    );

    const saved = await loadSession(stateDir, 'student', 'https://changjiang.yuketang.cn');
    expect(saved?.cookie).toBe('sessionid=live_sess_42');
    // Never print raw session cookie to stdout
    expect(outputs.join('')).not.toContain('live_sess_42');
  });

  it('rejects untrusted non-WeChat QR ticket URLs', async () => {
    const stateDir = await tempDir();
    const socket = new FakeQrSocket();

    const loginPromise = runQrLogin({
      origin: 'https://changjiang.yuketang.cn',
      stateDir,
      openBrowser: false,
      stdout: () => {},
      createWebSocket: () => socket,
    });

    socket.emit('open');
    socket.emit('message', JSON.stringify({
      op: 'requestlogin',
      ticket: 'https://attacker.example.com/phish.png',
    }));

    await expect(loginPromise).rejects.toThrow('invalid-response');
    expect(socket.closed).toBe(true);
  });
});
