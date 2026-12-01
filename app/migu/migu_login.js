'use strict';

/**
 * 咪咕面板内登录会话（Node 侧）。
 *
 * 后台用 Playwright 打开 union-passport 登录页；仪表盘通过命令拿二维码、
 * 提交手机密码、轮询状态。登录成功后导出 storage_state，后续查看/启动复用。
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolvePython } = require('./migu_launcher');

class MiguLoginSession {
  constructor(options = {}) {
    this.account = options.account || {};
    this.appendLog = options.appendLog || (() => {});
    this.onLoginDone = options.onLoginDone || (() => {});
    this.onExit = options.onExit || (() => {});
    this.loginUrl = options.loginUrl || '';
    this.callbackUrl = options.callbackUrl || '';
    this.timeoutMs = options.timeoutMs || 600 * 1000;
    this.headless = options.headless === true;
    this.display = options.display || '';
    this.noSandbox = options.noSandbox === true;
    this.scriptPath = options.scriptPath || path.join(__dirname, 'migu_login.py');
    this.python = options.python || '';

    this.process = null;
    this.workDir = '';
    this.saveFile = '';
    this.stopFile = '';
    this.pending = new Map();
    this.nextRequestId = 1;
    this.lastQr = null;
    this.lastWechatQr = '';
    this.lastQrStatus = null;
    this.lastPasswordStatus = '';
    this.lastSmsStatus = '';
    this.lastCaptcha = '';
    this.loggedIn = false;
    this.storageState = '';
    this.stopping = false;
    this.ready = false;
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

  _rejectPending(message) {
    for (const [, pending] of this.pending) {
      try { pending.reject(new Error(message)); } catch { /* ignore */ }
    }
    this.pending.clear();
  }

  _request(command, timeoutMs = 15000) {
    if (!this.isRunning() || !this.process.stdin) {
      return Promise.reject(new Error('登录会话未启动'));
    }
    const requestId = this.nextRequestId;
    this.nextRequestId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error('登录侧车响应超时'));
      }, timeoutMs);
      this.pending.set(requestId, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (err) => { clearTimeout(timer); reject(err); }
      });
      try {
        this.process.stdin.write(`${JSON.stringify({ ...command, requestId })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(err);
      }
    });
  }

  start() {
    if (this.process) return Promise.reject(new Error('登录会话已在运行'));
    if (!this.loginUrl || !this.callbackUrl) return Promise.reject(new Error('缺少登录地址'));

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'migu-login-'));
    this.workDir = workDir;
    this.saveFile = path.join(workDir, 'storage.json');
    this.stopFile = path.join(workDir, 'STOP');

    const runtime = resolvePython();
    const python = this.python || runtime.command;
    const args = [
      ...runtime.args,
      this.scriptPath,
      '--login-url', this.loginUrl,
      '--callback-url', this.callbackUrl,
      '--save-storage-state', this.saveFile,
      '--stop-file', this.stopFile,
      '--timeout', String(Math.max(60, Math.floor(this.timeoutMs / 1000)))
    ];
    if (this.headless) args.push('--headless');
    if (this.noSandbox) args.push('--no-sandbox');

    return new Promise((resolve, reject) => {
      let settled = false;
      let stdoutBuffer = '';
      let stderrBuffer = '';
      let timer = null;

      const child = spawn(python, args, {
        cwd: path.dirname(this.scriptPath),
        stdio: ['pipe', 'pipe', 'pipe'],
        // 有头登录使用账号独立显示（每账号一套 Xvfb/x11vnc）
        env: this.display ? { ...process.env, DISPLAY: this.display } : process.env,
        windowsHide: true
      });
      this.process = child;

      const fail = (err) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this._rejectPending(err.message);
        this.process = null;
        try { if (child.exitCode === null) child.kill(); } catch { /* ignore */ }
        reject(err);
      };

      const handleLine = (line) => {
        const text = line.trim();
        if (!text) return;
        let event;
        try {
          event = JSON.parse(text);
        } catch {
          return;
        }
        if (event.event === 'login_ready') {
          this.ready = true;
          if (!settled) {
            settled = true;
            if (timer) clearTimeout(timer);
            resolve({ success: true, url: event.url });
          }
        } else if (event.event === 'wechat_qr') {
          this.lastWechatQr = event.image || '';
          const pending = this.pending.get(event.requestId);
          if (pending) {
            this.pending.delete(event.requestId);
            pending.resolve({
              image: this.lastWechatQr,
              cached: event.cached === true,
              expiresInMs: Number(event.expiresInMs) || 0
            });
          }
        } else if (event.event === 'page_state') {
          // 只打印 host/path 与参数名（Python 侧已脱敏），用于定位登录停在哪一步。
          const pages = Array.isArray(event.pages) ? event.pages : [];
          const summary = pages
            .map((item) => `${item.host}${item.path}${item.query && item.query.length ? '?' + item.query.join('&') : ''}`)
            .filter(Boolean)
            .join(' -> ');
          if (summary) this._log(`登录页面：${summary}`);
        } else if (event.event === 'qr') {
          this.lastQr = { qrcUrl: event.qrcUrl || '', session: event.qrcSessionid || '' };
          const pending = this.pending.get(event.requestId);
          if (pending) {
            this.pending.delete(event.requestId);
            pending.resolve({ qrcUrl: this.lastQr.qrcUrl });
          }
        } else if (event.event === 'qr_status') {
          this.lastQrStatus = { status: event.status, message: event.message || '' };
          const pending = this.pending.get(event.requestId);
          if (pending) {
            this.pending.delete(event.requestId);
            pending.resolve(this.lastQrStatus);
          }
        } else if (event.event === 'qr_success') {
          this._log('扫码登录已确认');
        } else if (event.event === 'qr_expired') {
          this.lastQrStatus = { status: 4072, message: '二维码已过期' };
          const pending = this.pending.get(event.requestId);
          if (pending) {
            this.pending.delete(event.requestId);
            pending.resolve(this.lastQrStatus);
          }
        } else if (event.event === 'password_status') {
          this.lastPasswordStatus = event.message || '';
          const pending = this.pending.get(event.requestId);
          if (pending) {
            this.pending.delete(event.requestId);
            pending.resolve({ message: this.lastPasswordStatus });
          }
        } else if (event.event === 'sms_status') {
          this.lastSmsStatus = event.message || '';
          const pending = this.pending.get(event.requestId);
          if (pending) {
            this.pending.delete(event.requestId);
            pending.resolve({ message: this.lastSmsStatus });
          }
        } else if (event.event === 'captcha') {
          this.lastCaptcha = event.image || '';
        } else if (event.event === 'login_done') {
          this.loggedIn = true;
          try {
            if (fs.existsSync(this.saveFile)) {
              this.storageState = fs.readFileSync(this.saveFile, 'utf8');
            }
          } catch { /* ignore */ }
          this._log('咪咕登录成功，已保存登录态');
          try { this.onLoginDone(this.storageState); } catch { /* ignore */ }
        } else if (event.event === 'command_error') {
          const pending = this.pending.get(event.requestId);
          if (pending) {
            this.pending.delete(event.requestId);
            pending.reject(new Error(event.message || '登录命令失败'));
          }
        } else if (event.event === 'error') {
          this._log(event.message || '登录侧车错误', 'error');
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

      child.on('error', (err) => fail(new Error(`无法启动登录浏览器：${err.message}`)));

      child.on('exit', (code, signal) => {
        const wasReady = settled;
        this.ready = false;
        this.process = null;
        this._rejectPending('登录侧车已退出');
        if (!wasReady) {
          fail(new Error(`登录侧车退出（code=${code}${signal ? `, signal=${signal}` : ''}）`));
          return;
        }
        if (!this.stopping && !this.loggedIn) {
          try { this.onExit(code, signal); } catch { /* ignore */ }
        }
      });

      timer = setTimeout(() => {
        fail(new Error(`登录等待超时（${Math.floor(this.timeoutMs / 1000)} 秒）`));
      }, this.timeoutMs + 15000);
    });
  }

  startWechatQr(refresh = false) {
    return this._request({ command: 'wechat_qr', refresh: refresh === true }, 45000);
  }

  startQr() {
    return this._request({ command: 'qr_start' }, 15000);
  }

  pollQr() {
    return this._request({ command: 'qr_poll' }, 15000);
  }

  passwordLogin(phone, password, captcha = '') {
    return this._request({
      command: 'password_login',
      phone: String(phone || ''),
      password: String(password || ''),
      captcha: String(captcha || '')
    }, 20000);
  }

  sendSmsCode(phone, captcha = '') {
    return this._request({
      command: 'sms_send',
      phone: String(phone || ''),
      captcha: String(captcha || '')
    }, 30000);
  }

  smsLogin(phone, code, captcha = '') {
    return this._request({
      command: 'sms_login',
      phone: String(phone || ''),
      code: String(code || ''),
      captcha: String(captcha || '')
    }, 30000);
  }

  getStatus() {
    return {
      running: this.isRunning(),
      ready: this.ready,
      loggedIn: this.loggedIn,
      hasQr: !!this.lastQr,
      hasWechatQr: !!this.lastWechatQr,
      qrStatus: this.lastQrStatus,
      passwordStatus: this.lastPasswordStatus,
      smsStatus: this.lastSmsStatus,
      captcha: this.lastCaptcha
    };
  }

  async stop() {
    this.stopping = true;
    const child = this.process;
    if (!child) return;
    try { fs.writeFileSync(this.stopFile, 'stop', 'utf8'); } catch { /* ignore */ }
    try { child.stdin.write(`${JSON.stringify({ command: 'stop' })}\n`); } catch { /* ignore */ }
    const exited = await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve(true);
      const timer = setTimeout(() => resolve(false), 5000);
      child.once('exit', () => { clearTimeout(timer); resolve(true); });
    });
    if (!exited) {
      try { child.kill(); } catch { /* ignore */ }
    }
    this.process = null;
    this.ready = false;
    this._rejectPending('登录会话已关闭');
    if (this.workDir) {
      try { fs.rmSync(this.workDir, { recursive: true, force: true }); } catch { /* ignore */ }
      this.workDir = '';
    }
  }

  cancel() {
    this.stopping = true;
    try {
      if (this.process && this.process.exitCode === null) this.process.kill();
    } catch { /* ignore */ }
    this.process = null;
    this.ready = false;
    this._rejectPending('登录会话已关闭');
    if (this.workDir) {
      try { fs.rmSync(this.workDir, { recursive: true, force: true }); } catch { /* ignore */ }
      this.workDir = '';
    }
  }
}

module.exports = { MiguLoginSession };
