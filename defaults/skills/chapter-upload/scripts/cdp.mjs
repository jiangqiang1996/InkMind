// 极简 CDP 客户端与跨平台浏览器启动辅助：只依赖 Node 内置模块（fetch / WebSocket / fs / path / os /
// child_process），覆盖本技能脚本用到的 playwright-core 子集（connectOverCDP / contexts / pages /
// newPage / cookies / page.evaluate / goto / title / content / bringToFront / waitForTimeout / close）。
// 运行时既可以跑在 InkMind 内置 Node（Electron 的 Node 语义）也可以跑在 Node 22+；
// 支持 Windows / macOS / Linux，自动查找 Edge / Chrome / Chromium 可执行文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeCdp(cdp) {
  return String(cdp || '').replace(/\/$/, '');
}

async function fetchJson(url, init = {}, timeoutMs = 10_000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`CDP HTTP ${res.status}: ${url}`);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`CDP 返回非 JSON：${url}`);
  }
}

class CdpPage {
  constructor(browser, target) {
    this.browser = browser;
    this.target = target;
    this._url = target.url || 'about:blank';
    this._socket = null;
    this._connecting = null;
    this._nextId = 1;
    this._pending = new Map();
  }

  url() {
    return this._url || 'about:blank';
  }

  async _ensureSocket() {
    if (this._socket) return this._socket;
    if (this._connecting) return this._connecting;
    const wsUrl = this.target.webSocketDebuggerUrl;
    if (!wsUrl) throw new Error('CDP 页面目标缺少 webSocketDebuggerUrl');
    this._connecting = new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const timer = setTimeout(() => {
        this._connecting = null;
        try { socket.close(); } catch { /* ignore */ }
        finish(reject, new Error('CDP WebSocket 连接超时'));
      }, 15_000);
      let socket;
      try {
        socket = new WebSocket(wsUrl);
      } catch (error) {
        this._connecting = null;
        finish(reject, error);
        return;
      }
      socket.addEventListener('open', () => {
        this._socket = socket;
        finish(resolve, socket);
      });
      socket.addEventListener('message', (event) => {
        this._handleMessage(event.data);
      });
      const fail = () => {
        if (this._socket === socket) this._socket = null;
        if (!settled) {
          this._connecting = null;
          finish(reject, new Error('无法连接 CDP WebSocket'));
        }
        this._rejectPending(new Error('CDP 连接已断开'));
      };
      socket.addEventListener('error', fail);
      socket.addEventListener('close', fail);
    });
    return this._connecting;
  }

  async _handleMessage(raw) {
    let text;
    if (typeof raw === 'string') text = raw;
    else if (raw instanceof ArrayBuffer) text = Buffer.from(raw).toString('utf8');
    else if (typeof raw?.text === 'function') text = await raw.text();
    else text = String(raw);
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message.method === 'Page.frameNavigated' && !message.params?.frame?.parentId) {
      const frameUrl = message.params?.frame?.url;
      if (frameUrl) this._url = frameUrl;
      if (this._pendingNavigation) this._pendingNavigation.navigated = true;
      return;
    }
    if (message.method === 'Page.domContentEventFired') {
      if (this._pendingNavigation) this._pendingNavigation.dom = true;
      return;
    }
    if (message.method === 'Page.loadEventFired') {
      if (this._pendingNavigation) this._pendingNavigation.load = true;
      return;
    }
    if (typeof message.id !== 'number') return;
    const pending = this._pending.get(message.id);
    if (!pending) return;
    this._pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(message.error.message || `CDP 错误 ${message.error.code}`));
    else pending.resolve(message.result ?? {});
  }

  _rejectPending(error) {
    for (const pending of this._pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this._pending.clear();
  }

  async _send(method, params = {}, timeoutMs = 60_000) {
    const socket = await this._ensureSocket();
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`CDP 调用超时：${method}`));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      try {
        socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this._pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  async evaluate(fn, arg) {
    const expression = `(${fn.toString()})(${JSON.stringify(arg)})`;
    const res = await this._send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: false,
    });
    if (res.exceptionDetails) {
      const detail = res.exceptionDetails.exception?.description
        || res.exceptionDetails.exception?.value
        || res.exceptionDetails.text
        || '页面脚本执行异常';
      throw new Error(String(detail));
    }
    return res.result?.value;
  }

  async goto(url, options = {}) {
    const timeout = Number(options.timeout) > 0 ? Number(options.timeout) : 60_000;
    try { await this._send('Page.enable', {}, 5_000); } catch { /* ignore */ }
    const waitUntil = options.waitUntil || 'load';
    const signals = { navigated: false, dom: false, load: false };
    this._pendingNavigation = signals;
    let ready = '';
    let href = url;
    let ok = false;
    try {
      const res = await this._send('Page.navigate', { url }, timeout);
      if (res.errorText) throw new Error(`页面打开失败：${res.errorText}`);
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        await sleep(100);
        const eventDone = waitUntil === 'domcontentloaded' ? signals.dom : signals.load;
        if (eventDone) { ok = true; break; }
        try {
          const state = await this._send('Runtime.evaluate', {
            expression: '({ ready: document.readyState, href: location.href })',
            returnByValue: true,
          }, 5_000);
          ready = state.result?.value?.ready || '';
          href = state.result?.value?.href || href;
          const committed = signals.navigated || (url === 'about:blank') || (href !== 'about:blank' && href !== this._url);
          const done = waitUntil === 'domcontentloaded' ? ready !== 'loading' : ready === 'complete';
          if (committed && done) { ok = true; break; }
        } catch {
          // 导航切换执行上下文时短暂失败，继续轮询
        }
      }
      if (!ok) ok = waitUntil === 'domcontentloaded' ? signals.dom : signals.load;
      if (ok) {
        try {
          const state = await this._send('Runtime.evaluate', {
            expression: '({ href: location.href })',
            returnByValue: true,
          }, 5_000);
          if (state.result?.value?.href) href = state.result.value.href;
        } catch { /* ignore */ }
      }
    } finally {
      this._pendingNavigation = null;
    }
    this._url = href || this._url || url;
    if (!ok) throw new Error(`页面加载超时：${url}`);
  }

  async bringToFront() {
    try { await this._send('Page.bringToFront', {}, 5_000); } catch { /* ignore */ }
  }

  async waitForTimeout(ms) {
    await sleep(Math.max(0, Number(ms) || 0));
  }

  async title() {
    const value = await this.evaluate(() => document.title);
    return String(value ?? '');
  }

  async content() {
    const value = await this.evaluate(() => (document.documentElement ? document.documentElement.outerHTML : ''));
    return String(value ?? '');
  }

  close() {
    if (this._socket) {
      const socket = this._socket;
      this._socket = null;
      this._connecting = null;
      try { socket.close(); } catch { /* ignore */ }
    }
    this._rejectPending(new Error('CDP 连接已关闭'));
  }
}

