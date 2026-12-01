// TeleAgent 平台客户端：把协议驱动适配成 dashboard 现有客户端契约。
//
// 对外契约与其它平台保持一致：
//   resolveTask / startKeepAliveWorker / stopKeepAliveWorker / workerRunning / metrics
// 调度器只做幂等收敛，真正的节奏由 KeepAliveWorker 自己掌握。
'use strict';

const { TeleAgentApi } = require('./teleagent_api');
const { KeepAliveWorker } = require('./keepalive_worker');
const { TeleAgentLogin } = require('./login');

const LOG_SOURCE = 'TeleAgent';

class TeleAgentClient {
  /**
   * @param {object} account
   * @param {object} deps { appendLog, sendNotification, saveConfig, resolveTaskEnabled,
   *                        decryptPassword, encryptPassword, WebSocketImpl, transport, apiTransport }
   */
  constructor(account, deps = {}) {
    this.account = account;
    this.deps = deps;
    this.workerRunning = false;
    this.worker = null;
    this.instances = [];
    this.lastKickNotifyAt = 0;
    this.lastAuthNotifyAt = 0;
    this.lastReloginAttemptAt = 0;
    this.lastReloginFailureAt = 0;
    this.lastReloginNotifyAt = 0;
    this.lastReloginError = '';
    this._reloginPromise = null;
    this._connectUrlPromise = null;

    const token = this._readToken(account);
    this.api = new TeleAgentApi({
      token,
      transport: deps.apiTransport
    });
    this.loginClient = deps.login || new TeleAgentLogin({
      log: (message, level) => this._log(message, level),
      fetchImpl: deps.loginFetch
    });

    this.metrics = {
      status: 'offline',
      mode: account.keepaliveMode || 'session',
      instanceId: account.instanceId || null,
      instanceStatus: account.instanceStatus || null,
      instanceStatusText: null,
      channels: null,
      inputsSent: 0,
      inputsAck: 0,
      lastHeartbeatResult: token ? '等待保活启动' : '尚未配置 operationToken',
      successCount: 0,
      lastError: ''
    };
  }

  _readToken(account) {
    const raw = account && account.operationTokenEnc ? account.operationTokenEnc : '';
    if (!raw) return '';
    try {
      if (typeof this.deps.decryptPassword === 'function') return this.deps.decryptPassword(raw);
    } catch (e) { /* 回退为原文 */ }
    return raw;
  }

  _writeToken(token) {
    const raw = String(token || '').trim();
    if (!raw) return '';
    if (typeof this.deps.encryptPassword === 'function') return this.deps.encryptPassword(raw);
    return raw;
  }

  _readPassword() {
    const raw = this.account && this.account.passwordEnc ? this.account.passwordEnc : '';
    if (!raw) return '';
    try {
      if (typeof this.deps.decryptPassword === 'function') return this.deps.decryptPassword(raw);
    } catch (e) { /* 回退为原文 */ }
    return raw;
  }

  hasPassword() {
    return !!(this._readPassword() && String(this.account.user || '').trim());
  }

