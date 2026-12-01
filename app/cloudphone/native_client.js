'use strict';

/**
 * 移动云手机（cloud.139.com）Node 原生 HTTP 驱动。
 *
 * 只负责协议：登录态解析、H5 同款 MD5 签名、bookRecord / instancePrepareV2 /
 * user/instance/auth / queryLastStreamInfo / 电源动作。
 *
 * 边界（AGENTS.md）：
 *   - 不启动浏览器，也不做任何调度；何时调用由 CloudphoneProbeCoordinator 决定；
 *   - 不创建 setInterval / 定时器循环，避免出现第二个 scheduler；
 *   - token、cookie、deviceToken 只用于请求头/加密落盘，绝不进入日志与错误文案。
 */

const crypto = require('crypto');

const API_ORIGIN = 'https://cloud.139.com';
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_RETRIES = 2;
const LIST_PAGE_SIZE = 50;
const LIST_MAX_PAGES = 20;
const LIST_MAX_PHONES = 200;
const RETRY_DELAYS_MS = [1000, 3000];

// 与 app/cloudphone/web_keepalive.py:94-97 的站点公开客户端常量保持一致。
// 这些值来自站点前端 bundle，不是账号凭据；回归测试会校验两边一致。
const PLATFORM_API = Object.freeze({
  origin: API_ORIGIN,
  appId: '3099801',
  appSecret: 'esdkabncgfsfkmlondn',
  clientId: 'X3qUAu6hA1yO6CegzcMSrQJknuZ7aEs1',
  clientKey: 'AqXZ3iQtf713yN70ydXRZkCkxdeGo3jo',
  channelSrc: '10001',
  platform: 'h5',
  userAgent: 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) '
    + 'Chrome/120.0.0.0 Mobile Safari/537.36'
});

const SESSION_EXPIRED_MESSAGE = '登录态已失效，请重新登录';

function isPlatformDomain(host) {
  const normalized = String(host || '').trim().toLowerCase().replace(/^\./, '');
  return normalized === '139.com' || /\.139\.com$/.test(normalized);
}

function localStorageMap(origins) {
  const entries = Array.isArray(origins) ? origins : [];
  const preferred = entries.find(item => {
    try {
      return new URL(String(item.origin || '')).hostname === 'cloud.139.com';
    } catch (error) {
      return false;
    }
  });
  const fallback = entries.find(item => {
    try {
      return isPlatformDomain(new URL(String(item.origin || '')).hostname);
    } catch (error) {
      return false;
    }
  });
  const origin = preferred || fallback;
  const map = new Map();
  if (!origin || !Array.isArray(origin.localStorage)) return map;
  for (const item of origin.localStorage) {
    if (!item || item.name == null) continue;
    map.set(String(item.name), String(item.value == null ? '' : item.value));
  }
  return map;
}

/**
 * 从 Playwright storageState（内存中已解密）解析平台请求所需登录态。
 * 返回的 token/cookieHeader 只允许送入请求头，禁止写入日志或探针记录。
 */
function parseStorageState(raw, { now = Date.now() } = {}) {
  let state = raw;
  if (typeof raw === 'string') {
    try {
      state = JSON.parse(raw);
    } catch (error) {
      return {
        ok: false,
        sessionExpired: true,
        token: '',
        deviceId: '',
        cookieHeader: '',
        message: SESSION_EXPIRED_MESSAGE
      };
    }
  }
  if (!state || typeof state !== 'object') {
    return {
      ok: false,
      sessionExpired: true,
      token: '',
      deviceId: '',
      cookieHeader: '',
      message: SESSION_EXPIRED_MESSAGE
    };
  }
  const storage = localStorageMap(state.origins);
  const token = String(storage.get('nToken') || '').trim();
  const deviceId = String(storage.get('smidV2') || storage.get('deviceId') || '').trim();

  const cookieMap = new Map();
  for (const cookie of Array.isArray(state.cookies) ? state.cookies : []) {
    if (!cookie || !cookie.name || !isPlatformDomain(cookie.domain)) continue;
    const expires = Number(cookie.expires);
    if (Number.isFinite(expires) && expires > 0 && expires * 1000 <= now) continue;
    cookieMap.set(String(cookie.name), String(cookie.value == null ? '' : cookie.value));
  }
  const cookieHeader = [...cookieMap.entries()]
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');

  return {
    ok: !!token,
    sessionExpired: !token,
    token,
    deviceId,
    cookieHeader,
    message: token ? '' : SESSION_EXPIRED_MESSAGE
  };
}

