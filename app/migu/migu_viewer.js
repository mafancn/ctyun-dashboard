'use strict';

/**
 * 咪咕实时画面侧车（Node 侧）。
 *
 * 与 MiguLauncher 的区别：抓到 union-access join 后**不关闭浏览器**，让页面继续
 * 渲染 TONGOTECH viu WebRTC 画面，用户可在本机窗口或 Docker noVNC 中查看/操作。
 *
 * 生命周期：
 *   start() -> Python 打开浏览器、自动/手动进入云电脑、抓到 join 后 resolve；
 *   stop()  -> 写 STOP 文件，Python 优雅关闭浏览器；
 *   浏览器被用户手动关闭 -> 进程退出，onExit 回调让 MiguClient 恢复原生心跳。
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolvePython } = require('./migu_launcher');

function tail(text, limit = 1200) {
  const value = String(text || '').trim();
  return value.length > limit ? value.slice(-limit) : value;
}

class MiguViewer {
  constructor(options = {}) {
    this.account = options.account || {};
    this.appendLog = options.appendLog || (() => {});
    this.onExit = options.onExit || (() => {});
    this.onGameExit = options.onGameExit || (() => {});
    this.timeoutMs = options.timeoutMs || 240 * 1000;
    this.headless = options.headless === true;
    this.display = options.display || '';
    this.noSandbox = options.noSandbox === true;
    this.scriptPath = options.scriptPath || path.join(__dirname, 'migu_launch.py');
    this.python = options.python || '';
    this.cloudUrl = options.cloudUrl || '';
    this.process = null;
    this.workDir = '';
    this.stopFile = '';
    this.ready = false;
    this.stopping = false;
    this.pending = new Map();
    this.nextRequestId = 1;
    this.lastScreenshot = null;
    // 侧车周期性模拟真人操作（鼠标/滚轮/安全键）的结果，供状态接口观察。
    this.lastActivityAt = 0;
    this.activityCount = 0;
    this.lastActivity = null;
    // 最近一次平台游戏退出事件（2007/99999/继续游戏），供状态接口和告警使用。
    this.lastGameExit = null;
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

  isRunning() {
    return !!this.process && this.process.exitCode === null;
  }

  isActive() {
    return this.ready && this.isRunning();
  }

  _rejectPending(message) {
    for (const [, pending] of this.pending) {
      try { pending.reject(new Error(message)); } catch { /* ignore */ }
    }
    this.pending.clear();
  }

  _request(command, timeoutMs = 12000) {
    if (!this.isRunning() || !this.process.stdin) {
      return Promise.reject(new Error('画面未打开'));
    }
    const requestId = this.nextRequestId;
    this.nextRequestId += 1;
    const payload = `${JSON.stringify({ ...command, requestId })}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error('画面响应超时'));
      }, timeoutMs);
      this.pending.set(requestId, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (err) => { clearTimeout(timer); reject(err); }
      });
      try {
        this.process.stdin.write(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(err);
      }
    });
  }

  requestScreenshot() {
    return this._request({ command: 'screenshot' }, 12000);
  }

  sendClick(x, y) {
    return this._request({ command: 'click', x: Number(x), y: Number(y) }, 5000);
  }

  sendSwipe(x1, y1, x2, y2, durationMs = 300) {
    return this._request({
      command: 'swipe',
      x1: Number(x1),
      y1: Number(y1),
      x2: Number(x2),
      y2: Number(y2),
      durationMs: Number(durationMs) || 300
    }, 5000);
  }

  sendText(text) {
    return this._request({ command: 'type', text: String(text || '').slice(0, 500) }, 20000);
  }

  sendKey(key) {
    return this._request({ command: 'key', key: String(key || '') }, 5000);
  }

  _cleanupDir() {
    if (!this.workDir) return;
    try { fs.rmSync(this.workDir, { recursive: true, force: true }); } catch { /* ignore */ }
    this.workDir = '';
    this.stopFile = '';
  }

  start(options = {}) {
    if (this.process) {
      return Promise.reject(new Error('画面浏览器已在运行'));
    }

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'migu-viewer-'));
    const storageFile = path.join(workDir, 'storage.json');
    const saveFile = path.join(workDir, 'storage-new.json');
    const stopFile = path.join(workDir, 'STOP');
    this.workDir = workDir;
    this.stopFile = stopFile;

    const storageState = typeof this.account.browserStorageState === 'string'
      ? this.account.browserStorageState.trim()
      : '';
    if (storageState) fs.writeFileSync(storageFile, storageState, 'utf8');

    const runtime = resolvePython();
    const python = this.python || runtime.command;
    const args = [
      ...runtime.args,
      this.scriptPath,
      '--url', 'https://www.migufun.com/middlepc/tabPage/1006',
      '--timeout', String(Math.max(30, Math.floor(this.timeoutMs / 1000))),
      '--save-storage-state', saveFile,
      '--keep-open',
      '--stop-file', stopFile
    ];
    if (storageState) args.push('--storage-state', storageFile);
    if (this.cloudUrl) args.push('--cloud-url', this.cloudUrl);
    if (this.headless) args.push('--headless');
    if (this.noSandbox) args.push('--no-sandbox');

    this._log('打开云电脑画面浏览器…');

    return new Promise((resolve, reject) => {
      let settled = false;
      let stdoutBuffer = '';
      let stderrBuffer = '';
      let timer = null;

      const child = spawn(python, args, {
        cwd: path.dirname(this.scriptPath),
        stdio: ['pipe', 'pipe', 'pipe'],
        // 有头查看器使用账号独立显示
        env: {
          ...process.env,
          // 「继续游戏」只在自动恢复（无人值守）时才允许自动点击：
          // 手动打开查看器时由用户自己决定，避免把正在用的会话顶掉并重启桌面。
          MIGU_AUTO_CONTINUE: options.autoContinue === true ? '1' : '0',
          ...(this.display ? { DISPLAY: this.display } : {})
        },
        windowsHide: true
      });
      this.process = child;

      const fail = (err) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        try { if (child.exitCode === null) child.kill(); } catch { /* ignore */ }
        this.process = null;
        this.ready = false;
        this._rejectPending(err.message);
        this._cleanupDir();
        reject(err);
      };

      const succeed = (event) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        let storageStateNew = '';
        try {
          if (fs.existsSync(saveFile)) storageStateNew = fs.readFileSync(saveFile, 'utf8');
        } catch { /* ignore */ }
        const joinFrame = Buffer.from(String(event.joinFrame || ''), 'base64');
        if (!event.wsUrl || joinFrame.length < 5) {
          fail(new Error('画面侧车返回的 join 帧无效'));
          return;
        }
        this.ready = true;
        this._log('画面已就绪，浏览器保持打开');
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
          this._log(`画面侧车输出：${text}`);
          return;
        }
        if (event.event === 'login_required') {
          this._log('画面窗口等待登录：请完成短信登录并进入云电脑');
        } else if (event.event === 'auto_enter') {
          this._log(`已尝试自动点击「${event.text || '进入'}」`);
        } else if (event.event === 'cloud_nav') {
          this._log('已导航到云电脑页面');
        } else if (event.event === 'cloud_nav_error') {
          this._log(`导航云电脑页面失败：${event.message || ''}`, 'warning');
        } else if (event.event === 'screenshot') {
          this.lastScreenshot = {
            data: event.data,
            width: event.width,
            height: event.height,
            at: Date.now()
          };
          const pending = this.pending.get(event.requestId);
          if (pending) {
            this.pending.delete(event.requestId);
            pending.resolve(this.lastScreenshot);
          }
        } else if (event.event === 'ack') {
          const pending = this.pending.get(event.requestId);
          if (pending) {
            this.pending.delete(event.requestId);
            pending.resolve({ success: true });
          }
        } else if (event.event === 'command_error') {
          const pending = this.pending.get(event.requestId);
          if (pending) {
            this.pending.delete(event.requestId);
            pending.reject(new Error(event.message || '画面命令失败'));
          }
        } else if (event.event === 'activity' || event.event === 'anti_idle') {
          // 侧车在同一个云电脑会话里模拟真人操作，不会触发重进/刷新。
          this.lastActivityAt = Date.now();
          this.activityCount += 1;
          this.lastActivity = {
            ok: event.ok !== false,
            moves: Number(event.moves) || 0,
            wheel: event.wheel === true,
            clicked: event.clicked === true,
            key: typeof event.key === 'string' ? event.key : '',
            durationMs: Number(event.durationMs) || 0,
            at: this.lastActivityAt
          };
          if (event.ok === false) {
            this._log(`模拟用户操作失败：${event.message || '未知原因'}`, 'warning');
          } else {
            const parts = [`鼠标移动 ${this.lastActivity.moves} 次`];
            if (this.lastActivity.wheel) parts.push('滚轮');
            if (this.lastActivity.clicked) parts.push('点击');
            if (this.lastActivity.key) parts.push(`按键 ${this.lastActivity.key}`);
            this._log(`已模拟用户操作（${parts.join('，')}）`);
          }
        } else if (event.event === 'game_exit') {
          // 平台提示游戏退出/开小差/温馨提示。保数据策略下不自动点「重启」，
          // 只把事件上报给 MiguClient 告警，避免静默重置云电脑桌面。
          const info = {
            code: typeof event.code === 'string' ? event.code : String(event.code || ''),
            action: typeof event.action === 'string' ? event.action : '',
            clickedRestart: event.clickedRestart === true,
            tail: typeof event.tail === 'string' ? event.tail.slice(-200) : '',
            at: Date.now()
          };
          this.lastGameExit = info;
          if (info.clickedRestart) {
            this._log(`平台提示「${info.action || '游戏退出'}」（错误码 ${info.code || '-'}），已按策略自动处理`, 'warning');
          } else {
            this._log(`平台游戏已退出（错误码 ${info.code || '-'}）；保数据策略未自动重启，等待人工处理`, 'error');
            try { this.onGameExit(info); } catch { /* 告警失败不影响画面 */ }
          }
        } else if (event.event === 'launch_ready') {
          succeed(event);
        } else if (event.event === 'viewer_ready') {
          this._log('画面窗口已进入云电脑，保持打开');
        } else if (event.event === 'error') {
          fail(new Error(event.message || '画面侧车失败'));
        } else if (event.event === 'browser_ready') {
          this._log(`画面浏览器已打开：${event.url || ''}`);
        }
      };

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdoutBuffer += chunk;
        let index = stdoutBuffer.indexOf('\n');
        while (index >= 0) {
          handleLine(stdoutBuffer.slice(0, index));
          stdoutBuffer = stdoutBuffer.slice(index + 1);
          index = stdoutBuffer.indexOf('\n');
        }
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        stderrBuffer += chunk;
        if (stderrBuffer.length > 8000) stderrBuffer = stderrBuffer.slice(-8000);
      });

      child.on('error', (err) => fail(new Error(`无法启动画面浏览器：${err.message}`)));

      child.on('exit', (code, signal) => {
        if (!settled) {
          fail(new Error(`画面侧车退出（code=${code}${signal ? `, signal=${signal}` : ''}）${tail(stderrBuffer) ? `：${tail(stderrBuffer)}` : ''}`));
          return;
        }
        this.ready = false;
        this.process = null;
        this._rejectPending('画面侧车已退出');
        this._cleanupDir();
        if (!this.stopping) {
          this._log('画面窗口已关闭，恢复原生心跳', 'info');
          try { this.onExit(code, signal); } catch { /* ignore */ }
        }
      });

      timer = setTimeout(() => {
        fail(new Error(`等待登录/进入云电脑超时（${Math.floor(this.timeoutMs / 1000)} 秒）`));
      }, this.timeoutMs);
    });
  }

  async stop() {
    this.stopping = true;
    const child = this.process;
    if (!child) {
      this.ready = false;
      this._cleanupDir();
      return;
    }
    try {
      fs.writeFileSync(this.stopFile, 'stop', 'utf8');
    } catch { /* ignore */ }
    try {
      if (child.stdin) child.stdin.write(`${JSON.stringify({ command: 'stop' })}\n`);
    } catch { /* ignore */ }

    const exited = await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve(true);
      const timer = setTimeout(() => resolve(false), 5000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });

    if (!exited) {
      try { child.kill(); } catch { /* ignore */ }
    }
    this.process = null;
    this.ready = false;
    this._rejectPending('画面已关闭');
    this._cleanupDir();
  }

  cancel() {
    this.stopping = true;
    try {
      if (this.process && this.process.exitCode === null) this.process.kill();
    } catch { /* ignore */ }
    this.process = null;
    this.ready = false;
    this._rejectPending('画面已关闭');
    this._cleanupDir();
  }
}

module.exports = { MiguViewer };