  /**
   * 用保存的账号密码重新换取 operationToken。
   * 自动触发（到期前 / 401 / 启动）失败后 10 分钟冷却；手动触发不受限。
   */
  relogin(reason = 'manual') {
    if (this._reloginPromise) return this._reloginPromise;
    const password = this._readPassword();
    const user = String(this.account.user || '').trim();
    if (!user || !password) {
      this.lastReloginError = '未保存账号密码，无法自动登录';
      return Promise.resolve(false);
    }

    const now = Date.now();
    if (reason !== 'manual' && this.lastReloginFailureAt && now - this.lastReloginFailureAt < 10 * 60 * 1000) {
      this.lastReloginError = '自动登录失败冷却中';
      return Promise.resolve(false);
    }
    this.lastReloginAttemptAt = now;

    this._reloginPromise = (async () => {
      this._log(`账号密码登录换取 operationToken（${reason}）...`);
      try {
        const r = await this.loginClient.loginByPassword(user, password);
        this.account.operationTokenEnc = this._writeToken(r.operationToken);
        this.api.setToken(r.operationToken);
        this.lastReloginFailureAt = 0;
        this.lastReloginError = '';
        this.lastAuthNotifyAt = 0;
        this.metrics.lastError = '';
        this._save();
        this._log('operationToken 自动获取成功', 'success');
        if (this.worker && this.worker.state === 'auth_required') {
          this.worker.resumeNow();
        }
        return true;
      } catch (e) {
        this.lastReloginFailureAt = Date.now();
        this.lastReloginError = e.message || '未知错误';
        this.metrics.lastError = this.lastReloginError;
        this._log(`账号密码登录失败：${e.message}`, 'error');
        const notifyAt = Date.now();
        if (notifyAt - this.lastReloginNotifyAt > 6 * 3600 * 1000) {
          this.lastReloginNotifyAt = notifyAt;
          this._notify(
            `TeleAgent 自动登录失败 - ${this.account.name || this.account.user}`,
            `账号密码自动获取 operationToken 失败，保活可能暂停。\n原因：${e.message}\n可在账号卡片中手动粘贴 Token。`
          );
        }
        return false;
      } finally {
        this._reloginPromise = null;
      }
    })();
    return this._reloginPromise;
  }

  _log(msg, level = 'info') {
    const name = this.account.name || this.account.user || this.account.id;
    if (typeof this.deps.appendLog === 'function') {
      this.deps.appendLog(LOG_SOURCE, `[${name}] ${msg}`, level, name, 'teleagent');
    }
  }

  _notify(title, body) {
    if (typeof this.deps.sendNotification === 'function') {
      this.deps.sendNotification(this.account, title, body);
    }
  }

  _save() {
    if (typeof this.deps.saveConfig === 'function') {
      try { this.deps.saveConfig(); } catch (e) { /* 落盘失败不阻断保活 */ }
    }
  }

  updateAccount(account) {
    if (!account) return;
    this.account = account;
    const token = this._readToken(account);
    if (token && token !== this.api.token) {
      this.api.setToken(token);
      if (this.workerRunning) {
        this.stopKeepAliveWorker();
      }
    }
  }

  resolveTask(taskType, desktop = null) {
    if (typeof this.deps.resolveTaskEnabled === 'function') {
      return this.deps.resolveTaskEnabled(this.account, desktop, taskType);
    }
    if (this.account.enabled === false) return { enabled: false, reason: '账号已停用' };
    if (taskType === 'keepAlive' && this.account.features && this.account.features.keepAlive === false) {
      return { enabled: false, reason: '账号级【常态保活】开关已关闭' };
    }
    if (desktop && desktop.keepaliveEnabled === false) {
      return { enabled: false, reason: '该云电脑的【独立保活】开关已关闭' };
    }
    return { enabled: true, reason: '' };
  }

  /** 拉取实例列表并同步到账号快照；失败抛出，由调用方决定是否降级。 */
  async refreshInstances() {
    const list = await this.api.listInstances();
    this.instances = list;
    const chosen = (this.account.instanceId && list.find((x) => x.id === this.account.instanceId)) || list[0] || null;
    if (chosen) {
      this.account.instanceId = chosen.id;
      this.account.instanceStatus = chosen.status;
    }
    this.account.desktops = list.map((inst) => ({
      desktopId: inst.id,
      objId: inst.id,
      instanceId: inst.id,
      desktopName: inst.name || inst.instanceName || `TeleAgent-${String(inst.id).slice(-4)}`,
      useStatus: inst.status,
      useStatusText: instanceStatusText(inst.status),
      keepaliveEnabled: inst.keepaliveEnabled !== false,
      keepaliveInterval: this.account.keepaliveInterval,
      platform: 'teleagent'
    }));
    this._syncInstanceMetrics(chosen);
    return this.account.desktops;
  }