/** 与 web_keepalive.py:890-907 完全一致的签名与请求头。 */
function buildSignedHeaders(auth, { requestId, timestamp } = {}) {
  const token = String((auth && auth.token) || '');
  const requestIdFinal = String(requestId || (String(Date.now()) + crypto.randomBytes(4).toString('hex')));
  const timestampFinal = Number(timestamp || Date.now());
  const sign = crypto.createHash('md5')
    .update(requestIdFinal + PLATFORM_API.appId + token + PLATFORM_API.appSecret + String(timestampFinal))
    .digest('hex');
  const headers = {
    'Content-Type': 'application/json',
    requestId: requestIdFinal,
    appId: PLATFORM_API.appId,
    sign,
    token,
    timestamp: String(timestampFinal),
    'x-kpcc-clientid': PLATFORM_API.clientId,
    'x-kpcc-clientkey': PLATFORM_API.clientKey,
    platform: PLATFORM_API.platform,
    deviceId: String((auth && auth.deviceId) || ''),
    'x-channelSrc': PLATFORM_API.channelSrc,
    Origin: API_ORIGIN,
    Referer: API_ORIGIN + '/',
    'User-Agent': PLATFORM_API.userAgent
  };
  if (auth && auth.cookieHeader) headers.Cookie = auth.cookieHeader;
  return headers;
}

function messageIsAuthFailure(message) {
  return /未登录|登录态|登录已失效|请重新登录|重新登录|token.*(失效|过期|无效)|invalid\s*token|unauthori[sz]ed|not\s*login/i
    .test(String(message || ''));
}

function messageIsTransient(message) {
  return /overprovision|try again later|timeout|timed out|busy|系统繁忙|请稍后|请重试|稍后再试/i
    .test(String(message || ''));
}

/**
 * 平台对签名时间戳做校验：本机时间与平台相差过大时（NTP 漂移/校时未生效），
 * 所有请求都会返回 “timestamp已失效”。这不是登录态问题，重试也只能等时钟对齐。
 */
function messageIsClockSkew(message) {
  return /timestamp\s*(已)?\s*(失效|过期|无效|错误)|时间戳\s*(已)?\s*(失效|过期|无效|错误)/i
    .test(String(message || ''));
}

/** 统一平台响应口径；会话失效与瞬时错误分开，避免一次 50008 就要求重新登录。 */
function classifyResponse({ http, json } = {}) {
  const header = (json && json.header) || {};
  const status = header.status == null ? '' : String(header.status);
  const message = String(header.errMsg || header.message || '');
  const httpStatus = Number(http) || 0;
  const ok = httpStatus === 200 && status === '200';
  const authFailure = !ok && (
    httpStatus === 401
    || httpStatus === 403
    || messageIsAuthFailure(message)
  );
  const clockSkew = !ok && messageIsClockSkew(message);
  const transient = !ok && !authFailure && (
    httpStatus === 0
    || httpStatus === 408
    || httpStatus === 429
    || httpStatus >= 500
    || ['50008', '500', '502', '503', '504'].includes(status)
    || messageIsTransient(message)
  );
  return {
    ok,
    http: httpStatus,
    status,
    message: message || (httpStatus && httpStatus !== 200 ? `HTTP ${httpStatus}` : ''),
    data: (json && json.data) || null,
    sessionExpired: authFailure,
    clockSkew,
    transient
  };
}

function sleep(ms) {
  // 不 unref：原生探针可能在独立脚本中运行，退避等待必须真正等完。
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
}

function parseSessionMap(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return { ...raw };
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (error) {
    return {};
  }
}

class CloudphoneNativeClient {
  /**
   * @param {object} options
   * @param {object} options.account 内存中的账号对象（browserStorageState 已解密）
   * @param {(source: string, message: string, level?: string, name?: string, platform?: string) => void} [options.appendLog]
   * @param {() => void} [options.saveConfig]
   * @param {typeof fetch} [options.fetchImpl]
   */
  constructor({ account, appendLog, saveConfig, fetchImpl, now, timeoutMs, retries } = {}) {
    this.account = account || {};
    this.appendLog = typeof appendLog === 'function' ? appendLog : () => {};
    this.saveConfig = typeof saveConfig === 'function' ? saveConfig : () => {};
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.timeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
    this.retries = Number.isFinite(Number(retries)) ? Math.max(0, Number(retries)) : DEFAULT_RETRIES;
    this.running = false;
    this.mode = '';
    this.ready = null;
    this.stopped = false;
    this.activeControllers = new Set();
    this.authCache = { raw: null, auth: null };
    this.lastList = [];
  }

