const crypto = require('crypto');
const membership = require('./membership');

function hashPassword(password, salt = 'ctyun_salt_2026') {
  return crypto.createHash('sha256').update(password + salt).digest('hex');
}

// 【2026-11-26 用户要求】注册用户名/密码规则（第三次调整）：
// 仅允许大写字母、小写字母、数字；**大写与小写字母算同一类（字母）**，
// 必须同时包含【字母 + 数字】；中文、空格、特殊符号及其他字符一律拒绝。
// 该规则仅用于注册，不改变已有账号登录与修改密码的既有规则。
const REGISTER_CREDENTIAL_ALLOWED_RE = /^[A-Za-z0-9]+$/;

function validateRegisterCredential(value, label) {
  const text = typeof value === 'string' ? value : '';
  if (!text) return `${label}不能为空`;
  if (!REGISTER_CREDENTIAL_ALLOWED_RE.test(text)) {
    return `${label}只能由大写字母、小写字母、数字组成，不允许中文、空格或特殊符号`;
  }
  if (!/[A-Za-z]/.test(text)) return `${label}必须包含至少一个字母（大写或小写均可）`;
  if (!/[0-9]/.test(text)) return `${label}必须包含至少一个数字`;
  return '';
}

function validateRegisterUsername(username) {
  return validateRegisterCredential(username, '用户名');
}

function validateRegisterPassword(password) {
  return validateRegisterCredential(password, '密码');
}

class AuthManager {
  constructor(configManager) {
    this.configManager = configManager;
    // 【2026-09-28】免登录会话持久化：会话表原先是纯内存 Map，容器一重启全部丢失 ——
    // 用户勾了"30 天内免登录"也必须重新登录，这是本次报障的根因。
    // sessionStore = { load(): object|null, save(obj): void }，由 server.js 注入（data/auth_sessions.json）。
    this.sessionStore = configManager.sessionStore || null;
    this.sessions = new Map(); // token -> { userId, username, role, expiresAt, remember }
    this.initAdminUser();
    this.migrateMiguQuota();
    this.migrateMembership();
    this.restoreSessions();
  }

  /**
   * 存量用户会员字段迁移。
   * 【2026-10-30 用户拍板】升级时存量用户统一补「SVIP + 永久」，保证上线瞬间不停摆；
   * 管理员随后在「用户与配额管理」里逐个调整为 VIP / 到期时间。
   * 管理员账号同样补 SVIP 永久 —— 判定层本来就豁免，这里保持一致展示口径。
   */
  migrateMembership() {
    const cfg = this.configManager.config;
    let changed = false;
    const now = new Date().toISOString();
    for (const user of (cfg.users || [])) {
      if (!user.membership || typeof user.membership !== 'object') {
        user.membership = { level: 'svip', expiresAt: null, updatedAt: now, updatedBy: 'system:migration' };
        changed = true;
      }
    }
    if (changed) this.configManager.saveConfig();
  }

  /**
   * 存量账号迁移：咪咕云电脑配额是后加的独立字段。
   * - 超级管理员未设置时按 999（不限）处理，避免升级后被默认 0 锁死；
   * - 普通用户保持 0（与“注册默认 0”一致），由管理员按需放开。
   */
  migrateMiguQuota() {
    const cfg = this.configManager.config;
    let changed = false;
    for (const user of (cfg.users || [])) {
      if (user.maxMiguQuota === undefined || user.maxMiguQuota === null) {
        user.maxMiguQuota = user.role === 'admin' ? 999 : 0;
        changed = true;
      }
    }
    if (changed) this.configManager.saveConfig();
  }

  /**
   * 从磁盘恢复"免登录"会话（仅 remember=true 的会持久化；过期即丢弃）。
   * 恢复的会话角色/quota 由 verifySession 每次从用户表动态同步，这里只存最小字段。
   */
  restoreSessions() {
    if (!this.sessionStore) return;
    const data = this.sessionStore.load();
    if (!data || typeof data !== 'object') return;
    let restored = 0;
    for (const [token, s] of Object.entries(data)) {
      if (!s || !s.userId || !s.expiresAt) continue;
      if (Date.now() > s.expiresAt) continue; // 过期不恢复（30 天窗口到期）
      this.sessions.set(token, {
        userId: s.userId,
        username: s.username || '',
        role: '',
        maxQuota: 0,
        maxCloudphoneQuota: 0,
        maxMiguQuota: 0,
        remember: true,
        createdAt: s.createdAt || 0,
        expiresAt: s.expiresAt,
      });
      restored++;
    }
    if (restored > 0) console.log(`[Auth] 已从磁盘恢复 ${restored} 个免登录会话（30 天窗口内）`);
  }

