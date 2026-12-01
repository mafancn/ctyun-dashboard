'use strict';

/**
 * 云手机 24h 巡检协调器。
 *
 * 背景：平台规则是“云手机被拉起后 24 小时内不关机；超过 24 小时未被拉起才关机”。
 * 因此不需要为每个账号常驻一套 Python + Playwright + Chromium，只需要在截止时间前
 * 逐台进入实例、确认平台 WebSocket 已建立，然后立即停止 worker 释放内存。
 *
 * 本模块只负责调度（到期、顺序、并发、重试、暂停、持久化）；
 * 单台云手机的导航/等待/开机动作仍由 Python 侧车执行（AGENTS.md 的边界）。
 */

const PROBE_DEFAULTS = {
  intervalMs: 6 * 60 * 60 * 1000,
  retryMs: 30 * 60 * 1000,
  maxRetryMs: 4 * 60 * 60 * 1000,
  readyTimeoutMs: 180 * 1000,
  workerReadyTimeoutMs: 90 * 1000,
  listRefreshMs: 6 * 60 * 60 * 1000,
  batchSize: 20,
  gapMinMs: 3000,
  gapMaxMs: 8000,
  maxRuntimeMs: 2 * 60 * 60 * 1000,
  deadlineAlertMs: 20 * 60 * 60 * 1000,
  viewIdleMs: 10 * 60 * 1000,
  stopGraceMs: 30000,
  lockTimeoutMs: 45000,
  listRetries: 3,
  listRetryDelayMs: 2000,
  forcePowerOn: false,
  dryRun: false
};

function envInt(env, name, fallback, min) {
  const parsed = parseInt(env && env[name], 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(Number.isFinite(min) ? min : 0, parsed);
}

function envFlag(env, name) {
  const value = String((env && env[name]) || '').trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

function lifecycleMode(env = process.env) {
  return String((env && env.CLOUDPHONE_LIFECYCLE_MODE) || '').trim().toLowerCase();
}

function isHourlyLifecycle(env = process.env) {
  return lifecycleMode(env) === 'hourly';
}

function isProbeLifecycle(env = process.env) {
  // 'probe' 保留给内部与历史灰度测试；对外部署只认显式 'hourly'
  // （server.js 会把旧部署残留的 probe 归一为 continuous）。
  const mode = lifecycleMode(env);
  return mode === 'probe' || mode === 'hourly';
}

function parseProbeConfig(env = process.env) {
  const gapMinMs = envInt(env, 'CLOUDPHONE_PROBE_GAP_MS_MIN', PROBE_DEFAULTS.gapMinMs, 0);
  // 每小时重进模式默认 1 小时；旧 probe 模式保持 6 小时。
  const defaultIntervalSec = isHourlyLifecycle(env)
    ? 60 * 60
    : PROBE_DEFAULTS.intervalMs / 1000;
  return {
    intervalMs: envInt(env, 'CLOUDPHONE_PROBE_INTERVAL_SEC', defaultIntervalSec, 60) * 1000,
    // 原生保活（无浏览器）默认 1 小时一次；账号级 reentryIntervalSec 优先。
    nativeIntervalMs: envInt(env, 'CLOUDPHONE_NATIVE_INTERVAL_SEC', 60 * 60, 60) * 1000,
    // 【2026-11-17】浏览器 H5 真实进入确认的最小间隔（默认 1 小时）。
    // 与原生探针解耦：原生可 5/30 分钟一次，浏览器确认不得低于此值，避免频繁启停 Chromium。
    browserConfirmMinMs: envInt(env, 'CLOUDPHONE_BROWSER_CONFIRM_MIN_SEC', 60 * 60, 60) * 1000,
    // 【2026-11-26】原生账号的 H5 画面确认单独降频（默认 6 小时）。
    // 原生 API 已负责平台续期；H5 只做人工查看兜底，不能因画面失败拖住原生保活。
    nativeBrowserConfirmMs: envInt(env, 'CLOUDPHONE_NATIVE_BROWSER_CONFIRM_SEC', 6 * 60 * 60, 300) * 1000,
    retryMs: envInt(env, 'CLOUDPHONE_PROBE_RETRY_SEC', PROBE_DEFAULTS.retryMs / 1000, 60) * 1000,
    maxRetryMs: envInt(env, 'CLOUDPHONE_PROBE_MAX_RETRY_SEC', PROBE_DEFAULTS.maxRetryMs / 1000, 60) * 1000,
    readyTimeoutMs: envInt(env, 'CLOUDPHONE_PROBE_READY_TIMEOUT_SEC', PROBE_DEFAULTS.readyTimeoutMs / 1000, 30) * 1000,
    workerReadyTimeoutMs: envInt(env, 'CLOUDPHONE_PROBE_WORKER_READY_SEC', PROBE_DEFAULTS.workerReadyTimeoutMs / 1000, 10) * 1000,
    listRefreshMs: envInt(env, 'CLOUDPHONE_PROBE_LIST_REFRESH_SEC', PROBE_DEFAULTS.listRefreshMs / 1000, 60) * 1000,
    batchSize: envInt(env, 'CLOUDPHONE_PROBE_BATCH_SIZE', PROBE_DEFAULTS.batchSize, 1),
    gapMinMs,
    gapMaxMs: Math.max(gapMinMs, envInt(env, 'CLOUDPHONE_PROBE_GAP_MS_MAX', PROBE_DEFAULTS.gapMaxMs, 0)),
    maxRuntimeMs: envInt(env, 'CLOUDPHONE_PROBE_MAX_RUNTIME_SEC', PROBE_DEFAULTS.maxRuntimeMs / 1000, 60) * 1000,
    deadlineAlertMs: envInt(env, 'CLOUDPHONE_PROBE_DEADLINE_ALERT_SEC', PROBE_DEFAULTS.deadlineAlertMs / 1000, 60) * 1000,
    viewIdleMs: envInt(env, 'CLOUDPHONE_PROBE_VIEW_IDLE_SEC', PROBE_DEFAULTS.viewIdleMs / 1000, 60) * 1000,
    stopGraceMs: envInt(env, 'CLOUDPHONE_PROBE_STOP_GRACE_MS', PROBE_DEFAULTS.stopGraceMs, 1000),
    lockTimeoutMs: envInt(env, 'CLOUDPHONE_PROBE_LOCK_TIMEOUT_MS', PROBE_DEFAULTS.lockTimeoutMs, 1000),
    listRetries: envInt(env, 'CLOUDPHONE_PROBE_LIST_RETRIES', PROBE_DEFAULTS.listRetries, 1),
    listRetryDelayMs: envInt(env, 'CLOUDPHONE_PROBE_LIST_RETRY_DELAY_MS', PROBE_DEFAULTS.listRetryDelayMs, 0),
    forcePowerOn: envFlag(env, 'CLOUDPHONE_PROBE_FORCE_POWER_ON'),
    dryRun: envFlag(env, 'CLOUDPHONE_PROBE_DRY_RUN'),
    // 为空 = 所有云手机账号走 probe；非空 = 只有列出的账号走 probe，
    // 其余账号保持 continuous 常驻保活（用于单账号灰度）。
    probeAccountIds: String((env && env.CLOUDPHONE_PROBE_ACCOUNT_IDS) || '')
      .split(/[,\s]+/)
      .map(item => item.trim())
      .filter(Boolean)
  };
}

function safeNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/** 去掉 URL 查询串/token/storageState 片段，日志和 API 只使用这个结果。 */
function sanitizeProbeText(text, maxLen = 200) {
  let out = String(text == null ? '' : text);
  out = out.replace(/https?:\/\/[^\s]+/g, raw => {
    try {
      const parsed = new URL(raw);
      return parsed.origin + parsed.pathname;
    } catch (error) {
      return '[url]';
    }
  });
  out = out.replace(
    /((?:access_?|refresh_?|id_?)?token|storage[_-]?state|cookie|authorization)\s*[:=]\s*[^\s,;&]+/gi,
    '$1=[redacted]'
  );
  out = out.replace(/\s+/g, ' ').trim();
  return out.slice(0, Math.max(1, maxLen));
}

// 【2026-11-24 设备级卡死告警】账号级 deadline 是 20 小时，太长：单台云手机卡在
// 「平台状态切换中/云机正在加载」时，现场出现过 19 天无人发现。这里改为单台连续
// 失败 2 小时即告警（同一台 24 小时内最多一条），只提示人工处理，绝不自动重启
// 云手机（用户明确要求）。
const STUCK_ALERT_AFTER_MS = 2 * 60 * 60 * 1000;
const STUCK_ALERT_REPEAT_MS = 24 * 60 * 60 * 1000;
// 原生已确认就绪后的「新鲜期」：期内 H5 确认不再重复 prepare。
// 背景：浏览器路径失败会覆盖记录为 source=browser，若不单独记这个时间戳，
// 下一轮会再次 prepare，而 prepare 会重置实例流会话，正好把紧接的 H5 进入打断
// （现场：mtte20 原生已「确认平台就绪」，H5 却每轮都「等待平台连接超时」）。
const NATIVE_READY_FRESH_MS = 30 * 60 * 1000;
// 连续 H5 画面失败后的单机隔离窗口：隔离期间不再为这台手机拉起 Chromium。
const STUCK_QUARANTINE_MS = 6 * 60 * 60 * 1000;
// 登录态失效是账号级问题，重试无法自愈：阻断 6 小时内不再拉起浏览器/原生探针，
// 避免每 30 分钟白烧一次 Chromium；登录成功会把阻断清空并立即补跑。
const SESSION_EXPIRED_BLOCK_MS = 6 * 60 * 60 * 1000;
// 平台升级/更新状态：不是“卡死”，应保持原生续期并按短周期复查，而不是等 6 小时。
const UPDATING_RETRY_MS = 10 * 60 * 1000;
// 查看器画面健康证据的有效期：2 小时内出过真实画面，H5 网页失败只算网页自检失败。
const VIEWER_HEALTH_FRESH_MS = 2 * 60 * 60 * 1000;

function isCloudphoneUpdatingMessage(text) {
  return /云机更新中|云机升级中|系统升级中|更新中[，,]\s*请稍后/i.test(String(text || ''));
}

function normalizeProbeRecord(phoneId, raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    phoneId: String(phoneId || source.phoneId || ''),
    platformType: String(source.platformType || '1'),
    firstSeenAt: safeNumber(source.firstSeenAt),
    lastAttemptAt: safeNumber(source.lastAttemptAt),
    lastProbeAt: safeNumber(source.lastProbeAt),
    lastOk: source.lastOk === true,
    // 成功来源：旧记录没有 source 字段，按浏览器处理。
    source: source.source === 'native' ? 'native' : 'browser',
    platformConfirmed: source.platformConfirmed === true
      ? true
      : (source.platformConfirmed === false ? false : null),
    validStatus: source.validStatus == null ? null : String(source.validStatus),
    instanceStatus: source.instanceStatus == null ? null : String(source.instanceStatus),
    prepareStatus: source.prepareStatus == null ? null : String(source.prepareStatus),
    prepareProgress: source.prepareProgress == null ? null : String(source.prepareProgress),
    progressBeforePrepare: source.progressBeforePrepare == null ? null : String(source.progressBeforePrepare),
    lastStreamTime: safeNumber(source.lastStreamTime),
    authOk: source.authOk === true,
    wsState: String(source.wsState || ''),
    phoneStatus: String(source.phoneStatus || ''),
    screenVerified: source.screenVerified === true,
    whiteRatio: safeNumber(source.whiteRatio),
    blackRatio: safeNumber(source.blackRatio),
    durationMs: safeNumber(source.durationMs),
    failCount: safeNumber(source.failCount),
    nextRetryAt: safeNumber(source.nextRetryAt),
    // 最近一次 H5 真实进入云机内部的时间；浏览器确认按 60 分钟一次调度。
    lastBrowserConfirmedAt: safeNumber(source.lastBrowserConfirmedAt),
    // 原生探针发现云机被关机/过渡态时，提前排一次浏览器确认。
    browserDueAt: safeNumber(source.browserDueAt),
    // 下一次允许拉起浏览器 H5 的时间：H5 失败不再阻塞原生续期。
    browserNextAt: safeNumber(source.browserNextAt),
    // 画面连续失败独立计数（原生成功不清零，只有 H5 画面成功才清零）。
    streamFailCount: safeNumber(source.streamFailCount),
    streamFailSince: safeNumber(source.streamFailSince),
    streamStuckAt: safeNumber(source.streamStuckAt),
    // 平台明确返回“云机更新中”时单独标记：这是平台侧升级，不是实例卡死。
    updating: source.updating === true,
    updatingSince: safeNumber(source.updatingSince),
    // 最近一次通过原生查看器实际取到画面帧的时间（强于 H5 网页自检）。
    lastViewerOkAt: safeNumber(source.lastViewerOkAt),
    lastH5ErrorAt: safeNumber(source.lastH5ErrorAt),
    // 【2026-11-24 设备级卡死告警】连续失败起点与最近告警时间（仅告警，不重启）。
    failSince: safeNumber(source.failSince),
    stuckAlertAt: safeNumber(source.stuckAlertAt),
    // 【2026-11-24】原生最后一次确认「平台就绪」的时间：浏览器失败会覆盖
    // source/lastOk，这个字段单独保留，供下一轮跳过重复 prepare。
    lastNativeReadyAt: safeNumber(source.lastNativeReadyAt),
    // 连续 H5 失败后的单机隔离截止时间（仅隔离浏览器确认，不自动重启云机）。
    quarantineUntil: safeNumber(source.quarantineUntil),
    message: sanitizeProbeText(source.message || '')
  };
}

/**
 * 云手机开关机状态（与平台 prepareProgress 对齐）：
 *   0 = 就绪/开机运行中；1/2/3 = 已关机或关机/启动过渡中。
 * 浏览器账号没有 prepareProgress 时，回退到 WS 状态/phoneStatus。
 */
function resolveCloudphonePowerState({ prepareProgress = null, wsState = '', phoneStatus = '' } = {}) {
  if (prepareProgress !== null && prepareProgress !== undefined && String(prepareProgress) !== '') {
    return String(prepareProgress) === '0' ? 'running' : 'stopped';
  }
  const ws = String(wsState || '');
  const status = String(phoneStatus || '');
  if (['websocket_active', 'websocket_idle', 'instance_ready'].includes(ws) || status === 'running') {
    return 'running';
  }
  if (['closed', 'disconnected'].includes(ws) || status === 'offline') {
    return 'stopped';
  }
  return 'unknown';
}

function nextRetryDelayMs(attempts, config = PROBE_DEFAULTS) {
  const count = Math.max(1, parseInt(attempts, 10) || 1);
  const base = config.retryMs || PROBE_DEFAULTS.retryMs;
  const cap = config.maxRetryMs || PROBE_DEFAULTS.maxRetryMs;
  return Math.min(cap, base * Math.pow(2, count - 1));
}

/**
 * 合并最新手机列表：按 phoneId 更新，未出现的标记 missingSince，绝不直接删除。
 * 平台接口偶发漏返回时，不能因此丢掉 50 台手机的巡检状态。
 */
function pickPhoneDisplay(item, previous) {
  return {
    specification: item.specification || previous?.specification || null,
    setMeal: item.setMeal || previous?.setMeal || null,
    attributes: Array.isArray(item.attributes) ? item.attributes : (previous?.attributes || []),
    startTime: String(item.startTime || previous?.startTime || ''),
    endTime: String(item.endTime || previous?.endTime || ''),
    orderType: String(item.orderType || previous?.orderType || '')
  };
}

function mergeKnownPhones(existing, discovered, now) {
  const map = new Map();
  for (const item of Array.isArray(existing) ? existing : []) {
    if (!item || !item.phoneId) continue;
    const id = String(item.phoneId);
    map.set(id, {
      phoneId: id,
      platformType: String(item.platformType || '1'),
      lockStatus: String(item.lockStatus ?? 0),
      phoneName: String(item.phoneName || ''),
      // 型号/套餐/有效期等展示字段随已知列表持久化，重启后无需等下一轮探针才能显示。
      ...pickPhoneDisplay(item, null),
      firstSeenAt: safeNumber(item.firstSeenAt) || now,
      lastSeenAt: safeNumber(item.lastSeenAt) || now,
      missingSince: safeNumber(item.missingSince)
    });
  }
  const added = [];
  const seen = new Set();
  for (const item of Array.isArray(discovered) ? discovered : []) {
    if (!item || !item.phoneId) continue;
    const id = String(item.phoneId);
    seen.add(id);
    const previous = map.get(id);
    const next = {
      phoneId: id,
      platformType: String(item.platformType || previous?.platformType || '1'),
      lockStatus: String(item.lockStatus ?? previous?.lockStatus ?? 0),
      phoneName: String(item.phoneName || previous?.phoneName || ''),
      ...pickPhoneDisplay(item, previous),
      firstSeenAt: previous?.firstSeenAt || now,
      lastSeenAt: now,
      missingSince: 0
    };
    if (!previous) added.push(next);
    map.set(id, next);
  }
  const removed = [];
  for (const [id, item] of map.entries()) {
    if (seen.has(id)) continue;
    if (!item.missingSince) {
      item.missingSince = now;
      removed.push(item);
    }
  }
  return { knownPhones: [...map.values()], added, removed };
}

function computeDuePhones({
  knownPhones,
  probes,
  now,
  config = PROBE_DEFAULTS,
  phonesDiscoveredAt = 0,
  forceAll = false,
  forcePhoneId = ''
}) {
  const known = Array.isArray(knownPhones) ? knownPhones : [];
  const probeMap = probes && typeof probes === 'object' ? probes : {};
  const needsDiscovery = known.length === 0
    || !phonesDiscoveredAt
    || now - phonesDiscoveredAt >= (config.listRefreshMs || PROBE_DEFAULTS.listRefreshMs);
  const due = [];
  for (const item of known) {
    if (!item || !item.phoneId) continue;
    const id = String(item.phoneId);
    const record = normalizeProbeRecord(id, probeMap[id]);
    const explicitlyForced = forcePhoneId && String(forcePhoneId) === id;
    const forced = forceAll || explicitlyForced;
    // 列表已确认不存在的手机不再排期：否则每轮都会以“平台列表中未找到”失败，
    // 且永远无法自愈。它一旦重新出现在平台列表里，mergeKnownPhones 会清空
    // missingSince，下一轮自动恢复巡检。用户点名强制某台时仍放行一次。
    if (!explicitlyForced && safeNumber(item.missingSince)) continue;
    // 单机画面连续失败隔离：隔离期内不再拉起 Chromium，用户手动指定时仍放行一次。
    if (!forced && safeNumber(record.quarantineUntil) > now) continue;
    // 原生发现云机被关机/过渡态时排的浏览器补确认，优先于普通轮次间隔。
    const browserPending = safeNumber(record.browserDueAt) > 0 && safeNumber(record.browserDueAt) <= now;
    if (!forced && !browserPending) {
      if (record.nextRetryAt && record.nextRetryAt > now) continue;
      if (record.lastProbeAt && now - record.lastProbeAt < (config.intervalMs || PROBE_DEFAULTS.intervalMs)) continue;
    }
    due.push({
      ...item,
      phoneId: id,
      platformType: String(item.platformType || '1'),
      lastProbeAt: record.lastProbeAt,
      nextRetryAt: record.nextRetryAt,
      browserPending,
      priority: browserPending ? 0 : (record.lastProbeAt || 0)
    });
  }
  due.sort((a, b) => (a.priority - b.priority) || String(a.phoneId).localeCompare(String(b.phoneId)));
  const filtered = forcePhoneId
    ? due.filter(item => String(item.phoneId) === String(forcePhoneId))
    : due;
  return { needsDiscovery, due: filtered };
}

/**
 * 计算“下一台到期云手机”的时间戳。
 *
 * 每小时重进的计时单位是**单台云手机**：每台按自己的 lastProbeAt + interval
 * 独立计算。不能用某个账号级时间戳代替，否则多台账号会出现“第一台刚重进完，
 * UI 却显示下一轮还在一小时后”的错觉。
 */
function computeNextDueAt({ knownPhones, probes, now, config = PROBE_DEFAULTS }) {
  const probeMap = probes && typeof probes === 'object' ? probes : {};
  const intervalMs = config.intervalMs || PROBE_DEFAULTS.intervalMs;
  let earliest = 0;
  for (const item of Array.isArray(knownPhones) ? knownPhones : []) {
    if (!item || !item.phoneId) continue;
    // 平台列表已确认不存在的手机不参与“下次到期”计算，否则 UI 会一直显示
    // 一台永远不会成功的手机即将到期。
    if (safeNumber(item.missingSince)) continue;
    const record = normalizeProbeRecord(item.phoneId, probeMap[item.phoneId]);
    let dueAt;
    if (record.quarantineUntil && now < record.quarantineUntil) dueAt = record.quarantineUntil;
    else if (record.browserDueAt) dueAt = record.browserDueAt;
    else if (record.nextRetryAt) dueAt = record.nextRetryAt;
    else if (record.lastProbeAt) dueAt = record.lastProbeAt + intervalMs;
    else dueAt = now;
    if (!earliest || dueAt < earliest) earliest = dueAt;
  }
  return earliest;
}

function reconcileProbeState(account, { now = Date.now(), bootId = '' } = {}) {
  if (!account) return false;
  const stats = account.stats = account.stats || {};
  const probe = stats.cloudphoneProbe = (
    stats.cloudphoneProbe && typeof stats.cloudphoneProbe === 'object'
      ? stats.cloudphoneProbe
      : {}
  );
  let changed = false;
  if (probe.running && probe.bootId !== bootId) {
    probe.running = false;
    probe.runningSince = 0;
    changed = true;
  }
  if (probe.mode !== 'probe') {
    probe.mode = 'probe';
    changed = true;
  }
  if (probe.bootId !== bootId) {
    probe.bootId = bootId;
    changed = true;
  }
  return changed;
}

class ProbeMutex {
  constructor() {
    this.holder = null;
    this.waiters = [];
  }

  isHeld() {
    return !!this.holder;
  }

  heldBy() {
    return this.holder;
  }

  acquire({ kind = 'probe', accountId = '', timeoutMs = PROBE_DEFAULTS.lockTimeoutMs } = {}) {
    if (!this.holder) {
      return Promise.resolve(this._setHolder(kind, accountId));
    }
    return new Promise((resolve, reject) => {
      const waiter = { kind, accountId, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('等待云手机 worker 锁超时'));
      }, Math.max(1000, timeoutMs));
      if (waiter.timer.unref) waiter.timer.unref();
      this.waiters.push(waiter);
    });
  }

  _setHolder(kind, accountId) {
    this.holder = { kind, accountId, since: Date.now() };
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this._release();
    };
  }

  _release() {
    const next = this.waiters.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve(this._setHolder(next.kind, next.accountId));
      return;
    }
    this.holder = null;
  }

  release() {
    if (!this.holder) return;
    this._release();
  }
}