  _log(message, level = 'info') {
    try {
      this.appendLog(
        'CLOUDPHONE',
        `[${this.account.name || this.account.user || this.account.id || '云手机'}] ${message}`,
        level,
        this.account.name,
        'cloudphone'
      );
    } catch (error) { /* 日志失败不影响协议调用 */ }
  }

  /** 读取并缓存登录态；browserStorageState 变化（浏览器重新登录）后自动失效。 */
  readAuth() {
    const raw = this.account.browserStorageState;
    if (this.authCache.raw === raw && this.authCache.auth) return this.authCache.auth;
    const auth = parseStorageState(raw, { now: this.now() });
    this.authCache = { raw, auth };
    return auth;
  }

  invalidateAuth() {
    this.authCache = { raw: null, auth: null };
  }

  start({ mode = 'probe' } = {}) {
    this.stopped = false;
    this.running = true;
    this.mode = mode;
    const auth = this.readAuth();
    this.ready = {
      ready: true,
      native: true,
      mode,
      loginRequired: auth.ok !== true,
      message: auth.ok ? '原生 API 保活已就绪' : (auth.message || SESSION_EXPIRED_MESSAGE)
    };
    return this.ready;
  }

  stop() {
    this.stopped = true;
    this.running = false;
    for (const controller of this.activeControllers) {
      try { controller.abort(); } catch (error) { /* 已结束 */ }
    }
    this.activeControllers.clear();
  }

  getReady() {
    return this.ready || { ready: true, native: true, loginRequired: this.readAuth().ok !== true };
  }

  _abortError() {
    const error = new Error('原生 API 请求已中止');
    error.code = 'ABORTED';
    return error;
  }