  _syncInstanceMetrics(inst) {
    if (!inst) return;
    this.metrics.instanceId = inst.id;
    this.metrics.instanceStatus = inst.status;
    this.metrics.instanceStatusText = instanceStatusText(inst.status);
  }

  startKeepAliveWorker() {
    if (this.workerRunning) return true;
    const gate = this.resolveTask('keepAlive');
    if (!gate.enabled) {
      this.metrics.lastHeartbeatResult = gate.reason || '保活开关已关闭';
      return false;
    }
    if (!this.api.hasToken()) {
      if (this.hasPassword()) {
        this.metrics.lastHeartbeatResult = '正在用账号密码自动登录…';
        this.relogin('start').then((ok) => {
          if (ok && !this.workerRunning) this.startKeepAliveWorker();
        });
        return false;
      }
      this.metrics.status = 'auth_required';
      this.metrics.lastHeartbeatResult = '缺少 operationToken，请更新凭据或填写账号密码';
      this._log('缺少 operationToken 且未保存账号密码，保活未启动', 'error');
      return false;
    }

    const worker = new KeepAliveWorker({
      account: this.account,
      api: this.api,
      mode: this.account.keepaliveMode || 'session',
      intervalSec: this.account.keepaliveInterval || 300,
      kickWaitSec: this.account.kickWaitSec == null ? 1800 : this.account.kickWaitSec,
      moveSec: this.account.moveSec || 30,
      WebSocketImpl: this.deps.WebSocketImpl,
      transportFactory: this.deps.transportFactory,
      log: (msg) => this._log(msg)
    });

    worker.on('change', (status) => this._applyStatus(status));
    worker.on('ready', ({ desktopId }) => {
      this._log(`会话在线（desktop ${desktopId}），开始维持三通道与输入心跳`, 'success');
    });
    worker.on('kicked', ({ reason, waitSec }) => {
      this._log(`会话被其他客户端接管：${reason}；${waitSec} 秒内不抢回`, 'warning');
      const now = Date.now();
      if (now - this.lastKickNotifyAt > 60 * 1000) {
        this.lastKickNotifyAt = now;
        this._notify(
          `TeleAgent 会话让位 - ${this.account.name || this.account.user}`,
          `检测到云电脑会话被其他客户端接管。\n等待 ${Math.round(waitSec / 60)} 分钟后自动重连，避免把正在使用的人顶下线。`
        );
      }
    });
    worker.on('auth', ({ error }) => {
      this._log(`operationToken 已失效：${error}`, 'error');
      // 有保存的账号密码：立刻自动重登；失败才告警（每 6 小时最多一次）。
      if (this.hasPassword()) {
        this.relogin('auth');
        return;
      }
      const now = Date.now();
      if (now - this.lastAuthNotifyAt > 6 * 3600 * 1000) {
        this.lastAuthNotifyAt = now;
        this._notify(
          `TeleAgent 凭据失效 - ${this.account.name || this.account.user}`,
          `operationToken 已失效，保活已暂停。请在账号卡片中更新 Token，或填写账号密码启用自动续期。\n原因：${error}`
        );
      }
    });
    worker.on('network', ({ reason, delaySec }) => {
      this._log(`网络异常：${reason}，${delaySec} 秒后重试`, 'warning');
    });
    worker.on('token_expiring', ({ daysLeft }) => {
      this._log(`operationToken 剩余 ${daysLeft} 天`, 'warning');
      if (this.hasPassword()) {
        this.relogin('expiring');
        return;
      }
      this._notify(
        `TeleAgent Token 即将过期 - ${this.account.name || this.account.user}`,
        `operationToken 剩余约 ${daysLeft} 天，过期后保活会暂停。请更新 Token，或填写账号密码启用自动续期。`
      );
    });

    this.worker = worker;
    this.workerRunning = true;
    worker.start();
    return true;
  }

