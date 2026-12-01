'use strict';

/**
 * 咪咕快游云电脑客户端（原生保活）。
 *
 * 启动：浏览器侧车（Playwright）登录并进入云电脑，抓取 mg-union-access 的 join 帧；
 * 保活：Node 直连 mg-union-access，发送 join + 5 秒 command 5 心跳；
 * 浏览器：只在启动/重新登录时出现，平时完全退出。
 *
 * 与 cloudphone 的边界：
 *   - 不把浏览器放进保活循环；
 *   - 会话（wsUrl + join 帧）加密落盘，进程重启后可静默恢复；
 *   - 重连退避、心跳超时、join 超时都在 Node 侧处理。
 */

const WebSocket = require('ws');
const protocol = require('./migu_protocol');
const constants = require('./migu_constants');
const { MiguLauncher } = require('./migu_launcher');
const { MiguViewer } = require('./migu_viewer');
const { MiguNativeControl } = require('./migu_native_control');
const { MiguLoginSession } = require('./migu_login');
const { vncManager } = require('../vnc_manager');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 Edg/156.0.0.0';

function toBufferPayload(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Array.isArray(data)) return Buffer.concat(data.map((item) => Buffer.from(item)));
  return Buffer.from(String(data || ''), 'utf8');
}

function decodeSession(raw) {
  if (!raw) return null;
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object') return null;
  const wsUrl = String(value.wsUrl || '');
  const joinFrame = String(value.joinFrame || '');
  if (!wsUrl || !joinFrame) return null;
  let frame;
  try {
    frame = Buffer.from(joinFrame, 'base64');
  } catch {
    return null;
  }
  if (frame.length < 5 || protocol.frameCommand(frame) !== constants.CMD.JOIN_REQ) return null;
  return {
    wsUrl,
    joinFrame: frame,
    capturedAt: Number(value.capturedAt) || 0,
    storageState: typeof value.storageState === 'string' ? value.storageState : ''
  };
}

class MiguClient {
  constructor(account, options = {}) {
    this.account = account;
    this.appendLog = options.appendLog || (() => {});
    this.saveConfig = options.saveConfig || (() => {});
    this.sendNotification = options.sendNotification || (() => {});
    this.onStatusChange = options.onStatusChange || (() => {});
    this.config = { ...constants.getRuntimeConfig(), ...(options.config || {}) };

    this.launcher = options.launcher || new MiguLauncher({
      account,
      appendLog: this.appendLog,
      timeoutMs: this.config.launchTimeoutMs,
      headless: this.config.headless,
      noSandbox: this.config.noSandbox,
      python: this.config.python,
      cloudUrl: this.config.cloudUrl,
      scriptPath: this.config.launcherScript
    });

    this.session = decodeSession(account.miguSession);
    // 原生控制通道：viewer 不打开时也持续产生真实输入，平台才不会按 inactive 回收会话。
    this.lastAutoRelaunchAt = 0;
    this.autoRelaunchTimer = null;
    this.autoRelaunchCount = 0;
    this.nativeControl = new MiguNativeControl({
      accountId: account.id,
      appendLog: this.appendLog,
      inputIntervalMs: this.config.nativeInputIntervalMs,
      retryDelayMs: this.config.nativeRetryDelayMs,
      onFailure: (count, reason) => this._onNativeControlFailure(count, reason)
    });
    this.ws = null;
    this.state = 'idle';
    this.started = false;
    this.stopping = false;
    this.launchPromise = null;
    this.viewer = null;
    this.viewerActive = false;
    this.viewerStartedAt = 0;
    this.viewerStopping = false;
    this.viewerStarting = false;
    this.loginSession = null;
    this.loginStarting = false;
    // 每账号独立 noVNC 显示（有头登录/查看器时分配，headless 时为空）
    this.loginDisplay = '';
    this.viewerDisplay = '';
    this.renewTimer = null;
    this.initialRenewTimer = null;
    // 会话到期时间只用于续期调度与展示；是否存活以服务端 command 8/38/4000 为准。
    this.sessionExpiresAt = 0;
    this.replacingNative = false;
    this.viewerLost = false;
    this.userStoppedSession = false;
    // 最近一次平台游戏退出（保数据策略下未自动重启，需要人工处理）。
    this.lastViewerGameExit = null;
    // 兼容 server.js 的通用账号视图（status / cycleCountdown 等）。
    this.metrics = {
      status: 'offline',
      sessionState: 'idle',
      sessionMessage: '尚未启动',
      lastUpdate: Date.now()
    };

    this.joinTimer = null;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.watchdogTimer = null;

    this.heartbeatMs = this.config.heartbeatMs;
    this.heartbeatCount = 0;
    this.heartbeatOkCount = 0;
    this.lastHeartbeatAt = 0;
    this.lastHeartbeatOkAt = 0;
    this.lastIntervalMs = this.config.heartbeatMs;
    this.ttlHintMs = 0;
    this.sessionInfo = null;
    this.lastError = '';
    this.reconnectAttempts = 0;
    this.totalReconnects = 0;
    this.joinedAt = 0;
    this.token = '';

    if (this.session) {
      this.token = protocol.parseJoinFrame(this.session.joinFrame)?.token || '';
    }
  }

  _accountLabel() {
    return this.account.name || this.account.user || this.account.id || 'migu';
  }

  _log(message, level = 'info') {
    this.appendLog(
      'MIGU',
      `[${this._accountLabel()}] ${message}`,
      level,
      this.account.name || '',
      'migu'
    );
  }

  _notify(title, content) {
    try {
      this.sendNotification(this.account, title, content);
    } catch {
      // 通知失败不影响保活
    }
  }

  get workerRunning() {
    return this.started && !this.stopping && this.state !== 'stopped';
  }

