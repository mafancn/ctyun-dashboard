'use strict';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const { vncManager } = require('../vnc_manager');
const { CloudphoneNativeClient } = require('./native_client');

const WORKER = path.join(__dirname, 'web_keepalive.py');
// 自动重启采用退避，避免浏览器缺失/无桌面环境时形成紧密重启风暴。
const RESTART_DELAYS_MS = [5000, 15000, 60000, 180000, 300000];
// Windows: STATUS_DLL_INIT_FAILED。Python 进程在初始化阶段就失败了，
// 重试通常无意义，必须让用户看到可诊断的错误而不是无限重启。
const WINDOWS_DLL_INIT_FAILED = 0xC0000142;

// 云手机状态在界面上必须显示中文，不能把 websocket_active / WS 等
// 内部状态名直接暴露给用户。
function cloudphoneWsStateLabel(state) {
  return {
    active: '连接活跃',
    websocket_active: '连接活跃',
    idle: '已连接（空闲）',
    websocket_idle: '已连接（空闲）',
    closed: '已断开',
    disconnected: '已断开',
    rotating: '轮换待命',
    instance_ready: '已进入云手机',
    iframe_loaded: '画面已加载',
    login_required: '等待登录'
  }[state] || '未知状态';
}

function cloudphonePhoneStatusLabel(status) {
  return { running: '运行中', offline: '离线' }[status] || '未知';
}

function describeExitCode(code) {
  if (code === WINDOWS_DLL_INIT_FAILED) {
    return '0xC0000142 STATUS_DLL_INIT_FAILED（Windows 无法初始化 Python 进程：多为内存/桌面堆紧张、杀软拦截或解释器无法启动）';
  }
  return `code=${code}`;
}

function shouldAutoRestart({ wasStopping, wasInteractive, code, keepAliveWanted, hasSavedSession, probeMode = false }) {
  // 巡检模式由 Node 协调器串行控制生命周期，任何自动重启都会破坏“全局仅一个 worker”。
  if (probeMode) return false;
  if (wasStopping || wasInteractive || !keepAliveWanted || !hasSavedSession) return false;
  // 2 = Python 明确上报缺少 Playwright；0xC0000142 = 进程根本没起来。
  return code !== 2 && code !== WINDOWS_DLL_INIT_FAILED;
}

// 有头查看租约：前端每 30 秒心跳续租；关闭 noVNC 标签或 3 分钟无心跳后自动回收。
const HEADFUL_LEASE_MS = Math.max(60000, (parseInt(process.env.CLOUDPHONE_HEADFUL_LEASE_SEC, 10) || 180) * 1000);
// 单次查看最长 2 小时，避免忘了关闭标签导致长期占用有头浏览器。
const HEADFUL_MAX_MS = Math.max(HEADFUL_LEASE_MS, (parseInt(process.env.CLOUDPHONE_HEADFUL_MAX_SEC, 10) || 7200) * 1000);

function computeViewerExpiry(nowMs, ttlMs, maxExpiresAt) {
  const next = Number(nowMs) + Math.max(1000, Number(ttlMs) || 0);
  const cap = Number(maxExpiresAt) || 0;
  return cap > 0 ? Math.min(next, cap) : next;
}

function viewerError(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

function sanitizeCloudPhone(item) {
  if (!item || typeof item !== 'object') return null;
  const phoneId = String(item.phoneId || '').trim();
  if (!phoneId) return null;
  const specification = item.specification || {};
  const setMeal = item.setMeal || {};
  const attributes = Array.isArray(item.instanceAttributes)
    ? item.instanceAttributes
      .filter(attr => attr && (attr.displayable === true || attr.displayable === 'true'))
      .map(attr => ({ name: String(attr.name || ''), code: String(attr.code || ''), value: String(attr.value || '') }))
    : [];
  return {
    phoneId,
    phoneName: String(item.phoneName || ''),
    platformType: String(item.platformType || '1'),
    lockStatus: item.lockStatus || 0,
    instanceStatus: item.instanceStatus == null ? null : item.instanceStatus,
    validStatus: String(item.validStatus || ''),
    // 试用/有效期展示用（TRY=试用；endTime 为套餐到期时间）。
    orderType: String(item.orderType || ''),
    startTime: String(item.startTime || ''),
    endTime: String(item.endTime || ''),
    specification: { type: String(specification.type || ''), name: String(specification.name || '') },
    setMeal: { type: String(setMeal.type || ''), title: String(setMeal.title || '') },
    attributes
  };
}

function isCloudphoneSessionUrl(value) {
  if (typeof value !== 'string' || !value) return false;
  try {
    const url = new URL(value);
    // 只接受移动云 C 端正式域名下的两种可恢复路由；根页面和一次性 iframe 凭证不算。
    return url.protocol === 'https:'
      && url.hostname === 'cloud.139.com'
      && /^#\/(?:instance|singleCloudApp)(?:[?/]|$)/.test(url.hash);
  } catch (error) {
    return false;
  }
}

function resolvePython() {
  if (process.env.CLOUDPHONE_PYTHON) {
    return { command: process.env.CLOUDPHONE_PYTHON, args: [] };
  }

  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const installRoot = path.join(process.env.LOCALAPPDATA, 'Programs', 'Python');
    try {
      const versions = fs.readdirSync(installRoot)
        .filter(name => /^Python3\d+$/.test(name))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const version of versions) {
        const candidate = path.join(installRoot, version, 'python.exe');
        if (fs.existsSync(candidate)) return { command: candidate, args: [] };
      }
    } catch (error) { /* Python may not be installed in the per-user location */ }
  }

  return { command: process.platform === 'win32' ? 'python' : 'python3', args: [] };
}

class CloudPhoneClient {
  constructor(account, { appendLog, saveConfig, probeLifecycle = false, onAuthRefreshed = null } = {}) {
    this.account = account;
    this.appendLog = appendLog || (() => {});
    this.saveConfig = saveConfig || (() => {});
    this.probeLifecycle = probeLifecycle === true;
    this.onAuthRefreshed = typeof onAuthRefreshed === 'function' ? onAuthRefreshed : null;
    this.workerRunning = false;
    this.process = null;
    this.restartTimer = null;
    this.restartAttempts = 0;
    this.pendingRequests = new Map();
    this.requestSeq = 0;
    this.screenshotInFlight = new Map();
    this.phonesInFlight = null;
    this.lastPhoneRefresh = 0;
    this.lastPhoneRefreshAttempt = 0;
    this.lastPhonesStatusSummary = '';
    this.interactiveLogin = false;
    // 面板内短信登录：浏览器保持无头，手机号/验证码由控制台表单提交。
    this.panelLogin = false;
    this.lastLoginResult = null;
    this.vncDisplay = '';
    this.workerMode = 'keepalive';
    this.lastWorkerReady = null;
    this.workerReadyWaiters = [];
    this.stopping = false;
    this.warnedMissingRoute = false;
    this.warnedProbeGuard = false;
    this.restartHeadlessAfterLogin = false;
    this.restartInteractiveAfterStop = false;
    this.restartPanelLogin = false;
    // 有头查看：账号独立显示 + kiosk 浏览器，租约到期/心跳中断后恢复无头保活。
    this.workerHeadful = false;
    this.workerGeneration = 0;
    this.headfulViewer = null;
    this.viewerStartPromise = null;
    this.headfulRecoveryTimer = null;
    // Node 原生保活：账号级 opt-in，只接管协调器驱动的 probe/action，
    // 登录/查看/有头仍走 Python 侧车。
    this.nativeKeepAlive = account.nativeKeepAlive === true;
    this.native = null;
    this.metrics = {
      status: 'offline',
      source: this.nativeKeepAlive ? 'native' : 'browser',
      // native 账号启动时就没有浏览器会话，不能显示“浏览器会话尚未启动”。
      sessionState: this.nativeKeepAlive ? 'native_idle' : 'stopped',
      sessionMessage: this.nativeKeepAlive ? '原生 API 保活待命' : '浏览器会话尚未启动',
      lastSocketActivity: null,
      hasSavedSession: !!(account.browserStorageState && account.browserSessionUrl),
      phoneId: account.browserPhoneId || '',
      phoneStatus: account.browserPhoneStatus || 'unknown',
      sessionCheckIntervalSec: account.sessionCheckIntervalSec || 3600,
      keepaliveMode: 'auto',
      rotationNextAt: 0,
      rotationPaused: false,
      rotationDwellSec: 120,
      independentReentrySec: 600,
      lastSessionCheck: null,
      lastKeepAlive: null,
      sliderState: 'idle',
      sliderMessage: '',
      phones: [],
      phonesUpdatedAt: null
    };
  }