class CdpContext {
  constructor(browser, pages) {
    this.browser = browser;
    this._pages = pages;
  }

  pages() {
    return [...this._pages];
  }

  async newPage() {
    const target = await this.browser.createTarget('about:blank');
    const page = new CdpPage(this.browser, target);
    this._pages.push(page);
    return page;
  }

  async cookies(urlOrUrls) {
    const urls = Array.isArray(urlOrUrls) ? urlOrUrls : [urlOrUrls];
    const page = this._pages.find((item) => item.target.webSocketDebuggerUrl);
    if (!page) return [];
    try { await page._send('Network.enable', {}, 5_000); } catch { /* ignore */ }
    const res = await page._send('Network.getCookies', { urls }, 10_000);
    return Array.isArray(res.cookies) ? res.cookies : [];
  }
}

class CdpBrowser {
  constructor(base, pages) {
    this.base = base;
    this._pages = pages;
    this._context = new CdpContext(this, pages);
    this._closed = false;
  }

  contexts() {
    return [this._context];
  }

  async createTarget(url) {
    let target = null;
    try {
      target = await fetchJson(`${this.base}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' }, 15_000);
    } catch {
      try {
        target = await fetchJson(`${this.base}/json/new?${encodeURIComponent(url)}`, { method: 'GET' }, 15_000);
      } catch {
        target = null;
      }
    }
    if (!target || !target.webSocketDebuggerUrl) {
      const list = await fetchJson(`${this.base}/json/list`, {}, 10_000);
      const pages = Array.isArray(list) ? list.filter((item) => item.type === 'page') : [];
      target = (target?.id ? pages.find((item) => item.id === target.id) : null) || pages[pages.length - 1] || null;
    }
    if (!target || !target.webSocketDebuggerUrl) throw new Error('CDP 无法创建新页面');
    return {
      id: target.id || '',
      type: 'page',
      url: target.url || url || 'about:blank',
      title: target.title || '',
      webSocketDebuggerUrl: target.webSocketDebuggerUrl,
    };
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    for (const page of this._pages) page.close();
    // 仅断开 CDP 连接，不关闭用户正在使用的浏览器
  }
}

export async function cdpAlive(cdp) {
  try {
    const res = await fetch(`${normalizeCdp(cdp)}/json/version`, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

/** 按当前平台查找可用的 Chromium 内核浏览器（Edge / Chrome / Chromium / Brave） */
export function findBrowserExecutable() {
  const env = process.env;
  const home = os.homedir();
  const candidates = [];
  const add = (...items) => { for (const item of items) if (item) candidates.push(item); };
  add(env.BROWSER_PATH, env.EDGE_PATH, env.CHROME_PATH);
  if (process.platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    add(
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(local, 'Chromium', 'Application', 'chrome.exe'),
    );
    for (const dir of String(env.PATH || '').split(path.delimiter)) {
      if (!dir) continue;
      add(path.join(dir, 'msedge.exe'), path.join(dir, 'chrome.exe'), path.join(dir, 'chromium.exe'));
    }
  } else if (process.platform === 'darwin') {
    const appDirs = ['/Applications', path.join(home, 'Applications')];
    for (const dir of appDirs) {
      add(
        path.join(dir, 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'),
        path.join(dir, 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
        path.join(dir, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        path.join(dir, 'Google Chrome Canary.app', 'Contents', 'MacOS', 'Google Chrome Canary'),
        path.join(dir, 'Brave Browser.app', 'Contents', 'MacOS', 'Brave Browser'),
      );
    }
  } else {
    const names = ['microsoft-edge', 'microsoft-edge-stable', 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave-browser'];
    add(
      '/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable',
      '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium', '/usr/bin/chromium-browser',
      '/snap/bin/chromium', '/opt/google/chrome/chrome', '/usr/lib/chromium/chromium',
    );
    for (const dir of String(env.PATH || '').split(path.delimiter)) {
      if (!dir) continue;
      for (const name of names) add(path.join(dir, name));
    }
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch { /* ignore */ }
  }
  return null;
}

/** 确保发布浏览器 CDP 可用：已启动直接复用，否则按当前平台自动拉起浏览器 */
export async function ensureCdp(opts = {}) {
  const cdp = normalizeCdp(opts.cdp || 'http://127.0.0.1:9333');
  if (await cdpAlive(cdp)) return;
  const homeUrl = opts.home || 'https://fanqienovel.com/main/writer/home';
  const openScript = opts.openScript || 'scripts/open-fanqie-browser.mjs';
  if (opts.launch === false) {
    throw new Error(`连不上发布浏览器（${cdp}）。请先运行技能包内 ${openScript}，或去掉 --no-launch 让脚本自动拉起。`);
  }
  const browser = opts.browser && fs.existsSync(opts.browser) ? opts.browser : findBrowserExecutable();
  if (!browser) {
    throw new Error(`找不到可用的 Chromium 内核浏览器（Edge / Chrome / Chromium）。请安装浏览器、用 --cdp 连接已启动的浏览器、运行 ${openScript}，或设置环境变量 BROWSER_PATH 指定浏览器可执行文件路径。`);
  }
  const port = new URL(cdp).port || '9333';
  const profile = opts.profile || path.join(process.cwd(), '.cache', 'pw-profile');
  fs.mkdirSync(profile, { recursive: true });
  console.log(`[i] 浏览器未启动，正在拉起浏览器：${browser}`);
  console.log(`[i] profile：${profile}  CDP：${cdp}`);
  const args = [
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0) args.push('--no-sandbox');
  args.push(homeUrl);
  const child = spawn(browser, args, { detached: true, stdio: 'ignore' });
  child.unref();
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if (await cdpAlive(cdp)) return;
  }
  throw new Error(`浏览器已启动，但 ${cdp} 在 30 秒内没有就绪。`);
}

export const chromium = {
  async connectOverCDP(cdp, options = {}) {
    const base = normalizeCdp(cdp);
    const timeout = Number(options.timeout) > 0 ? Number(options.timeout) : 45_000;
    const started = Date.now();
    let lastError = null;
    while (Date.now() - started < timeout) {
      try {
        await fetchJson(`${base}/json/version`, {}, 5_000);
        const list = await fetchJson(`${base}/json/list`, {}, 5_000);
        const pages = (Array.isArray(list) ? list : [])
          .filter((item) => item.type === 'page' && item.webSocketDebuggerUrl)
          .map((item) => new CdpPage(null, item));
        const browser = new CdpBrowser(base, pages);
        for (const page of pages) page.browser = browser;
        return browser;
      } catch (error) {
        lastError = error;
        await sleep(500);
      }
    }
    throw new Error(`连不上发布浏览器（${base}）：${lastError?.message || 'CDP 不可达'}`);
  },
};