class CloudphoneProbeCoordinator {
  constructor({
    getAccounts,
    getClient,
    taskGate,
    appendLog,
    saveConfig,
    sendNotification,
    isBusy,
    env = process.env,
    now = () => Date.now(),
    sleep,
    bootId
  } = {}) {
    this.getAccounts = getAccounts || (() => []);
    this.getClient = getClient || (() => null);
    this.taskGate = taskGate || (() => true);
    this.appendLog = appendLog || (() => {});
    this.saveConfig = saveConfig || (() => {});
    this.sendNotification = sendNotification || (() => {});
    this.isBusy = isBusy || (() => false);
    this.env = env;
    this.config = parseProbeConfig(env);
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.sleep = typeof sleep === 'function'
      ? sleep
      : ms => new Promise(resolve => {
        const timer = setTimeout(resolve, ms);
        if (timer.unref) timer.unref();
      });
    this.bootId = bootId || `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    this.mutex = new ProbeMutex();
    this.started = false;
    this.ticking = false;
    this.housekeeping = false;
    this.running = false;
    this.runningAccountId = '';
    this.abortRequested = false;
    this.forceTarget = null;
    this.pauseReasons = new Map();
    this.viewerLeases = new Map();
    this.saveTimer = null;
    this.savePending = false;
    this.current = null;
  }

  isProbeMode() {
    return isProbeLifecycle(this.env);
  }

  isHourlyMode() {
    return isHourlyLifecycle(this.env);
  }

  /** 账号级原生保活不受全局生命周期限制：只要有一个 native 账号就需要调度。 */
  hasNativeAccounts() {
    return (this.getAccounts() || []).some(account => (
      account
      && account.platform === 'cloudphone'
      && account.nativeKeepAlive === true
    ));
  }

  /** 协调器是否应运行（hourly/probe 全局模式，或存在 native 账号）。 */
  isEnabled() {
    return this.isProbeMode() || this.hasNativeAccounts();
  }

  _taskLabel() {
    return this.isHourlyMode() ? '重进' : '巡检';
  }

  getMode() {
    if (this.isProbeMode()) return 'probe';
    return this.hasNativeAccounts() ? 'native' : 'continuous';
  }

  isProbeAccount(account) {
    if (!account || account.platform !== 'cloudphone') return false;
    // 账号级 opt-in：即使全局是 continuous 也由协调器按到期时间调度。
    if (account.nativeKeepAlive === true) return true;
    if (!this.isProbeMode()) return false;
    const ids = this.config.probeAccountIds || [];
    if (!ids.length) return true;
    // 白名单同时支持账号 ID、备注名和登录号码，灰度时可以直接写「139」。
    return [account.id, account.name, account.user]
      .map(value => String(value || '').trim())
      .some(value => value && ids.includes(value));
  }

  getAccountMode(account) {
    if (account && account.nativeKeepAlive === true) return 'native';
    return this.isProbeAccount(account) ? 'probe' : 'continuous';
  }

  start() {
    this.started = true;
    const accounts = this.getAccounts() || [];
    for (const account of accounts) {
      if (account && this.isProbeAccount(account)) {
        reconcileProbeState(account, { now: this.now(), bootId: this.bootId });
      }
    }
    const nativeAccounts = (accounts || []).filter(account => (
      account && account.platform === 'cloudphone' && account.nativeKeepAlive === true
    ));
    if (nativeAccounts.length) {
      const message = `原生 API 保活账号 ${nativeAccounts.length} 个：${nativeAccounts.map(account => account.name || account.id).join('、')}（无需浏览器）`;
      this.appendLog('CLOUDPHONE', message, 'info');
      console.log(`[CLOUDPHONE] ${message}`);
    }
    if (this.isProbeMode()) {
      const ids = this.config.probeAccountIds || [];
      const label = this.isHourlyMode() ? '定时重进' : '巡检';
      if (!ids.length) {
        const message = `${label}模式：未配置账号白名单，所有云手机账号将参与串行${label}`;
        this.appendLog('CLOUDPHONE', message, 'info');
        console.log(`[CLOUDPHONE] ${message}`);
      } else {
        const cloudAccounts = accounts.filter(account => account && account.platform === 'cloudphone');
        const matched = cloudAccounts.filter(account => this.isProbeAccount(account));
        const message = matched.length
          ? `${label}灰度白名单命中 ${matched.length} 个云手机账号：${matched.map(account => account.name || account.id).join('、')}`
          : `${label}白名单配置了 ${ids.length} 个账号，但未命中任何云手机账号；所有账号将继续常驻保活。请检查 CLOUDPHONE_PROBE_ACCOUNT_IDS。`;
        this.appendLog('CLOUDPHONE', message, matched.length ? 'info' : 'warning');
        // 同时写 stdout/stderr，Docker 部署时 docker logs 能第一时间看到白名单是否命中。
        if (matched.length) console.log(`[CLOUDPHONE] ${message}`);
        else console.warn(`[CLOUDPHONE] ${message}`);
      }
    }
  }

  stop() {
    this.started = false;
    this.flushSave();
    const account = (this.getAccounts() || []).find(item => item.id === this.runningAccountId);
    if (account) {
      const client = this.getClient(account);
      if (client && typeof client.stopKeepAliveWorker === 'function') {
        try { client.stopKeepAliveWorker({ graceMs: 1000 }); } catch (error) { /* 进程可能已退出 */ }
      }
    }
  }

  async tick(reason = 'timer') {
    if (!this.started || !this.isEnabled()) return;
    // 即使有巡检在跑，也必须执行 housekeeping：
    // 否则 viewer 死租约会一直占着全局 worker 锁，后续查看全部卡在“正在唤醒”。
    await this._safeHousekeeping();
    if (this.ticking || this.running) return;
    this.ticking = true;
    try {
      // 暂停按账号隔离：查看 A 账号不能阻塞 B/C 账号的 native 探针。
      if (this.isBusy && this.isBusy()) return;
      const accounts = this._eligibleAccounts();
      if (!accounts.length) return;
      this._alertDeadlines(accounts);
      if (this.config.dryRun) {
        this._logDryRun(accounts);
        return;
      }
      const candidate = this._pickCandidate(accounts);
      if (!candidate) return;
      await this.runAccountSweep(candidate, reason);
    } finally {
      this.ticking = false;
    }
  }

  async pause(reason, { abort = false, ttlMs = 30 * 60 * 1000, accountId = '' } = {}) {
    if (!reason) return;
    const expiresAt = this.now() + Math.max(1000, ttlMs);
    // 从 reason 解析账号：viewer:<id>:<session> / power:<id> / gate_off:<id>
    const targetAccountId = String(accountId || String(reason).split(':')[1] || '').trim();
    this.pauseReasons.set(reason, { expiresAt, abort, accountId: targetAccountId });
    // 只中止“被暂停账号自己”的巡检；查看 A 账号不能打断 B 账号正在进行的探针。
    if (abort && this.runningAccountId
        && (!targetAccountId || this.runningAccountId === targetAccountId)) {
      this.abortRequested = true;
      const account = (this.getAccounts() || []).find(item => item.id === this.runningAccountId);
      if (account) {
        const client = this.getClient(account);
        if (client && typeof client.stopKeepAliveWorkerAsync === 'function') {
          try {
            await client.stopKeepAliveWorkerAsync({ timeoutMs: this.config.stopGraceMs });
          } catch (error) { /* 巡检循环会处理退出 */ }
        }
      }
    }
  }

  resume(reason) {
    if (reason) this.pauseReasons.delete(reason);
  }

  isPaused() {
    this._prunePauses();
    return this.pauseReasons.size > 0;
  }

  /** 暂停是否命中该账号；没有账号 id 的历史原因按全局处理。 */
  isAccountPaused(account) {
    this._prunePauses();
    if (!this.pauseReasons.size) return false;
    const id = String(account && account.id || '');
    if (!id) return true;
    for (const reason of this.pauseReasons.keys()) {
      if (String(reason).includes(id)) return true;
    }
    return false;
  }

  triggerNow(accountId = '', phoneId = '') {
    let account = null;
    if (accountId) {
      account = (this.getAccounts() || []).find(item => item.id === accountId);
      if (!account || !this.isProbeAccount(account)) return false;
    }
    // 手动“立即重进”必须真正走一次 H5 验证：清掉 H5 冷却窗口，
    // 否则用户点击后只会跑原生、看不到画面恢复结果。
    if (account && phoneId) {
      const record = this._probes(account)[String(phoneId)];
      if (record) {
        record.browserNextAt = 0;
        record.browserDueAt = this.now();
        this._scheduleSave();
      }
    }
    this.forceTarget = {
      accountId: String(accountId || ''),
      phoneId: String(phoneId || ''),
      at: this.now()
    };
    return true;
  }

  getStatus() {
    return {
      mode: this.getMode(),
      paused: this.isPaused(),
      pauseReasons: [...this.pauseReasons.keys()],
      running: this.running,
      current: this.current ? { ...this.current } : null,
      mutex: this.mutex.heldBy(),
      probeAccountIds: [...(this.config.probeAccountIds || [])],
      nativeAccounts: (this.getAccounts() || []).filter(account => (
        account && account.platform === 'cloudphone' && account.nativeKeepAlive === true
      )).map(account => account.id),
      config: { ...this.config }
    };
  }

  getAccountView(account) {
    if (!account || account.platform !== 'cloudphone') return null;
    const stats = account.stats || {};
    const probe = stats.cloudphoneProbe || {};
    const known = Array.isArray(stats.cloudphoneKnownPhones) ? stats.cloudphoneKnownPhones : [];
    const probes = stats.cloudphoneProbes && typeof stats.cloudphoneProbes === 'object' ? stats.cloudphoneProbes : {};
    const now = this.now();
    const dueInfo = computeDuePhones({
      knownPhones: known,
      probes,
      now,
      config: this._accountConfig(account),
      phonesDiscoveredAt: safeNumber(probe.phonesDiscoveredAt)
    });
    let overdueCount = 0;
    let stuckCount = 0;
    for (const phone of known) {
      const record = normalizeProbeRecord(phone.phoneId, probes[phone.phoneId]);
      const anchor = record.lastProbeAt || record.lastAttemptAt;
      if (anchor && now - anchor >= this.config.deadlineAlertMs) overdueCount++;
      // 【2026-11-24】设备级卡死（连续失败 ≥ 2 小时）：卡片上显示红色徽章，
      // 提醒人工处理后端不会自动重启云手机。
      // 【2026-11-26】画面卡死也算卡死，即使原生平台保活成功。
      if ((record.failSince && now - record.failSince >= STUCK_ALERT_AFTER_MS)
          || (record.streamFailSince && now - record.streamFailSince >= STUCK_ALERT_AFTER_MS)) {
        stuckCount++;
      }
    }
    this._prunePauses();
    const pausedForAccount = [...this.pauseReasons.keys()]
      .some(reason => String(reason).includes(account.id));
    return {
      lifecycleMode: this.getAccountMode(account),
      enabled: account.enabled !== false && (account.features || {}).keepAlive !== false,
      intervalSec: Math.round(this._accountConfig(account).intervalMs / 1000),
      running: this.runningAccountId === account.id,
      paused: pausedForAccount,
      lastSweepAt: safeNumber(probe.lastSweepAt),
      nextSweepAt: safeNumber(probe.nextSweepAt),
      lastResult: String(probe.lastResult || ''),
      lastReason: sanitizeProbeText(probe.lastReason || ''),
      batchDone: safeNumber(probe.batchDone),
      batchTotal: safeNumber(probe.batchTotal),
      dueCount: dueInfo.due.length,
      totalCount: known.length,
      overdueCount,
      stuckCount,
      discovering: dueInfo.needsDiscovery,
      blocked: probe.blocked || null,
      blockedUntil: safeNumber(probe.blockedUntil),
      requiresRelogin: probe.requiresRelogin === true || probe.blocked === 'session_expired',
      phonesDiscoveredAt: safeNumber(probe.phonesDiscoveredAt),
      current: this.runningAccountId === account.id ? (this.current ? { ...this.current } : null) : null
    };
  }

  /**
   * 【2026-11-26】查看器实际取到画面帧 = 比 H5 网页自检更强的健康证据。
   * 云手机原生查看器能正常出画面时，H5 页面即使卡在“更新中/加载中”，
   * 也不能把设备判成画面卡死或离线。
   */
  markViewerScreenOk(account, phoneId) {
    if (!account || account.platform !== 'cloudphone') return false;
    const target = String(phoneId || account.browserPhoneId || '').trim();
    if (!target) return false;
    const probes = this._probes(account);
    const record = probes[target];
    if (!record) return false;
    const now = this.now();
    const previousOkAt = safeNumber(record.lastViewerOkAt);
    record.lastAttemptAt = now;
    record.lastProbeAt = now;
    record.lastOk = true;
    record.source = 'native';
    record.platformConfirmed = true;
    record.screenVerified = true;
    record.lastNativeReadyAt = now;
    record.lastViewerOkAt = now;
    record.lastBrowserConfirmedAt = now;
    record.browserNextAt = 0;
    record.browserDueAt = 0;
    record.nextRetryAt = 0;
    record.failCount = 0;
    record.failSince = 0;
    record.stuckAlertAt = 0;
    record.streamFailCount = 0;
    record.streamFailSince = 0;
    record.streamStuckAt = 0;
    record.updating = false;
    record.updatingSince = 0;
    record.lastH5ErrorAt = 0;
    record.message = '';
    this._scheduleSave();
    if (!previousOkAt || now - previousOkAt > 5 * 60 * 1000) {
      this._log(account, `查看器画面正常：phoneId=${target}，已刷新平台与画面健康状态`, 'info');
    }
    return true;
  }

  getPhoneProbeView(account, phoneId) {
    if (!account || !account.stats) return null;
    const probes = account.stats.cloudphoneProbes || {};
    const record = probes[phoneId];
    if (!record) return null;
    const normalized = normalizeProbeRecord(phoneId, record);
    const now = this.now();
    const stuckSince = safeNumber(normalized.failSince);
    const stuckMs = stuckSince ? Math.max(0, now - stuckSince) : 0;
    const streamSince = safeNumber(normalized.streamFailSince);
    const streamMs = streamSince ? Math.max(0, now - streamSince) : 0;
    const streamStuck = !!streamSince && streamMs >= STUCK_ALERT_AFTER_MS;
    return {
      ...normalized,
      nextProbeAt: normalized.nextRetryAt
        || (normalized.lastProbeAt
          ? normalized.lastProbeAt + this._accountConfig(account).intervalMs
          : 0),
      overdue: !!((normalized.lastProbeAt || normalized.lastAttemptAt)
        && now - (normalized.lastProbeAt || normalized.lastAttemptAt) >= this.config.deadlineAlertMs),
      // 连续失败 ≥ 2 小时：前端显示红色徽章，提示人工处理（不自动重启）。
      stuck: (!!stuckSince && stuckMs >= STUCK_ALERT_AFTER_MS) || streamStuck,
      stuckSince: stuckSince || streamSince || 0,
      stuckHours: (stuckSince || streamSince)
        ? Math.max(1, Math.round(Math.max(stuckMs, streamMs) / 3600000))
        : 0,
      streamStuck,
      streamStuckSince: streamSince || 0,
      streamStuckHours: streamSince ? Math.max(1, Math.round(streamMs / 3600000)) : 0
    };
  }

  /**
   * 这台手机本轮是否需要浏览器 H5 真实进入确认。
   * 确认间隔直接跟随账号级“重进间隔”（面板设置 5/10/30/60 分钟，就多久一次 H5）；
   * 原生探针发现关机/过渡态时用 browserDueAt 提前插队补一次。
   */
  _browserConfirmationDue(account, phone) {
    const record = normalizeProbeRecord(phone.phoneId, this._probes(account)[phone.phoneId]);
    const now = this.now();
    const accountCfg = this._accountConfig(account);
    // 原生发现关机/过渡态时，仍要允许一次立即补确认（优先于降频窗口）。
    if (safeNumber(record.quarantineUntil) > now) return false;
    if (safeNumber(record.browserDueAt) && safeNumber(record.browserDueAt) <= now) return true;
    // H5 失败后的独立冷却窗口：窗口内只跑原生保活，不再拉起 Chromium。
    if (safeNumber(record.browserNextAt) > now) return false;
    // 【2026-11-17】浏览器 H5 确认有独立下限（默认 1 小时）：账号级重进间隔可能设为
    // 5/30 分钟（原生 API 很廉价），但每次都拉起 Chromium 代价极高 —— 实测每天
    // 365 次浏览器启停是容器 CPU 的主要来源之一。
    // 【2026-11-26】原生账号 H5 只做画面兜底，确认间隔进一步降到 6 小时；
    // 原生 prepare/auth 仍按账号的 5 分钟节奏独立运行。
    const nativeConfirmMs = Math.max(
      safeNumber(this.config.nativeBrowserConfirmMs) || 0,
      accountCfg.browserConfirmMs || 0
    );
    const confirmMs = account.nativeKeepAlive === true
      ? nativeConfirmMs
      : (accountCfg.browserConfirmMs || accountCfg.intervalMs || PROBE_DEFAULTS.intervalMs);
    const last = safeNumber(record.lastBrowserConfirmedAt);
    return !last || now - last >= confirmMs;
  }

  async openViewer(accountId, { phoneId = '', mode = 'viewer', sessionId = '' } = {}) {
    const account = (this.getAccounts() || []).find(item => item.id === accountId && item.platform === 'cloudphone');
    if (!account) throw new Error('账号不存在');
    if (!this.isProbeAccount(account)) throw new Error('该账号当前为常驻保活模式，未启用巡检');
    const session = String(sessionId || `view_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
    if (mode !== 'login' && !account.browserStorageState) {
      throw new Error('账号尚未登录，请先完成短信登录');
    }
    // 同一账号/手机重复打开查看页时复用已存活的查看会话，避免每次刷新都新建
    // viewer 租约、占满全局 worker 锁，最终所有打开都卡在“正在唤醒”。
    const phoneKey = String(phoneId || account.browserPhoneId || '').trim();
    if (mode !== 'login') {
      const existing = [...this.viewerLeases.values()].find(lease =>
        lease.accountId === accountId
        && (!phoneKey || String(lease.phoneId) === phoneKey));
      if (existing) {
        const existingClient = this.getClient(account);
        const alive = !!(existingClient && (existingClient.process || existingClient.workerRunning));
        if (alive) {
          const now = this.now();
          existing.lastActivity = now;
          existing.expiresAt = now + 2 * 60 * 60 * 1000;
          const pause = this.pauseReasons.get(`viewer:${accountId}:${existing.sessionId}`);
          if (pause) pause.expiresAt = existing.expiresAt;
          this._log(account, `复用已打开的查看会话（${existing.mode}${phoneKey ? '，phoneId=' + phoneKey : ''}）`);
          return {
            sessionId: existing.sessionId,
            expiresAt: existing.expiresAt,
            mode: existing.mode,
            reused: true
          };
        }
        await this.closeViewer(existing.accountId, existing.sessionId);
      }
    }
    // 先清理 worker 已退出的残留查看租约，避免新的查看被旧锁拖住。
    await this._safeHousekeeping();
    const pauseReason = `viewer:${accountId}:${session}`;
    await this.pause(pauseReason, { abort: true, ttlMs: 2 * 60 * 60 * 1000, accountId });
    // 查看器是账号级资源：不同账号各自一个 viewer worker，不抢全局浏览器 worker 锁。
    // 同一账号的重复打开已在上方复用存活租约；只有浏览器巡检需要全局锁。
    const release = () => {};
    let startedWorker = false;
    try {
      const client = this.getClient(account);
      const desiredMode = mode === 'login' ? 'login' : 'viewer';
      if (client.process && (client.workerMode === 'probe'
          || (desiredMode === 'login' && client.workerMode !== 'login'))) {
        await client.stopKeepAliveWorkerAsync({ timeoutMs: this.config.stopGraceMs });
      }
      if (!client.workerRunning) {
        // 原生账号先取一次 auth 会话，viewer 页面可直接 player.open，
        // 绕过 H5 getAuthParams 在 player 创建前被跳过的时序竞态。
        const targetPhoneId = String(phoneId || account.browserPhoneId || '').trim();
        const knownPhone = targetPhoneId ? this._findKnownPhone(account, targetPhoneId) : null;
        const platformType = knownPhone ? knownPhone.platformType : '1';
        let nativeSession = null;
        if (desiredMode === 'viewer' && targetPhoneId
            && typeof client.fetchNativeViewerSession === 'function') {
          nativeSession = await client.fetchNativeViewerSession(targetPhoneId, platformType)
            .catch(() => null);
          if (nativeSession) {
            this._log(account, `已预取原生查看会话（phoneId=${targetPhoneId}）`);
          }
        }
        const started = client.startKeepAliveWorker({ mode: desiredMode, nativeSession });
        if (started === false) throw new Error('启动查看会话失败');
        startedWorker = true;
        // viewer 首次导航可能遇到平台超时并重试，就绪等待必须覆盖 3 次导航。
        const ready = await client.waitForWorkerReady(
          Math.max(this.config.workerReadyTimeoutMs, this.config.readyTimeoutMs)
        );
        if (ready.loginRequired && desiredMode !== 'login') {
          throw new Error('登录态已失效，请重新登录');
        }
      }
      if (phoneId && desiredMode !== 'login') {
        const phone = this._findKnownPhone(account, phoneId);
        const platformType = phone ? phone.platformType : '1';
        await client.selectPhone(phoneId, platformType, {
          persist: false,
          lockStatus: phone ? phone.lockStatus : 0
        });
      }
      const now = this.now();
      const lease = {
        accountId,
        phoneId: String(phoneId || ''),
        mode: desiredMode,
        sessionId: session,
        lastActivity: now,
        expiresAt: now + 2 * 60 * 60 * 1000,
        release
      };
      this.viewerLeases.set(session, lease);
      this._log(account, `已打开临时查看会话（${desiredMode}${phoneId ? '，phoneId=' + phoneId : ''}）`);
      return { sessionId: session, expiresAt: lease.expiresAt, mode: desiredMode };
    } catch (error) {
      if (startedWorker) {
        const client = this.getClient(account);
        if (client && typeof client.stopKeepAliveWorkerAsync === 'function') {
          try { await client.stopKeepAliveWorkerAsync({ timeoutMs: this.config.stopGraceMs }); } catch (stopError) { /* 已退出 */ }
        }
      }
      try { release(); } catch (releaseError) { /* 已释放 */ }
      this.resume(pauseReason);
      throw error;
    }
  }

