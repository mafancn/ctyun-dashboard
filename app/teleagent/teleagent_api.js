// TeleAgent（天翼星辰）teleagent-manager 接口封装。
//
// 协议事实（来自网页端抓包）：
//   - 鉴权：Cookie: operationToken=<JWT>，另带 x-client-platform: web
//   - 响应一律 HTTP 200，业务错误放在 body.error.code（0 = 成功）
//   - 实例状态：100/4 运行中，3 已关机/已回收，5 排队中
//   - instance/connect 返回 connectURL，云电脑入口 token 在该 URL 的 fragment 里
'use strict';

const { httpsJson } = require('./http_json');

const MGR_HOST = 'agent.teleai.com.cn';
const MGR_PREFIX = '/teleagent-manager/v1';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/137.0.0.0 Safari/537.36';

const RUNNING_STATUS = new Set([100, 4]);
const STATUS_TEXT = { 100: '运行中', 4: '运行中', 3: '已关机', 5: '排队中' };

class TeleAgentError extends Error {
  constructor(message, code, statusCode) {
    super(message);
    this.name = 'TeleAgentError';
    this.code = code == null ? '' : String(code);
    this.statusCode = statusCode || 0;
  }
}

/** 接受整段 Cookie 或裸 JWT，统一取出 operationToken。 */
function normalizeOperationToken(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = s.match(/operationToken=([^;\s]+)/);
  if (m) return m[1];
  // 裸 JWT 可能被浏览器/输入框折行：token 本身不含空白，直接去掉全部空白字符。
  return s.replace(/^Cookie:\s*/i, '').replace(/\s+/g, '');
}

function isAuthError(err) {
  if (!err) return false;
  if (err.statusCode === 401) return true;
  if (String(err.code) === '401') return true;
  return /登录|过期|失效|未授权/.test(String(err.message || ''));
}

/** 从 connectURL 提取云电脑连接 token（兼容 hash 内 query 与普通 query）。 */
function extractConnectToken(rawUrl) {
  const raw = String(rawUrl || '');
  if (!raw) return '';
  const candidates = [];
  const hashAt = raw.indexOf('#');
  if (hashAt >= 0) {
    const hash = raw.slice(hashAt + 1);
    candidates.push(hash);
    const q = hash.indexOf('?');
    if (q >= 0) candidates.push(hash.slice(q + 1));
  }
  const qAt = raw.indexOf('?');
  if (qAt >= 0) candidates.push(raw.slice(qAt + 1));
  for (const part of candidates) {
    try {
      const token = new URLSearchParams(part).get('token');
      if (token) return token;
    } catch (e) { /* 继续尝试下一个候选 */ }
  }
  return '';
}

class TeleAgentApi {
  /**
   * @param {object} opts
   * @param {string} [opts.token] operationToken（JWT）
   * @param {number} [opts.timeoutMs]
   * @param {Function} [opts.transport] 单测注入
   */
  constructor(opts = {}) {
    this.token = String(opts.token || '').trim();
    this.timeoutMs = Math.max(3000, parseInt(opts.timeoutMs, 10) || 20000);
    this.transport = typeof opts.transport === 'function' ? opts.transport : httpsJson;
  }

  setToken(token) {
    this.token = String(token || '').trim();
  }

  hasToken() {
    return !!this.token;
  }

  async _req(method, pathname, body) {
    if (!this.token) throw new TeleAgentError('缺少 operationToken', 'NO_TOKEN');
    const payload = body === undefined ? null : JSON.stringify(body);
    const r = await this.transport({
      hostname: MGR_HOST,
      port: 443,
      path: MGR_PREFIX + pathname,
      method,
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        Cookie: `operationToken=${this.token}`,
        'x-client-platform': 'web',
        Referer: 'https://agent.teleai.com.cn/teleagent'
      },
      body: payload,
      timeoutMs: this.timeoutMs
    });