  /**
   * 带签名、超时和瞬时错误重试的请求。返回分类后的结果，不抛网络错误。
   */
  async callApi(path, payload, { timeoutMs, retries } = {}) {
    const auth = this.readAuth();
    if (!auth.ok) {
      return {
        ok: false,
        http: 0,
        status: '',
        message: auth.message || SESSION_EXPIRED_MESSAGE,
        data: null,
        sessionExpired: true,
        clockSkew: false,
        transient: false
      };
    }
    if (this.stopped) {
      return {
        ok: false, http: 0, status: '', message: '原生 API 请求已中止',
        data: null, sessionExpired: false, clockSkew: false, transient: true, aborted: true
      };
    }
    const maxRetries = Number.isFinite(Number(retries)) ? Math.max(0, Number(retries)) : this.retries;
    const requestTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.timeoutMs;
    let last = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const controller = new AbortController();
      this.activeControllers.add(controller);
      const timer = setTimeout(() => controller.abort(), requestTimeout);
      if (timer.unref) timer.unref();
      try {
        const response = await this.fetchImpl(API_ORIGIN + path, {
          method: 'POST',
          headers: buildSignedHeaders(auth),
          body: JSON.stringify(payload || {}),
          signal: controller.signal
        });
        const text = await response.text();
        let json = null;
        try { json = JSON.parse(text); } catch (error) { json = null; }
        last = classifyResponse({ http: response.status, json });
      } catch (error) {
        if (this.stopped) {
          last = {
            ok: false, http: 0, status: '', message: '原生 API 请求已中止',
            data: null, sessionExpired: false, clockSkew: false, transient: true, aborted: true
          };
        } else {
          last = {
            ok: false,
            http: 0,
            status: '',
            message: `请求失败：${error && error.message ? error.message : error}`,
            data: null,
            sessionExpired: false,
            clockSkew: false,
            transient: true
          };
        }
      } finally {
        clearTimeout(timer);
        this.activeControllers.delete(controller);
      }
      if (last.ok || last.sessionExpired || last.aborted || !last.transient) return last;
      if (attempt < maxRetries) {
        const delay = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
        await sleep(delay + Math.floor(Math.random() * 250));
        if (this.stopped) break;
      }
    }
    return last || {
      ok: false, http: 0, status: '', message: '原生 API 请求失败',
      data: null, sessionExpired: false, clockSkew: false, transient: true
    };
  }

  /** 分页拉取全部云手机；中途失败保留已拿到的列表，绝不在调用方清空已知手机。 */
  async listPhones({ pageSize = LIST_PAGE_SIZE, maxPages = LIST_MAX_PAGES } = {}) {
    const phones = [];
    const seen = new Set();
    const size = Math.max(1, Math.min(LIST_PAGE_SIZE, Number(pageSize) || LIST_PAGE_SIZE));
    let lastResult = { ok: true, message: '' };
    for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
      const result = await this.callApi('/uniphone/device/bookRecord', { pageNum, pageSize: size });
      lastResult = result;
      if (!result.ok) {
        return {
          ok: false,
          message: result.message || '',
          sessionExpired: result.sessionExpired === true,
          clockSkew: result.clockSkew === true,
          transient: result.transient === true,
          phones
        };
      }
      const data = result.data || {};
      const chunk = Array.isArray(data.phoneInstanceList) ? data.phoneInstanceList : [];
      if (!chunk.length) break;
      const before = phones.length;
      for (const item of chunk) {
        if (!item || typeof item !== 'object') continue;
        const phoneId = String(item.phoneId || '').trim();
        if (!phoneId || seen.has(phoneId)) continue;
        seen.add(phoneId);
        phones.push(item);
      }
      let total = null;
      for (const key of ['total', 'totalCount', 'totalNum']) {
        if (data[key] == null) continue;
        const parsed = parseInt(data[key], 10);
        if (Number.isFinite(parsed)) total = parsed;
        break;
      }
      // 平台偶尔忽略 pageNum 重复返回同一页；没有新增立即停止。
      if (phones.length === before) break;
      if (total != null && phones.length >= total) break;
      if (chunk.length < size && total == null) break;
      if (phones.length >= LIST_MAX_PHONES) break;
    }
    this.lastList = phones;
    return {
      ok: true,
      message: lastResult.message || '',
      sessionExpired: false,
      clockSkew: false,
      transient: false,
      phones,
      total: null
    };
  }

  async prepareInstance(phoneId, platformType = '1') {
    const result = await this.callApi('/uniphone/device/instancePrepareV2', {
      instanceId: String(phoneId),
      platformType: String(platformType || '1')
    });
    const infos = (result.data && result.data.devicePrepareInfos) || [];
    const prepareStatus = infos[0] && infos[0].status != null ? String(infos[0].status) : null;
    return { ...result, prepareStatus };
  }

  /**
   * 平台真实的“拉起进度”：0=就绪，1=已关机，2/3=过渡中。
   * 关机进行中调用 instancePrepareV2 会被平台忽略，必须先等它落到 0/1。
   */
  async prepareProgress(phoneId, platformType = '1') {
    const result = await this.callApi('/uniphone/device/prepareProgress', {
      instanceId: String(phoneId),
      platformType: String(platformType || '1')
    });
    const value = result.data ? result.data.status : null;
    return { ...result, progress: value == null ? null : String(value) };
  }

  async instanceAuth(phoneId, { platformType = '1', lockStatus = 0 } = {}) {
    const result = await this.callApi('/uniphone/user/instance/auth', {
      phoneId: String(phoneId),
      streamType: 2,
      channelCode: PLATFORM_API.channelSrc
    });
    const data = result.data || {};
    const resource = data.resource || {};
    const rtc = resource.rtc || {};
    const signaling = rtc.iceSignaling || {};
    const session = {
      phoneId: String(phoneId),
      platformType: String(platformType || '1'),
      lockStatus: String(lockStatus == null ? '0' : lockStatus),
      deviceToken: String(data.deviceToken || ''),
      resourceToken: String(resource.token || ''),
      resourceDeviceId: String(resource.deviceId || ''),
      roomSession: String(resource.roomSession || ''),
      signalingUrl: String(signaling.signaling_url || ''),
      capturedAt: this.now()
    };
    let persisted = false;
    if (result.ok && session.deviceToken) {
      persisted = this.persistPhoneSession(session);
    }
    return { ...result, session, persisted };
  }

  /**
   * 每机 auth token 加密落盘。无变化不写盘，避免每轮探针触发磁盘写入。
   * 注意：cloudphonePhoneSessions 在账号对象上必须是 JSON 字符串。
   */
  persistPhoneSession(session) {
    const phoneId = String(session.phoneId || '');
    if (!phoneId || !session.deviceToken) return false;
    const map = parseSessionMap(this.account.cloudphonePhoneSessions);
    const previous = map[phoneId] || {};
    const next = {
      phoneId,
      platformType: String(session.platformType || previous.platformType || '1'),
      lockStatus: String(session.lockStatus || previous.lockStatus || '0'),
      deviceToken: String(session.deviceToken || ''),
      resourceToken: String(session.resourceToken || ''),
      resourceDeviceId: String(session.resourceDeviceId || ''),
      signalingUrl: String(session.signalingUrl || ''),
      capturedAt: Number(session.capturedAt) || this.now()
    };
    const unchanged = previous.deviceToken === next.deviceToken
      && previous.resourceToken === next.resourceToken
      && previous.resourceDeviceId === next.resourceDeviceId
      && previous.signalingUrl === next.signalingUrl
      && String(previous.platformType || '1') === next.platformType
      && String(previous.lockStatus || '0') === next.lockStatus;
    if (unchanged) return false;
    map[phoneId] = next;
    this.account.cloudphonePhoneSessions = JSON.stringify(map);
    try {
      this.saveConfig();
      return true;
    } catch (error) {
      this._log(`云手机 auth token 加密保存失败: ${error && error.message ? error.message : error}`, 'warning');
      return false;
    }
  }

  async queryLastStreamInfo(phoneId, platformType = '1') {
    const result = await this.callApi('/uniphone/instance/queryLastStreamInfo', {
      instanceIdList: [String(phoneId)],
      platformType: String(platformType || '1')
    });
    const list = (result.data && result.data.streamInfoList) || [];
    const info = list[0] || {};
    const lastStreamTime = Number(info.lastStreamTime) || 0;
    return { ...result, lastStreamTime };
  }

  async powerAction(action, { phoneId = '', platformType = '1' } = {}) {
    const target = String(phoneId || '');
    if (!target) return { ok: false, message: 'phoneId 不能为空', status: '', data: null };
    if (action === 'precheck') {
      return this.callApi('/uniphone/device/shutdownPreCheck', { cloudId: target });
    }
    if (action === 'power_off') {
      return this.callApi('/uniphone/device/shutdown', { phoneId: target, platformType: String(platformType || '1') });
    }
    if (action === 'reboot') {
      return this.callApi('/uniphone/device/reboot', { phoneId: target, platformType: String(platformType || '1') });
    }
    if (action === 'power_on') {
      return this.callApi('/uniphone/device/instancePrepareV2', { instanceId: target, platformType: String(platformType || '1') });
    }
    return { ok: false, message: '未知电源操作', status: '', data: null };
  }

  /**
   * 单台重进/保活：prepare（拉起）+ auth（刷新 token）+ 流信息（诊断）。
   * 成功口径：平台接受 prepare、auth 返回 deviceToken，且 list 中的 validStatus 正常。
   */
  async probePhone(phoneId, platformType = '1', { phone = null, readyTimeoutMs = 0 } = {}) {
    const startedAt = this.now();
    const target = String(phoneId || '').trim();
    const normalizedType = String(platformType || '1');
    const base = {
      ok: false,
      source: 'native',
      platformConfirmed: false,
      screenVerified: false,
      wsState: 'native_api',
      sessionExpired: false,
      clockSkew: false,
      transient: false,
      validStatus: null,
      prepareStatus: null,
      prepareProgress: null,
      progressBeforePrepare: null,
      lastStreamTime: 0,
      authOk: false,
      elapsedMs: 0,
      message: ''
    };
    if (!target) return { ...base, message: 'phoneId 不能为空' };

    const auth = this.readAuth();
    if (!auth.ok) {
      return { ...base, sessionExpired: true, message: auth.message || SESSION_EXPIRED_MESSAGE };
    }

    let current = phone || this.lastList.find(item => String(item.phoneId) === target) || null;
    if (!current) {
      const listed = await this.listPhones();
      if (!listed.ok) {
        return {
          ...base,
          sessionExpired: listed.sessionExpired === true,
          clockSkew: listed.clockSkew === true,
          transient: listed.transient === true,
          message: listed.message || '获取云手机列表失败'
        };
      }
      current = listed.phones.find(item => String(item.phoneId) === target) || null;
    }
    if (!current) {
      return { ...base, message: '平台列表中未找到该云手机' };
    }

    const readyTimeout = Math.min(Math.max(Number(readyTimeoutMs) || 60000, 10000), 120000);

    // 0) 平台过渡态（关机中/启动中）先等它落定：状态 3 时调用 prepare 会被平台忽略。
    let progress = await this.prepareProgress(target, normalizedType);
    if (progress.ok && ['2', '3'].includes(progress.progress)) {
      const settleDeadline = this.now() + Math.min(readyTimeout, 90000);
      while (this.now() < settleDeadline) {
        await sleep(5000);
        progress = await this.prepareProgress(target, normalizedType);
        if (!progress.ok || ['0', '1'].includes(progress.progress)) break;
      }
    }
    if (progress.sessionExpired) {
      return { ...base, sessionExpired: true, message: progress.message || SESSION_EXPIRED_MESSAGE };
    }
    if (progress.clockSkew) {
      return { ...base, clockSkew: true, message: progress.message || 'timestamp已失效' };
    }
    if (progress.ok && ['2', '3'].includes(progress.progress)) {
      return {
        ...base,
        transient: true,
        prepareProgress: progress.progress,
        message: '平台状态切换中，稍后重试',
        retryAfterMs: 60000,
        elapsedMs: this.now() - startedAt
      };
    }

    // prepare 前的真实状态：1 表示本次探针发现云机已关机并需要拉起。
    const progressBeforePrepare = progress.ok ? progress.progress : null;

    // 1) prepare：0（就绪）时用于重置平台计时，1（已关机）时用于拉起。
    const prepare = await this.prepareInstance(target, normalizedType);
    if (prepare.sessionExpired) {
      return { ...base, sessionExpired: true, message: prepare.message || SESSION_EXPIRED_MESSAGE };
    }
    if (!prepare.ok) {
      return {
        ...base,
        transient: prepare.transient === true,
        clockSkew: prepare.clockSkew === true,
        prepareStatus: prepare.prepareStatus,
        message: prepare.message || 'instancePrepareV2 失败',
        elapsedMs: this.now() - startedAt
      };
    }

    // 2) 等平台真正就绪（prepareProgress=0）。冷启动实测约 11 秒，关机约需 70–80 秒。
    let readyProgress = progress.ok ? progress.progress : null;
    let clockSkew = progress.clockSkew === true;
    const readyDeadline = this.now() + readyTimeout;
    while (this.now() < readyDeadline) {
      const currentProgress = await this.prepareProgress(target, normalizedType);
      if (!currentProgress.ok) {
        clockSkew = clockSkew || currentProgress.clockSkew === true;
        break;
      }
      readyProgress = currentProgress.progress;
      if (readyProgress === '0') break;
      await sleep(3000);
    }
    const progressReady = readyProgress === '0';

    // 3) auth：只有进度为 0 且平台下发 deviceToken 才算平台确认。
    const instanceAuth = await this.instanceAuth(target, {
      platformType: normalizedType,
      lockStatus: current.lockStatus == null ? 0 : current.lockStatus
    });
    // 单端点 auth 401 不升级为账号级重新登录：bookRecord 仍是登录态的有效探针。
    const authOk = instanceAuth.ok && !!instanceAuth.session.deviceToken;

    const stream = await this.queryLastStreamInfo(target, normalizedType);
    const lastStreamTime = stream.ok ? stream.lastStreamTime : 0;

    const validStatus = current.validStatus == null ? null : String(current.validStatus);
    const instanceStatus = current.instanceStatus == null ? null : String(current.instanceStatus);
    // 平台规则：24h 循环内“拉起”过即进入下一个循环。prepareProgress=0 就是拉起成功；
    // auth 只负责刷新每机 token，50008/未下发 token 不能让一次成功的拉起变成失败。
    const platformConfirmed = progressReady;

    const result = {
      ...base,
      ok: platformConfirmed,
      platformConfirmed,
      screenVerified: false,
      validStatus,
      instanceStatus,
      prepareStatus: prepare.prepareStatus,
      prepareProgress: readyProgress,
      progressBeforePrepare,
      lastStreamTime,
      authOk,
      authMessage: authOk ? '' : (instanceAuth.message || 'auth 未返回 deviceToken'),
      transient: !platformConfirmed
        && (prepare.transient === true || progress.transient === true),
      sessionExpired: false,
      clockSkew,
      message: platformConfirmed
        ? ''
        : '云机启动进度 ' + (readyProgress == null ? '未知' : readyProgress),
      elapsedMs: this.now() - startedAt
    };
    if (!platformConfirmed) {
      // 进度 1 表示 prepare 已受理但平台没有拉起（仍关机/被忽略）：30 秒后快速重试。
      // 进度 2/3 是平台过渡态，继续等满等待窗口后再按 60 秒退避。
      result.retryAfterMs = readyProgress === '1' ? 30000 : 60000;
    }
    return result;
  }
}

module.exports = {
  API_ORIGIN,
  PLATFORM_API,
  SESSION_EXPIRED_MESSAGE,
  parseStorageState,
  buildSignedHeaders,
  classifyResponse,
  CloudphoneNativeClient
};