  async touchViewer(accountId, sessionId, phoneId = '') {
    const lease = this.viewerLeases.get(String(sessionId || ''));
    if (!lease || lease.accountId !== accountId) return null;
    const now = this.now();
    lease.lastActivity = now;
    lease.expiresAt = now + 2 * 60 * 60 * 1000;
    if (phoneId) lease.phoneId = String(phoneId);
    const pauseReason = `viewer:${accountId}:${lease.sessionId}`;
    const pause = this.pauseReasons.get(pauseReason);
    if (pause) pause.expiresAt = lease.expiresAt;
    return lease.expiresAt;
  }

  async closeViewer(accountId, sessionId) {
    const lease = this.viewerLeases.get(String(sessionId || ''));
    if (!lease || (accountId && lease.accountId !== accountId)) return false;
    this.viewerLeases.delete(lease.sessionId);
    const account = (this.getAccounts() || []).find(item => item.id === lease.accountId);
    if (account) {
      const client = this.getClient(account);
      if (client && client.workerRunning && client.workerMode !== 'probe') {
        try {
          await client.stopKeepAliveWorkerAsync({ timeoutMs: this.config.stopGraceMs });
        } catch (error) { /* 已退出 */ }
      }
      this._log(account, `已关闭临时查看会话（${lease.mode}），巡检恢复调度`);
    }
    try { lease.release(); } catch (error) { /* 已释放 */ }
    this.resume(`viewer:${lease.accountId}:${lease.sessionId}`);
    return true;
  }