  _setState(state, message, details = {}) {
    const changed = this.metrics.sessionState !== state || this.metrics.sessionMessage !== (message || '');
    this.metrics.sessionState = state;
    this.metrics.sessionMessage = message || '';
    if (details.lastSocketActivity !== undefined) {
      this.metrics.lastSocketActivity = details.lastSocketActivity;
    }
    if (details.phoneId !== undefined) this.metrics.phoneId = details.phoneId || '';
    if (details.phoneStatus !== undefined) this.metrics.phoneStatus = details.phoneStatus || 'unknown';
    if (details.sessionCheckIntervalSec !== undefined) {
      this.metrics.sessionCheckIntervalSec = details.sessionCheckIntervalSec;
    }
    if (details.keepaliveMode !== undefined) this.metrics.keepaliveMode = details.keepaliveMode;
    if (details.rotationNextAt !== undefined) this.metrics.rotationNextAt = details.rotationNextAt;
    if (details.rotationPaused !== undefined) this.metrics.rotationPaused = details.rotationPaused === true;
    if (details.rotationDwellSec !== undefined) this.metrics.rotationDwellSec = details.rotationDwellSec;
    if (details.independentReentrySec !== undefined) this.metrics.independentReentrySec = details.independentReentrySec;
    if (state === 'websocket_active') {
      // 只有真正观察到 WebSocket 帧活动才清零退避，避免"刚启动就崩溃"无限重置。
      this.restartAttempts = 0;
    }
    // 首次进入实例 / WS 恢复后自动发现名下云手机；失败每 60 秒重试，成功后 10 分钟刷新。
    if ((state === 'websocket_active' || state === 'instance_ready')
        && !this.stopping && this.workerRunning && this.workerMode !== 'probe') {
      const now = Date.now();
      if (now - (this.lastPhoneRefresh || 0) > 10 * 60 * 1000 &&
          now - (this.lastPhoneRefreshAttempt || 0) > 60 * 1000) {
        this.lastPhoneRefreshAttempt = now;
        this.refreshPhones().catch(() => {});
      }
    }
    // 原生保活没有 WebSocket，native_ready 同样代表“在线/就绪”。
    this.metrics.status = ['websocket_active', 'websocket_idle', 'instance_ready', 'native_ready'].includes(state)
      ? 'online'
      : 'offline';
    if (changed) {
      this.appendLog(
        'CLOUDPHONE',
        `[${this.account.name || this.account.user}] ${message || state}`,
        state === 'error' ? 'error' : 'info',
        this.account.name,
        'cloudphone'
      );
    }
  }

  /** 账号是否选择 Node 原生保活（只影响协调器驱动的 probe/action）。 */
  _isNativeAccount() {
    return this.account.nativeKeepAlive === true;
  }

  _nativeWorkerRunning() {
    return !!(this.native && this.native.running);
  }

  _ensureNative() {
    if (!this.native) {
      this.native = new CloudphoneNativeClient({
        account: this.account,
        appendLog: this.appendLog,
        saveConfig: this.saveConfig
      });
    }
    this.native.account = this.account;
    return this.native;
  }

  updateAccount(account) {
    if (account) this.account = account;
    if (this.native) this.native.account = this.account;
  }

  /** 热切换：账号复用同一个 CloudPhoneClient，不能只靠构造参数。 */
  setNativeEnabled(enabled) {
    const next = enabled === true;
    this.nativeKeepAlive = next;
    this.metrics.source = next ? 'native' : 'browser';
    if (!next) {
      this._stopNativeWorker('已关闭原生 API 保活');
      return false;
    }
    // 原生账号绝不能再被任何路径恢复成常驻浏览器。
    this.probeLifecycle = true;
    if (!this.workerRunning && !this.process) {
      this._setState('native_idle', '原生 API 保活待命');
    }
    return true;
  }

  /** 协调器管理模式（hourly / native）与常驻浏览器模式互斥。 */
  setManagedByCoordinator(enabled) {
    this.probeLifecycle = enabled === true;
    if (!enabled && !this.nativeKeepAlive) {
      this.metrics.source = 'browser';
    }
    return this.probeLifecycle;
  }

  _startNativeWorker(mode = 'probe') {
    if (this.process) {
      // 查看/登录浏览器仍占用账号时，不允许原生探针并发刷新同一实例的 auth。
      this._setState('error', '浏览器会话仍在使用该账号，原生保活暂不启动');
      return false;
    }
    this.stopping = false;
    this.workerMode = mode;
    this.workerRunning = true;
    this.lastWorkerReady = null;
    this._rejectReadyWaiters('原生保活已启动');
    const driver = this._ensureNative();
    const ready = driver.start({ mode });
    this.lastWorkerReady = ready;
    if (ready.loginRequired) {
      this._setState('login_required', ready.message || '登录态已失效，请重新登录');
    } else {
      this._setState('native_ready', '原生 API 保活待命');
    }
    return true;
  }

  _stopNativeWorker(message = '原生 API 保活已停止') {
    const hadNative = this._nativeWorkerRunning();
    if (this.native) this.native.stop();
    if (hadNative || this.workerRunning) {
      // 协调器每轮探针结束都会停 worker；对原生账号这是“待命”，不是故障/关闭。
      const coordinatorIdle = this.nativeKeepAlive && this.workerMode === 'probe';
      this.workerRunning = false;
      this.lastWorkerReady = null;
      this._rejectReadyWaiters(message);
      if (coordinatorIdle) {
        this._setState('native_idle', '原生 API 保活待命');
      } else {
        this._setState('stopped', message);
      }
    }
    return hadNative;
  }