    if (r.statusCode === 401) {
      throw new TeleAgentError('会话已失效(401)，需要更新 operationToken', '401', 401);
    }
    if (r.statusCode !== 200) {
      throw new TeleAgentError(`HTTP ${r.statusCode}`, `HTTP_${r.statusCode}`, r.statusCode);
    }
    if (!r.json) throw new TeleAgentError('响应非 JSON', 'BAD_JSON', r.statusCode);

    const err = r.json.error;
    if (err && err.code !== 0) {
      const code = err.code;
      const message = err.message || `code=${code}`;
      throw new TeleAgentError(message, code, r.statusCode);
    }
    return r.json;
  }

  async listInstances() {
    const j = await this._req('GET', '/instance/list');
    return Array.isArray(j.data) ? j.data : [];
  }

  async connectInstance(id) {
    const j = await this._req('POST', '/instance/connect', { id });
    const url = j.data && j.data.connectURL;
    if (!url) throw new TeleAgentError('connect 未返回 connectURL', 'NO_CONNECT_URL');
    return { connectURL: url, previewURL: (j.data && j.data.previewURL) || '' };
  }

  async startInstance(id) {
    return this._req('POST', '/instance/start', { id });
  }

  async createInstance() {
    const j = await this._req('POST', '/instance/create', {});
    return (j && j.data) || null;
  }

  async restartInstance(id) {
    return this._req('POST', '/instance/restart', { id });
  }

  // 活跃信号：网页端停留时持续调用。接口属于逆向所得，失败不参与保活成功判定。
  async refreshInstance(id) {
    return this._req('POST', '/instance/refresh', { id });
  }

  async heartbeatInstance(id) {
    return this._req('POST', '/instance/heartbeat', { id });
  }

  /** 轮询直到运行中；返回最后看到的实例快照（超时也返回，由调用方判定）。 */
  async waitReady(instanceId, { timeoutMs = 180000, intervalMs = 3000 } = {}) {
    const deadline = Date.now() + Math.max(intervalMs, timeoutMs);
    let last = null;
    while (Date.now() < deadline) {
      const list = await this.listInstances().catch(() => null);
      if (list) {
        last = list.find((x) => x && x.id === instanceId) || list[0] || null;
        if (last && RUNNING_STATUS.has(last.status)) return last;
      }
      await sleep(intervalMs);
    }
    return last;
  }

  /**
   * 确保实例存在且运行中：无实例时领取，关机/排队时 start。
   * 只做平台侧动作，不碰云电脑会话。
   */
  async ensureInstance({ instanceId = '', createIfMissing = true, waitMs = 180000 } = {}) {
    let list = await this.listInstances();
    if (!list.length) {
      if (!createIfMissing) throw new TeleAgentError('账号名下没有实例', 'NO_INSTANCE');
      await this.createInstance();
      const deadline = Date.now() + Math.min(120000, waitMs);
      while (Date.now() < deadline && !list.length) {
        await sleep(4000);
        list = await this.listInstances().catch(() => list);
      }
      if (!list.length) throw new TeleAgentError('实例创建超时，暂未出现在实例列表中', 'CREATE_TIMEOUT');
    }

    let inst = instanceId ? list.find((x) => x.id === instanceId) : null;
    if (!inst) inst = list[0];

    if (!RUNNING_STATUS.has(inst.status)) {
      await this.startInstance(inst.id).catch(() => {});
      const ready = await this.waitReady(inst.id, { timeoutMs: Math.min(waitMs, 180000), intervalMs: 3000 });
      if (ready) inst = ready;
      else throw new TeleAgentError(`实例启动超时（status=${inst.status}）`, 'START_TIMEOUT');
    }
    return inst;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = {
  TeleAgentApi,
  TeleAgentError,
  isAuthError,
  normalizeOperationToken,
  extractConnectToken,
  RUNNING_STATUS,
  STATUS_TEXT,
  MGR_HOST,
  MGR_PREFIX
};