  async runPower(accountId, action, phoneId, platformType = '1') {
    const account = (this.getAccounts() || []).find(item => item.id === accountId && item.platform === 'cloudphone');
    if (!account) throw new Error('账号不存在');
    if (!this.isProbeAccount(account)) throw new Error('该账号当前为常驻保活模式，未启用巡检');
    if (!account.browserStorageState) throw new Error('账号尚未登录，请先完成短信登录');
    const pauseReason = `power:${accountId}`;
    await this.pause(pauseReason, { abort: true, ttlMs: 5 * 60 * 1000, accountId });
    await this._waitForIdle(this.config.lockTimeoutMs);
    const release = await this.mutex.acquire({ kind: 'manual', accountId, timeoutMs: this.config.lockTimeoutMs });
    let startedWorker = false;
    try {
      const client = this.getClient(account);
      if (!client.workerRunning) {
        const started = client.startKeepAliveWorker({ mode: 'action' });
        if (started === false) throw new Error('启动电源操作会话失败');
        await client.waitForWorkerReady(this.config.workerReadyTimeoutMs);
        startedWorker = true;
      }
      const result = await client.sendPowerAction(action, { phoneId, platformType });
      const now = this.now();
      const probes = this._probes(account);
      const previous = normalizeProbeRecord(phoneId, probes[phoneId]);
      if (result && result.ok && phoneId) {
        if (action === 'power_on') {
          probes[phoneId] = {
            ...previous,
            phoneId,
            platformType,
            lastAttemptAt: now,
            nextRetryAt: now + 60 * 1000,
            message: sanitizeProbeText(result.message || '开机已受理，等待巡检确认')
          };
        } else if (action === 'power_off') {
          probes[phoneId] = {
            ...previous,
            phoneId,
            platformType,
            lastAttemptAt: now,
            nextRetryAt: now + this._accountConfig(account).intervalMs,
            message: sanitizeProbeText(result.message || '已关机')
          };
        } else if (action === 'reboot') {
          probes[phoneId] = {
            ...previous,
            phoneId,
            platformType,
            lastAttemptAt: now,
            nextRetryAt: now + 10 * 60 * 1000,
            message: sanitizeProbeText(result.message || '重启中')
          };
        }
        this._scheduleSave();
      }
      return result;
    } finally {
      if (startedWorker) {
        try {
          await this.getClient(account).stopKeepAliveWorkerAsync({ timeoutMs: this.config.stopGraceMs });
        } catch (error) { /* 已退出 */ }
      }
      try { release(); } catch (error) { /* 已释放 */ }
      this.resume(pauseReason);
    }
  }

