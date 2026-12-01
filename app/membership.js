'use strict';

/**
 * ============================================================================
 * VIP / SVIP 会员等级的单一权威入口
 * ============================================================================
 * 规则只有一个：
 *   账号的自动化 / 平台操作是否允许 = 其 ownerId 对应用户的「有效等级」覆盖该平台，
 *   且账号本身未停用。
 *
 * 有效等级：
 *   none（未开通 / 已过期） < vip < svip
 *   - expiresAt 为空  => 永久有效
 *   - now >= expiresAt => 视为 none（降级与到期共用同一套判定）
 *   - 管理员（role=admin）永久 SVIP，完全豁免，绝不读取 membership 字段
 *
 * 平台要求：
 *   VIP  ：天翼云电脑 / 移动爱家 / 移动公众
 *   SVIP ：以上三个 + 移动云手机 / 咪咕云电脑
 *
 * 本模块只做纯计算，不读写配置、不发网络请求 —— 便于单测，
 * 也避免把会员规则散落到五个平台客户端里形成第二套真相。
 */

const LEVEL_RANK = { none: 0, vip: 1, svip: 2 };
const LEVEL_LABEL = { none: '无会员', vip: 'VIP', svip: 'SVIP' };
const PLATFORM_LABEL = {
  ctyun: '天翼云电脑',
  ydpc: '移动爱家',
  ecloud: '移动公众',
  cloudphone: '移动云手机',
  migu: '咪咕云电脑',
  teleagent: 'TeleAgent 云电脑'
};
const PLATFORM_REQUIREMENT = {
  ctyun: 'vip',
  ydpc: 'vip',
  ecloud: 'vip',
  cloudphone: 'svip',
  migu: 'svip',
  // TeleAgent 与天翼云电脑同为云电脑配额：同等级、共享 maxQuota
  teleagent: 'vip'
};
const ALL_PLATFORMS = Object.keys(PLATFORM_REQUIREMENT);
const DAY_MS = 24 * 3600 * 1000;

function normalizeLevel(level) {
  const raw = String(level || '').trim();
  return Object.prototype.hasOwnProperty.call(LEVEL_RANK, raw) ? raw : 'none';
}

/**
 * 用户当前真正生效的等级。管理员恒为 svip。
 * @param {object} user 用户对象（含 role / membership）
 * @param {number} now 毫秒时间戳（测试可注入）
 */
function getEffectiveLevel(user, now = Date.now()) {
  if (!user) return 'none';
  if (user.role === 'admin') return 'svip';
  const m = (user.membership && typeof user.membership === 'object') ? user.membership : {};
  const level = normalizeLevel(m.level);
  if (level === 'none') return 'none';
  if (m.expiresAt) {
    const ts = Date.parse(m.expiresAt);
    // 时间无法解析按“已过期”处理 —— 宁可停用，也不因脏数据白送会员。
    if (!Number.isFinite(ts) || now >= ts) return 'none';
  }
  return level;
}

/** 某个平台需要的最低等级。未知平台返回 null（不拦截，便于未来扩展）。 */
function requiredLevelFor(platform) {
  return PLATFORM_REQUIREMENT[platform] || null;
}

/**
 * 单平台准入判定。
 * @returns {{allowed:boolean, required:?string, level:string, reason:string}}
 */
function canUsePlatform(user, platform, now = Date.now()) {
  const required = requiredLevelFor(platform);
  const level = getEffectiveLevel(user, now);
  if (!required) return { allowed: true, required: null, level, reason: '' };
  if (LEVEL_RANK[level] >= LEVEL_RANK[required]) {
    return { allowed: true, required, level, reason: '' };
  }
  const platformName = PLATFORM_LABEL[platform] || platform;
  const reason = level === 'none'
    ? `会员已到期或未开通，「${platformName}」的自动化与平台操作已停止，请续费后恢复。`
    : `「${platformName}」需要 ${LEVEL_LABEL[required]} 会员，当前为 ${LEVEL_LABEL[level]}。`;
  return { allowed: false, required, level, reason };
}

/** 当前等级可用的平台列表。 */
function allowedPlatforms(user, now = Date.now()) {
  const level = getEffectiveLevel(user, now);
  return ALL_PLATFORMS.filter(p => LEVEL_RANK[level] >= LEVEL_RANK[PLATFORM_REQUIREMENT[p]]);
}

/** 是否允许该用户运行任何自动化（到期 = 全部停止）。 */
function isAutomationAllowed(user, now = Date.now()) {
  return getEffectiveLevel(user, now) !== 'none';
}

/**
 * 账号维度判定：解析 ownerId -> 用户 -> 平台准入。
 * 历史账号没有 ownerId 时按管理员口径放行，避免升级后把旧数据锁死。
 */
