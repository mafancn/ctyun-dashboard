// TeleAgent 单账号保活执行体。
//
// 三层时钟各管一段：
//   L1 管理面：instance/list → 关机/排队时 start；refresh/heartbeat 作为活跃信号
//   L2 会话面：instance/connect 换票 → 天翼云 getConnectDataByToken → CLINK 三通道常驻
// 关键约束：会话 READY 期间绝不重新 connect（新票据可能顶掉自己），只发 refresh。
'use strict';

const { EventEmitter } = require('events');
const { TeleAgentApi, isAuthError, extractConnectToken, RUNNING_STATUS, STATUS_TEXT } = require('./teleagent_api');
const { CtyunTransport } = require('./ctyun_transport');
const { ClinkSession } = require('./clink_session');

const BACKOFF_SEC = [15, 30, 60, 120, 240, 300];
const OCCUPIED_RE = /占用|正在使用|使用中|其他设备|其他地方|已被.*接管/;

class KeepAliveWorker extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.account = opts.account || {};
    this.api = opts.api || new TeleAgentApi({ token: opts.token });
    this.mode = ['session', 'pulse', 'http'].includes(opts.mode) ? opts.mode : 'session';
    this.intervalSec = Math.max(120, parseInt(opts.intervalSec, 10) || 300);
    this.kickWaitSec = Math.max(0, parseInt(opts.kickWaitSec, 10) || 1800);
    this.moveSec = Math.max(2, parseInt(opts.moveSec, 10) || 30);
    this.pulseSec = Math.max(5, parseInt(opts.pulseSec, 10) || 20);
    this.WebSocketImpl = opts.WebSocketImpl || require('ws');
    this.transportFactory = typeof opts.transportFactory === 'function'
      ? opts.transportFactory
      : (() => new CtyunTransport({ deviceCode: opts.deviceCode }));
    this.log = typeof opts.log === 'function' ? opts.log : () => {};

    this.running = false;
    this.busy = false;
    this.wakeRequested = false;
    this.timer = null;
    this.session = null;
    this.state = 'stopped';
    this.yieldUntil = 0;
    this.nextRetryAt = 0;
    this.backoffIdx = 0;
    this.pulseStopAt = 0;
    this.lastError = '';
    this.lastTickAt = 0;
    this.lastTicketAt = 0;
    this.lastReadyAt = 0;
    this.cycles = 0;
    this.heals = 0;
    this.instanceId = this.account.instanceId || '';
    this.instanceStatus = this.account.instanceStatus || 0;
    this.instances = [];
    this._tokenWarnAt = 0;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.state = 'starting';
    this.emit('change', this.status());
    this._wake(0);
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this._disposeSession();
    this.state = 'stopped';
    this.pulseStopAt = 0;
    this.emit('change', this.status());
  }

  /**
   * 观看页心跳续期：页面每 30 秒续 180 秒。
   * 页面关闭后最多 3 分钟自动恢复；pagehide 时前端还会立即触发一次 resume。
   */
  holdFor(ms, reason = 'viewer-heartbeat') {
    const until = Date.now() + Math.max(1000, Number(ms) || 0);
    this.yieldUntil = Math.max(this.yieldUntil || 0, until);
    if (this.state !== 'yield') {
      this._disposeSession();
      this.state = 'yield';
      this.log(`用户正在使用云电脑，保活暂停（${reason}）`);
      this.emit('change', this.status());
    }
    this._wake(1000);
  }

  /** 用户手动打开桌面 / 官方客户端接入时让位。 */
  yieldFor(ms, reason = 'yield') {
    const waitMs = Math.max(0, Number(ms) || 0);
    this.yieldUntil = Date.now() + waitMs;
    this.nextRetryAt = 0;
    this._disposeSession();
    this.state = 'yield';
    this.log(`让位 ${Math.round(waitMs / 1000)} 秒：${reason}`);
    this.emit('change', this.status());
    this._wake(Math.min(waitMs, 30000));
  }

  resumeNow() {
    this.yieldUntil = 0;
    this.nextRetryAt = 0;
    this.backoffIdx = 0;
    this.lastError = '';
    // 用户刚关闭云电脑页面时，平台侧会话可能还没完全释放。30 秒内若仍被
    // 认证拒绝，按“会话释放中”短退避重试，而不是直接让位 30 分钟。
    this.resumeGraceUntil = Date.now() + 30000;
    this._wake(0);
  }

  status() {
    return {
      status: this.state,
      mode: this.mode,
      instanceId: this.instanceId || null,
      instanceStatus: this.instanceStatus || null,
      instanceStatusText: STATUS_TEXT[this.instanceStatus] || null,
      intervalSec: this.intervalSec,
      kickWaitSec: this.kickWaitSec,
      moveSec: this.moveSec,
      channels: this.session ? this.session.channelState() : null,
      inputsSent: this.session ? this.session.inputsSent : 0,
      inputsAck: this.session ? this.session.inputsAck : 0,
      lastTickAt: this.lastTickAt || null,
      lastTicketAt: this.lastTicketAt || null,
      lastReadyAt: this.lastReadyAt || null,
      yieldUntil: this.yieldUntil || 0,
      nextRetryAt: this.nextRetryAt || 0,
      cycles: this.cycles,
      heals: this.heals,
      lastError: this.lastError || ''
    };
  }

  _wake(delayMs = 0) {
    if (!this.running) return;
    if (this.busy) {
      this.wakeRequested = true;
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this._loop(), Math.max(0, delayMs));
  }

  async _loop() {
    if (!this.running) return;
    if (this.busy) {
      this.wakeRequested = true;
      return;
    }
    this.timer = null;
    this.busy = true;
    try {
      await this._tick();
    } catch (e) {
      this._handleTickError(e);
    } finally {
      this.busy = false;
      if (!this.running) return;
      let delay = this.intervalSec * 1000;
      const now = Date.now();
      if (this.wakeRequested) {
        this.wakeRequested = false;
        delay = 1000;
      }
      if (this.nextRetryAt > now) delay = Math.min(delay, this.nextRetryAt - now);
      if (this.yieldUntil > now) delay = Math.min(delay, this.yieldUntil - now + 500);
      if (this.pulseStopAt > now) delay = Math.min(delay, this.pulseStopAt - now);
      this.timer = setTimeout(() => this._loop(), Math.max(1000, delay));
    }
  }

  async _tick() {
    if (!this.running) return;
    if (this.yieldUntil > Date.now()) {
      this.state = 'yield';
      return;
    }

    this._checkTokenExpiry();
    this.lastTickAt = Date.now();

    // 领取免费实例是真实动作：同一账号 10 分钟内最多尝试一次，
    // 避免平台侧 create 已受理但 list 延迟时反复下单。
    const now = Date.now();
    const mayClaim = !this._lastClaimAt || now - this._lastClaimAt > 10 * 60 * 1000;
    if (mayClaim) this._lastClaimAt = now;

    const inst = await this.api.ensureInstance({
      instanceId: this.instanceId,
      createIfMissing: mayClaim,
      waitMs: 180000
    });
    this.instanceId = inst.id;
    this.instanceStatus = inst.status;
    this.account.instanceId = inst.id;
    this.account.instanceStatus = inst.status;
    this._lastClaimAt = 0; // 已确认实例存在，下次消失时允许重新领取

    if (this.mode === 'http') {
      await this._managerSignals();
      await this.api.connectInstance(inst.id); // 换票本身即活跃信号；不建立 CLINK
      this.lastTicketAt = Date.now();
      this.state = 'online';
      this.cycles++;
      this.backoffIdx = 0;
      this.lastError = '';
      this.emit('change', this.status());
      return;
    }

    // 会话模式：先发管理面活跃信号（失败不阻断），再按需建会话
    await this._managerSignals();

    if (this.session && this.session.isReady()) {
      this.state = 'online';
      this.emit('change', this.status());
      return;
    }

    if (this.session) {
      // 会话对象存在但未 READY（握手超时/半死），清掉重建
      this._disposeSession();
    }
    await this._openSession();
  }

  async _managerSignals() {
    if (!this.instanceId) return;
    await this.api.refreshInstance(this.instanceId).catch(() => {});
    await this.api.heartbeatInstance(this.instanceId).catch(() => {});
  }

  async _openSession() {
    if (!this.running || this.yieldUntil > Date.now()) return;
    this.state = 'starting';
    this.emit('change', this.status());

    const { connectURL } = await this.api.connectInstance(this.instanceId);
    this.lastTicketAt = Date.now();
    const token = extractConnectToken(connectURL);
    if (!token) throw new Error('connectURL 中没有云电脑 token');

    const transport = this.transportFactory();
    await transport.negotiate();
    const data = await transport.getConnectDataByToken(token);
    // 换票/协商期间用户可能要求让位或停止：此时不得再建立会话（否则会在后台抢回）。 
    if (!this.running || this.yieldUntil > Date.now()) return;

    const session = new ClinkSession({
      desktopId: data.desktopId,
      desktopInfo: data.desktopInfo,
      deviceCode: transport.deviceCode,
      deviceType: '60',
      moveSec: this.moveSec,
      WebSocketImpl: this.WebSocketImpl,
      log: (msg) => this.log(msg)
    });

    session.on('ready', () => {
      this.lastReadyAt = Date.now();
      this.state = 'online';
      this.cycles++;
      this.backoffIdx = 0;
      this.lastError = '';
      // 注意：不要在这里清 resumeGraceUntil。用户关闭观看页后，旧客户端可能
      // 在我们连上之后才释放并踢线；清掉宽限会让这次“释放踢线”被误判成真人接管。
      this.log(`会话就绪：desktopId=${data.desktopId}`);
      this.emit('ready', { desktopId: data.desktopId });
      this.emit('change', this.status());
      // 脉冲模式：维持 pulseSec 后主动释放，但**不唤醒**下一轮 ——
      // 主循环按 intervalSec 的既有排程等到下一个周期再建会话。
      if (this.mode === 'pulse') {
        this._pulseTimer = setTimeout(() => {
          if (this.session !== session) return;
          this._disposeSession();
          this.state = 'online';
          this.log(`脉冲完成（${this.pulseSec}s），释放会话等待下一轮`);
          this.emit('change', this.status());
        }, this.pulseSec * 1000);
      }
    });
    session.on('kicked', (reason) => this._onKicked(reason));
    session.on('network', (reason) => this._onNetwork(reason));
    session.on('error', () => {});
    session.on('closed', () => {});

    this.session = session;
    try {
      session.connect();
    } catch (e) {
      this._disposeSession();
      throw e;
    }
    if (!this.running || this.yieldUntil > Date.now()) {
      this._disposeSession();
      return;
    }

    const ok = await waitUntil(() => session.isReady(), 30000, 500);
    if (!ok) {
      const yielded = this.state === 'yield' || this.yieldUntil > Date.now();
      this._disposeSession();
      if (yielded || !this.running) return;
      throw new Error('会话握手超时（30s 内三通道未全部 READY）');
    }
  }

  _onKicked(reason) {
    this.lastError = reason;
    this._disposeSession();

    // 刚被用户要求恢复保活：此时“被踢”多半是旧会话尚未释放，不是真人接管。
    // 10 秒后重试，避免一次关闭页面把保活重新锁死 30 分钟。
    if (this.resumeGraceUntil && Date.now() < this.resumeGraceUntil) {
      this.state = 'error';
      this.nextRetryAt = Date.now() + 10000;
      this.log(`恢复保活时会话仍被占用（${reason}），10 秒后重试`);
      this.emit('change', this.status());
      this._wake(10000);
      return;
    }

    this.state = 'yield';
    this.yieldUntil = Date.now() + this.kickWaitSec * 1000;
    this.log(`检测到会话被接管：${reason}，等待 ${this.kickWaitSec}s 后重连`);
    this.emit('kicked', { reason, waitSec: this.kickWaitSec });
    this.emit('change', this.status());
    this._wake(1000);
  }

  _onNetwork(reason) {
    this.lastError = reason;
    this._disposeSession();
    this.state = 'error';
    const idx = Math.min(this.backoffIdx, BACKOFF_SEC.length - 1);
    const delaySec = BACKOFF_SEC[idx];
    this.backoffIdx++;
    this.nextRetryAt = Date.now() + delaySec * 1000;
    this.log(`会话异常断开：${reason}，${delaySec}s 后重试（第 ${this.backoffIdx} 次）`);
    this.emit('network', { reason, delaySec });
    this.emit('change', this.status());
    this._wake(Math.min(delaySec * 1000, 30000));
  }

  _handleTickError(err) {
    this.lastError = err && err.message ? err.message : String(err);
    // 平台侧“已被占用/其他设备使用中”不是网络故障：按被接管处理，让位而不是 15 秒后
    // 反复重连把人顶下线。
    if (OCCUPIED_RE.test(this.lastError) && !isAuthError(err)) {
      this._onKicked(this.lastError);
      return;
    }
    if (isAuthError(err)) {
      this.state = 'auth_required';
      this.nextRetryAt = Date.now() + 30 * 60 * 1000;
      this.log(`凭据失效：${this.lastError}，暂停并等待更新 operationToken`);
      this.emit('auth', { error: this.lastError });
    } else {
      this.state = 'error';
      const idx = Math.min(this.backoffIdx, BACKOFF_SEC.length - 1);
      const delaySec = BACKOFF_SEC[idx];
      this.backoffIdx++;
      this.nextRetryAt = Date.now() + delaySec * 1000;
      this.log(`本轮保活失败：${this.lastError}，${delaySec}s 后重试`);
      this.emit('error', { error: this.lastError, delaySec });
    }
    this.emit('change', this.status());
    this._wake(1000);
  }

  _disposeSession() {
    if (this._pulseTimer) {
      clearTimeout(this._pulseTimer);
      this._pulseTimer = null;
    }
    if (!this.session) return;
    try { this.session.stop(); } catch (e) { /* 忽略 */ }
    this.session = null;
    this.pulseStopAt = 0;
  }

  _checkTokenExpiry() {
    const token = this.api && this.api.token;
    if (!token) return;
    const now = Date.now();
    if (now - this._tokenWarnAt < 12 * 3600 * 1000) return;
    this._tokenWarnAt = now;
    const exp = decodeJwtExp(token);
    if (!exp) return;
    const daysLeft = (exp * 1000 - now) / 86400000;
    if (daysLeft <= 7) {
      this.emit('token_expiring', { expiresAt: exp * 1000, daysLeft: Math.max(0, Math.round(daysLeft * 10) / 10) });
    }
  }
}

function decodeJwtExp(token) {
  try {
    const payload = String(token).split('.')[1];
    if (!payload) return 0;
    const json = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return Number(json.exp) || 0;
  } catch (e) {
    return 0;
  }
}

function waitUntil(fn, timeoutMs, intervalMs) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(() => {
      if (fn()) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() >= deadline) {
        clearInterval(timer);
        resolve(false);
      }
    }, intervalMs);
  });
}

module.exports = { KeepAliveWorker, decodeJwtExp, BACKOFF_SEC, RUNNING_STATUS, STATUS_TEXT };