  clearSessionBlock(accountId) {
    const account = (this.getAccounts() || []).find(item => item.id === accountId);
    if (!account) return false;
    const probe = this._probeStats(account);
    probe.blocked = null;
    probe.blockedUntil = 0;
    probe.requiresRelogin = false;
    this._scheduleSave();
    return true;
  }

  async runAccountSweep(account, reason = 'timer') {
    if (!this._accountStillEligible(account)) return;
    const client = this.getClient(account);
    if (!client) return;
    // 混合模式：所有云手机巡检都会拉起浏览器 H5 巡视，必须共用全局浏览器锁；
    // 原生 API 保活只是每台手机的补充动作，不再走“原生免锁”分支。
    const release = await this.mutex.acquire({
      kind: 'probe',
      accountId: account.id,
      timeoutMs: this.config.lockTimeoutMs
    });
    const stats = this._stats(account);
    const probeStats = this._probeStats(account);
    const startedAt = this.now();
    const summary = { ok: 0, failed: 0, total: 0, startedAt, finishedAt: 0, fatal: false };
    this.running = true;
    this.runningAccountId = account.id;
    this.abortRequested = false;
    probeStats.running = true;
    probeStats.runningSince = startedAt;
    probeStats.lastResult = '';
    probeStats.lastReason = '';
    probeStats.blocked = null;
    probeStats.blockedUntil = 0;
    this._scheduleSave();
    this._log(account, `开始${this._taskLabel()}（触发：${reason}）`);
    try {
      let continueSweep = true;
      while (continueSweep) {
        if (!this._accountStillEligible(account) || this.isAccountPaused(account) || this.abortRequested) {
          this.abortRequested = true;
          break;
        }
        // 浏览器确认 60 分钟一次：本轮到期的手机都不需要 H5 时，只走原生 API，
        // 不启动 Chromium，显著降低后台负载。
        const preDueInfo = computeDuePhones({
          knownPhones: Array.isArray(stats.cloudphoneKnownPhones) ? stats.cloudphoneKnownPhones : [],
          probes: this._probes(account),
          now: this.now(),
          config: this._accountConfig(account),
          phonesDiscoveredAt: safeNumber(probeStats.phonesDiscoveredAt)
        });
        const preDue = preDueInfo.due;
        if (preDue.length && !preDue.some(phone => this._browserConfirmationDue(account, phone))) {
          probeStats.batchDone = 0;
          probeStats.batchTotal = preDue.length;
          for (const phone of preDue) {
            if (!this._accountStillEligible(account) || this.isAccountPaused(account) || this.abortRequested) break;
            let nativeResult = null;
            if (typeof client.nativeKeepAliveProbe === 'function') {
              try {
                nativeResult = await client.nativeKeepAliveProbe(phone.phoneId, phone.platformType, {
                  readyTimeoutMs: 15000
                });
              } catch (error) {
                nativeResult = {
                  ok: false,
                  source: 'native',
                  message: error && error.message ? error.message : '原生保活失败'
                };
              }
            }
            if (!nativeResult) nativeResult = { ok: false, source: 'native', message: '客户端不支持原生保活' };
            this._recordResult(account, phone, nativeResult);
            const nativeMessage = nativeResult.ok
              ? '已确认平台就绪'
              : ('未确认：' + sanitizeProbeText(nativeResult.message || '未知原因'));
            this._log(account, `原生 API 保活：phoneId=${phone.phoneId}，${nativeMessage}`, nativeResult.ok ? 'info' : 'warning');
            summary.total++;
            if (nativeResult.ok) summary.ok++;
            else summary.failed++;
            probeStats.batchDone = summary.total;
            if (nativeResult && nativeResult.sessionExpired === true) {
              // 账号级登录失效：剩余手机不再尝试，直接进入长阻断等人工重新登录。
              this._markBlocked(account, 'session_expired', nativeResult.message || '登录态已失效，请重新登录', SESSION_EXPIRED_BLOCK_MS);
              break;
            }
            await this._sleep(this._gapMs());
          }
          continueSweep = false;
          break;
        }
        if (client.process || client.workerRunning) {
          await client.stopKeepAliveWorkerAsync({ timeoutMs: this.config.stopGraceMs });
        }
        // 混合模式：即使账号勾选了原生保活，巡检也必须拉起浏览器做真实进入确认。
        const started = client.startKeepAliveWorker({ mode: 'probe', forceBrowser: true });
        if (started === false) throw new Error('启动巡检 worker 失败');
        const ready = await client.waitForWorkerReady(this.config.workerReadyTimeoutMs);
        if (ready.loginRequired || (client.metrics && client.metrics.sessionState === 'login_required')) {
          this._markBlocked(account, 'session_expired', '登录态已失效，请重新登录', SESSION_EXPIRED_BLOCK_MS);
          break;
        }
        const listed = await this._listWithRetry(client);
        if (!listed.ok) {
          // 「timestamp已失效」是主机时钟与平台不同步，不是登录态问题。
          // 用 5 分钟短阻断：NTP 校时生效后尽快恢复，而不是静默 30 分钟。
          if (listed.clockSkew === true) {
            this._markBlocked(
              account,
              'clock_skew',
              '本机时间与平台不同步（timestamp 已失效），请检查 NTP 校时',
              5 * 60 * 1000
            );
            break;
          }
          const loginIssue = listed.sessionExpired === true
            || /未登录|nToken|登录态|login/i.test(listed.message || '');
          this._markBlocked(
            account,
            loginIssue ? 'session_expired' : 'list_failed',
            listed.message || '获取云手机列表失败',
            loginIssue ? SESSION_EXPIRED_BLOCK_MS : 30 * 60 * 1000
          );
          break;
        }
        const now = this.now();
        const merged = mergeKnownPhones(stats.cloudphoneKnownPhones || [], listed.phones || [], now);
        stats.cloudphoneKnownPhones = merged.knownPhones;
        probeStats.phonesDiscoveredAt = now;
        if (merged.added.length || merged.removed.length) {
          this._log(
            account,
            `云手机列表已更新：新增 ${merged.added.length}，暂缺 ${merged.removed.length}，当前共 ${merged.knownPhones.length} 台`
          );
        }
        this._scheduleSave();
        const forced = this.forceTarget && this.forceTarget.accountId === account.id
          ? this.forceTarget
          : null;
        const dueInfo = computeDuePhones({
          knownPhones: stats.cloudphoneKnownPhones,
          probes: this._probes(account),
          now,
          config: this._accountConfig(account),
          phonesDiscoveredAt: now,
          forceAll: !!(forced && !forced.phoneId),
          forcePhoneId: forced && forced.phoneId ? forced.phoneId : ''
        });
        this.forceTarget = null;
        const due = dueInfo.due;
        if (!due.length) {
          this._log(account, `本轮没有到期的云手机（共 ${stats.cloudphoneKnownPhones.length} 台）`);
          continueSweep = false;
          break;
        }
        probeStats.batchDone = 0;
        probeStats.batchTotal = due.length;
        this._scheduleSave();
        let processed = 0;
        let interactionAbort = false;
        let authAbort = false;
        let clockSkewAbort = false;
        for (const phone of due) {
          if (!this._accountStillEligible(account) || this.isAccountPaused(account) || this.abortRequested) {
            this.abortRequested = true;
            break;
          }
          this.current = {
            accountId: account.id,
            accountName: account.name || account.user || '',
            phoneId: phone.phoneId,
            index: processed + 1,
            total: due.length
          };
          // 【2026-11-19 修复】H5 确认前不再盲目 prepare：instancePrepareV2 会重置
          // 实例的流会话，紧跟着的 H5 进入正好撞上平台回收窗口，表现为页面长期停在
          // 「云机正在加载，请稍后…/连接异常」（现场 136858/715wk93t）。上一轮原生
          // 结果仍是就绪态（lastOk 且 prepare=0）时跳过 prepare，让 H5 直接进入；
          // 只有非就绪（关机/过渡/上次失败/首见）才先 prepare 拉起。
          const browserDue = this._browserConfirmationDue(account, phone);
          const previousRecord = normalizeProbeRecord(phone.phoneId, this._probes(account)[phone.phoneId]);
          const nativeReadyAt = safeNumber(previousRecord.lastNativeReadyAt);
          const nativeReadyRecently = nativeReadyAt > 0
            && (this.now() - nativeReadyAt) <= NATIVE_READY_FRESH_MS;
          const lastNativeReady = nativeReadyRecently
            || (previousRecord.lastOk === true
              && previousRecord.source === 'native'
              && String(previousRecord.prepareProgress || '0') === '0');
          let nativeKeepAlive = null;
          if ((!browserDue || !lastNativeReady) && typeof client.nativeKeepAliveProbe === 'function') {
            try {
              nativeKeepAlive = await client.nativeKeepAliveProbe(phone.phoneId, phone.platformType, {
                readyTimeoutMs: 15000
              });
            } catch (error) {
              nativeKeepAlive = {
                ok: false,
                source: 'native',
                message: error && error.message ? error.message : '原生保活失败'
              };
            }
          }
          // 【2026-11-24】浏览器路径下也要把「原生已确认就绪」落盘：否则本轮
          // 浏览器失败会把记录覆盖成 browser，下一轮又 prepare 一次，正好把
          // 紧接的 H5 进入打断（现场：mtte20 原生已就绪，H5 仍每轮超时）。
          if (nativeKeepAlive && nativeKeepAlive.ok) {
            const readyRecord = this._probes(account)[phone.phoneId];
            if (readyRecord) {
              readyRecord.lastNativeReadyAt = this.now();
              readyRecord.source = 'native';
              readyRecord.lastOk = true;
              if (nativeKeepAlive.prepareProgress != null) {
                readyRecord.prepareProgress = String(nativeKeepAlive.prepareProgress);
              }
              this._scheduleSave();
            }
          }
          // 【2026-11-24】原生探针已明确登录态失效（nToken 为空）时，本轮不再拉起
          // Chromium：H5 进入必然同样失败，只会白烧一次浏览器并刷一条重进失败日志。
          // 直接按账号级 session_expired 阻断（登录成功后会自动清空并补跑）。
          if (nativeKeepAlive && nativeKeepAlive.sessionExpired === true) {
            this._recordResult(account, phone, nativeKeepAlive);
            this._log(
              account,
              `原生 API 保活：phoneId=${phone.phoneId}，未确认：${sanitizeProbeText(nativeKeepAlive.message || '登录态已失效')}`,
              'warning'
            );
            summary.total++;
            summary.failed++;
            processed++;
            probeStats.batchDone = processed;
            authAbort = true;
            break;
          }
          // 60 分钟内已经浏览器确认过的手机，本轮只记原生续期结果，不打开 H5。
          if (!browserDue && nativeKeepAlive) {
            this._recordResult(account, phone, nativeKeepAlive);
            const nativeMessage = nativeKeepAlive.ok
              ? '已确认平台就绪'
              : ('未确认：' + sanitizeProbeText(nativeKeepAlive.message || '未知原因'));
            this._log(
              account,
              `原生 API 保活：phoneId=${phone.phoneId}，${nativeMessage}`,
              nativeKeepAlive.ok ? 'info' : 'warning'
            );
            summary.total++;
            if (nativeKeepAlive.ok) summary.ok++;
            else summary.failed++;
            processed++;
            probeStats.batchDone = processed;
            if (processed >= this.config.batchSize) break;
            await this._sleep(this._gapMs());
            continue;
          }
          let result;
          try {
            // 混合模式：无论是原生账号还是浏览器账号，真实进入确认都走 H5 巡视；
            // 原生 API 只负责前面的 prepare/auth（结果仅记日志）。
            const probeBrowser = typeof client.probePhoneBrowser === 'function'
              ? client.probePhoneBrowser.bind(client)
              : client.probePhone.bind(client);
            result = await probeBrowser(phone.phoneId, phone.platformType, {
              forcePowerOn: this.config.forcePowerOn,
              timeoutMs: this.config.readyTimeoutMs + 30000,
              lockStatus: phone.lockStatus == null ? 0 : phone.lockStatus
            });
          } catch (error) {
            if (this.abortRequested || this.isAccountPaused(account)) {
              // 用户打开查看器/交互登录导致的主动停止：不计为手机失败，避免错误退避。
              interactionAbort = true;
              break;
            }
            result = { ok: false, message: error.message || '巡检请求失败' };
          }
          this._recordResult(account, phone, result);
          if (nativeKeepAlive) {
            const nativeMessage = nativeKeepAlive.ok
              ? '已确认平台就绪'
              : ('未确认：' + sanitizeProbeText(nativeKeepAlive.message || '未知原因'));
            this._log(
              account,
              `原生 API 保活：phoneId=${phone.phoneId}，${nativeMessage}`,
              nativeKeepAlive.ok ? 'info' : 'warning'
            );
          }
          summary.total++;
          if (result && result.ok) summary.ok++;
          else summary.failed++;
          processed++;
          probeStats.batchDone = processed;
          // 原生保活：只有列表级鉴权失败才升级为账号级重新登录；
          // 单台 auth 401 已由驱动降级为普通失败，不会走到这里。
          if (result && result.sessionExpired === true) {
            authAbort = true;
            break;
          }
          // 探针中途主机时间被校偏/回拨时，单台请求也会报 timestamp 失效；
          // 立即停止本轮，按短阻断处理，避免把剩余手机全记成失败。
          if (result && result.clockSkew === true) {
            authAbort = true;
            clockSkewAbort = true;
            break;
          }
          if (processed >= this.config.batchSize) break;
          // worker 崩溃时停止本轮，外层会重启一批并继续剩余手机。
          if (!client.workerRunning) break;
          await this._sleep(this._gapMs());
        }
        this.current = null;
        if (interactionAbort) {
          continueSweep = false;
          break;
        }
        if (clockSkewAbort) {
          this._markBlocked(
            account,
            'clock_skew',
            '本机时间与平台不同步（timestamp 已失效），请检查 NTP 校时',
            5 * 60 * 1000
          );
          continueSweep = false;
          break;
        }
        if (authAbort) {
          this._markBlocked(account, 'session_expired', '登录态已失效，请重新登录', SESSION_EXPIRED_BLOCK_MS);
          continueSweep = false;
          break;
        }
        if (processed === 0) {
          continueSweep = false;
          break;
        }
        if (this.now() - startedAt >= this.config.maxRuntimeMs) {
          this._log(account, `单账号${this._taskLabel()}达到运行上限，剩余手机将在下一轮继续`);
          continueSweep = false;
          break;
        }
        if (processed < due.length && !this.abortRequested && !this.isAccountPaused(account)) {
          await client.stopKeepAliveWorkerAsync({ timeoutMs: this.config.stopGraceMs });
          continue;
        }
        continueSweep = false;
      }
    } catch (error) {
      summary.failed++;
      summary.fatal = true;
      probeStats.lastResult = 'failed';
      probeStats.lastReason = sanitizeProbeText(error.message || '巡检异常');
      this._log(account, `${this._taskLabel()}异常：${probeStats.lastReason}`, 'error');
      if (client.process || client.workerRunning) {
        try {
          await client.stopKeepAliveWorkerAsync({ timeoutMs: this.config.stopGraceMs });
        } catch (stopError) { /* 已退出 */ }
      }
    } finally {
      // 强制目标只消费一轮：无论本轮成功还是早退（登录失效/列表失败/用户查看打断），
      // 都必须在这里清空。历史缺陷：只有“列表成功后”才清空，列表鉴权失败会提前 break，
      // 残留的 forceTarget 会绕过 _markBlocked 的 30 分钟阻断，导致每 30 秒重试一次
      // 并重复发送“需要重新登录”通知（2026-11-01 账号 8840 实测 2 小时 256 次）。
      if (this.forceTarget && this.forceTarget.accountId === account.id) {
        this.forceTarget = null;
      }
      try {
        // 原生驱动没有子进程，但有 workerRunning；漏掉它会让 driver 一直停在 running。
        if (client && (client.process || client.workerRunning)) {
          await client.stopKeepAliveWorkerAsync({ timeoutMs: this.config.stopGraceMs });
        }
      } catch (error) { /* 已退出 */ }
      this.current = null;
      this.running = false;
      this.runningAccountId = '';
      this.abortRequested = false;
      summary.finishedAt = this.now();
      probeStats.running = false;
      probeStats.runningSince = 0;
      probeStats.lastSweepAt = summary.finishedAt;
      // 下一轮取“所有云手机里最早一台的到期时间”，每台按自己的
      // lastProbeAt / nextRetryAt 独立计算，而不是账号级统一顺延。
      const nextDueAt = computeNextDueAt({
        knownPhones: stats.cloudphoneKnownPhones || [],
        probes: this._probes(account),
        now: summary.finishedAt,
        config: this._accountConfig(account)
      });
      probeStats.nextSweepAt = probeStats.blocked && probeStats.blockedUntil
        ? probeStats.blockedUntil
        : (nextDueAt || summary.finishedAt + this._accountConfig(account).intervalMs);
      probeStats.batchDone = summary.total;
      probeStats.batchTotal = summary.total;
      if (!probeStats.blocked) {
        if (summary.fatal) {
          // 保留 catch 中的具体异常原因（例如 Playwright 缺失/worker 崩溃），
          // 不要用“0 成功 1 失败”的汇总覆盖诊断信息。
          probeStats.lastResult = 'failed';
        } else {
          probeStats.lastResult = summary.failed > 0 ? (summary.ok > 0 ? 'partial' : 'failed') : 'ok';
          probeStats.lastReason = summary.failed > 0
            ? sanitizeProbeText(`本轮成功 ${summary.ok}，失败 ${summary.failed}`)
            : '';
        }
      }
      this._scheduleSave(true);
      this._log(
        account,
        `${this._taskLabel()}结束：成功 ${summary.ok}，失败 ${summary.failed}，共 ${summary.total} 台，耗时 ${Math.max(0, Math.round((summary.finishedAt - startedAt) / 1000))} 秒`,
        summary.failed > 0 ? 'warning' : 'success'
      );
      try { release(); } catch (error) { /* 已释放 */ }
    }
  }