  stopKeepAliveWorker() {
    this.workerRunning = false;
    if (this.worker) {
      try { this.worker.stop(); } catch (e) { /* 忽略 */ }
      this.worker = null;
    }
    this.metrics.status = 'offline';
    this.metrics.channels = null;
    this.metrics.inputsSent = 0;
    this.metrics.inputsAck = 0;
    this.metrics.yieldUntil = 0;
    this.metrics.nextRetryAt = 0;
    this.metrics.lastHeartbeatResult = '保活已停止';
    this._syncAccountStats('offline');
  }

  _applyStatus(status) {
    Object.assign(this.metrics, status);
    this.metrics.successCount = status.cycles || 0;
    this.metrics.lastHeartbeatResult = describeStatus(status);
    this._syncAccountStats(status.status, status);
  }

  _syncAccountStats(status, detail) {
    this.account.stats = this.account.stats || {};
    this.account.stats.keepAliveStatus = status === 'online' ? 'online' : 'offline';
    if (status === 'online') {
      this.account.stats.lastKeepAliveTime = new Date().toISOString();
    }
    if (detail) {
      this.account.stats.teleagentState = detail.status;
      this.account.stats.teleagentLastError = detail.lastError || '';
    }
    this._save();
  }

  /** 观看页心跳：在 ms 毫秒内保持让位（页面关闭后自然过期并恢复）。 */
  holdFor(ms) {
    if (!this.worker) return false;
    this.worker.holdFor(ms, 'viewer-heartbeat');
    return true;
  }

  /** 清掉被踢让位/退避，立即重连（用户手动「抢回」）。 */
  resumeNow() {
    if (this.worker) {
      this.worker.resumeNow();
      return true;
    }
    return this.startKeepAliveWorker();
  }