  /** 把 remember=true 的会话写盘（非免登录会话绝不落盘，避免公共电脑被持久化）。 */
  _persistSessions() {
    if (!this.sessionStore) return;
    const out = {};
    for (const [token, s] of this.sessions.entries()) {
      if (!s.remember) continue;
      out[token] = {
        userId: s.userId,
        username: s.username,
        createdAt: s.createdAt || 0,
        expiresAt: s.expiresAt,
      };
    }
    this.sessionStore.save(out);
  }

  /** 登出 / 管理员清理：显式销毁会话（含落盘记录）。 */
  destroySession(token) {
    if (token && this.sessions.delete(token)) this._persistSessions();
  }

  createSession(user, remember = false) {
    const token = crypto.randomUUID().replace(/-/g, '');
    const now = Date.now();
    const session = {
      userId: user.id,
      username: user.username,
      role: user.role,
      maxQuota: user.maxQuota || 0,
      maxCloudphoneQuota: user.maxCloudphoneQuota || 0,
      maxMiguQuota: user.maxMiguQuota || 0,
      remember: !!remember, // 勾选"30 天内免登录"才落盘
      createdAt: now,
      expiresAt: now + 30 * 24 * 3600 * 1000 // 30天
    };
    this.sessions.set(token, session);
    if (session.remember) this._persistSessions();
    return token;
  }

  verifySession(token) {
    if (!token) return null;
    const session = this.sessions.get(token);
    if (!session) return null;
    if (Date.now() > session.expiresAt) {
      this.sessions.delete(token);
      this._persistSessions(); // 过期即清盘（否则磁盘会堆积死会话）
      return null;
    }
    // 动态同步最新用户的 maxQuota、role 和 avatar；
    // 用户已被删除 ⇒ 会话必须失效（否则残留会话还能以旧身份访问）。
    const user = this.getUserById(session.userId);
    if (user) {
      session.role = user.role;
      session.maxQuota = user.maxQuota;
      session.maxCloudphoneQuota = user.maxCloudphoneQuota || 0;
      session.maxMiguQuota = user.maxMiguQuota || 0;
      session.avatar = user.avatar || '';
    } else {
      this.sessions.delete(token);
      this._persistSessions();
      return null;
    }
    return session;
  }