  _eligibleAccounts() {
    const now = this.now();
    return (this.getAccounts() || []).filter(account => {
      if (!account || account.platform !== 'cloudphone' || account.enabled === false) return false;
      if (account.manualShutdown === true) return false;
      if (!this.isProbeAccount(account)) return false;
      if (!account.browserStorageState) return false;
      const probe = this._probeStats(account);
      if (this.forceTarget && this.forceTarget.accountId === account.id) return true;
      if (probe.requiresRelogin === true) return false;
      if (this.isAccountPaused(account)) return false;
      if (probe.blockedUntil && probe.blockedUntil > now) return false;
      const client = this.getClient(account);
      try {
        return this.taskGate(account, client) !== false;
      } catch (error) {
        return false;
      }
    });
  }

  _accountStillEligible(account) {
    const current = (this.getAccounts() || []).find(item => item.id === account.id);
    if (!current || current.platform !== 'cloudphone' || current.enabled === false) return false;
    if (current.manualShutdown === true) return false;
    if (!current.browserStorageState) return false;
    if (!this.isProbeAccount(current)) return false;
    const forced = this.forceTarget && this.forceTarget.accountId === current.id;
    if (!forced && this._probeStats(current).requiresRelogin === true) return false;
    // 用户在巡检中途切换 native 开关时，立即结束本轮，避免两种驱动并存。
    if ((account.nativeKeepAlive === true) !== (current.nativeKeepAlive === true)) return false;
    // 只响应本账号的暂停；其他账号的 viewer/power 不应中止本轮。
    if (this.isAccountPaused(current)) return false;
    const client = this.getClient(current);
    try {
      return this.taskGate(current, client) !== false;
    } catch (error) {
      return false;
    }
  }

  _pickCandidate(accounts) {
    const now = this.now();
    if (this.forceTarget && this.forceTarget.accountId) {
      const forced = accounts.find(account => account.id === this.forceTarget.accountId);
      if (forced) return forced;
    }
    const candidates = [];
    for (const account of accounts) {
      const stats = account.stats || {};
      const known = Array.isArray(stats.cloudphoneKnownPhones) ? stats.cloudphoneKnownPhones : [];
      const probes = stats.cloudphoneProbes && typeof stats.cloudphoneProbes === 'object' ? stats.cloudphoneProbes : {};
      const probeStats = stats.cloudphoneProbe || {};
      const info = computeDuePhones({
        knownPhones: known,
        probes,
        now,
        config: this._accountConfig(account),
        phonesDiscoveredAt: safeNumber(probeStats.phonesDiscoveredAt)
      });
      if (!info.due.length && !info.needsDiscovery) continue;
      candidates.push({
        account,
        priority: info.due.length ? info.due[0].priority : 0,
        needsDiscovery: info.needsDiscovery
      });
    }
    candidates.sort((a, b) => {
      if (a.needsDiscovery !== b.needsDiscovery) return a.needsDiscovery ? -1 : 1;
      return (a.priority - b.priority) || String(a.account.id).localeCompare(String(b.account.id));
    });
    return candidates.length ? candidates[0].account : null;
  }

  async _listWithRetry(client) {
    let last = { ok: false, message: '获取云手机列表失败', phones: [] };
    const attempts = Math.max(1, this.config.listRetries);
    for (let index = 0; index < attempts; index++) {
      // 混合模式以浏览器会话为准取列表：原生 token 失效但浏览器登录态仍有效时，
      // 不应因为原生列表 401 而阻断整轮 H5 巡检。
      last = await client.listPhonesForProbe({ forceBrowser: true });
      if (last && last.ok) return last;
      if (index < attempts - 1) await this._sleep(this.config.listRetryDelayMs);
    }
    return last || { ok: false, message: '获取云手机列表失败', phones: [] };
  }