  get wsAlive() {
    return this.state === 'active' && !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  _setState(state, message = '') {
    const changed = this.state !== state;
    this.state = state;
    this.metrics.status = (state === 'active' || state === 'viewer_active')
      ? 'online'
      : (state === 'error' ? 'error' : 'offline');
    this.metrics.sessionState = state;
    if (message) this.metrics.sessionMessage = message;
    this.metrics.lastUpdate = Date.now();
    if (changed) {
      if (message) this._log(message, state === 'error' ? 'error' : 'info');
      try {
        this.onStatusChange(this.getStatus());
      } catch {
        // 状态回调失败不影响主流程
      }
    }
  }

  _clearTimers() {
    if (this.joinTimer) clearTimeout(this.joinTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    if (this.renewTimer) clearInterval(this.renewTimer);
    if (this.initialRenewTimer) clearTimeout(this.initialRenewTimer);
    this.joinTimer = null;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.watchdogTimer = null;
    this.renewTimer = null;
    this.initialRenewTimer = null;
  }

  _sessionUsable() {
    if (!this.session) return false;
    if (!this.session.wsUrl || this.session.joinFrame.length < 5) return false;
    // 本地不做 TTL 判死。会话是否还活着由服务端决定（command 8 / 38 / 4000）。
    // 旧实现按 capturedAt + 60 分钟判死，会让长跑中的会话在面板重启后被误判
    // 为已失效，进而拒绝用原 join 帧重连，最终被平台回收并清空桌面。
    return true;
  }

  _persistSession() {
    if (!this.session) {
      delete this.account.miguSession;
      this.saveConfig();
      return;
    }
    this.account.miguSession = {
      wsUrl: this.session.wsUrl,
      joinFrame: this.session.joinFrame.toString('base64'),
      capturedAt: this.session.capturedAt,
      flowId: protocol.tokenInfo(this.token).flowId || ''
    };
    this.saveConfig();
  }

  async _ensureSession(interactive) {
    if (this._sessionUsable()) return this.session;
    if (this.launchPromise) return this.launchPromise;

    if (!interactive) {
      // 双链常驻安全阀：没有可复用的会话时，绝不自动拉起新浏览器/新会话，
      // 避免把正在挂机的云电脑现场清空。必须由用户显式重新登录。
      throw new Error('已保存的会话已失效；为避免清空云电脑数据，未自动重开，请手动重新登录或恢复画面');
    }
    if (!this.account.browserStorageState) {
      throw new Error('尚未登录：请在面板中重新登录咪咕账号（需要浏览器完成一次登录）');
    }

    this._setState('launching', '启动浏览器获取云电脑会话…');
    this.launchPromise = this.launcher.launchSession()
      .then((result) => {
        if (this.stopping) throw new Error('客户端已停止');
        this.session = {
          wsUrl: result.wsUrl,
          joinFrame: result.joinFrame,
          capturedAt: result.capturedAt || Date.now(),
          storageState: result.storageState || ''
        };
        if (result.storageState) {
          this.account.browserStorageState = result.storageState;
        }
        this.token = protocol.parseJoinFrame(this.session.joinFrame)?.token || '';
        const info = protocol.tokenInfo(this.token);
        this._persistSession();
        this._log(`会话已获取，flowId=${info.flowId || '-'}`);
        return this.session;
      })
      .catch((err) => {
        // 用户主动停止/取消启动时，不要把状态从 stopped 覆盖成 error。
        if (!this.stopping) {
          this.lastError = err.message;
          this._setState('error', `启动会话失败：${err.message}`);
        }
        throw err;
      })
      .finally(() => {
        this.launchPromise = null;
      });

    return this.launchPromise;
  }

  _connectHeaders() {
    return {
      Origin: 'https://www.migufun.com',
      'User-Agent': USER_AGENT,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Pragma: 'no-cache',
      'Cache-Control': 'no-cache'
    };
  }

  async _bootstrap(interactive) {
    try {
      const session = await this._ensureSession(interactive);
      if (this.stopping) return;
      this._connect(session);
    } catch (err) {
      if (this.stopping) return;
      this.lastError = err.message;
      this._setState('error', err.message);
      this._notify('咪咕云电脑保活失败', `${this._accountLabel()}：${err.message}`);
    }
  }

  _connect(session) {
    this._clearTimers();
    this._setState('connecting', '连接 union-access 长链…');

    let ws;
    try {
      ws = new WebSocket(session.wsUrl, {
        headers: this._connectHeaders(),
        maxPayload: 0
      });
    } catch (err) {
      this.lastError = err.message;
      this._setState('error', `创建 WebSocket 失败：${err.message}`);
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.on('open', () => {
      if (this.stopping) return;
      this._log('union-access 已连接，发送 join');
      try {
        ws.send(session.joinFrame);
      } catch (err) {
        this.lastError = err.message;
        this._log(`发送 join 失败：${err.message}`, 'error');
        try { ws.terminate(); } catch { /* ignore */ }
        return;
      }
      this.joinTimer = setTimeout(() => {
        if (this.stopping || this.state === 'active') return;
        this.lastError = 'join 响应超时';
        this._log('join 响应超时，连接可能已失效', 'warning');
        try { ws.terminate(); } catch { /* ignore */ }
      }, this.config.joinTimeoutMs);
    });

    ws.on('message', (data) => this._onMessage(data));

    ws.on('error', (err) => {
      this.lastError = err.message;
      this._log(`union-access 错误：${err.message}`, 'warning');
    });

    ws.on('close', (code, reason) => {
      if (this.ws === ws) this.ws = null;
      if (this.stopping) return;
      const detail = reason ? reason.toString() : '';
      this._log(`union-access 断开（code=${code}${detail ? `, ${detail}` : ''}）`, code === 1000 ? 'info' : 'warning');
      this._onSocketClosed(code, detail);
    });

    this.watchdogTimer = setInterval(() => this._checkHeartbeatHealth(), Math.max(1000, this.heartbeatMs));
  }

  _onMessage(data) {
    const buf = toBufferPayload(data);
    const command = protocol.frameCommand(buf);
    if (command < 0) return;

    if (command === constants.CMD.JOIN_RESP) {
      if (this.joinTimer) clearTimeout(this.joinTimer);
      this.joinTimer = null;
      this.reconnectAttempts = 0;
      this.joinedAt = Date.now();
      this.lastHeartbeatOkAt = Date.now();
      this.sessionExpiresAt = Date.now() + this.config.sessionTtlMs;
      this._setState('active', 'union-access join 成功，开始 5 秒心跳');
      this._startHeartbeat();
      this._startRenewTimer(true);
      return;
    }

    if (command === constants.CMD.HEARTBEAT_RESP) {
      const parsed = protocol.parseHeartbeatResponse(buf);
      if (!parsed) return;
      this.lastHeartbeatOkAt = Date.now();
      this.heartbeatOkCount += 1;
      if (parsed.ok && parsed.ok !== 'ok') {
        this._log(`心跳返回非 ok：${parsed.ok}`, 'warning');
      }
      if (parsed.intervalMs && parsed.intervalMs >= constants.MIN_HEARTBEAT_MS && parsed.intervalMs <= 60000) {
        if (parsed.intervalMs !== this.lastIntervalMs) {
          this.lastIntervalMs = parsed.intervalMs;
          this._log(`服务端心跳间隔调整为 ${parsed.intervalMs}ms`);
          this._startHeartbeat();
        }
      }
      if (this.heartbeatOkCount % 60 === 0) {
        this._log(`心跳正常，累计 ${this.heartbeatOkCount} 次（间隔 ${this.lastIntervalMs}ms）`);
      }
      return;
    }

    if (command === constants.CMD.SESSION_PUSH) {
      const parsed = protocol.parseSessionPush(buf);
      if (parsed) {
        // 服务端在会话结束时也会推一条空 payload；不能让它覆盖已拿到的 host/port。
        const hasSessionDetail = !!(parsed.signalingHost || parsed.forwardPort
          || parsed.aSessionId || parsed.vSessionId || parsed.cSessionId);
        if (hasSessionDetail) {
          this.sessionInfo = parsed;
          this._log(`会话推送：host=${parsed.signalingHost || '-'} port=${parsed.forwardPort || '-'}`);
          this._syncNativeControl();
        }
      }
      return;
    }

    if (command === constants.CMD.RENEW_RESP) {
      const parsed = protocol.parseRenewResponse(buf);
      if (parsed) {
        if (parsed.ttlHintMs) {
          this.ttlHintMs = parsed.ttlHintMs;
          this.sessionExpiresAt = Date.now() + parsed.ttlHintMs;
          // 服务端每次续期都会返回新的 TTL：按它的一半重新排期，
          // 不再使用写死的 50 分钟，避免平台调整 TTL 后续期过晚。
          this._startRenewTimer();
          this._log(
            `续期响应：ok=${parsed.ok || '-'} ttlHint=${parsed.ttlHintMs}，`
            + `下次续期 ${Math.round(this._renewIntervalMs() / 1000)} 秒后`
          );
        } else {
          this._log(`续期响应：ok=${parsed.ok || '-'} ttlHint=-`);
        }
      }
    }
  }

  _renewIntervalMs() {
    const fallback = Math.max(60 * 1000, this.config.renewIntervalMs || 50 * 60 * 1000);
    if (!this.ttlHintMs || this.ttlHintMs <= 0) return fallback;
    const ratio = this.config.renewTtlRatio || 0.5;
    // 取 TTL 的一半，同时保证距离到期至少还有 60 秒余量。
    const target = Math.floor(this.ttlHintMs * ratio);
    const latest = Math.max(30 * 1000, this.ttlHintMs - 60 * 1000);
    return Math.max(constants.MIN_RENEW_MS, Math.min(target, latest));
  }

  _startRenewTimer(withInitial = false) {
    if (this.renewTimer) clearInterval(this.renewTimer);
    if (this.initialRenewTimer) clearTimeout(this.initialRenewTimer);
    const interval = this._renewIntervalMs();
    this.renewTimer = setInterval(() => this._sendRenew(), interval);
    if (this.renewTimer.unref) this.renewTimer.unref();
    if (withInitial) {
      // 官方客户端也在建连后数秒发一次 command 37；提前发一次可以
      // 尽早拿到 command 38 的真实 TTL，让后续续期立即进入自适应节奏。
      const delay = Math.max(0, this.config.initialRenewDelayMs || 0);
      this.initialRenewTimer = setTimeout(() => {
        this.initialRenewTimer = null;
        this._sendRenew();
      }, delay);
      if (this.initialRenewTimer.unref) this.initialRenewTimer.unref();
    }
  }

  _sendRenew() {
    if (this.stopping || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(protocol.buildRenew(protocol.randomNonce()));
      this._log('已发送 command 37 续期');
    } catch (err) {
      this._log(`发送续期失败：${err.message}`, 'warning');
    }
  }

  _startHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatMs = Math.max(constants.MIN_HEARTBEAT_MS, this.lastIntervalMs || this.config.heartbeatMs);
    this._sendHeartbeat();
    this.heartbeatTimer = setInterval(() => this._sendHeartbeat(), this.heartbeatMs);
  }

  _sendHeartbeat() {
    if (this.stopping) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (!this.token) {
      const parsed = this.session ? protocol.parseJoinFrame(this.session.joinFrame) : null;
      this.token = parsed ? parsed.token : '';
      if (!this.token) {
        this.lastError = 'join 帧缺少 token';
        this._log(this.lastError, 'error');
        return;
      }
    }
    const frame = protocol.buildHeartbeat(this.token, protocol.randomNonce());
    try {
      this.ws.send(frame);
      this.lastHeartbeatAt = Date.now();
      this.heartbeatCount += 1;
    } catch (err) {
      this.lastError = err.message;
      this._log(`发送心跳失败：${err.message}`, 'warning');
    }
  }

  _checkHeartbeatHealth() {
    if (this.state !== 'active' || this.stopping) return;
    const last = this.lastHeartbeatOkAt || this.joinedAt;
    if (!last) return;
    const limit = Math.max(this.heartbeatMs * 3, 15000);
    if (Date.now() - last > limit) {
      this.lastError = '心跳超时';
      this._log(`超过 ${Math.round(limit / 1000)} 秒未收到心跳响应，主动重连`, 'warning');
      try {
        if (this.ws) this.ws.terminate();
      } catch { /* ignore */ }
    }
  }

  _reconnectDelay() {
    const list = this.config.reconnectBackoffMs || [];
    const index = Math.min(this.reconnectAttempts, Math.max(0, list.length - 1));
    const base = Math.min(
      list[index] || constants.RECONNECT_MAX_DELAY_MS,
      this.config.reconnectMaxDelayMs || constants.RECONNECT_MAX_DELAY_MS
    );
    const jitterRatio = this.config.reconnectJitterRatio || 0;
    const jitter = base * jitterRatio;
    // 抖动避免多个账号在同一时刻集中重连。
    return Math.max(1000, Math.round(base - jitter + Math.random() * jitter * 2));
  }

  _shouldReconnect() {
    if (this.stopping || !this.session) return false;
    // 默认无限重试：只有服务端明确 4000 / game over 或用户显式结束才判终态。
    if (this.config.reconnectForever) return true;
    return this.reconnectAttempts < this.config.maxReconnect;
  }

  _scheduleReconnect(reason = '') {
    if (this.stopping) return;
    if (!this.session) {
      this._handleSessionExpired('没有可恢复的会话');
      return;
    }
    const delay = this._reconnectDelay();
    this.reconnectAttempts += 1;
    this.totalReconnects += 1;
    const forever = !!this.config.reconnectForever;
    const prefix = reason ? `${reason}，` : '';
    this._setState(
      'reconnecting',
      `${prefix}${delay}ms 后重连（第 ${this.reconnectAttempts} 次`
      + `${forever ? '，持续重试直到服务端拒绝' : ''}）`
    );
    if (forever && this.reconnectAttempts === 10) {
      this._log('已连续重连 10 次仍在退避重试；不会主动放弃会话，避免云电脑被重置', 'warning');
      this._notify(
        '咪咕长链持续重连中',
        `${this._accountLabel()}：已重连 ${this.reconnectAttempts} 次仍在尝试；`
        + '退出或重开会重置云电脑，请先确认网络'
      );
    }
    this.reconnectTimer = setTimeout(() => {
      if (this.stopping) return;
      if (!this.session) {
        this._handleSessionExpired('没有可恢复的会话');
        return;
      }
      this._connect(this.session);
    }, delay);
    if (this.reconnectTimer.unref) this.reconnectTimer.unref();
  }

  _handleSessionExpired(reason) {
    // 双链常驻：原生链断开不等于画面会话结束。画面浏览器还在时只告警，
    // 绝不清会话、绝不自动重开，避免把云电脑现场清掉。
    if (this.viewerActive) {
      this.lastError = `原生链断开：${reason}（画面浏览器仍在）`;
      this._setState('viewer_active', '画面在线，原生链已断开；请勿关闭/重开');
      this._log(this.lastError, 'error');
      this._notify('咪咕原生链断开', `${this._accountLabel()}：${reason}。画面仍在线，请勿关闭或重开`);
      return;
    }

    // 会话已被平台回收：原生控制通道也必须停下，否则会对着已销毁的 flow 反复 launch。
    if (this.nativeControl) this.nativeControl.stop('session-expired');
    this.session = null;
    this.token = '';
    this.reconnectAttempts = 0;
    this.ttlHintMs = 0;
    this.sessionExpiresAt = 0;
    delete this.account.miguSession;
    this.saveConfig();

    // 平台已经销毁会话（4000 / game over），云电脑此刻已经是关的：
    // 这时再谈"为避免清空数据而不敢重开"没有意义，正确做法是尽快自动恢复。
    this.lastError = `会话已结束：${reason}，云电脑数据可能已清空`;
    this._setState('login_required', this.lastError);
    const scheduled = this._scheduleAutoRelaunch(reason);
    this._notify(
      '咪咕云电脑会话已结束',
      `${this._accountLabel()}：${reason}。云电脑数据可能已清空；`
      + (scheduled ? '将在稍后自动重新进入云电脑' : '未自动重开，请确认后手动重新登录')
    );
  }

  /**
   * 平台结束会话后的自动恢复。
   *
   * 触发场景（实测）：2026-11-03 05:07:46~49，四台云电脑在 3 秒内同时收到
   * `code=4000 game over`——这是平台侧的统一动作，跟我们的心跳、真实输入都无关。
   * 会话既已被销毁，自动重新进入不会额外损失数据；不恢复则云电脑一直关着。
   *
   * 保护性约束：
   *   - 用户显式结束（userStoppedSession）或账号保活关闭 -> 不恢复；
   *   - 没有登录态 -> 无法恢复，只记日志；
   *   - 速率限制为最少间隔（默认 30 分钟），避免平台持续拒服时反复开关。
   */
  _scheduleAutoRelaunch(reason) {
    if (!this.config.autoRelaunchOnSessionEnd) return false;
    if (this.stopping || this.userStoppedSession) return false;
    if (this.account.features && this.account.features.keepAlive === false) return false;
    if (!this.account.browserStorageState) {
      this._log('会话已结束且没有登录态，无法自动恢复；请在面板重新登录', 'warning');
      return false;
    }
    const now = Date.now();
    if (now - this.lastAutoRelaunchAt < this.config.autoRelaunchMinIntervalMs) {
      this._log('会话已结束，但距上次自动恢复不足最小间隔，跳过本次自动恢复', 'warning');
      return false;
    }
    this.lastAutoRelaunchAt = now;
    this.autoRelaunchCount += 1;
    const delaySec = Math.round(this.config.autoRelaunchDelayMs / 1000);
    this._log(
      `会话被平台结束（${reason}），${delaySec} 秒后自动重新进入云电脑（第 ${this.autoRelaunchCount} 次）`,
      'warning'
    );
    if (this.autoRelaunchTimer) clearTimeout(this.autoRelaunchTimer);
    this.autoRelaunchTimer = setTimeout(() => {
      this.autoRelaunchTimer = null;
      if (this.stopping || this.userStoppedSession) return;
      this._log('正在自动重新进入云电脑…', 'info');
      this.startViewer({ autoContinue: true }).catch((err) => {
        this._log(`自动重新进入云电脑失败：${err.message}；请手动处理`, 'error');
        this._notify(
          '咪咕云电脑自动恢复失败',
          `${this._accountLabel()}：${err.message}。请手动重新登录`
        );
      });
    }, this.config.autoRelaunchDelayMs);
    if (this.autoRelaunchTimer.unref) this.autoRelaunchTimer.unref();
    return true;
  }

  _onSocketClosed(code, reasonText = '') {
    this._clearTimers();
    if (this.stopping) return;

    if (this.ws) {
      try { this.ws.terminate(); } catch { /* ignore */ }
      this.ws = null;
    }

    // 正在把原生链切换到常驻画面会话：旧 socket 的 close 事件忽略。
    if (this.replacingNative) {
      this.replacingNative = false;
      return;
    }

    // 查看器启动中：先等它抓到会话，期间旧原生链断开不触发重登。
    if (this.viewerStarting) {
      this._log('常驻画面正在启动，暂不处理旧原生链断开', 'info');
      return;
    }

    // 4000 / game over 是会话终态：重连同一 token 只会重复被踢。
    if (code === 4000 || /game\s*over/i.test(reasonText)) {
      this._handleSessionExpired(reasonText || 'game over');
      return;
    }

    // 【2026-10-27】画面浏览器在线时，原生链不再重连：同一设备再次 join 会被
    // 平台判为顶号（4002 same dev connected），导致云电脑内游戏会话中断。
    if (this.viewerActive) {
      this.lastError = `原生链断开：${reasonText || `code=${code}`}（画面浏览器仍在，不再重连）`;
      this._setState('viewer_active', '画面在线（浏览器会话保活；原生链不再重连）');
      this._log(this.lastError, 'info');
      return;
    }

    if (this._shouldReconnect()) {
      this._scheduleReconnect(`链路断开（code=${code}）`);
      return;
    }

    // 重连次数用尽：画面浏览器仍在线时不清理会话，只告警。
    if (this.viewerActive) {
      this.lastError = '原生链多次重连失败，画面浏览器仍在';
      this._setState('viewer_active', this.lastError);
      this._log(this.lastError, 'error');
      this._notify('咪咕原生链多次重连失败', `${this._accountLabel()}：画面仍在线，请勿关闭或重开`);
      return;
    }
    this._handleSessionExpired('长链多次重连失败');
  }

  /**
   * 启动保活。interactive=true 时允许打开浏览器等待用户登录；
   * 服务启动时的自动恢复应传 false，避免无凭据时自动弹浏览器。
   */
  startKeepAliveWorker(options = {}) {
    const interactive = options.interactive === true;

    // 用户显式「结束会话」后，非交互式自动恢复不得悄悄重开。
    if (!interactive && this.userStoppedSession) {
      this._setState('stopped', '会话已由用户结束');
      return false;
    }

    // 画面浏览器在线时由浏览器独占会话，不再拉起原生链（同设备顶号会导致游戏会话中断）。
    if (this.viewerActive) return true;

    // 「启动浏览器常开」模式：添加账号/重新登录时直接用 keep-open 浏览器，
    // 浏览器本身就是实时画面；抓到 join 后原生心跳暂停，关闭画面后恢复。
    if (interactive && !this.viewerActive && !this.viewerStarting) {
      this.started = true;
      this.stopping = false;
      // 有登录态才直接开画面；没有就先走面板内 Passport 登录（扫码/手机密码）。
      if (this.account.browserStorageState) {
        this.startViewer().catch(() => {
          // startViewer 内部已记录错误与状态，这里只吞掉 rejection，避免未处理。
        });
      } else {
        this.startLogin().catch(() => {
          // startLogin 内部已记录错误与状态。
        });
      }
      return true;
    }

    if (this.started && !this.stopping) return true;
    this.started = true;
    this.stopping = false;
    this.reconnectAttempts = 0;

    if (!this.session && !this.account.browserStorageState) {
      this._setState('login_required', '尚未登录：等待用户打开浏览器完成一次登录');
      this._log('没有可用登录态，暂不启动；请在面板中重新登录咪咕账号');
      return false;
    }

    // 有登录态但没有可用会话（平台已销毁 / 容器重启后会话失效）：
    // 直接走自动恢复，否则云电脑会一直关着，只能等人来点按钮。
    if (!this.session && this.account.browserStorageState) {
      this._setState('login_required', '没有可用会话，准备自动重新进入云电脑');
      if (this._scheduleAutoRelaunch('启动时无可用会话')) return true;
    }

    this._bootstrap(false);
    return true;
  }

  start(options = {}) {
    return this.startKeepAliveWorker(options);
  }

  _buildLoginUrls() {
    let deviceId = String(this.account.miguDeviceId || '').trim();
    if (!deviceId) {
      deviceId = `deviceId-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
      this.account.miguDeviceId = deviceId;
      this.saveConfig();
    }
    const origin = constants.LOGIN_ORIGIN_URL;
    const originB64 = Buffer.from(origin, 'utf8').toString('base64');
    const callback = `${constants.LOGIN_CALLBACK_URL}?originurl=${encodeURIComponent(originB64)}`
      + `&appType=19&isPcexe=2&deviceId=${encodeURIComponent(deviceId)}&pcSubAppType=0`;
    const loginUrl = `${constants.PASSPORT_LOGIN_BASE}?sourceid=${constants.PASSPORT_LOGIN_SOURCE_ID}`
      + '&apptype=2&forceAuthn=true&isPassive=false&authType=DS&display=wap'
      + '&weibo=&qq=&alipay=&weixin=1&andPass=0&sim=0'
      + `&callbackURL=${encodeURIComponent(callback)}`;
    return { loginUrl, callback, deviceId };
  }

  _loginOptions() {
    const { loginUrl, callback } = this._buildLoginUrls();
    return {
      account: this.account,
      appendLog: this.appendLog,
      loginUrl,
      callbackUrl: callback,
      // 扫码 + 手机确认需要时间；给足 5 分钟，超时由 onExit 明确提示。
      timeoutMs: Math.max(300000, this.config.launchTimeoutMs),
      headless: this.config.headless,
      display: this.loginDisplay,
      noSandbox: this.config.noSandbox,
      python: this.config.python,
      scriptPath: require('path').join(__dirname, 'migu_login.py'),
      onLoginDone: (storageState) => this._onLoginDone(storageState),
      onExit: (code, signal) => this._onLoginSessionExit(code, signal)
    };
  }

  _onLoginDone(storageState) {
    if (storageState) {
      this.account.browserStorageState = storageState;
    }
    this.saveConfig();
    this.session = null;
    this.token = '';
    delete this.account.miguSession;
    this.saveConfig();
    this._log('咪咕登录态已保存，准备打开云电脑画面');
    // 登录完成后关闭 passport 浏览器，用保存的登录态打开云电脑。
    const session = this.loginSession;
    if (session) {
      setTimeout(() => { session.stop().catch(() => {}); }, 800);
    }
    this.startViewer().catch((err) => {
      this._log(`登录后打开画面失败：${err.message}`, 'error');
    });
  }

  async startLogin() {
    this.userStoppedSession = false;
    if (this.loginSession && this.loginSession.isRunning()) {
      return { success: true, alreadyRunning: true };
    }
    if (this.loginStarting) {
      return { success: true, starting: true };
    }
    if (this.viewer || this.ws) {
      // 重新登录是显式操作：先停止常驻画面与原生链，避免两个会话并存。
      await this.stopSession();
    }
    this.stopping = false;
    this.started = true;
    this.loginStarting = true;
    this._setState('login_required', '正在打开咪咕登录…');
    // 有头登录浏览器使用账号独立显示，noVNC 可按 token 区分账号
    if (!this.config.headless) {
      try {
        const vnc = await vncManager.ensureDisplay(this.account.id);
        this.loginDisplay = vnc.display;
      } catch (err) {
        this._log(`分配登录显示失败：${err.message}`, 'warning');
        this.loginDisplay = '';
      }
    } else {
      this.loginDisplay = '';
    }
    const session = new MiguLoginSession(this._loginOptions());
    this.loginSession = session;
    try {
      const result = await session.start();
      this.loginStarting = false;
      return { success: true, ...result };
    } catch (err) {
      this.loginStarting = false;
      if (this.loginSession === session) this.loginSession = null;
      this.lastError = err.message;
      this._setState('error', `打开登录失败：${err.message}`);
      throw err;
    }
  }

  getLoginStatus() {
    if (!this.loginSession) {
      return { running: false, loggedIn: false, ready: false };
    }
    return this.loginSession.getStatus();
  }

  _onLoginSessionExit(code, signal) {
    // 已经被新会话/画面接管时，旧 sidecar 的退出消息不应覆盖当前状态。
    if (
      !this.loginSession
      || this.loginSession.loggedIn
      || (typeof this.loginSession.isRunning === 'function' && this.loginSession.isRunning())
      || this.viewerActive
    ) {
      return;
    }
    this.loginStarting = false;
    this._log(
      `登录窗口已退出（code=${code}${signal ? `, signal=${signal}` : ''}），请重新发起登录`,
      'warning'
    );
    this._setState('login_required', '登录窗口已关闭或超时，请重新点击「重新登录」');
  }

  async startQrLogin(refresh = false) {
    if (!this.loginSession || !this.loginSession.isRunning()) {
      await this.startLogin();
    }
    if (!this.loginSession) {
      throw new Error('登录会话未启动');
    }
    // 咪咕快游 App 扫码无法登录 PC 版；改用 passport 页内嵌的微信扫码。
    const qr = await this.loginSession.startWechatQr(refresh);
    return { success: true, qrcUrl: qr.image || '' };
  }

  async pollQrLogin() {
    if (!this.loginSession || !this.loginSession.isRunning()) {
      throw new Error('登录会话未启动');
    }
    return this.loginSession.pollQr();
  }

  async passwordLogin(phone, password, captcha = '') {
    if (!this.loginSession || !this.loginSession.isRunning()) {
      await this.startLogin();
    }
    return this.loginSession.passwordLogin(phone, password, captcha);
  }

  async sendSmsCode(phone, captcha = '') {
    if (!this.loginSession || !this.loginSession.isRunning()) {
      await this.startLogin();
    }
    if (!this.loginSession) throw new Error('登录会话未启动');
    return this.loginSession.sendSmsCode(phone, captcha);
  }

  async smsLogin(phone, code, captcha = '') {
    if (!this.loginSession || !this.loginSession.isRunning()) {
      await this.startLogin();
    }
    if (!this.loginSession) throw new Error('登录会话未启动');
    return this.loginSession.smsLogin(phone, code, captcha);
  }

  async stopLogin() {
    const session = this.loginSession;
    this.loginSession = null;
    this.loginStarting = false;
    if (session) {
      try { await session.stop(); } catch { /* ignore */ }
    }
  }

  _viewerOptions() {
    return {
      account: this.account,
      appendLog: this.appendLog,
      timeoutMs: this.config.launchTimeoutMs,
      headless: this.config.viewerHeadless,
      display: this.viewerDisplay,
      noSandbox: this.config.noSandbox,
      python: this.config.python,
      cloudUrl: this.config.cloudUrl,
      scriptPath: this.config.launcherScript,
      onExit: () => this._onViewerExit(),
      onGameExit: (info) => this._onViewerGameExit(info)
    };
  }

  /**
   * 打开实时画面：Playwright 浏览器保持打开，用户在本机窗口或 noVNC 中查看。
   * 抓到 join 后暂停原生心跳，由浏览器页面维持会话；关闭画面后自动恢复。
   */
  async startViewer(options = {}) {
    if (this.viewerActive && this.viewer) {
      return { success: true, alreadyActive: true };
    }
    // 登录/进入阶段 viewer 进程已经在跑；重复点击不能拉起第二个 Chromium。
    if (this.viewer && typeof this.viewer.isRunning === 'function' && this.viewer.isRunning()) {
      return { success: true, starting: true };
    }
    if (this.launchPromise) {
      throw new Error('正在启动/登录中，请稍后再试');
    }

    this.started = true;
    this.stopping = false;
    this.userStoppedSession = false;
    this.viewerStarting = true;
    // 同一 flow 只允许一个 peer：viewer 起来前先让出原生控制通道，避免互相顶掉。
    if (this.nativeControl) this.nativeControl.stop('viewer-active');
    this._setState('viewer_starting', '正在打开云电脑画面…');
    // 有头查看器使用账号独立显示；noVNC 的 token 映射在此时建立
    if (!this.config.viewerHeadless) {
      try {
        const vnc = await vncManager.ensureDisplay(this.account.id);
        this.viewerDisplay = vnc.display;
      } catch (err) {
        this._log(`分配查看器显示失败：${err.message}`, 'warning');
        this.viewerDisplay = '';
      }
    } else {
      this.viewerDisplay = '';
    }
    const viewer = new MiguViewer(this._viewerOptions());
    // 先挂上 viewer：登录阶段也要能截图/输入，不能等 launch_ready。
    this.viewer = viewer;

    try {
      const session = await viewer.start({ autoContinue: options.autoContinue === true });
      if (this.stopping) {
        this.viewerStarting = false;
        await viewer.stop();
        throw new Error('客户端已停止');
      }
      this.viewerStarting = false;
      this.viewerActive = true;
      this.viewerStartedAt = Date.now();
      this.session = {
        wsUrl: session.wsUrl,
        joinFrame: session.joinFrame,
        capturedAt: session.capturedAt || Date.now(),
        storageState: session.storageState || ''
      };
      if (session.storageState) {
        this.account.browserStorageState = session.storageState;
      }
      this.token = protocol.parseJoinFrame(this.session.joinFrame)?.token || '';
      this._persistSession();
      this.viewerLost = false;
      // 双链常驻：常驻浏览器是会话本体，原生 union-access 长链同时运行。
      this._attachNativeSession();
      this._setState('viewer_active', '常驻画面已就绪（浏览器会话保活，原生链待画面退出后接管）');
      return { success: true };
    } catch (err) {
      this.viewerStarting = false;
      if (this.viewer === viewer) {
        this.viewer = null;
        this.viewerActive = false;
      }
      if (!this.stopping) {
        this.lastError = err.message;
        this._setState(this.wsAlive ? 'active' : 'error', `打开画面失败：${err.message}`);
      }
      throw err;
    }
  }

  _attachNativeSession() {
    // 【2026-10-27 线上排障】浏览器查看器本身就是云电脑会话本体。再用同一设备
    // 建立原生链会被平台判为“同设备顶号”（日志 code=4002 same dev connected），
    // 云电脑内的游戏会话会频繁弹“游戏开小差了”。画面在线时不再重复连接原生链，
    // 由浏览器独占会话；画面退出后再走原有原生保活路径。
    if (this.viewerActive) {
      this._clearTimers();
      if (this.ws) {
        // 关闭已存在的原生链，避免与浏览器会话同设备顶号
        this.replacingNative = true;
        try { this.ws.close(1000, 'viewer holds session'); } catch { /* ignore */ }
        this.ws = null;
        const timer = setTimeout(() => { this.replacingNative = false; }, 1500);
        if (timer.unref) timer.unref();
      }
      this._log('画面已接管会话，原生链已断开（避免同设备顶号）', 'info');
      return;
    }
    this._clearTimers();
    if (this.ws) {
      // 旧原生链属于上一个会话；静默替换，close 事件不触发重连/重登。
      this.replacingNative = true;
      try { this.ws.close(1000, 'attach viewer session'); } catch { /* ignore */ }
      this.ws = null;
    }
    if (this.session) this._connect(this.session);
    const timer = setTimeout(() => { this.replacingNative = false; }, 1500);
    if (timer.unref) timer.unref();
  }

  /**
   * 原生控制通道与 viewer 抢同一个 peer，必须互斥：
   *   viewer 打开 -> 让出通道；viewer 关闭 -> 立刻恢复。
   * 会话参数不全时直接跳过，绝不拿旧 host/端口去打 /launch。
   */
  /**
   * 原生控制通道连续失败时的兜底：冷会话里 /launch 成功但 ICE 连不上，
   * 只有浏览器真正进过画面、游戏起推流后才连得通。
   * 所以连续失败 2 次就开一次查看器把游戏"烧热"，随后关掉并交回原生通道。
   * 每小时最多一次，避免反复占用 Xvfb / Chromium。
   */
  _onNativeControlFailure(count, reason) {
    // 只记录，不做任何"烧热/重开"动作。
    //
    // 实测 2026-11-04 / 11-05 每天 09:03~09:05 平台都会让游戏侧 peer 掉一次
    // （多台在同一分钟内一起掉 DataChannel），几秒后重试就能连回来。
    // 之前这里会打开查看器"烧热游戏"，而打开查看器 = 重新进入云电脑 = 桌面被重置，
    // 用户明确要求：宁可只重试，也不要任何自动重新进入。
    if (count === 4 || count % 20 === 0) {
      this._log(
        `原生控制通道连续 ${count} 次未建立（${reason}），仅继续重试，不会重新进入云电脑`,
        'warning'
      );
    }
  }

  _syncNativeControl() {
    this._log(
      `原生控制通道：检查（hasCtl=${!!this.nativeControl} enabled=${this.config.nativeControlEnabled}`
      + ` viewer=${this.viewerActive}/${this.viewerStarting} stopping=${this.stopping}`
      + ` userStopped=${this.userStoppedSession} session=${!!(this.session && this.session.wsUrl)}）`,
      'info'
    );
    if (!this.nativeControl || !this.config.nativeControlEnabled) return;
    if (this.viewerActive || this.viewerStarting) {
      this.nativeControl.stop('viewer-active');
      return;
    }
    if (this.stopping || this.userStoppedSession) {
      this.nativeControl.stop('stopped');
      return;
    }
    if (!this.session || !this.session.wsUrl) return;
    if (!this.nativeControl.configure(this.session.wsUrl, this.sessionInfo)) {
      this._log('原生控制通道：会话参数不完整（缺 host/端口/会话 id），暂不建立', 'info');
      return;
    }
    const info = this.sessionInfo || {};
    this._log(
      `原生控制通道：准备建立（host=${info.signalingHost || '-'} 端口段=${info.forwardPort || '-'}`
      + ` 会话=${info.aSessionId ? 'ok' : '缺失'}）`,
      'info'
    );
    this.nativeControl.start().catch((err) => {
      this._log(`原生控制通道启动失败：${err.message}`, 'warning');
    });
  }

  _resumeAfterViewer(reason) {
    this.viewerActive = false;
    this.viewer = null;
    this.viewerStopping = false;
    if (this.account.features?.keepAlive === false) {
      this._setState('stopped', '画面已关闭（账号保活已关闭）');
      return;
    }
    if (this.wsAlive) {
      this._setState('active', `${reason}，原生长链仍在运行`);
      this._syncNativeControl();
      return;
    }
    if (this.session && this._sessionUsable()) {
      this._setState('connecting', `${reason}，恢复原生心跳…`);
      this._connect(this.session);
      this._syncNativeControl();
    } else {
      this._handleSessionExpired('画面会话不可用');
    }
  }

  _onViewerExit() {
    if (!this.viewerActive || this.viewerStopping) return;
    this.viewerActive = false;
    this.viewer = null;
    this.viewerLost = true;
    this._log('常驻画面浏览器已关闭；不会自动重开，避免新建会话清空数据', 'error');
    this._notify(
      '咪咕常驻画面已关闭',
      `${this._accountLabel()}：画面浏览器意外退出；原生链仍在则继续维持，请勿随意重开以免清空数据`
    );
    if (this.wsAlive) {
      this._setState('active', '画面浏览器已关闭，原生长链仍在');
    } else if (this.session && this._sessionUsable()) {
      this._setState('connecting', '画面浏览器已关闭，恢复原生长链…');
      this._connect(this.session);
    } else {
      this._handleSessionExpired('画面浏览器关闭且原生链不可用');
    }
  }

  /**
   * 平台游戏退出（2007/99999）且保数据策略未自动重启：只告警，不动会话。
   * 绝不能在这里自动重开浏览器或点击重启，否则会重置云电脑桌面。
   */
  _onViewerGameExit(info) {
    this.lastViewerGameExit = info || null;
    const code = info && info.code ? info.code : '-';
    const message = `平台游戏已退出（错误码 ${code}），保数据策略未自动重启`;
    this.lastError = message;
    this.metrics.sessionMessage = `${message}；请人工确认后处理，避免重置桌面`;
    this.metrics.lastUpdate = Date.now();
    try {
      this.onStatusChange(this.getStatus());
    } catch {
      // 状态回调失败不影响画面保活
    }
    this._notify(
      '咪咕云电脑游戏已退出',
      `${this._accountLabel()}：${message}。为保护桌面数据未自动重启，请人工确认后处理。`
    );
  }

  async stopViewer() {
    if (!this.viewer) {
      this.viewerActive = false;
      return;
    }
    this.viewerStopping = true;
    this._setState('viewer_stopping', '正在关闭常驻画面…');
    const viewer = this.viewer;
    this.viewer = null;
    try { await viewer.stop(); } catch { /* ignore */ }
    this._resumeAfterViewer('常驻画面已关闭');
    this._releaseDisplayIfIdle('viewer-stopped');
  }

  /**
   * 登录窗口与常驻画面都退出后，释放账号独占的 Xvfb/x11vnc。
   *
   * 不释放会让每台咪咕云电脑永久占着一条虚拟显示和一个有头 Chromium，
   * 8 台就能把一台 8 核机器压满（线上 load 曾到 36）。
   */
  _releaseDisplayIfIdle(reason = 'session-stopped') {
    if (this.viewer || this.viewerStarting || this.loginStarting) return false;
    if (this.loginSession && typeof this.loginSession.isRunning === 'function' && this.loginSession.isRunning()) {
      return false;
    }
    if (!this.loginDisplay && !this.viewerDisplay) return false;
    this.loginDisplay = '';
    this.viewerDisplay = '';
    vncManager.release(this.account.id, { reason }).catch(() => {});
    return true;
  }

  /**
   * 显式结束会话：停止常驻浏览器与原生链。会改变云电脑现场，UI 必须二次确认。
   * 保留 browserStorageState 以便之后重新登录（但云电脑内数据可能已被平台清空）。
   */
  async stopSession() {
    this.stopping = true;
    this.started = false;
    this._clearTimers();
    if (this.nativeControl) this.nativeControl.stop('session-stopped');
    this.viewerStopping = true;
    const viewer = this.viewer;
    this.viewer = null;
    this.viewerActive = false;
    if (viewer) {
      try { await viewer.stop(); } catch { /* ignore */ }
    }
    if (this.ws) {
      try { this.ws.close(1000, 'session stop'); } catch { /* ignore */ }
      this.ws = null;
    }
    this.session = null;
    this.token = '';
    delete this.account.miguSession;
    this.saveConfig();
    this.viewerStarting = false;
    this.viewerStopping = false;
    this.viewerLost = false;
    this.userStoppedSession = true;
    this._setState('stopped', '会话已结束（云电脑数据可能已清空）');
    this._releaseDisplayIfIdle('session-stopped');
  }

  getViewerStatus() {
    return {
      active: this.viewerActive,
      starting: this.viewerStarting,
      running: !!(this.viewer && this.viewer.isRunning && this.viewer.isRunning()),
      lost: this.viewerLost,
      startedAt: this.viewerStartedAt,
      state: this.state,
      flowId: this.session ? protocol.tokenInfo(this.token).flowId : '',
      lastActivityAt: this.viewer ? this.viewer.lastActivityAt || 0 : 0,
      activityCount: this.viewer ? this.viewer.activityCount || 0 : 0,
      lastActivity: this.viewer ? this.viewer.lastActivity || null : null,
      lastGameExit: this.viewer ? this.viewer.lastGameExit || null : this.lastViewerGameExit
    };
  }

  _requireViewer() {
    if (!this.viewer || (typeof this.viewer.isRunning === 'function' && !this.viewer.isRunning())) {
      throw new Error('画面未打开：请先点击「查看画面」');
    }
    return this.viewer;
  }

  requestScreenshot() {
    return this._requireViewer().requestScreenshot();
  }

  sendClick(x, y) {
    return this._requireViewer().sendClick(x, y);
  }

  sendSwipe(x1, y1, x2, y2, durationMs) {
    return this._requireViewer().sendSwipe(x1, y1, x2, y2, durationMs);
  }

  sendText(text) {
    return this._requireViewer().sendText(text);
  }

  sendKey(key) {
    return this._requireViewer().sendKey(key);
  }

  async relaunch() {
    // 显式重新登录：结束当前常驻画面/原生链（云电脑现场可能被清空，UI 已二次确认）。
    await this.stopSession();
    this.reconnectAttempts = 0;
    this.started = false;
    this.stopping = false;
    this.startLogin().catch(() => {});
  }

  stopKeepAliveWorker() {
    this.stop();
  }

  stop() {
    this.stopping = true;
    this.started = false;
    this._clearTimers();
    if (this.launcher && typeof this.launcher.cancel === 'function') {
      try { this.launcher.cancel(); } catch { /* ignore */ }
    }
    if (this.viewer && typeof this.viewer.cancel === 'function') {
      try { this.viewer.cancel(); } catch { /* ignore */ }
    }
    if (this.loginSession && typeof this.loginSession.cancel === 'function') {
      try { this.loginSession.cancel(); } catch { /* ignore */ }
    }
    this.loginSession = null;
    this.loginStarting = false;
    this.viewer = null;
    this.viewerActive = false;
    this.viewerStopping = false;
    this.viewerStarting = false;
    if (this.ws) {
      try { this.ws.close(1000, 'client stop'); } catch { /* ignore */ }
      this.ws = null;
    }
    this._setState('stopped', '保活已停止');
  }

  getStatus() {
    const flowId = protocol.tokenInfo(this.token).flowId;
    const ageSec = this.session && this.session.capturedAt
      ? Math.max(0, Math.floor((Date.now() - this.session.capturedAt) / 1000))
      : 0;
    return {
      platform: 'migu',
      state: this.state,
      sessionState: this.state,
      sessionMessage: this.metrics.sessionMessage || '',
      connected: this.state === 'active' && !!this.ws && this.ws.readyState === WebSocket.OPEN,
      heartbeatMs: this.heartbeatMs,
      heartbeatCount: this.heartbeatCount,
      heartbeatOkCount: this.heartbeatOkCount,
      lastHeartbeatAt: this.lastHeartbeatAt,
      lastHeartbeatOkAt: this.lastHeartbeatOkAt,
      reconnectAttempts: this.reconnectAttempts,
      totalReconnects: this.totalReconnects,
      reconnectForever: !!this.config.reconnectForever,
      reconnectMaxDelayMs: this.config.reconnectMaxDelayMs,
      renewIntervalMs: this._renewIntervalMs(),
      sessionExpiresAt: this.sessionExpiresAt,
      viewerActive: this.viewerActive,
      nativeControl: this.nativeControl ? this.nativeControl.getStatus() : null,
      viewerLost: this.viewerLost,
      viewerStartedAt: this.viewerStartedAt,
      viewerActivityAt: this.viewer ? this.viewer.lastActivityAt || 0 : 0,
      viewerActivityCount: this.viewer ? this.viewer.activityCount || 0 : 0,
      viewerGameExitAt: this.lastViewerGameExit ? this.lastViewerGameExit.at : 0,
      sessionCapturedAt: this.session ? this.session.capturedAt : 0,
      sessionAgeSec: ageSec,
      flowId,
      ttlHintMs: this.ttlHintMs,
      joinedAt: this.joinedAt,
      lastError: this.lastError,
      sessionInfo: this.sessionInfo
        ? {
            host: this.sessionInfo.signalingHost,
            port: this.sessionInfo.forwardPort,
            aSessionId: this.sessionInfo.aSessionId,
            vSessionId: this.sessionInfo.vSessionId,
            cSessionId: this.sessionInfo.cSessionId
          }
        : null
    };
  }
}

module.exports = { MiguClient, decodeSession };
