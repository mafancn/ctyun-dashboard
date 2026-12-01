'use strict';

/**
 * 每账号独立 noVNC 显示管理器。
 *
 * 背景：容器里原先只有一块 Xvfb :99 + x11vnc 5900 + websockify 6080，
 * 所有账号的有头浏览器都画在同一块屏幕上，导致不同账号打开 noVNC 看到
 * 的是同一个画面。这里按账号分配独立 display（:100、:101…）和 x11vnc
 * 端口（5901、5902…），并维护 websockify 的 token 映射：
 *
 *   <账号ID>: 127.0.0.1:<rfbPort>
 *
 * noVNC URL 带上 `token=<账号ID>` 即可连接到该账号自己的显示。
 * websockify 的 TokenFile 插件每次连接都会重读 token 文件，所以无需重启。
 */

const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');

const DEFAULT_TOKEN_FILE = process.env.NOVNC_TOKEN_FILE || '/tmp/novnc-tokens';

class VncDisplayManager {
  constructor(options = {}) {
    this.tokenFile = options.tokenFile || DEFAULT_TOKEN_FILE;
    this.baseDisplay = Number(options.baseDisplay) || 100;
    this.maxDisplays = Number(options.maxDisplays) || 100;
    this.baseRfbPort = Number(options.baseRfbPort) || 5901;
    this.spawnImpl = options.spawnImpl || spawn;
    this.fsImpl = options.fs || fs;
    this.probePort = options.probePort || ((port) => this._probeTcp(port));
    this.log = options.log || (() => {});
    this.assignments = new Map();
    this.usedDisplays = new Set();
    this.children = new Map();
    // 账号最后一次申请/续期显示的时间，供空闲回收判断。
    this.lastUsedAt = new Map();
    this.reaperTimer = null;
    this.killTimeoutMs = Number(options.killTimeoutMs) || 2000;
    // 仅用于测试时模拟 Linux；线上直接跟随运行平台。
    this.platform = options.platform || process.platform;
    this.writeChain = Promise.resolve();
  }

  setLogger(fn) {
    if (typeof fn === 'function') this.log = fn;
  }

  get(accountId) {
    return this.assignments.get(String(accountId || '')) || null;
  }

  /** 当前所有显示分配（只读快照，便于排查“显示被谁占着”）。 */
  list() {
    return Array.from(this.assignments.values()).map((item) => ({
      token: item.token,
      display: item.display,
      displayNum: item.displayNum,
      rfbPort: item.rfbPort,
      vncStarted: item.vncStarted === true,
      lastUsedAt: this.lastUsedAt.get(item.token) || 0
    }));
  }

  /**
   * 续期显示的“最近使用时间”。
   *
   * 查看器里浏览器一直在跑，但服务器不知道用户什么时候还在看，只能用
   * 心跳/接口调用作为活跃信号：只要还在用就打点，空闲回收才不会误伤。
   */
  touch(accountId) {
    const token = String(accountId || '').trim();
    if (!token || !this.assignments.has(token)) return 0;
    const now = Date.now();
    this.lastUsedAt.set(token, now);
    return now;
  }

  _lockPath(n) {
    return `/tmp/.X${n}-lock`;
  }

  _socketPath(n) {
    return `/tmp/.X11-unix/X${n}`;
  }