  _recordResult(account, phone, result) {
    const now = this.now();
    const probes = this._probes(account);
    const previous = normalizeProbeRecord(phone.phoneId, probes[phone.phoneId]);
    const source = result && result.source === 'native' ? 'native' : 'browser';
    const nativeMode = account.nativeKeepAlive === true;
    const accountCfg = this._accountConfig(account);
    // 浏览器探针必须完成画面校验；原生探针以平台接受 prepare/auth 为准。
    const screenVerified = source === 'browser'
      && !!(result && result.ok)
      && result.screenVerified === true;
    const platformConfirmed = source === 'native'
      && !!(result && result.ok)
      && result.platformConfirmed === true;
    const ok = source === 'native' ? platformConfirmed : screenVerified;
    // 浏览器确认 60 分钟一次：只有浏览器画面校验成功才刷新确认时间；
    // 原生探针发现关机/过渡态/失败时，提前排一次浏览器补确认。
    const browserConfirmedNow = source === 'browser' && ok && screenVerified;
    const lastBrowserConfirmedAt = browserConfirmedNow ? now : safeNumber(previous.lastBrowserConfirmedAt);
    let browserDueAt = safeNumber(previous.browserDueAt);
    if (browserConfirmedNow) {
      browserDueAt = 0;
    } else if (source === 'browser') {
      // 本轮已经尝试过 H5 确认（无论成败），按正常 nextRetryAt/间隔重试，
      // 避免 browserDueAt 一直落在过去导致每个 tick 都拉起 Chromium。
      browserDueAt = 0;
    } else if (source === 'native') {
      const beforePrepare = result && result.progressBeforePrepare != null
        ? String(result.progressBeforePrepare) : '';
      const readyProgress = result && result.prepareProgress != null
        ? String(result.prepareProgress) : '';
      // 只有“原生发现云机确实被关机/仍在过渡态”才立刻补一次 H5 确认；
      // 普通网络/鉴权失败交给原生自己的重试节奏，不触发浏览器。
      // 不能在 browserNextAt 冷却期内反复把 browserDueAt 提前：卡死手机会因
      // “原生每次看到过渡态 → 立即 H5”而绕过 6 小时冷却，形成浏览器启动风暴。
      if ((beforePrepare === '1' || (readyProgress && readyProgress !== '0'))
          && safeNumber(previous.browserNextAt) <= now) {
        browserDueAt = now + 1000;
      } else if (safeNumber(previous.browserNextAt) > now) {
        browserDueAt = 0;
      }
    }
    const failCount = ok ? 0 : (previous.failCount || 0) + 1;
    const message = ok ? '' : sanitizeProbeText((result && result.message) || '巡检失败');
    const updatingNow = source === 'browser' && !ok && isCloudphoneUpdatingMessage(message);
    let updating = false;
    let updatingSince = safeNumber(previous.updatingSince);
    if (source === 'browser') {
      if (ok) {
        updating = false;
        updatingSince = 0;
      } else if (updatingNow) {
        updating = true;
        if (!updatingSince) updatingSince = now;
      } else {
        updating = false;
        updatingSince = 0;
      }
    } else {
      // 原生 prepare/auth 看不到平台升级状态，沿用上一次 H5 判定。
      updating = previous.updating === true;
    }
    // 6 小时内原生查看器实际出过画面：H5 网页失败只算网页自检失败，不算设备画面故障。
    const viewerRecentlyOk = nativeMode
      && safeNumber(previous.lastViewerOkAt) > 0
      && now - safeNumber(previous.lastViewerOkAt) <= VIEWER_HEALTH_FRESH_MS;
    if (viewerRecentlyOk && source === 'browser' && !ok) {
      updating = false;
      updatingSince = 0;
    }
    // 浏览器巡检进入 H5 失败时，侧车会明确要求 60 秒后重试。前 5 次按侧车
    // 间隔快速重试；6-10 次放宽到 5 分钟；之后回到指数退避，避免坏机无限
    // 拉起 Chromium。原生探针没有 quickRetry，继续走原有退避。
    const quickRetryMs = safeNumber(result && result.retryAfterMs);
    const backoffMs = nextRetryDelayMs(failCount, this.config);
    let retryDelayMs = backoffMs;
    if (quickRetryMs && failCount <= 5) retryDelayMs = quickRetryMs;
    else if (quickRetryMs && failCount <= 10) retryDelayMs = Math.min(5 * 60 * 1000, backoffMs);
    else if (quickRetryMs) retryDelayMs = nextRetryDelayMs(failCount - 10, this.config);
    // 【2026-11-26】H5 画面失败不得拖住原生保活：原生账号仍按账号级重进间隔
    // （当前 136858 为 5 分钟）继续 prepare/auth；Chromium 由 browserNextAt 单独冷却。
    if (nativeMode && source === 'browser' && !ok) {
      retryDelayMs = Math.max(
        60 * 1000,
        safeNumber(accountCfg.intervalMs) || safeNumber(this.config.nativeIntervalMs) || 0
      );
    }
    let browserNextAt = safeNumber(previous.browserNextAt);
    if (browserConfirmedNow) {
      browserNextAt = 0;
    } else if (source === 'browser' && nativeMode) {
      const cooldownMs = updating
        ? UPDATING_RETRY_MS
        : Math.max(
          safeNumber(this.config.nativeBrowserConfirmMs) || 0,
          safeNumber(accountCfg.browserConfirmMs) || 0,
          quickRetryMs || 0
        );
      browserNextAt = now + cooldownMs;
    }
    let streamFailCount = safeNumber(previous.streamFailCount);
    let streamFailSince = safeNumber(previous.streamFailSince);
    let streamStuckAt = safeNumber(previous.streamStuckAt);
    let quarantineUntil = safeNumber(previous.quarantineUntil);
    if (nativeMode && source === 'browser') {
      if (ok) {
        streamFailCount = 0;
        streamFailSince = 0;
        streamStuckAt = 0;
      } else if (!viewerRecentlyOk) {
        streamFailCount += 1;
        if (updating) {
          // 平台明确“更新中”：从本次进入更新状态开始计时，避免把更新前的历史误报成卡死。
          if (!previous.updating) streamFailSince = now;
          if (!streamFailSince) streamFailSince = now;
        } else if (!streamFailSince) {
          // 从“上次画面成功”开始算画面异常持续时长，而不是从本次失败开始，
          // 否则每小时才确认一次的场景永远到不了 2 小时告警阈值。
          streamFailSince = safeNumber(previous.lastBrowserConfirmedAt) || now;
        }
      }
    }
    if (ok) {
      quarantineUntil = 0;
    } else if (nativeMode && source === 'browser' && !updating && streamFailCount >= 3) {
      if (!quarantineUntil || quarantineUntil <= now) {
        quarantineUntil = now + STUCK_QUARANTINE_MS;
        this._log(
          account,
          `${this._taskLabel()}连续 ${streamFailCount} 次画面失败，已隔离该手机 6 小时：phoneId=${phone.phoneId}，不自动重启，等待人工重试`,
          'warning'
        );
        this._scheduleSave(true);
      }
    }
    probes[phone.phoneId] = {
      ...previous,
      phoneId: String(phone.phoneId),
      platformType: String(phone.platformType || '1'),
      lockStatus: String(phone.lockStatus ?? previous.lockStatus ?? 0),
      phoneName: String(phone.phoneName || previous.phoneName || ''),
      firstSeenAt: previous.firstSeenAt || now,
      lastAttemptAt: now,
      lastProbeAt: ok ? now : previous.lastProbeAt,
      lastOk: ok,
      source,
      screenVerified,
      // 原生确认结果不能被随后的 H5 画面失败覆盖：平台是否就绪与画面是否可看是两件事。
      platformConfirmed: source === 'native'
        ? platformConfirmed
        : (previous.platformConfirmed === true
          ? true
          : (previous.platformConfirmed === false ? false : null)),
      validStatus: source === 'native'
        ? (result && result.validStatus != null ? String(result.validStatus) : null)
        : previous.validStatus,
      instanceStatus: source === 'native'
        ? (result && result.instanceStatus != null ? String(result.instanceStatus) : null)
        : previous.instanceStatus,
      prepareStatus: source === 'native'
        ? (result && result.prepareStatus != null ? String(result.prepareStatus) : null)
        : previous.prepareStatus,
      prepareProgress: source === 'native'
        ? (result && result.prepareProgress != null ? String(result.prepareProgress) : null)
        : previous.prepareProgress,
      progressBeforePrepare: source === 'native'
        ? (result && result.progressBeforePrepare != null ? String(result.progressBeforePrepare) : null)
        : previous.progressBeforePrepare,
      lastStreamTime: source === 'native'
        ? (safeNumber(result && result.lastStreamTime) || previous.lastStreamTime || 0)
        : previous.lastStreamTime,
      authOk: source === 'native' ? result.authOk === true : previous.authOk,
      wsState: ok ? String(result.wsState || '') : previous.wsState,
      phoneStatus: ok ? String(result.phoneStatus || previous.phoneStatus || '') : previous.phoneStatus,
      whiteRatio: safeNumber(result && result.whiteRatio),
      blackRatio: safeNumber(result && result.blackRatio),
      durationMs: safeNumber(result && result.elapsedMs),
      failCount,
      nextRetryAt: ok ? 0 : now + retryDelayMs,
      lastBrowserConfirmedAt,
      browserDueAt,
      browserNextAt,
      // 设备级连续失败起点：成功即清零，失败沿用首次失败时间（跨重启保留）。
      failSince: ok ? 0 : (safeNumber(previous.failSince) || now),
      stuckAlertAt: ok ? 0 : safeNumber(previous.stuckAlertAt),
      // 画面失败独立于平台失败：原生成功不清零，只有 H5 画面成功才清零。
      streamFailCount,
      streamFailSince,
      streamStuckAt,
      quarantineUntil,
      updating,
      updatingSince,
      lastH5ErrorAt: source === 'browser' && !ok ? now : safeNumber(previous.lastH5ErrorAt),
      // 原生就绪时间独立保留：浏览器结果覆盖 lastOk/source 后，下一轮仍能识别
      // 「刚 prepare 过、实例已就绪」，避免重复 prepare 打断 H5 进入。
      lastNativeReadyAt: (source === 'native' && ok)
        ? now
        : safeNumber(previous.lastNativeReadyAt),
      message
    };
    this._scheduleSave();
    const platformType = phone.platformType || '1';
    if (ok) {
      if (source === 'native') {
        const recoveredFromShutdown = String(result.progressBeforePrepare) === '1';
        const note = recoveredFromShutdown ? '，检测到云机已关机，已通过原生 API 拉起' : '';
        this._log(
          account,
          `${this._taskLabel()}成功（原生）：phoneId=${phone.phoneId}，platform=${result.validStatus || 'unknown'}，`
          + `prepare=${result.prepareStatus || '-'}，before=${result.progressBeforePrepare == null ? '-' : result.progressBeforePrepare}，`
          + `耗时 ${safeNumber(result.elapsedMs)}ms${note}`,
          recoveredFromShutdown ? 'warning' : 'info'
        );
      } else {
        const videoText = Number(result.videoWidth) > 0
          ? `，video ${result.videoWidth}x${result.videoHeight}`
          : '';
        this._log(
          account,
          `${this._taskLabel()}成功：phoneId=${phone.phoneId}，ws=${result.wsState || 'unknown'}，画面已进入${videoText}，耗时 ${safeNumber(result.elapsedMs)}ms`
        );
      }
    } else {
      const retrySeconds = Math.max(1, Math.round(retryDelayMs / 1000));
      const retryText = retrySeconds >= 60
        ? `${Math.round(retrySeconds / 60)} 分钟后重试`
        : `${retrySeconds} 秒后重试`;
      this._log(
        account,
        `${this._taskLabel()}失败：phoneId=${phone.phoneId}（platformType=${platformType}，${source}），${message || '未知原因'}；第 ${failCount} 次失败，${retryText}`,
        'warning'
      );
      // 单台持续失败升级告警（只提示人工，不自动重启云手机）。
      this._maybeAlertStuck(account, phone, probes[phone.phoneId]);
      if (nativeMode && source === 'browser') {
        this._maybeAlertStreamStuck(account, phone, probes[phone.phoneId]);
      }
    }
  }