  _writeCommand(child, payload) {
    if (!child || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
    try {
      child.stdin.write(JSON.stringify(payload) + '\n');
      return true;
    } catch (error) {
      return false;
    }
  }

  _clearRestartTimer() {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  _rejectPendingRequests(message) {
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
    }
    this.pendingRequests.clear();
    this.screenshotInFlight.clear();
  }

  _rejectReadyWaiters(message) {
    for (const waiter of this.workerReadyWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
    }
  }

  waitForWorkerReady(timeoutMs = 90000) {
    if (this.lastWorkerReady) return Promise.resolve(this.lastWorkerReady);
    if (!this.process || !this.workerRunning) {
      return Promise.reject(new Error('浏览器会话未运行'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.workerReadyWaiters = this.workerReadyWaiters.filter(item => item.timer !== timer);
        reject(new Error('等待浏览器侧车就绪超时'));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this.workerReadyWaiters.push({ resolve, reject, timer });
    });
  }

  _request(command, timeoutMs = 5000) {
    if (!this.process || !this.workerRunning) {
      return Promise.reject(new Error('浏览器会话未运行'));
    }
    const child = this.process;
    const requestId = `${Date.now()}_${++this.requestSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new Error('浏览器侧车响应超时'));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this.pendingRequests.set(requestId, { resolve, reject, timer });
      if (!this._writeCommand(child, { ...command, requestId })) {
        clearTimeout(timer);
        this.pendingRequests.delete(requestId);
        reject(new Error('无法向浏览器侧车发送指令'));
      }
    });
  }

  setRotationPaused(paused) {
    if (this.process && this.workerRunning) {
      this._writeCommand(this.process, { command: paused ? 'pause_rotation' : 'resume_rotation' });
    }
  }

  setRotationDwell(seconds) {
    const parsed = parseInt(seconds, 10);
    const normalized = Number.isFinite(parsed) && parsed > 0 ? Math.max(30, parsed) : 0;
    if (normalized > 0) this.metrics.rotationDwellSec = normalized;
    if (this.process && this.workerRunning) {
      this._writeCommand(this.process, { command: 'set_rotation_dwell', seconds: normalized });
    }
    return normalized;
  }

  setIndependentReentry(seconds) {
    const hasValue = seconds !== null && seconds !== undefined && seconds !== '';
    const parsed = hasValue ? parseInt(seconds, 10) : null;
    const normalized = hasValue && Number.isFinite(parsed)
      ? (parsed === 0 ? 0 : Math.max(30, parsed))
      : null;
    if (normalized !== null) this.metrics.independentReentrySec = normalized;
    if (this.process && this.workerRunning) {
      this._writeCommand(this.process, { command: 'set_independent_reentry', seconds: normalized });
    }
    return normalized;
  }

  requestScreenshot(phoneId = '') {
    // 画面轮询可能重叠；按 phoneId 复用同一帧的在途请求，避免把侧车塞满。
    const key = String(phoneId || '');
    if (this.screenshotInFlight.has(key)) return this.screenshotInFlight.get(key);
    // 12 秒：自动进入云手机/页面跳转期间主循环可能被 page.goto 占用，
    // 8 秒会在首次进入实例时频繁超时；12 秒覆盖大多数首帧加载。
    const promise = this._request({ command: 'screenshot', phoneId: key }, 12000)
      .finally(() => { this.screenshotInFlight.delete(key); });
    this.screenshotInFlight.set(key, promise);
    return promise;
  }

  sendClick(x, y, phoneId = '') {
    return this._request({ command: 'click', phoneId: String(phoneId || ''), x, y }, 5000);
  }

  sendSwipe(x1, y1, x2, y2, durationMs = 300, phoneId = '') {
    return this._request({
      command: 'swipe',
      phoneId: String(phoneId || ''),
      x1,
      y1,
      x2,
      y2,
      durationMs
    }, 5000);
  }

  sendText(text, phoneId = '') {
    // 内置浏览器登录：向页面当前聚焦元素输入文本（手机号/验证码）。
    return this._request({
      command: 'type',
      phoneId: String(phoneId || ''),
      text: String(text || '').slice(0, 500)
    }, 20000);
  }

  sendKey(key, phoneId = '') {
    // 内置浏览器登录：回车提交、退格修正等按键。
    return this._request({
      command: 'key',
      phoneId: String(phoneId || ''),
      key: String(key || '')
    }, 5000);
  }

  solveSlider() {
    // 登录页「安全验证」滑块拼图自动完成；换图重试可能需要十几秒。
    return this._request({ command: 'solve_slider' }, 120000);
  }

  sendLoginSmsCode(phone) {
    // 面板内短信登录：后台无头浏览器填写手机号并触发站点短信接口。
    // 站点风控脚本可能占用页面主线程约 3 分钟，Python 侧上限 360 秒，这里再留余量。
    return this._request({ command: 'sms_send', phone: String(phone || '') }, 420000);
  }

  submitLoginSmsCode(phone, code) {
    return this._request({
      command: 'sms_login',
      phone: String(phone || ''),
      code: String(code || '')
    }, 45000);
  }

  getLoginStatus() {
    return {
      running: this.workerRunning === true,
      interactiveLogin: this.interactiveLogin === true,
      panelLogin: this.panelLogin === true,
      sessionState: this.metrics.sessionState || 'stopped',
      sessionMessage: this.metrics.sessionMessage || '',
      // 原生保活只需要 storageState（nToken/cookie），恢复地址不是必需。
      hasSavedSession: this._isNativeAccount()
        ? !!this.account.browserStorageState
        : !!(this.account.browserStorageState && this.account.browserSessionUrl),
      sliderState: this.metrics.sliderState || 'idle',
      sliderMessage: this.metrics.sliderMessage || '',
      lastLoginResult: this.lastLoginResult
    };
  }

  sendPowerAction(action, target = {}) {
    if (this._isNativeAccount()) {
      return this._ensureNative()
        .powerAction(action, {
          phoneId: target.phoneId || this.account.browserPhoneId || '',
          platformType: target.platformType || '1'
        })
        .then(result => ({
          ok: result.ok === true,
          message: result.message || '',
          status: result.status || '',
          data: result.data || null
        }));
    }
    // 开机包含 instancePrepareV2 + 页面刷新，给足 90 秒。
    return this._request({
      command: 'power',
      action,
      phoneId: target.phoneId || '',
      platformType: target.platformType || ''
    }, 90000);
  }

  /**
   * viewer 启动前预取原生会话（deviceToken / signaling_url / roomSession / deviceId），
   * 供 Python viewer 直接调用 CloudPhoneClient.player.open()，绕过 H5 getAuthParams 的时序竞态。
   * 失败返回 null，由 H5 自己的 getAuthParams 兜底。
   */
  async fetchNativeViewerSession(phoneId, platformType = '1') {
    if (!this._isNativeAccount()) return null;
    const target = String(phoneId || '').trim();
    if (!target) return null;
    try {
      const driver = this._ensureNative();
      const result = await driver.instanceAuth(target, {
        platformType: String(platformType || '1')
      });
      const session = result && result.session ? result.session : null;
      if (!result || !result.ok || !session || !session.deviceToken
          || !session.signalingUrl || !session.resourceDeviceId) {
        return null;
      }
      return {
        phoneId: target,
        boxid: session.resourceDeviceId,
        token: session.deviceToken,
        roomsession: session.roomSession || '',
        signaling_url: session.signalingUrl,
        capturedAt: Date.now()
      };
    } catch (error) {
      return null;
    }
  }

  listPhones({ forceBrowser = false } = {}) {
    if (this._isNativeAccount() && !forceBrowser) {
      return this._ensureNative().listPhones().then(result => {
        const phones = (result.phones || []).map(sanitizeCloudPhone).filter(Boolean);
        // 原生账号没有浏览器侧车的 phones_status，必须把列表回写到 metrics，
        // 否则账号视图拿不到规格/套餐/有效期，只能显示精简的 knownPhones。
        if (result.ok && phones.length) {
          this.metrics.phones = phones;
          this.metrics.phonesUpdatedAt = Date.now();
        }
        return {
          ok: result.ok === true,
          message: result.message || '',
          sessionExpired: result.sessionExpired === true,
          clockSkew: result.clockSkew === true,
          transient: result.transient === true,
          phones
        };
      });
    }
    return this._request({ command: 'list_phones' }, 30000);
  }

  listPhonesForProbe({ forceBrowser = false } = {}) {
    return this.listPhones({ forceBrowser })
      .then(result => ({
        ok: result && result.ok === true,
        message: (result && result.message) || '',
        // 原生驱动的列表鉴权失败是账号级信号；不能让协调器把它当普通网络错误重试。
        sessionExpired: result && result.sessionExpired === true,
        // 本机时间与平台不同步时，所有签名请求都会被拒；必须与网络错误区分开。
        clockSkew: result && result.clockSkew === true,
        transient: result && result.transient === true,
        phones: result && Array.isArray(result.phones)
          ? (this._isNativeAccount() && !forceBrowser
            // 原生 listPhones 已 sanitize；再洗一次会把 attributes 清空。
            ? result.phones.filter(Boolean)
            : result.phones.map(sanitizeCloudPhone).filter(Boolean))
          : []
      }))
      .catch(error => ({ ok: false, message: error.message || '获取云手机列表失败', phones: [] }));
  }

  probePhone(phoneId, platformType = '1', { forcePowerOn = false, timeoutMs = 210000, lockStatus = 0 } = {}) {
    const normalizedPhoneId = String(phoneId || '').trim();
    if (!normalizedPhoneId) return Promise.reject(new Error('phoneId 不能为空'));
    if (this._isNativeAccount()) {
      return this._ensureNative().probePhone(normalizedPhoneId, String(platformType || '1'), {
        forcePowerOn: forcePowerOn === true,
        // 冷启动（关机状态 1）实测约 11 秒；关机过渡最长约 80 秒，平台繁忙时
        // 首次 prepare 可能被忽略。等待窗口必须覆盖整个过渡期：120 秒是原生驱动
        // 的上限（native_client 会夹到 120000），比旧的 90 秒更能容忍平台抖动。
        readyTimeoutMs: 120000,
        phone: (this.native && Array.isArray(this.native.lastList))
          ? (this.native.lastList.find(item => String(item.phoneId) === normalizedPhoneId) || null)
          : null
      }).then(result => {
        if (result && result.sessionExpired) {
          this._setState('login_required', result.message || '登录态已失效，请重新登录');
        }
        if (result) {
          this.metrics.phoneId = normalizedPhoneId;
          // prepareProgress=0 表示平台已就绪；其余（1/2/3）按未运行展示。
          if (result.prepareProgress != null && String(result.prepareProgress) !== '') {
            this.metrics.phoneStatus = String(result.prepareProgress) === '0' ? 'running' : 'offline';
          }
        }
        return result;
      });
    }
    return this.probePhoneBrowser(normalizedPhoneId, platformType, {
      forcePowerOn,
      timeoutMs,
      lockStatus
    });
  }

  /**
   * 强制走浏览器 H5 巡检（即使账号是原生保活）。混合模式下由协调器调用：
   * 原生 API 负责 prepare/续期，浏览器负责真实进入云机内部的确认。
   */
  probePhoneBrowser(phoneId, platformType = '1', { forcePowerOn = false, timeoutMs = 210000, lockStatus = 0 } = {}) {
    const target = String(phoneId || '').trim();
    if (!target) return Promise.reject(new Error('phoneId 不能为空'));
    return this._request({
      command: 'probe_one',
      phoneId: target,
      platformType: String(platformType || '1'),
      lockStatus: String(lockStatus == null ? '0' : lockStatus),
      forcePowerOn: forcePowerOn === true
    // 浏览器巡检进入云机后还会保持 10 秒再关闭；请求超时预留 30 秒覆盖保持窗口，
    // 避免 Node 在侧车 dwell 期间提前断开，同时不把失败请求拖太久。
    }, Math.max(60000, timeoutMs) + 30000);
  }

  /**
   * 后台原生 API 保活：浏览器巡检的补充链路（prepare + 每机 auth）。
   * 不启动浏览器，失败只作为日志，不改变浏览器巡检的成功判定。
   */
  nativeKeepAliveProbe(phoneId, platformType = '1', { readyTimeoutMs = 15000 } = {}) {
    const target = String(phoneId || '').trim();
    if (!target) return Promise.resolve({ ok: false, source: 'native', message: 'phoneId 不能为空' });
    try {
      const driver = this._ensureNative();
      // 【2026-11-18 修复】原生探针是独立的一次性调用，不走 _startNativeWorker；
      // 而 driver.stop() 会把 stopped 永久置 true（浏览器巡检接管账号、协调器收尾都会调）。
      // 结果：只要该账号被浏览器巡检接管过一次，此后每次 probePhone 都在 callApi
      // 入口直接返回「原生 API 请求已中止」——原生链被永久判死（现场：所有原生账号
      // 100% 命中该文案）。
      // 【2026-11-24 修复】原条件还额外要求 `!this.process`，但巡检过程中浏览器
      // worker 往往还没退干净（this.process 非空），复位被跳过 → 原生 prepare 从未
      // 真正下发 → 手机在平台侧保持关机/离线，随后 H5 重进必然「等待平台连接超时」。
      // start() 只重置标志并本地 readAuth()（不发网络请求、不刷新 auth），与浏览器
      // 会话并发是安全的；只有客户端正在停止时才跳过。
      if (driver.stopped && !this.stopping) {
        driver.start({ mode: 'probe' });
      }
      return driver.probePhone(target, String(platformType || '1'), {
        readyTimeoutMs: Math.min(Math.max(Number(readyTimeoutMs) || 15000, 5000), 120000)
      }).then(result => ({ ...result, source: 'native' }))
        .catch(error => ({
          ok: false,
          source: 'native',
          message: error && error.message ? error.message : '原生保活请求失败'
        }));
    } catch (error) {
      return Promise.resolve({
        ok: false,
        source: 'native',
        message: error && error.message ? error.message : '原生保活初始化失败'
      });
    }
  }

  refreshPhones() {
    if (this.phonesInFlight) return this.phonesInFlight;
    if (!this.workerRunning) return Promise.resolve(this.metrics.phones || []);
    this.phonesInFlight = this.listPhones()
      .then(result => {
        if (result && result.ok && Array.isArray(result.phones)) {
          const previousStates = new Map((this.metrics.phones || []).map(p => [String(p.phoneId), p]));
          const sanitized = result.phones.map(sanitizeCloudPhone).filter(Boolean).map(phone => {
            const previous = previousStates.get(String(phone.phoneId));
            return previous
              ? { ...phone, wsState: previous.wsState, lastSocketActivity: previous.lastSocketActivity, isPrimary: previous.isPrimary }
              : phone;
          });
          this.metrics.phones = sanitized;
          this.metrics.phonesUpdatedAt = Date.now();
          this.lastPhoneRefresh = Date.now();
          return sanitized;
        }
        return this.metrics.phones || [];
      })
      .catch(() => this.metrics.phones || [])
      .finally(() => { this.phonesInFlight = null; });
    return this.phonesInFlight;
  }

  selectPhone(phoneId, platformType = '1', { persist = true, lockStatus = 0 } = {}) {
    const normalizedPhoneId = String(phoneId || '').trim();
    if (!normalizedPhoneId) return Promise.reject(new Error('phoneId 不能为空'));
    const normalizedPlatformType = String(platformType || '1');
    const normalizedLockStatus = String(lockStatus) === '1' ? '1' : '0';
    const sessionUrl = `https://cloud.139.com/#/instance?phoneId=${encodeURIComponent(normalizedPhoneId)}&lockStatus=${normalizedLockStatus}&platformType=${encodeURIComponent(normalizedPlatformType)}`;
    return this._request({
      command: 'select_phone',
      phoneId: normalizedPhoneId,
      platformType: normalizedPlatformType,
      sessionUrl
    }, 90000).then(result => {
      if (result && result.ok) {
        this.metrics.phoneId = normalizedPhoneId;
        if (persist) {
          this.account.browserPhoneId = normalizedPhoneId;
          this.account.browserSessionUrl = sessionUrl;
          this.lastPhoneRefresh = 0;
          try { this.saveConfig(); } catch (error) { /* 配置保存失败由上层日志体现 */ }
        }
      }
      return result;
    });
  }

  setSessionCheckInterval(seconds) {
    const normalized = Math.max(60, parseInt(seconds, 10) || 3600);
    this.metrics.sessionCheckIntervalSec = normalized;
    if (this.process && this.workerRunning) {
      this._writeCommand(this.process, { command: 'set_interval', seconds: normalized });
    }
    return normalized;
  }

  _scheduleRestart(code, signal) {
    // hourly 重进账号由协调器管理生命周期，绝不能走常驻退避重启。
    if (this.probeLifecycle) return;
    // 没有加密保存的登录态时，后台重启也无法恢复会话，交给用户手动重新登录。
    if (!this.account.browserStorageState) return;
    if (this.restartAttempts >= RESTART_DELAYS_MS.length) {
      this._setState(
        'error',
        `浏览器侧车连续异常退出（code=${code}, signal=${signal || 'none'}），已停止自动重启；请手动点「重新登录 / 更新登录态」`
      );
      return;
    }
    const delay = RESTART_DELAYS_MS[this.restartAttempts];
    this.restartAttempts += 1;
    this._setState(
      'restarting',
      `浏览器侧车异常退出（code=${code}, signal=${signal || 'none'}），${Math.round(delay / 1000)} 秒后自动重启（第 ${this.restartAttempts}/${RESTART_DELAYS_MS.length} 次）`
    );
    this._clearRestartTimer();
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.account.enabled === false || this.account.features?.keepAlive === false) return;
      this.startKeepAliveWorker({ automatic: true });
    }, delay);
    if (this.restartTimer.unref) this.restartTimer.unref();
  }

  startKeepAliveWorker({ interactiveLogin = false, automatic = false, forceRestart = false, mode = 'keepalive', display = '', headful = false, sessionUrl = '', panelLogin = false, nativeSession = null, forceBrowser = false } = {}) {
    const workerMode = ['keepalive', 'probe', 'viewer', 'login', 'action'].includes(mode) ? mode : 'keepalive';
    if (workerMode === 'login') interactiveLogin = true;
    // 面板内短信登录：需要交互式登录状态机（自动进入云手机），但浏览器无头运行。
    if (panelLogin) interactiveLogin = true;
    // 原生保活账号：probe/action 由 Node 驱动；登录/查看/有头仍交给 Python。
    // 任何 keepalive 请求都必须拒绝，避免把浏览器重新变回常驻。
    // 混合保活：原生账号的巡检也必须拉起浏览器 H5 巡视（浏览器确认进入 + 原生
    // API 兜底），不能在这里走原生 worker 分支把浏览器巡检吞掉。
    if (this._isNativeAccount() && !forceBrowser) {
      const browserMode = interactiveLogin || headful || workerMode === 'viewer';
      if (browserMode) {
        // 查看/登录必须独占实例：先停原生驱动，再落回 Python 启动流程。
        if (this._nativeWorkerRunning()) this._stopNativeWorker('浏览器会话接管账号');
      } else if (workerMode === 'probe' || workerMode === 'action') {
        return this._startNativeWorker(workerMode);
      } else if (workerMode === 'keepalive') {
        if (!this.warnedProbeGuard) {
          this.warnedProbeGuard = true;
          this.appendLog(
            'CLOUDPHONE',
            `[${this.account.name || this.account.user}] 该账号为原生 API 保活模式，已忽略常驻浏览器启动请求`,
            'info',
            this.account.name,
            'cloudphone'
          );
        }
        return false;
      }
    }
    // hourly 重进账号的 worker 只能由 Node 协调器按到期时间拉起。这里必须拒绝
    // 常驻保活，否则启用开关、重新登录、旧定时器等任何一条路径都会把浏览器
    // 重新变回 24 小时常驻。
    if (this.probeLifecycle && workerMode === 'keepalive' && !interactiveLogin) {
      if (!this.warnedProbeGuard) {
        this.warnedProbeGuard = true;
        this.appendLog(
          'CLOUDPHONE',
          `[${this.account.name || this.account.user}] 该账号为每小时重进模式，已忽略常驻保活启动请求`,
          'info',
          this.account.name,
          'cloudphone'
        );
      }
      return false;
    }
    // 【2026-11-04 用户要求】移动云手机恢复浏览器 H5 巡检：每台云机打开独立 H5 深链，
    // 自动点重试/重进，只有真正进入云机内部（画面校验通过）才算保活成功。
    // 原生 API 保活仍保留为账号级 opt-in；非原生账号的 probe/action/viewer 都允许启动浏览器。
    // 常驻 keepalive 仍由上面的 probeLifecycle 守卫拦下，避免 hourly 账号变回常驻。
    // 每账号独立 noVNC 显示：有头查看/交互式登录使用账号自己的 Xvfb；无头保活仍用容器默认显示
    if (display) this.vncDisplay = display;
    const coordinatorManaged = workerMode === 'probe' || workerMode === 'viewer' || workerMode === 'action';
    if (this.workerRunning) {
      if (forceRestart) {
        // 手动“重连/重新登录”：先按当前模式停掉，再按请求的模式重启。
        this.restartHeadlessAfterLogin = !interactiveLogin && !coordinatorManaged;
        this.restartInteractiveAfterStop = interactiveLogin;
        this.restartPanelLogin = panelLogin === true;
        this.stopKeepAliveWorker();
        return;
      }
      if (interactiveLogin && !this.interactiveLogin) {
        this.restartInteractiveAfterStop = true;
        this.restartPanelLogin = panelLogin === true;
        this.stopKeepAliveWorker();
      }
      return false;
    }
    // 上一个进程尚未 exit：拒绝并发 spawn，保证全局只有一个 Chromium。
    if (this.process) {
      this.appendLog(
        'CLOUDPHONE',
        `[${this.account.name || this.account.user}] 上一轮浏览器会话尚未退出，暂不启动新的 worker`,
        'warning',
        this.account.name,
        'cloudphone'
      );
      return false;
    }
    this._clearRestartTimer();
    if (this.headfulRecoveryTimer) {
      clearTimeout(this.headfulRecoveryTimer);
      this.headfulRecoveryTimer = null;
    }
    // 非查看 worker 启动时清掉残留租约，避免查看状态挂在一个已经换掉的进程上。
    if (!headful && this.headfulViewer) this._clearHeadfulLease('superseded');
    this.stopping = false;
    this.workerMode = workerMode;
    this.lastWorkerReady = null;
    this._rejectReadyWaiters('浏览器会话已重新启动');
    this.restartHeadlessAfterLogin = false;
    this.restartInteractiveAfterStop = false;
    this.restartPanelLogin = false;
    if (!automatic) {
      this.restartAttempts = 0;
      this.warnedMissingRoute = false;
    }
    // 侧车重启后 Python 内的多机页面注册表是空的，必须重新拉列表并重建后台页面。
    this.lastPhoneRefresh = 0;
    this.lastPhoneRefreshAttempt = 0;
    this.workerRunning = true;
    this.interactiveLogin = interactiveLogin;
    this.panelLogin = panelLogin === true;
    this.workerHeadful = headful === true;
    this._setState('starting', automatic ? '正在自动重启本机浏览器会话' : '正在启动本机浏览器会话');

    const python = resolvePython();
    const childEnv = { ...process.env, PYTHONUTF8: process.env.PYTHONUTF8 || '1', PYTHONIOENCODING: 'utf-8' };
    // 防止从长驻服务进程继承损坏的 Python 启动变量；解释器会自行定位标准库。
    delete childEnv.PYTHONHOME;
    delete childEnv.PYTHONSTARTUP;
    delete childEnv.PYTHONEXECUTABLE;
    // 有头查看/交互式登录渲染到账号自己的 Xvfb，noVNC 可按 token 只看到该账号
    if ((this.interactiveLogin || this.workerHeadful) && this.vncDisplay) {
      childEnv.DISPLAY = this.vncDisplay;
    }
    const child = spawn(python.command, [...python.args, '-u', WORKER], {
      cwd: __dirname,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
      // POSIX 下建立独立进程组，停止时能连同 Playwright driver/Chromium 一起回收。
      detached: process.platform !== 'win32',
      // 侧车只通过 stdin/stdout 通信，不需要控制台。CREATE_NO_WINDOW 让它完全
      // 脱离父进程的控制台：本机 PowerShell 控制台曾出现 GB18030 崩溃，退化后
      // 子进程会以 STATUS_DLL_INIT_FAILED (0xC0000142) 死在 DLL 初始化阶段。
      windowsHide: true
    });
    this.process = child;
    this.workerGeneration += 1;
    // 每个 child 独立保存 exit Promise：即使 this.process 已被新 child 替换，
    // 旧 child 的 waiter 也必须能 resolve，否则协调器会永久等锁。
    let resolveChildExit;
    child.__cloudphoneExitPromise = new Promise(resolve => { resolveChildExit = resolve; });
    child.once('exit', (code, signal) => resolveChildExit({ code, signal }));
    child.once('error', error => resolveChildExit({ code: null, signal: null, error }));
    this.appendLog(
      'CLOUDPHONE',
      `[${this.account.name || this.account.user}] Python 侧车解释器: ${python.command}`,
      'info',
      this.account.name,
      'cloudphone'
    );

    // 子进程退出后再写 stdin 会触发 EPIPE；没有 error 监听时 Node 会把它升级成
    // 未捕获异常，直接打崩整个 dashboard。
    child.stdin.on('error', () => {});

    let storageState = null;
    if (!interactiveLogin && this.account.browserStorageState) {
      try { storageState = JSON.parse(this.account.browserStorageState); } catch (error) {
        this._setState('error', '本地加密登录态格式无效，请重新登录');
      }
    }

    readline.createInterface({ input: child.stdout }).on('line', line => {
      if (this.process !== child) return;
      let event;
      try { event = JSON.parse(line); } catch (error) {
        this._setState('error', `浏览器侧车输出无法解析（${line.length} 字节）`);
        return;
      }
      if (event.event === 'screenshot_result' || event.event === 'input_result' || event.event === 'power_result' || event.event === 'phones_result' || event.event === 'phone_selected' || event.event === 'probe_result' || event.event === 'login_result') {
        if (event.event === 'login_result') {
          this.lastLoginResult = {
            ok: event.ok === true,
            message: event.message || '',
            loggedIn: event.loggedIn === true,
            at: Date.now()
          };
        }
        const pending = this.pendingRequests.get(event.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingRequests.delete(event.requestId);
          if (event.error) pending.reject(new Error(event.error));
          else pending.resolve(event);
        }
        return;
      }
      if (event.event === 'worker_ready') {
        this.lastWorkerReady = event;
        for (const waiter of this.workerReadyWaiters.splice(0)) {
          clearTimeout(waiter.timer);
          waiter.resolve(event);
        }
        return;
      }
      if (event.event === 'probe_progress') {
        // 只保留阶段信息；错误文案可能含 URL/查询串，不放进对外 liveMetrics。
        this.metrics.probeProgress = {
          requestId: event.requestId,
          phoneId: event.phoneId,
          phase: event.phase,
          at: Date.now()
        };
        return;
      }
      if (event.event === 'probe_aborted') {
        this.metrics.probeProgress = null;
        this.appendLog(
          'CLOUDPHONE',
          `[${this.account.name || this.account.user}] 巡检已中止${event.phoneId ? '（phoneId=' + event.phoneId + '）' : ''}`,
          'warning',
          this.account.name,
          'cloudphone'
        );
        return;
      }
      if (event.event === 'phone_session_saved') {
        // 每台云手机独立的 user/instance/auth 结果：只加密落盘，绝不写日志。
        const phoneId = String(event.phoneId || '').trim();
        const session = event.session && typeof event.session === 'object' ? event.session : null;
        if (phoneId && session && session.deviceToken) {
          let map = {};
          try {
            map = typeof this.account.cloudphonePhoneSessions === 'string'
              ? JSON.parse(this.account.cloudphonePhoneSessions || '{}')
              : (this.account.cloudphonePhoneSessions || {});
          } catch (error) {
            map = {};
          }
          if (!map || typeof map !== 'object') map = {};
          map[phoneId] = {
            phoneId,
            platformType: String(session.platformType || map[phoneId]?.platformType || '1'),
            lockStatus: String(session.lockStatus || map[phoneId]?.lockStatus || '0'),
            deviceToken: String(session.deviceToken || ''),
            resourceToken: String(session.resourceToken || ''),
            resourceDeviceId: String(session.resourceDeviceId || ''),
            signalingUrl: String(session.signalingUrl || ''),
            capturedAt: Number(session.capturedAt) || Date.now()
          };
          this.account.cloudphonePhoneSessions = JSON.stringify(map);
          try { this.saveConfig(); } catch (error) {
            this._setState('error', `云手机 auth token 加密保存失败: ${error.message}`);
          }
        }
        return;
      }
      if (event.event === 'session_saved' && event.storageState && typeof event.storageState === 'object') {
        const probeWorker = this.workerMode === 'probe';
        const nextStorageState = JSON.stringify(event.storageState);
        const nextSessionUrl = isCloudphoneSessionUrl(event.sessionUrl) ? event.sessionUrl : '';
        const nextPhoneId = String(event.phoneId || '');
        let changed = nextStorageState !== (this.account.browserStorageState || '');

        this.account.browserStorageState = nextStorageState;
        if (!probeWorker && nextSessionUrl && nextSessionUrl !== this.account.browserSessionUrl) {
          this.account.browserSessionUrl = nextSessionUrl;
          changed = true;
        }
        if (!probeWorker && nextPhoneId && nextPhoneId !== this.account.browserPhoneId) {
          this.account.browserPhoneId = nextPhoneId;
          changed = true;
        }
        this.metrics.phoneId = probeWorker
          ? (this.account.browserPhoneId || '')
          : (nextPhoneId || this.account.browserPhoneId || '');
        this.metrics.hasSavedSession = !!(this.account.browserStorageState && this.account.browserSessionUrl);
        if (changed) {
          try { this.saveConfig(); } catch (error) {
            this._setState('error', `登录态已获取但加密保存失败: ${error.message}`);
          }
        }
        if (this._isNativeAccount()) {
          // 登录只用来刷新 nToken/cookie；原生账号登录完成后不得再拉起任何浏览器 worker。
          if (this.native) this.native.invalidateAuth();
          this.restartHeadlessAfterLogin = false;
          this.restartInteractiveAfterStop = false;
          if (this.interactiveLogin) {
            this.stopKeepAliveWorker();
            if (typeof this.onAuthRefreshed === 'function') {
              try { this.onAuthRefreshed(this.account.id); } catch (error) { /* 下一轮巡检会兜底 */ }
            }
          }
        } else if (this.interactiveLogin && !this.stopping && this.account.browserSessionUrl) {
          this.restartHeadlessAfterLogin = true;
          this.stopKeepAliveWorker();
        } else if (this.interactiveLogin && !this.stopping && !this.warnedMissingRoute) {
          this.warnedMissingRoute = true;
          this._setState('login_required', '登录态已保存，但当前页面不是可恢复的云手机路由；请停留在云手机页面后重试');
        }
      } else if (event.event === 'status') {
        this._setState(event.state || 'unknown', event.message, event);
      } else if (event.event === 'session_check') {
        if (event.phoneId) this.metrics.phoneId = String(event.phoneId);
        if (event.phoneStatus) this.metrics.phoneStatus = event.phoneStatus;
        this.metrics.lastSessionCheck = Date.now();
        const reason = event.reason === 'rotation' ? '轮换进入' : event.reason === 'startup' ? '启动' : '定时';
        this.appendLog(
          'CLOUDPHONE',
          `[${this.account.name || this.account.user}] 会话巡检（${reason}）: phoneId=${event.phoneId || '-'}，云手机状态 ${cloudphonePhoneStatusLabel(event.phoneStatus)}`,
          'info',
          this.account.name,
          'cloudphone'
        );
      } else if (event.event === 'reentry_click') {
        if (event.phoneId) this.metrics.phoneId = String(event.phoneId);
        this.appendLog(
          'CLOUDPHONE',
          `[${this.account.name || this.account.user}] 已自动点击页面重连入口: ${event.selector || 'unknown'}`,
          'info',
          this.account.name,
          'cloudphone'
        );
      } else if (event.event === 'connection_error_dialog') {
        if (event.phoneId) this.metrics.phoneId = String(event.phoneId);
        this.appendLog(
          'CLOUDPHONE',
          `[${this.account.name || this.account.user}] 云手机画面提示连接异常，已自动关闭提示框（${event.selector || 'unknown'}），正在观察画面是否恢复`,
          'warning',
          this.account.name,
          'cloudphone'
        );
      } else if (event.event === 'phones_discovered') {
        if (event.mode) this.metrics.keepaliveMode = event.mode;
        if (event.dwellSec) this.metrics.rotationDwellSec = event.dwellSec;
        const modeText = event.mode === 'rotate'
          ? `轮换保活（每台 ${event.dwellSec || '?'} 秒）`
          : event.mode === 'independent'
            ? '独立保活（单台）'
            : `多页面同时保活（上限 ${event.maxPages || '?'} 台）`;
        this.appendLog(
          'CLOUDPHONE',
          `[${this.account.name || this.account.user}] 名下云手机 ${event.count || 0} 台；${modeText}`,
          'info',
          this.account.name,
          'cloudphone'
        );
      } else if (event.event === 'rotation_changed') {
        this.metrics.phoneId = String(event.phoneId || '');
        this.metrics.rotationNextAt = Number(event.nextAt) || 0;
        this.metrics.lastKeepAlive = Date.now();
        this.appendLog(
          'CLOUDPHONE',
          `[${this.account.name || this.account.user}] 保活任务: 轮换进入云手机 ${event.phoneId || ''}（共 ${event.total || 0} 台）`,
          'info',
          this.account.name,
          'cloudphone'
        );
      } else if (event.event === 'keepalive_task') {
        this.metrics.lastKeepAlive = Date.now();
        if (event.phoneId) this.metrics.phoneId = String(event.phoneId);
        const action = event.action === 'recover' ? '重新进入'
          : event.action === 'reenter' ? '主动重进'
          : event.action === 'startup' ? '启动' : '周期';
        const mode = event.mode === 'independent' ? '独立' : '轮换';
        this.appendLog(
          'CLOUDPHONE',
          `[${this.account.name || this.account.user}] 保活任务（${mode}·${action}）: phoneId=${event.phoneId || '-'}，连接 ${cloudphoneWsStateLabel(event.wsState)}，云手机状态 ${cloudphonePhoneStatusLabel(event.phoneStatus)}`,
          'info',
          this.account.name,
          'cloudphone'
        );
      } else if (event.event === 'rotation_state') {
        this.metrics.rotationPaused = event.paused === true;
        this.appendLog(
          'CLOUDPHONE',
          `[${this.account.name || this.account.user}] 轮换保活已${event.paused ? '暂停' : '恢复'}`,
          'info',
          this.account.name,
          'cloudphone'
        );
      } else if (event.event === 'phone_page_started') {
        this.appendLog(
          'CLOUDPHONE',
          `[${this.account.name || this.account.user}] 已创建后台保活页面: ${event.phoneId || ''}`,
          'info',
          this.account.name,
          'cloudphone'
        );
      } else if (event.event === 'phone_page_closed') {
        this.appendLog(
          'CLOUDPHONE',
          `[${this.account.name || this.account.user}] 后台保活页面已关闭: ${event.phoneId || ''}`,
          'warning',
          this.account.name,
          'cloudphone'
        );
      } else if (event.event === 'error') {
        // 后台页面创建/恢复失败属于非致命错误，不能把整个账号标成 error。
        this.appendLog(
          'CLOUDPHONE',
          `[${this.account.name || this.account.user}] 侧车非致命错误: ${event.message || ''}`,
          'warning',
          this.account.name,
          'cloudphone'
        );
      } else if (event.event === 'phones_status') {
        const statuses = Array.isArray(event.phones) ? event.phones : [];
        const byId = new Map(statuses.map(item => [String(item.phoneId || ''), item]));
        this.metrics.phones = (this.metrics.phones || []).map(phone => {
          const status = byId.get(String(phone.phoneId));
          return status
            ? {
              ...phone,
              wsState: status.wsState || '',
              lastSocketActivity: status.lastSocketActivity || null,
              isPrimary: status.isPrimary === true,
              lastVisitedAt: status.lastVisitedAt || null
            }
            : phone;
        });
        this.metrics.backgroundPhones = statuses.filter(item => item.isPrimary !== true).length;
        if (event.keepaliveMode !== undefined) {
          this.metrics.keepaliveMode = event.keepaliveMode;
        } else if (event.rotationMode !== undefined) {
          this.metrics.keepaliveMode = event.rotationMode ? 'rotate' : 'multi';
        }
        if (event.rotationNextAt !== undefined) this.metrics.rotationNextAt = event.rotationNextAt;
        if (event.rotationPaused !== undefined) this.metrics.rotationPaused = event.rotationPaused === true;
        if (event.rotationDwellSec !== undefined) this.metrics.rotationDwellSec = event.rotationDwellSec;
        if (event.independentReentrySec !== undefined) this.metrics.independentReentrySec = event.independentReentrySec;
        if (event.rotationCurrentPhoneId) this.metrics.phoneId = String(event.rotationCurrentPhoneId);

        if (event.rotationMode) {
          const current = String(event.rotationCurrentPhoneId || this.metrics.phoneId || '');
          const nextAt = Number(event.rotationNextAt) || 0;
          const seconds = nextAt ? Math.max(0, nextAt - Math.floor(Date.now() / 1000)) : 0;
          const summary = `rotate:${current}:${nextAt}:${event.rotationPaused ? 'p' : 'r'}`;
          if (summary !== this.lastPhonesStatusSummary) {
            this.lastPhonesStatusSummary = summary;
            this.appendLog(
              'CLOUDPHONE',
              `[${this.account.name || this.account.user}] 轮换保活: 共 ${statuses.length} 台，当前 ${current || '-'}${event.rotationPaused ? '，已暂停（查看/操作中）' : `，下一台约 ${seconds} 秒后`}`,
              'info',
              this.account.name,
              'cloudphone'
            );
          }
        } else if (this.metrics.keepaliveMode === 'independent') {
          const currentStatus = statuses.find(item => item.isPrimary === true) || statuses[0] || {};
          const current = String(currentStatus.phoneId || this.metrics.phoneId || '');
          const summary = `independent:${current}:${currentStatus.wsState || ''}`;
          if (summary !== this.lastPhonesStatusSummary) {
            this.lastPhonesStatusSummary = summary;
            this.appendLog(
              'CLOUDPHONE',
              `[${this.account.name || this.account.user}] 独立保活: 单台云手机 ${current || '-'}，状态 ${currentStatus.wsState || '未知'}`,
              'info',
              this.account.name,
              'cloudphone'
            );
          }
        } else {
          const activeCount = statuses.filter(item => item.wsState === 'active' || item.wsState === 'websocket_active').length;
          const connectedCount = statuses.filter(item => ['active', 'idle', 'websocket_active', 'websocket_idle'].includes(item.wsState)).length;
          const summary = `${statuses.length}/${activeCount}/${connectedCount}`;
          if (summary !== this.lastPhonesStatusSummary) {
            this.lastPhonesStatusSummary = summary;
            this.appendLog(
              'CLOUDPHONE',
              `[${this.account.name || this.account.user}] 多机保活状态: 已建页面 ${statuses.length} 台，WS 连接 ${connectedCount} 台，帧活跃 ${activeCount} 台`,
              'info',
              this.account.name,
              'cloudphone'
            );
          }
        }
      } else if (event.event === 'auto_enter_phone') {
        // 登录成功后的自动化：关广告弹窗 / 进入第一台云手机 / 失败原因。
        let message = '';
        if (event.action === 'close_popup') {
          message = '登录成功，已关闭云手机首页广告弹窗';
        } else if (event.action === 'entered') {
          message = `登录成功，已自动进入云手机 ${event.phoneId || ''}${event.phoneName ? `（${event.phoneName}）` : ''}`;
        } else if (event.action === 'failed') {
          message = event.message || '自动进入云手机失败';
        }
        if (message) {
          this.appendLog(
            'CLOUDPHONE',
            `[${this.account.name || this.account.user}] ${message}`,
            event.action === 'failed' ? 'warning' : 'success',
            this.account.name,
            'cloudphone'
          );
        }
      } else if (event.event === 'slider_event') {
        // 登录页滑块：solving / solved / failed / error。
        this.metrics.sliderState = event.state || 'idle';
        this.metrics.sliderMessage = event.message || '';
        const level = (event.state === 'failed' || event.state === 'error') ? 'warning' : 'info';
        this.appendLog(
          'CLOUDPHONE',
          `[${this.account.name || this.account.user}] ${event.message || '安全验证滑块'}`,
          level,
          this.account.name,
          'cloudphone'
        );
      } else if (event.event === 'page_diag') {
        // 只记录脱敏后的 origin 路由，不含查询串/会话凭证。
        this.appendLog(
          'CLOUDPHONE',
          `[${this.account.name || this.account.user}] 页面诊断: page=${event.page || ''} title=${event.title || ''} frames=[${(event.frames || []).join(', ')}] sockets=[${(event.sockets || []).join(', ')}]`,
          'info',
          this.account.name,
          'cloudphone'
        );
      }
    });

    readline.createInterface({ input: child.stderr }).on('line', line => {
      if (this.process !== child) return;
      this.appendLog('CLOUDPHONE', `[${this.account.name || this.account.user}] 浏览器侧车: ${line.slice(0, 300)}`, 'warning', this.account.name, 'cloudphone');
    });

    const configuredDwell = parseInt(this.account.rotationDwellSec, 10);
    const rawIndependentReentry = this.account.independentReentrySec;
    let independentReentryValue = null;
    if (rawIndependentReentry !== undefined && rawIndependentReentry !== null && rawIndependentReentry !== '') {
      const parsedIndependentReentry = parseInt(rawIndependentReentry, 10);
      independentReentryValue = Number.isFinite(parsedIndependentReentry) && parsedIndependentReentry >= 0
        ? (parsedIndependentReentry === 0 ? 0 : Math.max(30, parsedIndependentReentry))
        : null;
    }
    if (!this._writeCommand(child, {
      command: 'start',
      mode: workerMode,
      storageState,
      sessionUrl: sessionUrl || this.account.browserSessionUrl || '',
      sessionCheckIntervalSec: Math.max(60, parseInt(this.account.sessionCheckIntervalSec, 10) || 3600),
      rotationDwellSec: Number.isFinite(configuredDwell) && configuredDwell > 0
        ? Math.max(30, configuredDwell)
        : 0,
      independentReentrySec: independentReentryValue,
      interactiveLogin,
      panelLogin: this.panelLogin,
      headful: this.workerHeadful,
      nativeSession: nativeSession && typeof nativeSession === 'object' ? nativeSession : null
    })) {
      this._setState('error', '无法发送浏览器启动参数：子进程 stdin 已关闭');
    }

    child.on('error', error => {
      if (this.process !== child) return;
      this.workerRunning = false;
      this.process = null;
      this.stopping = false;
      this.interactiveLogin = false;
      this.panelLogin = false;
      this.lastWorkerReady = null;
      this._rejectPendingRequests('浏览器会话启动失败');
      this._rejectReadyWaiters('浏览器会话启动失败');
      this._setState('error', `无法启动 Python 浏览器侧车 (${python.command}): ${error.message}。请安装 Python 3 并配置 Playwright Chromium。`);
    });

    child.on('exit', (code, signal) => {
      if (child.__cloudphoneKillTimer) {
        clearTimeout(child.__cloudphoneKillTimer);
        child.__cloudphoneKillTimer = null;
      }
      // keeper 重启会在旧进程退出前拉起新进程；旧进程的回调绝不能覆盖新进程状态。
      if (this.process !== child) return;
      this.process = null;
      this.workerRunning = false;
      this.lastWorkerReady = null;
      this._rejectPendingRequests('浏览器会话已退出');
      this._rejectReadyWaiters('浏览器会话已退出');
      const wasStopping = this.stopping;
      const wasInteractive = this.interactiveLogin;
      const wasHeadful = this.workerHeadful;
      const wasProbe = this.workerMode === 'probe';
      const restartHeadless = this.restartHeadlessAfterLogin;
      const restartInteractive = this.restartInteractiveAfterStop;
      const wasPanelLogin = this.restartPanelLogin === true || this.panelLogin === true;
      this.stopping = false;
      this.interactiveLogin = false;
      this.panelLogin = false;
      this.workerHeadful = false;
      this.workerMode = 'keepalive';
      this.restartHeadlessAfterLogin = false;
      this.restartInteractiveAfterStop = false;
      this.restartPanelLogin = false;
      const diagnostic = describeExitCode(code);
      if (this.metrics.sessionState !== 'stopped' && this.metrics.sessionState !== 'error') {
        this._setState('stopped', `浏览器侧车已退出 (${diagnostic}, signal=${signal || 'none'})`);
      }
      if (wasHeadful) {
        // 有头查看的生命周期由租约管理：主动停止时由 stopHeadfulViewer 负责恢复无头；
        // 异常退出时只做一次无头恢复，绝不能走通用退避重启。
        this._clearHeadfulLease(wasStopping ? 'stopped' : 'crashed');
        if (!wasStopping) this._scheduleHeadfulRecovery('查看窗口异常退出');
        return;
      }
      const keepAliveWanted = this.account.enabled !== false && this.account.features?.keepAlive !== false;
      if (!wasProbe && restartHeadless && keepAliveWanted && !this._isNativeAccount()) {
        // 巡检模式下登录完成后只保留一个临时查看 worker，由 viewer lease 负责停止；
        // 绝不能回到常驻 keepalive 模式。
        setTimeout(() => this.startKeepAliveWorker({ mode: this.probeLifecycle ? 'viewer' : 'keepalive' }), 500);
      } else if (!wasProbe && restartInteractive && keepAliveWanted && !this._isNativeAccount()) {
        setTimeout(() => this.startKeepAliveWorker({
          interactiveLogin: true,
          panelLogin: wasPanelLogin,
          mode: this.probeLifecycle ? 'login' : 'keepalive'
        }), 500);
      } else if (code === WINDOWS_DLL_INIT_FAILED && !wasStopping) {
        this._setState(
          'error',
          `浏览器侧车启动失败（${diagnostic}，解释器：${python.command}）。请重启控制台进程/Windows 会话后，再点「重新登录 / 更新登录态」；已停止自动重启`
        );
      } else if (shouldAutoRestart({
        wasStopping,
        wasInteractive,
        code,
        keepAliveWanted,
        hasSavedSession: !!this.account.browserStorageState,
        // hourly 重进账号的任何 worker（probe/viewer/action）都由协调器管理，
        // 退出后绝不能转成常驻自动重启。
        probeMode: wasProbe || this.probeLifecycle
      })) {
        this._scheduleRestart(code, signal);
      } else if (!wasStopping && wasInteractive && code !== 0) {
        // 用户关闭可见登录窗口或登录被中断：不要自动拉起新浏览器。
        this._setState('stopped', '可见登录窗口已关闭，未自动重启；可随时重新点「重新登录 / 更新登录态」');
      }
    });
  }

  stopKeepAliveWorker({ graceMs = 5000 } = {}) {
    this.workerGeneration += 1;
    this._clearRestartTimer();
    if (this._nativeWorkerRunning() && !this.process) {
      this.stopping = false;
      this._stopNativeWorker('原生 API 保活已停止');
      return;
    }
    if (this.native) this.native.stop();
    if (this.headfulRecoveryTimer) {
      clearTimeout(this.headfulRecoveryTimer);
      this.headfulRecoveryTimer = null;
    }
    if (this.headfulViewer) this._clearHeadfulLease('worker-stopped');
    this.lastWorkerReady = null;
    this._rejectReadyWaiters('浏览器会话已停止');
    const child = this.process;
    if (!child) {
      this.workerRunning = false;
      this.stopping = false;
      this.workerHeadful = false;
      this._setState('stopped', '浏览器会话已停止');
      return;
    }
    this.stopping = true;
    this.workerRunning = false;
    this._rejectPendingRequests('浏览器会话已停止');
    this._setState('stopping', '正在关闭浏览器会话');
    if (!this._writeCommand(child, { command: 'stop' })) {
      try { child.kill(); } catch (error) { /* 进程可能已退出 */ }
    }
    try { child.stdin.end(); } catch (error) { /* 进程可能已退出 */ }
    if (child.__cloudphoneKillTimer) clearTimeout(child.__cloudphoneKillTimer);
    child.__cloudphoneKillTimer = setTimeout(() => {
      // 定时器捕获的是本次要停止的 child，即使 this.process 已被新进程替换也不会误杀新进程。
      this._killProcessTree(child);
    }, Math.max(1000, graceMs));
    if (child.__cloudphoneKillTimer.unref) child.__cloudphoneKillTimer.unref();
  }

  waitForExit(timeoutMs = 5000) {
    const child = this.process;
    if (!child) return Promise.resolve(true);
    const exitPromise = child.__cloudphoneExitPromise
      || new Promise(resolve => child.once('exit', resolve));
    return Promise.race([
      exitPromise.then(() => true),
      new Promise(resolve => {
        const timer = setTimeout(() => resolve(false), timeoutMs);
        if (timer.unref) timer.unref();
      })
    ]);
  }

  async stopKeepAliveWorkerAsync({ timeoutMs = 5000, killTree = true } = {}) {
    const child = this.process;
    if (!child) {
      this.stopKeepAliveWorker();
      return true;
    }
    const exitPromise = child.__cloudphoneExitPromise
      || new Promise(resolve => child.once('exit', resolve));
    this.stopKeepAliveWorker({ graceMs: timeoutMs });
    let exited = await Promise.race([
      exitPromise.then(() => true),
      new Promise(resolve => {
        const timer = setTimeout(() => resolve(false), timeoutMs);
        if (timer.unref) timer.unref();
      })
    ]);
    if (!exited && killTree) {
      this._killProcessTree(child);
      exited = await Promise.race([
        exitPromise.then(() => true),
        new Promise(resolve => {
          const timer = setTimeout(() => resolve(false), 5000);
          if (timer.unref) timer.unref();
        })
      ]);
    }
    return exited;
  }

  _killProcessTree(child) {
    if (!child || child.exitCode !== null) return false;
    if (process.platform === 'win32') {
      try {
        const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
        return result.status === 0;
      } catch (error) {
        try { child.kill('SIGKILL'); } catch (killError) { /* 进程可能已退出 */ }
        return false;
      }
    }
    try {
      // detached:true 使 child 成为进程组首领，负 PID 可连同 Playwright/Chromium 一起回收。
      process.kill(-child.pid, 'SIGKILL');
      return true;
    } catch (error) {
      try { child.kill('SIGKILL'); return true; } catch (killError) { return false; }
    }
  }

  // ---------- 有头查看（noVNC）----------

  isHeadfulViewerActive() {
    return !!(this.headfulViewer && this.workerHeadful && this.workerRunning && this.process);
  }

  getHeadfulViewerStatus() {
    const lease = this.headfulViewer;
    return {
      active: this.isHeadfulViewerActive(),
      starting: !!this.viewerStartPromise,
      sessionId: lease ? lease.sessionId : '',
      phoneId: lease ? lease.phoneId : '',
      display: lease ? lease.display : '',
      startedAt: lease ? lease.startedAt : 0,
      expiresAt: lease ? lease.expiresAt : 0,
      maxExpiresAt: lease ? lease.maxExpiresAt : 0
    };
  }

  async startHeadfulViewer(options = {}) {
    if (this.viewerStartPromise) {
      throw viewerError('VIEWER_START_IN_PROGRESS', '查看窗口正在启动，请稍候');
    }
    const task = this._startHeadfulViewerInner(options);
    this.viewerStartPromise = task;
    try {
      return await task;
    } finally {
      if (this.viewerStartPromise === task) this.viewerStartPromise = null;
    }
  }

  async _startHeadfulViewerInner({
    display = '',
    phoneId = '',
    platformType = '1',
    lockStatus = 0,
    sessionId = '',
    leaseMs = HEADFUL_LEASE_MS,
    maxRuntimeMs = HEADFUL_MAX_MS
  } = {}) {
    if (!display) throw viewerError('DISPLAY_UNAVAILABLE', '没有可用的账号独立显示');
    if (this.account.enabled === false) throw viewerError('ACCOUNT_DISABLED', '账号已停用');
    let storageState = null;
    try { storageState = JSON.parse(this.account.browserStorageState); } catch (error) { storageState = null; }
    if (!storageState || typeof storageState !== 'object') {
      throw viewerError('LOGIN_REQUIRED', '尚未保存登录态，请先完成一次短信登录');
    }
    if (this.interactiveLogin || this.workerMode === 'login') {
      throw viewerError('LOGIN_IN_PROGRESS', '正在登录窗口中进行短信验证，请稍后再试');
    }
    if (this.headfulViewer) {
      throw viewerError('VIEWER_ALREADY_ACTIVE', '该账号已有进行中的查看窗口');
    }
    const normalizedPhoneId = String(phoneId || '').trim();
    if (!normalizedPhoneId) throw viewerError('PHONE_REQUIRED', '缺少要查看的云手机 ID');

    // 关键：同一账号只能有一个浏览器会话，必须先等无头 worker 完全退出。
    this.restartHeadlessAfterLogin = false;
    this.restartInteractiveAfterStop = false;
    this._clearRestartTimer();
    const stopped = await this.stopKeepAliveWorkerAsync({ timeoutMs: 15000 });
    if (!stopped) throw viewerError('WORKER_STOPPED_TIMEOUT', '前一个浏览器会话未能退出');
    this._clearHeadfulLease('restart');

    const normalizedPlatformType = String(platformType || '1');
    const normalizedLockStatus = String(lockStatus) === '1' ? '1' : '0';
    const targetSessionUrl = `https://cloud.139.com/#/instance?phoneId=${encodeURIComponent(normalizedPhoneId)}&lockStatus=${normalizedLockStatus}&platformType=${encodeURIComponent(normalizedPlatformType)}`;
    const generation = this.workerGeneration;
    const started = this.startKeepAliveWorker({
      mode: 'viewer',
      headful: true,
      display,
      sessionUrl: targetSessionUrl
    });
    if (started === false) throw viewerError('WORKER_START_FAILED', '查看会话启动失败');

    try {
      const ready = await this.waitForWorkerReady(45000);
      if (ready && ready.loginRequired) {
        throw viewerError('LOGIN_REQUIRED', '登录态已失效，请在面板重新登录后再试');
      }
      if (ready && ready.phoneId && String(ready.phoneId) !== normalizedPhoneId) {
        const selected = await this.selectPhone(normalizedPhoneId, platformType, { persist: true, lockStatus });
        if (!selected || selected.ok !== true) {
          throw viewerError('PHONE_SELECT_FAILED', '切换到指定云手机失败');
        }
      }
      if (!this.process || this.workerGeneration !== generation + 1 || !this.workerHeadful) {
        throw viewerError('VIEWER_SUPERSEDED', '查看会话已被其他操作取代');
      }
    } catch (error) {
      await this.stopKeepAliveWorkerAsync({ timeoutMs: 8000 }).catch(() => {});
      if (error.code !== 'LOGIN_REQUIRED' && error.code !== 'VIEWER_SUPERSEDED') {
        this._scheduleHeadfulRecovery('viewer-start-failed');
      }
      throw error;
    }

    const now = Date.now();
    const ttl = Math.max(60000, Number(leaseMs) || HEADFUL_LEASE_MS);
    const maxRuntime = Math.max(ttl, Number(maxRuntimeMs) || HEADFUL_MAX_MS);
    const maxExpiresAt = now + maxRuntime;
    const lease = {
      sessionId: sessionId || `viewer_${now}_${Math.random().toString(36).slice(2, 8)}`,
      phoneId: normalizedPhoneId,
      display,
      startedAt: now,
      lastHeartbeatAt: now,
      leaseMs: ttl,
      expiresAt: computeViewerExpiry(now, ttl, maxExpiresAt),
      maxExpiresAt,
      timer: null
    };
    this.headfulViewer = lease;
    this.account.browserPhoneId = normalizedPhoneId;
    this.account.browserSessionUrl = targetSessionUrl;
    this.metrics.phoneId = normalizedPhoneId;
    try { this.saveConfig(); } catch (error) { /* 配置保存失败由上层日志体现 */ }
    this._armHeadfulExpiry();
    this.appendLog(
      'CLOUDPHONE',
      `[${this.account.name || this.account.user}] 已打开有头查看窗口（${display}，固定 ${normalizedPhoneId}）`,
      'info',
      this.account.name,
      'cloudphone'
    );
    return this.getHeadfulViewerStatus();
  }

  touchHeadfulViewer(sessionId) {
    const lease = this.headfulViewer;
    if (!lease || !sessionId || lease.sessionId !== String(sessionId)) return 0;
    const now = Date.now();
    if (now >= lease.maxExpiresAt) {
      this.stopHeadfulViewer({
        sessionId: lease.sessionId,
        force: true,
        reason: 'expired',
        restartHeadless: true
      }).catch(() => {});
      return -1;
    }
    lease.lastHeartbeatAt = now;
    lease.expiresAt = computeViewerExpiry(now, lease.leaseMs, lease.maxExpiresAt);
    this._armHeadfulExpiry();
    return lease.expiresAt;
  }

  async stopHeadfulViewer({ sessionId = '', force = false, reason = 'manual', restartHeadless = true, releaseDisplay = true } = {}) {
    const lease = this.headfulViewer;
    if (lease && sessionId && lease.sessionId !== String(sessionId) && !force) {
      return { stopped: false, code: 'SESSION_MISMATCH' };
    }
    const hadLease = !!lease;
    const wasViewerWorker = this.workerHeadful === true || this.workerMode === 'viewer';
    this._clearHeadfulLease(reason);
    this._clearRestartTimer();
    if (this.headfulRecoveryTimer) {
      clearTimeout(this.headfulRecoveryTimer);
      this.headfulRecoveryTimer = null;
    }
    let stopped = false;
    if ((wasViewerWorker || hadLease) && (this.process || this.workerRunning)) {
      stopped = await this.stopKeepAliveWorkerAsync({ timeoutMs: 15000 });
    }
    // 浏览器已退出：把账号独占的 Xvfb/x11vnc 一并释放，否则这条显示会一直挂到
    // 容器重启（线上 8 条显示各跑一个 Chromium，直接把 8 核压满）。
    // 接管场景（takeover）马上要复用同一块显示，调用方会传 releaseDisplay=false。
    let releasedDisplay = false;
    // 交互式登录还在用这块显示时不能释放，否则会把登录窗口的 X server 抽掉。
    if (releaseDisplay && !this.interactiveLogin) {
      this.vncDisplay = '';
      try {
        releasedDisplay = await vncManager.release(this.account.id, { reason });
      } catch (error) {
        this.appendLog(
          'CLOUDPHONE',
          `[${this.account.name || this.account.user}] 释放独立显示失败：${error.message}`,
          'warning',
          this.account.name,
          'cloudphone'
        );
      }
    }
    const restartedHeadless = restartHeadless ? this._restartHeadlessKeepAlive(reason) : false;
    return { stopped: stopped || hadLease, restartedHeadless, releasedDisplay };
  }

  _headlessAllowed() {
    // 原生账号只走 HTTP，不需要常驻浏览器；非原生账号退出查看/登录后允许恢复
    // 无头保活。hourly 账号仍由 startKeepAliveWorker 的 probeLifecycle 守卫
    // 拒绝常驻，改由协调器按到期时间重进。
    if (this._isNativeAccount()) return false;
    return this.account.enabled !== false
      && this.account.features?.keepAlive !== false
      && !!this.account.browserStorageState;
  }

  _restartHeadlessKeepAlive(reason = '') {
    if (!this._headlessAllowed()) return false;
    if (this.process || this.workerRunning) return false;
    this.workerHeadful = false;
    return this.startKeepAliveWorker({ mode: 'keepalive' }) !== false;
  }

  _scheduleHeadfulRecovery(reason = '') {
    if (!this._headlessAllowed()) return;
    if (this.headfulRecoveryTimer) return;
    this.headfulRecoveryTimer = setTimeout(() => {
      this.headfulRecoveryTimer = null;
      if (this.process || this.workerRunning) return;
      this._setState('restarting', `有头查看已结束（${reason}），正在恢复无头保活`);
      this._restartHeadlessKeepAlive(reason);
    }, 500);
    if (this.headfulRecoveryTimer.unref) this.headfulRecoveryTimer.unref();
  }

  _clearHeadfulLease(reason = '') {
    const lease = this.headfulViewer;
    if (!lease) return null;
    if (lease.timer) {
      clearTimeout(lease.timer);
      lease.timer = null;
    }
    this.headfulViewer = null;
    if (reason && reason !== 'superseded') {
      this.appendLog(
        'CLOUDPHONE',
        `[${this.account.name || this.account.user}] 有头查看已结束（${reason}）`,
        'info',
        this.account.name,
        'cloudphone'
      );
    }
    return lease;
  }

  _armHeadfulExpiry() {
    const lease = this.headfulViewer;
    if (!lease) return;
    if (lease.timer) clearTimeout(lease.timer);
    const delay = Math.max(0, lease.expiresAt - Date.now());
    lease.timer = setTimeout(() => {
      lease.timer = null;
      if (this.headfulViewer !== lease) return;
      this.stopHeadfulViewer({
        sessionId: lease.sessionId,
        force: true,
        reason: 'heartbeat-timeout',
        restartHeadless: true
      }).catch(() => {});
    }, delay);
    if (lease.timer.unref) lease.timer.unref();
  }
}

module.exports = {
  CloudPhoneClient,
  isCloudphoneSessionUrl,
  shouldAutoRestart,
  sanitizeCloudPhone,
  computeViewerExpiry,
  WINDOWS_DLL_INIT_FAILED
};