  _displayAlive(n) {
    try {
      const pid = parseInt(this.fsImpl.readFileSync(this._lockPath(n), 'utf8').trim(), 10);
      if (!pid) return false;
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  _spawnProcess(name, args) {
    let child = null;
    try {
      child = this.spawnImpl(name, args, { stdio: 'ignore' });
    } catch (err) {
      this.log(`[vnc] ${name} 启动失败：${err.message}`, 'warning');
      return null;
    }
    if (child && typeof child.on === 'function') {
      child.on('error', (err) => this.log(`[vnc] ${name} 启动失败：${err.message}`, 'warning'));
      child.on('exit', (code) => this.log(`[vnc] ${name} 已退出 (code=${code})`, 'warning'));
    }
    return child;
  }

  _probeTcp(port) {
    return new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port });
      const done = (ok) => {
        try { socket.destroy(); } catch { /* ignore */ }
        resolve(ok);
      };
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
      socket.setTimeout(600, () => done(false));
    });
  }

  async _waitFor(predicate, timeoutMs = 5000, intervalMs = 150) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await predicate()) return true;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    return !!(await predicate());
  }

  async _ensureXvfb(displayNum) {
    if (this.fsImpl.existsSync(this._socketPath(displayNum)) && this._displayAlive(displayNum)) return;
    // 容器重启后 /tmp 可能残留 lock/socket，先清理陈旧文件
    try {
      if (this.fsImpl.existsSync(this._lockPath(displayNum))) this.fsImpl.unlinkSync(this._lockPath(displayNum));
    } catch { /* ignore */ }
    try {
      if (this.fsImpl.existsSync(this._socketPath(displayNum))) this.fsImpl.unlinkSync(this._socketPath(displayNum));
    } catch { /* ignore */ }
    const child = this._spawnProcess('Xvfb', [
      `:${displayNum}`, '-screen', '0', '1280x800x24', '-nolisten', 'tcp'
    ]);
    if (child) this.children.set(`xvfb:${displayNum}`, child);
    const ready = await this._waitFor(() => this.fsImpl.existsSync(this._socketPath(displayNum)), 5000);
    if (!ready) throw new Error(`Xvfb :${displayNum} 启动超时`);
  }

  async _ensureX11vnc(displayNum, rfbPort) {
    const key = `x11vnc:${displayNum}`;
    const existing = this.children.get(key);
    if (existing && existing.exitCode === null) return;
    // node 重启后 children 句柄丢失，但 x11vnc 可能仍在监听；先探测端口，
    // 避免按需启动时重复拉起同一个端口的第二个 x11vnc。
    if (await this.probePort(rfbPort)) return;
    const child = this._spawnProcess('x11vnc', [
      '-display', `:${displayNum}`, '-forever', '-shared', '-quiet', '-nopw',
      '-localhost', '-rfbport', String(rfbPort)
    ]);
    if (child) this.children.set(key, child);
    const ready = await this._waitFor(() => this.probePort(rfbPort), 5000);
    if (!ready) throw new Error(`x11vnc :${displayNum} (端口 ${rfbPort}) 启动超时`);
  }

  _readTokens() {
    const map = new Map();
    try {
      const text = this.fsImpl.readFileSync(this.tokenFile, 'utf8');
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const index = trimmed.indexOf(': ');
        if (index <= 0) continue;
        map.set(trimmed.slice(0, index).trim(), trimmed.slice(index + 2).trim());
      }
    } catch { /* 文件不存在时从空映射开始 */ }
    return map;
  }

  _persistTokens(map) {
    const lines = Array.from(map.entries()).map(([key, value]) => `${key}: ${value}`);
    const tmp = `${this.tokenFile}.tmp`;
    try {
      this.fsImpl.mkdirSync(path.dirname(this.tokenFile), { recursive: true });
      this.fsImpl.writeFileSync(tmp, `${lines.join('\n')}\n`, 'utf8');
      this.fsImpl.renameSync(tmp, this.tokenFile);
    } catch (err) {
      this.log(`[vnc] 写入 token 文件失败：${err.message}`, 'warning');
    }
  }

  _writeToken(token, rfbPort) {
    this.writeChain = this.writeChain.then(async () => {
      const map = this._readTokens();
      map.set(token, `127.0.0.1:${rfbPort}`);
      this._persistTokens(map);
    });
    return this.writeChain;
  }

  _removeToken(token) {
    this.writeChain = this.writeChain.then(async () => {
      const map = this._readTokens();
      if (!map.delete(token)) return;
      this._persistTokens(map);
    });
    return this.writeChain;
  }

  /**
   * 清掉上次进程遗留的账号 token 映射，只保留 default。
   *
   * 显示分配（assignments/usedDisplays）只存在于内存，而 token 文件在容器 /tmp
   * 里会跨重启保留。若不清掉，旧账号的 token 会继续指向 5901/5902 等端口，
   * 而新进程可能已把同一个显示分给别的账号，导致两个账号看到同一块 Xvfb。
   * 只能在启动时、任何 ensure 之前调用。
   */
  resetTokenFile() {
    try {
      this.fsImpl.mkdirSync(path.dirname(this.tokenFile), { recursive: true });
      const tmp = `${this.tokenFile}.tmp`;
      this.fsImpl.writeFileSync(tmp, 'default: 127.0.0.1:5900\n', 'utf8');
      this.fsImpl.renameSync(tmp, this.tokenFile);
      return true;
    } catch (err) {
      this.log(`[vnc] 重置 token 文件失败：${err.message}`, 'warning');
      return false;
    }
  }

  _delay(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      if (timer.unref) timer.unref();
    });
  }

  _waitChildExit(child) {
    if (!child || typeof child.once !== 'function') return Promise.resolve(true);
    if (child.exitCode !== null && child.exitCode !== undefined) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve(true);
      };
      try { child.once('exit', done); } catch { done(); }
      try { child.once('error', done); } catch { /* 没有 error 事件支持时忽略 */ }
    });
  }

  /** 先 SIGTERM 让进程自己收尾（x11vnc 会关闭 VNC 端），超时才 SIGKILL。 */
  async _stopChild(key) {
    const child = this.children.get(key);
    this.children.delete(key);
    if (!child) return false;
    const exited = this._waitChildExit(child);
    try { child.kill('SIGTERM'); } catch { /* 进程可能已退出 */ }
    const done = await Promise.race([exited, this._delay(this.killTimeoutMs).then(() => false)]);
    if (!done) {
      try { child.kill('SIGKILL'); } catch { /* 进程可能已退出 */ }
      await Promise.race([exited, this._delay(500)]);
    }
    return true;
  }

  /**
   * 按命令行关键字找残留进程（仅 Linux /proc）。
   *
   * node 重启后 children 句柄全丢，上一次分配的 Xvfb/x11vnc 还在跑；
   * 释放时只能按命令行回捞，否则这些进程会一直占着显示和端口。
   */
  _findPidsByCmdline(needle) {
    if (this.platform === 'win32') return [];
    let entries = [];
    try {
      entries = this.fsImpl.readdirSync('/proc') || [];
    } catch {
      return [];
    }
    const pids = [];
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        // /proc/<pid>/cmdline 用 NUL 分隔参数，必须先换成空格才能按命令行匹配。
        const raw = String(this.fsImpl.readFileSync(`/proc/${entry}/cmdline`, 'utf8')).replace(/\0/g, ' ');
        if (!raw.includes(needle)) continue;
        const pid = Number(entry);
        if (pid && pid !== process.pid) pids.push(pid);
      } catch { /* 进程可能在扫描期间退出 */ }
    }
    return pids;
  }

  _killUntracked(needle) {
    const pids = this._findPidsByCmdline(needle);
    for (const pid of pids) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* 进程可能已退出 */ }
    }
    return pids.length;
  }

  /**
   * 释放账号独占显示：停 x11vnc → 停 Xvfb → 归还 display → 删除 token 映射。
   *
   * 只应在该账号的浏览器确实已经退出后调用；浏览器仍挂在这块显示上时释放，
   * 等价于把它正在用的 X server 抽掉。
   *
   * @returns {Promise<boolean>} 是否真的释放了一个已分配的显示
   */
  async release(accountId, { reason = '' } = {}) {
    const token = String(accountId || '').trim();
    if (!token) return false;
    const assignment = this.assignments.get(token);
    if (!assignment) return false;

    // 先从表里摘掉：即使后面 kill 卡住，后续 ensure 也不会再复用一个正在关闭的显示。
    this.assignments.delete(token);
    this.usedDisplays.delete(assignment.displayNum);
    this.lastUsedAt.delete(token);

    // x11vnc 先退，避免它继续持有 X server 连接导致 Xvfb 无法正常关闭。
    const stoppedVnc = await this._stopChild(`x11vnc:${assignment.displayNum}`);
    const stoppedXvfb = await this._stopChild(`xvfb:${assignment.displayNum}`);
    let sweptUntracked = 0;
    if (!stoppedVnc) {
      sweptUntracked += this._killUntracked(`-display :${assignment.displayNum} `);
    }
    if (!stoppedXvfb) {
      sweptUntracked += this._killUntracked(`Xvfb :${assignment.displayNum} `);
    }
    // 残留进程是直接 SIGKILL 的，留一点时间让 socket/lock 真正消失，
    // 避免紧接着的 ensure() 复用到一块正在退出的显示。
    if (sweptUntracked) await this._delay(200);
    await this._removeToken(token);

    this.log(
      `[vnc] 账号 ${token} 释放显示 ${assignment.display}（VNC 端口 ${assignment.rfbPort}，`
      + `${reason || 'released'}${sweptUntracked ? `，回收残留进程 ${sweptUntracked} 个` : ''}）`,
      'info'
    );
    return true;
  }

  /** 释放全部显示（进程退出/停用时用）。 */
  async releaseAll({ reason = '' } = {}) {
    const tokens = Array.from(this.assignments.keys());
    let released = 0;
    for (const token of tokens) {
      if (await this.release(token, { reason })) released += 1;
    }
    return released;
  }

  /**
   * 回收长时间没人用的显示。
   *
   * 有头查看结束后如果进程内没有及时调用 release（例如侧车自行退出、
   * 浏览器崩溃），显示会一直挂着。这里按 lastUsedAt 兜底回收，但必须
   * 经过 isBusy 确认账号没有正在跑的浏览器——拿不准时按“忙”处理。
   */
  async sweep({ idleMs = 600000, isBusy = null, now = Date.now() } = {}) {
    const released = [];
    for (const [token, assignment] of Array.from(this.assignments.entries())) {
      const lastUsed = this.lastUsedAt.get(token) || 0;
      if (now - lastUsed < idleMs) continue;
      let busy = false;
      if (typeof isBusy === 'function') {
        try {
          busy = isBusy(token, assignment) === true;
        } catch {
          busy = true;
        }
      }
      if (busy) continue;
      if (await this.release(token, { reason: `idle-${Math.round(idleMs / 1000)}s` })) {
        released.push(token);
      }
    }
    return released;
  }

  startReaper({ intervalMs = 120000, idleMs = 600000, isBusy = null } = {}) {
    this.stopReaper();
    const run = () => {
      this.sweep({ idleMs, isBusy }).catch((err) => {
        this.log(`[vnc] 空闲显示回收失败：${err.message}`, 'warning');
      });
    };
    this.reaperTimer = setInterval(run, Math.max(30000, intervalMs));
    if (this.reaperTimer.unref) this.reaperTimer.unref();
    return this.reaperTimer;
  }

  stopReaper() {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
  }

  _allocateDisplay() {
    let displayNum = this.baseDisplay;
    while (this.usedDisplays.has(displayNum) && displayNum < this.baseDisplay + this.maxDisplays) {
      displayNum += 1;
    }
    if (displayNum >= this.baseDisplay + this.maxDisplays) {
      throw new Error('VNC 显示资源已用尽');
    }
    const rfbPort = this.baseRfbPort + (displayNum - this.baseDisplay);
    this.usedDisplays.add(displayNum);
    return { displayNum, rfbPort };
  }

  /**
   * 只申请显示（Xvfb），**不启动 x11vnc、不写 token**。
   *
   * 有头浏览器只需要一块 X server；noVNC 真正被打开时再调 ensure() 启动
   * x11vnc。这样没有用户看画面时不会常驻一个 x11vnc 进程。
   */
  async ensureDisplay(accountId) {
    const token = String(accountId || '').trim();
    if (!token) throw new Error('缺少账号 ID');
    const existing = this.assignments.get(token);
    if (existing) {
      this.lastUsedAt.set(token, Date.now());
      return existing;
    }
    const { displayNum, rfbPort } = this._allocateDisplay();
    try {
      await this._ensureXvfb(displayNum);
    } catch (err) {
      this.usedDisplays.delete(displayNum);
      throw err;
    }
    const assignment = { display: `:${displayNum}`, displayNum, rfbPort, token, vncStarted: false };
    this.assignments.set(token, assignment);
    this.lastUsedAt.set(token, Date.now());
    this.log(`[vnc] 账号 ${token} 使用独立显示 ${assignment.display}（x11vnc 按需启动）`, 'info');
    return assignment;
  }

  /**
   * 为账号分配（或复用）独立显示，并确保 x11vnc 与 token 映射已就绪。
   * @returns {Promise<{display:string, displayNum:number, rfbPort:number, token:string, vncStarted:boolean}>}
   */
  async ensure(accountId) {
    const token = String(accountId || '').trim();
    if (!token) throw new Error('缺少账号 ID');
    const assignment = await this.ensureDisplay(token);
    await this._ensureX11vnc(assignment.displayNum, assignment.rfbPort);
    if (!assignment.vncStarted) {
      assignment.vncStarted = true;
      await this._writeToken(token, assignment.rfbPort);
    }
    this.lastUsedAt.set(token, Date.now());
    this.log(`[vnc] 账号 ${token} noVNC 已就绪（显示 ${assignment.display}，端口 ${assignment.rfbPort}）`, 'info');
    return assignment;
  }
}

const vncManager = new VncDisplayManager();

module.exports = { VncDisplayManager, vncManager, DEFAULT_TOKEN_FILE };