  /**
   * 【2026-11-26】画面卡死独立告警：原生平台确认运行中，但 H5 连续无法进入。
   * 与 _maybeAlertStuck 分开，因为原生保活成功会清零 failSince；画面异常不能被一起清零。
   * 只告警，绝不自动重启云手机。
   */
  _maybeAlertStreamStuck(account, phone, record) {
    if (!record) return;
    const now = this.now();
    const since = safeNumber(record.streamFailSince);
    if (!since || now - since < STUCK_ALERT_AFTER_MS) return;
    const lastAlert = safeNumber(record.streamStuckAt);
    if (lastAlert && now - lastAlert < STUCK_ALERT_REPEAT_MS) return;
    record.streamStuckAt = now;
    this._scheduleSave(true);
    const hours = Math.max(1, Math.round((now - since) / 3600000));
    const reason = sanitizeProbeText(record.message || 'H5 画面无法进入');
    const stateText = record.updating ? `云机更新中超过 ${hours} 小时` : `画面卡死 ${hours} 小时`;
    this._log(
      account,
      `${this._taskLabel()}${stateText}：phoneId=${phone.phoneId}，平台已确认运行但画面无法进入（${reason}）；需人工处理，系统不会自动重启云手机`,
      'error'
    );
    try {
      const result = this.sendNotification(
        account,
        record.updating ? '移动云手机更新超时需人工处理' : '移动云手机画面卡死需人工处理',
        `[${account.name || account.user || account.id}] 云手机 phoneId=${phone.phoneId} 平台侧仍在运行，但 H5 画面已连续 ${hours} 小时无法进入（${record.updating ? '平台持续显示更新中' : '画面卡死'}）。`
          + `\n最近原因：${reason}`
          + `\n系统会继续按原生 API 保活，但不会自动重启云手机。请在设备卡片点击「🔄 重启」人工恢复。`,
        {}
      );
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch (error) { /* 通知失败不影响巡检 */ }
  }

  /**
   * 【2026-11-24】单台云手机连续失败达到 2 小时即升级告警（同一台 24 小时内最多
   * 一条），标题明确「需人工处理」。绝不自动重启云手机 —— 是否重启由用户决定。
   */
  _maybeAlertStuck(account, phone, record) {
    if (!record) return;
    const now = this.now();
    const since = safeNumber(record.failSince);
    if (!since || now - since < STUCK_ALERT_AFTER_MS) return;
    const lastAlert = safeNumber(record.stuckAlertAt);
    if (lastAlert && now - lastAlert < STUCK_ALERT_REPEAT_MS) return;
    record.stuckAlertAt = now;
    this._scheduleSave(true);
    const hours = Math.max(1, Math.round((now - since) / 3600000));
    const reason = sanitizeProbeText(record.message || '未知原因');
    this._log(
      account,
      `${this._taskLabel()}持续失败 ${hours} 小时：phoneId=${phone.phoneId}，${reason}；需人工检查（不会自动重启云手机）`,
      'error'
    );
    try {
      const result = this.sendNotification(
        account,
        `移动云手机${this._taskLabel()}持续失败需人工处理`,
        `[${account.name || account.user || account.id}] 云手机 phoneId=${phone.phoneId} 已连续失败约 ${hours} 小时。`
          + `\n最近原因：${reason}`
          + `\n系统不会自动重启云手机，请在控制台确认电源/平台状态后手动处理。`,
        {}
      );
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch (error) { /* 通知失败不影响巡检 */ }
  }

  _markBlocked(account, blocked, message, blockMs) {
    const probe = this._probeStats(account);
    const now = this.now();
    const holdMs = Math.max(1000, blockMs);
    // 【2026-11-24】同一原因仍在阻断窗口内时只延长窗口，不重复刷日志/通知。
    // 现场：7 个登录态失效账号各刷了 80 条「重进暂停」，全是同一原因。
    if (probe.blocked === blocked && safeNumber(probe.blockedUntil) > now) {
      probe.blockedUntil = Math.max(safeNumber(probe.blockedUntil), now + holdMs);
      this._scheduleSave();
      return;
    }
    probe.blocked = blocked;
    probe.blockedUntil = now + holdMs;
    if (blocked === 'session_expired') probe.requiresRelogin = true;
    probe.lastResult = 'blocked';
    probe.lastReason = sanitizeProbeText(message || blocked);
    this._scheduleSave(true);
    const blockMinutes = Math.max(1, Math.round(holdMs / 60000));
    this._log(account, `${this._taskLabel()}暂停（${blocked}）：${probe.lastReason}`, 'warning');
    if (blocked === 'session_expired') {
      // 登录态失效只能人工重新登录，通知按账号 24 小时去重（阻断窗口可能 6 小时，
      // 每窗口都推一次会变成骚扰）。
      const stats = account.stats = account.stats || {};
      const lastNotify = safeNumber(stats.cloudphoneSessionExpiredNotifyAt);
      const shouldNotify = !lastNotify || now - lastNotify >= 24 * 60 * 60 * 1000;
      if (!shouldNotify) return;
      stats.cloudphoneSessionExpiredNotifyAt = now;
      this._scheduleSave();
      try {
        const result = this.sendNotification(
          account,
          `移动云手机${this._taskLabel()}需要重新登录`,
          `[${account.name || account.user || account.id}] 登录态已失效，请打开控制台重新登录；暂停${this._taskLabel()} ${blockMinutes} 分钟内不再重试，登录成功后会自动恢复。`,
          {}
        );
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch (error) { /* 通知失败不影响巡检 */ }
    }
    if (blocked === 'clock_skew') {
      // 同一小时的并发账号会同时触发；按账号每小时最多告警一次，避免刷屏。
      const stats = account.stats = account.stats || {};
      const lastAlert = safeNumber(stats.cloudphoneClockSkewAlertAt);
      if (!lastAlert || now - lastAlert >= 60 * 60 * 1000) {
        stats.cloudphoneClockSkewAlertAt = now;
        this._scheduleSave();
        try {
          const result = this.sendNotification(
            account,
            `移动云手机${this._taskLabel()}时间不同步`,
            `[${account.name || account.user || account.id}] 主机时间与平台相差过大（timestamp 已失效），所有签名请求被拒；请检查 NTP 校时，已暂停${this._taskLabel()} 5 分钟。`,
            {}
          );
          if (result && typeof result.catch === 'function') result.catch(() => {});
        } catch (error) { /* 通知失败不影响巡检 */ }
      }
    }
  }

  _alertDeadlines(accounts) {
    const now = this.now();
    for (const account of accounts) {
      const stats = account.stats || {};
      const known = Array.isArray(stats.cloudphoneKnownPhones) ? stats.cloudphoneKnownPhones : [];
      if (!known.length) continue;
      const probes = stats.cloudphoneProbes && typeof stats.cloudphoneProbes === 'object' ? stats.cloudphoneProbes : {};
      let overdue = 0;
      for (const phone of known) {
        const record = normalizeProbeRecord(phone.phoneId, probes[phone.phoneId]);
        const anchor = record.lastProbeAt || record.lastAttemptAt;
        if (anchor && now - anchor >= this.config.deadlineAlertMs) overdue++;
      }
      if (!overdue) continue;
      const lastAlert = safeNumber(stats.cloudphoneDeadlineAlertAt);
      if (lastAlert && now - lastAlert < this.config.deadlineAlertMs) continue;
      stats.cloudphoneDeadlineAlertAt = now;
      this._scheduleSave();
      this._log(account, `${overdue} 台云手机超过 20 小时未成功${this._taskLabel()}，已触发告警`, 'warning');
      try {
        const result = this.sendNotification(
          account,
          `移动云手机${this._taskLabel()}告警`,
          `[${account.name || account.user || account.id}] 有 ${overdue} 台云手机超过 20 小时未成功${this._taskLabel()}，请检查登录态/网络/平台状态。`,
          {}
        );
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch (error) { /* 通知失败不影响巡检 */ }
    }
  }

  async _safeHousekeeping() {
    if (this.housekeeping) return;
    this.housekeeping = true;
    try {
      await this._housekeeping();
    } catch (error) {
      // 清理失败不阻塞调度，下一轮 tick 再试。
    } finally {
      this.housekeeping = false;
    }
  }

  async _housekeeping() {
    this._prunePauses();
    const now = this.now();
    for (const lease of [...this.viewerLeases.values()]) {
      const account = (this.getAccounts() || []).find(item => item.id === lease.accountId);
      const client = account ? this.getClient(account) : null;
      // 查看页面已关闭/worker 崩溃，但租约仍占着全局 worker 锁：立即释放，
      // 否则其他账号的巡检会一直等待锁超时。
      if (!client || (!client.process && !client.workerRunning)) {
        await this.closeViewer(lease.accountId, lease.sessionId);
        this._log(account, '临时查看会话的浏览器已退出，已释放租约与 worker 锁', 'warning');
        continue;
      }
      if (now - lease.lastActivity >= this.config.viewIdleMs) {
        await this.closeViewer(lease.accountId, lease.sessionId);
        this._log(
          (this.getAccounts() || []).find(item => item.id === lease.accountId),
          '临时查看会话空闲超时，已关闭并释放内存',
          'info'
        );
      }
    }
  }

  _prunePauses() {
    const now = this.now();
    for (const [reason, item] of this.pauseReasons.entries()) {
      if (!item || item.expiresAt <= now) this.pauseReasons.delete(reason);
    }
  }

  _sleep(ms) {
    return this.sleep(Math.max(0, ms));
  }

  async _waitForIdle(timeoutMs) {
    const deadline = this.now() + Math.max(1000, timeoutMs);
    // 只等浏览器 worker 锁；native 巡检不占锁，也不应该阻塞查看。
    while (this.mutex.isHeld()) {
      if (this.now() >= deadline) throw new Error('等待云手机巡检空闲超时');
      await this._sleep(200);
    }
  }

  _gapMs() {
    const min = this.config.gapMinMs;
    const max = Math.max(min, this.config.gapMaxMs);
    return min + Math.floor(Math.random() * Math.max(1, max - min + 1));
  }

  _findKnownPhone(account, phoneId) {
    const known = (account.stats && Array.isArray(account.stats.cloudphoneKnownPhones))
      ? account.stats.cloudphoneKnownPhones
      : [];
    return known.find(item => String(item.phoneId) === String(phoneId)) || null;
  }

  _stats(account) {
    if (!account.stats || typeof account.stats !== 'object') account.stats = {};
    return account.stats;
  }

  _probeStats(account) {
    const stats = this._stats(account);
    if (!stats.cloudphoneProbe || typeof stats.cloudphoneProbe !== 'object') {
      stats.cloudphoneProbe = {};
    }
    // 存量数据迁移：已经被判定为登录失效的账号，即使旧的 blockedUntil 已过期，
    // 也必须保持“等待重新登录”，不能在后台继续自动拉起浏览器。
    if (stats.cloudphoneProbe.blocked === 'session_expired') {
      stats.cloudphoneProbe.requiresRelogin = true;
    }
    return stats.cloudphoneProbe;
  }

  _probes(account) {
    const stats = this._stats(account);
    if (!stats.cloudphoneProbes || typeof stats.cloudphoneProbes !== 'object') {
      stats.cloudphoneProbes = {};
    }
    return stats.cloudphoneProbes;
  }

  _scheduleSave(immediate = false) {
    this.savePending = true;
    if (immediate) {
      this.flushSave();
      return;
    }
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flushSave();
    }, 2000);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }

  flushSave() {
    if (!this.savePending) return;
    this.savePending = false;
    try {
      this.saveConfig();
    } catch (error) {
      this.appendLog('CLOUDPHONE', `保存巡检状态失败：${sanitizeProbeText(error.message || error)}`, 'error');
    }
  }

  /**
   * 账号级重进间隔。
   *
   * 每台云手机仍按自己的 lastProbeAt 独立计时；这里只决定同一个账号下
   * 所有手机共用的“多久算到期”。未设置或非法值回退到环境默认。
   */
  _accountConfig(account) {
    const configured = parseInt(account && account.reentryIntervalSec, 10);
    let cfg;
    if (Number.isFinite(configured) && configured >= 60) {
      cfg = { ...this.config, intervalMs: configured * 1000 };
    } else if (account && account.nativeKeepAlive === true) {
      cfg = { ...this.config, intervalMs: this.config.nativeIntervalMs || this.config.intervalMs };
    } else {
      cfg = this.config;
    }
    // 【2026-11-17】浏览器 H5 真实进入确认与原生探针解耦：
    // 原生 API 可以按账号重进间隔 5/30 分钟跑（廉价 HTTP），但浏览器确认有下限
    // （CLOUDPHONE_BROWSER_CONFIRM_MIN_SEC，默认 3600 秒），避免频繁启停 Chromium。
    const minConfirmMs = safeNumber(this.config.browserConfirmMinMs) || 0;
    cfg.browserConfirmMs = Math.max(cfg.intervalMs || 0, minConfirmMs);
    return cfg;
  }

  /** 用户修改重进间隔后立即刷新“下次重进”时间，不必等下一轮 30 秒 tick。 */
  refreshAccountSchedule(account) {
    if (!account || !this.isProbeAccount(account)) return false;
    const probeStats = this._probeStats(account);
    const stats = this._stats(account);
    const nextDueAt = computeNextDueAt({
      knownPhones: Array.isArray(stats.cloudphoneKnownPhones) ? stats.cloudphoneKnownPhones : [],
      probes: this._probes(account),
      now: this.now(),
      config: this._accountConfig(account)
    });
    if (nextDueAt) probeStats.nextSweepAt = nextDueAt;
    this._scheduleSave();
    return true;
  }

  _logDryRun(accounts) {
    const now = this.now();
    for (const account of accounts) {
      const stats = account.stats || {};
      const known = Array.isArray(stats.cloudphoneKnownPhones) ? stats.cloudphoneKnownPhones : [];
      const probes = stats.cloudphoneProbes || {};
      const probeStats = stats.cloudphoneProbe || {};
      const info = computeDuePhones({
        knownPhones: known,
        probes,
        now,
        config: this._accountConfig(account),
        phonesDiscoveredAt: safeNumber(probeStats.phonesDiscoveredAt)
      });
      this._log(
        account,
        `[dry-run] 已知 ${known.length} 台，到期 ${info.due.length} 台，${info.needsDiscovery ? '需要刷新列表' : '列表有效'}`
      );
    }
  }

  _log(account, message, level = 'info') {
    if (!account) return;
    try {
      this.appendLog('CLOUDPHONE', `[${account.name || account.user || account.id}] ${message}`, level, account.name, 'cloudphone');
    } catch (error) { /* 日志失败不影响巡检 */ }
  }
}

module.exports = {
  PROBE_DEFAULTS,
  lifecycleMode,
  isHourlyLifecycle,
  isProbeLifecycle,
  parseProbeConfig,
  sanitizeProbeText,
  normalizeProbeRecord,
  resolveCloudphonePowerState,
  nextRetryDelayMs,
  mergeKnownPhones,
  computeDuePhones,
  computeNextDueAt,
  reconcileProbeState,
  ProbeMutex,
  CloudphoneProbeCoordinator
};
