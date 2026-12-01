'use strict';

/**
 * 咪咕启动侧车（Node 侧）。
 *
 * 只负责“拿到一份可用的 union-access 会话”：
 *   1. 启动 Python + Playwright；
 *   2. 用户在浏览器里登录并进入云电脑；
 *   3. 抓到 mg-union-access 的 command 7 join 帧后返回；
 *   4. 浏览器随 Python 进程退出而关闭。
 *
 * 保活本身完全由 MiguClient 的 Node WebSocket 完成，不依赖这个浏览器。
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

function resolvePython() {
  if (process.env.MIGU_PYTHON) {
    return { command: process.env.MIGU_PYTHON, args: [] };
  }
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const installRoot = path.join(process.env.LOCALAPPDATA, 'Programs', 'Python');
    try {
      const versions = fs.readdirSync(installRoot)
        .filter((name) => /^Python3\d+$/.test(name))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const version of versions) {
        const candidate = path.join(installRoot, version, 'python.exe');
        if (fs.existsSync(candidate)) return { command: candidate, args: [] };
      }
    } catch {
      // Python 可能不在用户目录
    }
  }
  return { command: process.platform === 'win32' ? 'python' : 'python3', args: [] };
}

function tail(text, limit = 1200) {
  const value = String(text || '').trim();
  return value.length > limit ? value.slice(-limit) : value;
}

class MiguLauncher {
  constructor(options = {}) {
    this.account = options.account || {};
    this.appendLog = options.appendLog || (() => {});
    this.timeoutMs = options.timeoutMs || 240 * 1000;
    this.headless = options.headless === true;
    this.display = options.display || '';
    this.noSandbox = options.noSandbox === true;
    this.scriptPath = options.scriptPath || path.join(__dirname, 'migu_launch.py');
    this.python = options.python || '';
    this.cloudUrl = options.cloudUrl || '';
    this.process = null;
    this.cancelled = false;
  }

  _log(message, level = 'info') {
    this.appendLog(
      'MIGU',
      `[${this.account.name || this.account.user || this.account.id || 'migu'}] ${message}`,
      level,
      this.account.name || '',
      'migu'
    );
  }

  cancel() {
    this.cancelled = true;
    if (this.process && this.process.exitCode === null) {
      try { this.process.kill(); } catch { /* ignore */ }
    }
    this.process = null;
  }

  /**
   * @returns {Promise<{wsUrl:string, joinFrame:Buffer, capturedAt:number, storageState:string}>}
   */
  launchSession() {
    if (this.process) {
      return Promise.reject(new Error('上一次咪咕启动浏览器尚未退出'));
    }

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'migu-launch-'));
    const storageFile = path.join(workDir, 'storage.json');
    const saveFile = path.join(workDir, 'storage-new.json');

    // 与 cloudphone 复用同一个加密字段：browserStorageState。
    const storageState = typeof this.account.browserStorageState === 'string'
      ? this.account.browserStorageState.trim()
      : '';
    if (storageState) {
      fs.writeFileSync(storageFile, storageState, 'utf8');
    }

    const runtime = resolvePython();
    const python = this.python || runtime.command;
    const args = [
      ...runtime.args,
      this.scriptPath,
      '--url', 'https://www.migufun.com/middlepc/tabPage/1006',
      '--timeout', String(Math.max(30, Math.floor(this.timeoutMs / 1000))),
      '--save-storage-state', saveFile
    ];
    if (storageState) args.push('--storage-state', storageFile);
    if (this.cloudUrl) args.push('--cloud-url', this.cloudUrl);
    if (this.headless) args.push('--headless');
    if (this.noSandbox) args.push('--no-sandbox');

    this._log('启动浏览器侧车，等待登录并进入云电脑…');

    return new Promise((resolve, reject) => {
      let settled = false;
      let stdoutBuffer = '';
      let stderrBuffer = '';
      let timer = null;
      const child = spawn(python, args, {
        cwd: path.dirname(this.scriptPath),
        stdio: ['ignore', 'pipe', 'pipe'],
        env: this.display ? { ...process.env, DISPLAY: this.display } : process.env,
        windowsHide: true
      });
      this.process = child;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        this.process = null;
        try {
          if (child.exitCode === null) child.kill();
        } catch { /* ignore */ }
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const succeed = (event) => {
        if (settled) return;
        settled = true;
        let storageStateNew = '';
        try {
          if (fs.existsSync(saveFile)) {
            storageStateNew = fs.readFileSync(saveFile, 'utf8');
          }
        } catch { /* ignore */ }
        const joinFrame = Buffer.from(String(event.joinFrame || ''), 'base64');
        cleanup();
        if (!event.wsUrl || joinFrame.length < 5) {
          reject(new Error('侧车返回的 join 帧无效'));
          return;
        }
        resolve({
          wsUrl: String(event.wsUrl),
          joinFrame,
          capturedAt: Number(event.capturedAt) || Date.now(),
          storageState: storageStateNew
        });
      };

      const handleLine = (line) => {
        const text = line.trim();
        if (!text) return;
        let event;
        try {
          event = JSON.parse(text);
        } catch {
          this._log(`侧车输出：${text}`);
          return;
        }
        if (event.event === 'login_required') {
          this._log('需要在打开的浏览器中登录咪咕账号，然后进入『我的云电脑』→ 启动/进入云电脑');
        } else if (event.event === 'browser_ready') {
          this._log(`浏览器已打开：${event.url || ''}`);
        } else if (event.event === 'union_ws') {
          this._log('已发现 mg-union-access 长链，等待 join 帧…');
        } else if (event.event === 'auto_enter') {
          this._log(`已尝试自动点击「${event.text || '进入'}」进入云电脑`);
        } else if (event.event === 'cloud_nav') {
          this._log('已导航到云电脑页面');
        } else if (event.event === 'cloud_nav_error') {
          this._log(`导航云电脑页面失败：${event.message || ''}`, 'warning');
        } else if (event.event === 'launch_ready') {
          this._log('已抓到 union-access join 帧，关闭浏览器并转入原生保活');
          succeed(event);
        } else if (event.event === 'error') {
          fail(new Error(event.message || '咪咕启动侧车失败'));
        } else if (event.event === 'storage_state_saved') {
          // 不打印内容；succeed 会读取文件
        } else if (event.event !== 'heartbeat') {
          this._log(`侧车事件：${JSON.stringify(event)}`);
        }
      };

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdoutBuffer += chunk;
        let index = stdoutBuffer.indexOf('\n');
        while (index >= 0) {
          const line = stdoutBuffer.slice(0, index);
          stdoutBuffer = stdoutBuffer.slice(index + 1);
          handleLine(line);
          index = stdoutBuffer.indexOf('\n');
        }
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        stderrBuffer += chunk;
        if (stderrBuffer.length > 8000) stderrBuffer = stderrBuffer.slice(-8000);
      });

      child.on('error', (err) => fail(new Error(`无法启动 Python/Playwright：${err.message}`)));

      child.on('exit', (code, signal) => {
        if (settled) return;
        settled = true;
        cleanup();
        const detail = tail(stderrBuffer);
        reject(new Error(`咪咕启动侧车退出（code=${code}${signal ? `, signal=${signal}` : ''}）${detail ? `：${detail}` : ''}`));
      });

      timer = setTimeout(() => {
        fail(new Error(`咪咕启动侧车超时（${Math.floor(this.timeoutMs / 1000)} 秒）：请在浏览器中登录并进入云电脑`));
      }, this.timeoutMs);

      if (this.cancelled) {
        fail(new Error('咪咕启动已取消'));
      }
    });
  }
}

module.exports = { MiguLauncher, resolvePython };