function getAccountGate(account, users, now = Date.now()) {
  if (!account) return { allowed: false, ownerId: '', reason: '账号不存在' };
  const ownerId = account.ownerId || 'u_admin';
  const owner = (users || []).find(u => u.id === ownerId);
  if (!owner) return { allowed: true, ownerId, reason: '' };
  if (owner.role === 'admin') return { allowed: true, ownerId, reason: '' };

  const level = getEffectiveLevel(owner, now);
  if (level === 'none') {
    return {
      allowed: false,
      ownerId,
      level,
      reason: '会员已到期或未开通，全部自动化与平台操作已停止，请续费后恢复。'
    };
  }
  const gate = canUsePlatform(owner, account.platform, now);
  if (gate.allowed) return { allowed: true, ownerId, level, reason: '' };
  return { allowed: false, ownerId, level, required: gate.required, reason: gate.reason };
}

/**
 * 给前端 / 接口用的展示视图。所有派生字段（是否生效、剩余天数、可用平台）
 * 都只在这里计算一次，避免前后端各写一套。
 */
function getMembershipView(user, now = Date.now()) {
  if (!user) {
    return {
      level: 'none', effectiveLevel: 'none', label: LEVEL_LABEL.none,
      active: false, expired: false, permanent: true,
      expiresAt: null, daysLeft: null, platforms: []
    };
  }
  const isAdmin = user.role === 'admin';
  const m = (user.membership && typeof user.membership === 'object') ? user.membership : {};
  const level = isAdmin ? 'svip' : normalizeLevel(m.level);
  const effectiveLevel = getEffectiveLevel(user, now);
  const rawExpires = isAdmin ? null : (m.expiresAt || null);
  const ts = rawExpires ? Date.parse(rawExpires) : null;
  const permanent = !rawExpires;
  // 脏时间按“已过期”展示，与 getEffectiveLevel 的判定口径保持一致。
  const invalidDate = !permanent && !Number.isFinite(ts);
  const expired = invalidDate || (!permanent && level !== 'none' && now >= ts);

  return {
    level,
    effectiveLevel,
    label: LEVEL_LABEL[effectiveLevel],
    active: effectiveLevel !== 'none',
    expired,
    permanent,
    expiresAt: permanent ? null : (invalidDate ? String(rawExpires) : new Date(ts).toISOString()),
    daysLeft: permanent || invalidDate ? null : Math.max(0, Math.ceil((ts - now) / DAY_MS)),
    platforms: allowedPlatforms(user, now)
  };
}

/**
 * 校验并规范化管理员提交的会员变更。
 * body 支持两种写法：
 *   { level, expiresAt: ISO }     —— 直接指定到期时间（空 = 永久）
 *   { level, extendDays: 30 }     —— 从「当前到期时间与现在的较晚者」起算续期
 * @returns {{level:string, expiresAt:?string} | {error:string}}
 */
function normalizeUpdate(body, current = null, now = Date.now()) {
  const rawLevel = String((body && body.level) || '').trim();
  if (!Object.prototype.hasOwnProperty.call(LEVEL_RANK, rawLevel)) {
    return { error: '会员等级只能是 none / vip / svip' };
  }
  if (rawLevel === 'none') return { level: 'none', expiresAt: null };

  const rawExpires = body && body.expiresAt;
  if (rawExpires !== undefined && rawExpires !== null && String(rawExpires).trim() !== '') {
    const ts = Date.parse(String(rawExpires));
    if (!Number.isFinite(ts)) return { error: '到期时间格式不正确' };
    return { level: rawLevel, expiresAt: new Date(ts).toISOString() };
  }

  const days = Number(body && body.extendDays);
  if (body && body.extendDays !== undefined && body.extendDays !== null && Number.isFinite(days) && days > 0) {
    const currentTs = current && current.expiresAt ? Date.parse(current.expiresAt) : NaN;
    // 已过期或没有到期时间时从“现在”起算；未过期时从原到期日顺延，避免续费反而缩短。
    const base = Number.isFinite(currentTs) && currentTs > now ? currentTs : now;
    return { level: rawLevel, expiresAt: new Date(base + Math.floor(days) * DAY_MS).toISOString() };
  }

  // 未提供时间 = 永久有效
  return { level: rawLevel, expiresAt: null };
}

module.exports = {
  LEVEL_RANK,
  LEVEL_LABEL,
  PLATFORM_LABEL,
  PLATFORM_REQUIREMENT,
  ALL_PLATFORMS,
  DAY_MS,
  normalizeLevel,
  requiredLevelFor,
  getEffectiveLevel,
  canUsePlatform,
  allowedPlatforms,
  isAutomationAllowed,
  getAccountGate,
  getMembershipView,
  normalizeUpdate
};