  async getConnectUrl(opts = {}) {
    // 连点「打开云电脑」时复用同一轮换票，避免重复让位 + 重复 connect。
    if (this._connectUrlPromise) return this._connectUrlPromise;

    // 观看页模式只让位 holdSec（默认 60 秒），由 5 秒 web-active 心跳滚动续期；
    // 页面关闭后心跳停止，最多 15 秒自动恢复。手动调用默认仍为 30 分钟。
    const holdSec = Math.max(30, Math.min(1800, parseInt(opts.holdSec, 10) || 1800));

    this._connectUrlPromise = (async () => {
      const list = await this.api.listInstances();
      const inst = list.find((x) => x.id === this.account.instanceId) || list[0];
      if (!inst) throw new Error('账号名下没有实例');
      if (inst.status !== 100 && inst.status !== 4) {
        throw new Error(`实例当前为${instanceStatusText(inst.status)}，请先启动`);
      }

      // 先让 CLINK 会话让位并等待网关真正释放，再换票；否则平台常报
      // “获取桌面连接信息失败，请稍后重试”（会话尚未完全释放）。
      if (this.worker) this.worker.yieldFor(holdSec * 1000, '用户打开云电脑');
      // 让平台侧旧 CLINK 会话真正释放后再换票：否则 pc.ctyun.cn 会弹
      // “桌面已在其他页面连接，请退出当前页面”。实测 1.5s 不够，4s 稳定。
      await sleep(4000);

      let lastError = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const { connectURL } = await this.api.connectInstance(inst.id);
          return { url: connectURL, instanceId: inst.id };
        } catch (e) {
          lastError = e;
          const transient = /稍后重试|获取桌面|占用|正在使用|使用中/.test(String(e.message || ''));
          if (!transient || attempt === 3) break;
          this._log(`获取桌面入口失败（${e.message}），${2 * attempt} 秒后重试 ${attempt}/3`, 'warning');
          await sleep(2000 * attempt);
        }
      }

      // 换票彻底失败：取消让位，恢复保活，不能让账号白停 30 分钟。
      if (this.worker) this.worker.resumeNow();
      const raw = String((lastError && lastError.message) || '');
      // 新建/刚启动的实例常见：instance/list 已是 100，但云电脑内部服务还没起来。
      if (/获取桌面连接信息失败|稍后重试/.test(raw)) {
        throw new Error('云电脑服务仍在启动，请 1~2 分钟后重试（账号保活不受影响）');
      }
      throw lastError || new Error('获取桌面连接信息失败');
    })().finally(() => {
      this._connectUrlPromise = null;
    });

    return this._connectUrlPromise;
  }

  /** 电源弹窗/设备列表复用：返回账号下实例的展示结构。 */
  async getDesktops() {
    if (!Array.isArray(this.account.desktops) || this.account.desktops.length === 0) {
      await this.refreshInstances().catch(() => {});
    }
    return Array.isArray(this.account.desktops) ? this.account.desktops : [];
  }

  async startInstanceAction() {
    const list = await this.api.listInstances();
    const inst = list.find((x) => x.id === this.account.instanceId) || list[0];
    if (!inst) throw new Error('账号名下没有实例');
    await this.api.startInstance(inst.id);
    this._log('已下发启动实例请求', 'info');
    return { ok: true, instanceId: inst.id };
  }

  async restartInstanceAction() {
    const list = await this.api.listInstances();
    const inst = list.find((x) => x.id === this.account.instanceId) || list[0];
    if (!inst) throw new Error('账号名下没有实例');
    await this.api.restartInstance(inst.id);
    this._log('已下发平台重启请求（约 3 分钟恢复）', 'warning');
    this._notify(
      `TeleAgent 重启已下发 - ${this.account.name || this.account.user}`,
      '已调用 instance/restart，实例约 3 分钟内恢复；保活会自动重连。'
    );
    return { ok: true, instanceId: inst.id };
  }

  async updateToken(token) {
    const next = String(token || '').trim();
    if (!next) throw new Error('operationToken 不能为空');
    const probe = new TeleAgentApi({ token: next, transport: this.deps.apiTransport });
    const list = await probe.listInstances();
    const chosen = list[0] || null;

    this.account.operationTokenEnc = this._writeToken(next);
    this.lastReloginFailureAt = 0;
    this.lastReloginError = '';
    if (chosen) {
      this.account.instanceId = chosen.id;
      this.account.instanceStatus = chosen.status;
    }
    this.api = probe;

    const wasRunning = this.workerRunning;
    this.stopKeepAliveWorker();
    this.metrics.status = 'offline';
    this.metrics.lastError = '';
    this.metrics.lastHeartbeatResult = '凭据已更新，等待保活启动';
    if (wasRunning) this.startKeepAliveWorker();
    this._log('operationToken 已更新', 'success');
    return { ok: true, instances: list };
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function instanceStatusText(status) {
  return { 100: '运行中', 4: '运行中', 3: '已关机', 5: '排队中' }[status] || `状态 ${status}`;
}

function describeStatus(s) {
  if (!s) return '未知状态';
  if (s.status === 'yield') {
    const sec = Math.max(0, Math.round(((s.yieldUntil || 0) - Date.now()) / 1000));
    return `让位中，约 ${Math.ceil(sec / 60)} 分钟后重连`;
  }
  if (s.status === 'auth_required') return 'Token 失效，等待更新';
  if (s.status === 'healing' || s.status === 'starting') return '正在建立会话…';
  if (s.status !== 'online') return s.lastError || '等待重试';
  if (s.mode === 'http') return '管理面心跳正常';
  const ch = s.channels || {};
  const ready = ['MAIN', 'DISPLAY', 'INPUTS'].filter((k) => ch[k] && ch[k].ready).length;
  return `会话在线（${ready}/3 通道，输入 ${s.inputsAck || 0} ACK）`;
}

module.exports = { TeleAgentClient, LOG_SOURCE, instanceStatusText };