  login(username, password, remember = false) {
    const cfg = this.configManager.config;
    const user = (cfg.users || []).find(u => u.username === username);
    if (!user) return { success: false, error: '用户不存在' };

    const hash = hashPassword(password);
    if (user.passwordHash !== hash) {
      return { success: false, error: '密码错误' };
    }

    const token = this.createSession(user, remember);
    return {
      success: true,
      token,
      remember: !!remember,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        maxQuota: user.maxQuota,
        maxCloudphoneQuota: user.maxCloudphoneQuota || 0,
        maxMiguQuota: user.maxMiguQuota || 0,
        avatar: user.avatar || '',
        membership: membership.getMembershipView(user)
      }
    };
  }

  initAdminUser() {
    const cfg = this.configManager.config;
    if (!cfg.users) cfg.users = [];

    // 按角色判定而非用户名字面量：只要系统中已存在任意管理员（含被改名的），
    // 一律不再注入默认账号，避免管理员改名/删除后被凭空重建。
    // 仅在系统完全没有管理员时（全新部署或误删全部管理员的兜底防锁死）才创建默认 admin。
    const hasAnyAdmin = cfg.users.some(u => u.role === 'admin');
    if (hasAnyAdmin) return;

    const admin = {
      id: 'u_admin',
      username: 'admin',
      passwordHash: hashPassword('admin123'),
      role: 'admin',
      maxQuota: 999,
      maxCloudphoneQuota: 999,
      maxMiguQuota: 999,
      createdAt: new Date().toISOString()
    };
    cfg.users.push(admin);
    this.configManager.saveConfig();
  }

  register(username, password) {
    const cfg = this.configManager.config;
    // 默认不开放注册，必须由管理员在后台系统设置中开启
    if (cfg.settings?.allowRegistration !== true) {
      return { success: false, error: '管理员未开放新用户自行注册功能，请联系管理员！' };
    }

    if (!cfg.users) cfg.users = [];

    // 用户名与密码使用同一规则；在校验前不做 trim，含前后空格同样按非法字符拒绝。
    const rawUser = typeof username === 'string' ? username : '';
    const usernameError = validateRegisterUsername(rawUser);
    if (usernameError) {
      return { success: false, error: usernameError };
    }

    const passwordError = validateRegisterPassword(password);
    if (passwordError) {
      return { success: false, error: passwordError };
    }

    const cleanUser = rawUser.trim();
    if (!cleanUser) {
      return { success: false, error: '用户名不能为空' };
    }

    if (cfg.users.some(u => u.username === cleanUser)) {
      return { success: false, error: '该用户名已被注册，请更换用户名或直接登录', code: 'USERNAME_EXISTS' };
    }

    // 【2026-10-30 用户拍板】注册用户固定为「普通用户 + 三项配额 0 + 无会员」。
    // 不再读取 settings.defaultQuota 等默认配额项 —— 注册只是一个空账号，
    // 必须由管理员在「用户与配额管理」中同时开通会员与配额后才能使用。
    const newUser = {
      id: 'u_' + crypto.randomUUID().substring(0, 8),
      username: cleanUser,
      passwordHash: hashPassword(password),
      role: 'user',
      maxQuota: 0,
      // 移动云手机 / 咪咕云电脑配额各自独立，同样固定为 0。
      maxCloudphoneQuota: 0,
      maxMiguQuota: 0,
      membership: { level: 'none', expiresAt: null, updatedAt: new Date().toISOString(), updatedBy: 'system:register' },
      avatar: '',
      createdAt: new Date().toISOString()
    };

    cfg.users.push(newUser);
    this.configManager.saveConfig();

    const token = this.createSession(newUser);
    return {
      success: true,
      token,
      user: {
        id: newUser.id,
        username: newUser.username,
        role: newUser.role,
        maxQuota: newUser.maxQuota,
        maxCloudphoneQuota: newUser.maxCloudphoneQuota || 0,
        maxMiguQuota: newUser.maxMiguQuota || 0,
        avatar: newUser.avatar || '',
        membership: membership.getMembershipView(newUser)
      }
    };
  }

  getUserById(userId) {
    const cfg = this.configManager.config;
    return (cfg.users || []).find(u => u.id === userId);
  }

  getUserNotify(userId) {
    const user = this.getUserById(userId);
    return user?.notify || null;
  }

  updateUserNotify(userId, notifyConfig) {
    const cfg = this.configManager.config;
    const user = (cfg.users || []).find(u => u.id === userId);
    if (!user) return false;
    user.notify = {
      enabled: !!notifyConfig?.enabled,
      channel: notifyConfig?.channel || 'webhook',
      webhookUrl: String(notifyConfig?.webhookUrl || '').trim(),
      secret: String(notifyConfig?.secret || '').trim(),
      customTitleTemplate: String(notifyConfig?.customTitleTemplate || '').trim(),
      customContentTemplate: String(notifyConfig?.customContentTemplate || '').trim()
    };
    this.configManager.saveConfig();
    return true;
  }

  getUsers() {
    const cfg = this.configManager.config;
    return (cfg.users || []).map(u => {
      const owned = (cfg.accounts || []).filter(a => a.ownerId === u.id);
      // 云电脑 / 移动云手机 / 咪咕云电脑三项配额相互独立，各自只统计自己的账号。
      const accountsCount = owned.filter(a => a.platform !== 'cloudphone' && a.platform !== 'migu').length;
      const cloudphoneCount = owned.filter(a => a.platform === 'cloudphone').length;
      const miguCount = owned.filter(a => a.platform === 'migu').length;
      return {
        id: u.id,
        username: u.username,
        role: u.role,
        maxQuota: u.maxQuota || 0,
        maxCloudphoneQuota: u.maxCloudphoneQuota || 0,
        maxMiguQuota: u.maxMiguQuota || 0,
        membership: membership.getMembershipView(u),
        accountsCount,
        cloudphoneCount,
        miguCount,
        createdAt: u.createdAt
      };
    });
  }

  updateUserQuota(userId, maxQuota) {
    const cfg = this.configManager.config;
    const user = (cfg.users || []).find(u => u.id === userId);
    if (!user) return false;
    user.maxQuota = parseInt(maxQuota) || 0;
    this.configManager.saveConfig();
    return true;
  }

  /** 单独设置移动云手机（cloudphone）账号添加配额；与云电脑配额互不影响。 */
  updateUserCloudphoneQuota(userId, maxCloudphoneQuota) {
    const cfg = this.configManager.config;
    const user = (cfg.users || []).find(u => u.id === userId);
    if (!user) return false;
    user.maxCloudphoneQuota = parseInt(maxCloudphoneQuota) || 0;
    this.configManager.saveConfig();
    return true;
  }

  /** 单独设置咪咕云电脑（migu）账号添加配额；与云电脑/云手机配额互不影响。 */
  updateUserMiguQuota(userId, maxMiguQuota) {
    const cfg = this.configManager.config;
    const user = (cfg.users || []).find(u => u.id === userId);
    if (!user) return false;
    user.maxMiguQuota = parseInt(maxMiguQuota) || 0;
    this.configManager.saveConfig();
    return true;
  }

  /**
   * 设置会员等级 / 到期时间。仅管理员接口调用。
   * @returns {{success:true, membership:object} | {success:false, error:string}}
   */
  updateUserMembership(userId, body, updatedBy = '') {
    const cfg = this.configManager.config;
    const user = (cfg.users || []).find(u => u.id === userId);
    if (!user) return { success: false, error: '用户不存在' };

    const normalized = membership.normalizeUpdate(body, user.membership || null);
    if (normalized.error) return { success: false, error: normalized.error };

    user.membership = {
      level: normalized.level,
      expiresAt: normalized.expiresAt,
      updatedAt: new Date().toISOString(),
      updatedBy: String(updatedBy || '')
    };
    this.configManager.saveConfig();
    return { success: true, membership: membership.getMembershipView(user) };
  }

  updateUserPassword(userId, newPassword) {
    const cfg = this.configManager.config;
    const user = (cfg.users || []).find(u => u.id === userId);
    if (!user) return false;
    user.passwordHash = hashPassword(newPassword);
    this.configManager.saveConfig();
    return true;
  }

  updateUserAvatar(userId, avatar) {
    const cfg = this.configManager.config;
    const user = (cfg.users || []).find(u => u.id === userId);
    if (!user) return false;
    user.avatar = String(avatar || '').trim();
    // 同步活跃会话
    for (const [token, s] of this.sessions.entries()) {
      if (s.userId === userId) s.avatar = user.avatar;
    }
    this.configManager.saveConfig();
    return true;
  }

  updateAdminUsername(oldUsername, newUsername) {
    const cfg = this.configManager.config;
    const cleanNew = (newUsername || '').trim();
    if (!cleanNew) return { success: false, error: '新管理员用户名不能为空' };
    if (cfg.users.some(u => u.username === cleanNew && u.username !== oldUsername)) {
      return { success: false, error: '该用户名已被其他账号占用' };
    }

    const admin = (cfg.users || []).find(u => u.username === oldUsername && u.role === 'admin');
    if (!admin) return { success: false, error: '管理员账号不存在' };

    admin.username = cleanNew;
    // 同步更新当前会话里的 username
    for (const [token, s] of this.sessions.entries()) {
      if (s.userId === admin.id) s.username = cleanNew;
    }
    this.configManager.saveConfig();
    return { success: true, newUsername: cleanNew };
  }

  deleteUser(userId) {
    const cfg = this.configManager.config;
    const user = (cfg.users || []).find(u => u.id === userId);
    if (!user || user.role === 'admin') return false;
    cfg.users = cfg.users.filter(u => u.id !== userId);
    // 同时清理该用户的会话（含落盘的免登录会话 —— 否则重启后残魂复活）
    for (const [token, s] of this.sessions.entries()) {
      if (s.userId === userId) this.sessions.delete(token);
    }
    this._persistSessions();
    this.configManager.saveConfig();
    return true;
  }
}

module.exports = { AuthManager, hashPassword, validateRegisterUsername, validateRegisterPassword };
