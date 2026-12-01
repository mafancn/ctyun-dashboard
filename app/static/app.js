// 全局状态
let accounts = [];
let availableRewards = [];
let autoScroll = true;
let eventSource = null;
let currentUser = null;
let currentAuthToken = localStorage.getItem("ctyun_auth_token") || sessionStorage.getItem("ctyun_auth_token") || "";
let allReceivedLogs = [];
// 【2026-09-25 用户要求·第六轮】已渲染日志行的注册表：行身份键 → HTMLElement。
// 为什么必须有它：SSE 在**每次连接/重连**都会重发最近 80 条历史，而旧代码里
// "非 isUpdate 分支"是无条件 appendChild —— 于是每重连一次就把同一批日志再画一遍，
// 用户看到的就是同一件事带着 x3353、x3354、x3355 … 一长串计数铺满屏幕。
let renderedLogLines = new Map();
// 【2026-09-24 用户要求·第三轮】默认显示「全部」，不再默认只显示「任务」分栏
let activeLogFilter = 'all';
let activePlatformFilter = 'all'; // 'all' | 'ctyun' | 'ydpc' | 'ecloud' | 'cloudphone' | 'migu'
// 按平台加载磁盘历史日志：记录已自动加载过的平台，避免每次切换都重复请求。
const logHistoryLoadedPlatforms = new Set();
// 每个平台「加载更早」的磁盘游标（服务端返回 nextBefore，保证低频平台也能继续前翻）
const logHistoryCursors = new Map();
let logHistoryLoading = false;
let logHistoryEntrySeq = 0;
const LOG_HISTORY_PAGE_SIZE = 300;
let activeAccountViewTab = 'all'; // 'all' | 'ctyun' | 'ydpc' | 'ecloud' | 'cloudphone'
let currentAddPlatform = 'ctyun';  // 'ctyun' | 'ydpc' | 'ecloud' | 'cloudphone'
// 移动公众两段式登录：需要短信验证时后端返回 pendingId，这里保存中间态
// （未声明时读取会抛 ReferenceError，故必须显式声明）
let pendingEcloudLogin = null; // { pendingId, branch, mobile, name, user, password, keepaliveInterval }
// 【2026-11-14】登录/注册迁移至独立页面 /login（app/static/login.html + login.js），
// 主控制台不再持有登录弹窗状态。
let cachedPointsDetails = [];
let activeEditingAccId = null;
let currentCaptchaChallenge = null;
// 云手机实时画面查看器状态
let cloudphoneViewerState = {
  accId: null,
  phoneId: '',
  mode: 'view',
  lifecycleMode: 'continuous',
  sessionId: '',
  leaseReady: false,
  lastHeartbeatAt: 0,
  timer: null,
  objectUrl: null,
  dragging: false,
  gesture: null
};
// 云手机协调器模式：hourly(probe) 与账号级 native 都由 CloudphoneProbeCoordinator 调度。
// native 账号没有常驻浏览器，但查看画面仍走同一套 viewer lease。
function isCloudphoneCoordinatorMode(mode) {
  return mode === 'probe' || mode === 'native';
}
// 有头查看（noVNC）：每账号最多一个标签页 + 30 秒心跳续租
let cloudphoneHeadfulState = new Map();       // accId -> { sessionId, tab, timer, expiresAt }
let cloudphoneLastPhoneByAccount = new Map(); // accId -> phoneId
let miguViewerState = {
  accId: null,
  timer: null,
  inFlight: false,
  objectUrl: null,
  dragging: false,
  gesture: null
};
let miguLoginState = {
  accId: null,
  tab: 'qr',
  qrTimer: null,
  statusTimer: null,
  smsTimer: null,
  qrSeq: 0,
  success: false
};
let miguAddLoginState = {
  accId: null,
  tab: 'qr',
  qrTimer: null,
  statusTimer: null,
  smsTimer: null,
  qrSeq: 0,
  success: false
};
// 移动云手机面板内短信登录（与咪咕云电脑一致，不跳转浏览器）
let cloudphoneAddLoginState = {
  accId: null,
  statusTimer: null,
  smsTimer: null,
  closeFallbackTimer: null,
  submitting: false,
  lastSubmittedCode: '',
  success: false
};
let qrPollingTimer = null;
let currentQrCodeId = '';
let smsCountdown = 0;
let currentPowerDesktopId = '';
let currentPowerAccountDesktops = [];

// 请求包装：自动携带 token
async function authFetch(url, options = {}) {
  options.headers = options.headers || {};
  if (currentAuthToken) {
    options.headers["Authorization"] = `Bearer ${currentAuthToken}`;
  }
  return fetch(url, options);
}

// 把配额保存失败的 HTTP 状态/服务端错误原样带回，避免只提示笼统的“失败”。
async function describeApiFailure(res, fallback) {
  if (res.status === 401) return "登录已失效，请重新登录后再操作";
  if (res.status === 403) return "权限不足：仅超级管理员可操作";
  let message = "";
  try {
    const data = await res.json();
    if (data && data.error) message = String(data.error);
  } catch (e) { /* 非 JSON 响应时只显示状态码 */ }
  return message ? `${fallback}：${message}` : `${fallback}（HTTP ${res.status}）`;
}

document.addEventListener("DOMContentLoaded", () => {
  allReceivedLogs = [];
  renderedLogLines.clear();
  const logBox = document.getElementById("log-content");
  if (logBox) logBox.innerHTML = "";
  // 先按 URL 切到对应视图，避免直接访问 /settings、/users 时先闪一下控制台首页；
  // 登录态确认后由 syncPageAfterAuth() 做管理员权限校正并按需加载数据。
  showPage(currentPageFromPath(), { load: false });
  checkCurrentUser().then(syncPageAfterAuth);
  window.addEventListener("popstate", () => syncPageAfterAuth());
  // 手机端抽屉：点击导航后自动收起；Esc 关闭；恢复桌面宽度时复位。
  document.querySelectorAll(".side-nav button").forEach((btn) => {
    btn.addEventListener("click", closeMobileNav);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeMobileNav();
  });
  window.addEventListener("resize", () => {
    if (window.innerWidth > 860) closeMobileNav();
  });
  loadSiteStats();
  loadStatus();
  loadAccounts();
  // 5 秒自动轮询一次官方真实任务进度与保活心跳（仅控制台首页需要）
  // 每 12 个周期（约 1 分钟）顺带刷新一次会员状态，避免管理员调整等级后横幅直到刷新页面才变化。
  let membershipPollTick = 0;
  setInterval(() => {
    const page = currentPageFromPath();
    if (!["dashboard", "accounts", "logs"].includes(page)) return;
    loadAccounts(true);
    if (page !== "logs") loadStatus();
    if (++membershipPollTick % 12 === 0) refreshMembershipView();
  }, 5000);

  // 窗口重获焦点时（例如关闭云电脑弹窗回到控制台主页），立即秒级同步最新开关与机器状态
  window.addEventListener("focus", () => {
    if (!["dashboard", "accounts"].includes(currentPageFromPath())) return;
    loadAccounts(true);
    loadStatus();
  });

  // 点击云手机画面弹窗的遮罩层时停止轮询并关闭
  const cpViewerModal = document.getElementById('cloudphone-viewer-modal');
  if (cpViewerModal) {
    cpViewerModal.addEventListener('click', (event) => {
      if (event.target === cpViewerModal) closeCloudphoneViewer();
    });
  }

  // 监听登录弹窗中的回车键，按回车直接提交登录！
  const authInputs = [document.getElementById("auth-username"), document.getElementById("auth-password")];
  authInputs.forEach(el => {
    if (el) {
      el.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          submitAuth();
        }
      });
    }
  });
});

// 头像下拉菜单控制
function toggleUserMenu() {
  const menu = document.getElementById("user-dropdown-menu");
  if (menu) menu.classList.toggle("hidden");
  hideSettingsMenu();
}

function hideUserMenu() {
  const menu = document.getElementById("user-dropdown-menu");
  if (menu) menu.classList.add("hidden");
}

// 系统设置下拉菜单控制
function toggleSettingsMenu() {
  const menu = document.getElementById("settings-dropdown-menu");
  if (menu) menu.classList.toggle("hidden");
  hideUserMenu();
}

function hideSettingsMenu() {
  const menu = document.getElementById("settings-dropdown-menu");
  if (menu) menu.classList.add("hidden");
}

// 点击页面其他区域自动收起所有下拉菜单
document.addEventListener("click", (e) => {
  const userContainer = document.getElementById("user-dropdown-container");
  if (userContainer && !userContainer.contains(e.target)) {
    hideUserMenu();
  }
  const settingsContainer = document.getElementById("settings-dropdown-container");
  if (settingsContainer && !settingsContainer.contains(e.target)) {
    hideSettingsMenu();
  }
});

// 每账号独立 noVNC 链接：token 用于 websockify 路由到该账号自己的 Xvfb 显示
function buildVncUrl(acc) {
  if (!acc) return '';
  const tokenQuery = acc.vncToken && !/[?&]token=/.test(String(acc.vncUrl || ''))
    ? `${String(acc.vncUrl || '').includes('?') ? '&' : '?'}token=${encodeURIComponent(acc.vncToken)}`
    : '';
  if (typeof acc.vncUrl === 'string' && acc.vncUrl) return acc.vncUrl + tokenQuery;
  const vncPort = Number(acc.vncPort) || 0;
  if (!vncPort) return '';
  // noVNC 必须走 6080 的 HTTP 端口：该端口没有 TLS，https://...:6080 无法握手；
  // 经 nginx 的 HTTPS /vnc/ 反代则会在数秒后断开 WebSocket（线上实测），故不使用。
  return `http://${location.hostname}:${vncPort}/vnc.html?autoconnect=1&resize=scale`
    + (acc.vncToken ? `&token=${encodeURIComponent(acc.vncToken)}` : '');
}

// 手机端侧边栏：≤860px 时变为抽屉，由顶部 ☰ 打开；桌面端不生效。
function openMobileNav() {
  document.body.classList.add("mobile-nav-open");
  const btn = document.getElementById("mobile-nav-toggle");
  if (btn) btn.setAttribute("aria-expanded", "true");
}

function closeMobileNav() {
  document.body.classList.remove("mobile-nav-open");
  const btn = document.getElementById("mobile-nav-toggle");
  if (btn) btn.setAttribute("aria-expanded", "false");
}

function toggleMobileNav() {
  if (document.body.classList.contains("mobile-nav-open")) closeMobileNav();
  else openMobileNav();
}

// 桌面端侧边栏收起/展开（状态持久化；手机抽屉不受影响）。
function toggleSidebarCollapse() {
  const root = document.documentElement;
  const collapsed = root.classList.toggle("sidebar-collapsed");
  try {
    localStorage.setItem("sidebar-collapsed-v1", collapsed ? "1" : "0");
  } catch (e) { /* 隐私模式等存储不可用时仅本次生效 */ }
}

// 左下角版本号：外观始终是灰色框；仅登录后可查看版本说明，游客不可打开。
function syncSideVersionAccess(isAuthed) {
  const el = document.getElementById("side-version");
  if (!el) return;
  const enabled = !!isAuthed;
  el.classList.toggle("is-clickable", enabled);
  el.title = enabled ? "点击查看版本更新说明" : "登录后可查看版本说明";
  el.onclick = enabled ? openReleaseNotesModal : null;
}

// 检查当前登录用户身份
async function checkCurrentUser() {
  const authBtn = document.getElementById("btn-auth-action");
  const logPanel = document.getElementById("main-log-panel");
  const loggedActionsGroup = document.getElementById("logged-actions-group");
  const statsGrid = document.getElementById("main-stats-grid");
  const sectionHeader = document.getElementById("main-section-header");
  const headerAvatar = document.getElementById("header-avatar");
  const dropdownUsername = document.getElementById("dropdown-username");
  const menuAdminUsers = document.getElementById("menu-admin-users");

  // 如果本地有持久化凭据，提前恢复界面，消除刷新时 1~2 秒由于异步网络导致的“白屏返回登录界面”闪烁等待！
  if (currentAuthToken) {
    if (authBtn) authBtn.classList.add("hidden");
    if (loggedActionsGroup) loggedActionsGroup.classList.remove("hidden");
    if (statsGrid) statsGrid.classList.remove("hidden");
    if (sectionHeader) sectionHeader.classList.remove("hidden");
    if (logPanel) logPanel.classList.remove("hidden");
  }

  try {
    const res = await authFetch("/api/auth/me");
    const data = await res.json();

    // 动态同步主标题与副标题名称
    if (data.systemTitle) {
      const titleEl = document.getElementById("main-system-title");
      if (titleEl) titleEl.innerText = data.systemTitle;
      syncDocumentTitle();
    }
    if (data.systemSubtitle) {
      const subtitleEl = document.querySelector(".title-group p");
      if (subtitleEl) subtitleEl.innerText = data.systemSubtitle;
    }

    if (data.isLoggedIn && data.user) {
      currentUser = data.user;
      applyMembershipUI(currentUser);
      const isAdmin = currentUser.role === "admin";
      document.body.classList.toggle("is-admin", isAdmin);
      document.body.classList.add("is-authed");
      
      // 更新头像首字母/个性化头像和下拉菜单用户名
      const avatarText = currentUser.avatar || (currentUser.username || "A")[0].toUpperCase();
      if (headerAvatar) headerAvatar.innerText = avatarText;
      if (dropdownUsername) dropdownUsername.innerText = `${currentUser.username} (${isAdmin ? '管理员' : '普通用户'})`;
      if (menuAdminUsers) menuAdminUsers.classList.toggle("hidden", !isAdmin);

      const menuChangePwd = document.getElementById("menu-change-pwd");
      if (menuChangePwd) {
        menuChangePwd.innerText = isAdmin ? "🔒 修改密码/用户名" : "🔒 修改密码";
      }

      const settingsDropdown = document.getElementById("settings-dropdown-container");
      if (settingsDropdown) settingsDropdown.classList.toggle("hidden", !isAdmin);

      // 未登录按钮隐藏，已登录整组展开
      if (authBtn) authBtn.classList.add("hidden");
      if (loggedActionsGroup) loggedActionsGroup.classList.remove("hidden");
      if (statsGrid) statsGrid.classList.remove("hidden");
      if (sectionHeader) sectionHeader.classList.remove("hidden");
      if (logPanel) logPanel.classList.remove("hidden");

      // 登录状态：显示可点击的蓝色超链接版本号
      const versionBadge = document.getElementById("footer-version-badge");
      if (versionBadge) {
        versionBadge.style.color = "var(--accent)";
        versionBadge.style.cursor = "pointer";
        versionBadge.style.textDecoration = "underline";
        versionBadge.title = "点击查看版本更新说明";
        versionBadge.onclick = openReleaseNotesModal;
      }
      syncSideVersionAccess(true);

      initLogStream();
    } else {
      // 【2026-11-14】主页保持默认可浏览：访客停留在本页，仅隐藏业务区；
      // 点击「🔑 立即登录 / ✨ 免费注册新用户」时才跳转独立登录页 /login。
      currentUser = null;
      applyMembershipUI(null);
      document.body.classList.remove("is-admin");
      document.body.classList.remove("is-authed");
      if (authBtn) {
        authBtn.classList.remove("hidden");
        authBtn.innerText = "🔑 立即登录";
        authBtn.onclick = () => { location.href = "/login"; };
      }

      // 未登录时隐藏所有业务区、控制台与已登录菜单
      if (loggedActionsGroup) loggedActionsGroup.classList.add("hidden");
      if (statsGrid) statsGrid.classList.add("hidden");
      if (sectionHeader) sectionHeader.classList.add("hidden");
      if (logPanel) logPanel.classList.add("hidden");

      // 未登录状态：纯灰白普通文本，无下划线，不可点击
      const versionBadge = document.getElementById("footer-version-badge");
      if (versionBadge) {
        versionBadge.style.color = "var(--text-muted)";
        versionBadge.style.cursor = "default";
        versionBadge.style.textDecoration = "none";
        versionBadge.title = "";
        versionBadge.onclick = null;
      }
      syncSideVersionAccess(false);
    }
  } catch (e) {
    if (!currentAuthToken) {
      if (authBtn) authBtn.classList.remove("hidden");
      if (loggedActionsGroup) loggedActionsGroup.classList.add("hidden");
      if (statsGrid) statsGrid.classList.add("hidden");
      if (sectionHeader) sectionHeader.classList.add("hidden");
      if (logPanel) logPanel.classList.add("hidden");
      syncSideVersionAccess(false);
    }
  }
}

// ============================================================================
// 会员等级展示（VIP / SVIP / 已过期）
// 前端只做展示与置灰，真正的准入判定一律以服务端 403 为准。
// ============================================================================
const MEMBERSHIP_PLATFORM_LABELS = {
  ctyun: '天翼云电脑', ydpc: '移动爱家', ecloud: '移动公众',
  cloudphone: '移动云手机', migu: '咪咕云电脑', teleagent: 'TeleAgent 云电脑'
};

function formatBeijingDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  try {
    const s = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false
    }).format(d);
    return s; // 2026-11-30 23:59
  } catch (e) {
    return iso;
  }
}

/** ISO -> datetime-local 输入框值（北京时间） */
function isoToBeijingInput(iso) {
  const s = formatBeijingDateTime(iso);
  return s ? s.replace(' ', 'T') : '';
}

/** datetime-local（按北京时间解释）-> ISO */
function beijingInputToIso(value) {
  if (!value) return null;
  const normalized = value.length === 16 ? `${value}:00` : value;
  const ts = Date.parse(`${normalized}+08:00`);
  return Number.isFinite(ts) ? new Date(ts).toISOString() : null;
}

function getMembershipPlatforms() {
  if (!currentUser || !currentUser.membership) return Object.keys(MEMBERSHIP_PLATFORM_LABELS);
  return Array.isArray(currentUser.membership.platforms) ? currentUser.membership.platforms : [];
}

function membershipStatusText(m) {
  if (!m) return '';
  if (m.permanent) return '永久有效';
  if (!m.active) return m.expired ? '已过期' : '未开通';
  return `剩 ${m.daysLeft} 天`;
}

function applyMembershipUI(user) {
  const banner = document.getElementById('membership-banner');
  const badge = document.getElementById('membership-badge');

  if (!user || !user.membership) {
    if (banner) banner.classList.add('hidden');
    if (badge) badge.classList.add('hidden');
    return;
  }

  const m = user.membership;
  const isAdmin = user.role === 'admin';
  let badgeText;
  if (isAdmin) badgeText = 'SVIP · 管理员（永久）';
  else if (!m.active) badgeText = m.expired ? '会员已过期' : '未开通会员';
  else badgeText = `${m.label} · ${m.permanent ? '永久有效' : `${formatBeijingDateTime(m.expiresAt)} 到期`}`;

  if (badge) {
    badge.innerText = badgeText;
    badge.className = `membership-badge ${m.active ? 'badge-active' : 'badge-expired'}`;
  }

  if (!banner) return;
  if (isAdmin) {
    banner.classList.add('hidden');
  } else if (!m.active) {
    banner.className = 'membership-banner banner-danger';
    banner.innerHTML = '<b>账号未获得正式授权</b>：全部自动化（保活 / 挂机 / 签到 / AI / 兑换 / 自动开机）已停止，账号转为只读。请联系管理员授权后恢复。';
  } else if (!m.permanent && typeof m.daysLeft === 'number' && m.daysLeft <= 7) {
    banner.className = 'membership-banner banner-warning';
    banner.innerHTML = `<b>会员即将到期</b>：还剩 ${m.daysLeft} 天（${formatBeijingDateTime(m.expiresAt)}），到期后将停止全部自动化，请及时续费。`;
  } else {
    banner.classList.add('hidden');
  }

  refreshAddPlatformTabs();
  try {
    if (currentPageFromPath() === "profile") renderPersonalCenterProfile();
  } catch (e) { /* 个人中心页面尚未加载时忽略 */ }
}

/**
 * 轻量刷新会员状态：只更新当前用户的 membership 视图并重绘横幅 / 徽章。
 * 不走 checkCurrentUser()，避免重复初始化日志流等副作用。
 */
async function refreshMembershipView() {
  if (!currentAuthToken || !currentUser) return;
  try {
    const res = await authFetch('/api/auth/me');
    if (!res.ok) return;
    const data = await res.json();
    if (data && data.isLoggedIn && data.user && data.user.membership) {
      currentUser.membership = data.user.membership;
      applyMembershipUI(currentUser);
    }
  } catch (e) { /* 网络波动不影响主界面；下一轮再试 */ }
}

/** 添加账号弹窗的平台 Tab：当前等级不可用的平台锁定。 */
function refreshAddPlatformTabs() {
  const allowed = new Set(getMembershipPlatforms());
  const map = { ctyun: 'platform-tab-ctyun', ydpc: 'platform-tab-ydpc', ecloud: 'platform-tab-ecloud', cloudphone: 'platform-tab-cloudphone', migu: 'platform-tab-migu', teleagent: 'platform-tab-teleagent' };
  for (const [pf, id] of Object.entries(map)) {
    const btn = document.getElementById(id);
    if (!btn) continue;
    if (!btn.dataset.baseLabel) btn.dataset.baseLabel = btn.textContent.replace(/^🔒\s*/, '').trim();
    const ok = allowed.has(pf);
    btn.disabled = !ok;
    btn.style.opacity = ok ? '' : '0.5';
    btn.title = ok ? '' : '当前会员等级不可用，请升级后再添加';
    btn.textContent = ok ? btn.dataset.baseLabel : `🔒 ${btn.dataset.baseLabel}`;
  }
}

// Toast 提示 (带自动容错与自愈容器)
function showToast(message, type = "info") {
  let container = document.getElementById("toast-container");
  if (!container) {
    container = document.createElement("div");
    container.id = "toast-container";
    container.className = "toast-container";
    document.body.appendChild(container);
  }
  const toast = document.createElement("div");
  toast.className = `toast toast-${type}`;
  toast.style.whiteSpace = "pre-line"; // 支持换行多排显示
  toast.innerText = message;
  container.appendChild(toast);
  setTimeout(() => {
    toast.remove();
  }, 4500);
}

// 模态框辅助
function openModal(id) {
  document.getElementById(id).classList.remove("hidden");
}

function closeModal(id) {
  const el = document.getElementById(id);
  if (el) el.classList.add("hidden");
  // 关闭添加/重新登录弹窗后停止云手机登录状态轮询，避免后台空转。
  if (id === 'account-modal' && cloudphoneAddLoginState.statusTimer) {
    clearTimeout(cloudphoneAddLoginState.statusTimer);
    cloudphoneAddLoginState.statusTimer = null;
  }
}

// ============================================================================
// 独立页面路由：控制台首页 / 全局系统与平台调度 (/settings) / 用户与配额 (/users)
// 复用同一份 index.html，直接访问与刷新均可；管理员页面在前端做权限校正。
// ============================================================================
const PAGE_PATHS = { dashboard: "/", accounts: "/accounts", logs: "/logs", settings: "/settings", users: "/users", profile: "/profile" };
const PAGE_VIEW_IDS = { dashboard: "page-dashboard", accounts: "page-accounts", logs: "page-logs", settings: "page-settings", users: "page-users", profile: "page-profile" };
const ADMIN_PAGES = new Set(["settings", "users"]);
const AUTH_PAGES = new Set(["accounts", "logs", "profile"]);

function currentPageFromPath() {
  const path = location.pathname.replace(/\/+$/, "") || "/";
  if (path === "/accounts") return "accounts";
  if (path === "/logs") return "logs";
  if (path === "/settings") return "settings";
  if (path === "/users") return "users";
  if (path === "/profile") return "profile";
  return "dashboard";
}

function isCurrentUserAdmin() {
  return !!currentUser && currentUser.role === "admin";
}

// 标签页标题必须跟随当前页面：登录态刷新、配额保存等路径都会重新设置标题。
function syncDocumentTitle(page = currentPageFromPath()) {
  const systemTitle = (document.getElementById("main-system-title")?.innerText || "").trim() || "多账号保活控制台";
  if (page === "accounts") document.title = `账号管理 - ${systemTitle}`;
  else if (page === "logs") document.title = `运行日志 - ${systemTitle}`;
  else if (page === "settings") document.title = `全局系统与平台调度 - ${systemTitle}`;
  else if (page === "users") document.title = `平台用户与配额管理 - ${systemTitle}`;
  else if (page === "profile") document.title = `个人中心 - ${systemTitle}`;
  else document.title = `${systemTitle} - 多账号保活控制台`;
}

let lastShownPage = null;

// 切换页面视图。load=false 仅切视图（启动阶段权限尚未确认时使用）。
// 管理员页面在登录态确认前只隐藏、不展示，避免刷新时闪出管理页外壳。
function showPage(page, options = {}) {
  if (!PAGE_PATHS[page]) page = "dashboard";
  const load = options.load !== false;
  const canReveal = (!ADMIN_PAGES.has(page) || isCurrentUserAdmin())
    && (!AUTH_PAGES.has(page) || !!currentUser);
  const returningToDashboard = page === "dashboard" && lastShownPage && lastShownPage !== "dashboard";

  Object.keys(PAGE_VIEW_IDS).forEach(key => {
    const el = document.getElementById(PAGE_VIEW_IDS[key]);
    if (el) el.classList.toggle("hidden", !canReveal || key !== page);
  });
  syncDocumentTitle(page);
  try { if (typeof window.syncSidebarPage === "function") window.syncSidebarPage(page); } catch (e) { /* 侧边导航非必需 */ }
  if (canReveal) lastShownPage = page;

  if (!canReveal) return;
  if (page === "dashboard") {
    // 隐藏期间数据可能已过期：回到控制台时立即刷新一次，并恢复日志自动滚动位置。
    if (returningToDashboard && load && currentUser) {
      loadAccounts(true);
      loadStatus();
    }
    renderOverviewDashboard();
    requestAnimationFrame(() => {
      const logBox = document.getElementById("log-content");
      if (autoScroll && logBox) logBox.scrollTop = logBox.scrollHeight;
    });
    return;
  }
  if (page === "profile") { renderPersonalCenterProfile(); loadProfileSettings(); return; }
  if (page === "accounts") { if (load) loadAccounts(true); return; }
  if (page === "logs") {
    requestAnimationFrame(() => {
      const logBox = document.getElementById("log-content");
      if (logBox) logBox.scrollTop = logBox.scrollHeight;
    });
    return;
  }
  if (!load || !isCurrentUserAdmin()) return;
  if (page === "settings") loadSettingsForm();
  else if (page === "users") loadAdminUsers();
}

// 登录态确认后调用：管理员页越权访问统一回退到控制台首页。
function syncPageAfterAuth() {
  const page = currentPageFromPath();
  if (AUTH_PAGES.has(page) && !currentUser) {
    if (location.pathname !== "/") history.replaceState({ page: "dashboard" }, "", "/");
    showPage("dashboard", { load: false });
    return;
  }
  if (ADMIN_PAGES.has(page) && !isCurrentUserAdmin()) {
    showToast(currentUser ? "权限不足：仅超级管理员可访问该页面" : "请先登录后再访问该页面", "error");
    if (location.pathname !== "/") history.replaceState({ page: "dashboard" }, "", "/");
    showPage("dashboard", { load: false });
    return;
  }
  showPage(page);
}

// 页面内导航（系统管理下拉菜单、返回控制台、浏览器前进/后退）
function navigateToPage(page, options = {}) {
  if (!PAGE_PATHS[page]) page = "dashboard";
  if (AUTH_PAGES.has(page) && !currentUser) {
    showToast("请先登录后再访问该页面", "warning");
    page = "dashboard";
  }
  if (ADMIN_PAGES.has(page) && !isCurrentUserAdmin()) {
    showToast("权限不足：仅超级管理员可访问该页面", "error");
    page = "dashboard";
  }
  const url = PAGE_PATHS[page];
  const currentPath = location.pathname.replace(/\/+$/, "") || "/";
  if (currentPath !== url) {
    const method = options.replace ? "replaceState" : "pushState";
    history[method]({ page }, "", url);
  }
  hideSettingsMenu();
  hideUserMenu();
  showPage(page);
  window.scrollTo({ top: 0, behavior: "smooth" });
}

// 0. 站点访问统计（页脚：今日活跃 / 今日更新 / 累计访问 / 今日访问 / 访客 IP）
// frp 隧道不转发真实客户端 IP，因此“您的 IP”由浏览器侧查询（多服务商兜底），
// 其余计数仍由服务端 /api/site-stats 计算。
function isPrivateIpText(ip) {
  const v = String(ip || '').trim();
  if (!v) return true;
  return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.0\.0\.0|::1|unknown|—)/i.test(v)
    || /^fe80:|^fc|^fd/i.test(v);
}

async function fetchIpWithTimeout(url, pick, timeoutMs = 2000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { cache: "no-store", signal: controller.signal });
    if (!res.ok) return "";
    const text = (await res.text()).trim();
    if (!text) return "";
    let data = text;
    if (text.startsWith("{") || text.startsWith("[")) {
      try { data = JSON.parse(text); } catch (e) { data = text; }
    }
    return String(pick ? pick(data) : data).trim();
  } catch (e) {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

async function resolveVisitorIp() {
  // 手机流量通常同时具备 IPv4/IPv6。优先显示 IPv4，避免用户看到一长串 IPv6 误以为 IP 不对；
  // 只有网络确实拿不到公网 IPv4 时，才回退展示完整 IPv6。
  const ipv4Providers = [
    ["https://ipv4.icanhazip.com", (d) => d],
    ["https://api-ipv4.ip.sb/ip", (d) => d]
  ];
  for (const [url, pick] of ipv4Providers) {
    const ip = await fetchIpWithTimeout(url, pick, 1600);
    if (ip && !ip.includes(":") && !isPrivateIpText(ip)) return ip;
  }
  const fallbackProviders = [
    ["https://myip.ipip.net/json", (d) => d && d.data && d.data.ip],
    ["https://api.ip.sb/geoip", (d) => d && d.ip],
    ["https://ipapi.co/json/", (d) => d && d.ip],
    ["https://api6.ipify.org?format=json", (d) => d && d.ip]
  ];
  for (const [url, pick] of fallbackProviders) {
    const ip = await fetchIpWithTimeout(url, pick, 2200);
    if (ip && !isPrivateIpText(ip)) return ip;
  }
  return "";
}

async function loadSiteStats() {
  const setText = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  try {
    const res = await fetch("/api/site-stats", { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    const fmt = (n) => Number(n || 0).toLocaleString("zh-CN");
    // 数字保持纯文本，避免前端再次格式化导致千分位不一致
    setText("site-stat-active", fmt(data.todayActive));
    setText("site-stat-updates", fmt(data.todayUpdates));
    setText("site-stat-total", fmt(data.totalVisits));
    setText("site-stat-today", fmt(data.todayVisits));
    const ovUpdates = document.getElementById("ov-updates");
    if (ovUpdates) ovUpdates.textContent = `${fmt(data.todayUpdates)} 次代码变更`;
    // 先显示服务端值（若为内网地址则留空），再异步替换为浏览器侧真实公网 IP。
    // IPv6 允许换行完整显示，不能再用单行省略号截断。
    const setIpText = (value) => {
      const el = document.getElementById("site-stat-ip");
      if (!el) return;
      const ip = String(value || "—");
      el.textContent = ip;
      const row = el.closest(".side-stats-ip");
      if (row) row.classList.toggle("ipv6", ip.includes(":"));
    };
    setIpText(isPrivateIpText(data.ip) ? "—" : data.ip);
    resolveVisitorIp().then((ip) => {
      if (ip) setIpText(ip);
    });
  } catch (e) {
    // 统计接口失败不影响控制台任何功能
  }
}

// 运行时长：服务器累计运行时间，跨重启、代码更新持续累加，不清零。
function formatServiceUptime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days}天${hours}小时`;
  if (hours > 0) return `${hours}小时${minutes}分`;
  if (minutes > 0) return `${minutes}分钟`;
  return `${total}秒`;
}

// 1. 加载系统统计
async function loadStatus() {
  try {
    const res = await authFetch("/api/status");
    const data = await res.json();
    document.getElementById("stat-total").innerText = data.accountsTotal || 0;
    document.getElementById("stat-online").innerText = data.onlineKeepAlive || 0;
    document.getElementById("stat-signed").innerText = data.signedToday || 0;
    document.getElementById("stat-points").innerText = data.totalEarnedPoints || 0;
    const uptimeEl = document.getElementById("side-uptime");
    if (uptimeEl && Number.isFinite(Number(data.uptimeSeconds))) {
      uptimeEl.textContent = formatServiceUptime(data.uptimeSeconds);
      uptimeEl.title = "服务器累计运行时长，重启、更新后继续累加，不会清零";
    }
    cachedPointsDetails = data.pointsDetails || [];
    const ovUptime = document.getElementById("ov-uptime");
    if (ovUptime && Number.isFinite(Number(data.uptimeSeconds))) {
      ovUptime.textContent = formatServiceUptime(data.uptimeSeconds);
    }
  } catch (e) {
    console.error("加载状态异常:", e);
  }
}

// 打开每日已获得积分详细明细模态框 (展示各任务具体达成时间节点)
function openPointsDetailModal() {
  const sumEl = document.getElementById("modal-points-sum");
  const listEl = document.getElementById("points-detail-list");
  const totalEarned = document.getElementById("stat-points").innerText || "0";
  sumEl.innerText = totalEarned;
  listEl.innerHTML = "";

  if (!cachedPointsDetails || cachedPointsDetails.length === 0) {
    listEl.innerHTML = `<div style="text-align:center; padding:24px; color:var(--text-muted); font-size:13px;">暂无云电脑今日积分明细</div>`;
    openModal("points-detail-modal");
    return;
  }

  cachedPointsDetails.forEach(acc => {
    const item = document.createElement("div");
    item.style.cssText = "background:var(--bg-surface); border:1px solid var(--border); border-radius:var(--radius); padding:16px; box-shadow:var(--shadow-sm);";

    let taskRows = (acc.tasks || []).map(t => {
      const isDone = t.completed || t.points > 0;
      return `
        <div style="display:flex; justify-content:space-between; align-items:center; font-size:12.5px; padding:8px 0; border-bottom:1px dashed var(--border);">
          <div style="display:flex; align-items:center; gap:8px;">
            <span style="font-size:14px;">${isDone ? '✅' : '⏳'}</span>
            <span style="font-weight:600; color:var(--text-main);">${escapeHtml(t.name)}</span>
            <span style="font-size:11px; font-weight:700; color:${isDone ? 'var(--success)' : 'var(--text-muted)'}; background:${isDone ? '#f0fdf4' : 'var(--bg-muted)'}; padding:2px 8px; border-radius:9999px; border:1px solid ${isDone ? '#bbf7d0' : 'var(--border)'};">
              ${isDone ? `+${t.points} 积分` : `进行中 (${t.progress || '0/1'})`}
            </span>
          </div>
          <div style="display:flex; align-items:center; gap:6px; font-size:12px;">
            <span style="color:var(--text-muted);">达成时间节点:</span>
            <span style="font-family:monospace; font-weight:600; color:${isDone ? 'var(--accent)' : 'var(--text-muted)'}; background:${isDone ? '#eff6ff' : 'var(--bg-muted)'}; padding:2px 8px; border-radius:4px; border:1px solid ${isDone ? '#dbeafe' : 'var(--bg-muted)'};">
              ${isDone ? `🕒 ${escapeHtml(t.completedAt || '今日已达成')}` : '等待今日达成'}
            </span>
          </div>
        </div>
      `;
    }).join("");

    item.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; padding-bottom:8px; border-bottom:1px solid var(--border);">
        <span style="font-size:14px; font-weight:700; color:var(--text-main);">🖥️ ${escapeHtml(acc.accountName)}</span>
        <span style="font-size:13px; color:var(--success); font-weight:700;">今日获得: +${acc.todayPoints}分 (总积分: ${acc.totalPoints})</span>
      </div>
      <div style="display:flex; flex-direction:column; gap:2px;">
        ${taskRows}
      </div>
    `;
    listEl.appendChild(item);
  });

  openModal("points-detail-modal");
}

// 2. 加载多账号列表
async function loadAccounts(isSilent = false) {
  try {
    const res = await authFetch("/api/accounts");
    accounts = await res.json();
    renderAccounts();
    renderOverviewDashboard();
    if (!isSilent) loadStatus();
  } catch (e) {
    if (!isSilent) showToast("加载账号列表失败: " + e.message, "error");
  }
}

// ====================================================
// 总览页：平台健康、异常待办、任务进度、快捷状态、重要动态
// ====================================================
const OVERVIEW_PLATFORM_META = [
  { key: "ctyun", label: "天翼云电脑", icon: "☁️" },
  { key: "ydpc", label: "移动爱家", icon: "🏠" },
  { key: "ecloud", label: "移动公众", icon: "📡" },
  { key: "cloudphone", label: "移动云手机", icon: "📱" },
  { key: "migu", label: "咪咕云电脑", icon: "🎮" },
  { key: "teleagent", label: "TeleAgent 云电脑", icon: "🤖" }
];
let overviewActivityTimer = null;

function overviewTodayString() {
  return new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
}

function overviewAuthorized(acc) {
  return !(acc && acc.access && acc.access.allowed === false);
}

function overviewPhones(acc) {
  if (!acc) return [];
  if (Array.isArray(acc.phones)) return acc.phones;
  if (Array.isArray(acc.liveMetrics?.phones)) return acc.liveMetrics.phones;
  return [];
}

function overviewAccountOnline(acc) {
  if (!acc || acc.enabled === false || !overviewAuthorized(acc)) return false;
  const m = acc.liveMetrics || {};
  if (acc.platform === "cloudphone") {
    if (acc.probe?.blocked === "session_expired" || acc.probe?.requiresRelogin === true) return false;
    const now = Date.now();
    return overviewPhones(acc).some(p => {
      const pr = p && p.probe ? p.probe : null;
      if (!pr || pr.lastOk !== true || pr.streamStuck === true || pr.updating === true) return false;
      const at = Math.max(Number(pr.lastProbeAt) || 0, Number(pr.lastNativeReadyAt) || 0, Number(pr.lastViewerOkAt) || 0);
      return at > 0 && now - at <= 2 * 60 * 60 * 1000;
    }) || m.sessionState === "websocket_active";
  }
  if (acc.platform === "migu") {
    const state = m.state || acc.state;
    return m.connected === true || acc.connected === true
      || state === "active" || state === "viewer_active";
  }
  if (acc.platform === "ydpc") {
    // 只认客户端当前 metrics.status；不得回退到可能停留在几天前的 stats.keepAliveStatus，
    // 否则会出现“最后成功是 11-21，却仍显示在线”的假在线。
    return m.status === "online";
  }
  if (acc.platform === "ecloud") {
    const desktops = Array.isArray(acc.desktops) ? acc.desktops : (Array.isArray(m.desktops) ? m.desktops : []);
    return desktops.some(d => d && (d.keepAliveView?.running || d.keepAliveView?.powerState === "on"))
      || acc.stats?.keepAliveStatus === "online" || m.status === "online";
  }
  return acc.stats?.keepAliveStatus === "online" || m.status === "online";
}

function overviewLoginIssue(acc) {
  if (!acc) return false;
  if (acc.sessionExpired === true) return true;
  const state = acc.liveMetrics?.sessionState || acc.sessionState;
  if (state === "login_required" || state === "error") return true;
  if (acc.probe?.blocked === "session_expired" || acc.probe?.requiresRelogin === true) return true;
  if (acc.platform === "ydpc" && acc.stats?.ydpcAuthFatal === true && Number(acc.stats?.ydpcAuthBlockedUntil) > Date.now()) return true;
  return false;
}

function overviewCloudphoneStuck(acc) {
  if (!acc || acc.platform !== "cloudphone") return false;
  if (Number(acc.probe?.stuckCount || 0) > 0) return true;
  return overviewPhones(acc).some(p => p && (p.probe?.streamStuck === true || p.probe?.updating === true));
}

function overviewPlatformBreakdown(list, predicate) {
  const counts = new Map();
  for (const acc of Array.isArray(list) ? list : []) {
    if (!predicate(acc)) continue;
    counts.set(acc.platform, (counts.get(acc.platform) || 0) + 1);
  }
  return OVERVIEW_PLATFORM_META
    .filter(meta => counts.has(meta.key))
    .map(meta => `${meta.label} ${counts.get(meta.key)} 台`)
    .join(" · ");
}

function renderOverviewPlatforms() {
  const box = document.getElementById("ov-platform-list");
  if (!box) return;
  const list = Array.isArray(accounts) ? accounts.filter(acc => acc && acc.platform) : [];
  box.innerHTML = OVERVIEW_PLATFORM_META.map(meta => {
    const platformAccounts = list.filter(acc => acc.platform === meta.key);
    const total = platformAccounts.length;
    const authorized = platformAccounts.filter(overviewAuthorized);
    const online = platformAccounts.filter(overviewAccountOnline).length;
    const login = platformAccounts.filter(overviewLoginIssue).length;
    const stuck = platformAccounts.filter(overviewCloudphoneStuck).length;
    const unauthorized = platformAccounts.length - authorized.length;
    const offline = Math.max(0, authorized.filter(acc => !overviewAccountOnline(acc)).length);
    const abnormal = Math.max(0, total - online);
    const rate = total > 0 ? Math.round((online / total) * 1000) / 10 : 0;
    const barClass = meta.key === "cloudphone" ? "warn" : (meta.key === "migu" ? "violet" : "");
    const pills = [];
    if (online > 0) pills.push(`<span class="ov-pill ok">${online} 正常</span>`);
    if (login > 0) pills.push(`<span class="ov-pill bad">${login} 登录失效</span>`);
    if (stuck > 0) pills.push(`<span class="ov-pill bad">${stuck} 画面卡死</span>`);
    if (offline > 0) pills.push(`<span class="ov-pill warn">${offline} 离线</span>`);
    if (unauthorized > 0) pills.push(`<span class="ov-pill info">${unauthorized} 未授权</span>`);
    if (!pills.length) pills.push(`<span class="ov-pill info">暂无账号</span>`);
    return `
      <div class="ov-platform">
        <div class="ov-pname">
          <div class="ov-pico">${meta.icon}</div>
          <div><b>${escapeHtml(meta.label)}</b><span>${online} / ${total} 在线</span></div>
        </div>
        <div>
          <div class="ov-pbar"><i class="${barClass}" style="width:${total ? Math.min(100, rate) : 0}%"></i></div>
          <div class="ov-pmeta"><span>${total ? rate + "%" : "暂无账号"}</span><span>${abnormal} 台异常</span></div>
        </div>
        <div class="ov-ppills">${pills.join("")}</div>
      </div>`;
  }).join("");
}

function renderOverviewAlerts() {
  const box = document.getElementById("ov-alert-list");
  if (!box) return;
  const list = Array.isArray(accounts) ? accounts.filter(acc => acc && acc.platform) : [];
  const authorized = list.filter(overviewAuthorized);
  const loginCount = list.filter(overviewLoginIssue).length;
  const stuckCount = list.filter(overviewCloudphoneStuck).length;
  const offlineCount = authorized.filter(acc => acc.enabled !== false && !overviewAccountOnline(acc)).length;
  const unauthorizedCount = list.length - authorized.length;
  const membership = currentUser?.membership;
  const memberExpiring = !!(membership && membership.active && !membership.permanent
    && typeof membership.daysLeft === "number" && membership.daysLeft <= 7);
  const membershipCount = unauthorizedCount + (memberExpiring ? 1 : 0);
  const items = [
    { key: "login", dot: "#dc2626", title: "登录态失效", count: loginCount, desc: overviewPlatformBreakdown(list, overviewLoginIssue) || "需要重新登录后恢复保活" },
    { key: "stuck", dot: "#ea580c", title: "云手机画面卡死", count: stuckCount, desc: "移动云手机画面长期无法进入，需要人工检查或重启" },
    { key: "offline", dot: "#d97706", title: "保活离线", count: offlineCount, desc: overviewPlatformBreakdown(authorized, acc => acc.enabled !== false && !overviewAccountOnline(acc)) || "账号当前不在保活在线状态" },
    { key: "member", dot: "#7c3aed", title: "未授权 / 即将到期", count: membershipCount, desc: memberExpiring ? `当前账号会员仅剩 ${membership.daysLeft} 天，请及时续费` : `${unauthorizedCount} 个账号未获得正式授权` }
  ].filter(item => item.count > 0);

  if (!items.length) {
    box.innerHTML = `<div style="padding:16px 10px;text-align:center;color:var(--success);font-size:11.5px;font-weight:650;">✅ 当前没有需要处理的异常</div>`;
    const hint = document.getElementById("ov-alert-hint");
    if (hint) hint.style.display = "none";
    return;
  }
  const hint = document.getElementById("ov-alert-hint");
  if (hint) hint.style.display = "block";
  box.innerHTML = items.map(item => `
    <div class="ov-alert" onclick="navigateToPage('accounts')" title="进入账号管理处理">
      <span class="dot" style="background:${item.dot}"></span>
      <div><b>${escapeHtml(item.title)}</b><span>${escapeHtml(item.desc)}</span></div>
      <span class="count" style="color:${item.dot}">${item.count}</span>
    </div>`).join("");
}

function redeemDoneOn(acc, today) {
  const last = acc?.redeemConfig?.lastRedeemDate || acc?.stats?.lastRedeemDate || "";
  return String(last).slice(0, 10) === today;
}

// 自动兑换不是每日任务：只有方案命中（每日 / 间隔 / 每月指定日）的账号才计入今日进度。
// 原实现把全部 autoRedeem 账号都算进分母，月末策略账号会让进度长期看起来“从没成功”。
function redeemDueOn(acc, today) {
  if (!acc || acc.features?.autoRedeem !== true) return false;
  const cfg = acc.redeemConfig || {};
  if (!cfg.prodId) return false;
  if (redeemDoneOn(acc, today)) return true;
  if (cfg.scheduleType === "daily") return true;
  if (cfg.scheduleType === "interval_days") {
    const last = String(cfg.lastRedeemDate || acc.stats?.lastRedeemDate || "").slice(0, 10);
    if (!last) return true;
    const diff = Math.floor((Date.parse(today + "T00:00:00+08:00") - Date.parse(last + "T00:00:00+08:00")) / 86400000);
    return diff >= (parseInt(cfg.intervalDays, 10) || 30);
  }
  const [year, month] = String(today).split("-").map(Number);
  const day = Number(String(today).slice(8, 10));
  const days = Array.isArray(cfg.monthlyDays) ? cfg.monthlyDays.map(Number) : [-1];
  const lastDay = new Date(year, month, 0).getDate();
  return days.includes(day) || (days.includes(-1) && day === lastDay);
}

function renderOverviewTasks() {
  const box = document.getElementById("ov-task-list");
  if (!box) return;
  const list = Array.isArray(accounts) ? accounts.filter(acc => acc && acc.platform && acc.enabled !== false && overviewAuthorized(acc)) : [];
  const today = overviewTodayString();
  const ctyun = list.filter(acc => acc.platform === "ctyun");
  const doneToday = (acc, field) => String(acc.stats?.[field] || "").startsWith(today);
  const redeemDueAccounts = ctyun.filter(acc => redeemDueOn(acc, today));
  const definitions = [
    {
      icon: "📅", name: "签到打卡", warn: "",
      total: ctyun.filter(acc => acc.features?.autoSign !== false).length,
      done: ctyun.filter(acc => acc.features?.autoSign !== false && doneToday(acc, "lastSignTime")).length
    },
    {
      icon: "🤖", name: "AI 对话", warn: "",
      total: ctyun.filter(acc => acc.features?.aiChat !== false).length,
      done: ctyun.filter(acc => acc.features?.aiChat !== false && doneToday(acc, "lastAiChatTime")).length
    },
    {
      icon: "🖥️", name: "挂机任务", warn: "",
      total: ctyun.filter(acc => acc.features?.cloudHang !== false).length,
      done: ctyun.filter(acc => acc.features?.cloudHang !== false && doneToday(acc, "lastHangTime")).length
    },
    {
      icon: "🎁", name: "自动兑换", warn: "warn",
      total: redeemDueAccounts.length,
      done: redeemDueAccounts.filter(acc => redeemDoneOn(acc, today)).length
    }
  ];
  box.innerHTML = definitions.map(task => {
    const percent = task.total ? Math.min(100, Math.round((task.done / task.total) * 1000) / 10) : 0;
    return `
      <div class="ov-task">
        <div class="ov-task-name"><em>${task.icon}</em>${escapeHtml(task.name)}</div>
        <div class="ov-task-track"><i class="${task.warn}" style="width:${percent}%"></i></div>
        <div class="ov-task-val">${task.total ? `<b>${task.done} / ${task.total}</b>${percent}%` : '<b>今日无需执行</b>'}</div>
      </div>`;
  }).join("");
}

function renderOverviewActivity() {
  const box = document.getElementById("ov-activity-list");
  if (!box) return;
  const logs = (Array.isArray(allReceivedLogs) ? allReceivedLogs : [])
    .filter(item => item && ["success", "warning", "error"].includes(item.level))
    .slice(-12)
    .sort((a, b) => String(b.timestamp || "").localeCompare(String(a.timestamp || "")))
    .slice(0, 4);
  if (!logs.length) {
    box.innerHTML = `<div class="ov-empty">暂无重要动态</div>`;
    return;
  }
  box.innerHTML = logs.map(item => {
    const icon = item.level === "error" ? "⛔" : (item.level === "warning" ? "⚠️" : "✅");
    const time = String(item.timestamp || "").slice(11, 16) || "--:--";
    const account = item.accountName ? `<b>${escapeHtml(item.accountName)}</b> ` : "";
    const repeat = Number(item.repeatCount || 1) > 1 ? ` <span style="color:var(--text-muted)">×${Number(item.repeatCount)}</span>` : "";
    return `<div class="ov-act"><time>${escapeHtml(time)}</time><span class="ai">${icon}</span><p>${account}${escapeHtml(String(item.message || ""))}${repeat}</p></div>`;
  }).join("");
}

function scheduleOverviewActivityRender() {
  if (overviewActivityTimer) return;
  overviewActivityTimer = setTimeout(() => {
    overviewActivityTimer = null;
    renderOverviewActivity();
  }, 500);
}

function renderOverviewDashboard() {
  if (!currentUser) return;
  renderOverviewPlatforms();
  renderOverviewAlerts();
  renderOverviewTasks();
  renderOverviewActivity();
  const timeEl = document.getElementById("ov-task-time");
  if (timeEl) {
    timeEl.textContent = `今日实时统计 · ${new Date().toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}`;
  }
}

function switchAccountViewTab(tab) {
  activeAccountViewTab = tab;
  const tabAll = document.getElementById("view-tab-all");
  const tabCt = document.getElementById("view-tab-ctyun");
  const tabYd = document.getElementById("view-tab-ydpc");
  const tabEc = document.getElementById("view-tab-ecloud");
  const tabCp = document.getElementById("view-tab-cloudphone");
  const tabMg = document.getElementById("view-tab-migu");
  const tabTa = document.getElementById("view-tab-teleagent");
  if (tabAll) tabAll.className = tab === 'all' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  if (tabCt) tabCt.className = tab === 'ctyun' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  if (tabYd) tabYd.className = tab === 'ydpc' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  if (tabEc) tabEc.className = tab === 'ecloud' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  if (tabCp) tabCp.className = tab === 'cloudphone' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  if (tabMg) tabMg.className = tab === 'migu' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  if (tabTa) tabTa.className = tab === 'teleagent' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  renderAccounts();
}

// 记录每个卡片各折叠面板的展开/收起状态 (持久化到 localStorage)
function getDetailsStateKey(accId, panelKey) {
  return `ctyun_details_${accId}_${panelKey}`;
}

function isDetailsOpen(accId, panelKey, defaultOpen = true) {
  const saved = localStorage.getItem(getDetailsStateKey(accId, panelKey));
  if (saved === null) return defaultOpen;
  return saved === 'true';
}

function saveDetailsState(accId, panelKey, isOpen) {
  localStorage.setItem(getDetailsStateKey(accId, panelKey), String(isOpen));
}

// 获取当前网格的响应式列数
function getGridColumns() {
  const container = document.getElementById("accounts-container");
  if (!container) return 3;
  const style = window.getComputedStyle(container);
  const gridTemplateColumns = style.gridTemplateColumns;
  if (!gridTemplateColumns || gridTemplateColumns === "none") return 3;
  const cols = gridTemplateColumns.split(/\s+/).filter(Boolean).length;
  return Math.max(1, cols);
}

// 缓存当前用户的网格插槽布局状态: array of (accId | null)
function getGridSlotsKey() {
  const uid = currentUser?.userId || 'u_admin';
  return `ctyun_grid_slots_${uid}_${activeAccountViewTab}`;
}

// 当前已配置的平台集合（三平台并行：ctyun / ydpc / ecloud）
// 只有 >=2 个平台并存时才展示平台视图 Tab 与筛选，单平台时自动隐藏以免视觉噪音。
function getPresentPlatforms() {
  const set = new Set();
  for (const a of (accounts || [])) {
    if (!a) continue;
    set.add(a.platform || 'ctyun');
  }
  return set;
}

function getFilteredAccounts() {
  const platforms = getPresentPlatforms();
  const multi = platforms.size >= 2;
  return (accounts || []).filter(acc => {
    if (!multi) return true; // 单一平台不过滤
    if (activeAccountViewTab === 'all') return true;
    if (activeAccountViewTab === 'ctyun') return acc.platform === 'ctyun' || !acc.platform;
    if (activeAccountViewTab === 'ydpc') return acc.platform === 'ydpc';
    if (activeAccountViewTab === 'ecloud') return acc.platform === 'ecloud';
    if (activeAccountViewTab === 'cloudphone') return acc.platform === 'cloudphone';
    if (activeAccountViewTab === 'migu') return acc.platform === 'migu';
    if (activeAccountViewTab === 'teleagent') return acc.platform === 'teleagent';
    return true;
  });
}

function loadGridSlots(filteredAccs, cols) {
  const key = getGridSlotsKey();
  let savedSlots = null;
  try {
    const raw = localStorage.getItem(key);
    if (raw) savedSlots = JSON.parse(raw);
  } catch (e) {}

  const currentIds = new Set(filteredAccs.map(a => a.id));
  let slots = Array.isArray(savedSlots) ? [...savedSlots] : [];

  // 清理不存在于当前过滤列表的无效 ID
  for (let i = 0; i < slots.length; i++) {
    if (slots[i] && !currentIds.has(slots[i])) {
      slots[i] = null;
    }
  }

  // 确保所有当前账号都已映射到插槽
  const placedIds = new Set(slots.filter(Boolean));
  for (const acc of filteredAccs) {
    if (!placedIds.has(acc.id)) {
      const emptyIdx = slots.indexOf(null);
      if (emptyIdx !== -1) {
        slots[emptyIdx] = acc.id;
      } else {
        slots.push(acc.id);
      }
      placedIds.add(acc.id);
    }
  }

  // 计算最后一个实际有卡片占用的插槽索引
  let lastOccupied = -1;
  for (let i = slots.length - 1; i >= 0; i--) {
    if (slots[i] && currentIds.has(slots[i])) {
      lastOccupied = i;
      break;
    }
  }

  // 约束总行数：以最高占用行与最少必要行对齐，杜绝末尾凭空多出空行
  const minRows = Math.ceil(filteredAccs.length / cols);
  const occupiedRows = lastOccupied >= 0 ? Math.ceil((lastOccupied + 1) / cols) : 0;
  const totalRows = Math.max(minRows, occupiedRows, 1);
  const totalSlots = totalRows * cols;

  if (slots.length > totalSlots) {
    slots = slots.slice(0, totalSlots);
  }
  while (slots.length < totalSlots) {
    slots.push(null);
  }

  return slots;
}

function saveGridSlots(slots) {
  const key = getGridSlotsKey();
  try {
    localStorage.setItem(key, JSON.stringify(slots));
  } catch (e) {}
}

function buildOfficialTasksHtml(m) {
  if (m.officialTasks && m.officialTasks.length > 0) {
    return m.officialTasks.map(t => {
      const isDone = t.status === 2 || (t.total > 0 && t.current >= t.total);
      const percent = Math.min(100, Math.round((t.current / (t.total || 1)) * 100));
      let progressText = `${t.current}/${t.total}`;
      if (t.name.includes('使用1小时')) {
        const mins = Math.floor(t.current / 60);
        progressText = `${mins}分钟 (${t.current}/3600秒)`;
      }

      return `
        <div style="background: var(--bg-surface); padding: 8px 10px; border-radius: 6px; border: 1px solid var(--border); box-shadow: 0 1px 2px rgba(0,0,0,0.02);">
          <div style="display: flex; justify-content: space-between; align-items: center; font-size: 12px; margin-bottom: 5px; gap: 6px;">
            <span style="min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">🎯 <b style="color:var(--text-main);">${t.name}</b> <span style="color:var(--accent); font-weight:600;">(+${t.points}分)</span></span>
            <span style="color: ${isDone ? 'var(--success)' : 'var(--warning)'}; font-weight: 700; flex-shrink: 0; font-size: 11px;">
              ${isDone ? '✅ 已达成' : '⏳ ' + progressText}
            </span>
          </div>
          <div style="background: var(--border); height: 5px; border-radius: 4px; overflow: hidden;">
            <div style="background: ${isDone ? 'var(--success)' : 'var(--accent)'}; width: ${percent}%; height: 100%; transition: width 0.3s ease;"></div>
          </div>
        </div>
      `;
    }).join('');
  }
  return `<div style="font-size: 12px; color: var(--text-muted); text-align: center; padding: 6px 0;">正在同步天翼云官方任务中心数据...</div>`;
}

// 计算单账号多机周期的综合概览展示文本 (支持单机差异化周期精准动态呈现)
// 注：天翼云以「秒」为表达单位，移动爱家与移动公众以「分钟」为表达单位（各自习惯不同）。
function buildIntervalOverviewText(acc) {
  const isYdpc = acc.platform === 'ydpc';
  const isEcloud = acc.platform === 'ecloud';
  const useMinutes = isYdpc || isEcloud;
  const fallbackSec = isYdpc ? 600 : (isEcloud ? 300 : 30);
  const defaultIntervalSec = parseInt(acc.keepaliveInterval || acc.pulseIntervalSeconds) || fallbackSec;
  const items = isYdpc ? (acc.vms || []) : (acc.desktops || []);

  // 1. 若仅有 1 台云电脑，直接精准展示该主机的实际生效周期
  if (items.length === 1) {
    const singleSec = parseInt(items[0].keepaliveInterval) || defaultIntervalSec;
    return useMinutes ? `${Math.round(singleSec / 60)} 分钟` : `${singleSec}s`;
  }

  // 2. 若有多台云电脑
  if (items.length > 1) {
    const itemIntervals = items.map(it => parseInt(it.keepaliveInterval) || defaultIntervalSec);
    const allSame = itemIntervals.every(v => v === itemIntervals[0]);
    // 若多台云电脑设置的周期全部相同，直接统一展示该周期
    if (allSame) {
      return useMinutes ? `${Math.round(itemIntervals[0] / 60)} 分钟` : `${itemIntervals[0]}s`;
    }
    // 周期各不相同时，展示多机独立详情
    const parts = items.map(it => {
      const sec = parseInt(it.keepaliveInterval) || defaultIntervalSec;
      const rawName = String(it.vmName || it.machineName || it.desktopName || '主机');
      const shortName = rawName.slice(0, 4);
      return `${shortName} ${useMinutes ? Math.round(sec / 60) + '分' : sec + 's'}`;
    });
    return `多机独立 (${parts.join(' · ')})`;
  }

  return useMinutes ? `${Math.round(defaultIntervalSec / 60)} 分钟` : `${defaultIntervalSec}s`;
}

// ====================================================
// 📱 移动云：按主机维度的保活状态渲染
// ----------------------------------------------------
// 为什么需要：一个移动云账号下可挂多台云电脑，各机状态（运行/关机/时长耗尽/
// 单机保活开关/独立周期/数据面是否在场）可以完全不同。原来这里只有一行
// 账号级"当前动作"，既表达不了多机差异，又会长期停在「保活巡检待命中」。
// 现在逐台渲染；状态文字一律来自后端下发的 vm.keepAliveView（前端不臆造状态），
// 只有"距下次巡检"倒计时在本地按 nextDueAt 现算，保证 5 秒轮询下始终新鲜。
// ====================================================
const YDPC_TONE_COLORS = {
  ok: 'var(--success)',     // 正常保活
  idle: 'var(--accent)',   // 等待/即将执行
  warn: 'var(--warning)',   // 时长耗尽等需要注意
  off: 'var(--text-muted)',    // 未参与/已关闭
  error: 'var(--danger)'   // 异常
};
const YDPC_TONE_DOTS = {
  ok: '🟢', idle: '🔵', warn: '🟠', off: '⚪', error: '🔴'
};

// 剩余秒数 → 人类可读（秒 / 分钟 / 小时+分）
function formatYdpcRemainText(sec) {
  if (sec === null || sec === undefined || isNaN(sec)) return '';
  const s = Math.max(0, Math.round(Number(sec)));
  if (s < 60) return `${s} 秒`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest > 0 ? `${h} 小时 ${rest} 分` : `${h} 小时`;
}

// 构造移动云"名下各主机当前动作"整块 HTML（逐台一行区，含状态/当前动作/时间与倒计时）
function buildYdpcVmMonitorHtml(acc) {
  const vms = acc.vms || acc.liveMetrics?.vms || [];
  if (!vms.length) {
    return '<div style="font-size: 12px; color: var(--text-muted); padding: 4px 0;">暂未拉取到名下云主机，点击下方心跳或握手自动同步</div>';
  }

  return vms.map(vm => {
    const usid = String(vm.userServiceId || '');
    const vmName = vm.vmName || '移动云电脑';
    const view = vm.keepAliveView || null;

    // 后端视图缺失时降级：只展示能从 vm 直接读到的信息，绝不假装知道当前动作
    if (!view) {
      const running = String(vm.vmStatus || '').includes('运行') || vm.vmStatusCode === 1;
      return `
        <div class="vm-mon-row" style="display: flex; flex-direction: column; gap: 2px; padding: 5px 0; border-top: 1px dashed var(--border);">
          <div style="display: flex; align-items: baseline; gap: 5px; overflow: hidden; white-space: nowrap; min-width: 0;">
            <span style="flex-shrink: 0;">${running ? '🟢' : '⚪'}</span>
            <span style="font-size: 12px; font-weight: 700; color: var(--text-main); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(vmName)}</span>
          </div>
          <div style="font-size: 11.5px; color: var(--text-muted); padding-left: 16px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">当前动作: 等待后端状态同步…</div>
        </div>
      `;
    }

    const toneColor = YDPC_TONE_COLORS[view.tone] || 'var(--text-muted)';
    const dot = YDPC_TONE_DOTS[view.tone] || '⚪';

    // 周期文本
    const intervalSec = parseInt(view.intervalSec) || 600;
    const intervalText = intervalSec >= 60 ? `${Math.round(intervalSec / 60)} 分钟` : `${intervalSec} 秒`;

    // 距下次巡检倒计时：仅"运行中 + 单机保活开着 + 已有保活记录"才是有效语义
    let nextText = '';
    if (view.running && view.keepaliveOn && view.nextDueAt > 0) {
      const remainSec = (view.nextDueAt - Date.now()) / 1000;
      nextText = remainSec <= 0
        ? ' · <b style="color: var(--accent);">即将巡检</b>'
        : ` · 距下次 <b style="color: var(--text-main);">${formatYdpcRemainText(remainSec)}</b>`;
    }

    const timeLine = view.lastKeepAliveText
      ? `上次保活: <b style="color: var(--text-main);">${escapeHtml(view.lastKeepAliveText)}</b> · 周期: <b>${intervalText}</b>${nextText}`
      : `周期: <b>${intervalText}</b>${nextText}`;

    const actionLine = view.lastActionText
      ? `最近动作: <span style="color: ${toneColor}; font-weight: 600;">${escapeHtml(view.lastActionText)}</span>`
      : '';

    // 【2026-09-25 用户要求】「上次保活: …」这一行会被 ellipsis 截断（卡片窄），
    // 用户要求鼠标悬停时能看到完整内容 ⇒ 用**去标签后的纯文本**做 title（title 属性不吃 HTML）。
    const timeLineFull = htmlToPlainTitle(timeLine + (actionLine ? ' · ' + actionLine : ''));

    // 【2026-09-24 用户要求·第四轮】「当前动作」后面的动作文字原先没写 font-size ⇒ 继承卡片正文字号
    // （.account-card 未声明 font-size，实际落到浏览器默认 16px），与 11.5px 的「当前动作:」标签一比就显大。
    // 此处显式对齐到 11.5px（颜色 / 字重不变）。
    //
    // 【2026-09-25 用户要求·第七轮】同一个"未声明字号"的坑也发生在**主机名**那一行：
    // 监视板块（.features-box）整体未声明 font-size，"云电脑省侧部署包高阶版月报 / 8C16G版云电脑月包 /
    // 我的电脑" 这类名称便以 16px 渲染，与周围 11 / 11.5 / 12px 的文字比明显偏大。
    // 现显式声明 12px —— 与「名下云主机」列表（.vm-device-item 本就是 12px）对齐，整卡字号重回一档。
    return `
      <div class="vm-mon-row" id="vm-mon-${acc.id}-${escapeHtml(usid)}" style="display: flex; flex-direction: column; gap: 2px; padding: 5px 0; border-top: 1px dashed var(--border);">
        <div style="display: flex; align-items: baseline; gap: 5px; overflow: hidden; white-space: nowrap; min-width: 0;">
          <span style="flex-shrink: 0;">${dot}</span>
          <span style="font-size: 12px; font-weight: 700; color: var(--text-main); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(vmName)}</span>
        </div>
        <div style="display: flex; align-items: baseline; gap: 4px; overflow: hidden; white-space: nowrap; min-width: 0; padding-left: 16px;">
          <span style="flex-shrink: 0; font-size: 11.5px; color: var(--text-muted);">当前动作:</span>
          <span title="${escapeHtml(view.actionText || '')}" style="font-size: 11.5px; color: ${toneColor}; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(view.actionText || '待命中')}</span>
        </div>
        <div title="${escapeHtml(timeLineFull)}" style="font-size: 11.5px; color: var(--text-secondary); padding-left: 16px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${timeLine}${actionLine ? ' · ' + actionLine : ''}</div>
        ${view.hintText ? `<div style="font-size: 11px; color: var(--text-muted); padding-left: 16px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(view.hintText)}</div>` : ''}
      </div>
    `;
  }).join('');
}

// ====================================================
// 📡 移动公众：分层保活状态渲染
// ----------------------------------------------------
// 用户明令「移动爱家、移动公众、天翼云电脑，他们三个的保活代码机制不要重叠，各是各的，
// 日志也是」。因此本段**刻意不复用** buildYdpcVmMonitorHtml 的色调表 / 文案模板 /
// keepAliveView 字段（那是 userServiceId 主键 + 运行/关机语义）；移动公众自有：
//   - 主键 instanceId（与 ydpc 的 userServiceId 各自独立）
//   - 保活分层语义 L1 账号态 / L2 桌面登记（原 L3 占位层已于 2026-09-26 整层删除）
//   - 诚实性标注 claim:'none' —— HTTP 层探针成功 ≠ 云电脑不会被关机
// 视图数据一律来自后端下发的 desktop.keepAliveView（前端不臆造状态）。
// ====================================================
const ECLOUD_TONE_COLORS = {
  ok: 'var(--success)',     // 探针通过（与移动爱家 ok 同色 —— 用户 2026-09-24：三平台「当前动作」文字颜色要一致）
  idle: 'var(--accent)',   // 等待/即将巡检
  warn: 'var(--warning)',   // 需注意（如周期未到但上次异常）
  off: 'var(--text-muted)',    // 未参与/已关闭
  error: 'var(--danger)',  // 异常
  unknown: '#7c3aed' // 尚未判定
};
const ECLOUD_TONE_DOTS = {
  ok: '🟢', idle: '🔵', warn: '🟠', off: '⚪', error: '🔴', unknown: '🟣'
};
// 【2026-09-24 用户要求·第二轮】移动公众的账号头像原先单独覆写品牌色（旧紫 #7c3aed → 后改 var(--accent)），
// 而另两平台头像都沿用 style.css 的 .account-avatar 默认浅色 → 被用户判为「搞特殊」。
// 现**不再覆写**：三平台头像统一走 .account-avatar 默认样式（原用于头像的那个强调色常量已一并移除）。

// 剩余秒数 → 人类可读（移动公众自有实现，与移动爱家的 formatYdpcRemainText 分开）
function formatEcloudRemainText(sec) {
  if (sec === null || sec === undefined || isNaN(sec)) return '';
  const s = Math.max(0, Math.round(Number(sec)));
  if (s < 60) return `${s} 秒`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest > 0 ? `${h} 小时 ${rest} 分` : `${h} 小时`;
}

// 单机色调：关闭 > 异常 > 成功 > 待命
function ecloudViewTone(view) {
  if (!view) return 'unknown';
  if (!view.enabled) return 'off';
  const lvl = view.lastAction && view.lastAction.level;
  if (lvl === 'error') return 'error';
  if (lvl === 'warn') return 'warn';
  if (lvl === 'off') return 'off';
  if (lvl === 'ok') return 'ok';
  return 'idle';
}

// 【2026-09-24 用户要求】原「L1 账号态徽章」与「分层保活总览条」（L1/L2/L3 三行）
// 已从卡片移除 —— 卡片刻意只保留"账号下云电脑 + 逐台动作/保活状态"，
// 分层结论改由**日志流**承载（见 app/ecloud/ecloud_client.js 的 _logLayerSummary：
// L1 账号态 / L2 桌面登记的状态会在每轮巡检后写入 source='ECLOUD' 的日志）。
// 诚实性红线不变：L1/L2 只是 HTTP 层探针，探针成功 ≠ 云电脑不会被关机。

// 逐台云电脑"当前动作"整块 HTML（多机各自一行，状态全部来自后端 keepAliveView）
function buildEcloudDesktopMonitorHtml(acc) {
  const desktops = acc.desktops || acc.liveMetrics?.desktops || [];
  if (!desktops.length) {
    return '<div style="font-size: 12px; color: var(--text-muted); padding: 4px 0;">暂未拉取到名下云主机，点击下方「同步桌面」或「立即保活」自动拉取</div>';
  }

  return desktops.map(d => {
    const iid = String(d.instanceId || '');
    const name = d.machineName || '移动公众云电脑';
    const view = d.keepAliveView || null;
    // 【2026-09-24 用户要求】逐台监视行做减法：不再显示「启用徽章」与厂商徽章 CMSSZTE（两枚一并删除）——
    // 这些信息在「名下云主机」列表里已有；本行只保留 圆点 + 名称 + 当前动作。

    // 视图缺失时降级：只陈述客观事实，绝不臆造"当前动作"
    if (!view) {
      return `
        <div class="ec-mon-row" style="display: flex; flex-direction: column; gap: 2px; padding: 5px 0; border-top: 1px dashed var(--border);">
          <div style="display: flex; align-items: baseline; gap: 5px; overflow: hidden; white-space: nowrap; min-width: 0;">
            <span style="flex-shrink: 0;">🟣</span>
            <span style="font-size: 12px; font-weight: 700; color: var(--text-main); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(name)}</span>
          </div>
          <div style="font-size: 11.5px; color: var(--text-muted); padding-left: 16px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">当前动作: 等待后端状态同步…</div>
        </div>
      `;
    }

    const tone = ecloudViewTone(view);
    const toneColor = ECLOUD_TONE_COLORS[tone] || 'var(--text-muted)';
    const dot = ECLOUD_TONE_DOTS[tone] || '⚪';

    const intervalSec = parseInt(view.intervalSec) || 300;
    const intervalText = intervalSec >= 60 ? `${Math.round(intervalSec / 60)} 分钟` : `${intervalSec} 秒`;

    // 距下次巡检倒计时：仅"本机启用 + 已有保活记录"才是有效语义，否则不显示假倒计时
    let nextText = '';
    if (view.enabled && view.elapsedSec > 0 && view.remainSec >= 0) {
      nextText = view.remainSec <= 0
        ? ' · <b style="color: var(--accent);">即将巡检</b>'
        : ` · 距下次 <b style="color: var(--text-main);">${formatEcloudRemainText(view.remainSec)}</b>`;
    }

    const lastText = view.elapsedSec > 0
      ? `上次保活: <b style="color: var(--text-main);">${formatEcloudRemainText(view.elapsedSec)}前</b> · 周期: <b>${intervalText}</b>${nextText}`
      : `周期: <b>${intervalText}</b>${nextText}`;

    const actionText = (view.lastAction && view.lastAction.text) || (view.enabled ? '待巡检' : (view.disabledReason || '未参与巡检'));

    // 【2026-09-25 用户要求】同上：这一行会被 ellipsis 截断，悬停必须能看全 ⇒ title 用纯文本。
    const lastTextFull = htmlToPlainTitle(
      lastText + (view.uptime ? ` · 在线时长: ${view.uptime}` : '')
    );

    // 【2026-09-24 用户要求·第四轮】「当前动作」后面的动作文字显式对齐到 11.5px —— 原先未声明
    // font-size 会继承卡片正文字号（.account-card 未声明，实际是浏览器默认 16px），比 11.5px 的标签明显大。
    // 【2026-09-25 用户要求·第七轮】主机名同样补上显式 12px —— 理由与移动爱家监视行完全一致：
    // 这些 span 不写字号就会继承浏览器默认 16px，而周围是 11 / 11.5 / 12px，于是看着"字体偏大"。
    return `
      <div class="ec-mon-row" id="ec-mon-${acc.id}-${escapeHtml(iid)}" style="display: flex; flex-direction: column; gap: 2px; padding: 5px 0; border-top: 1px dashed var(--border);">
        <div style="display: flex; align-items: baseline; gap: 5px; overflow: hidden; white-space: nowrap; min-width: 0;">
          <span style="flex-shrink: 0;">${dot}</span>
          <span style="font-size: 12px; font-weight: 700; color: var(--text-main); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(name)}</span>
        </div>
        <div style="display: flex; align-items: baseline; gap: 4px; overflow: hidden; white-space: nowrap; min-width: 0; padding-left: 16px;">
          <span style="flex-shrink: 0; font-size: 11.5px; color: var(--text-muted);">当前动作:</span>
          <span title="${escapeHtml(actionText)}" style="font-size: 11.5px; color: ${toneColor}; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(actionText)}</span>
        </div>
        <div title="${escapeHtml(lastTextFull)}" style="font-size: 11.5px; color: var(--text-secondary); padding-left: 16px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${lastText}${view.uptime ? ` · 在线时长: <b>${escapeHtml(String(view.uptime))}</b>` : ''}</div>
        <div title="instanceId: ${escapeHtml(iid)}" style="font-size: 11px; color: var(--text-muted); padding-left: 16px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">instanceId: ${escapeHtml(iid)}</div>
      </div>
    `;
  }).join('');
}

// 构造单个账号卡片 DOM 节点
function buildAccountCardElement(acc, slotIndex) {
  const card = document.createElement("div");
  card.className = "account-card";
  card.dataset.platform = acc.platform || "ctyun";
  card.id = `acc-card-${acc.id}`;
  card.dataset.accId = acc.id;
  card.dataset.slot = slotIndex;
  card.draggable = true;

  // 会员未覆盖该平台（到期/降级）：整卡冻结，操作区置灰。服务端仍是最终拦截方。
  if (acc.access && acc.access.allowed === false) {
    card.classList.add('account-card-frozen');
    card.dataset.frozenReason = acc.access.reason || '当前会员等级不支持该平台';
  }

  // 绑定 HTML5 原生无损拖拽事件
  card.addEventListener("dragstart", handleCardDragStart);
  card.addEventListener("dragover", handleCardDragOver);
  card.addEventListener("dragleave", handleCardDragLeave);
  card.addEventListener("drop", handleCardDrop);
  card.addEventListener("dragend", handleCardDragEnd);

  const isYdpc = acc.platform === 'ydpc';
  const isEcloud = acc.platform === 'ecloud';
  // 【2026-09-24 用户要求·第三轮】账号级「保活在线/离线待机」徽章（原 statusBadge）已删除，
  // 连带 isYdpcRealOnline 一并移除 —— 监视板块改为可折叠标题，不再显示该 logo。

  const fullPhone = escapeHtml(acc.user);
  const displayName = acc.name || acc.user;
  const isEditingThis = (activeEditingAccId === acc.id);
  const f = acc.features || {};
  const m = acc.liveMetrics || {};
  const redeemError = String(acc.stats?.lastRedeemError || '');
  const redeemLastDate = String(acc.stats?.lastRedeemDate || acc.redeemConfig?.lastRedeemDate || '').slice(0, 10);
  const redeemBadge = acc.redeemConfig?.enabled
    ? (redeemError ? '<b style="color:var(--danger)">异常</b>' : '<b style="color:var(--success)">已开</b>')
    : '未开';
  const redeemTitle = redeemError
    ? `上次执行失败: ${redeemError}`
    : (redeemLastDate ? `上次成功: ${redeemLastDate}` : '尚未执行自动兑换');

  // ================= TeleAgent 卡片 =================
  // 只展示协议驱动真实上报的状态；不臆造“在线”。
  if (acc.platform === 'teleagent') {
    const ch = m.channels || {};
    const chRow = [['MAIN', '主通道'], ['DISPLAY', '画面'], ['INPUTS', '输入']].map(([key, label]) => {
      const item = ch[key] || {};
      const dot = item.ready ? '🟢' : '⚪';
      const hb = Number(item.heartbeats || 0);
      return `<span style="display:inline-flex;align-items:center;gap:4px;font-size:11.5px;color:${item.ready ? 'var(--success)' : 'var(--text-muted)'};">${dot}${label}${hb ? `·${hb}` : ''}</span>`;
    }).join('');

    const autoLogin = acc.hasPassword === true;
    const stateText = m.status === 'online'
      ? (m.mode === 'http' ? '管理面心跳正常' : '会话在线')
      : m.status === 'yield'
        ? '让位中'
        : m.status === 'auth_required'
          ? (autoLogin ? '自动登录续期中' : 'Token 失效')
          : m.status === 'starting'
            ? '建立会话中'
            : m.status === 'error'
              ? '重试等待中'
              : '已停止';
    const stateColor = m.status === 'online'
      ? 'var(--success)'
      : ((m.status === 'error' || (m.status === 'auth_required' && !autoLogin)) ? 'var(--danger)' : 'var(--warning)');
    const yieldText = m.yieldUntil && m.yieldUntil > Date.now()
      ? `约 ${Math.max(1, Math.ceil((m.yieldUntil - Date.now()) / 60000))} 分钟后重连`
      : '';
    const modeText = m.mode === 'http' ? '仅管理面' : (m.mode === 'pulse' ? '脉冲会话' : '会话保活');

    card.innerHTML = `
      <div class="card-top">
        <div class="account-main-info">
          <div class="account-avatar" style="background:#e0f2fe;color:#0e7490;">🤖</div>
          <div class="account-name-block">
            <div class="account-name-row">
              <span class="account-name-text" onclick="editAccount('${acc.id}')" title="点击编辑">
                <span class="name-label">${escapeHtml(displayName)}</span>
                <span class="name-edit-icon">✏️</span>
              </span>
            </div>
            <div class="account-phone">
              <span>${fullPhone || 'TeleAgent'}</span>
              <span class="badge" style="background:#ecfeff;color:#0e7490;border:1px solid #a5f3fc;">TeleAgent</span>
            </div>
          </div>
        </div>
        <div style="display: flex; gap: 4px; align-items: center; flex-shrink: 0;">
          <button class="btn btn-sm" onclick="editAccount('${acc.id}')" title="编辑账号 / 更新 Token">✏️</button>
          <button class="btn btn-sm btn-danger" onclick="deleteAccount('${acc.id}')" title="删除账号">🗑️</button>
        </div>
      </div>

      <div style="background: var(--bg-card); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; font-size: 12px; display:flex; flex-direction:column; gap:6px;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <span style="color: var(--accent); font-weight: 700;">📡 TeleAgent 保活</span>
          <span style="color:${stateColor}; font-weight: 700;">${stateText}</span>
        </div>
        <div style="display:flex; justify-content:space-between; gap:8px; color: var(--text-secondary);">
          <span>实例: <b style="color:var(--text-main);">${escapeHtml(String(m.instanceId || acc.instanceId || '未绑定'))}</b></span>
          <span>${escapeHtml(m.instanceStatusText || '')}</span>
        </div>
        <div style="display:flex; justify-content:space-between; gap:8px; color: var(--text-secondary);">
          <span>模式: <b>${modeText}</b> · 输入 ACK: <b>${m.inputsAck || 0}</b></span>
          <span>周期: <b>${Math.round((m.intervalSec || acc.keepaliveInterval || 300) / 60)} 分钟</b></span>
        </div>
        <div style="display:flex; gap:10px; flex-wrap:wrap; padding-top:2px; border-top:1px dashed var(--border);">
          ${m.mode === 'http' ? '<span style="font-size:11.5px;color:var(--text-muted);">仅管理面模式不建立 CLINK 会话</span>' : chRow}
        </div>
        <div id="acc-ta-hb-text-${acc.id}" style="color: var(--text-muted); font-size: 11.5px; line-height:1.5; overflow:hidden; text-overflow:ellipsis;">
          ${escapeHtml(m.lastHeartbeatResult || '等待保活启动')}${yieldText && m.status !== 'yield' ? `（${yieldText}）` : ''}
        </div>
        ${m.lastError ? `<div style="color:var(--danger); font-size:11.5px; overflow:hidden; text-overflow:ellipsis;" title="${escapeHtml(m.lastError)}">${escapeHtml(m.lastError)}</div>` : ''}
      </div>

      <details class="features-box" ${isDetailsOpen(acc.id, 'features-ta') ? 'open' : ''} ontoggle="saveDetailsState('${acc.id}', 'features-ta', this.open)">
        <summary style="cursor:pointer; font-size:12.5px; font-weight:700; color:var(--text-secondary);">
          ⚙️ 保活设置
        </summary>
        <div style="display:flex; flex-direction:column; gap:8px; margin-top:8px;">
          <div class="feature-row">
            <span>📡 启用 TeleAgent 保活</span>
            <label class="switch">
              <input type="checkbox" ${f.keepAlive !== false ? 'checked' : ''} onchange="toggleFeature('${acc.id}', 'keepAlive', this.checked)">
              <span class="slider"></span>
            </label>
          </div>
          <div class="feature-row">
            <span>被踢后等待</span>
            <span style="font-size:12px;color:var(--text-muted);">${Math.round((m.kickWaitSec || acc.kickWaitSec || 1800) / 60)} 分钟</span>
          </div>
        </div>
      </details>

      <div class="card-actions">
        <div class="card-action-tools">
          <button class="btn btn-tool" onclick="openTeleAgentDesktop('${acc.id}')" title="打开云电脑入口（保活会先让位）">🖥️ 打开云电脑</button>
          <button class="btn btn-tool" onclick="reconnectTeleAgent('${acc.id}')" title="清除让位/避让，立即重连">${m.status === 'yield' ? '✅ 恢复保活' : '🔌 立即重连'}</button>
          ${acc.hasPassword ? `<button class="btn btn-tool" onclick="reloginTeleAgent('${acc.id}')" title="立即用保存的账号密码换取新 Token">🔑 账号密码登录</button>` : ''}
          <button class="btn btn-tool" onclick="openPowerModal('${acc.id}')" title="启动 / 重启实例">⚡ 电源管理</button>
        </div>
      </div>
    `;
    return card;
  }

  if (acc.platform === 'cloudphone') {
    const lifecycleMode = acc.lifecycleMode || 'continuous';
    const probe = acc.probe || null;
    const probeMode = isCloudphoneCoordinatorMode(lifecycleMode);
    const nativeMode = lifecycleMode === 'native';
    const probeLastSweep = Number(probe?.lastSweepAt || 0);
    const probeNextSweep = Number(probe?.nextSweepAt || 0);
    const probeNextCountdown = probeNextSweep
      ? Math.max(0, Math.round((probeNextSweep - Date.now()) / 1000))
      : 0;
    const probeNextText = probeNextSweep
      ? (probeNextCountdown > 0
        ? `${Math.floor(probeNextCountdown / 3600)}h ${Math.floor((probeNextCountdown % 3600) / 60)}m 后`
        : '即将开始')
      : '等待首次重进';
    const probeLastText = probeLastSweep ? new Date(probeLastSweep).toLocaleString() : '暂无';
    const probeResultText = probe?.lastResult === 'ok' ? '成功'
      : probe?.lastResult === 'partial' ? '部分失败'
      : probe?.lastResult === 'failed' ? '失败'
      : probe?.lastResult === 'blocked' ? '已暂停'
      : '暂无';
    const probeProgressText = probe ? `${Number(probe.batchDone || 0)}/${Number(probe.batchTotal || 0)}` : '0/0';
    const probeDue = Number(probe?.dueCount || 0);
    const probeTotal = Number(probe?.totalCount || 0);
    const probeOverdue = Number(probe?.overdueCount || 0);
    const probeStuck = Number(probe?.stuckCount || 0);
    const probeBlocked = probe?.blocked || '';
    // 重进间隔：账号级设置，每台手机仍按自己的上次重进时间独立计时。
    const configuredReentrySec = parseInt(acc.configuredReentryIntervalSec, 10) || 0;
    const effectiveReentrySec = Number(probe?.intervalSec || acc.reentryIntervalSec || 3600) || 3600;
    const reentryMinutes = Math.max(1, Math.round(effectiveReentrySec / 60));
    const sessionState = m.sessionState || acc.sessionState || 'stopped';
    const sessionMessage = m.sessionMessage || acc.sessionMessage
      || (nativeMode ? '原生 API 保活待命' : '原生保活未开启');
    const connected = sessionState === 'websocket_active';
    const cloudphoneStateLabels = {
      websocket_active: '连接活跃',
      websocket_idle: '已连接（空闲）',
      instance_ready: '已进入云手机',
      iframe_loaded: '画面已加载',
      login_required: '等待登录',
      native_idle: '原生待命',
      native_ready: '原生就绪',
      native_probing: '原生重进中',
      native_error: '原生异常',
      starting: '启动中',
      stopping: '停止中',
      stopped: '已停止',
      error: '错误',
      restarting: '重启中',
      restoring_session: '恢复会话中',
      recovering: '恢复中',
      unknown: '未知状态'
    };
    const sessionStateLabel = cloudphoneStateLabels[sessionState] || '未知状态';
    const hasSavedSession = m.hasSavedSession === true || acc.hasSavedSession === true;
    const phoneId = m.phoneId || acc.phoneId || '';
    const phones = Array.isArray(acc.phones) ? acc.phones : (Array.isArray(m.phones) ? m.phones : []);
    const activePhoneId = acc.activePhoneId || phoneId || '';
    const activePhone = phones.find(p => String(p.phoneId) === String(activePhoneId)) || null;
    const activeSpecName = activePhone?.specification?.name || '';
    const versionParts = [];
    if (activePhone?.phoneName) versionParts.push(activePhone.phoneName);
    if (activeSpecName && !String(activePhone?.phoneName || '').includes(activeSpecName)) versionParts.push(activeSpecName);
    if (activePhone?.setMeal?.title) versionParts.push(activePhone.setMeal.title);
    const versionText = versionParts.join(' · ');
    // 浏览器保活（轮换 / 巡检 / 独立重进）界面已隐藏，不再读取对应的运行参数。
    const phoneStatus = m.phoneStatus || acc.phoneStatus || 'unknown';
    // 优先使用每台手机的平台状态（native 的 prepareProgress / 浏览器 WS），
    // 多台时只要有任意一台开机就显示“开机运行中”，全部关机才显示“云机已关机”。
    // 没有平台状态时再回退到账号级 phoneStatus。
    const powerStates = (Array.isArray(phones) ? phones : []).map(p => p.powerState || 'unknown');
    const runningPowerCount = powerStates.filter(state => state === 'running').length;
    const stoppedPowerCount = powerStates.filter(state => state === 'stopped').length;
    const activePowerState = runningPowerCount > 0
      ? 'running'
      : (powerStates.length > 0 && stoppedPowerCount === powerStates.length
        ? 'stopped'
        : ((activePhone && activePhone.powerState)
          || (phoneStatus === 'running' ? 'running' : (phoneStatus === 'offline' ? 'stopped' : 'unknown'))));
    const phoneStatusText = activePowerState === 'running'
      ? '开机运行中'
      : (activePowerState === 'stopped' ? '云机已关机' : '状态未知');
    const phoneStatusClass = activePowerState === 'running'
      ? 'badge-online'
      : (activePowerState === 'stopped' ? 'badge-offline' : '');
    const powerStateTitle = powerStates.length
      ? `最近探针：${runningPowerCount}/${powerStates.length} 台开机`
      : '';
    const lastActivity = m.lastSocketActivity || acc.lastSocketActivity;
    const vncUrl = buildVncUrl(acc);
    const badgeClass = connected ? 'badge-online' : (sessionState === 'error' ? 'badge-offline' : '');
    const activityText = lastActivity ? new Date(lastActivity * 1000).toLocaleString() : '暂无连接活动';

    const isKeepAliveOn = f.keepAlive !== false;
    const keepText = isKeepAliveOn ? '开' : '关';
    const keepClass = isKeepAliveOn ? 'pill-on-keepalive' : 'pill-off-keepalive';
    const nativePillClass = nativeMode ? 'pill-on-keepalive' : 'pill-off-keepalive';
    const reentryOptionsHtml = `
      <option value="" ${configuredReentrySec ? '' : 'selected'}>⏱️继承默认（${reentryMinutes}分钟）</option>
      <option value="60" ${configuredReentrySec === 60 ? 'selected' : ''}>⏱️1分钟</option>
      ${(nativeMode || configuredReentrySec === 180) ? `<option value="180" ${configuredReentrySec === 180 ? 'selected' : ''}>⏱️3分钟</option>` : ''}
      <option value="300" ${configuredReentrySec === 300 ? 'selected' : ''}>⏱️5分钟</option>
      <option value="600" ${configuredReentrySec === 600 ? 'selected' : ''}>⏱️10分钟</option>
      <option value="1800" ${configuredReentrySec === 1800 ? 'selected' : ''}>⏱️30分钟</option>
      <option value="3600" ${configuredReentrySec === 3600 ? 'selected' : ''}>⏱️60分钟</option>`;
    const reentrySelectHtml = `<select class="pill-select" onchange="changeCloudphoneReentryInterval('${acc.id}', this.value)" title="账号级重进间隔；每台按自己的上次探针独立计时">${reentryOptionsHtml}</select>`;

    // 名下云手机：沿用移动爱家 / 移动云电脑的 vm-device-item + pill 控件样式。
    // 按用户要求不再渲染查看/开机/重启/关机按钮，只保留状态与保活参数。
    const deviceRowsHtml = phones.map(p => {
      const pid = String(p.phoneId || '').replace(/[^A-Za-z0-9_-]/g, '');
      if (!pid) return '';
      const isPrimary = pid === String(activePhoneId);
      const phoneName = p.phoneName || pid;
      const spec = p.specification?.name || '';
      const meal = p.setMeal?.title || '';
      // 型号：优先规格+套餐；列表尚未补齐时用手机名兜底，保证 phoneId 后一定有型号。
      const modelParts = [spec, meal].filter(Boolean);
      const modelText = modelParts.length ? modelParts.join(' · ') : phoneName;
      const attrs = (p.attributes || []).map(a => a.value).filter(Boolean).slice(0, 3).join(' · ');
      const powerState = p.powerState || 'unknown';
      const powerLabel = powerState === 'running'
        ? '开机运行中'
        : (powerState === 'stopped' ? '云机已关机' : '状态未知');
      const powerClass = powerState === 'running'
        ? 'badge-online'
        : (powerState === 'stopped' ? 'badge-offline' : '');
      // 平台运行中但 H5 画面长期进不去：单独标记，避免被误认为“云机已关机”。
      const streamStuck = p.probe && p.probe.streamStuck === true;
      const platformUpdating = p.probe && p.probe.updating === true;
      const platformTypeArg = String(p.platformType || '1').replace(/[^0-9]/g, '') || '1';
      const trial = String(p.orderType || '').toUpperCase() === 'TRY';
      const endText = p.endTime ? String(p.endTime).slice(0, 10) : '';
      const planText = trial ? '试用' : (endText ? `有效期 ${endText}` : '');
      const planColor = trial ? 'var(--warning)' : 'var(--success)';
      return `
        <div class="vm-device-item" id="cp-item-${acc.id}-${pid}">
          <div class="vm-device-header">
            <div style="display: flex; flex-direction: column; min-width: 0; flex: 1;">
              <div style="display: flex; align-items: center; gap: 6px; min-width: 0;">
                <span style="color: var(--text-main); font-weight: 700; min-width: 0; text-overflow: ellipsis; overflow: hidden; white-space: nowrap;">${escapeHtml(phoneName)}</span>
                ${isPrimary ? '<span class="badge" style="font-size:9.5px;padding:0 5px;line-height:1.3;">当前</span>' : ''}
              </div>
            </div>
            <div style="display: flex; align-items: center; justify-content: flex-end; gap: 6px; flex-shrink: 0; flex-wrap: wrap;">
              <span class="badge ${powerClass}">${powerLabel}</span>
              ${platformUpdating ? '<span class="badge badge-warning" title="平台正在更新/升级云手机，完成后会自动复查">云机更新中</span>' : (streamStuck ? '<span class="badge badge-offline" title="平台仍在运行，但 H5 画面长期无法进入">画面卡死</span>' : '')}
              ${planText ? `<span style="font-size: 11.5px; font-weight: 600; color: ${planColor};">${escapeHtml(planText)}</span>` : ''}
              <button class="btn btn-sm btn-primary" style="padding: 2px 7px; font-size: 11px; flex-shrink: 0; white-space: nowrap;" onclick="launchCloudphoneWebView('${acc.id}', '${pid}')" title="在新窗口打开云手机实时画面并操作">🚀 打开</button>
              <button class="btn btn-sm" style="padding: 2px 7px; font-size: 11px; flex-shrink: 0; white-space: nowrap;" onclick="cloudphonePower('${acc.id}', 'reboot', '${pid}', '${platformTypeArg}')" title="人工重启云手机（需确认，不会自动执行）">🔄 重启</button>
            </div>
          </div>
          <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 2px; font-size: 11px; color: var(--text-muted); line-height: 1.5;">
            <span style="min-width: 0; word-break: break-all;">phoneId: ${escapeHtml(pid)}${modelText ? ` · ${escapeHtml(modelText)}` : ''}${attrs ? ` · ${escapeHtml(attrs)}` : ''}</span>
          </div>
          <div class="vm-device-footer">
            <div class="pill-btn-group">
              <span class="pill-toggle-btn ${keepClass}" title="保活总开关状态">⚡保活: ${keepText}</span>
              ${probeMode ? reentrySelectHtml : ''}
              <button type="button" class="pill-toggle-btn ${nativePillClass}" onclick="changeCloudphoneNativeKeepalive('${acc.id}', ${nativeMode ? 'false' : 'true'})" title="账号级原生 API 保活，影响该账号下所有云手机">🧠原生: ${nativeMode ? '开' : '关'}</button>
            </div>
          </div>
        </div>`;
    }).join('');

    // 监视区：逐台展示当前动作、上次探针、周期、下次到期与最近结果。
    const monitorRowsHtml = phones.map(p => {
      const pid = String(p.phoneId || '').replace(/[^A-Za-z0-9_-]/g, '');
      if (!pid) return '';
      const phoneName = p.phoneName || pid;
      const probe = p.probe || null;
      const powerState = p.powerState || 'unknown';
      let action = '未运行';
      let actionColor = 'var(--text-muted)';
      if (nativeMode) {
        if (probe?.updating) { action = '云机更新中，等待平台完成'; actionColor = 'var(--warning)'; }
        else if (powerState === 'running') { action = '原生 API 保活中'; actionColor = 'var(--success)'; }
        else if (powerState === 'stopped') { action = '已关机，等待下次拉起'; actionColor = 'var(--warning)'; }
        else { action = '等待首次探针'; }
      } else if (sessionState === 'login_required') {
        action = '需要重新登录';
        actionColor = 'var(--warning)';
      } else {
        action = '未启用原生保活';
        actionColor = 'var(--warning)';
      }
      const lastProbeText = probe?.lastProbeAt
        ? new Date(probe.lastProbeAt).toLocaleString('zh-CN', { hour12: false })
        : '暂无';
      const nextAt = Number(probe?.nextProbeAt || 0);
      const nextText = nextAt
        ? (nextAt <= Date.now() ? '即将开始' : `${Math.max(1, Math.round((nextAt - Date.now()) / 60000))} 分钟后`)
        : '等待首次探针';
      const recovered = String(probe?.progressBeforePrepare) === '1';
      // 浏览器保活已隐藏：非原生账号不再展示浏览器探针结果。
      const probeLabel = !nativeMode
        ? '未启用原生保活'
        : (probe?.platformConfirmed ? '平台已确认' : (probe?.lastAttemptAt ? '平台未确认' : '未探针'));
      const tokenText = p.tokenReady
        ? `token 已记录${p.tokenCapturedAt ? ' ' + new Date(p.tokenCapturedAt).toLocaleTimeString() : ''}`
        : '';
      const probeMessage = probe?.message ? escapeHtml(probe.message) : '';
      const lastVisitedText = p.lastVisitedAt
        ? `上次进入 ${new Date(p.lastVisitedAt * 1000).toLocaleTimeString()}`
        : '';
      return `
        <div style="border-bottom: 1px dashed var(--border); padding: 6px 0;">
          <div style="font-size: 12px; font-weight: 600; color: var(--text-main);">${escapeHtml(phoneName)}</div>
          <div style="font-size: 11.5px; color: var(--text-secondary); display: flex; gap: 10px; flex-wrap: wrap;">
            <span>当前动作：<b style="color: ${actionColor};">${action}</b></span>
            <span>上次探针：${lastProbeText}</span>
            <span>周期：${reentryMinutes} 分钟</span>
            <span>下次：${nextText}</span>
          </div>
          <div style="font-size: 11px; color: var(--text-muted); margin-top: 2px;">
            ${probeLabel}${tokenText ? ' · ' + tokenText : ''}${recovered ? ' · 上次检测到已关机，已原生 API 拉起' : ''}${lastVisitedText ? ' · ' + escapeHtml(lastVisitedText) : ''}${probeMessage ? ' · ' + probeMessage : ''}
          </div>
        </div>`;
    }).join('');

    // 【2026-10-31 用户要求】移动云手机隐藏浏览器保活，界面只呈现原生 API（Node 直连）状态。
    const modeBadgeText = isKeepAliveOn
      ? (nativeMode ? '🟢 原生 API 保活中' : '⚪ 原生保活未开启')
      : '⚪ 全局保活已关闭';
    const modeBadgeColor = isKeepAliveOn && nativeMode ? 'var(--success)' : 'var(--text-muted)';

    const multiPhone = phones.length > 1;
    const deviceListBody = `
        <div style="display: flex; flex-direction: column; gap: 6px;">
          ${deviceRowsHtml || '<div style="font-size: 12px; color: var(--text-muted); text-align: center; padding: 8px;">正在获取列表；请稍候或点下方「刷新列表」</div>'}
        </div>`;
    const deviceListHtml = multiPhone
      ? `
      <div style="background: var(--bg-muted); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px;">
        <details ${isDetailsOpen(acc.id, 'cp-phones-v2', true) ? 'open' : ''} ontoggle="saveDetailsState('${acc.id}', 'cp-phones-v2', this.open)">
          <summary style="display: flex; justify-content: space-between; align-items: center; cursor: pointer; font-size: 12px; font-weight: 700; color: var(--text-secondary); gap: 8px; list-style: none; user-select: none;">
            <span>📱 名下云手机 (${phones.length}台)</span>
            <span style="display: flex; align-items: center; gap: 8px; font-weight: 600; color: ${modeBadgeColor};">
              ${modeBadgeText}
              <span style="font-size: 11px; color: var(--text-muted); font-weight: normal; white-space: nowrap;">点击收起/展开</span>
            </span>
          </summary>
          <div style="margin-top: 6px;">${deviceListBody}</div>
        </details>
      </div>`
      : `
      <div style="background: var(--bg-muted); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px;">
        <div style="font-size: 12px; font-weight: 700; color: var(--text-secondary); margin-bottom: 6px; display: flex; justify-content: space-between; gap: 8px;">
          <span>📱 名下云手机 (${phones.length}台)</span>
          <span style="font-weight: 600; color: ${modeBadgeColor};">${modeBadgeText}</span>
        </div>
        ${deviceListBody}
      </div>`;

    const monitorDetailsHtml = `
      <details class="features-box" ${isDetailsOpen(acc.id, 'cp-monitor-v2', true) ? 'open' : ''} ontoggle="saveDetailsState('${acc.id}', 'cp-monitor-v2', this.open)">
        <summary style="display: flex; justify-content: space-between; align-items: center; cursor: pointer; font-size: 12.5px; font-weight: 700; color: var(--text-secondary); user-select: none; gap: 6px;">
          <span style="color: var(--accent); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">📱 云手机原生保活监视</span>
          <span style="font-size: 11px; color: var(--text-muted); font-weight: normal; flex-shrink: 0; white-space: nowrap;">点击收起/展开</span>
        </summary>
        <div style="color: var(--text-secondary); line-height: 1.7; display: flex; flex-direction: column; gap: 3px;">
          ${monitorRowsHtml || '<div style="font-size: 12px; color: var(--text-muted);">暂无名下云手机</div>'}
          <div style="font-size: 11.5px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">账号汇总: <b style="color: var(--text-main);">${escapeHtml(sessionMessage)}</b> · 周期: <b>${reentryMinutes} 分钟</b></div>
          <div style="font-size: 11px; color: var(--text-muted);">${escapeHtml(activityText)} · ${hasSavedSession ? '登录态已加密保存' : '首次登录后加密保存'}</div>
          ${probeOverdue ? `<span class="badge badge-offline">${probeOverdue} 台超 20h</span>` : ''}
          ${probeStuck ? `<span class="badge badge-offline">${probeStuck} 台持续失败需人工</span>` : ''}
          ${probe?.paused ? '<span class="badge">已暂停（查看/登录中）</span>' : ''}
          ${probeBlocked ? `<span class="badge badge-offline">${escapeHtml(probeBlocked === 'session_expired' ? '登录态失效，等待重新登录' : probeBlocked)}</span>` : ''}
        </div>
      </details>`;

    const togglesHtml = `
      <details class="features-box" ${isDetailsOpen(acc.id, 'cp-features-v4', true) ? 'open' : ''} ontoggle="saveDetailsState('${acc.id}', 'cp-features-v4', this.open)">
        <summary style="display: flex; justify-content: space-between; align-items: center; cursor: pointer; font-size: 12.5px; font-weight: 700; color: var(--text-secondary); user-select: none; gap: 6px;">
          <span style="min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">⚙️ 原生保活开关<span class="badge" style="margin-left:6px;${nativeMode ? 'background:#ecfdf5;color:#166534;border:1px solid #bbf7d0;' : 'background:var(--bg-muted);color:var(--text-muted);border:1px solid var(--border);'}">${nativeMode ? '原生 API' : '未开启'}</span></span>
          <span style="font-size: 11px; color: var(--text-muted); font-weight: normal; flex-shrink: 0; white-space: nowrap;">点击收起/展开</span>
        </summary>
        <div style="display: flex; flex-direction: column; gap: 8px; margin-top: 8px;">
          <div class="feature-row">
            <span title="由 Node 直接调用平台接口做日常拉起；不常驻浏览器。登录/查看仍用浏览器。">🧠 原生 API 保活（Node 直连）</span>
            <label class="switch">
              <input type="checkbox" ${nativeMode ? 'checked' : ''} ${hasSavedSession ? '' : 'disabled'} onchange="changeCloudphoneNativeKeepalive('${acc.id}', this.checked)">
              <span class="slider"></span>
            </label>
          </div>
          <div class="feature-row"><span>💓 探针周期</span><span style="font-size: 12px; font-weight: 600; color: var(--text-secondary);">${reentryMinutes} 分钟</span></div>
          <div class="feature-row"><span>🔐 登录态</span><span style="font-size: 11.5px; color: ${hasSavedSession ? '#166534' : '#9a3412'};">${hasSavedSession ? '已加密保存' : '未登录'}</span></div>
        </div>
      </details>`;

    // 【2026-10-31 用户要求】移动云手机隐藏浏览器保活：不再渲染浏览器保活设置面板
    // （会话巡检间隔 / 轮换停留 / 独立重进），卡片只保留原生 API（Node 直连）开关。

    const primaryActionHtml = probeMode
      ? `<button class="btn btn-tool" onclick="triggerCloudphoneProbe('${acc.id}')" title="立即把该账号待重进的云手机加入队列">🔁 立即重进</button>`
      : `<button class="btn btn-tool" onclick="reconnectCloudphone('${acc.id}')" title="无头重连，保留已保存的登录态；不会切换到有头浏览器">🔄 重连</button>`;

    const actionsHtml = `
      <div class="card-actions">
        <div class="card-action-tools" style="grid-template-columns: repeat(auto-fit, minmax(80px, 1fr));">
          ${primaryActionHtml}
          <button class="btn btn-tool" onclick="refreshCloudphonePhones('${acc.id}')" title="重新拉取名下云手机列表">🔄 刷新列表</button>
          <button class="btn btn-tool" onclick="launchCloudphoneSession('${acc.id}')" title="面板内短信重新登录；不会打开可见浏览器">📲 重新登录</button>
        </div>
      </div>`;

    card.innerHTML = `
      <div class="card-top">
        <div class="account-main-info">
          <div class="account-avatar" id="acc-avatar-${acc.id}">${escapeHtml((displayName || '云')[0].toUpperCase())}</div>
          <div class="account-name-block">
            <div class="account-name-row">
              <span class="account-name-text ${isEditingThis ? 'hidden' : ''}" id="acc-name-text-${acc.id}" onclick="startInlineEditName('${acc.id}')" title="点击直接修改账号备注">
                <span class="name-label" id="acc-name-val-${acc.id}">${escapeHtml(displayName)}</span>
                <span class="name-edit-icon" title="点击直接修改备注">✏️</span>
              </span>
              <input type="text" class="inline-name-input ${isEditingThis ? '' : 'hidden'}" id="acc-name-input-${acc.id}" value="${escapeHtml(displayName)}" onkeydown="handleInlineNameKey(event, '${acc.id}')" onblur="saveInlineName('${acc.id}')" maxlength="30">
            </div>
            <div class="account-phone">
              <span>${escapeHtml(acc.user || '')}</span>
              <span class="badge" style="background:#ffedd5;color:#9a3412;border:1px solid #fed7aa;">移动云手机</span>
              <span class="badge" style="background:${nativeMode ? '#ecfdf5' : 'var(--bg-muted)'};color:${nativeMode ? '#166534' : 'var(--text-muted)'};border:1px solid ${nativeMode ? '#bbf7d0' : 'var(--border)'};">${nativeMode ? '原生 API' : '原生保活未开'}</span>
            </div>
            <div style="margin-top: 4px; font-size: 11px; color: var(--text-secondary); display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
              <span class="badge ${phoneStatusClass}" title="${powerStateTitle}">${phoneStatusText}</span>
              <span style="min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(sessionMessage)}</span>
            </div>
          </div>
        </div>
        <div style="display: flex; gap: 4px; align-items: center; flex-shrink: 0;">
          <button class="btn btn-sm" onclick="startInlineEditName('${acc.id}')" title="修改账号备注">✏️</button>
          <button class="btn btn-sm btn-danger" onclick="deleteAccount('${acc.id}')" title="删除云手机租户">🗑️</button>
        </div>
      </div>

      ${deviceListHtml}
      ${monitorDetailsHtml}
      ${togglesHtml}
      ${actionsHtml}
    `;
    return card;
  }

  if (isEcloud) {
    // ====================================================
    // 📡 移动公众云电脑专属卡片呈现
    // ----------------------------------------------------
    // 版式参考移动爱家卡片（用户要求），但**渲染函数与数据字段完全独立**：
    // 主机主键是 instanceId、状态来自 desktop.keepAliveView（后端现算）、
    // 保活分层为 L1/L2/L3。任何一处复用移动爱家的模块都会破坏"机制与日志不重叠"。
    // ====================================================
    const desktops = acc.desktops || m.desktops || [];
    const desktopsCountText = desktops.length > 0 ? `名下云主机 (${desktops.length}台)` : '云主机';

    const isGlobalKeepAliveOff = f.keepAlive === false;

    let ecMultiStatusBadge = '';
    if (isGlobalKeepAliveOff) {
      ecMultiStatusBadge = `<span style="color: var(--text-muted); font-weight: 600;">⚪ 全局保活已关闭</span>`;
    } else {
      const anyKeepOn = desktops.some(d => d.keepaliveEnabled !== false);
      const allKeepOn = desktops.every(d => d.keepaliveEnabled !== false);
      if (allKeepOn && desktops.length > 1) {
        ecMultiStatusBadge = `<span style="color: var(--success); font-weight: 600;">🟢 全量多机保活已激活</span>`;
      } else if (anyKeepOn) {
        ecMultiStatusBadge = `<span style="color: var(--accent); font-weight: 600;">🟡 按单机策略保活中</span>`;
      } else {
        ecMultiStatusBadge = `<span style="color: var(--text-muted); font-weight: 600;">⚪ 单机保活已全关</span>`;
      }
    }

    // 【2026-09-24 用户要求】原「侧车 ready / 引擎离线」小徽章已从卡片移除。
    // 侧车进程状态改为落日志流（ecloud_client.js 的 engine.on('exit') 会写错误日志）。
    // 【2026-09-24 用户要求·第三轮】账号级状态徽章（保活在线 / 部分降级 / 待短信验证 / 离线待机）
    // 亦已随「保活在线 logo」一并删除 —— 在线口径改由日志流承载，卡片不再重复声明。

    let desktopsHtml = '';
    if (desktops.length > 0) {
      desktopsHtml = `
        <div style="background: var(--bg-muted); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px;">
          <div style="font-size: 12px; font-weight: 700; color: var(--text-secondary); margin-bottom: 6px; display: flex; justify-content: space-between;">
            <span>🖥️ ${desktopsCountText}</span>
            <span id="acc-multi-status-${acc.id}">${ecMultiStatusBadge}</span>
          </div>
          <div style="display: flex; flex-direction: column; gap: 6px;">
            ${desktops.map(d => {
              const iid = String(d.instanceId || '');
              const isKeepaliveOn = d.keepaliveEnabled !== false;

              // 【2026-09-28 修订】状态徽章改用**合成判定**（保留 keepAliveView.powerState）：
              //   依据优先级 = 在线时长探测(NO_UPTIME ⇒ 已关机) > 平台操作表(powerOnEnable) > 平台状态。
              //   单一信号都不可全信（实测：平台状态会滞后数小时；09-26 关机后"在线时长"还能继续计时）。
              //   title 里如实标注依据来源与平台原始 resourceStatus，便于对不上时排查。
              const view = d.keepAliveView || null;
              const powerState = String((view && view.powerState) || d.powerState || '').toLowerCase();
              const powerEvidence = (view && view.powerEvidence) || '平台状态';
              const statusRaw = escapeHtml(String(d.resourceStatus || '—'));
              const powerBadge = powerState === 'on'
                ? `<span class="badge badge-online" title="依据：${escapeHtml(powerEvidence)}；平台原始 resourceStatus: ${statusRaw}">运行中</span>`
                : (powerState === 'off'
                  ? `<span class="badge badge-offline" title="依据：${escapeHtml(powerEvidence)}；平台原始 resourceStatus: ${statusRaw}">已关机</span>`
                  : `<span class="badge" style="background:var(--bg-muted);color:var(--text-muted);border:1px solid var(--border-strong);" title="尚未取到运行状态（getDesktopStatus 未返回）">状态未知</span>`);
              const autoBootError = String((view && view.autoBootError) || '');
              const autoBootFailBadge = (powerState === 'off' && autoBootError)
                ? `<span class="badge badge-offline" title="自动开机失败：${escapeHtml(autoBootError)}">开机失败</span>`
                : '';

              // instanceId 很长（CCA-<32hex>）且整行会被 ellipsis 截断 ⇒ 悬停用 title 给出完整文本
              const iidLineText = `instanceId: ${iid || '—'}`;

              let keepClass = isKeepaliveOn ? 'pill-on-keepalive' : 'pill-off-keepalive';
              let keepText = isKeepaliveOn ? '开' : '关';
              if (isGlobalKeepAliveOff && isKeepaliveOn) {
                keepClass = 'pill-paused';
                keepText = '待命(总关)';
              }

              return `
                <div class="vm-device-item" id="ec-item-${acc.id}-${escapeHtml(iid)}">
                  <div class="vm-device-header">
                    <div style="display: flex; flex-direction: column; min-width: 0; flex: 1;">
                      <div style="display: flex; align-items: center; gap: 6px; overflow: hidden; white-space: nowrap;">
                        <span style="font-size: 12px; color: var(--text-main); font-weight: 700; text-overflow: ellipsis; overflow: hidden; white-space: nowrap;">${escapeHtml(d.machineName || '移动公众云电脑')}</span>
                        ${d.originCompanyCode ? `<span class="badge" style="background:#f0fdf4;color:#166534;border:1px solid #bbf7d0;font-size:9.5px;padding:0 5px;line-height:1.3;">${escapeHtml(d.originCompanyCode)}</span>` : ''}
                      </div>
                      <!-- instanceId 过长：整行省略号截断，鼠标悬停显示完整 ID -->
                      <div title="${escapeHtml(iidLineText)}" style="font-size: 11px; color: var(--text-muted); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(iidLineText)}</div>
                    </div>
                    <div style="display: flex; align-items: center; gap: 6px; flex-shrink: 0;">
                      ${powerBadge}
                      ${autoBootFailBadge}
                    </div>
                  </div>
                  <div class="vm-device-footer">
                    <div class="pill-btn-group">
                      <button type="button" class="pill-toggle-btn ${keepClass}" id="pill-keep-${acc.id}-${escapeHtml(iid)}" onclick="toggleVmFeature('${acc.id}', '${escapeHtml(iid)}', 'keepaliveEnabled', ${!isKeepaliveOn})" title="单台云电脑独立保活开关">⚡保活: ${keepText}</button>
                      <select class="pill-select" id="pill-interval-${acc.id}-${escapeHtml(iid)}" onchange="changeVmInterval('${acc.id}', '${escapeHtml(iid)}', this.value)" title="单台云电脑独立保活周期设置">
                        <option value="" ${!d.keepaliveInterval ? 'selected' : ''}>⏱️继承默认</option>
                        <option value="300" ${d.keepaliveInterval == 300 ? 'selected' : ''}>⏱️5分钟</option>
                        <option value="600" ${d.keepaliveInterval == 600 ? 'selected' : ''}>⏱️10分钟</option>
                        <option value="900" ${d.keepaliveInterval == 900 ? 'selected' : ''}>⏱️15分钟</option>
                        <option value="1800" ${d.keepaliveInterval == 1800 ? 'selected' : ''}>⏱️30分钟</option>
                      </select>
                      <!-- 【2026-09-28】单机自动开机守护开关：与账号级 features.autoBoot 构成双重把关
                           （沿用移动爱家设计；被平台强制关机后由守护自动拉起）。 -->
                      <button type="button" class="pill-toggle-btn ${d.autoBootEnabled !== false ? 'pill-on-keepalive' : 'pill-off-keepalive'}" id="pill-autoboot-${acc.id}-${escapeHtml(iid)}" onclick="toggleVmFeature('${acc.id}', '${escapeHtml(iid)}', 'autoBootEnabled', ${d.autoBootEnabled === false})" title="单台云电脑独立自动开机守护（需账号级「🛡️ 自动开机守护」同时开启；被平台强制关机后自动拉起，同机 10 分钟冷却）">🛡️守护: ${d.autoBootEnabled !== false ? '开' : '关'}</button>
                      <!-- 【2026-09-28】开机按钮接入：真实的平台 operate=available 通道（真机验证可受理）。
                           常驻可点（能力可见）；平台认为机器在运行时点击会得到平台原话的如实拒绝
                           （"当前状态为已开机，不允许进行如下操作:开机"），不会产生任何副作用。 -->
                      <button type="button" class="pill-toggle-btn pill-action-boot" id="pill-boot-${acc.id}-${escapeHtml(iid)}" onclick="bootEcloudDesktop('${acc.id}', '${escapeHtml(iid)}', '${escapeHtml(d.machineName || '')}')" title="${escapeHtml((view && view.powerOnHint) ? `平台开机操作提示：${view.powerOnHint}` : '通过平台官方 operate 通道开机（真机验证可受理；受理后约数十秒进入运行中）')}">🖥️ 开机</button>
                    </div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      `;
    } else {
      desktopsHtml = `<div style="font-size: 12px; color: var(--text-muted); text-align: center; padding: 8px; background:var(--bg-muted); border-radius:6px; border:1px solid var(--border);">暂未拉取到名下云主机，点击下方「同步桌面」自动拉取</div>`;
    }

    // 【2026-09-25 用户要求·第七轮】本栏目已更名为「名下云主机」，与移动爱家列表标题统一口径
    //（旧名见 git 历史，此处不再复述，避免注释措辞撞到"不得出现旧名"的反向断言）。
    // 说明留在 JS 注释里、不进 HTML 模板 —— 放进模板会变成真实 HTML 注释混在 DOM 中，
    // 也会让"反向断言扫到散文注释"的老问题复现（见回归网教训：注释措辞会撞自己的静态断言）。
    card.innerHTML = `
      <div class="card-top">
        <div class="account-main-info">
          <div class="account-avatar" id="acc-avatar-${acc.id}">${(displayName)[0].toUpperCase()}</div>
          <div class="account-name-block">
            <div class="account-name-row">
              <span class="account-name-text ${isEditingThis ? 'hidden' : ''}" id="acc-name-text-${acc.id}" onclick="startInlineEditName('${acc.id}')" title="点击直接修改账号备注">
                <span class="name-label" id="acc-name-val-${acc.id}">${escapeHtml(displayName)}</span>
                <span class="name-edit-icon" title="点击直接修改备注">✏️</span>
              </span>
              <input type="text" class="inline-name-input ${isEditingThis ? '' : 'hidden'}" id="acc-name-input-${acc.id}" value="${escapeHtml(displayName)}" onkeydown="handleInlineNameKey(event, '${acc.id}')" onblur="saveInlineName('${acc.id}')" maxlength="30">
            </div>
            <div class="account-phone">
              <span>${fullPhone}</span>
              <span class="badge" style="background:#e0f2fe;color:var(--accent);border:1px solid #bae6fd;">移动公众</span>
            </div>
          </div>
        </div>
        <div style="display: flex; gap: 4px; align-items: center; flex-shrink: 0;">
          <button class="btn btn-sm" onclick="editAccount('${acc.id}')" title="编辑移动公众账号">✏️</button>
          <button class="btn btn-sm btn-danger" onclick="deleteAccount('${acc.id}')" title="删除账号">🗑️</button>
        </div>
      </div>

      <!-- 🖥️ 名下云主机列表 -->
      ${desktopsHtml}

      <!-- 📡 移动公众专属：逐台保活监视（原先的 L1/L2/L3 分层总览条已按用户要求移入日志流） -->
      <!-- 【2026-09-24 用户要求·第三轮】账号级「保活在线」徽章已删除，
           本板块改为**可点击收起/展开**，折叠状态按账号持久化（与其它折叠盒同机制）。 -->
      <!-- 【2026-09-25 用户要求·第七轮】标题尾部那条「· xxx」后缀已按用户要求删掉，只留
           平台名 + 板块名，与移动爱家标题风格对齐（旧后缀原文见 git 历史与测试注释，此处不复述，
           否则会撞到"后缀必须删除"的反向断言）。删的只是**标题后缀文字**，
           "分层明细走日志流"这条事实与实现完全不变。 -->
      <details class="features-box" ${isDetailsOpen(acc.id, 'ec-monitor') ? 'open' : ''} ontoggle="saveDetailsState('${acc.id}', 'ec-monitor', this.open)">
        <summary style="display: flex; justify-content: space-between; align-items: center; cursor: pointer; font-size: 12.5px; font-weight: 700; color: var(--text-secondary); user-select: none; gap: 6px;">
          <span style="color: var(--accent); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">📡 移动公众 保活监视</span>
          <span style="font-size: 11px; color: var(--text-muted); font-weight: normal; flex-shrink: 0; white-space: nowrap;">点击收起/展开</span>
        </summary>
        <div style="color: var(--text-secondary); line-height: 1.7; display: flex; flex-direction: column; gap: 3px;">
          <div id="acc-ec-mon-actions-${acc.id}" style="display: flex; flex-direction: column;">
            ${buildEcloudDesktopMonitorHtml(acc)}
          </div>
          <div id="acc-active-info-${acc.id}" style="font-size: 11.5px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">账号汇总: <b style="color: var(--text-main);">${escapeHtml(m.lastHeartbeatResult || '保活巡检待命')}</b> · 周期: <b>${buildIntervalOverviewText(acc)}</b></div>
          <!-- 【2026-09-24 用户要求】原卡片底部的免责说明框已删除（卡片只留逐台状态）。
               口径前移到日志流：ecloud_client.js 的 _logLayerSummary() 每轮都会附带
               「说明: L1/L2 是 HTTP 层探针，成功不代表云电脑不会被关机」。 -->
        </div>
      </details>

      <!-- ⚙️ 分层自动化保活开关（独立于另两平台的分层命名） -->
      <details class="features-box" ${isDetailsOpen(acc.id, 'features-v4') ? 'open' : ''} ontoggle="saveDetailsState('${acc.id}', 'features-v4', this.open)">
        <summary style="display: flex; justify-content: space-between; align-items: center; cursor: pointer; font-size: 12.5px; font-weight: 700; color: var(--text-secondary); user-select: none; gap: 6px;">
          <span style="min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">⚙️ 分层自动化保活开关</span>
          <span style="font-size: 11px; color: var(--text-muted); font-weight: normal; flex-shrink: 0; white-space: nowrap;">点击收起/展开</span>
        </summary>
        <div style="display: flex; flex-direction: column; gap: 8px; margin-top: 8px;">
          <!-- 【2026-09-28 用户要求】🛡️ 自动开机守护置于最前且**默认开启**：
               平台存在约 48 小时强制关机策略（真机实证两次），HTTP 保活拦不住 —— 拦不住就自动恢复。
               双开关（本开关 + 单机「🛡️守护」，均默认开启）+ 同机 10 分钟冷却。
               ⚠️ 口径一刀切默认开（与 ecloud_client 的 !== false 同源，公众版无底座分叉）；
               本区**不得**引用移动爱家的 _ydpcVendors —— 该变量只在爱家分支内声明，
               在此求值会 ReferenceError 中断整张卡片渲染（2026-09-28 修复）。 -->
          <div class="feature-row">
            <span title="被平台强制关机后自动拉起（双开关：本开关 + 单机「🛡️守护」；同机 10 分钟冷却）。平台存在约 48 小时强制关机策略，HTTP 保活无法阻止，本守护负责自动恢复。默认开启，不需要可关闭。">🛡️ 自动开机守护</span>
            <label class="switch">
              <input type="checkbox" ${f.autoBoot !== false ? 'checked' : ''} onchange="toggleFeature('${acc.id}', 'autoBoot', this.checked)">
              <span class="slider"></span>
            </label>
          </div>
          <div class="feature-row">
            <span title="账号级保活总开关：关闭后本账号 L1/L2 全部分层保活暂停">⚡ 账号级保活总开关</span>
            <label class="switch">
              <input type="checkbox" ${f.keepAlive !== false ? 'checked' : ''} onchange="toggleFeature('${acc.id}', 'keepAlive', this.checked)">
              <span class="slider"></span>
            </label>
          </div>
          <div class="feature-row">
            <span title="L1 账号态保活：USER_GET_INFO / USER_GET_DEVICE_INFO / PROBE_QKK_BATCHPUSH（三态，未判定时不重登）">🧩 L1 账号态保活</span>
            <label class="switch">
              <input type="checkbox" ${f.ecloudL1AccountKeep !== false ? 'checked' : ''} onchange="toggleFeature('${acc.id}', 'ecloudL1AccountKeep', this.checked)">
              <span class="slider"></span>
            </label>
          </div>
          <div class="feature-row">
            <span title="L2 桌面登记保活：desktopUptime 逐台登记">🧩 L2 桌面登记保活</span>
            <label class="switch">
              <input type="checkbox" ${f.ecloudL2DesktopReg !== false ? 'checked' : ''} onchange="toggleFeature('${acc.id}', 'ecloudL2DesktopReg', this.checked)">
              <span class="slider"></span>
            </label>
          </div>
        </div>
      </details>

      <!-- 快捷操作区 -->
      <div class="card-actions">
        <div class="card-action-tools" style="grid-template-columns: repeat(auto-fit, minmax(80px, 1fr));">
          <button class="btn btn-tool" onclick="triggerEcloudKeepalive('${acc.id}')" title="立即执行一次 L1 + L2 保活巡检（与自动巡检同一条代码路径）">💓 立即保活</button>
          <button class="btn btn-tool" onclick="syncEcloudDesktops('${acc.id}')" title="重新拉取名下云主机列表">🔄 同步桌面</button>
          <button class="btn btn-tool" onclick="switchPlatformFilter('ecloud'); showToast('已切换到移动公众独立日志流', 'info')" title="只查看移动公众自己的日志流（与另两平台隔离）">📄 看本平台日志</button>
        </div>
      </div>
    `;

    return card;
  }

  if (isYdpc) {
    // ====================================================
    // 📱 移动云电脑专属卡片呈现
    // ====================================================
    const typeBadge = acc.accountType === 'sub'
      ? `<span class="badge" style="background:var(--bg-muted);color:var(--text-secondary);border:1px solid var(--border-strong);">独立子账号</span>`
      : `<span class="badge" style="background:#fef3c7;color:var(--warning);border:1px solid #fde68a;">和家亲主账号</span>`;
    const ydpcAuthBlocked = acc.stats?.ydpcAuthFatal === true && Number(acc.stats?.ydpcAuthBlockedUntil) > Date.now();
    const ydpcAuthBadge = ydpcAuthBlocked
      ? `<span class="badge badge-danger" style="cursor:pointer;" title="${escapeHtml(String(acc.stats?.lastYdpcAuthError || '需要重新验证'))}" onclick="editAccount('${acc.id}')">⚠️ SOHO 登录失效</span>`
      : '';

    const vms = acc.vms || m.vms || [];

    // ══════════════════════════════════════════════════════════════════════════
    // 【2026-09-26】底座画像：SCG（深信服）与 ZTE 是**两条不同的保活底座**
    // ══════════════════════════════════════════════════════════════════════════
    // 为什么必须分叉：SCG 的材料里**没有** cagIp / connectStr，它走的是
    // firm-auth 的 scgIp/scgTcpPort/scAuthCode → 裸 TCP → auth 包 → 同 socket 升 TLS
    // → trunk 帧 + SPICE 通道认证。由此产生两条**不能再用 ZTE 文案盖过去**的事实：
    //   ① SCG 开机走 **CEM 官方通道**（2026-09-26 真机验证通过：getConnectInfo 触发开机
    //      + readyStatus 轮询；与保活的 CEM 控制面同一套已获批端点与材料）；
    //   ② SCG 不走 CAG 握手（它没有 cagIp）⇒ 控制面保活对 SCG 只剩 SOHO 心跳。
    // 判据只用后端 refreshVms 已持久化的 vm.vendor / vm.vendorName，前端**不自行嗅探**
    // （猜测过的代价见 app/ydpc/product_route.js 的注释：真 SCG 机被硬判成 ZTE 盲拨）。
    // 混挂多底座时一律降级为中性文案 —— 宁可少说，不可说错。
    const _ydpcVendors = Array.from(new Set(
      vms.map(v => String((v && v.vendor) || '').toUpperCase()).filter(Boolean)
    ));
    const _ydpcAllScg = vms.length > 0 && _ydpcVendors.length === 1 && _ydpcVendors[0] === 'SCG';
    const _ydpcAllZte = vms.length > 0 && _ydpcVendors.length === 1 && _ydpcVendors[0] === 'ZTE';
    const _ydpcMixedBase = _ydpcVendors.length > 1;
    const _ydpcBaseLabel = _ydpcAllScg ? '深信服 SCG'
      : (_ydpcAllZte ? '中兴 ZTE' : (_ydpcMixedBase ? '混合底座（逐台判定）' : '底座未判定'));
    const _ydpcBaseChipStyle = _ydpcAllScg
      ? 'background:#f0fdfa;color:#0f766e;border:1px solid #99f6e4;'
      : (_ydpcAllZte
        ? 'background:#f5f3ff;color:#6d28d9;border:1px solid #ddd6fe;'
        : 'background:var(--bg-muted);color:var(--text-muted);border:1px solid var(--border-strong);');
    const _ydpcBaseNote = _ydpcAllScg
      ? 'SCG 数据面：裸 TCP → auth 包 → 同 socket 升 TLS → trunk 帧 + SPICE 通道认证（材料取自 firm-auth 的 scgIp/scAuthCode；无 cagIp / connectStr）'
      : (_ydpcAllZte
        ? 'ZTE 数据面：按内层主机地址族分流 —— IPv6 走 raw ZTEC，IPv4 走 TLS+CAGMux+SPICE'
        : '各机底座不同，数据面通道**逐台**判定（见下方每台机器行）');
    /** 单机是否 SCG 底座（只读后端已持久化的 vendor，不外推） */
    const _isScgVm = (v) => String((v && v.vendor) || '').toUpperCase() === 'SCG';

    const vmsCountText = vms.length > 0 ? `名下云主机 (${vms.length}台)` : '云主机';

    const isAllYdpcChannelsOff = f.controlPlaneKeepalive === false && f.mqttKeepAlive === false && f.dataPlaneKeepalive === false;
    const isGlobalKeepAliveOff = f.keepAlive === false || isAllYdpcChannelsOff;

    let ydpcMultiStatusBadge = '';
    if (isGlobalKeepAliveOff) {
      ydpcMultiStatusBadge = `<span style="color: var(--text-muted); font-weight: 600;">⚪ 全局保活已关闭</span>`;
    } else {
      const anyKeepOn = vms.some(v => v.keepaliveEnabled !== false);
      const allKeepOn = vms.every(v => v.keepaliveEnabled !== false);
      if (allKeepOn && vms.length > 1) {
        ydpcMultiStatusBadge = `<span style="color: var(--success); font-weight: 600;">🟢 全量多机保活已激活</span>`;
      } else if (anyKeepOn) {
        ydpcMultiStatusBadge = `<span style="color: var(--accent); font-weight: 600;">🟡 按单机策略保活中</span>`;
      } else {
        ydpcMultiStatusBadge = `<span style="color: var(--text-muted); font-weight: 600;">⚪ 单机保活已全关</span>`;
      }
    }

    let vmsHtml = '';
    if (vms.length > 0) {

      vmsHtml = `
        <div style="background: var(--bg-muted); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px;">
          <div style="font-size: 12px; font-weight: 700; color: var(--text-secondary); margin-bottom: 6px; display: flex; justify-content: space-between;">
            <span>🖥️ ${vmsCountText}</span>
            <span id="acc-multi-status-${acc.id}">${ydpcMultiStatusBadge}</span>
          </div>
          <div style="display: flex; flex-direction: column; gap: 6px;">
            ${vms.map(vm => {
              const statusStr = String(vm.vmStatus || vm.vmStatusShow || '');
              const isRunning = statusStr.includes('运行') || vm.vmStatus === 1 || vm.vmStatusCode === 1;
              const cpuClean = vm.cpu ? String(vm.cpu).replace(/核+$/g, '') : '';
              const memClean = vm.memory ? String(vm.memory).replace(/[Gg]+$/g, '') : '';
              const specSuffix = (cpuClean && memClean) ? ` · ${cpuClean}核/${memClean}G` : (cpuClean ? ` · ${cpuClean}核` : (memClean ? ` · ${memClean}G` : ''));
              const isKeepaliveOn = vm.keepaliveEnabled !== false;
              const usid = String(vm.userServiceId || '');

              let keepClass = isKeepaliveOn ? 'pill-on-keepalive' : 'pill-off-keepalive';
              let keepText = isKeepaliveOn ? '开' : '关';
              if (isGlobalKeepAliveOff && isKeepaliveOn) {
                keepClass = 'pill-paused';
                keepText = '待命(总关)';
              }

              return `
                <div class="vm-device-item" id="vm-item-${acc.id}-${usid}">
                  <div class="vm-device-header">
                    <div style="display: flex; flex-direction: column; min-width: 0; flex: 1;">
                      <div style="display: flex; align-items: center; gap: 6px; overflow: hidden; white-space: nowrap;">
                        <span style="color: var(--text-main); font-weight: 700; text-overflow: ellipsis; overflow: hidden; white-space: nowrap;">${escapeHtml(vm.vmName || '移动云电脑')}</span>
                        ${vm.vendorName ? `<span class="badge" style="background:#f0fdf4;color:#166534;border:1px solid #bbf7d0;font-size:9.5px;padding:0 5px;line-height:1.3;">${escapeHtml(vm.vendorName)}</span>` : ''}
                      </div>
                      <span style="font-size: 11px; color: var(--text-muted);">USID: ${usid}${specSuffix}</span>
                    </div>
                    <div style="display: flex; align-items: center; gap: 6px; flex-shrink: 0;">
                      <span class="badge ${isRunning ? 'badge-online' : 'badge-offline'}">${isRunning ? '运行中' : '已关机'}</span>
                      <span style="font-size: 11.5px; font-weight: 600; color: ${vm.durationMode === 'limited' ? 'var(--warning)' : 'var(--success)'};">${vm.remainText || '♾️ 永久'}</span>
                    </div>
                  </div>
                  <div class="vm-device-footer">
                    <div class="pill-btn-group">
                      <button type="button" class="pill-toggle-btn ${keepClass}" id="pill-keep-${acc.id}-${usid}" onclick="toggleVmFeature('${acc.id}', '${usid}', 'keepaliveEnabled', ${!isKeepaliveOn})" title="单台云电脑独立保活开关">⚡保活: ${keepText}</button>
                      <select class="pill-select" id="pill-interval-${acc.id}-${usid}" onchange="changeVmInterval('${acc.id}', '${usid}', this.value)" title="单台云电脑独立保活周期设置">
                        <option value="" ${!vm.keepaliveInterval ? 'selected' : ''}>⏱️继承默认</option>
                        <option value="300" ${vm.keepaliveInterval == 300 ? 'selected' : ''}>⏱️5分钟</option>
                        <option value="600" ${vm.keepaliveInterval == 600 ? 'selected' : ''}>⏱️10分钟</option>
                        <option value="900" ${vm.keepaliveInterval == 900 ? 'selected' : ''}>⏱️15分钟</option>
                        <option value="1800" ${vm.keepaliveInterval == 1800 ? 'selected' : ''}>⏱️30分钟</option>
                        <option value="3600" ${vm.keepaliveInterval == 3600 ? 'selected' : ''}>⏱️60分钟</option>
                      </select>
                      <!-- 【2026-09-23 新增】单机自动开机守护开关：与账号级 features.autoBoot 构成双重把关 -->
                      <!-- 【2026-09-26 恢复】SCG（深信服）底座开机已真机打通（CEM 通道：getConnectInfo 触发开机
                           + readyStatus 轮询，见 app/ydpc/scg_keepalive.js 的 cemBootVm），守护/开机控件恢复渲染。 -->
                      <button type="button" class="pill-toggle-btn ${(vm.autoBootEnabled !== undefined ? vm.autoBootEnabled !== false : _isScgVm(vm)) ? 'pill-on-keepalive' : 'pill-off-keepalive'}" id="pill-autoboot-${acc.id}-${usid}" onclick="toggleVmFeature('${acc.id}', '${usid}', 'autoBootEnabled', ${!(vm.autoBootEnabled !== undefined ? vm.autoBootEnabled !== false : _isScgVm(vm))})" title="单台云电脑独立自动开机守护（需账号级开关同时开启；SCG 机默认开、走 CEM 通道，ZTE 机默认关、走 CAG 通道）">🛡️守护: ${(vm.autoBootEnabled !== undefined ? vm.autoBootEnabled !== false : _isScgVm(vm)) ? '开' : '关'}</button>
                      ${!isRunning ? `<button type="button" class="pill-toggle-btn pill-action-boot" id="pill-boot-${acc.id}-${usid}" onclick="bootYdpcVm('${acc.id}', '${usid}', '${escapeHtml(vm.vmName || '')}')" title="${_isScgVm(vm) ? '通过 CEM 官方通道拉起这台云电脑（深信服底座 · 已真机验证）' : '通过 CAG 官方通道拉起这台云电脑'}">🖥️开机</button>` : ''}
                    </div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      `;
    } else {
      vmsHtml = `<div style="font-size: 12px; color: var(--text-muted); text-align: center; padding: 8px; background:var(--bg-muted); border-radius:6px; border:1px solid var(--border);">暂未拉取到名下云主机，点击下方心跳或握手自动同步</div>`;
    }

    const primaryUsid = vms[0]?.userServiceId || '';

    card.innerHTML = `
      <div class="card-top">
        <div class="account-main-info">
          <div class="account-avatar" id="acc-avatar-${acc.id}">${(displayName)[0].toUpperCase()}</div>
          <div class="account-name-block">
            <div class="account-name-row">
              <span class="account-name-text ${isEditingThis ? 'hidden' : ''}" id="acc-name-text-${acc.id}" onclick="startInlineEditName('${acc.id}')" title="点击直接修改账号备注">
                <span class="name-label" id="acc-name-val-${acc.id}">${escapeHtml(displayName)}</span>
                <span class="name-edit-icon" title="点击直接修改备注">✏️</span>
              </span>
              <input type="text" class="inline-name-input ${isEditingThis ? '' : 'hidden'}" id="acc-name-input-${acc.id}" value="${escapeHtml(displayName)}" onkeydown="handleInlineNameKey(event, '${acc.id}')" onblur="saveInlineName('${acc.id}')" maxlength="30">
            </div>
            <div class="account-phone">
              <span>${fullPhone}</span>
              <span class="badge" style="background:#e0f2fe;color:var(--accent);border:1px solid #bae6fd;">移动爱家</span>
              ${typeBadge}
              ${ydpcAuthBadge}
            </div>
          </div>
        </div>
        <div style="display: flex; gap: 4px; align-items: center; flex-shrink: 0;">
          <button class="btn btn-sm" onclick="editAccount('${acc.id}')" title="编辑移动爱家账号">✏️</button>
          <button class="btn btn-sm btn-danger" onclick="deleteAccount('${acc.id}')" title="删除账号">🗑️</button>
        </div>
      </div>

      <!-- 🖥️ 名下云主机列表 -->
      ${vmsHtml}

      <!-- 📡 移动云专属 CAG 握手与心跳监视 -->
      <!-- 【2026-09-24 用户要求·第三轮】账号级「保活在线」徽章已删除；本板块改为可点击收起/展开。 -->
      <details class="features-box" ${isDetailsOpen(acc.id, 'yd-monitor') ? 'open' : ''} ontoggle="saveDetailsState('${acc.id}', 'yd-monitor', this.open)">
        <summary style="display: flex; justify-content: space-between; align-items: center; cursor: pointer; font-size: 12.5px; font-weight: 700; color: var(--text-secondary); user-select: none; gap: 6px;">
          <span style="color: var(--accent); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${_ydpcAllScg ? '📡 移动爱家 SCG 数据面监视' : '📡 移动爱家 ZTEC 握手与心跳监视'}</span>
          <span style="font-size: 11px; color: var(--text-muted); font-weight: normal; flex-shrink: 0; white-space: nowrap;">点击收起/展开</span>
        </summary>
        <div style="color: var(--text-secondary); line-height: 1.7; display: flex; flex-direction: column; gap: 3px;">
          <!-- 【2026-09-23 按主机维度】原先是单行账号级"当前动作"，多机（如ZTE样本主号下 2 台）
               状态不同时无法区分，且运行中时该文案永不刷新 → 长期停在「保活巡检待命中」。
               现改为逐台主机渲染，状态由后端 describeVmKeepAlive 统一下发。 -->
          <div id="acc-vm-actions-${acc.id}" style="display: flex; flex-direction: column;">
            ${buildYdpcVmMonitorHtml(acc)}
          </div>
          <div id="acc-active-info-${acc.id}" style="font-size: 11.5px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">账号汇总: <b style="color: var(--text-main);">${escapeHtml(m.lastHeartbeatResult || '保活巡检待命')}</b> · 周期: <b>${buildIntervalOverviewText(acc)}</b></div>
        </div>
      </details>

      <!-- 专属功能开关 (精致折叠设计，状态持久化) -->
      <details class="features-box" ${isDetailsOpen(acc.id, 'features-v4') ? 'open' : ''} ontoggle="saveDetailsState('${acc.id}', 'features-v4', this.open)">
        <summary style="display: flex; justify-content: space-between; align-items: center; cursor: pointer; font-size: 12.5px; font-weight: 700; color: var(--text-secondary); user-select: none; gap: 6px;">
          <span style="min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">⚙️ 自动化保活开关<span class="badge" style="margin-left:6px;${_ydpcBaseChipStyle}" title="${escapeHtml(_ydpcBaseNote)}">${escapeHtml(_ydpcBaseLabel)}</span></span>
          <span style="font-size: 11px; color: var(--text-muted); font-weight: normal; flex-shrink: 0; white-space: nowrap;">点击收起/展开</span>
        </summary>
        <div style="display: flex; flex-direction: column; gap: 8px; margin-top: 8px;">
          <!-- 【2026-09-23 修订】「🛡️ 自动开机守护」开关已恢复。
               ZTE 底座开机走 CAG HTTPS 干净通道（app/ydpc/cag_boot.js）：账号自有 firm-auth 凭据、
               RSA 公钥动态获取、保留 TLS 证书校验，全程走官方通道、不伪造客户端身份。
               【2026-09-26 恢复】SCG（深信服）底座开机已真机打通，走 CEM 官方通道
               （app/ydpc/scg_keepalive.js 的 cemBootVm）：OAuth → getConnectInfo 触发开机 →
               getVmReadyStatus 轮询至就绪。两端共用同一套账号自有凭据与已获批 CEM 材料。
               默认开启（2026-09-28 用户拍板），不需要可显式关闭。 -->
          <div class="feature-row">
            <span title="${escapeHtml(_ydpcMixedBase ? '检测到机器关机时自动拉起（默认开启）。本账号混挂多底座：ZTE 机走 CAG 通道，SCG 机走 CEM 通道，各自使用账号自有凭据' : '检测到机器关机时自动拉起（默认开启）。ZTE 机走 CAG 通道，SCG 机走 CEM 通道')}">${_ydpcMixedBase ? '🛡️ 自动开机守护（CAG/CEM 通道 · 按底座自动分流）' : (_ydpcAllScg ? '🛡️ 自动开机守护（CEM 通道）' : '🛡️ 自动开机守护（CAG 通道）')}</span>
            <!-- 【2026-09-28 修复】默认口径按底座分叉（与后端 _autoBootArmed 同源）：含 SCG 的账号默认勾选；
                 纯 ZTE 账号默认不勾（ZTE 开机走 CAG 会真实消耗限时套餐时长，需显式开启）。
                 本表达式依赖 _ydpcVendors，只能在移动爱家分支内使用。 -->
            <label class="switch">
              <input type="checkbox" ${(f.autoBoot !== undefined ? f.autoBoot !== false : _ydpcVendors.includes('SCG')) ? 'checked' : ''} onchange="toggleFeature('${acc.id}', 'autoBoot', this.checked)">
              <span class="slider"></span>
            </label>
          </div>
          <!-- 【2026-09-23 新增】数据面保活：官方客户端同款 raw ZTEC 数据面，唯一被证实能真保活的方式。
               开启后，已开启「⚡保活」的运行中机器自动改走数据面，并抑制其 SOHO 心跳/CAG 握手（冗余）。
               ⚠️ 数据面是独占桌面会话，官方 App 可能无法同时接入该机器。 -->
          <div class="feature-row">
            <span title="${escapeHtml(_ydpcAllScg ? 'SCG 数据面保活（官方同款原生传输的另一套实现）：裸 TCP → auth 包 → 同 socket 升 TLS → trunk 帧 + SPICE 通道认证。开启后单机「⚡保活」开着的运行中机器自动改走数据面，并抑制其控制面保活。⚠️ 会占用桌面会话，官方 App 可能无法同时接入。⚠️ 本通道尚未被证明有效（显示面是否真的出图只能在真机观察）' : (_ydpcAllZte ? '官方客户端同款原生协议数据面保活（真保活）。开启后单机「⚡保活」开着的运行中机器自动改走数据面，并抑制其控制面保活。⚠️ 会占用桌面会话，官方 App 可能无法同时接入' : '原生协议数据面保活。各机按自身底座走对应通道（ZTE：raw ZTEC / TLS+SPICE；SCG：trunk+SPICE）。⚠️ 会占用桌面会话，官方 App 可能无法同时接入。⚠️ 是否真保活以实跑为准，本项目不作"保活已被证明"的声明'))}">${_ydpcAllScg ? '📡 数据面保活（SCG · trunk+SPICE）' : (_ydpcAllZte ? '📡 数据面保活（raw ZTEC / TLS+SPICE · 真保活）' : '📡 数据面保活（原生协议 · 逐台判定）')}</span>
            <label class="switch">
              <input type="checkbox" ${f.dataPlaneKeepalive !== false ? 'checked' : ''} onchange="toggleFeature('${acc.id}', 'dataPlaneKeepalive', this.checked)">
              <span class="slider"></span>
            </label>
          </div>
          <!-- 【2026-09-23 合并】ZTEC CAG 握手 与 SOHO 心跳 共用同一周期，合并为一个"控制面保活"开关 -->
          <div class="feature-row">
            <span title="${escapeHtml(_ydpcAllScg ? 'SCG 底座**没有** CAG 握手（firm-auth 材料里只有 scgIp/scAuthCode，没有 cagIp）—— 因此本开关在 SCG 机器上只驱动 SOHO 心跳（它同时也是 SCG 会话慢平面的同一路心跳），不发起任何 CAG 握手' : 'ZTEC CAG TCP 握手 + SOHO 心跳（共用同一周期，默认 10 分钟，可单机覆盖）。⚠️ 对 SCG 底座机器只走 SOHO 心跳——SCG 没有 cagIp')}">${_ydpcAllScg ? '🔄 控制面保活（SOHO 心跳 · SCG 无 CAG 握手）' : '🔄 控制面保活（CAG 握手 + SOHO 心跳）'}</span>
            <label class="switch">
              <input type="checkbox" ${f.controlPlaneKeepalive !== false ? 'checked' : ''} onchange="toggleFeature('${acc.id}', 'controlPlaneKeepalive', this.checked)">
              <span class="slider"></span>
            </label>
          </div>
          <div class="feature-row">
            <span>📡 官方 MQTT 3.1.1 链路长连保活</span>
            <label class="switch">
              <input type="checkbox" ${f.mqttKeepAlive !== false ? 'checked' : ''} onchange="toggleFeature('${acc.id}', 'mqttKeepAlive', this.checked)">
              <span class="slider"></span>
            </label>
          </div>
        </div>
      </details>

      <!-- 快捷操作区 -->
      <div class="card-actions">
        <div class="card-action-tools" style="grid-template-columns: repeat(auto-fit, minmax(80px, 1fr));">
          <button class="btn btn-tool" onclick="pingYdpcCag('${acc.id}')" title="立即向中兴 CAG 发起 TCP 握手保活">🔄 CAG 握手</button>
          <button class="btn btn-tool" onclick="heartbeatYdpc('${acc.id}')" title="立即发送一次 SOHO 活跃心跳">💓 发送心跳</button>
          <button class="btn btn-tool" onclick="verifyYdpcKeepAlive('${acc.id}')" title="用独立轮询验证保活是否真的有效（默认监控 60 秒）">🔍 独立验证</button>
        </div>
      </div>
    `;

    return card;
  }

  if (acc.platform === 'migu') {
    // ====================================================
    // 🎮 咪咕快游云电脑专属卡片呈现
    // ----------------------------------------------------
    // 浏览器只负责启动/重新登录；卡片展示的是 Node 直连 union-access 的心跳状态。
    // ====================================================
    const miguState = m.state || acc.state || 'idle';
    const miguStateLabels = {
      idle: '待启动',
      launching: '等待登录 / 启动中',
      connecting: '连接中',
      active: '心跳保活中',
      reconnecting: '重连中',
      login_required: '需要重新登录',
      error: '错误',
      stopped: '已停止',
      viewer_starting: '正在打开画面',
      viewer_active: '画面浏览中',
      viewer_stopping: '正在关闭画面'
    };
    const miguStateLabel = miguStateLabels[miguState] || miguState;
    const miguConnected = m.connected === true || acc.connected === true;
    const miguViewerActive = m.viewerActive === true || acc.viewerActive === true;
    const miguViewerLost = m.viewerLost === true || acc.viewerLost === true;
    const miguBadgeClass = (miguConnected || miguState === 'viewer_active')
      ? 'badge-online'
      : (miguState === 'error' || miguState === 'login_required' ? 'badge-offline' : '');
    const miguHeartbeatOk = Number(m.heartbeatOkCount || acc.heartbeatOkCount || 0);
    const miguHeartbeatSent = Number(m.heartbeatCount || acc.heartbeatCount || 0);
    const miguInterval = Math.max(1, Math.round(Number(m.heartbeatMs || acc.heartbeatMs || 5000) / 1000));
    const miguLastOk = Number(m.lastHeartbeatOkAt || acc.lastHeartbeatOkAt || 0);
    const miguLastOkText = miguLastOk ? new Date(miguLastOk).toLocaleTimeString() : '暂无';
    const miguAgeSec = Math.max(0, Number(m.sessionAgeSec || acc.sessionAgeSec || 0));
    const miguAgeText = miguAgeSec >= 3600
      ? `${Math.floor(miguAgeSec / 3600)}h ${Math.floor((miguAgeSec % 3600) / 60)}m`
      : miguAgeSec >= 60
        ? `${Math.floor(miguAgeSec / 60)}m ${miguAgeSec % 60}s`
        : `${miguAgeSec}s`;
    const miguFlowId = m.flowId || acc.flowId || '';
    const miguTtlText = Number(m.ttlHintMs || 0) > 0
      ? `约 ${Math.round(Number(m.ttlHintMs) / 60000)} 分钟`
      : '未返回';
    const miguMessage = m.sessionMessage || '尚未启动';
    const miguHasSaved = m.hasSavedSession === true || acc.hasSavedSession === true;
    const miguSessionInfo = m.sessionInfo || acc.sessionInfo || null;
    const miguVncUrl = buildVncUrl(acc);

    card.innerHTML = `
      <div class="card-top">
        <div class="account-main-info">
          <div class="account-avatar" id="acc-avatar-${acc.id}">${(displayName)[0].toUpperCase()}</div>
          <div class="account-name-block">
            <div class="account-name-row">
              <span class="account-name-text ${isEditingThis ? 'hidden' : ''}" id="acc-name-text-${acc.id}" onclick="startInlineEditName('${acc.id}')" title="点击直接修改账号备注">
                <span class="name-label" id="acc-name-val-${acc.id}">${escapeHtml(displayName)}</span>
                <span class="name-edit-icon" title="点击直接修改备注">✏️</span>
              </span>
              <input type="text" class="inline-name-input ${isEditingThis ? '' : 'hidden'}" id="acc-name-input-${acc.id}" value="${escapeHtml(displayName)}" onkeydown="handleInlineNameKey(event, '${acc.id}')" onblur="saveInlineName('${acc.id}')" maxlength="30">
            </div>
            <div class="account-phone">
              <span>${fullPhone}</span>
              <span class="badge" style="background:#fdf2f8;color:#9d174d;border:1px solid #fbcfe8;">🎮 咪咕云电脑</span>
            </div>
          </div>
        </div>
        <div style="display: flex; gap: 4px; align-items: center; flex-shrink: 0;">
          <button class="btn btn-sm btn-danger" onclick="deleteAccount('${acc.id}')" title="删除账号">🗑️</button>
        </div>
      </div>

      <div style="background: var(--bg-card); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; font-size: 12px;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:6px;">
          <span style="color:#9d174d; font-weight:700;">📡 原生长链保活</span>
          <span class="badge ${miguBadgeClass}">${escapeHtml(miguStateLabel)}</span>
        </div>
        <div style="color:var(--text-secondary); line-height:1.75; display:flex; flex-direction:column; gap:2px;">
          <div>常驻画面：<b style="color:${miguViewerActive ? 'var(--success)' : 'var(--text-muted)'};">${miguViewerActive ? '在线（关闭弹窗不影响会话）' : '未打开'}</b>
               · 原生链：<b style="color:${miguConnected ? 'var(--success)' : 'var(--danger)'};">${miguConnected ? '心跳正常' : '未连接'}</b></div>
          <div>心跳：<b style="color:var(--accent);">${miguHeartbeatOk}</b> / ${miguHeartbeatSent} 次成功 · 间隔 <b>${miguInterval}s</b></div>
          <div>最近心跳：<b>${escapeHtml(miguLastOkText)}</b> · 会话时长：<b>${escapeHtml(miguAgeText)}</b></div>
          <div>flowId：<span style="font-family:monospace; color:var(--text-secondary);">${escapeHtml(miguFlowId || '待获取')}</span> · 服务端 TTL：<b>${escapeHtml(miguTtlText)}</b></div>
          ${miguSessionInfo && miguSessionInfo.host ? `<div>会话主机：${escapeHtml(miguSessionInfo.host)}:${escapeHtml(String(miguSessionInfo.port || '-'))}</div>` : ''}
          ${miguViewerLost ? '<div style="color:#b91c1c; font-weight:600;">画面浏览器曾意外关闭；重新打开会重新进入云电脑并重启桌面</div>' : ''}
          <div style="color:var(--text-muted);">${escapeHtml(miguMessage)}</div>
        </div>
      </div>

      <details class="features-box" ${isDetailsOpen(acc.id, 'features-v4') ? 'open' : ''} ontoggle="saveDetailsState('${acc.id}', 'features-v4', this.open)">
        <summary style="display:flex; justify-content:space-between; align-items:center; cursor:pointer; font-size:12.5px; font-weight:700; color:var(--text-secondary); user-select:none; gap:6px;">
          <span>⚙️ 保活开关</span>
          <span style="font-size:11px; color:var(--text-muted); font-weight:normal;">点击收起/展开</span>
        </summary>
        <div style="display:flex; flex-direction:column; gap:8px; margin-top:8px;">
          <div class="feature-row">
            <span>📡 启用 union-access 心跳保活</span>
            <label class="switch">
              <input type="checkbox" ${f.keepAlive !== false ? 'checked' : ''} onchange="toggleFeature('${acc.id}', 'keepAlive', this.checked)">
              <span class="slider"></span>
            </label>
          </div>
        </div>
      </details>

      <div class="card-actions">
        <div class="card-action-tools" style="grid-template-columns: repeat(auto-fit, minmax(100px, 1fr));">
          ${miguVncUrl
            ? `<button class="btn btn-tool" onclick="openMiguVnc('${acc.id}')" title="按需启动 noVNC 并打开当前已存在的画面窗口；不会新建会话、不会重置桌面。若显示空白，说明常驻画面未运行，需重新登录（会新建会话）">🖥️ 查看画面（noVNC）</button>`
            : ''}
          ${miguViewerActive
            ? `<button class="btn btn-tool" style="color:var(--warning);" onclick="closeMiguViewerKeepNative('${acc.id}')" title="关闭浏览器画面并释放显示资源；原生链单独最多维持约 2 小时，超过后平台会回收；再次打开会重新进入云电脑并重启桌面">🛑 关闭画面（保留原生链）</button>`
            : ''}
          ${(miguViewerActive || miguConnected || miguHasSaved)
            ? `<button class="btn btn-tool" style="color:#b91c1c;" onclick="endMiguSession('${acc.id}')" title="结束会话会关闭常驻浏览器和原生链，可能清空云电脑数据">⛔ 结束会话</button>`
            : ''}
          <button class="btn btn-tool" onclick="relaunchMiguAccount('${acc.id}')" title="重新登录并获取新的云电脑会话（可能清空数据）">🌐 重新登录</button>
          <button class="btn btn-tool" onclick="loadAccounts(true)" title="立即刷新卡片状态">🔄 刷新状态</button>
        </div>
      </div>

      <div style="font-size:11px; color:${miguHasSaved ? '#166534' : '#9a3412'}; line-height:1.6;">
        ${miguHasSaved
          ? '特别说明：<br>'
            + '1. 查看画面（noVNC）不会常驻，只用于第一次登录时看一眼画面；进去后请安装 <b>UU 远程</b>，之后都用 UU 远程控制电脑。<br>'
            + '2. <b>日常不要点「查看画面」</b>：点它就是重新进入一次云电脑，桌面会被重置。<br>'
            + '3. UU 远程登录后关闭 noVNC 即可，后台原生通道只负责保活，不会动你的桌面。<br>'
            + '4. 平台结束会话（如凌晨统一回收）时，系统会自动重新进入云电脑恢复保活，无需人工处理。'
          : '尚未保存会话；点击「重新登录」完成一次面板内登录后即可转入双链保活。'}
      </div>
    `;
    return card;
  }

  // ====================================================
  // ☁️ 天翼云电脑专属卡片呈现
  // ====================================================
  let sessionBadge = '';
  if (acc.sessionExpired) {
    sessionBadge = `<span class="badge badge-danger" style="cursor:pointer;" onclick="editAccount('${acc.id}')">${!acc.password ? '⚠️ 待扫码授权' : '⚠️ 会话失效'}</span>`;
  }

  const boundBadgeHtml = acc.bound
    ? `<span class="badge badge-online">已绑设备</span>`
    : `<span class="badge badge-warning" style="cursor: pointer;" onclick="openSmsModal('${acc.id}')">⚠️ 待绑定</span>`;

  const officialTaskHtml = buildOfficialTasksHtml(m);

  // 云电脑设备列表渲染
  let desktopsHtml = '';
  const dList = (acc.desktops && acc.desktops.length > 0) ? acc.desktops : [{
    desktopId: m.desktopId || acc.stats?.desktopId || '',
    desktopCode: acc.stats?.desktopId ? String(acc.stats.desktopId).slice(-6) : '',
    desktopName: m.desktopName || '天翼云电脑',
    useStatusText: (acc.stats?.keepAliveStatus === 'online' || m.status === 'online') ? '运行中' : '就绪',
    flavorName: '标准版'
  }];

  let ctyunMultiStatusBadge = '';
  if (f.keepAlive === false) {
    ctyunMultiStatusBadge = `<span style="color: var(--text-muted); font-weight: 600;">⚪ 全局保活已关闭</span>`;
  } else {
    const anyKeepOn = dList.some(d => d.keepaliveEnabled !== false);
    const allKeepOn = dList.every(d => d.keepaliveEnabled !== false);
    if (allKeepOn && dList.length > 1) {
      ctyunMultiStatusBadge = `<span style="color: var(--success); font-weight: 600;">🟢 全量多机保活已激活</span>`;
    } else if (anyKeepOn) {
      ctyunMultiStatusBadge = `<span style="color: var(--accent); font-weight: 600;">🟡 按单机策略保活中</span>`;
    } else {
      ctyunMultiStatusBadge = `<span style="color: var(--text-muted); font-weight: 600;">⚪ 单机保活已全关</span>`;
    }
  }

  if (dList.length > 0) {
    const isGlobalKeepAliveOff = f.keepAlive === false;
    const isGlobalTasksOff = f.cloudHang === false && f.autoSign === false && f.aiChat === false;

    // 【2026-09-25·第七轮补】用户要求三平台口径统一：本卡片栏目名也改成「名下云主机」。
    // 注意：源码注释里**不得复述旧名**，否则会撞"旧栏目名已全平台废弃"的反向断言（模板串内的 HTML 注释剥不掉）。
    desktopsHtml = `
      <div style="background: var(--bg-muted); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; margin-bottom: 8px;">
        <div style="font-size: 12px; font-weight: 700; color: var(--text-secondary); margin-bottom: 6px; display: flex; justify-content: space-between;">
          <span>🖥️ 名下云主机 (${dList.length}台)</span>
          <span id="acc-multi-status-${acc.id}">${ctyunMultiStatusBadge}</span>
        </div>
          <div style="display: flex; flex-direction: column; gap: 6px;">
            ${dList.map(d => {
              const idText = d.desktopCode || d.desktopId || d.objId || '主设备';
              const isRunning = (d.useStatusText || '').includes('运行') || d.useStatus === 1 || d.useStatus === 0;
              // 前端规格解析 (完全对齐 ctyun-pro parseDesktopSpec 策略)
              const flavor = d.flavorName || '';
              const name = d.desktopName || '';
              let cpuClean = d.cpu ? String(d.cpu).replace(/核+$/g, '') : '';
              let memClean = d.memory ? String(d.memory).replace(/[Gg]+$/g, '') : '';
              if (!cpuClean || !memClean) {
                const explicit = (flavor.match(/(\d+)C(\d+)G/i) || name.match(/(\d+)C(\d+)G/i));
                if (explicit) {
                  cpuClean = cpuClean || explicit[1];
                  memClean = memClean || explicit[2];
                } else {
                  const cn = (flavor + ' ' + name).match(/(\d+)\s*核\s*[/]?\s*(\d+)\s*G/i);
                  if (cn) {
                    cpuClean = cpuClean || cn[1];
                    memClean = memClean || cn[2];
                  }
                }
              }
              // 版本名智能映射兜底 (旗舰16C32G / 尊享·精英8C16G / 标准4C8G / 其余8C16G)
              if (!cpuClean || !memClean) {
                let spec = '8C16G';
                if (name.includes('旗舰版') || flavor.includes('旗舰版')) spec = '16C32G';
                else if (name.includes('尊享版') || flavor.includes('尊享版') || name.includes('精英版') || flavor.includes('精英版')) spec = '8C16G';
                else if (name.includes('标准版') || flavor.includes('标准版')) spec = '4C8G';
                const m2 = spec.match(/(\d+)C(\d+)G/);
                cpuClean = cpuClean || m2[1];
                memClean = memClean || m2[2];
              }
              const specSuffix = ` · ${cpuClean}核/${memClean}G`;
              const isKeepaliveOn = d.keepaliveEnabled !== false;
              const isTaskOn = d.taskEnabled !== false;
              const targetId = String(d.desktopId || d.objId || idText);

              let keepClass = isKeepaliveOn ? 'pill-on-keepalive' : 'pill-off-keepalive';
              let keepText = isKeepaliveOn ? '开' : '关';
              if (isGlobalKeepAliveOff && isKeepaliveOn) {
                keepClass = 'pill-paused';
                keepText = '待命(总关)';
              }

              let taskClass = isTaskOn ? 'pill-on-task' : 'pill-off-task';
              let taskText = isTaskOn ? '开' : '关';
              if (isGlobalTasksOff && isTaskOn) {
                taskClass = 'pill-paused';
                taskText = '待命(总关)';
              }

              return `
                <div class="vm-device-item" id="desktop-item-${acc.id}-${targetId}">
                  <div class="vm-device-header">
                    <div style="display: flex; flex-direction: column; min-width: 0; flex: 1; overflow: hidden;">
                      <div style="display: flex; align-items: center; gap: 6px; overflow: hidden; white-space: nowrap;">
                        <span title="${escapeHtml(d.desktopName || '天翼云电脑')}" style="color: var(--text-main); font-weight: 700; text-overflow: ellipsis; overflow: hidden; white-space: nowrap; cursor: help;">${escapeHtml(d.desktopName || '天翼云电脑')}</span>
                        ${d.flavorName ? `<span style="font-size: 10.5px; background: #eff6ff; color: var(--accent); padding: 1px 6px; border-radius: 4px; flex-shrink: 0; white-space: nowrap;">${escapeHtml(d.flavorName)}</span>` : ''}
                      </div>
                      <span style="font-size: 11px; color: var(--text-muted); margin-top: 1px; text-overflow: ellipsis; overflow: hidden; white-space: nowrap;" title="设备ID: ${escapeHtml(idText)}${escapeHtml(specSuffix)}">ID: ${escapeHtml(idText)}${escapeHtml(specSuffix)}</span>
                    </div>
                    <div style="display: flex; align-items: center; gap: 6px; flex-shrink: 0; white-space: nowrap;">
                      <span class="badge ${isRunning ? 'badge-online' : 'badge-offline'}">${isRunning ? '运行中' : '已关机'}</span>
                      <button class="btn btn-sm btn-primary" style="padding: 2px 7px; font-size: 11px; flex-shrink: 0; white-space: nowrap;" onclick="launchWebDesktop('${acc.id}', '${d.desktopId || d.objId}')">🚀 打开</button>
                    </div>
                  </div>
                  <div class="vm-device-footer">
                    <div class="pill-btn-group">
                      <button type="button" class="pill-toggle-btn ${keepClass}" id="pill-keep-${acc.id}-${targetId}" onclick="toggleVmFeature('${acc.id}', '${targetId}', 'keepaliveEnabled', ${!isKeepaliveOn})" title="单台云电脑独立保活开关 (脉冲长连保活)">⚡保活: ${keepText}</button>
                      <button type="button" class="pill-toggle-btn ${taskClass}" id="pill-task-${acc.id}-${targetId}" onclick="toggleVmFeature('${acc.id}', '${targetId}', 'taskEnabled', ${!isTaskOn})" title="单台云电脑独立任务开关 (控制打卡/AI对话/1小时挂机任务)">🎯任务: ${taskText}</button>
                      <select class="pill-select" id="pill-interval-${acc.id}-${targetId}" onchange="changeVmInterval('${acc.id}', '${targetId}', this.value)" title="单台云电脑独立脉冲周期设置">
                        <option value="" ${!d.keepaliveInterval ? 'selected' : ''}>⏱️继承默认</option>
                        <option value="15" ${d.keepaliveInterval == 15 ? 'selected' : ''}>⏱️15s脉冲</option>
                        <option value="30" ${d.keepaliveInterval == 30 ? 'selected' : ''}>⏱️30s脉冲</option>
                        <option value="60" ${d.keepaliveInterval == 60 ? 'selected' : ''}>⏱️1分钟脉冲</option>
                        <option value="120" ${d.keepaliveInterval == 120 ? 'selected' : ''}>⏱️2分钟脉冲</option>
                        <option value="300" ${d.keepaliveInterval == 300 ? 'selected' : ''}>⏱️5分钟脉冲</option>
                      </select>
                    </div>
                    <div style="display: flex; gap: 4px; align-items: center;">
                      ${!isRunning ? `<button type="button" class="pill-toggle-btn pill-action-boot" onclick="bootCtyunVm('${acc.id}', '${targetId}')" title="单独对此台天翼云电脑下发开机">🖥️ 开机</button>` : ''}
                    </div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
      </div>
    `;
  }

  const targetDeviceDisplay = dList.length > 1 
    ? `名下 ${dList.length} 台云电脑 (全量多机守护)` 
    : `${escapeHtml(m.desktopName || dList[0]?.desktopName || '云电脑')} (${escapeHtml(m.currentHost || '已就绪')})`;

  card.innerHTML = `
    <div class="card-top">
      <div class="account-main-info">
        <div class="account-avatar" id="acc-avatar-${acc.id}">${(displayName)[0].toUpperCase()}</div>
        <div class="account-name-block">
          <div class="account-name-row">
            <span class="account-name-text ${isEditingThis ? 'hidden' : ''}" id="acc-name-text-${acc.id}" onclick="startInlineEditName('${acc.id}')" title="点击直接修改账号备注">
              <span class="name-label" id="acc-name-val-${acc.id}">${escapeHtml(displayName)}</span>
              <span class="name-edit-icon" title="点击直接修改备注">✏️</span>
            </span>
            <input type="text" class="inline-name-input ${isEditingThis ? '' : 'hidden'}" id="acc-name-input-${acc.id}" value="${escapeHtml(displayName)}" onkeydown="handleInlineNameKey(event, '${acc.id}')" onblur="saveInlineName('${acc.id}')" maxlength="30" placeholder="账号备注名">
          </div>
          <div class="account-phone">
            <span>${fullPhone}</span>
            <span class="badge" style="background:#eef2ff;color:#4338ca;border:1px solid #c7d2fe;">天翼云</span>
            ${boundBadgeHtml}
            ${sessionBadge}
          </div>
        </div>
      </div>
      <div style="display: flex; gap: 4px; align-items: center; flex-shrink: 0;">
        <button class="btn btn-sm" onclick="editAccount('${acc.id}')" title="编辑账号与重新验证">✏️</button>
        <button class="btn btn-sm btn-danger" onclick="deleteAccount('${acc.id}')" title="删除账号">🗑️</button>
      </div>
    </div>

    <!-- 🖥️ 名下云主机列表 -->
    ${desktopsHtml}

    <!-- 📡 真实连接保活心跳状态监视 -->
    <div style="background: var(--bg-card); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; font-size: 12px;">
      <div style="display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 6px; gap: 6px; flex-wrap: wrap;">
        <span style="color: var(--accent); font-weight: 700; flex-shrink: 0;">📡 状态与心跳监视</span>
        <span id="acc-countdown-${acc.id}" style="color: var(--text-muted); font-size: 11px; text-align: right; flex-shrink: 1;">${m.isTaskHanging ? `模式: <b style="color:var(--warning);">定时挂机中</b> (剩余: <b style="color:var(--accent);">${m.cycleCountdown || 0}s</b>)` : `脉冲周期: <b>${buildIntervalOverviewText(acc)}</b> (倒计时: <b style="color:var(--success);">${m.cycleCountdown || 30}s</b>)`}</span>
      </div>
      <div style="color: var(--text-secondary); line-height: 1.7; display: flex; flex-direction: column; gap: 3px;">
        <div style="display: flex; align-items: baseline; gap: 4px; overflow: hidden; white-space: nowrap; min-width: 0;">
          <span style="flex-shrink: 0; font-size: 11.5px; color: var(--text-muted);">目标设备:</span>
          <span id="acc-host-${acc.id}" title="${targetDeviceDisplay}" style="color: var(--text-main); font-weight: 600; text-overflow: ellipsis; overflow: hidden; white-space: nowrap; flex: 1; min-width: 0; cursor: help;">${targetDeviceDisplay}</span>
        </div>
        <div style="display: flex; align-items: baseline; gap: 4px; overflow: hidden; white-space: nowrap; min-width: 0;">
          <span style="flex-shrink: 0; font-size: 11.5px; color: var(--text-muted);">当前动作:</span>
          <span id="acc-hb-text-${acc.id}" title="${escapeHtml(m.lastHeartbeatResult || '正在建立心跳通道...')}" style="font-size: 11.5px; color: ${(m.lastHeartbeatResult || '').includes('避让') ? 'var(--warning)' : 'var(--success)'}; font-weight: 600; text-overflow: ellipsis; overflow: hidden; white-space: nowrap; flex: 1; min-width: 0; cursor: help;">${escapeHtml(m.lastHeartbeatResult || '正在建立心跳通道...')}</span>
        </div>
        <div style="font-size: 11.5px; color: var(--text-secondary);">当日成功轮次: <span id="acc-success-count-${acc.id}" style="color: var(--accent); font-weight: 600;">${m.successCount || 0} 轮</span></div>
      </div>
    </div>

    <!-- 🏆 天翼云官方真实任务看板 (精致可折叠设计，状态持久化) -->
    <details class="card-collapse-box" ${isDetailsOpen(acc.id, 'tasks') ? 'open' : ''} ontoggle="saveDetailsState('${acc.id}', 'tasks', this.open)">
      <summary style="display: flex; justify-content: space-between; align-items: center; cursor: pointer; font-weight: 700; user-select: none; gap: 6px;">
        <span style="color: var(--warning); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">🏆 官方任务进度 (总分: <b id="acc-points-val-${acc.id}" style="color:var(--success);">${m.userPoints || 0}</b>)</span>
        <span style="font-size: 11px; color: var(--text-muted); font-weight: normal; flex-shrink: 0; white-space: nowrap;">点击收起/展开</span>
      </summary>
      <div id="acc-tasks-list-${acc.id}" style="display: flex; flex-direction: column; gap: 6px; margin-top: 8px;">
        ${officialTaskHtml}
      </div>
    </details>

    <!-- 功能开关 (精致折叠设计，状态持久化) -->
    <details class="features-box" ${isDetailsOpen(acc.id, 'features-v4') ? 'open' : ''} ontoggle="saveDetailsState('${acc.id}', 'features-v4', this.open)">
      <summary style="display: flex; justify-content: space-between; align-items: center; cursor: pointer; font-size: 12.5px; font-weight: 700; color: var(--text-secondary); user-select: none; gap: 6px;">
        <span style="min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">⚙️ 自动化任务与保活开关</span>
        <span style="font-size: 11px; color: var(--text-muted); font-weight: normal; flex-shrink: 0; white-space: nowrap;">点击收起/展开</span>
      </summary>
      <div style="display: flex; flex-direction: column; gap: 8px; margin-top: 8px;">
        <div class="feature-row">
          <span>📡 启用云电脑保活</span>
          <label class="switch">
            <input type="checkbox" ${f.keepAlive !== false ? 'checked' : ''} onchange="toggleFeature('${acc.id}', 'keepAlive', this.checked)">
            <span class="slider"></span>
          </label>
        </div>
        <div class="feature-row">
          <span>📅 每日自动签到打卡</span>
          <label class="switch">
            <input type="checkbox" ${f.autoSign !== false ? 'checked' : ''} onchange="toggleFeature('${acc.id}', 'autoSign', this.checked)">
            <span class="slider"></span>
          </label>
        </div>
        <div class="feature-row">
          <span>🤖 AI 智能对话任务 (每日100分)</span>
          <label class="switch">
            <input type="checkbox" ${f.aiChat !== false ? 'checked' : ''} onchange="toggleFeature('${acc.id}', 'aiChat', this.checked)">
            <span class="slider"></span>
          </label>
        </div>
        <div class="feature-row">
          <span>⏱️ 云电脑挂机1小时 (每日100分)</span>
          <label class="switch">
            <input type="checkbox" ${f.cloudHang !== false ? 'checked' : ''} onchange="toggleFeature('${acc.id}', 'cloudHang', this.checked)">
            <span class="slider"></span>
          </label>
        </div>
        <div class="feature-row">
          <span title="${escapeHtml(redeemTitle)}">🎁 自动兑换/抽奖 (${redeemBadge}${redeemError ? ' ⚠️' : ''})</span>
          <button class="btn btn-sm btn-warning" onclick="openRedeemModal('${acc.id}')" style="flex-shrink:0;padding:3px 8px;font-size:11.5px;">⚙️ 奖品设置</button>
        </div>
      </div>
    </details>

    <!-- 快捷操作按钮 -->
    <div class="card-actions">
      ${acc.sessionExpired ? `
        <button class="btn btn-danger btn-launch-full" onclick="editAccount('${acc.id}')" style="margin-bottom:6px;">
          <span>${!acc.password ? '📱 重新扫码授权' : '🔑 重新验证登录'}</span>
          <span class="btn-subtext">${!acc.password ? '手机 App 扫码一键恢复 ➔' : '输验证码恢复 ➔'}</span>
        </button>
      ` : ''}
      <div class="card-action-tools">
        <button class="btn btn-tool" onclick="syncAccountTasks('${acc.id}')" title="一键极速执行今日全部任务 (打卡/AI对话/挂机)">🔄 一键同步任务</button>
        <button class="btn btn-tool" onclick="openPowerModal('${acc.id}')" title="云电脑电源管理 (开机/重启/关机)">⚡ 电源管理</button>
        <button class="btn btn-tool" onclick="openManualRedeemModal('${acc.id}')" title="根据当前积分手动兑换商品或抽奖">🎁 积分商城</button>
      </div>
      ${!acc.bound ? `<button class="btn btn-sm btn-warning" style="width:100%;margin-top:2px;" onclick="openSmsModal('${acc.id}')">📲 短信二次安全绑定</button>` : ''}
    </div>
  `;

  return card;
}

// 原地静默增量局部数据更新 (100% 杜绝 DOM 结构重绘与滚动条跳跃)
function updateAccountsInPlace(filteredAccounts) {
  filteredAccounts.forEach(acc => {
    const card = document.getElementById(`acc-card-${acc.id}`);
    if (!card) return;

    if (acc.platform === 'cloudphone' || acc.platform === 'migu' || acc.platform === 'teleagent') {
      card.replaceWith(buildAccountCardElement(acc, parseInt(card.dataset.slot, 10) || 0));
      return;
    }

    const isYdpc = acc.platform === 'ydpc';
    const isEcloud = acc.platform === 'ecloud';
    const m = acc.liveMetrics || {};
    const f = acc.features || {};

    // 1.【2026-09-24 用户要求·第三轮】账号级「保活在线/离线待机」徽章已从卡片删除，
    //    原先在此处就地覆写该徽章元素的整段逻辑一并移除（元素已不存在，保留即死代码）。
    //    在线口径改由日志流承载；卡片上的监视板块改为可折叠标题。

    // 2. 更新心跳/动作文本（天翼云：账号级单行；移动两平台走下方按主机渲染）
    if (!isYdpc && !isEcloud) {
      const hbTextEl = document.getElementById(`acc-hb-text-${acc.id}`);
      if (hbTextEl) {
        const hbResult = m.lastHeartbeatResult || '正在建立心跳通道...';
        hbTextEl.innerText = hbResult;
        hbTextEl.title = hbResult;
        hbTextEl.style.color = hbResult.includes('避让') ? 'var(--warning)' : 'var(--success)';
      }
    }

    // 2b.【2026-09-23 按主机维度】移动云逐台刷新"当前动作"区：
    //     一个账号下多台主机的状态可以完全不同，必须按主机呈现。
    if (isYdpc) {
      const vmActionsEl = document.getElementById(`acc-vm-actions-${acc.id}`);
      if (vmActionsEl) {
        vmActionsEl.innerHTML = buildYdpcVmMonitorHtml(acc);
      }
    }

    // 2c.【2026-09-23】移动公众逐台刷新（**独立元素与独立渲染函数**，不与移动爱家共用）：
    //     只刷新逐台"当前动作"区（倒计时/最近动作每轮都在变）。
    //     分层总览条已按用户要求移入日志流，此处不再有对应的 DOM 节点。
    if (isEcloud) {
      const ecMonEl = document.getElementById(`acc-ec-mon-actions-${acc.id}`);
      if (ecMonEl) ecMonEl.innerHTML = buildEcloudDesktopMonitorHtml(acc);
      // 【2026-09-28】逐台同步「🛡️守护」胶囊（按元素存在性过滤，绝不留无元素可写的幽灵控件）
      for (const d of (acc.desktops || [])) {
        const iid2 = String(d.instanceId || '');
        const pAuto = document.getElementById(`pill-autoboot-${acc.id}-${iid2}`);
        if (!pAuto) continue;
        const on = d.autoBootEnabled !== false;
        pAuto.className = `pill-toggle-btn ${on ? 'pill-on-keepalive' : 'pill-off-keepalive'}`;
        pAuto.innerText = `🛡️守护: ${on ? '开' : '关'}`;
      }
    }

    // 3. 更新倒计时与轮次 (天翼云)
    const cdEl = document.getElementById(`acc-countdown-${acc.id}`);
    if (cdEl) {
      cdEl.innerHTML = m.isTaskHanging
        ? `模式: <b style="color:var(--warning);">定时挂机中</b> (剩余: <b style="color:var(--accent);">${m.cycleCountdown || 0}s</b>)`
        : `脉冲周期: <b>${buildIntervalOverviewText(acc)}</b> (倒计时: <b style="color:var(--success);">${m.cycleCountdown || 30}s</b>)`;
    }

    const successEl = document.getElementById(`acc-success-count-${acc.id}`);
    if (successEl) {
      successEl.innerText = `${m.successCount || 0} 轮`;
    }

    // 4. 更新移动两平台账号级汇总与周期概览（逐台状态已在 2b / 2c 刷新）
    if (isYdpc || isEcloud) {
      const activeInfoEl = document.getElementById(`acc-active-info-${acc.id}`);
      if (activeInfoEl) {
        activeInfoEl.innerHTML = `账号汇总: <b style="color: var(--text-main);">${escapeHtml(m.lastHeartbeatResult || '保活巡检待命')}</b> · 周期: <b>${buildIntervalOverviewText(acc)}</b>`;
      }
    }

    // 5. 更新官方任务积分与列表 (天翼云)
    const pointsValEl = document.getElementById(`acc-points-val-${acc.id}`);
    if (pointsValEl) {
      pointsValEl.innerText = m.userPoints || 0;
    }

    const tasksListEl = document.getElementById(`acc-tasks-list-${acc.id}`);
    if (tasksListEl && m.officialTasks && m.officialTasks.length > 0) {
      tasksListEl.innerHTML = buildOfficialTasksHtml(m);
    }

    // 6. 原地增量更新单机独立保活与开机/任务胶囊开关状态与总状态徽章
    const multiStatusEl = document.getElementById(`acc-multi-status-${acc.id}`);
    if (isYdpc && acc.vms) {
      const isAllYdpcChannelsOff = f.controlPlaneKeepalive === false && f.mqttKeepAlive === false && f.dataPlaneKeepalive === false;
      const isGlobalKeepAliveOff = f.keepAlive === false || isAllYdpcChannelsOff;

      if (multiStatusEl) {
        if (isGlobalKeepAliveOff) {
          multiStatusEl.innerHTML = `<span style="color: var(--text-muted); font-weight: 600;">⚪ 全局保活已关闭</span>`;
        } else {
          const anyKeepOn = acc.vms.some(v => v.keepaliveEnabled !== false);
          const allKeepOn = acc.vms.every(v => v.keepaliveEnabled !== false);
          if (allKeepOn && acc.vms.length > 1) {
            multiStatusEl.innerHTML = `<span style="color: var(--success); font-weight: 600;">🟢 全量多机保活已激活</span>`;
          } else if (anyKeepOn) {
            multiStatusEl.innerHTML = `<span style="color: var(--accent); font-weight: 600;">🟡 按单机策略保活中</span>`;
          } else {
            multiStatusEl.innerHTML = `<span style="color: var(--text-muted); font-weight: 600;">⚪ 单机保活已全关</span>`;
          }
        }
      }

      acc.vms.forEach(vm => {
        const usid = String(vm.userServiceId || '');
        const isKeepaliveOn = vm.keepaliveEnabled !== false;
        const pKeep = document.getElementById(`pill-keep-${acc.id}-${usid}`);
        if (pKeep) {
          let keepClass = isKeepaliveOn ? 'pill-on-keepalive' : 'pill-off-keepalive';
          let keepText = isKeepaliveOn ? '开' : '关';
          if (isGlobalKeepAliveOff && isKeepaliveOn) {
            keepClass = 'pill-paused';
            keepText = '待命(总关)';
          }
          pKeep.className = `pill-toggle-btn ${keepClass}`;
          pKeep.innerText = `⚡保活: ${keepText}`;
        }
        const pInterval = document.getElementById(`pill-interval-${acc.id}-${usid}`);
        if (pInterval && document.activeElement !== pInterval) {
          pInterval.value = vm.keepaliveInterval ? String(vm.keepaliveInterval) : '';
        }
        // 【2026-09-23 新增】同步单机自动开机守护胶囊
        // 【2026-09-26 恢复】SCG 机器的守护/开机控件已恢复渲染，此处按元素存在性同步
        // （元素不存在时 getElementById 返回 null 天然跳过，不会造幽灵控件）。
        const pAutoBoot = document.getElementById(`pill-autoboot-${acc.id}-${usid}`);
        if (pAutoBoot) {
          const vmIsScg = String((vm && vm.vendor) || '').toUpperCase() === 'SCG';
          const on = vm.autoBootEnabled !== undefined ? vm.autoBootEnabled !== false : vmIsScg;
          pAutoBoot.className = `pill-toggle-btn ${on ? 'pill-on-keepalive' : 'pill-off-keepalive'}`;
          pAutoBoot.innerText = `🛡️守护: ${on ? '开' : '关'}`;
        }
        // 【2026-09-23 新增】同步"运行中则隐藏 🖥️开机 按钮"（整卡片重绘会处理新增，这里只处理隐藏）
        const statusStr = String(vm.vmStatus || vm.vmStatusShow || '');
        const isRunningNow = statusStr.includes('运行') || vm.vmStatus === 1 || vm.vmStatusCode === 1;
        if (isRunningNow) {
          const pBoot = document.getElementById(`pill-boot-${acc.id}-${usid}`);
          if (pBoot) pBoot.remove();
        }
      });
    } else if (isEcloud && acc.desktops) {
      // 【2026-09-24】移动公众：主键是 instanceId，胶囊 id 与移动爱家/天翼云不同前缀无关，
      // 但此处必须走 ecloud 自己的分支，避免误用 desktopId/objId 导致元素永远匹配不上。
      const isGlobalKeepAliveOff = f.keepAlive === false;

      if (multiStatusEl) {
        if (isGlobalKeepAliveOff) {
          multiStatusEl.innerHTML = `<span style="color: var(--text-muted); font-weight: 600;">⚪ 全局保活已关闭</span>`;
        } else {
          const anyKeepOn = acc.desktops.some(d => d.keepaliveEnabled !== false);
          const allKeepOn = acc.desktops.every(d => d.keepaliveEnabled !== false);
          if (allKeepOn && acc.desktops.length > 1) {
            multiStatusEl.innerHTML = `<span style="color: var(--success); font-weight: 600;">🟢 全量多机保活已激活</span>`;
          } else if (anyKeepOn) {
            multiStatusEl.innerHTML = `<span style="color: var(--accent); font-weight: 600;">🟡 按单机策略保活中</span>`;
          } else {
            multiStatusEl.innerHTML = `<span style="color: var(--text-muted); font-weight: 600;">⚪ 单机保活已全关</span>`;
          }
        }
      }

      acc.desktops.forEach(d => {
        const iid = String(d.instanceId || '');
        const isKeepaliveOn = d.keepaliveEnabled !== false;
        const pKeep = document.getElementById(`pill-keep-${acc.id}-${iid}`);
        if (pKeep) {
          let keepClass = isKeepaliveOn ? 'pill-on-keepalive' : 'pill-off-keepalive';
          let keepText = isKeepaliveOn ? '开' : '关';
          if (isGlobalKeepAliveOff && isKeepaliveOn) {
            keepClass = 'pill-paused';
            keepText = '待命(总关)';
          }
          pKeep.className = `pill-toggle-btn ${keepClass}`;
          pKeep.innerText = `⚡保活: ${keepText}`;
        }
        const pInterval = document.getElementById(`pill-interval-${acc.id}-${iid}`);
        if (pInterval && document.activeElement !== pInterval) {
          pInterval.value = d.keepaliveInterval ? String(d.keepaliveInterval) : '';
        }
      });
    } else if (!isYdpc && !isEcloud && acc.desktops) {
      const isGlobalKeepAliveOff = f.keepAlive === false;
      const isGlobalTasksOff = f.cloudHang === false && f.autoSign === false && f.aiChat === false;

      if (multiStatusEl) {
        if (isGlobalKeepAliveOff) {
          multiStatusEl.innerHTML = `<span style="color: var(--text-muted); font-weight: 600;">⚪ 全局保活已关闭</span>`;
        } else {
          const anyKeepOn = acc.desktops.some(d => d.keepaliveEnabled !== false);
          const allKeepOn = acc.desktops.every(d => d.keepaliveEnabled !== false);
          if (allKeepOn && acc.desktops.length > 1) {
            multiStatusEl.innerHTML = `<span style="color: var(--success); font-weight: 600;">🟢 全量多机保活已激活</span>`;
          } else if (anyKeepOn) {
            multiStatusEl.innerHTML = `<span style="color: var(--accent); font-weight: 600;">🟡 按单机策略保活中</span>`;
          } else {
            multiStatusEl.innerHTML = `<span style="color: var(--text-muted); font-weight: 600;">⚪ 单机保活已全关</span>`;
          }
        }
      }

      acc.desktops.forEach(d => {
        const targetId = String(d.desktopId || d.objId || d.desktopCode || '');
        const isKeepaliveOn = d.keepaliveEnabled !== false;
        const isTaskOn = d.taskEnabled !== false;
        const pKeep = document.getElementById(`pill-keep-${acc.id}-${targetId}`);
        if (pKeep) {
          let keepClass = isKeepaliveOn ? 'pill-on-keepalive' : 'pill-off-keepalive';
          let keepText = isKeepaliveOn ? '开' : '关';
          if (isGlobalKeepAliveOff && isKeepaliveOn) {
            keepClass = 'pill-paused';
            keepText = '待命(总关)';
          }
          pKeep.className = `pill-toggle-btn ${keepClass}`;
          pKeep.innerText = `⚡保活: ${keepText}`;
        }
        const pTask = document.getElementById(`pill-task-${acc.id}-${targetId}`);
        if (pTask) {
          let taskClass = isTaskOn ? 'pill-on-task' : 'pill-off-task';
          let taskText = isTaskOn ? '开' : '关';
          if (isGlobalTasksOff && isTaskOn) {
            taskClass = 'pill-paused';
            taskText = '待命(总关)';
          }
          pTask.className = `pill-toggle-btn ${taskClass}`;
          pTask.innerText = `🎯任务: ${taskText}`;
        }
        const pInterval = document.getElementById(`pill-interval-${acc.id}-${targetId}`);
        if (pInterval && document.activeElement !== pInterval) {
          pInterval.value = d.keepaliveInterval ? String(d.keepaliveInterval) : '';
        }
      });
    }
  });
}

// 账号卡片 HTML 模板生成
function renderAccounts(isSilent = false) {
  const container = document.getElementById("accounts-container");
  if (!container) return;

  // 1. 如果用户正在拖拽卡片或正在行内编辑备注名，跳过重绘避免打断交互
  if (draggedAccId || activeEditingAccId) return;

  // 如果未登录，严格阻断访客查看云电脑信息，只显示登录注册引导
  if (!currentUser) {
    container.innerHTML = `
      <div style="grid-column: 1 / -1; text-align: center; padding: 48px 24px; background: var(--bg-secondary); border-radius: var(--radius); border: 1px dashed var(--border); box-shadow: var(--shadow);">
        <div style="font-size: 40px; margin-bottom: 12px;">🔒</div>
        <h3 style="font-size: 17px; font-weight: 700; color: var(--text-main); margin-bottom: 8px;">请登录后查看与管理云电脑</h3>
        <p style="font-size: 13.5px; color: var(--text-muted); max-width: 500px; margin: 0 auto 20px auto;">
          为保障账号隐私安全与多用户隔离，未登录访客无法查看或添加云电脑。请登录已有账号，或免费注册新账号开启独立后台。
        </p>
        <div style="display: flex; gap: 12px; justify-content: center;">
          <button class="btn btn-primary" onclick="location.href = '/login'">🔑 立即登录</button>
          <button class="btn" onclick="location.href = '/login?mode=register'">✨ 免费注册新用户</button>
        </div>
      </div>
    `;
    return;
  }

  // 智能切换平台视图 Tab 栏：只有同时存在 >=2 个平台（天翼云 / 移动爱家 / 移动公众）时才显示，
  // 单一平台时自动隐藏；同时按"实际出现的平台"逐个显隐各自按钮，避免出现点了没内容的空 Tab。
  const presentPlatforms = getPresentPlatforms();
  const viewTabsGroup = document.getElementById("account-view-tabs-group");
  if (viewTabsGroup) {
    if (presentPlatforms.size >= 2) {
      viewTabsGroup.style.display = "flex";
    } else {
      viewTabsGroup.style.display = "none";
      activeAccountViewTab = 'all'; // 自动还原
    }
  }
  const tabBtnMap = { ctyun: 'view-tab-ctyun', ydpc: 'view-tab-ydpc', ecloud: 'view-tab-ecloud', cloudphone: 'view-tab-cloudphone', migu: 'view-tab-migu', teleagent: 'view-tab-teleagent' };
  for (const [pf, btnId] of Object.entries(tabBtnMap)) {
    const btn = document.getElementById(btnId);
    if (!btn) continue;
    const present = presentPlatforms.has(pf);
    btn.style.display = present ? '' : 'none';
    if (!present && activeAccountViewTab === pf) activeAccountViewTab = 'all';
  }

  // 根据当前视图过滤账号
  const filteredAccounts = getFilteredAccounts();

  if (!filteredAccounts || filteredAccounts.length === 0) {
    const tabNameMap = { ydpc: '移动爱家', ctyun: '天翼云电脑', ecloud: '移动公众', cloudphone: '移动云手机', migu: '咪咕云电脑', teleagent: 'TeleAgent 云电脑' };
    const tabName = tabNameMap[activeAccountViewTab] || '云电脑';
    container.innerHTML = `
      <div style="grid-column: 1 / -1; text-align: center; padding: 40px; color: var(--text-muted); background: var(--bg-secondary); border-radius: var(--radius); border: 1px dashed var(--border);">
        <p style="font-size: 15px; margin-bottom: 12px;">当前暂未配置【${tabName}】设备</p>
        <button class="btn btn-primary" onclick="openAddAccountModal()">➕ 立即添加云电脑</button>
      </div>
    `;
    return;
  }

  const cols = getGridColumns();
  const slots = loadGridSlots(filteredAccounts, cols);

  // 2. 检查是否可无感局部原地更新 (In-Place Update)
  // 如果现有的 DOM 卡片结构和 slots 一致，直接更新动态文本与指标，100% 避免销毁 DOM 和触发表单/滚动条复位！
  if (isSilent) {
    const existingChildren = container.children;
    let matchExact = existingChildren.length === slots.length;
    if (matchExact) {
      for (let i = 0; i < slots.length; i++) {
        const expectedAccId = slots[i];
        const el = existingChildren[i];
        if (!expectedAccId) {
          if (!el.classList.contains("grid-empty-slot")) { matchExact = false; break; }
        } else {
          if (!el.classList.contains("account-card") || el.dataset.accId !== expectedAccId) { matchExact = false; break; }
        }
      }
    }

    if (matchExact) {
      updateAccountsInPlace(filteredAccounts);
      return;
    }
  }

  // 3. 结构发生变动时的平滑重绘：锁定高度与滚动位置
  const prevScrollY = window.scrollY || window.pageYOffset || 0;
  const currentHeight = container.offsetHeight;
  if (currentHeight > 0) {
    container.style.minHeight = `${currentHeight}px`;
  }

  const fragment = document.createDocumentFragment();

  slots.forEach((accId, slotIndex) => {
    if (!accId) {
      const emptySlot = document.createElement("div");
      emptySlot.className = "grid-empty-slot";
      emptySlot.dataset.slot = slotIndex;
      emptySlot.innerHTML = "";
      emptySlot.addEventListener("dragover", handleSlotDragOver);
      emptySlot.addEventListener("dragleave", handleSlotDragLeave);
      emptySlot.addEventListener("drop", handleSlotDrop);
      fragment.appendChild(emptySlot);
      return;
    }

    const acc = filteredAccounts.find(a => a.id === accId);
    if (!acc) return;

    const card = buildAccountCardElement(acc, slotIndex);
    fragment.appendChild(card);
  });

  container.innerHTML = "";
  container.appendChild(fragment);

  // 渲染完成释放高度并确保滚动位置绝对稳定
  requestAnimationFrame(() => {
    container.style.minHeight = "";
    if (Math.abs(window.scrollY - prevScrollY) > 2) {
      window.scrollTo({ top: prevScrollY, behavior: "instant" });
    }
  });
}

// ==========================================
// 卡片自由网格插槽拖拽交互与持久化
// ==========================================
let draggedCardEl = null;
let draggedAccId = null;
let draggedSlotIndex = null;

function handleCardDragStart(e) {
  draggedCardEl = this;
  draggedAccId = this.dataset.accId;
  draggedSlotIndex = parseInt(this.dataset.slot, 10);
  this.classList.add("dragging");
  e.dataTransfer.effectAllowed = "move";
  e.dataTransfer.setData("text/plain", draggedAccId);

  // 激活所有可放置空位插槽的高亮
  document.querySelectorAll(".grid-empty-slot").forEach(s => s.classList.add("droppable"));
}

function handleCardDragOver(e) {
  e.preventDefault();
  e.dataTransfer.dropEffect = "move";
  if (this !== draggedCardEl) {
    this.classList.add("drag-over");
  }
}

function handleCardDragLeave(e) {
  this.classList.remove("drag-over");
}

function handleSlotDragOver(e) {
  e.preventDefault();
  e.dataTransfer.dropEffect = "move";
  this.classList.add("drag-over");
}

function handleSlotDragLeave(e) {
  this.classList.remove("drag-over");
}

function handleSlotDrop(e) {
  e.preventDefault();
  this.classList.remove("drag-over");
  const targetSlot = parseInt(this.dataset.slot, 10);
  if (isNaN(targetSlot) || isNaN(draggedSlotIndex) || targetSlot === draggedSlotIndex || !draggedAccId) return;

  const cols = getGridColumns();
  const currentAccs = getFilteredAccounts();
  const slots = loadGridSlots(currentAccs, cols);

  // 移动卡片到目标空位插槽
  slots[draggedSlotIndex] = null;
  slots[targetSlot] = draggedAccId;

  saveGridSlots(slots);
  renderAccounts();
  saveAccountsOrderFromSlots(slots);
}

function handleCardDrop(e) {
  e.preventDefault();
  this.classList.remove("drag-over");
  const targetSlot = parseInt(this.dataset.slot, 10);
  if (isNaN(targetSlot) || isNaN(draggedSlotIndex) || targetSlot === draggedSlotIndex || !draggedAccId) return;

  const cols = getGridColumns();
  const currentAccs = getFilteredAccounts();
  const slots = loadGridSlots(currentAccs, cols);

  // 互换两个插槽的内容
  const temp = slots[targetSlot];
  slots[targetSlot] = draggedAccId;
  slots[draggedSlotIndex] = temp;

  saveGridSlots(slots);
  renderAccounts();
  saveAccountsOrderFromSlots(slots);
}

function handleCardDragEnd(e) {
  this.classList.remove("dragging");
  draggedCardEl = null;
  draggedAccId = null;
  draggedSlotIndex = null;
  document.querySelectorAll(".account-card, .grid-empty-slot").forEach(c => {
    c.classList.remove("drag-over");
    c.classList.remove("droppable");
  });
}

function saveAccountsOrderFromSlots(slots) {
  const orderedIds = slots.filter(Boolean);
  for (const a of accounts) {
    if (!orderedIds.includes(a.id)) orderedIds.push(a.id);
  }
  accounts.sort((a, b) => {
    const idxA = orderedIds.indexOf(a.id);
    const idxB = orderedIds.indexOf(b.id);
    return (idxA === -1 ? 999 : idxA) - (idxB === -1 ? 999 : idxB);
  });
  saveAccountsOrder();
}

async function saveAccountsOrder() {
  const orderedIds = accounts.map(a => a.id);
  try {
    await authFetch("/api/accounts/reorder", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderedIds })
    });
  } catch (e) {}
}

// 账号备注名即点即改 (Inline Edit)
function startInlineEditName(accId) {
  activeEditingAccId = accId;
  const textEl = document.getElementById(`acc-name-text-${accId}`);
  const inputEl = document.getElementById(`acc-name-input-${accId}`);
  if (!textEl || !inputEl) return;
  textEl.classList.add("hidden");
  inputEl.classList.remove("hidden");
  inputEl.focus();
  inputEl.select();
}

function handleInlineNameKey(e, accId) {
  if (e.key === "Enter") {
    e.preventDefault();
    const inputEl = document.getElementById(`acc-name-input-${accId}`);
    if (inputEl) inputEl.blur();
  } else if (e.key === "Escape") {
    e.preventDefault();
    activeEditingAccId = null;
    const acc = accounts.find(a => a.id === accId);
    const textEl = document.getElementById(`acc-name-text-${accId}`);
    const inputEl = document.getElementById(`acc-name-input-${accId}`);
    if (inputEl && textEl) {
      inputEl.value = acc ? (acc.name || acc.user) : inputEl.value;
      inputEl.classList.add("hidden");
      textEl.classList.remove("hidden");
    }
  }
}

async function saveInlineName(accId) {
  const acc = accounts.find(a => a.id === accId);
  const textEl = document.getElementById(`acc-name-text-${accId}`);
  const inputEl = document.getElementById(`acc-name-input-${accId}`);
  const labelEl = document.getElementById(`acc-name-val-${accId}`);
  if (!acc || !inputEl || !textEl) {
    activeEditingAccId = null;
    return;
  }

  const newName = inputEl.value.trim();
  const oldName = acc.name || acc.user;
  activeEditingAccId = null;

  // 切回展示态
  inputEl.classList.add("hidden");
  textEl.classList.remove("hidden");

  // 如果内容没变或为空则还原
  if (!newName || newName === oldName) {
    inputEl.value = oldName;
    return;
  }

  // 响应式即时渲染 (Optimistic UI)
  const previousName = acc.name;
  acc.name = newName;
  if (labelEl) labelEl.textContent = newName;

  // 响应式更新头像字母
  const avatarEl = document.getElementById(`acc-avatar-${accId}`);
  if (avatarEl) avatarEl.textContent = (newName || acc.user)[0].toUpperCase();

  try {
    const res = await authFetch(`/api/accounts/${accId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: newName })
    });
    if (res.ok) {
      showToast(`账号备注已成功修改为 "${newName}"`, "success");
    } else {
      const err = await res.json();
      showToast("修改失败: " + (err.error || "未知错误"), "error");
      acc.name = previousName;
      if (labelEl) labelEl.textContent = previousName || acc.user;
      inputEl.value = previousName || acc.user;
      if (avatarEl) avatarEl.textContent = (previousName || acc.user)[0].toUpperCase();
    }
  } catch (e) {
    showToast("网络请求异常: " + e.message, "error");
    acc.name = previousName;
    if (labelEl) labelEl.textContent = previousName || acc.user;
    inputEl.value = previousName || acc.user;
    if (avatarEl) avatarEl.textContent = (previousName || acc.user)[0].toUpperCase();
  }
}

// 快速切换开关
async function toggleFeature(accId, featureKey, checked) {
  const acc = accounts.find(a => a.id === accId);
  if (!acc) return;
  acc.features = acc.features || {};
  acc.features[featureKey] = checked;

  // 立即刷新卡片视图以联动反映单机与全局层叠状态
  renderAccounts();

  try {
    const res = await authFetch(`/api/accounts/${accId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ features: acc.features })
    });
    if (res.ok) {
      showToast(`已${checked ? '开启' : '关闭'}该功能`, "success");
    } else {
      showToast("更新失败", "error");
      // 更新失败则还原界面的复选状态
      acc.features[featureKey] = !checked;
      renderAccounts();
    }
  } catch (e) {
    showToast("网络请求异常: " + e.message, "error");
    acc.features[featureKey] = !checked;
    renderAccounts();
  }
}

// 单台云电脑独立特性开关切换 (优化为原地乐观更新与异步上报)
async function toggleVmFeature(accId, vmKey, featureName, nextVal) {
  // 【2026-09-23 修订】移动云"自动开机守护"开关已恢复放行，开机走 CAG HTTPS 干净通道
  // （账号自有 firm-auth 凭据 + RSA 公钥动态获取 + 保留 TLS 证书校验）。
  // 伪造身份 / 硬编码第三方凭据 / 关证书 等红线仍被回归组 7 机械拦截。
  // 支持的单机开关：keepaliveEnabled / taskEnabled / autoBootEnabled / keepaliveInterval

  const acc = accounts.find(a => a.id === accId);
  if (!acc) return;

  const isYdpc = acc.platform === 'ydpc';
  const isEcloud = acc.platform === 'ecloud';
  if (isYdpc) {
    acc.vms = acc.vms || [];
    const targetVm = acc.vms.find(v => String(v.userServiceId) === String(vmKey));
    if (targetVm) targetVm[featureName] = nextVal;
  } else if (isEcloud) {
    // 移动公众：单机主键为 instanceId（与 ydpc 的 userServiceId、天翼云的 desktopId 各自独立）
    acc.desktops = acc.desktops || [];
    const targetD = acc.desktops.find(d => String(d.instanceId) === String(vmKey));
    if (targetD) targetD[featureName] = nextVal;
  } else if (acc.platform === 'cloudphone') {
    acc.instances = acc.instances || [];
    const targetInstance = acc.instances.find(instance => String(instance.instanceId) === String(vmKey));
    if (targetInstance) targetInstance[featureName] = nextVal;
  } else {
    acc.desktops = acc.desktops || [];
    const targetD = acc.desktops.find(d => String(d.desktopId || d.objId) === String(vmKey));
    if (targetD) targetD[featureName] = nextVal;
  }

  // 1. 立即乐观更新 DOM 按钮状态
  let prefixKey = '';
  let onClass = '';
  let offClass = '';
  let labelPrefix = '';
  if (featureName === 'keepaliveEnabled') {
    prefixKey = 'pill-keep-';
    onClass = 'pill-on-keepalive';
    offClass = 'pill-off-keepalive';
    labelPrefix = '⚡保活: ';
  } else if (featureName === 'taskEnabled') {
    prefixKey = 'pill-task-';
    onClass = 'pill-on-task';
    offClass = 'pill-off-task';
    labelPrefix = '🎯任务: ';
  } else if (featureName === 'autoBootEnabled') {
    // 【2026-09-23 新增】单机自动开机守护胶囊（移动云卡片行内）
    prefixKey = 'pill-autoboot-';
    onClass = 'pill-on-keepalive';
    offClass = 'pill-off-keepalive';
    labelPrefix = '🛡️守护: ';
  }

  const pillBtn = prefixKey ? document.getElementById(prefixKey + accId + '-' + vmKey) : null;
  if (pillBtn) {
    pillBtn.classList.remove(onClass, offClass);
    pillBtn.classList.add(nextVal ? onClass : offClass);
    pillBtn.innerText = labelPrefix + (nextVal ? '开' : '关');
    pillBtn.onclick = () => toggleVmFeature(accId, vmKey, featureName, !nextVal);
  }

  const featureCn = featureName === 'keepaliveEnabled' ? '单机独立保活'
    : featureName === 'taskEnabled' ? '单机自动化任务'
    : featureName === 'autoBootEnabled' ? '单机自动开机守护'
    : featureName;
  try {
    const res = await authFetch(`/api/accounts/${accId}/vm-feature`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ vmId: vmKey, desktopId: vmKey, feature: featureName, value: nextVal })
    });
    if (res.ok) {
      showToast(`已${nextVal ? '开启' : '关闭'}${featureCn}`, "success");
    } else {
      const data = await res.json();
      showToast(data.error || "更新失败", "error");
      await loadAccounts(true);
    }
  } catch (e) {
    showToast("网络请求异常: " + e.message, "error");
    await loadAccounts(true);
  }
}

// 单台云电脑独立保活周期调整
async function changeVmInterval(accId, vmKey, value) {
  const acc = accounts.find(a => a.id === accId);
  if (!acc) return;

  const numVal = parseInt(value);
  const finalVal = (!isNaN(numVal) && numVal > 0) ? numVal : null;

  const isYdpc = acc.platform === 'ydpc';
  const isEcloud = acc.platform === 'ecloud';
  if (isYdpc) {
    acc.vms = acc.vms || [];
    const targetVm = acc.vms.find(v => String(v.userServiceId) === String(vmKey));
    if (targetVm) targetVm.keepaliveInterval = finalVal;
  } else if (isEcloud) {
    acc.desktops = acc.desktops || [];
    const targetD = acc.desktops.find(d => String(d.instanceId) === String(vmKey));
    if (targetD) targetD.keepaliveInterval = finalVal;
  } else if (acc.platform === 'cloudphone') {
    acc.instances = acc.instances || [];
    const targetInstance = acc.instances.find(instance => String(instance.instanceId) === String(vmKey));
    if (targetInstance) targetInstance.keepaliveInterval = finalVal;
  } else {
    acc.desktops = acc.desktops || [];
    const targetD = acc.desktops.find(d => String(d.desktopId || d.objId) === String(vmKey));
    if (targetD) targetD.keepaliveInterval = finalVal;
  }

  // 立即刷新卡片以联动反映多机周期概览
  renderAccounts();

  try {
    const res = await authFetch(`/api/accounts/${accId}/vm-feature`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ vmId: vmKey, desktopId: vmKey, feature: 'keepaliveInterval', value: finalVal })
    });
    if (res.ok) {
      showToast(`已将该主机保活周期调整为: ${finalVal ? ((isYdpc || isEcloud) ? Math.round(finalVal / 60) + '分钟' : finalVal + '秒') : '继承账号默认'}`, "success");
    } else {
      const data = await res.json();
      showToast(data.error || "更新失败", "error");
      await loadAccounts(true);
    }
  } catch (e) {
    showToast("网络请求异常: " + e.message, "error");
    await loadAccounts(true);
  }
}

// 单台天翼云电脑快捷开机
async function bootCtyunVm(accId, desktopId) {
  showToast("正在向天翼云下发开机指令...", "info");
  try {
    const res = await authFetch(`/api/accounts/${accId}/power/poweron?desktopId=${encodeURIComponent(desktopId)}`, {
      method: "POST"
    });
    const data = await res.json();
    if (res.ok) {
      showToast(data.msg || "🎉 开机指令下发成功，云电脑正在启动中！", "success");
      setTimeout(() => loadAccounts(true), 3000);
    } else {
      showToast(data.error || "开机指令下发失败", "error");
    }
  } catch (e) {
    showToast("网络异常: " + e.message, "error");
  }
}

// 3. 添加/编辑账号
async function refreshModalCaptcha() {
  const user = document.getElementById("acc-user").value.trim() || '13800000000';
  let devCode = document.getElementById("acc-device-code").value.trim();
  const imgEl = document.getElementById("acc-captcha-img");
  const loadingEl = document.getElementById("acc-captcha-loading");

  loadingEl.style.display = "inline";
  loadingEl.innerText = "获取中...";
  imgEl.style.display = "none";

  try {
    const res = await authFetch(`/api/captcha/${encodeURIComponent(user)}?deviceCode=${encodeURIComponent(devCode)}`);
    const data = await res.json();
    if (res.ok && data.success) {
      currentCaptchaChallenge = data;
      document.getElementById("acc-challenge-id").value = data.challengeId;
      document.getElementById("acc-challenge-code").value = data.challengeCode;
      if (data.deviceCode) {
        document.getElementById("acc-device-code").value = data.deviceCode;
      }
      imgEl.src = data.captchaImage;
      imgEl.style.display = "block";
      loadingEl.style.display = "none";
    } else {
      loadingEl.innerText = "获取失败，点击重试";
    }
  } catch (e) {
    loadingEl.innerText = "网络异常，点击重试";
  }
}

function switchAccountLoginTab(tab) {
  const btnQr = document.getElementById("tab-btn-qrcode");
  const btnPwd = document.getElementById("tab-btn-pwd");
  const panelQr = document.getElementById("login-panel-qrcode");
  const panelPwd = document.getElementById("login-panel-pwd");
  const btnSave = document.getElementById("btn-save-account-pwd");

  if (tab === 'qrcode') {
    if (btnQr) { btnQr.className = "btn btn-sm btn-primary"; }
    if (btnPwd) { btnPwd.className = "btn btn-sm"; }
    if (panelQr) panelQr.classList.remove("hidden");
    if (panelPwd) panelPwd.classList.add("hidden");
    if (btnSave) btnSave.style.display = "none";
    loadQrCodeForModal();
  } else {
    if (btnQr) { btnQr.className = "btn btn-sm"; }
    if (btnPwd) { btnPwd.className = "btn btn-sm btn-primary"; }
    if (panelQr) panelQr.classList.add("hidden");
    if (panelPwd) panelPwd.classList.remove("hidden");
    if (btnSave) btnSave.style.display = "inline-block";
    if (qrPollingTimer) { clearInterval(qrPollingTimer); qrPollingTimer = null; }
    setTimeout(refreshModalCaptcha, 200);
  }
}

async function loadQrCodeForModal() {
  if (qrPollingTimer) { clearInterval(qrPollingTimer); qrPollingTimer = null; }
  const imgEl = document.getElementById("acc-qrcode-img");
  const loadingEl = document.getElementById("acc-qrcode-loading");
  const hintEl = document.getElementById("acc-qrcode-hint");

  if (imgEl) imgEl.style.display = "none";
  if (loadingEl) { loadingEl.style.display = "flex"; loadingEl.innerText = "正在生成官方二维码..."; }
  if (hintEl) { hintEl.innerText = "等待扫码确认中..."; hintEl.style.color = "var(--accent)"; }

  try {
    const res = await authFetch("/api/account/qrcode/generate", { method: "POST" });
    const data = await res.json();
    if (res.ok && data.success && data.qrUrl) {
      currentQrCodeId = data.qrCodeId;
      // 使用快速 QR 渲染引擎
      const qrApiUrl = `https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=${encodeURIComponent(data.qrUrl)}`;
      if (imgEl) {
        imgEl.src = qrApiUrl;
        imgEl.onload = () => {
          imgEl.style.display = "block";
          if (loadingEl) loadingEl.style.display = "none";
        };
      }

      // 启动 2 秒轮询看门狗 (每次轮询动态读取用户实时填写的账号备注名与目标重登账号ID)
      const currentAccId = document.getElementById("acc-id") ? document.getElementById("acc-id").value : "";
      const accIdParam = currentAccId ? `&accId=${encodeURIComponent(currentAccId)}` : "";
      qrPollingTimer = setInterval(async () => {
        try {
          const currentNameVal = document.getElementById("qrcode-acc-name") ? document.getElementById("qrcode-acc-name").value.trim() : "";
          const sRes = await authFetch(`/api/account/qrcode/status?qrCodeId=${encodeURIComponent(currentQrCodeId)}&deviceCode=${encodeURIComponent(data.deviceCode)}&accountName=${encodeURIComponent(currentNameVal)}${accIdParam}`);
          const sData = await sRes.json();
          if (sData.success) {
            if (sData.codeStatus === 'scaned') {
              if (hintEl) { hintEl.innerText = "📱 手机端已扫描，请在手机上点击【确认登录】..."; hintEl.style.color = "var(--success)"; }
            } else if (sData.codeStatus === 'authorize') {
              if (qrPollingTimer) { clearInterval(qrPollingTimer); qrPollingTimer = null; }
              showToast(sData.isReAuth ? "🎉 官方扫码重新授权成功！已恢复在线保活！" : "🎉 官方扫码授权成功！云电脑已上线！", "success");
              closeModal("account-modal");
              loadAccounts();
            } else if (sData.codeStatus === 'expire') {
              if (qrPollingTimer) { clearInterval(qrPollingTimer); qrPollingTimer = null; }
              if (hintEl) { hintEl.innerText = "⚠️ 二维码已失效，点击刷新重试"; hintEl.style.color = "var(--danger)"; }
              if (imgEl) imgEl.style.display = "none";
              if (loadingEl) {
                loadingEl.style.display = "flex";
                loadingEl.innerHTML = `<button class="btn btn-sm btn-primary" onclick="loadQrCodeForModal()">🔄 刷新二维码</button>`;
              }
            }
          }
        } catch (e) {}
      }, 2000);
    } else {
      if (loadingEl) loadingEl.innerText = "获取二维码失败: " + (data.error || '接口异常');
    }
  } catch (e) {
    if (loadingEl) loadingEl.innerText = "网络异常，点击重试";
  }
}

function openAddAccountModal() {
  // 会员未开通/已到期：任何平台都不能添加，直接给出明确提示。
  if (currentUser && getMembershipPlatforms().length === 0) {
    showToast('当前账号未开通会员或会员已到期，无法添加账号。请联系管理员开通 VIP / SVIP。', 'error');
    return;
  }
  document.getElementById("acc-id").value = "";
  document.getElementById("acc-name").value = "";
  document.getElementById("acc-user").value = "";
  document.getElementById("acc-password").value = "";
  document.getElementById("acc-captcha-code").value = "";
  document.getElementById("acc-device-code").value = "";
  const qrNameEl = document.getElementById("qrcode-acc-name");
  if (qrNameEl) qrNameEl.value = "";
  const ydNameEl = document.getElementById("ydpc-name");
  if (ydNameEl) ydNameEl.value = "";
  const ydUserEl = document.getElementById("ydpc-user");
  if (ydUserEl) ydUserEl.value = "";
  const ydPwdEl = document.getElementById("ydpc-password");
  if (ydPwdEl) ydPwdEl.value = "";
  const ydCaptchaCode = document.getElementById("ydpc-captcha-code");
  if (ydCaptchaCode) ydCaptchaCode.value = "";
  const ydRandomCode = document.getElementById("ydpc-random-code");
  if (ydRandomCode) ydRandomCode.value = "";
  const ydImg = document.getElementById("ydpc-captcha-img");
  if (ydImg) ydImg.style.display = "none";
  const ydLoading = document.getElementById("ydpc-captcha-loading");
  if (ydLoading) {
    ydLoading.style.display = "inline";
    ydLoading.innerText = "点击获取验证码";
  }

  // 移动公众：清空字段并收起短信验证区、丢弃上一轮待定登录
  pendingEcloudLogin = null;
  const ecName = document.getElementById("ecloud-name");
  if (ecName) ecName.value = "";
  const ecUser = document.getElementById("ecloud-user");
  if (ecUser) ecUser.value = "";
  const ecPwd = document.getElementById("ecloud-password");
  if (ecPwd) ecPwd.value = "";
  const ecCode = document.getElementById("ecloud-sms-code");
  if (ecCode) ecCode.value = "";
  const ecInterval = document.getElementById("ecloud-interval");
  if (ecInterval) ecInterval.value = "300";
  resetEcloudSmsGroup();

  const cpName = document.getElementById('cloudphone-name');
  if (cpName) cpName.value = '';
  resetCloudphoneAddLoginUi();
  const mgName = document.getElementById('migu-name');
  if (mgName) mgName.value = '';
  const mgNamePwd = document.getElementById('migu-name-pwd');
  if (mgNamePwd) mgNamePwd.value = '';
  const mgUser = document.getElementById('migu-user');
  if (mgUser) mgUser.value = '';
  const mgPassword = document.getElementById('migu-password');
  if (mgPassword) mgPassword.value = '';
  const mgCaptcha = document.getElementById('migu-add-captcha');
  if (mgCaptcha) mgCaptcha.value = '';
  resetMiguAddLoginUi();

  // TeleAgent：token 不回显（服务端也不下发），新增时必须重新粘贴
  const taNameEl = document.getElementById('teleagent-name');
  if (taNameEl) taNameEl.value = '';
  const taTokenEl = document.getElementById('teleagent-token');
  if (taTokenEl) taTokenEl.value = '';
  const taUserEl = document.getElementById('teleagent-user');
  if (taUserEl) taUserEl.value = '';
  const taPwdEl = document.getElementById('teleagent-password');
  if (taPwdEl) taPwdEl.value = '';
  const taAuthEl = document.getElementById('teleagent-auth-mode');
  if (taAuthEl) taAuthEl.value = 'password';
  switchTeleAgentAuthMode('password');
  const taModeEl = document.getElementById('teleagent-mode');
  if (taModeEl) taModeEl.value = 'session';
  const taIntervalEl = document.getElementById('teleagent-interval');
  if (taIntervalEl) taIntervalEl.value = '300';
  const taKickEl = document.getElementById('teleagent-kickwait');
  if (taKickEl) taKickEl.value = '1800';
  const taMoveEl = document.getElementById('teleagent-move');
  if (taMoveEl) taMoveEl.value = '30';

  const platformTabs = document.getElementById("platform-tabs-container");
  if (platformTabs) platformTabs.style.display = "flex";

  const tabContainer = document.getElementById("acc-login-tabs");
  if (tabContainer) tabContainer.style.display = "flex";

  openModal("account-modal");
  refreshAddPlatformTabs();
  // 默认落在当前会员可用的第一个平台，避免打开就被锁定的面板挡住。
  const firstAllowed = ['ctyun', 'ydpc', 'ecloud', 'cloudphone', 'migu', 'teleagent']
    .find(p => getMembershipPlatforms().includes(p)) || 'ctyun';
  switchAddAccountPlatform(firstAllowed);
}

async function refreshYdpcModalCaptcha() {
  const imgEl = document.getElementById("ydpc-captcha-img");
  const loadingEl = document.getElementById("ydpc-captcha-loading");
  const randomCodeEl = document.getElementById("ydpc-random-code");

  if (loadingEl) {
    loadingEl.style.display = "inline";
    loadingEl.innerText = "获取中...";
  }
  if (imgEl) imgEl.style.display = "none";

  try {
    const res = await authFetch('/api/ydpc/captcha');
    const data = await res.json();
    if (res.ok && data.success && data.image) {
      if (randomCodeEl) randomCodeEl.value = data.randomCode || '';
      if (imgEl) {
        imgEl.src = data.image;
        imgEl.style.display = "block";
      }
      if (loadingEl) loadingEl.style.display = "none";
    } else {
      if (loadingEl) loadingEl.innerText = "获取失败，点击重试";
    }
  } catch (e) {
    if (loadingEl) loadingEl.innerText = "获取失败，点击重试";
  }
}

function switchAddAccountPlatform(platform) {
  currentAddPlatform = platform;
  const tabCt = document.getElementById("platform-tab-ctyun");
  const tabYd = document.getElementById("platform-tab-ydpc");
  const tabEc = document.getElementById("platform-tab-ecloud");
  const tabCp = document.getElementById("platform-tab-cloudphone");
  const tabMg = document.getElementById("platform-tab-migu");
  const tabTa = document.getElementById("platform-tab-teleagent");
  const panelCt = document.getElementById("panel-add-ctyun");
  const panelYd = document.getElementById("panel-add-ydpc");
  const panelEc = document.getElementById("panel-add-ecloud");
  const panelCp = document.getElementById("panel-add-cloudphone");
  const panelMg = document.getElementById("panel-add-migu");
  const panelTa = document.getElementById("panel-add-teleagent");
  const btnSaveCt = document.getElementById("btn-save-account-pwd");
  const btnSaveYd = document.getElementById("btn-save-account-ydpc");
  const btnSaveEc = document.getElementById("btn-save-account-ecloud");
  const btnSaveCp = document.getElementById("btn-save-account-cloudphone");
  const btnSaveMg = document.getElementById("btn-save-account-migu");
  const btnSaveTa = document.getElementById("btn-save-account-teleagent");
  const loginTabs = document.getElementById("acc-login-tabs");
  const modalTitle = document.getElementById("modal-account-title");
  const isNew = !document.getElementById("acc-id").value;

  // 先统一收起全部面板/按钮，再按平台单独展开（三平台各自独立，不互相污染）
  if (tabCt) tabCt.className = "btn btn-sm";
  if (tabYd) tabYd.className = "btn btn-sm";
  if (tabEc) tabEc.className = "btn btn-sm";
  if (tabCp) tabCp.className = "btn btn-sm";
  if (tabMg) tabMg.className = "btn btn-sm";
  if (tabTa) tabTa.className = "btn btn-sm";
  if (panelCt) panelCt.classList.add("hidden");
  if (panelYd) panelYd.classList.add("hidden");
  if (panelEc) panelEc.classList.add("hidden");
  if (panelCp) panelCp.classList.add("hidden");
  if (panelMg) panelMg.classList.add("hidden");
  if (panelTa) panelTa.classList.add("hidden");
  if (btnSaveCt) btnSaveCt.style.display = "none";
  if (btnSaveYd) btnSaveYd.style.display = "none";
  if (btnSaveEc) btnSaveEc.style.display = "none";
  if (btnSaveCp) btnSaveCp.style.display = "none";
  if (btnSaveMg) btnSaveMg.style.display = "none";
  if (btnSaveTa) btnSaveTa.style.display = "none";

  if (platform === 'teleagent') {
    if (tabTa) tabTa.className = "btn btn-sm btn-primary";
    if (panelTa) panelTa.classList.remove("hidden");
    if (btnSaveTa) btnSaveTa.style.display = "inline-block";
    if (modalTitle && isNew) modalTitle.innerText = "添加 TeleAgent 云电脑";
    if (loginTabs) loginTabs.style.display = "none";
    if (qrPollingTimer) { clearInterval(qrPollingTimer); qrPollingTimer = null; }
    return;
  }

  if (platform === 'migu') {
    if (tabMg) tabMg.className = "btn btn-sm btn-primary";
    if (panelMg) panelMg.classList.remove("hidden");
    if (btnSaveMg) btnSaveMg.style.display = "inline-block";
    if (modalTitle) modalTitle.innerText = "添加咪咕快游云电脑";
    if (loginTabs) loginTabs.style.display = "none";
    if (qrPollingTimer) { clearInterval(qrPollingTimer); qrPollingTimer = null; }
    if (!miguAddLoginState.accId) switchMiguAddLoginTab('qr');
    return;
  }

  if (platform === 'cloudphone') {
    if (tabCp) tabCp.className = "btn btn-sm btn-primary";
    if (panelCp) panelCp.classList.remove("hidden");
    if (btnSaveCp) btnSaveCp.style.display = "inline-block";
    if (modalTitle) modalTitle.innerText = "添加移动云手机账号";
    if (loginTabs) loginTabs.style.display = "none";
    if (qrPollingTimer) { clearInterval(qrPollingTimer); qrPollingTimer = null; }
    return;
  }

  if (platform === 'ydpc') {
    if (tabYd) tabYd.className = "btn btn-sm btn-primary";
    if (panelYd) panelYd.classList.remove("hidden");
    if (btnSaveYd) btnSaveYd.style.display = "inline-block";
    if (modalTitle) modalTitle.innerText = "添加移动爱家账号";
    if (loginTabs) loginTabs.style.display = "none";
    if (qrPollingTimer) { clearInterval(qrPollingTimer); qrPollingTimer = null; }
    return;
  }

  if (platform === 'ecloud') {
    // 移动公众：登录 UI **独立设计** —— 不使用天翼云扫码、不使用移动爱家图形验证码，
    // 而是「账号+密码」→（按需）进入短信验证的两段式。
    if (tabEc) tabEc.className = "btn btn-sm btn-primary";
    if (panelEc) panelEc.classList.remove("hidden");
    if (btnSaveEc) btnSaveEc.style.display = "inline-block";
    if (modalTitle) modalTitle.innerText = pendingEcloudLogin ? "移动公众账号 · 短信验证" : "添加移动公众账号";
    if (loginTabs) loginTabs.style.display = "none";
    if (qrPollingTimer) { clearInterval(qrPollingTimer); qrPollingTimer = null; }
    return;
  }

  // 天翼云
  if (tabCt) tabCt.className = "btn btn-sm btn-primary";
  if (panelCt) panelCt.classList.remove("hidden");
  if (modalTitle && isNew) modalTitle.innerText = "添加天翼云电脑账号";
  if (isNew) {
    if (loginTabs) loginTabs.style.display = "flex";
    switchAccountLoginTab('qrcode');
  }
}

async function saveYdpcAccount() {
  const accId = document.getElementById("acc-id") ? document.getElementById("acc-id").value : "";
  const name = document.getElementById("ydpc-name") ? document.getElementById("ydpc-name").value.trim() : "";
  const user = document.getElementById("ydpc-user") ? document.getElementById("ydpc-user").value.trim() : "";
  const password = document.getElementById("ydpc-password") ? document.getElementById("ydpc-password").value.trim() : "";
  const accountType = document.getElementById("ydpc-account-type") ? document.getElementById("ydpc-account-type").value : "main";
  const keepaliveInterval = document.getElementById("ydpc-interval") ? parseInt(document.getElementById("ydpc-interval").value) || 600 : 600;
  const verificationCode = document.getElementById("ydpc-captcha-code") ? document.getElementById("ydpc-captcha-code").value.trim() : "";
  const randomCode = document.getElementById("ydpc-random-code") ? document.getElementById("ydpc-random-code").value.trim() : "";

  if (!user || !password) {
    showToast("请输入移动爱家手机号和密码", "error");
    return;
  }

  if (accId) {
    // 编辑修改模式
    showToast("正在保存移动爱家账号修改并重新同步...", "info");
    try {
      const existingAcc = accounts.find(a => a.id === accId) || {};
      const features = {
        controlPlaneKeepalive: existingAcc.features?.controlPlaneKeepalive !== false,
        mqttKeepAlive: existingAcc.features?.mqttKeepAlive !== false,
        dataPlaneKeepalive: existingAcc.features?.dataPlaneKeepalive !== false,
        autoBoot: existingAcc.features?.autoBoot !== false,
        keepAlive: existingAcc.features?.keepAlive !== false
      };

      const res = await authFetch(`/api/accounts/${accId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name || user,
          user,
          password,
          accountType,
          keepaliveInterval,
          features
        })
      });
      const data = await res.json();
      if (res.ok) {
        showToast("🎉 移动爱家账号修改已保存！", "success");
        closeModal("account-modal");
        await loadAccounts(true);
      } else {
        showToast(data.error || "更新失败", "error");
      }
    } catch (e) {
      showToast("网络请求异常: " + e.message, "error");
    }
    return;
  }

  // 新增模式
  showToast("正在向中国移动 SOHO 中心验证并拉取云电脑...", "info");
  try {
    const res = await authFetch("/api/accounts/ydpc/add", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, user, password, accountType, keepaliveInterval, verificationCode, randomCode })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      showToast("🎉 移动爱家添加成功！已自动开启保活守护", "success");
      closeModal("account-modal");
      await loadAccounts(true);
    } else {
      const errMsg = data.error || "添加移动爱家失败";
      showToast(errMsg, "error");
      if (errMsg.includes("验证码")) {
        // 自动拉取图形验证码并聚焦
        refreshYdpcModalCaptcha();
        const codeInput = document.getElementById("ydpc-captcha-code");
        if (codeInput) {
          codeInput.focus();
          codeInput.select();
        }
      }
    }
  } catch (e) {
    showToast("网络请求异常: " + e.message, "error");
  }
}

// ====================================================
// 📡 移动公众：两段式登录 + 卡片快捷操作
// ----------------------------------------------------
// 与天翼云（扫码 / 图形验证码）和移动爱家（图形验证码）**登录 UI 完全区分**：
// 移动公众是「账号 + 密码」→ 若服务端要求设备信任 / 双因素 → 就地进入短信验证。
// 第一段 POST /api/accounts/ecloud/add   → 直接成功则落库；需短信返回 pendingId
// 第二段 POST /api/accounts/ecloud/login → 带 pendingId + code 完成并落库
// ====================================================
function showEcloudSmsGroup(info) {
  const group = document.getElementById("ecloud-sms-group");
  if (group) group.classList.remove("hidden");
  const hint = document.getElementById("ecloud-sms-hint");
  if (hint) {
    const mobile = info && info.mobile ? String(info.mobile) : '';
    const masked = mobile.length >= 7 ? `${mobile.slice(0, 3)}****${mobile.slice(-4)}` : (mobile || '该账号绑定手机号');
    // 诚实陈述：只有后端确认发送成功才敢说"已下发"。
    // 这里曾经无条件写死"已发送"，而后端当时根本没有发码 —— 属于本项目最忌的"假成功"。
    if (info && info.smsSent === false) {
      hint.innerHTML = `<b style="color:#b91c1c">验证码未发送成功</b>：${escapeHtml(info.smsError || '未知原因')}。请点「重新发送」重试。`;
    } else {
      hint.innerHTML = `已向 <b>${escapeHtml(masked)}</b> 下发短信验证码，请输入收到的验证码完成绑定。`;
    }
  }
  const btn = document.getElementById("btn-ecloud-sms-submit");
  if (btn) { btn.disabled = false; btn.innerText = "提交验证"; }
  const resendBtn = document.getElementById("btn-ecloud-sms-resend");
  if (resendBtn) { resendBtn.disabled = false; resendBtn.innerText = "重新发送"; }
  const codeInput = document.getElementById("ecloud-sms-code");
  if (codeInput) { codeInput.value = ""; codeInput.focus(); }
}

// 重新下发验证码（走 pendingId 复用已有会话，不再走密码登录，避开限流）
async function resendEcloudSmsCode() {
  if (!pendingEcloudLogin || !pendingEcloudLogin.pendingId) {
    showToast("没有待完成的短信验证，请重新添加账号", "error");
    return;
  }
  const btn = document.getElementById("btn-ecloud-sms-resend");
  if (btn) { btn.disabled = true; btn.innerText = "发送中..."; }
  try {
    const res = await authFetch("/api/accounts/ecloud/resend", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pendingId: pendingEcloudLogin.pendingId,
        mobile: pendingEcloudLogin.mobile || ""
      })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      if (data.mobile) pendingEcloudLogin.mobile = data.mobile;
      showEcloudSmsGroup({ mobile: data.mobile || pendingEcloudLogin.mobile, smsSent: true });
      showToast("📲 验证码已重新发送，请查收", "success");
    } else {
      showToast(data.error || "验证码重新发送失败", "error");
    }
  } catch (e) {
    showToast("网络请求异常: " + e.message, "error");
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = "重新发送"; }
  }
}

function resetEcloudSmsGroup() {
  const group = document.getElementById("ecloud-sms-group");
  if (group) group.classList.add("hidden");
  const codeInput = document.getElementById("ecloud-sms-code");
  if (codeInput) codeInput.value = "";
  const btn = document.getElementById("btn-ecloud-sms-submit");
  if (btn) { btn.disabled = false; btn.innerText = "提交验证"; }
  const resendBtn = document.getElementById("btn-ecloud-sms-resend");
  if (resendBtn) { resendBtn.disabled = false; resendBtn.innerText = "重新发送"; }
  const saveBtn = document.getElementById("btn-save-account-ecloud");
  if (saveBtn) { saveBtn.disabled = false; saveBtn.innerText = "保存移动公众账号"; }
}

async function saveEcloudAccount() {
  const accId = document.getElementById("acc-id") ? document.getElementById("acc-id").value : "";
  const name = document.getElementById("ecloud-name") ? document.getElementById("ecloud-name").value.trim() : "";
  const user = document.getElementById("ecloud-user") ? document.getElementById("ecloud-user").value.trim() : "";
  const password = document.getElementById("ecloud-password") ? document.getElementById("ecloud-password").value.trim() : "";
  const keepaliveInterval = document.getElementById("ecloud-interval") ? (parseInt(document.getElementById("ecloud-interval").value) || 300) : 300;

  // 已进入第二段（等验证码）时，本按钮等同于「提交验证」
  if (!accId && pendingEcloudLogin) {
    return submitEcloudSmsCode();
  }

  if (!user || !password) {
    showToast("请输入移动公众账号与密码", "error");
    return;
  }

  if (accId) {
    // 编辑模式：只改账号信息与默认周期，分层开关由卡片上的开关单独维护
    showToast("正在保存移动公众账号修改并重新同步桌面...", "info");
    try {
      const res = await authFetch(`/api/accounts/${accId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name || user, user, password, keepaliveInterval })
      });
      const data = await res.json();
      if (res.ok) {
        showToast("🎉 移动公众账号修改已保存！", "success");
        closeModal("account-modal");
        await loadAccounts(true);
      } else {
        showToast(data.error || "更新失败", "error");
      }
    } catch (e) {
      showToast("网络请求异常: " + e.message, "error");
    }
    return;
  }

  // 新增模式 · 第一段
  showToast("正在通过移动公众协议侧车验证账号...", "info");
  const saveBtn = document.getElementById("btn-save-account-ecloud");
  if (saveBtn) { saveBtn.disabled = true; saveBtn.innerText = "验证中..."; }
  try {
    const res = await authFetch("/api/accounts/ecloud/add", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, user, password, keepaliveInterval })
    });
    const data = await res.json().catch(() => ({}));

    if (res.ok && data.success) {
      pendingEcloudLogin = null;
      showToast(`🎉 移动公众添加成功！已发现 ${(data.desktops || []).length} 台云电脑并启动独立保活守护`, "success");
      closeModal("account-modal");
      await loadAccounts(true);
      return;
    }

    if (data.needVerification && data.pendingId) {
      pendingEcloudLogin = {
        pendingId: data.pendingId,
        branch: data.branch || '',
        mobile: data.mobile || '',
        smsSent: data.smsSent !== false,
        name, user, password, keepaliveInterval
      };
      showEcloudSmsGroup(data);
      const titleEl = document.getElementById("modal-account-title");
      if (titleEl) titleEl.innerText = "移动公众账号 · 短信验证";
      // 本按钮此刻的作用是「提交验证码」（与上方按钮一致），不再谎称自己是"重新发送"。
      // 必须显式复位 disabled：它在本次调用开头被置为"验证中..."，若不复位，
      // 下面的 finally 因 pendingEcloudLogin 已存在而不会接管，按钮会永久卡在禁用态。
      if (saveBtn) { saveBtn.disabled = false; saveBtn.innerText = "提交验证码"; }
      showToast(
        data.message || (data.smsSent === false ? "验证码下发失败，请点「重新发送」重试" : "该账号登录需要短信验证，请输入收到的验证码"),
        data.smsSent === false ? "error" : "warning"
      );
      return;
    }

    showToast(data.error || `添加移动公众账号失败（HTTP ${res.status}）`, "error");
  } catch (e) {
    showToast("网络请求异常: " + e.message, "error");
  } finally {
    if (saveBtn && !pendingEcloudLogin) { saveBtn.disabled = false; saveBtn.innerText = "保存移动公众账号"; }
  }
}

function resetCloudphoneAddLoginUi() {
  const state = cloudphoneAddLoginState;
  state.accId = null;
  state.success = false;
  state.submitting = false;
  state.lastSubmittedCode = '';
  if (state.statusTimer) { clearTimeout(state.statusTimer); state.statusTimer = null; }
  if (state.smsTimer) { clearInterval(state.smsTimer); state.smsTimer = null; }
  if (state.closeFallbackTimer) { clearTimeout(state.closeFallbackTimer); state.closeFallbackTimer = null; }
  const codeInput = document.getElementById('cloudphone-sms-code');
  if (codeInput) codeInput.oninput = null;
  ['cloudphone-name', 'cloudphone-phone', 'cloudphone-sms-code'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  const status = document.getElementById('cloudphone-sms-status');
  if (status) status.innerText = '';
  const sendBtn = document.getElementById('cloudphone-sms-send');
  if (sendBtn) { sendBtn.disabled = false; sendBtn.innerText = '获取验证码'; }
  const saveBtn = document.getElementById('btn-save-account-cloudphone');
  if (saveBtn) { saveBtn.disabled = false; saveBtn.innerText = '保存并发送验证码'; }
}

function armCloudphoneSmsAutoSubmit(accId) {
  // 用户输入满 6 位验证码即自动提交，不需要再点「登录」。
  const input = document.getElementById('cloudphone-sms-code');
  if (!input || !accId) return;
  input.oninput = () => {
    const raw = String(input.value || '');
    const digits = raw.replace(/[^\d]/g, '');
    if (digits !== raw) input.value = digits;
    if (cloudphoneAddLoginState.success || cloudphoneAddLoginState.submitting) return;
    if (digits.length < 6) return;
    if (digits === cloudphoneAddLoginState.lastSubmittedCode) return;
    cloudphoneAddLoginState.lastSubmittedCode = digits;
    submitCloudphoneAddSmsCode(accId);
  };
}

function cloudphoneLoginHttpError(res, data, fallback) {
  // 老进程仍在运行时，新接口会落到 server.js 的兜底 404（error: 'Not Found'）。
  if (res.status === 404) {
    return new Error('服务端尚未加载云手机短信登录接口，请重启 dashboard 进程后再试');
  }
  return new Error((data && (data.message || data.error)) || `${fallback}（HTTP ${res.status}）`);
}

async function startCloudphonePanelLogin(accId, phone) {
  // 启动后台无头短信登录会话；不会打开任何可见浏览器窗口。
  const res = await authFetch(`/api/accounts/${accId}/cloudphone/login/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) {
    throw cloudphoneLoginHttpError(res, data, '启动短信登录失败');
  }
  return data;
}

async function requestCloudphoneAddSmsCode(accId) {
  const phone = document.getElementById('cloudphone-phone')?.value.trim() || '';
  const status = document.getElementById('cloudphone-sms-status');
  const sendBtn = document.getElementById('cloudphone-sms-send');
  if (!/^1\d{10}$/.test(phone)) {
    if (status) status.innerText = '请输入正确的 11 位手机号';
    return false;
  }
  if (sendBtn) { sendBtn.disabled = true; sendBtn.innerText = '发送中…'; }
  if (status) status.innerText = '正在发送验证码；后台会自动完成安全验证，繁忙时可能需要 1–3 分钟，请耐心等待…';
  // 发送请求可能因滑块耗时较长而阻塞；先开始轮询，让用户看到求解进度。
  pollCloudphoneAddLoginStatus(accId);
  try {
    const res = await authFetch(`/api/accounts/${accId}/cloudphone/login/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      throw cloudphoneLoginHttpError(res, data, '发送验证码失败');
    }
    if (status) status.innerText = data.message || '验证码已发送，请查收短信';
    showToast(data.message || '验证码已发送，请查收短信', 'success');
    startMiguSmsCountdown('cloudphone-sms-send', cloudphoneAddLoginState);
    armCloudphoneSmsAutoSubmit(accId);
    const codeInput = document.getElementById('cloudphone-sms-code');
    if (codeInput) codeInput.focus();
    pollCloudphoneAddLoginStatus(accId);
    return true;
  } catch (error) {
    if (status) status.innerText = `发送失败：${error.message}`;
    if (sendBtn) { sendBtn.disabled = false; sendBtn.innerText = '获取验证码'; }
    return false;
  }
}

async function submitCloudphoneAddSmsCode(accId) {
  const state = cloudphoneAddLoginState;
  if (!accId || state.success || state.submitting) return false;
  const phone = document.getElementById('cloudphone-phone')?.value.trim() || '';
  const code = document.getElementById('cloudphone-sms-code')?.value.trim() || '';
  const status = document.getElementById('cloudphone-sms-status');
  const saveBtn = document.getElementById('btn-save-account-cloudphone');
  if (!code) {
    if (status) status.innerText = '请输入短信验证码';
    return false;
  }
  state.submitting = true;
  if (saveBtn) { saveBtn.disabled = true; saveBtn.innerText = '正在登录…'; }
  if (status) status.innerText = '正在提交验证码…';
  try {
    const res = await authFetch(`/api/accounts/${accId}/cloudphone/login/sms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, code })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      throw cloudphoneLoginHttpError(res, data, '短信登录失败');
    }
    if (status) status.innerText = data.message || '已提交验证码，正在等待登录结果…';
    if (data.loggedIn) {
      onCloudphoneAddLoginSuccess(false);
      return true;
    }
    // 快速轮询（500ms）；最多再等 5 秒就收尾，后台继续完成登录。
    pollCloudphoneAddLoginStatus(accId, 500);
    if (state.closeFallbackTimer) clearTimeout(state.closeFallbackTimer);
    state.closeFallbackTimer = setTimeout(() => {
      state.closeFallbackTimer = null;
      if (state.accId === accId && !state.success) onCloudphoneAddLoginSuccess(true);
    }, 5000);
    return true;
  } catch (error) {
    state.submitting = false;
    if (status) status.innerText = `登录失败：${error.message}`;
    if (saveBtn) { saveBtn.disabled = false; saveBtn.innerText = '登录'; }
    return false;
  }
}

async function sendCloudphoneAddSmsCode() {
  const phone = document.getElementById('cloudphone-phone')?.value.trim() || '';
  const status = document.getElementById('cloudphone-sms-status');
  if (!/^1\d{10}$/.test(phone)) {
    if (status) status.innerText = '请输入正确的 11 位手机号';
    return;
  }
  // 账号尚未创建时，走保存流程：创建账号 → 启动无头登录 → 发送验证码。
  if (!cloudphoneAddLoginState.accId) {
    await saveCloudphoneAccount();
    return;
  }
  try {
    await startCloudphonePanelLogin(cloudphoneAddLoginState.accId, phone);
  } catch (error) {
    if (status) status.innerText = error.message;
    showToast(error.message, 'error');
    return;
  }
  await requestCloudphoneAddSmsCode(cloudphoneAddLoginState.accId);
}

async function saveCloudphoneAccount() {
  // 自动提交与手动点击可能同时触发：登录中/已成功时直接忽略，避免重复登录把刚建立的会话重启。
  if (cloudphoneAddLoginState.success || cloudphoneAddLoginState.submitting) return;
  const rawName = document.getElementById('cloudphone-name')?.value.trim() || '';
  const phone = document.getElementById('cloudphone-phone')?.value.trim() || '';
  const code = document.getElementById('cloudphone-sms-code')?.value.trim() || '';
  const status = document.getElementById('cloudphone-sms-status');
  if (!/^1\d{10}$/.test(phone)) {
    if (status) status.innerText = '请输入正确的 11 位手机号';
    showToast('请输入正确的 11 位手机号', 'error');
    return;
  }
  const name = rawName || phone;

  const button = document.getElementById('btn-save-account-cloudphone');
  try {
    if (!cloudphoneAddLoginState.accId) {
      if (button) { button.disabled = true; button.innerText = '正在创建账号…'; }
      const res = await authFetch('/api/accounts/cloudphone/add', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, user: phone })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        showToast(data.error || `添加云手机账号失败（HTTP ${res.status}）`, 'error');
        if (button) { button.disabled = false; button.innerText = '保存并发送验证码'; }
        return;
      }
      cloudphoneAddLoginState.accId = data.account?.id || null;
      // 登录完成后再刷新账号列表；这里刷新会拉全部账号的 liveMetrics，
      // 与启动浏览器/发短信争抢服务端资源，明显拖慢登录。
    }
    const accId = cloudphoneAddLoginState.accId;
    if (!accId) throw new Error('账号创建失败');
    if (button) { button.disabled = true; button.innerText = code ? '正在登录…' : '正在打开短信登录…'; }
    await startCloudphonePanelLogin(accId, phone);
    if (code) {
      await submitCloudphoneAddSmsCode(accId);
    } else {
      await requestCloudphoneAddSmsCode(accId);
    }
  } catch (error) {
    if (status) status.innerText = error.message;
    showToast(error.message, 'error');
  } finally {
    // 登录中/已成功时保持禁用，等待轮询自动关闭弹窗；失败才恢复可点。
    if (button && !cloudphoneAddLoginState.success && !cloudphoneAddLoginState.submitting) {
      button.disabled = false;
      button.innerText = cloudphoneAddLoginState.accId ? '登录' : '保存并发送验证码';
    }
  }
}

function pollCloudphoneAddLoginStatus(accId, intervalMs = 2000) {
  if (!accId || cloudphoneAddLoginState.success) return;
  const delay = Math.max(300, Number(intervalMs) || 2000);
  if (cloudphoneAddLoginState.statusTimer) clearTimeout(cloudphoneAddLoginState.statusTimer);
  cloudphoneAddLoginState.statusTimer = setTimeout(async () => {
    if (cloudphoneAddLoginState.success || cloudphoneAddLoginState.accId !== accId) return;
    const modal = document.getElementById('account-modal');
    // 弹窗已关闭就不再继续轮询（登录 worker 仍会在后台完成并保存登录态）。
    if (modal && modal.classList.contains('hidden')) return;
    try {
      const res = await authFetch(`/api/accounts/${accId}/cloudphone/login/status`, { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      // 登录成功的判定：已保存登录态，或面板登录 worker 已退出并转入无头保活。
      const keepaliveReady = data.hasSavedSession === true
        && data.panelLogin === false
        && ['starting', 'restoring_session', 'instance_ready', 'websocket_idle', 'websocket_active'].includes(data.sessionState);
      if (res.ok && (data.loggedIn || keepaliveReady)) {
        onCloudphoneAddLoginSuccess();
        return;
      }
      const status = document.getElementById('cloudphone-sms-status');
      if (status && res.ok) {
        if (data.sliderState === 'solving' && data.sliderMessage) status.innerText = data.sliderMessage;
        else if (data.sessionState === 'error' && data.sessionMessage) status.innerText = data.sessionMessage;
      }
    } catch (error) { /* 继续轮询 */ }
    const stillOpen = document.getElementById('account-modal');
    if (cloudphoneAddLoginState.accId === accId
        && stillOpen && !stillOpen.classList.contains('hidden')) {
      pollCloudphoneAddLoginStatus(accId, delay);
    }
  }, delay);
}

function onCloudphoneAddLoginSuccess(provisional = false) {
  if (cloudphoneAddLoginState.success) return;
  cloudphoneAddLoginState.success = true;
  cloudphoneAddLoginState.submitting = true;
  const accId = cloudphoneAddLoginState.accId;
  if (cloudphoneAddLoginState.statusTimer) { clearTimeout(cloudphoneAddLoginState.statusTimer); cloudphoneAddLoginState.statusTimer = null; }
  if (cloudphoneAddLoginState.closeFallbackTimer) { clearTimeout(cloudphoneAddLoginState.closeFallbackTimer); cloudphoneAddLoginState.closeFallbackTimer = null; }
  const status = document.getElementById('cloudphone-sms-status');
  if (status) status.innerText = provisional ? '验证码已提交，后台正在完成登录…' : '登录成功，正在转入后台保活…';
  showToast(
    provisional ? '验证码已提交，后台正在完成登录' : '移动云手机登录成功，已加密保存登录态',
    provisional ? 'info' : 'success'
  );
  setTimeout(() => {
    closeModal('account-modal');
    resetCloudphoneAddLoginUi();
    loadAccounts(true);
    setTimeout(() => loadAccounts(true), 2500);
    setTimeout(() => loadAccounts(true), 8000);
    if (accId) cloudphoneLastPhoneByAccount.delete(accId);
  }, 900);
}

// 已有账号「重新登录」：同样走面板内短信验证，不再打开可见浏览器。
async function openCloudphoneReloginModal(accId) {
  const acc = accounts.find(a => a.id === accId);
  if (!acc) return;
  const sessionState = acc?.liveMetrics?.sessionState || acc?.sessionState;
  if (sessionState === 'websocket_active' &&
      !confirm('当前云手机会话正常。重新登录会结束当前会话并需要重新接收短信验证码。确定继续吗？')) {
    return;
  }
  if (!(await stopCloudphoneHeadfulIfActive(accId))) return;
  resetCloudphoneAddLoginUi();
  cloudphoneAddLoginState.accId = accId;
  const accIdEl = document.getElementById('acc-id');
  if (accIdEl) accIdEl.value = accId;
  const tabs = document.getElementById('platform-tabs-container');
  if (tabs) tabs.style.display = 'none';
  openModal('account-modal');
  switchAddAccountPlatform('cloudphone');
  const title = document.getElementById('modal-account-title');
  if (title) title.innerText = `重新登录移动云手机 [${acc.name || acc.user}]`;
  const nameEl = document.getElementById('cloudphone-name');
  if (nameEl) nameEl.value = acc.name || '';
  const phoneEl = document.getElementById('cloudphone-phone');
  if (phoneEl) phoneEl.value = /^1\d{10}$/.test(String(acc.user || '')) ? acc.user : '';
  const codeEl = document.getElementById('cloudphone-sms-code');
  if (codeEl) codeEl.value = '';
  const saveBtn = document.getElementById('btn-save-account-cloudphone');
  if (saveBtn) { saveBtn.disabled = false; saveBtn.innerText = '发送验证码'; }
  const status = document.getElementById('cloudphone-sms-status');
  if (status) status.innerText = '请输入手机号获取验证码；出现安全验证滑块时会自动完成。';
}

function switchMiguAddLoginTab(tab) {
  miguAddLoginState.tab = tab === 'pwd' ? 'pwd' : (tab === 'sms' ? 'sms' : 'qr');
  const tabQr = document.getElementById('migu-add-tab-qr');
  const tabSms = document.getElementById('migu-add-tab-sms');
  const tabPwd = document.getElementById('migu-add-tab-pwd');
  const panelQr = document.getElementById('migu-add-panel-qr');
  const panelSms = document.getElementById('migu-add-panel-sms');
  const panelPwd = document.getElementById('migu-add-panel-pwd');
  const saveBtn = document.getElementById('btn-save-account-migu');
  if (tabQr) tabQr.className = miguAddLoginState.tab === 'qr' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  if (tabSms) tabSms.className = miguAddLoginState.tab === 'sms' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  if (tabPwd) tabPwd.className = miguAddLoginState.tab === 'pwd' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  if (panelQr) panelQr.classList.toggle('hidden', miguAddLoginState.tab !== 'qr');
  if (panelSms) panelSms.classList.toggle('hidden', miguAddLoginState.tab !== 'sms');
  if (panelPwd) panelPwd.classList.toggle('hidden', miguAddLoginState.tab !== 'pwd');
  if (saveBtn) {
    const currentTab = miguAddLoginState.tab;
    if (!miguAddLoginState.accId) {
      saveBtn.disabled = false;
      saveBtn.innerText = currentTab === 'qr' ? '保存并生成二维码' : (currentTab === 'sms' ? '保存并发送验证码' : '保存并登录');
    } else {
      saveBtn.disabled = false;
      saveBtn.innerText = currentTab === 'qr' ? '刷新二维码' : '登录';
    }
  }
}

function resetMiguAddLoginUi() {
  miguAddLoginState.accId = null;
  miguAddLoginState.tab = 'qr';
  miguAddLoginState.success = false;
  if (miguAddLoginState.qrTimer) { clearTimeout(miguAddLoginState.qrTimer); miguAddLoginState.qrTimer = null; }
  if (miguAddLoginState.statusTimer) { clearTimeout(miguAddLoginState.statusTimer); miguAddLoginState.statusTimer = null; }
  const qrImg = document.getElementById('migu-add-qr-img');
  const loading = document.getElementById('migu-add-qr-loading');
  const status = document.getElementById('migu-add-qr-status');
  const refresh = document.getElementById('migu-add-qr-refresh');
  const captchaGroup = document.getElementById('migu-add-captcha-group');
  const smsCaptchaGroup = document.getElementById('migu-add-sms-captcha-group');
  if (qrImg) { qrImg.removeAttribute('src'); qrImg.style.display = 'none'; }
  if (loading) { loading.style.display = 'flex'; loading.innerText = '点击下方「保存并生成二维码」'; }
  if (status) status.innerText = '等待生成二维码…';
  if (refresh) refresh.style.display = 'none';
  if (captchaGroup) captchaGroup.classList.add('hidden');
  if (smsCaptchaGroup) smsCaptchaGroup.classList.add('hidden');
  ['migu-user-sms', 'migu-add-sms-code', 'migu-add-sms-captcha'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  const smsStatus = document.getElementById('migu-add-sms-status');
  if (smsStatus) smsStatus.innerText = '';
  if (miguAddLoginState.smsTimer) { clearInterval(miguAddLoginState.smsTimer); miguAddLoginState.smsTimer = null; }
  const smsSendBtn = document.getElementById('migu-add-sms-send');
  if (smsSendBtn) { smsSendBtn.disabled = false; smsSendBtn.innerText = '获取验证码'; }
  const button = document.getElementById('btn-save-account-migu');
  if (button) { button.disabled = false; button.innerText = '保存并生成二维码'; }
  switchMiguAddLoginTab('qr');
}

async function saveMiguAccount() {
  const tab = miguAddLoginState.tab;
  const nameInput = tab === 'qr' ? 'migu-name' : (tab === 'sms' ? 'migu-name-sms' : 'migu-name-pwd');
  const userInput = tab === 'sms' ? 'migu-user-sms' : 'migu-user';
  const rawName = document.getElementById(nameInput)?.value.trim() || '';
  const user = document.getElementById(userInput)?.value.trim() || '';
  const password = document.getElementById('migu-password')?.value || '';
  const code = document.getElementById('migu-add-sms-code')?.value.trim() || '';
  const name = rawName || ((tab !== 'qr' && user) ? user : `咪咕云电脑-${String(Date.now()).slice(-6)}`);

  if (tab === 'pwd' && (!user || !password)) {
    showToast('请填写手机号和密码', 'error');
    return;
  }
  if (tab === 'sms' && !/^1\d{10}$/.test(user)) {
    showToast('请填写正确的 11 位手机号', 'error');
    return;
  }

  const button = document.getElementById('btn-save-account-migu');
  // 二维码刷新/验证码重试时账号已经创建，不能再走 add。
  if (!miguAddLoginState.accId) {
    if (button) { button.disabled = true; button.innerText = '正在创建账号…'; }
    try {
      const res = await authFetch('/api/accounts/migu/add', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, user: user || name })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        showToast(data.error || `添加咪咕账号失败（HTTP ${res.status}）`, 'error');
        if (button) {
          button.disabled = false;
          button.innerText = tab === 'qr' ? '保存并生成二维码' : (tab === 'sms' ? '保存并发送验证码' : '保存并登录');
        }
        return;
      }
      miguAddLoginState.accId = data.account.id;
      await loadAccounts(true);
    } catch (error) {
      showToast('网络请求异常: ' + error.message, 'error');
      if (button) { button.disabled = false; }
      return;
    }
  }

  if (tab === 'qr') {
    await startMiguAddQr(miguAddLoginState.accId);
  } else if (tab === 'sms') {
    if (code) {
      await submitMiguAddSmsLogin(miguAddLoginState.accId);
    } else {
      await requestMiguAddSmsCode(miguAddLoginState.accId);
    }
  } else {
    await submitMiguAddPassword(miguAddLoginState.accId);
  }
}

async function requestMiguAddSmsCode(accId) {
  const phone = document.getElementById('migu-user-sms')?.value.trim() || '';
  const captcha = document.getElementById('migu-add-sms-captcha')?.value.trim() || '';
  const status = document.getElementById('migu-add-sms-status');
  const button = document.getElementById('migu-add-sms-send');
  if (!/^1\d{10}$/.test(phone)) {
    if (status) status.innerText = '请输入正确的 11 位手机号';
    return;
  }
  if (button) { button.disabled = true; button.innerText = '发送中…'; }
  try {
    const res = await authFetch(`/api/accounts/${accId}/migu/login/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, captcha })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    const message = (data.result && data.result.message) || '验证码已发送，请查收短信';
    const captchaImage = data.login && data.login.captcha;
    if (captchaImage) {
      applyMiguCaptcha('migu-add-sms-captcha-group', 'migu-add-sms-captcha-img', captchaImage);
      if (status) status.innerText = message.includes('图形') ? message : `${message}（需输入图形验证码后重新获取）`;
      if (button) { button.disabled = false; button.innerText = '获取验证码'; }
      return;
    }
    applyMiguCaptcha('migu-add-sms-captcha-group', 'migu-add-sms-captcha-img', '');
    if (status) status.innerText = message;
    showToast(message, 'success');
    startMiguSmsCountdown('migu-add-sms-send', miguAddLoginState);
    pollMiguAddLoginStatus();
  } catch (error) {
    if (status) status.innerText = `发送失败：${error.message}`;
    if (button) { button.disabled = false; button.innerText = '获取验证码'; }
  } finally {
    // 账号已创建，底部主按钮切换为「登录」（输入验证码后使用）。
    const saveBtn = document.getElementById('btn-save-account-migu');
    if (saveBtn) { saveBtn.disabled = false; saveBtn.innerText = '登录'; }
  }
}

async function sendMiguAddSmsCode() {
  if (!miguAddLoginState.accId) {
    // 账号还没创建：创建后 saveMiguAccount 会直接发送验证码。
    await saveMiguAccount();
    return;
  }
  await requestMiguAddSmsCode(miguAddLoginState.accId);
}

async function submitMiguAddSmsLogin(accId) {
  const phone = document.getElementById('migu-user-sms')?.value.trim() || '';
  const code = document.getElementById('migu-add-sms-code')?.value.trim() || '';
  const captcha = document.getElementById('migu-add-sms-captcha')?.value.trim() || '';
  const status = document.getElementById('migu-add-sms-status');
  const button = document.getElementById('btn-save-account-migu');
  if (!phone || !code) {
    if (status) status.innerText = '请填写手机号和短信验证码';
    return;
  }
  if (button) { button.disabled = true; button.innerText = '登录中…'; }
  try {
    const res = await authFetch(`/api/accounts/${accId}/migu/login/sms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, code, captcha })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    if (data.login && data.login.loggedIn) {
      onMiguAddLoginSuccess();
      return;
    }
    if (data.login && data.login.captcha) {
      applyMiguCaptcha('migu-add-sms-captcha-group', 'migu-add-sms-captcha-img', data.login.captcha);
      if (status) status.innerText = '需要图形验证码，请输入后再次登录';
      return;
    }
    if (status) status.innerText = (data.result && data.result.message) || '已提交登录，请稍候…';
    pollMiguAddLoginStatus();
  } catch (error) {
    if (status) status.innerText = `登录失败：${error.message}`;
  } finally {
    if (button) { button.disabled = false; button.innerText = '登录'; }
  }
}

async function startMiguAddQr(accId, forceRefresh = false) {
  const status = document.getElementById('migu-add-qr-status');
  const qrImg = document.getElementById('migu-add-qr-img');
  const loading = document.getElementById('migu-add-qr-loading');
  const refresh = document.getElementById('migu-add-qr-refresh');
  const button = document.getElementById('btn-save-account-migu');
  miguAddLoginState.accId = accId;
  miguAddLoginState.qrSeq += 1;
  const seq = miguAddLoginState.qrSeq;
  if (miguAddLoginState.qrTimer) { clearTimeout(miguAddLoginState.qrTimer); miguAddLoginState.qrTimer = null; }
  if (status) status.innerText = '正在生成二维码…';
  if (loading) { loading.style.display = 'flex'; loading.innerText = '正在生成二维码…'; }
  if (qrImg) qrImg.style.display = 'none';
  if (button) { button.disabled = true; button.innerText = '二维码登录中…'; }
  try {
    await authFetch(`/api/accounts/${accId}/migu/login/start`, { method: 'POST' });
    const res = await authFetch(`/api/accounts/${accId}/migu/login/qr`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh: forceRefresh === true })
    });
    const data = await res.json().catch(() => ({}));
    if (seq !== miguAddLoginState.qrSeq) return;
    if (!res.ok || !data.success || !data.qrcUrl) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    if (qrImg) { qrImg.src = data.qrcUrl; qrImg.style.display = 'block'; }
    if (loading) loading.style.display = 'none';
    if (status) status.innerText = '请使用微信扫一扫登录「咪咕用户中心」并确认（过期请点刷新）';
    if (refresh) refresh.style.display = 'inline-block';
    pollMiguAddLoginStatus();
  } catch (error) {
    if (seq !== miguAddLoginState.qrSeq) return;
    if (status) status.innerText = `二维码生成失败：${error.message}`;
    if (loading) { loading.style.display = 'flex'; loading.innerText = '二维码生成失败'; }
    if (button) { button.disabled = false; button.innerText = miguAddLoginState.accId ? '刷新二维码' : '保存并生成二维码'; }
  }
}

async function refreshMiguAddQr() {
  if (!miguAddLoginState.accId) return;
  await startMiguAddQr(miguAddLoginState.accId, true);
}

function scheduleMiguAddQrPoll(delayMs = 2000) {
  if (!miguAddLoginState.accId) return;
  if (miguAddLoginState.qrTimer) clearTimeout(miguAddLoginState.qrTimer);
  miguAddLoginState.qrTimer = setTimeout(pollMiguAddQr, delayMs);
}

async function pollMiguAddQr() {
  const accId = miguAddLoginState.accId;
  if (!accId) return;
  const status = document.getElementById('migu-add-qr-status');
  try {
    const res = await authFetch(`/api/accounts/${accId}/migu/login/qr/status`, { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
    const qr = data.qr || {};
    const login = data.login || {};
    if (login.loggedIn) { onMiguAddLoginSuccess(); return; }
    if (qr.status === 2000) {
      if (status) status.innerText = '扫码已确认，正在完成登录…';
      scheduleMiguAddQrPoll(1000);
      return;
    }
    if (qr.status === 4072) {
      if (status) status.innerText = '二维码已过期，请点「刷新二维码」';
      const refresh = document.getElementById('migu-add-qr-refresh');
      if (refresh) refresh.style.display = 'inline-block';
      return;
    }
    if (status) status.innerText = qr.status === 4074 ? '等待微信扫码…' : (qr.message || '等待微信扫码…');
    scheduleMiguAddQrPoll(2000);
  } catch (error) {
    if (status) status.innerText = `查询扫码状态失败：${error.message}`;
    scheduleMiguAddQrPoll(3000);
  }
}

async function submitMiguAddPassword(accId) {
  const user = document.getElementById('migu-user')?.value.trim() || '';
  const password = document.getElementById('migu-password')?.value || '';
  const captcha = document.getElementById('migu-add-captcha')?.value.trim() || '';
  const status = document.getElementById('migu-add-pwd-status');
  const button = document.getElementById('btn-save-account-migu');
  if (!user || !password) {
    showToast('请填写手机号和密码', 'error');
    return;
  }
  if (button) { button.disabled = true; button.innerText = '登录中…'; }
  try {
    const res = await authFetch(`/api/accounts/${accId}/migu/login/password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: user, password, captcha })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (data.login && data.login.loggedIn) { onMiguAddLoginSuccess(); return; }
    if (data.login && data.login.captcha) {
      const group = document.getElementById('migu-add-captcha-group');
      const img = document.getElementById('migu-add-captcha-img');
      if (group) group.classList.remove('hidden');
      if (img) img.src = data.login.captcha;
      if (status) status.innerText = '需要图形验证码，请输入后再次点「登录」';
      if (button) { button.disabled = false; button.innerText = '登录'; }
      return;
    }
    if (status) status.innerText = (data.result && data.result.message) || '已提交登录，请稍候…';
    pollMiguAddLoginStatus();
  } catch (error) {
    if (status) status.innerText = `登录失败：${error.message}`;
    if (button) { button.disabled = false; button.innerText = '登录'; }
  }
}

function pollMiguAddLoginStatus() {
  const accId = miguAddLoginState.accId;
  if (!accId) return;
  if (miguAddLoginState.statusTimer) clearTimeout(miguAddLoginState.statusTimer);
  miguAddLoginState.statusTimer = setTimeout(async () => {
    if (!miguAddLoginState.accId) return;
    try {
      const res = await authFetch(`/api/accounts/${miguAddLoginState.accId}/migu/login/status`, { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.loggedIn) { onMiguAddLoginSuccess(); return; }
      if (res.ok && data.captcha) {
        const group = document.getElementById('migu-add-captcha-group');
        const img = document.getElementById('migu-add-captcha-img');
        if (group) group.classList.remove('hidden');
        if (img) img.src = data.captcha;
      }
    } catch (error) { /* 继续轮询 */ }
    if (miguAddLoginState.accId) pollMiguAddLoginStatus();
  }, 2000);
}

function onMiguAddLoginSuccess() {
  const accId = miguAddLoginState.accId;
  miguAddLoginState.success = true;
  if (miguAddLoginState.qrTimer) { clearTimeout(miguAddLoginState.qrTimer); miguAddLoginState.qrTimer = null; }
  if (miguAddLoginState.statusTimer) { clearTimeout(miguAddLoginState.statusTimer); miguAddLoginState.statusTimer = null; }
  const status = document.getElementById('migu-add-qr-status');
  if (status) status.innerText = '登录成功，正在打开云电脑…';
  showToast('咪咕登录成功，正在建立画面会话；稍后点卡片上的「查看画面（noVNC）」', 'success');
  setTimeout(() => {
    closeModal('account-modal');
    resetMiguAddLoginUi();
    loadAccounts(true);
    setTimeout(() => loadAccounts(true), 2500);
    setTimeout(() => loadAccounts(true), 8000);
  }, 800);
}

async function relaunchMiguAccount(accId) {
  if (!confirm('重新登录会结束当前会话并关闭常驻画面，云电脑内数据可能被清空、挂机任务会掉线。确定继续吗？')) return;
  try {
    const res = await authFetch(`/api/accounts/${accId}/migu/relaunch`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      showToast(data.message || '请完成扫码或手机密码登录', 'success');
      await loadAccounts(true);
      openMiguLogin(accId);
    } else {
      showToast(data.error || `重新登录失败（HTTP ${res.status}）`, 'error');
    }
  } catch (error) {
    showToast('网络请求异常: ' + error.message, 'error');
  }
}

// 按需启动 x11vnc 后再打开 noVNC：只连接已经存在的有头浏览器窗口，不会新建会话。
async function openMiguVnc(accId) {
  // 必须在 await 之前同步开窗，否则会被浏览器当成弹窗拦截。
  const win = window.open('about:blank', '_blank');
  try {
    const res = await authFetch(`/api/accounts/${accId}/migu/vnc/open`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.url) throw new Error(data.error || `打开画面失败（HTTP ${res.status}）`);
    if (data.viewerActive === false) {
      // 没有浏览器窗口时 noVNC 必然是空白：关掉空标签页，引导用户显式启动画面。
      if (win) win.close();
      showToast('当前没有画面窗口；启动会重新进入云电脑并重启桌面', 'warning');
      startMiguViewer(accId);
      return;
    }
    if (win) win.location.href = data.url;
    else window.open(data.url, '_blank', 'noopener');
  } catch (error) {
    if (win) win.close();
    showToast(`打开画面失败：${error.message}`, 'error');
  }
}

// 关闭画面但保留原生链：释放 Chromium/Xvfb/x11vnc，原生链继续维持会话。
// 约 2 小时内重新打开可附着同一 flow；超过后平台会回收，再次打开将重置桌面。
async function closeMiguViewerKeepNative(accId) {
  if (!confirm('关闭画面会释放 Chromium 和显示资源，但原生链单独最多维持约 2 小时；超过后平台会以 flow inactive timeout 回收会话。\n\n再次打开会重新进入云电脑并重启桌面。\n\n确定关闭画面吗？')) return;
  try {
    const res = await authFetch(`/api/accounts/${accId}/migu/viewer/stop`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    showToast('画面已关闭，原生链继续保活；请尽量在 2 小时内重新打开', 'success');
    await loadAccounts(true);
    setTimeout(() => loadAccounts(true), 1500);
  } catch (error) {
    showToast(`关闭画面失败：${error.message}`, 'error');
  }
}

// 【2026-10-30 用户要求】卡片不再提供内置查看器入口：查看画面统一走 noVNC 链接，
// 避免 startViewer() 新建会话导致云电脑重置。此函数保留仅为兼容旧页面缓存，不再被卡片调用。
function startMiguViewer(accId) {
  const acc = accounts.find(item => item.id === accId);
  if (acc && acc.hasStorageState === false) {
    openMiguLogin(accId);
    return;
  }
  const viewerLost = acc && (acc.viewerLost === true || acc.liveMetrics?.viewerLost === true);
  const nativeOnly = acc
    && acc.viewerActive !== true
    && acc.liveMetrics?.viewerActive !== true
    && (acc.connected === true || acc.liveMetrics?.connected === true);
  const message = nativeOnly
    ? `${viewerLost ? '常驻画面曾意外关闭。' : ''}当前只有原生长链在保活，但没有画面窗口。启动画面会重新进入云电脑，导致桌面重启；只有保持 viewer 常开、用 noVNC 查看才不会重启。确定启动吗？`
    : '当前原生链未在保活，启动画面会新建云电脑会话并重置桌面。确定启动吗？';
  const modal = document.getElementById('migu-start-confirm-modal');
  if (!modal) {
    // 旧页面缓存没有新弹窗时，退回直接启动，避免卡住。
    openMiguViewer(accId);
    return;
  }
  const text = document.getElementById('migu-start-confirm-text');
  if (text) text.innerText = message;
  const ok = document.getElementById('migu-start-confirm-ok');
  if (ok) {
    ok.onclick = () => {
      closeModal('migu-start-confirm-modal');
      openMiguViewer(accId);
    };
  }
  openModal('migu-start-confirm-modal');
}

async function endMiguSession(accId) {
  if (!confirm('结束会话会关闭常驻画面浏览器和原生长链，云电脑内数据可能被平台清空、挂机任务会掉线。确定结束？')) {
    return;
  }
  if (miguViewerState.accId === accId) closeMiguViewer();
  try {
    const res = await authFetch(`/api/accounts/${accId}/migu/session/stop`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      showToast('咪咕会话已结束（云电脑数据可能已清空）', 'warning');
      await loadAccounts(true);
    } else {
      showToast(data.error || `结束会话失败（HTTP ${res.status}）`, 'error');
    }
  } catch (error) {
    showToast('网络请求异常: ' + error.message, 'error');
  }
}

function openMiguLogin(accId) {
  const modal = document.getElementById('migu-login-modal');
  const qrStatus = document.getElementById('migu-login-qr-status');
  const globalStatus = document.getElementById('migu-login-global-status');
  if (!modal) return;
  closeMiguLoginTimers();
  miguLoginState.accId = accId;
  miguLoginState.success = false;
  miguLoginState.tab = 'qr';
  const qrImg = document.getElementById('migu-login-qr-img');
  if (qrImg) qrImg.removeAttribute('src');
  if (qrStatus) qrStatus.innerText = '正在生成二维码…';
  if (globalStatus) globalStatus.innerText = '正在启动咪咕登录…';
  const captchaGroup = document.getElementById('migu-login-captcha-group');
  if (captchaGroup) captchaGroup.classList.add('hidden');
  const pwdStatus = document.getElementById('migu-login-pwd-status');
  if (pwdStatus) pwdStatus.innerText = '';
  document.getElementById('migu-login-phone') && (document.getElementById('migu-login-phone').value = '');
  document.getElementById('migu-login-password') && (document.getElementById('migu-login-password').value = '');
  document.getElementById('migu-login-captcha') && (document.getElementById('migu-login-captcha').value = '');
  document.getElementById('migu-login-sms-phone') && (document.getElementById('migu-login-sms-phone').value = '');
  document.getElementById('migu-login-sms-code') && (document.getElementById('migu-login-sms-code').value = '');
  document.getElementById('migu-login-sms-captcha') && (document.getElementById('migu-login-sms-captcha').value = '');
  const smsCaptchaGroup = document.getElementById('migu-login-sms-captcha-group');
  if (smsCaptchaGroup) smsCaptchaGroup.classList.add('hidden');
  const smsStatus = document.getElementById('migu-login-sms-status');
  if (smsStatus) smsStatus.innerText = '';
  if (miguLoginState.smsTimer) { clearInterval(miguLoginState.smsTimer); miguLoginState.smsTimer = null; }
  const smsSendBtn = document.getElementById('migu-login-sms-send');
  if (smsSendBtn) { smsSendBtn.disabled = false; smsSendBtn.innerText = '获取验证码'; }
  // 初始打开只由下面的 /login/start 回调生成二维码，避免两次并发刷新：
  // 后生成的 iframe 会销毁前一张二维码，用户扫到旧图就会“确认后没反应”。
  switchMiguLoginTab('qr', { skipRefresh: true });
  modal.classList.remove('hidden');

  authFetch(`/api/accounts/${accId}/migu/login/start`, { method: 'POST' })
    .then(async (res) => {
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (globalStatus) globalStatus.innerText = data.error || `启动登录失败（HTTP ${res.status}）`;
        return;
      }
      if (globalStatus) globalStatus.innerText = '登录会话已就绪，请扫码或使用手机密码登录';
      refreshMiguLoginQr();
      pollMiguLoginStatus();
    })
    .catch((error) => {
      if (globalStatus) globalStatus.innerText = `启动登录失败：${error.message}`;
    });
}

function closeMiguLoginTimers() {
  if (miguLoginState.qrTimer) {
    clearTimeout(miguLoginState.qrTimer);
    miguLoginState.qrTimer = null;
  }
  if (miguLoginState.statusTimer) {
    clearTimeout(miguLoginState.statusTimer);
    miguLoginState.statusTimer = null;
  }
  if (miguLoginState.smsTimer) {
    clearInterval(miguLoginState.smsTimer);
    miguLoginState.smsTimer = null;
  }
}

function closeMiguLogin() {
  const accId = miguLoginState.accId;
  const success = miguLoginState.success;
  closeMiguLoginTimers();
  miguLoginState.accId = null;
  miguLoginState.success = false;
  closeModal('migu-login-modal');
  if (accId && !success) {
    authFetch(`/api/accounts/${accId}/migu/login/stop`, { method: 'POST' }).catch(() => {});
  }
}

function switchMiguLoginTab(tab, options = {}) {
  miguLoginState.tab = tab === 'pwd' ? 'pwd' : (tab === 'sms' ? 'sms' : 'qr');
  const tabQr = document.getElementById('migu-login-tab-qr');
  const tabSms = document.getElementById('migu-login-tab-sms');
  const tabPwd = document.getElementById('migu-login-tab-pwd');
  const panelQr = document.getElementById('migu-login-panel-qr');
  const panelSms = document.getElementById('migu-login-panel-sms');
  const panelPwd = document.getElementById('migu-login-panel-pwd');
  if (tabQr) tabQr.className = miguLoginState.tab === 'qr' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  if (tabSms) tabSms.className = miguLoginState.tab === 'sms' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  if (tabPwd) tabPwd.className = miguLoginState.tab === 'pwd' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  if (panelQr) panelQr.classList.toggle('hidden', miguLoginState.tab !== 'qr');
  if (panelSms) panelSms.classList.toggle('hidden', miguLoginState.tab !== 'sms');
  if (panelPwd) panelPwd.classList.toggle('hidden', miguLoginState.tab !== 'pwd');
  if (miguLoginState.tab === 'qr' && !options.skipRefresh) refreshMiguLoginQr();
}

async function refreshMiguLoginQr(force = false) {
  const accId = miguLoginState.accId;
  if (!accId) return;
  const status = document.getElementById('migu-login-qr-status');
  const img = document.getElementById('migu-login-qr-img');
  if (miguLoginState.qrTimer) {
    clearTimeout(miguLoginState.qrTimer);
    miguLoginState.qrTimer = null;
  }
  // 只允许最后一次请求更新界面，避免旧响应把新二维码覆盖掉。
  miguLoginState.qrSeq += 1;
  const seq = miguLoginState.qrSeq;
  if (status) status.innerText = '正在生成二维码…';
  try {
    const res = await authFetch(`/api/accounts/${accId}/migu/login/qr`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh: force === true })
    });
    const data = await res.json().catch(() => ({}));
    if (seq !== miguLoginState.qrSeq) return;
    if (!res.ok || !data.success) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    if (img && data.qrcUrl) img.src = data.qrcUrl;
    if (status) status.innerText = '请使用微信扫一扫登录「咪咕用户中心」并确认（过期请点刷新）';
    pollMiguLoginStatus();
  } catch (error) {
    if (seq === miguLoginState.qrSeq && status) status.innerText = `二维码生成失败：${error.message}`;
  }
}

function scheduleMiguQrPoll(delayMs = 2000) {
  if (!miguLoginState.accId) return;
  if (miguLoginState.qrTimer) clearTimeout(miguLoginState.qrTimer);
  miguLoginState.qrTimer = setTimeout(pollMiguQrStatus, delayMs);
}

async function pollMiguQrStatus() {
  const accId = miguLoginState.accId;
  if (!accId) return;
  const status = document.getElementById('migu-login-qr-status');
  try {
    const res = await authFetch(`/api/accounts/${accId}/migu/login/qr/status`, { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    const qr = data.qr || {};
    const login = data.login || {};
    if (login.loggedIn) {
      onMiguLoginSuccess();
      return;
    }
    if (qr.status === 2000) {
      if (status) status.innerText = '扫码已确认，正在完成登录…';
      scheduleMiguQrPoll(1000);
      return;
    }
    if (qr.status === 4072) {
      if (status) status.innerText = '二维码已过期，请点「刷新二维码」';
      return;
    }
    if (status) status.innerText = qr.status === 4074 ? '等待微信扫码…' : (qr.message || '等待微信扫码…');
    scheduleMiguQrPoll(2000);
  } catch (error) {
    if (status) status.innerText = `查询扫码状态失败：${error.message}`;
    scheduleMiguQrPoll(3000);
  }
}

function pollMiguLoginStatus() {
  const accId = miguLoginState.accId;
  if (!accId) return;
  if (miguLoginState.statusTimer) clearTimeout(miguLoginState.statusTimer);
  miguLoginState.statusTimer = setTimeout(async () => {
    if (!miguLoginState.accId) return;
    try {
      const res = await authFetch(`/api/accounts/${miguLoginState.accId}/migu/login/status`, { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.loggedIn) {
        onMiguLoginSuccess();
        return;
      }
      if (res.ok && data.captcha) {
        const group = document.getElementById('migu-login-captcha-group');
        const img = document.getElementById('migu-login-captcha-img');
        if (group) group.classList.remove('hidden');
        if (img) img.src = data.captcha;
      }
    } catch (error) { /* 继续轮询 */ }
    if (miguLoginState.accId) pollMiguLoginStatus();
  }, 2000);
}

function onMiguLoginSuccess() {
  const accId = miguLoginState.accId;
  miguLoginState.success = true;
  closeMiguLoginTimers();
  const status = document.getElementById('migu-login-global-status');
  if (status) status.innerText = '登录成功，正在打开云电脑…';
  showToast('咪咕登录成功，正在建立画面会话；稍后点卡片上的「查看画面（noVNC）」', 'success');
  setTimeout(() => {
    closeMiguLogin();
    loadAccounts(true);
    setTimeout(() => loadAccounts(true), 2500);
    setTimeout(() => loadAccounts(true), 8000);
  }, 600);
}

async function submitMiguPasswordLogin() {
  const accId = miguLoginState.accId;
  if (!accId) return;
  const phone = document.getElementById('migu-login-phone')?.value.trim() || '';
  const password = document.getElementById('migu-login-password')?.value || '';
  const captcha = document.getElementById('migu-login-captcha')?.value.trim() || '';
  const status = document.getElementById('migu-login-pwd-status');
  const button = document.getElementById('migu-login-pwd-submit');
  if (!phone || !password) {
    if (status) status.innerText = '请填写手机号和密码';
    return;
  }
  if (button) { button.disabled = true; button.innerText = '登录中…'; }
  try {
    const res = await authFetch(`/api/accounts/${accId}/migu/login/password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, password, captcha })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    if (data.login && data.login.loggedIn) {
      onMiguLoginSuccess();
      return;
    }
    if (data.login && data.login.captcha) {
      const group = document.getElementById('migu-login-captcha-group');
      const img = document.getElementById('migu-login-captcha-img');
      if (group) group.classList.remove('hidden');
      if (img) img.src = data.login.captcha;
      if (status) status.innerText = '该账号需要图形验证码，请输入后再次登录';
      return;
    }
    if (status) status.innerText = (data.result && data.result.message) || '已提交登录，请稍候…';
    pollMiguLoginStatus();
  } catch (error) {
    if (status) status.innerText = `登录失败：${error.message}`;
  } finally {
    if (button) { button.disabled = false; button.innerText = '登录'; }
  }
}

function handleMiguLoginPasswordKey(event) {
  if (event.key === 'Enter') {
    event.preventDefault();
    submitMiguPasswordLogin();
  }
}

function handleMiguSmsKey(event) {
  if (event.key === 'Enter') {
    event.preventDefault();
    submitMiguSmsLogin();
  }
}

function applyMiguCaptcha(groupId, imgId, dataUrl) {
  const group = document.getElementById(groupId);
  const img = document.getElementById(imgId);
  if (dataUrl) {
    if (group) group.classList.remove('hidden');
    if (img) img.src = dataUrl;
  } else {
    if (group) group.classList.add('hidden');
  }
}

function startMiguSmsCountdown(buttonId, state) {
  const button = document.getElementById(buttonId);
  if (!button) return;
  if (state.smsTimer) { clearInterval(state.smsTimer); state.smsTimer = null; }
  let seconds = 60;
  button.disabled = true;
  button.innerText = `${seconds}s 后重发`;
  state.smsTimer = setInterval(() => {
    seconds -= 1;
    if (seconds <= 0) {
      clearInterval(state.smsTimer);
      state.smsTimer = null;
      button.disabled = false;
      button.innerText = '获取验证码';
      return;
    }
    button.innerText = `${seconds}s 后重发`;
  }, 1000);
}

async function sendMiguSmsCode() {
  const accId = miguLoginState.accId;
  if (!accId) return;
  const phone = document.getElementById('migu-login-sms-phone')?.value.trim() || '';
  const captcha = document.getElementById('migu-login-sms-captcha')?.value.trim() || '';
  const status = document.getElementById('migu-login-sms-status');
  const button = document.getElementById('migu-login-sms-send');
  if (!/^1\d{10}$/.test(phone)) {
    if (status) status.innerText = '请输入正确的 11 位手机号';
    return;
  }
  if (button) { button.disabled = true; button.innerText = '发送中…'; }
  try {
    const res = await authFetch(`/api/accounts/${accId}/migu/login/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, captcha })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    const message = (data.result && data.result.message) || '验证码已发送，请查收短信';
    const captchaImage = data.login && data.login.captcha;
    if (captchaImage) {
      applyMiguCaptcha('migu-login-sms-captcha-group', 'migu-login-sms-captcha-img', captchaImage);
      if (status) status.innerText = message.includes('图形') ? message : `${message}（需输入图形验证码后重新获取）`;
      if (button) { button.disabled = false; button.innerText = '获取验证码'; }
      return;
    }
    applyMiguCaptcha('migu-login-sms-captcha-group', 'migu-login-sms-captcha-img', '');
    if (status) status.innerText = message;
    showToast(message, 'success');
    startMiguSmsCountdown('migu-login-sms-send', miguLoginState);
    pollMiguLoginStatus();
  } catch (error) {
    if (status) status.innerText = `发送失败：${error.message}`;
    if (button) { button.disabled = false; button.innerText = '获取验证码'; }
  }
}

async function submitMiguSmsLogin() {
  const accId = miguLoginState.accId;
  if (!accId) return;
  const phone = document.getElementById('migu-login-sms-phone')?.value.trim() || '';
  const code = document.getElementById('migu-login-sms-code')?.value.trim() || '';
  const captcha = document.getElementById('migu-login-sms-captcha')?.value.trim() || '';
  const status = document.getElementById('migu-login-sms-status');
  const button = document.getElementById('migu-login-sms-submit');
  if (!phone || !code) {
    if (status) status.innerText = '请填写手机号和短信验证码';
    return;
  }
  if (button) { button.disabled = true; button.innerText = '登录中…'; }
  try {
    const res = await authFetch(`/api/accounts/${accId}/migu/login/sms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, code, captcha })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    if (data.login && data.login.loggedIn) {
      onMiguLoginSuccess();
      return;
    }
    if (data.login && data.login.captcha) {
      applyMiguCaptcha('migu-login-sms-captcha-group', 'migu-login-sms-captcha-img', data.login.captcha);
      if (status) status.innerText = '需要图形验证码，请输入后再次登录';
      return;
    }
    if (status) status.innerText = (data.result && data.result.message) || '已提交登录，请稍候…';
    pollMiguLoginStatus();
  } catch (error) {
    if (status) status.innerText = `登录失败：${error.message}`;
  } finally {
    if (button) { button.disabled = false; button.innerText = '登录'; }
  }
}


function openMiguViewer(accId) {
  const modal = document.getElementById('migu-viewer-modal');
  const img = document.getElementById('migu-viewer-img');
  const status = document.getElementById('migu-viewer-status');
  if (!modal || !img || !status) return;

  if (miguViewerState.timer) {
    clearTimeout(miguViewerState.timer);
    miguViewerState.timer = null;
  }
  if (miguViewerState.objectUrl) {
    URL.revokeObjectURL(miguViewerState.objectUrl);
    miguViewerState.objectUrl = null;
  }
  miguViewerState.accId = accId;
  miguViewerState.inFlight = false;
  miguViewerState.dragging = false;
  miguViewerState.gesture = null;

  img.removeAttribute('src');
  img.onpointerdown = handleMiguViewerPointerDown;
  img.onpointermove = handleMiguViewerPointerMove;
  img.onpointerup = handleMiguViewerPointerUp;
  img.onpointercancel = handleMiguViewerPointerCancel;

  const acc = accounts.find(item => item.id === accId);
  const vncUrl = buildVncUrl(acc);
  const vncLink = document.getElementById('migu-viewer-vnc');
  if (vncLink) {
    if (vncUrl) {
      vncLink.href = vncUrl;
      vncLink.classList.remove('hidden');
    } else {
      vncLink.classList.add('hidden');
    }
  }

  status.innerText = '正在打开咪咕云电脑画面…首次登录请在窗口内完成短信验证';
  modal.classList.remove('hidden');

  authFetch(`/api/accounts/${accId}/migu/viewer/start`, { method: 'POST' })
    .then(async (res) => {
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        status.innerText = data.error || `打开画面失败（HTTP ${res.status}）`;
      }
    })
    .catch((error) => {
      status.innerText = `打开画面失败：${error.message}`;
    });

  refreshMiguViewer();
}

function closeMiguViewer() {
  if (miguViewerState.timer) {
    clearTimeout(miguViewerState.timer);
    miguViewerState.timer = null;
  }
  if (miguViewerState.objectUrl) {
    URL.revokeObjectURL(miguViewerState.objectUrl);
    miguViewerState.objectUrl = null;
  }
  miguViewerState.accId = null;
  miguViewerState.inFlight = false;
  miguViewerState.dragging = false;
  miguViewerState.gesture = null;
  closeModal('migu-viewer-modal');
}

async function refreshMiguViewer() {
  const accId = miguViewerState.accId;
  if (!accId || miguViewerState.dragging || miguViewerState.inFlight) return;
  const img = document.getElementById('migu-viewer-img');
  const status = document.getElementById('migu-viewer-status');
  if (!img || !status) return;
  miguViewerState.inFlight = true;
  try {
    const res = await authFetch(`/api/accounts/${accId}/migu/screen?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) {
      let message = `HTTP ${res.status}`;
      try {
        const data = await res.json();
        if (data.error) message = data.error;
      } catch (error) { /* 非 JSON 错误体 */ }
      throw new Error(message);
    }
    const blob = await res.blob();
    if (!miguViewerState.accId || miguViewerState.dragging) return;
    const url = URL.createObjectURL(blob);
    const previous = miguViewerState.objectUrl;
    miguViewerState.objectUrl = url;
    img.src = url;
    if (previous) setTimeout(() => URL.revokeObjectURL(previous), 2000);
    status.innerText = `画面已连接 · ${new Date().toLocaleTimeString()} · 点击/拖动可操作，先点画面里的输入框再输入文本`;
  } catch (error) {
    status.innerText = `正在等待画面/登录：${error.message}`;
  } finally {
    miguViewerState.inFlight = false;
    if (miguViewerState.accId) {
      miguViewerState.timer = setTimeout(refreshMiguViewer, 500);
    }
  }
}

function scheduleMiguViewerRefresh(delayMs) {
  if (!miguViewerState.accId) return;
  if (miguViewerState.timer) clearTimeout(miguViewerState.timer);
  miguViewerState.timer = setTimeout(refreshMiguViewer, delayMs);
}

async function postMiguViewerInput(payload) {
  const accId = miguViewerState.accId;
  if (!accId) throw new Error('查看器已关闭');
  const res = await authFetch(`/api/accounts/${accId}/migu/input`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const data = await res.json();
      if (data.error) message = data.error;
    } catch (error) { /* 非 JSON 错误体 */ }
    throw new Error(message);
  }
  return res;
}

async function sendMiguViewerClick(x, y) {
  const status = document.getElementById('migu-viewer-status');
  try {
    await postMiguViewerInput({ x, y });
    if (status) status.innerText = `已发送点击 (${x}, ${y}) · 等待画面刷新…`;
    scheduleMiguViewerRefresh(250);
  } catch (error) {
    if (status) status.innerText = `操作失败：${error.message}`;
    scheduleMiguViewerRefresh(1000);
  }
}

async function sendMiguViewerGesture(start, end, durationMs) {
  const status = document.getElementById('migu-viewer-status');
  try {
    await postMiguViewerInput({ x1: start.x, y1: start.y, x2: end.x, y2: end.y, durationMs });
    if (status) status.innerText = `已发送滑动 (${start.x},${start.y}) → (${end.x},${end.y})`;
    scheduleMiguViewerRefresh(250);
  } catch (error) {
    if (status) status.innerText = `滑动失败：${error.message}`;
    scheduleMiguViewerRefresh(1000);
  }
}

async function sendMiguViewerText() {
  const input = document.getElementById('migu-viewer-text');
  const status = document.getElementById('migu-viewer-status');
  const text = input ? input.value : '';
  if (!text) {
    if (status) status.innerText = '请先在下方输入要发送到画面的文本';
    if (input) input.focus();
    return;
  }
  try {
    await postMiguViewerInput({ text });
    if (input) input.value = '';
    if (status) status.innerText = '已发送文本 · 等待画面刷新…';
    scheduleMiguViewerRefresh(250);
  } catch (error) {
    if (status) status.innerText = `发送文本失败：${error.message}`;
    scheduleMiguViewerRefresh(1000);
  }
}

async function sendMiguViewerKey(key) {
  const status = document.getElementById('migu-viewer-status');
  try {
    await postMiguViewerInput({ key });
    if (status) status.innerText = `已发送按键 ${key} · 等待画面刷新…`;
    scheduleMiguViewerRefresh(250);
  } catch (error) {
    if (status) status.innerText = `发送按键失败：${error.message}`;
    scheduleMiguViewerRefresh(1000);
  }
}

function handleMiguViewerTextKey(event) {
  if (event.key === 'Enter') {
    event.preventDefault();
    sendMiguViewerText();
  }
}

function handleMiguViewerPointerDown(event) {
  if (event.button !== 0) return;
  const point = viewerPointFromEvent(event, event.currentTarget);
  if (!point) return;
  event.preventDefault();
  miguViewerState.dragging = true;
  miguViewerState.gesture = {
    pointerId: event.pointerId,
    start: point,
    last: point,
    startTime: Date.now(),
    moved: false
  };
  try { event.currentTarget.setPointerCapture(event.pointerId); } catch (error) { /* 忽略 */ }
  if (miguViewerState.timer) {
    clearTimeout(miguViewerState.timer);
    miguViewerState.timer = null;
  }
}

function handleMiguViewerPointerMove(event) {
  const gesture = miguViewerState.gesture;
  if (!gesture || gesture.pointerId !== event.pointerId) return;
  const point = viewerPointFromEvent(event, event.currentTarget);
  if (!point) return;
  gesture.last = point;
  if (Math.hypot(point.x - gesture.start.x, point.y - gesture.start.y) >= 8) {
    gesture.moved = true;
  }
  event.preventDefault();
}

function handleMiguViewerPointerCancel(event) {
  miguViewerState.dragging = false;
  miguViewerState.gesture = null;
  scheduleMiguViewerRefresh(300);
}

async function handleMiguViewerPointerUp(event) {
  const gesture = miguViewerState.gesture;
  if (!gesture || gesture.pointerId !== event.pointerId) return;
  const point = viewerPointFromEvent(event, event.currentTarget) || gesture.last;
  miguViewerState.gesture = null;
  miguViewerState.dragging = false;
  try { event.currentTarget.releasePointerCapture(event.pointerId); } catch (error) { /* 忽略 */ }
  const durationMs = Math.max(60, Math.min(1200, Date.now() - gesture.startTime));
  const distance = Math.hypot(point.x - gesture.start.x, point.y - gesture.start.y);
  if (gesture.moved || distance >= 8) {
    await sendMiguViewerGesture(gesture.start, point, durationMs);
  } else {
    await sendMiguViewerClick(point.x, point.y);
  }
}

async function launchCloudphoneSession(accId) {
  // 与咪咕云电脑一致：登录在控制台面板内完成，不再打开可见浏览器/noVNC 登录窗口。
  return openCloudphoneReloginModal(accId);
}

async function triggerCloudphoneProbe(accId) {
  try {
    const res = await authFetch(`/api/accounts/${accId}/cloudphone/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      showToast(data.message || '已加入重进队列', 'success');
      setTimeout(() => loadAccounts(true), 800);
    } else {
      showToast(data.error || '加入重进队列失败', 'error');
    }
  } catch (error) {
    showToast('网络请求异常: ' + error.message, 'error');
  }
}

async function startCloudphoneViewerLease(accId, phoneId = '', mode = 'viewer') {
  const res = await authFetch(`/api/accounts/${accId}/cloudphone/viewer/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      phoneId: phoneId || '',
      mode: mode === 'login' ? 'login' : 'viewer',
      sessionId: cloudphoneViewerState.sessionId || ''
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
  cloudphoneViewerState.sessionId = data.sessionId || '';
  cloudphoneViewerState.leaseReady = true;
  return data;
}

function stopCloudphoneViewerLease(accId = cloudphoneViewerState.accId, sessionId = cloudphoneViewerState.sessionId) {
  if (!accId || !sessionId) return;
  authFetch(`/api/accounts/${accId}/cloudphone/viewer/stop`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId })
  }).catch(() => {});
}

// 无头重连：不切换有头/无头环境，直接复用已加密保存的登录态。
async function reconnectCloudphone(accId) {
  const acc = accounts.find(a => a.id === accId);
  if (!(await stopCloudphoneHeadfulIfActive(accId))) return;
  // 协调器模式（hourly / native）：重连的真实语义是排队一次重进，不拉起常驻浏览器。
  if (isCloudphoneCoordinatorMode(acc?.lifecycleMode)) {
    try {
      const res = await authFetch(`/api/accounts/${accId}/cloudphone/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success && data.queued !== false) {
        showToast(acc?.lifecycleMode === 'native'
          ? '已排队原生 API 重进'
          : '已排队定时重进', 'success');
      } else {
        showToast(data.error || '排队重进失败', 'error');
      }
    } catch (error) {
      showToast('网络请求异常: ' + error.message, 'error');
    }
    return;
  }
  const sessionState = acc?.liveMetrics?.sessionState || acc?.sessionState;
  if (sessionState === 'websocket_active' &&
      !confirm('当前会话正常。重连会短暂关闭并重新打开无头浏览器，确定继续吗？')) {
    return;
  }
  try {
    const res = await authFetch(`/api/accounts/${accId}/cloudphone/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ interactiveLogin: false, forceRestart: true })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      showToast('已请求无头重连（保留登录态）', 'success');
      await loadAccounts(true);
      if (data.sessionId) {
        openCloudphoneViewer(accId, '', { mode: 'view', sessionId: data.sessionId });
      }
    } else {
      showToast(data.error || '重连失败', 'error');
    }
  } catch (error) {
    showToast('网络请求异常: ' + error.message, 'error');
  }
}

function resolveCloudphoneViewPhoneId(accId) {
  const remembered = cloudphoneLastPhoneByAccount.get(accId);
  if (remembered) return String(remembered);
  const acc = accounts.find(item => item.id === accId);
  const fromViewer = cloudphoneViewerState.accId === accId ? cloudphoneViewerState.phoneId : '';
  return String(fromViewer || acc?.activePhoneId || acc?.liveMetrics?.phoneId || acc?.browserPhoneId || '');
}

function clearCloudphoneHeadful(accId) {
  const state = cloudphoneHeadfulState.get(accId);
  if (!state) return;
  if (state.timer) clearInterval(state.timer);
  cloudphoneHeadfulState.delete(accId);
}

async function openCloudphoneHeadful(accId, phoneId = '') {
  const acc = accounts.find(item => item.id === accId);
  if (!acc) return;
  const hasSession = acc.hasStorageState || acc.hasSavedSession;
  if (!hasSession) {
    showToast('该账号还没有保存的登录态，请先点「重新登录」完成短信验证', 'error');
    return;
  }
  const targetPhone = String(phoneId || resolveCloudphoneViewPhoneId(accId) || '').trim();
  if (!targetPhone) {
    showToast('请先选择要查看的云手机', 'error');
    return;
  }
  // 先同步打开标签页，避免 await 之后被浏览器当作弹窗拦截；不加 noopener 才能检测标签是否关闭。
  const tab = window.open('about:blank', '_blank');
  if (!tab) {
    showToast('浏览器拦截了新标签页，请允许弹窗后重试', 'error');
    return;
  }
  try {
    tab.document.title = '正在打开云手机画面';
    tab.document.body.innerHTML = '<p style="font-family:sans-serif;padding:24px;color:var(--text-secondary);">正在打开云手机画面，请稍候…</p>';
  } catch (error) { /* about:blank 不可写时忽略 */ }

  const startViewer = async (takeover) => authFetch(`/api/accounts/${accId}/cloudphone/headful/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phoneId: targetPhone, takeover: takeover === true })
  });

  try {
    let res = await startViewer(false);
    let data = await res.json().catch(() => ({}));
    if (res.status === 409 && data.code === 'VIEWER_ALREADY_ACTIVE') {
      if (!confirm('该账号已有进行中的查看窗口，是否接管？')) {
        try { tab.close(); } catch (error) { /* ignore */ }
        return;
      }
      res = await startViewer(true);
      data = await res.json().catch(() => ({}));
    }
    if (!res.ok || !data.success || !data.vncUrl) {
      try { tab.close(); } catch (error) { /* ignore */ }
      showToast(data.error || '查看窗口启动失败', 'error');
      return;
    }
    cloudphoneLastPhoneByAccount.set(accId, targetPhone);
    trackCloudphoneHeadful(accId, data.sessionId, tab);
    try { tab.location.replace(data.vncUrl); } catch (error) { /* ignore */ }
    showToast('正在打开云手机有头画面', 'success');
    setTimeout(() => loadAccounts(true), 2000);
  } catch (error) {
    try { tab.close(); } catch (closeError) { /* ignore */ }
    showToast('网络请求异常: ' + error.message, 'error');
  }
}

function trackCloudphoneHeadful(accId, sessionId, tab) {
  const previous = cloudphoneHeadfulState.get(accId);
  if (previous?.tab && previous.tab !== tab && !previous.tab.closed) {
    try { previous.tab.close(); } catch (error) { /* ignore */ }
  }
  clearCloudphoneHeadful(accId);
  const state = { sessionId, tab, timer: null, expiresAt: 0 };
  cloudphoneHeadfulState.set(accId, state);
  state.timer = setInterval(async () => {
    if (tab && tab.closed) {
      clearCloudphoneHeadful(accId);
      stopCloudphoneHeadful(accId, { sessionId, reason: 'tab-closed' });
      return;
    }
    try {
      const res = await authFetch(`/api/accounts/${accId}/cloudphone/headful/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId })
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        clearCloudphoneHeadful(accId);
        try { if (tab && !tab.closed) tab.close(); } catch (error) { /* ignore */ }
        showToast(data.error || '有头查看已结束', 'warning');
        return;
      }
      const data = await res.json().catch(() => ({}));
      state.expiresAt = data.expiresAt || 0;
    } catch (error) { /* 网络抖动：下一次心跳继续续租 */ }
  }, 30000);
}

async function stopCloudphoneHeadful(accId, { sessionId = '', force = false, reason = 'manual' } = {}) {
  const state = cloudphoneHeadfulState.get(accId);
  const targetSession = sessionId || state?.sessionId || '';
  clearCloudphoneHeadful(accId);
  try {
    const res = await authFetch(`/api/accounts/${accId}/cloudphone/headful/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: targetSession, force: force === true, reason })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) return true;
    if (data.code !== 'SESSION_MISMATCH' && res.status !== 409) {
      showToast(data.error || '关闭查看窗口失败', 'error');
    }
    return false;
  } catch (error) {
    return false;
  }
}

async function stopCloudphoneHeadfulIfActive(accId) {
  const acc = accounts.find(item => item.id === accId);
  const active = !!(acc?.headfulViewer?.active || cloudphoneHeadfulState.has(accId));
  if (!active) return true;
  if (!confirm('将关闭有头查看窗口并恢复无头保活，确定继续吗？')) return false;
  const state = cloudphoneHeadfulState.get(accId);
  try { if (state?.tab && !state.tab.closed) state.tab.close(); } catch (error) { /* ignore */ }
  await stopCloudphoneHeadful(accId, { force: true, reason: 'manual-restart' });
  return true;
}

async function changeCloudphoneIndependentReentry(accId, value) {
  const hasValue = value !== '';
  const seconds = hasValue ? parseInt(value, 10) : null;
  const label = seconds === 0 ? '关闭' : seconds ? `${Math.round(seconds / 60)} 分钟` : '继承默认（10 分钟）';
  try {
    const res = await authFetch(`/api/accounts/${accId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ independentReentrySec: seconds })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      showToast(`独立重进周期已设置为 ${label}`, 'success');
    } else {
      showToast(data.error || '设置失败', 'error');
    }
    await loadAccounts(true);
  } catch (error) {
    showToast('网络请求异常: ' + error.message, 'error');
    await loadAccounts(true);
  }
}

async function changeCloudphoneNativeKeepalive(accId, enabled) {
  try {
    const res = await authFetch(`/api/accounts/${accId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nativeKeepAlive: enabled === true })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      showToast(enabled
        ? '已启用原生 API 保活'
        : '已关闭原生 API 保活', 'success');
    } else {
      showToast(data.error || '设置失败', 'error');
    }
    await loadAccounts(true);
  } catch (error) {
    showToast('网络请求异常: ' + error.message, 'error');
    await loadAccounts(true);
  }
}

async function changeCloudphoneReentryInterval(accId, value) {
  const seconds = value ? parseInt(value, 10) : null;
  const label = seconds ? `${Math.round(seconds / 60)} 分钟` : '继承默认';
  try {
    const res = await authFetch(`/api/accounts/${accId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reentryIntervalSec: seconds })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      showToast(`重进间隔已设置为 ${label}`, 'success');
    } else {
      showToast(data.error || '设置失败', 'error');
    }
    await loadAccounts(true);
  } catch (error) {
    showToast('网络请求异常: ' + error.message, 'error');
    await loadAccounts(true);
  }
}

async function changeCloudphoneRotationDwell(accId, value) {
  const seconds = value ? parseInt(value, 10) : null;
  const label = seconds ? `${Math.round(seconds / 60)} 分钟` : '继承默认（2 分钟）';
  try {
    const res = await authFetch(`/api/accounts/${accId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rotationDwellSec: seconds })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      showToast(`轮换停留时间已设置为 ${label}`, 'success');
    } else {
      showToast(data.error || '设置失败', 'error');
    }
    await loadAccounts(true);
  } catch (error) {
    showToast('网络请求异常: ' + error.message, 'error');
    await loadAccounts(true);
  }
}

async function changeCloudphoneCheckInterval(accId, value) {
  const seconds = value ? parseInt(value, 10) : null;
  const label = seconds ? `${Math.round(seconds / 60)} 分钟` : '继承默认（60 分钟）';
  try {
    const res = await authFetch(`/api/accounts/${accId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionCheckIntervalSec: seconds })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      showToast(`会话巡检周期已设置为 ${label}`, 'success');
    } else {
      showToast(data.error || '设置失败', 'error');
    }
    await loadAccounts(true);
  } catch (error) {
    showToast('网络请求异常: ' + error.message, 'error');
    await loadAccounts(true);
  }
}

async function refreshCloudphonePhones(accId) {
  try {
    const res = await authFetch(`/api/accounts/${accId}/cloudphone/phones`, { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      showToast(`已刷新名下云手机（${(data.phones || []).length} 台）`, 'success');
    } else {
      showToast(data.error || '刷新云手机列表失败', 'error');
    }
    await loadAccounts(true);
  } catch (error) {
    showToast('网络请求异常: ' + error.message, 'error');
  }
}

async function selectCloudphone(accId, phoneId, platformType) {
  if (!phoneId) return;
  try {
    const res = await authFetch(`/api/accounts/${accId}/cloudphone/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneId, platformType })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      showToast('已切换到该云手机，正在进入…', 'success');
    } else {
      showToast(data.error || '切换云手机失败', 'error');
    }
    setTimeout(() => loadAccounts(true), 1500);
  } catch (error) {
    showToast('网络请求异常: ' + error.message, 'error');
  }
}

async function pauseCloudphoneRotation(accId) {
  try {
    await authFetch(`/api/accounts/${accId}/cloudphone/rotation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'pause' })
    });
  } catch (error) { /* 暂停失败不影响查看 */ }
}

async function resumeCloudphoneRotation(accId) {
  try {
    await authFetch(`/api/accounts/${accId}/cloudphone/rotation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'resume' })
    });
  } catch (error) { /* 侧车会在暂停超时后自动恢复轮换 */ }
}

async function openCloudphonePhone(accId, phoneId, platformType) {
  const acc = accounts.find(item => item.id === accId);
  if (isCloudphoneCoordinatorMode(acc?.lifecycleMode)) {
    openCloudphoneViewer(accId, phoneId);
    return;
  }
  const rawMode = acc?.keepaliveMode || acc?.liveMetrics?.keepaliveMode || 'auto';
  const phoneCount = Array.isArray(acc?.phones) ? acc.phones.length : 0;
  const mode = rawMode === 'auto' ? (phoneCount > 1 ? 'rotate' : 'independent') : rawMode;
  const current = String(acc?.activePhoneId || acc?.liveMetrics?.phoneId || '');
  if (phoneId) cloudphoneLastPhoneByAccount.set(accId, String(phoneId));
  if (mode === 'rotate' && phoneId && String(phoneId) !== current) {
    // 轮换模式下先切到目标云手机，再打开画面。
    await selectCloudphone(accId, phoneId, platformType);
    await new Promise(resolve => setTimeout(resolve, 1200));
  }
  if (mode === 'rotate') await pauseCloudphoneRotation(accId);
  openCloudphoneViewer(accId, phoneId);
}

async function cloudphonePower(accId, action, phoneId = '', platformType = '') {
  const labels = { power_on: '开机', power_off: '关机', reboot: '重启' };
  const label = labels[action] || '电源操作';
  if ((action === 'power_off' || action === 'reboot') &&
      !confirm(`确定要${label}云手机吗？${action === 'power_off' ? '关机后需要手动开机。' : '重启约需 1-3 分钟；若平台正在更新会更久。'}`)) {
    return;
  }
  try {
    const res = await authFetch(`/api/accounts/${accId}/cloudphone/power`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, phoneId, platformType })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      showToast(`云手机${label}指令已受理`, 'success');
    } else {
      showToast(data.error || `云手机${label}失败（HTTP ${res.status}）`, 'error');
    }
    setTimeout(() => loadAccounts(true), 1500);
  } catch (error) {
    showToast('网络请求异常: ' + error.message, 'error');
  }
}

function stopCloudphoneViewer() {
  cloudphoneViewerState.accId = null;
  cloudphoneViewerState.phoneId = '';
  cloudphoneViewerState.mode = 'view';
  cloudphoneViewerState.lifecycleMode = 'continuous';
  cloudphoneViewerState.sessionId = '';
  cloudphoneViewerState.leaseReady = false;
  cloudphoneViewerState.lastHeartbeatAt = 0;
  cloudphoneViewerState.dragging = false;
  cloudphoneViewerState.gesture = null;
  if (cloudphoneViewerState.timer) {
    clearTimeout(cloudphoneViewerState.timer);
    cloudphoneViewerState.timer = null;
  }
  if (cloudphoneViewerState.objectUrl) {
    URL.revokeObjectURL(cloudphoneViewerState.objectUrl);
    cloudphoneViewerState.objectUrl = null;
  }
}

function applyCloudphoneViewerMode() {
  const isLogin = cloudphoneViewerState.mode === 'login';
  const keyboard = document.getElementById('cloudphone-viewer-keyboard');
  const title = document.getElementById('cloudphone-viewer-title');
  const hint = document.getElementById('cloudphone-viewer-hint');
  // 登录模式才显示键盘栏：云手机画面是视频流，文本输入没有意义。
  if (keyboard) keyboard.style.display = isLogin ? 'flex' : 'none';
  if (title) title.innerText = isLogin ? '云手机登录（浏览器内）' : '云手机画面';
  if (hint) {
    hint.innerText = isLogin
      ? '先点击画面里的手机号/验证码输入框，再在下方输入文本并点「发送文本」；出现「安全验证」滑块时会自动完成拼图，失败可点「🧩 自动滑块」重试；登录成功后自动保存登录态'
      : '实时刷新（约 2 帧/秒）；点击可操作，按住拖动可左右翻页 / 上下滚动';
  }
  const input = document.getElementById('cloudphone-viewer-text');
  if (input && !isLogin) input.value = '';
}

async function openCloudphoneViewer(accId, phoneId = '', options = {}) {
  const modal = document.getElementById('cloudphone-viewer-modal');
  const img = document.getElementById('cloudphone-viewer-img');
  const status = document.getElementById('cloudphone-viewer-status');
  if (!modal || !img || !status) return;
  if (isCloudphoneCoordinatorMode(cloudphoneViewerState.lifecycleMode)
      && cloudphoneViewerState.accId && cloudphoneViewerState.sessionId) {
    stopCloudphoneViewerLease(cloudphoneViewerState.accId, cloudphoneViewerState.sessionId);
  }
  stopCloudphoneViewer();
  const acc = accounts.find(item => item.id === accId);
  cloudphoneViewerState.accId = accId;
  cloudphoneViewerState.phoneId = phoneId || '';
  if (phoneId) cloudphoneLastPhoneByAccount.set(accId, String(phoneId));
  cloudphoneViewerState.mode = options.mode === 'login' ? 'login' : 'view';
  cloudphoneViewerState.lifecycleMode = acc?.lifecycleMode || 'continuous';
  cloudphoneViewerState.sessionId = options.sessionId || '';
  cloudphoneViewerState.leaseReady = !!cloudphoneViewerState.sessionId;
  const probeMode = isCloudphoneCoordinatorMode(cloudphoneViewerState.lifecycleMode);
  if (!probeMode) pauseCloudphoneRotation(accId);
  img.removeAttribute('src');
  img.onclick = null;
  img.onpointerdown = handleCloudphoneViewerPointerDown;
  img.onpointermove = handleCloudphoneViewerPointerMove;
  img.onpointerup = handleCloudphoneViewerPointerUp;
  img.onpointercancel = handleCloudphoneViewerPointerCancel;
  applyCloudphoneViewerMode();
  status.innerText = cloudphoneViewerState.mode === 'login'
    ? '正在打开登录浏览器…首次启动约需 5–15 秒，请稍候'
    : '正在连接云手机画面…';
  if (probeMode && !cloudphoneViewerState.sessionId) {
    status.innerText = '正在唤醒临时查看会话…';
    showToast('正在唤醒临时查看会话，请稍候…', 'info');
    try {
      await startCloudphoneViewerLease(accId, phoneId, cloudphoneViewerState.mode === 'login' ? 'login' : 'viewer');
    } catch (error) {
      status.innerText = `临时查看会话启动失败：${error.message}`;
      showToast(`临时查看会话启动失败：${error.message}`, 'error');
      return;
    }
  }
  modal.classList.remove('hidden');
  refreshCloudphoneViewer();
}

function closeCloudphoneViewer() {
  const accId = cloudphoneViewerState.accId;
  const sessionId = cloudphoneViewerState.sessionId;
  const probeMode = isCloudphoneCoordinatorMode(cloudphoneViewerState.lifecycleMode);
  stopCloudphoneViewer();
  closeModal('cloudphone-viewer-modal');
  if (probeMode && accId && sessionId) {
    stopCloudphoneViewerLease(accId, sessionId);
  } else if (accId) {
    resumeCloudphoneRotation(accId);
  }
}

async function refreshCloudphoneViewer() {
  const accId = cloudphoneViewerState.accId;
  if (!accId || cloudphoneViewerState.dragging) return;
  const img = document.getElementById('cloudphone-viewer-img');
  const status = document.getElementById('cloudphone-viewer-status');
  if (!img || !status) return;
  const probeMode = isCloudphoneCoordinatorMode(cloudphoneViewerState.lifecycleMode);
  if (probeMode && !cloudphoneViewerState.leaseReady) {
    status.innerText = '临时查看会话尚未就绪…';
    cloudphoneViewerState.timer = setTimeout(refreshCloudphoneViewer, 600);
    return;
  }
  try {
    const params = new URLSearchParams({ t: String(Date.now()) });
    if (cloudphoneViewerState.phoneId) params.set('phoneId', cloudphoneViewerState.phoneId);
    if (cloudphoneViewerState.sessionId) params.set('sessionId', cloudphoneViewerState.sessionId);
    const res = await authFetch(`/api/accounts/${accId}/cloudphone/screen?${params.toString()}`, { cache: 'no-store' });
    if (!res.ok) {
      let message = `HTTP ${res.status}`;
      try { const data = await res.json(); if (data.error) message = data.error; } catch (error) { /* 非 JSON 错误体 */ }
      throw new Error(message);
    }
    const blob = await res.blob();
    if (!cloudphoneViewerState.accId || cloudphoneViewerState.dragging) return;
    const url = URL.createObjectURL(blob);
    const previous = cloudphoneViewerState.objectUrl;
    cloudphoneViewerState.objectUrl = url;
    img.src = url;
    if (previous) setTimeout(() => URL.revokeObjectURL(previous), 2000);
    status.innerText = cloudphoneViewerState.mode === 'login'
      ? `登录画面已连接 · ${new Date().toLocaleTimeString()} · 先点画面里的输入框，再在下方输入手机号 / 验证码`
      : `画面已连接${cloudphoneViewerState.phoneId ? ` · ${cloudphoneViewerState.phoneId}` : ''} · ${new Date().toLocaleTimeString()} · 实时刷新，点击/拖动可操作（左右翻页、上下滚动）`;
    if (probeMode && cloudphoneViewerState.sessionId
        && Date.now() - cloudphoneViewerState.lastHeartbeatAt > 5000) {
      cloudphoneViewerState.lastHeartbeatAt = Date.now();
      authFetch(`/api/accounts/${accId}/cloudphone/viewer/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: cloudphoneViewerState.sessionId,
          phoneId: cloudphoneViewerState.phoneId || ''
        })
      }).catch(() => {});
    }
  } catch (error) {
    // 交互式登录刚启动时侧车还在拉起浏览器，这里持续轮询即可，不打断用户。
    status.innerText = cloudphoneViewerState.mode === 'login'
      ? `正在等待登录浏览器就绪：${error.message}`
      : `画面获取失败：${error.message}`;
  }
  if (cloudphoneViewerState.accId) {
    // 登录场景下更快刷新（约 3 帧/秒），减少点击输入框与看到焦点反馈之间的延迟；
    // 普通查看约 2 帧/秒，兼顾云手机视频画面的实时性与带宽/CPU。
    cloudphoneViewerState.timer = setTimeout(
      refreshCloudphoneViewer,
      cloudphoneViewerState.mode === 'login' ? 300 : 400
    );
  }
}

function viewerPointFromEvent(event, img) {
  const rect = img.getBoundingClientRect();
  if (!rect.width || !rect.height || !img.naturalWidth || !img.naturalHeight) return null;
  return {
    x: Math.max(0, Math.min(img.naturalWidth - 1, Math.round((event.clientX - rect.left) / rect.width * img.naturalWidth))),
    y: Math.max(0, Math.min(img.naturalHeight - 1, Math.round((event.clientY - rect.top) / rect.height * img.naturalHeight)))
  };
}

function scheduleCloudphoneViewerRefresh(delayMs) {
  if (!cloudphoneViewerState.accId) return;
  if (cloudphoneViewerState.timer) clearTimeout(cloudphoneViewerState.timer);
  cloudphoneViewerState.timer = setTimeout(refreshCloudphoneViewer, delayMs);
}

async function postCloudphoneViewerInput(payload) {
  const accId = cloudphoneViewerState.accId;
  if (!accId) throw new Error('查看器已关闭');
  const res = await authFetch(`/api/accounts/${accId}/cloudphone/input`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...payload,
      phoneId: cloudphoneViewerState.phoneId || '',
      sessionId: cloudphoneViewerState.sessionId || ''
    })
  });
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try { const data = await res.json(); if (data.error) message = data.error; } catch (error) { /* 非 JSON 错误体 */ }
    throw new Error(message);
  }
  return res;
}

async function sendCloudphoneViewerText() {
  const input = document.getElementById('cloudphone-viewer-text');
  const status = document.getElementById('cloudphone-viewer-status');
  const text = input ? input.value : '';
  if (!text) {
    if (status) status.innerText = '请先在下方输入要发送到登录页面的文本';
    if (input) input.focus();
    return;
  }
  try {
    await postCloudphoneViewerInput({ text });
    if (input) input.value = '';
    if (status) status.innerText = '已发送文本 · 等待登录页面刷新…';
    scheduleCloudphoneViewerRefresh(250);
  } catch (error) {
    if (status) status.innerText = `发送文本失败：${error.message}`;
    scheduleCloudphoneViewerRefresh(1000);
  }
}

async function sendCloudphoneViewerKey(key) {
  const status = document.getElementById('cloudphone-viewer-status');
  try {
    await postCloudphoneViewerInput({ key });
    if (status) status.innerText = `已发送按键 ${key} · 等待登录页面刷新…`;
    scheduleCloudphoneViewerRefresh(250);
  } catch (error) {
    if (status) status.innerText = `发送按键失败：${error.message}`;
    scheduleCloudphoneViewerRefresh(1000);
  }
}

function handleCloudphoneViewerTextKey(event) {
  // 输入框内按回车 = 发送文本（不默认提交页面表单），需要远程回车时点「回车」按钮。
  if (event.key === 'Enter') {
    event.preventDefault();
    sendCloudphoneViewerText();
  }
}

async function solveCloudphoneSlider() {
  const accId = cloudphoneViewerState.accId;
  const status = document.getElementById('cloudphone-viewer-status');
  if (!accId) return;
  if (status) status.innerText = '正在自动识别滑块缺口并完成「安全验证」…';
  try {
    const res = await authFetch(`/api/accounts/${accId}/cloudphone/slider-solve`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      const offset = data.result && data.result.offset !== undefined ? `（偏移 ${data.result.offset}px）` : '';
      if (status) status.innerText = `自动滑块验证已通过${offset}，等待登录页面刷新…`;
    } else {
      const reason = data.error || (data.result && data.result.reason) || '请稍后重试';
      if (status) status.innerText = `自动滑块未通过：${reason}`;
    }
    scheduleCloudphoneViewerRefresh(400);
  } catch (error) {
    if (status) status.innerText = `自动滑块请求失败：${error.message}`;
    scheduleCloudphoneViewerRefresh(1000);
  }
}

async function sendCloudphoneClick(x, y) {
  const status = document.getElementById('cloudphone-viewer-status');
  try {
    await postCloudphoneViewerInput({ x, y });
    if (status) status.innerText = `已发送点击 (${x}, ${y}) · 等待画面刷新…`;
    scheduleCloudphoneViewerRefresh(250);
  } catch (error) {
    if (status) status.innerText = `操作失败：${error.message}`;
    scheduleCloudphoneViewerRefresh(1000);
  }
}

async function sendCloudphoneGesture(start, end, durationMs) {
  const status = document.getElementById('cloudphone-viewer-status');
  try {
    await postCloudphoneViewerInput({
      x1: start.x,
      y1: start.y,
      x2: end.x,
      y2: end.y,
      durationMs
    });
    if (status) status.innerText = `已发送滑动 (${start.x},${start.y}) → (${end.x},${end.y})`;
    scheduleCloudphoneViewerRefresh(250);
  } catch (error) {
    if (status) status.innerText = `滑动失败：${error.message}`;
    scheduleCloudphoneViewerRefresh(1000);
  }
}

function handleCloudphoneViewerPointerDown(event) {
  if (event.button !== 0) return;
  const img = event.currentTarget;
  const point = viewerPointFromEvent(event, img);
  if (!point) return;
  event.preventDefault();
  cloudphoneViewerState.dragging = true;
  cloudphoneViewerState.gesture = {
    pointerId: event.pointerId,
    start: point,
    last: point,
    startTime: Date.now(),
    moved: false
  };
  try { img.setPointerCapture(event.pointerId); } catch (error) { /* 浏览器可能不支持 */ }
  if (cloudphoneViewerState.timer) {
    clearTimeout(cloudphoneViewerState.timer);
    cloudphoneViewerState.timer = null;
  }
}

function handleCloudphoneViewerPointerMove(event) {
  const gesture = cloudphoneViewerState.gesture;
  if (!gesture || gesture.pointerId !== event.pointerId) return;
  const point = viewerPointFromEvent(event, event.currentTarget);
  if (!point) return;
  gesture.last = point;
  if (Math.hypot(point.x - gesture.start.x, point.y - gesture.start.y) >= 8) {
    gesture.moved = true;
  }
  event.preventDefault();
}

async function handleCloudphoneViewerPointerUp(event) {
  const img = event.currentTarget;
  const gesture = cloudphoneViewerState.gesture;
  if (!gesture || gesture.pointerId !== event.pointerId) return;
  const point = viewerPointFromEvent(event, img) || gesture.last;
  cloudphoneViewerState.gesture = null;
  cloudphoneViewerState.dragging = false;
  try { img.releasePointerCapture(event.pointerId); } catch (error) { /* 忽略 */ }
  const durationMs = Math.max(60, Math.min(1200, Date.now() - gesture.startTime));
  const distance = Math.hypot(point.x - gesture.start.x, point.y - gesture.start.y);
  if (gesture.moved || distance >= 8) {
    await sendCloudphoneGesture(gesture.start, point, durationMs);
  } else {
    await sendCloudphoneClick(point.x, point.y);
  }
}

function handleCloudphoneViewerPointerCancel(event) {
  cloudphoneViewerState.gesture = null;
  cloudphoneViewerState.dragging = false;
  try { event.currentTarget.releasePointerCapture(event.pointerId); } catch (error) { /* 忽略 */ }
  scheduleCloudphoneViewerRefresh(500);
}

async function submitEcloudSmsCode() {
  if (!pendingEcloudLogin || !pendingEcloudLogin.pendingId) {
    showToast("没有待完成的短信验证，请重新添加账号", "error");
    return;
  }
  const codeEl = document.getElementById("ecloud-sms-code");
  const code = codeEl ? codeEl.value.trim() : "";
  if (!code) {
    showToast("请输入收到的短信验证码", "error");
    return;
  }

  const btn = document.getElementById("btn-ecloud-sms-submit");
  if (btn) { btn.disabled = true; btn.innerText = "验证中..."; }

  try {
    const res = await authFetch("/api/accounts/ecloud/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pendingId: pendingEcloudLogin.pendingId,
        code,
        mobile: pendingEcloudLogin.mobile || ""
      })
    });
    const data = await res.json().catch(() => ({}));

    if (res.ok && data.success) {
      pendingEcloudLogin = null;
      resetEcloudSmsGroup();
      showToast(`🎉 短信验证通过！已发现 ${(data.desktops || []).length} 台云电脑并启动独立保活守护`, "success");
      closeModal("account-modal");
      await loadAccounts(true);
      return;
    }

    showToast(data.error || "短信验证未通过，请检查验证码", "error");
  } catch (e) {
    showToast("网络请求异常: " + e.message, "error");
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = "提交验证"; }
  }
}

// 立即执行一次移动公众分层保活（与自动巡检同一条代码路径）
async function triggerEcloudKeepalive(accId) {
  showToast("正在执行一次移动公众分层保活巡检（L1 + L2）...", "info");
  try {
    const res = await authFetch("/api/accounts/ecloud/keepalive", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: accId })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      const l1 = data.result && data.result.l1;
      const l2n = (data.result && data.result.l2) ? data.result.l2.length : 0;
      const l1Text = l1 ? (l1.ok === true ? 'L1 探针通过' : (l1.ok === false ? 'L1 token 失效（已按纪律处理）' : 'L1 未判定（不重登）')) : 'L1 已跳过';
      showToast(`巡检完成：${l1Text} · L2 执行 ${l2n} 台`, "success");
    } else {
      showToast("保活巡检失败: " + (data.error || `HTTP ${res.status}`), "error");
    }
  } catch (e) {
    showToast("请求异常: " + e.message, "error");
  }
  await loadAccounts(true);
}

// 重新拉取名下云主机列表（复用账号更新路由触发的 refreshDesktops）
async function syncEcloudDesktops(accId) {
  showToast("正在重新同步移动公众桌面列表...", "info");
  try {
    const res = await authFetch(`/api/accounts/${accId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      showToast(`🔄 桌面列表已同步（${(data.desktops || []).length} 台）`, "success");
    } else {
      showToast("同步失败: " + (data.error || `HTTP ${res.status}`), "error");
    }
  } catch (e) {
    showToast("请求异常: " + e.message, "error");
  }
  await loadAccounts(true);
}

function editAccount(accId) {
  const acc = accounts.find(a => a.id === accId);
  if (!acc) return;
  document.getElementById("acc-id").value = acc.id;

  const platformTabs = document.getElementById("platform-tabs-container");
  if (platformTabs) platformTabs.style.display = "none"; // 编辑模式锁定平台

  if (acc.platform === 'teleagent') {
    document.getElementById("modal-account-title").innerText = `编辑 TeleAgent 账号 [${acc.name || acc.user || acc.id}]`;
    const taName = document.getElementById("teleagent-name");
    const taUser = document.getElementById("teleagent-user");
    const taToken = document.getElementById("teleagent-token");
    const taPassword = document.getElementById("teleagent-password");
    const taAuth = document.getElementById("teleagent-auth-mode");
    const taMode = document.getElementById("teleagent-mode");
    const taInterval = document.getElementById("teleagent-interval");
    const taKick = document.getElementById("teleagent-kickwait");
    const taMove = document.getElementById("teleagent-move");
    if (taName) taName.value = acc.name || "";
    if (taUser) taUser.value = acc.user || "";
    if (taToken) {
      taToken.value = "";
      taToken.placeholder = acc.hasToken ? "已保存 Token；留空表示不修改，粘贴新值则覆盖" : "粘贴 operationToken=eyJ... 或整段 Cookie";
    }
    if (taPassword) {
      taPassword.value = "";
      taPassword.placeholder = acc.hasPassword ? "已保存密码；留空表示不修改" : "填写密码以启用自动续期";
    }
    const authMode = acc.hasPassword ? "password" : "token";
    if (taAuth) taAuth.value = authMode;
    switchTeleAgentAuthMode(authMode);
    if (taMode) taMode.value = acc.keepaliveMode || "session";
    if (taInterval) {
      const want = String(acc.keepaliveInterval || 300);
      const exists = Array.prototype.some.call(taInterval.options, o => o.value === want);
      taInterval.value = exists ? want : "300";
    }
    if (taKick) {
      const wantKick = String(acc.kickWaitSec == null ? 1800 : acc.kickWaitSec);
      const existsKick = Array.prototype.some.call(taKick.options, o => o.value === wantKick);
      taKick.value = existsKick ? wantKick : "1800";
    }
    if (taMove) {
      const wantMove = String(acc.moveSec || 30);
      const existsMove = Array.prototype.some.call(taMove.options, o => o.value === wantMove);
      taMove.value = existsMove ? wantMove : "30";
    }
    openModal("account-modal");
    switchAddAccountPlatform('teleagent');
    return;
  }

  if (acc.platform === 'ecloud') {
    document.getElementById("modal-account-title").innerText = `编辑移动公众账号 [${acc.name || acc.user}]`;
    const ecNameEl = document.getElementById("ecloud-name");
    const ecUserEl = document.getElementById("ecloud-user");
    const ecPwdEl = document.getElementById("ecloud-password");
    const ecIntEl = document.getElementById("ecloud-interval");
    if (ecNameEl) ecNameEl.value = acc.name || "";
    if (ecUserEl) ecUserEl.value = acc.user || "";
    if (ecPwdEl) ecPwdEl.value = acc.password || "";
    if (ecIntEl) {
      const want = String(acc.keepaliveInterval || 300);
      const exists = Array.prototype.some.call(ecIntEl.options, o => o.value === want);
      ecIntEl.value = exists ? want : "300";
    }
    // 编辑态不进入两段式登录（重置短信区，避免误提交上一轮的 pendingId）
    pendingEcloudLogin = null;
    resetEcloudSmsGroup();

    openModal("account-modal");
    switchAddAccountPlatform('ecloud');
    return;
  }

  if (acc.platform === 'ydpc') {
    document.getElementById("modal-account-title").innerText = "编辑移动爱家账号";
    const nameEl = document.getElementById("ydpc-name");
    const userEl = document.getElementById("ydpc-user");
    const pwdEl = document.getElementById("ydpc-password");
    const typeEl = document.getElementById("ydpc-account-type");
    const intEl = document.getElementById("ydpc-interval");

    if (nameEl) nameEl.value = acc.name || "";
    if (userEl) userEl.value = acc.user || "";
    if (pwdEl) pwdEl.value = acc.password || "";
    if (typeEl) typeEl.value = acc.accountType || "main";
    if (intEl) intEl.value = String(acc.keepaliveInterval || 600);

    openModal("account-modal");
    switchAddAccountPlatform('ydpc');
  } else {
    const isQrAccount = !acc.password;
    if (isQrAccount) {
      document.getElementById("modal-account-title").innerText = acc.sessionExpired 
        ? `📱 重新扫码授权天翼云账号 [${acc.name || acc.user}]` 
        : `📱 重新扫码授权 [${acc.name || acc.user}]`;
      const qrNameEl = document.getElementById("qrcode-acc-name");
      if (qrNameEl) qrNameEl.value = acc.name || "";
      const tabContainer = document.getElementById("acc-login-tabs");
      if (tabContainer) tabContainer.style.display = "none";
      openModal("account-modal");
      switchAddAccountPlatform('ctyun');
      switchAccountLoginTab('qrcode');
    } else {
      document.getElementById("modal-account-title").innerText = acc.sessionExpired 
        ? `⚠️ 重新验证天翼云账号 [${acc.name || acc.user}]` 
        : `编辑天翼云账号 [${acc.name || acc.user}]`;
      document.getElementById("acc-name").value = acc.name || "";
      document.getElementById("acc-user").value = acc.user || "";
      document.getElementById("acc-password").value = acc.password || "";
      document.getElementById("acc-captcha-code").value = "";
      document.getElementById("acc-device-code").value = acc.deviceCode || "";
      const tabContainer = document.getElementById("acc-login-tabs");
      if (tabContainer) tabContainer.style.display = "none";
      openModal("account-modal");
      switchAddAccountPlatform('ctyun');
      switchAccountLoginTab('pwd');
      setTimeout(refreshModalCaptcha, 300);
    }
  }
}

// 【2026-09-23 修订】移动云单机开机入口。
// 路径：本函数 → /api/accounts/:id/power/poweron → server.js → ydpc_client.bootVmViaCag()
//       → app/ydpc/cag_boot.js（CAG HTTPS 干净通道）
// 注：上一版曾误以为"电源管理弹窗已足以覆盖移动云"，但移动云卡片当时并未渲染
//     ⚡ 电源管理 按钮（该按钮只在 天翼云 分支），导致开机入口在 UI 上缺失。
//     现于每台云主机行内直接提供 🖥️开机 按钮，与 per-VM 保活开关同一排。
async function bootYdpcVm(accId, userServiceId, vmName = '') {
  const label = vmName ? `「${vmName}」` : '该云电脑';
  showToast(`正在通过 CAG 通道拉起 ${label}，请留意日志...`, "info");
  try {
    const res = await authFetch(`/api/accounts/${accId}/power/poweron`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userServiceId: String(userServiceId) })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && !data.error) {
      showToast(data.message || data.msg || `🎉 已下发开机指令，${label}正在启动`, "success");
    } else {
      showToast("开机失败: " + (data.error || data.message || `HTTP ${res.status}`), "error");
    }
  } catch (e) {
    showToast("开机请求异常: " + e.message, "error");
  }
  // 无论成败都刷新，让卡片状态与日志同步
  await loadAccounts(true);
}

// 【2026-09-28】移动公众（大众版）开机：走平台官方 operate 通道（available=开机）。
// 措辞纪律：受理 ≠ 已开机 —— toast 只说"平台已受理"，最终以状态徽章变"运行中"为准。
async function bootEcloudDesktop(accId, instanceId, vmName = '') {
  const label = vmName ? `「${vmName}」` : '该云电脑';
  showToast(`正在通过平台通道拉起 ${label}，请留意日志...`, "info");
  try {
    const res = await authFetch(`/api/accounts/${accId}/power/poweron`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userServiceId: String(instanceId) })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && !data.error) {
      showToast(data.message || `🎉 已下发开机指令，${label}正在启动`, "success");
    } else {
      showToast("开机失败: " + (data.error || data.message || `HTTP ${res.status}`), "error");
    }
  } catch (e) {
    showToast("开机请求异常: " + e.message, "error");
  }
  await loadAccounts(true);
}

// 【2026-09-26】"机器没开机 ⇒ 本次压根没执行"必须与真失败分开渲染。
// 后端在机关机时返回 { success:false, message:'云电脑处于关机状态' }；SCG 机 / 未下发 cagIp 的机器则返回「无 CAG 通道 / 未发起握手」——同属"本次没做事"。
// 若按失败渲染会给出「异常/失败」——把"待命"渲染成"报错"，
// 与"把待命渲染成成功"是同一种失真（诚实性红线两侧都要守）。
function isVmOffSkipResult(data) {
  return !!data && data.success === false && !data.error &&
    /关机|未开机|未运行|未发起|无 CAG 通道/.test(String(data.message || ''));
}

async function pingYdpcCag(accId, userServiceId) {
  const acc = accounts.find(a => a.id === accId);
  const targetUsid = userServiceId || (acc?.vms?.[0]?.userServiceId) || (acc?.desktops?.[0]?.userServiceId);
  showToast("正在向中兴 CAG 发起三阶段 TCP 握手...", "info");
  try {
    const res = await authFetch(`/api/ydpc/${accId}/cag-ping`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userServiceId: targetUsid })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      showToast("🟢 ZTEC CAG 握手成功！网关返回 200 OK", "success");
      await loadAccounts(true);
    } else if (isVmOffSkipResult(data)) {
      showToast("云电脑未开机，本次未发起 CAG 握手（开机后会自动继续）", "info");
    } else {
      showToast("CAG 握手失败: " + (data.error || "超时"), "error");
    }
  } catch (e) {
    showToast("请求异常: " + e.message, "error");
  }
}

async function verifyYdpcKeepAlive(accId) {
  showToast("正在启动独立状态验证（监控 60 秒，请稍候）...", "info");
  try {
    const res = await authFetch(`/api/ydpc/${accId}/verify-keepalive`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ durationSec: 60, intervalSec: 15 })
    });
    const data = await res.json();
    if (res.ok) {
      const detail = `持续 ${data.durationSeconds}s / 采样 ${data.snapshots?.length || 0} 次` +
        (data.firstOffSeconds !== null && data.firstOffSeconds !== undefined ? ` / 首次离线于 ${data.firstOffSeconds}s` : "");
      if (data.ok) {
        showToast(`✅ 独立验证通过：机器全程在线（${detail}）`, "success");
      } else {
        showToast(`⚠️ 独立验证未通过：${data.stopReason || "存在异常"}（${detail}）`, "error");
      }
      await loadAccounts(true);
    } else {
      showToast("验证请求失败: " + (data.error || "未知错误"), "error");
    }
  } catch (e) {
    showToast("请求异常: " + e.message, "error");
  }
}

async function heartbeatYdpc(accId, userServiceId) {
  const acc = accounts.find(a => a.id === accId);
  const targetUsid = userServiceId || (acc?.vms?.[0]?.userServiceId) || (acc?.desktops?.[0]?.userServiceId);
  showToast("正在发送 SOHO 心跳保持...", "info");
  try {
    const res = await authFetch(`/api/ydpc/${accId}/heartbeat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userServiceId: targetUsid })
    });
    const data = await res.json();
    if (res.ok && (data.code === 2000 || data.code === 0 || data.success)) {
      showToast("💓 SOHO 心跳保持成功！", "success");
      await loadAccounts(true);
    } else if (isVmOffSkipResult(data)) {
      showToast("云电脑未开机，本次未发送心跳（开机后会自动继续）", "info");
    } else {
      showToast("心跳异常: " + (data.msg || data.error || "失败"), "error");
    }
  } catch (e) {
    showToast("请求异常: " + e.message, "error");
  }
}

async function generateNewDeviceCode() {
  try {
    const res = await authFetch("/api/device/generate", { method: "POST" });
    const data = await res.json();
    if (data && data.deviceCode) {
      document.getElementById("acc-device-code").value = data.deviceCode;
      showToast("已重新生成设备码", "info");
      refreshModalCaptcha();
    } else {
      // 前端本地生成 32 位标准 web_ 设备码作为即时兜底
      const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
      let code = 'web_';
      for (let i = 0; i < 32; i++) code += chars.charAt(Math.floor(Math.random() * chars.length));
      document.getElementById("acc-device-code").value = code;
      showToast("已重新生成设备码", "info");
      refreshModalCaptcha();
    }
  } catch (e) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let code = 'web_';
    for (let i = 0; i < 32; i++) code += chars.charAt(Math.floor(Math.random() * chars.length));
    document.getElementById("acc-device-code").value = code;
    showToast("已重新生成设备码", "info");
    refreshModalCaptcha();
  }
}

// ====================================================
// 🤖 TeleAgent：operationToken 模式（无滑块/短信）
// 新增：POST /api/accounts/teleagent/add
// 编辑：先按需更新 Token，再 PUT 保活策略
// ====================================================
function switchTeleAgentAuthMode(mode) {
  const pwdGroup = document.getElementById('teleagent-pwd-group');
  const tokenGroup = document.getElementById('teleagent-token-group');
  const select = document.getElementById('teleagent-auth-mode');
  const next = mode || (select ? select.value : 'password');
  if (pwdGroup) pwdGroup.classList.toggle('hidden', next !== 'password');
  if (tokenGroup) tokenGroup.classList.toggle('hidden', next !== 'token');
  if (select && select.value !== next) select.value = next;
}

async function saveTeleAgentAccount() {
  const accId = document.getElementById("acc-id") ? document.getElementById("acc-id").value : "";
  const name = document.getElementById("teleagent-name") ? document.getElementById("teleagent-name").value.trim() : "";
  const token = document.getElementById("teleagent-token") ? document.getElementById("teleagent-token").value.trim() : "";
  const user = document.getElementById("teleagent-user") ? document.getElementById("teleagent-user").value.trim() : "";
  const password = document.getElementById("teleagent-password") ? document.getElementById("teleagent-password").value : "";
  const authMode = document.getElementById("teleagent-auth-mode") ? document.getElementById("teleagent-auth-mode").value : "password";
  const mode = document.getElementById("teleagent-mode") ? document.getElementById("teleagent-mode").value : "session";
  const keepaliveInterval = document.getElementById("teleagent-interval") ? (parseInt(document.getElementById("teleagent-interval").value) || 300) : 300;
  const kickWaitSec = document.getElementById("teleagent-kickwait") ? (parseInt(document.getElementById("teleagent-kickwait").value) || 0) : 1800;
  const moveSec = document.getElementById("teleagent-move") ? (parseInt(document.getElementById("teleagent-move").value) || 30) : 30;

  const btn = document.getElementById("btn-save-account-teleagent");
  if (btn) { btn.disabled = true; btn.innerText = "校验中..."; }

  try {
    if (accId) {
      if (token) {
        const tr = await authFetch(`/api/accounts/${accId}/teleagent/token`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token })
        });
        const td = await tr.json().catch(() => ({}));
        if (!tr.ok) { showToast(td.error || "Token 更新失败", "error"); return; }
      }
      const payload = { name: name || user, user, keepaliveMode: mode, keepaliveInterval, kickWaitSec, moveSec };
      if (password) payload.password = password;
      const res = await authFetch(`/api/accounts/${accId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        showToast("🎉 TeleAgent 账号设置已保存", "success");
        closeModal("account-modal");
        await loadAccounts(true);
      } else {
        showToast(data.error || "保存失败", "error");
      }
      return;
    }

    if (authMode === 'password' && (!user || !password)) {
      showToast("请填写 TeleAgent 登录手机号/账号与密码", "error");
      return;
    }
    if (authMode === 'token' && !token) {
      showToast("请粘贴 operationToken 或整段 Cookie", "error");
      return;
    }

    showToast(authMode === 'password' ? "正在登录 TeleAgent（自动过滑块）并读取实例..." : "正在校验 Token 并读取实例...", "info");
    const res = await authFetch("/api/accounts/teleagent/add", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        user,
        password: authMode === 'password' ? password : '',
        token: authMode === 'token' ? token : '',
        mode,
        keepaliveInterval,
        kickWaitSec,
        moveSec
      })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      showToast(`🎉 TeleAgent 账号添加成功${data.instance ? `，实例 ${data.instance.id}` : "（名下暂无实例，保活时会自动领取）"}`, "success");
      closeModal("account-modal");
      await loadAccounts(true);
    } else {
      showToast(data.error || `添加失败（HTTP ${res.status}）`, "error");
    }
  } catch (e) {
    showToast("网络请求异常: " + e.message, "error");
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = "保存 TeleAgent 账号"; }
  }
}

let teleAgentOpening = false;

// 打开同源观看页（/teleagent-viewer），由观看页自己：
//   1) 每 30 秒续 180 秒让位心跳；
//   2) pagehide / 关闭按钮时立即恢复保活；
//   3) 心跳停止后最多 3 分钟自动恢复。
// 不再依赖 window.closed —— 跨域标签/子窗口在部分浏览器里无法可靠感知。
async function openTeleAgentDesktop(accId) {
  if (teleAgentOpening) return; // 连点保护
  teleAgentOpening = true;
  try {
    const acc = (accounts || []).find(a => a.id === accId);
    const name = acc ? (acc.name || acc.user || '') : '';
    const win = window.open(`/teleagent-viewer?accId=${encodeURIComponent(accId)}&name=${encodeURIComponent(name)}`, '_blank');
    if (!win) {
      showToast('浏览器拦截了新窗口：请允许弹窗后重试', 'error');
      return;
    }
    showToast('已打开云电脑；关闭该页面会自动恢复保活', 'success');
  } finally {
    teleAgentOpening = false;
  }
}

async function reloginTeleAgent(accId) {
  showToast('正在用账号密码登录 TeleAgent（自动过滑块）...', 'info');
  try {
    const res = await authFetch(`/api/accounts/${accId}/teleagent/relogin`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      showToast(data.message || '✅ operationToken 已刷新', 'success');
      setTimeout(() => loadAccounts(true), 1500);
    } else {
      showToast(data.error || '自动登录失败', 'error');
    }
  } catch (e) {
    showToast('网络请求异常: ' + e.message, 'error');
  }
}

async function reconnectTeleAgent(accId) {
  try {
    const res = await authFetch(`/api/accounts/${accId}/teleagent/reconnect`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    showToast(data.message || data.error || (res.ok ? '已触发重连' : '重连失败'), res.ok ? 'success' : 'error');
    if (res.ok) setTimeout(() => loadAccounts(true), 1500);
  } catch (e) {
    showToast('网络请求异常: ' + e.message, 'error');
  }
}

async function saveAccount() {
  const accId = document.getElementById("acc-id").value;
  const name = document.getElementById("acc-name").value.trim();
  const user = document.getElementById("acc-user").value.trim();
  const password = document.getElementById("acc-password").value.trim();
  const deviceCode = document.getElementById("acc-device-code").value.trim();
  const captchaCode = document.getElementById("acc-captcha-code").value.trim();
  const challengeId = document.getElementById("acc-challenge-id").value.trim();
  const challengeCode = document.getElementById("acc-challenge-code").value.trim();

  if (!user || !password) {
    showToast("手机号/账号与密码不能为空", "error");
    return;
  }

  // 新增账号或重登验证时，强制要求输入验证码
  if (!accId || (accId && captchaCode)) {
    if (!captchaCode) {
      showToast("请输入图形验证码", "error");
      document.getElementById("acc-captcha-code").focus();
      return;
    }
  }

  showToast("正在向天翼云发起真实登录验证，请稍候...", "info");

  const payload = {
    name: name || user,
    user,
    password,
    deviceCode,
    captchaCode,
    challengeId,
    challengeCode
  };

  try {
    let res;
    if (accId) {
      res = await authFetch(`/api/accounts/${accId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
    } else {
      res = await authFetch("/api/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
    }

    const data = await res.json();
    if (res.ok) {
      closeModal("account-modal");
      showToast(accId ? "账号更新成功！" : "🎉 账号真实验证成功，已添加并启动保活！", "success");
      checkCurrentUser();
      loadAccounts();
    } else {
      showToast("❌ 操作未通过: " + (data.error || "验证码或密码错误"), "error");
      refreshModalCaptcha();
    }
  } catch (e) {
    showToast("请求异常: " + e.message, "error");
  }
}

async function deleteAccount(accId) {
  const acc = accounts.find(a => a.id === accId);
  if (!confirm(`确定要删除账号 [${acc?.name || acc?.user}] 吗？`)) return;

  try {
    const res = await authFetch(`/api/accounts/${accId}`, { method: "DELETE" });
    if (res.ok) {
      showToast("账号已删除", "success");
      checkCurrentUser();
      loadAccounts();
    } else {
      showToast("删除失败", "error");
    }
  } catch (e) {
    showToast("网络异常", "error");
  }
}

// 4. 短信验证码绑定设备 (含官方图形验证码前置校验链路)
function openSmsModal(accId) {
  const acc = accounts.find(a => a.id === accId);
  if (!acc) return;
  document.getElementById("sms-acc-id").value = acc.id;
  document.getElementById("sms-phone").value = acc.user;
  document.getElementById("sms-code").value = "";
  document.getElementById("sms-captcha-code").value = "";
  document.getElementById("sms-captcha-key").value = "";
  openModal("sms-modal");
  refreshSmsCaptcha();
}

// 方案 B：从短信弹窗一键切换到手机 App 扫码授信 (免短信，官方 App 扫码即自动信任设备)
function openQrTrustFromSms() {
  const accId = document.getElementById("sms-acc-id").value;
  const acc = accounts.find(a => a.id === accId);
  if (!acc) return;
  closeModal("sms-modal");

  // 复用天翼云官方扫码重授权链路：指定目标账号 ID，扫码确认后官方自动将该设备码标记为永久信任
  document.getElementById("acc-id").value = acc.id;
  const titleEl = document.getElementById("modal-account-title");
  if (titleEl) titleEl.innerText = `📱 扫码一键信任设备 [${acc.name || acc.user}] (免短信)`;
  const qrNameEl = document.getElementById("qrcode-acc-name");
  if (qrNameEl) qrNameEl.value = acc.name || "";
  const tabContainer = document.getElementById("acc-login-tabs");
  if (tabContainer) tabContainer.style.display = "none";

  openModal("account-modal");
  switchAddAccountPlatform('ctyun');
  switchAccountLoginTab('qrcode');
}

// 拉取天翼云官方短信流程图形验证码 (点击图片亦可刷新)
async function refreshSmsCaptcha() {
  const accId = document.getElementById("sms-acc-id").value;
  if (!accId) return;
  const imgEl = document.getElementById("sms-captcha-img");
  const loadingEl = document.getElementById("sms-captcha-loading");
  if (imgEl) imgEl.style.display = "none";
  if (loadingEl) loadingEl.style.display = "flex";
  try {
    const res = await authFetch(`/api/accounts/${accId}/sms-captcha`);
    const data = await res.json();
    if (res.ok && data.success) {
      document.getElementById("sms-captcha-key").value = data.captchaKey || "";
      if (imgEl) {
        imgEl.src = data.captchaImage;
        imgEl.style.display = "block";
      }
      if (loadingEl) loadingEl.style.display = "none";
    } else {
      if (loadingEl) loadingEl.innerHTML = `<span style="color:var(--danger); font-size:11px;">加载失败<br>点击重试</span>`;
      loadingEl && (loadingEl.onclick = () => refreshSmsCaptcha());
    }
  } catch (e) {
    if (loadingEl) loadingEl.innerHTML = `<span style="color:var(--danger); font-size:11px;">网络异常<br>点击重试</span>`;
    loadingEl && (loadingEl.onclick = () => refreshSmsCaptcha());
  }
}

async function sendSmsCode() {
  const accId = document.getElementById("sms-acc-id").value;
  const btn = document.getElementById("btn-send-sms");
  const captchaCode = document.getElementById("sms-captcha-code").value.trim();
  const captchaKey = document.getElementById("sms-captcha-key").value.trim();

  if (smsCountdown > 0) return;
  if (!captchaCode) {
    showToast("请先输入图形验证码", "error");
    return;
  }

  btn.innerText = "发送中...";
  btn.disabled = true;

  try {
    const res = await authFetch(`/api/accounts/${accId}/send-sms`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ captchaCode, captchaKey })
    });
    const data = await res.json();
    if (res.ok) {
      showToast("验证码发送成功，请查收手机短信", "success");
      smsCountdown = 60;
      const timer = setInterval(() => {
        smsCountdown--;
        if (smsCountdown <= 0) {
          clearInterval(timer);
          btn.innerText = "获取验证码";
          btn.disabled = false;
        } else {
          btn.innerText = `重新获取(${smsCountdown}s)`;
        }
      }, 1000);
    } else {
      showToast("发送短信失败: " + (data.message || data.error), "error");
      btn.innerText = "获取验证码";
      btn.disabled = false;
      // 图验校验失败后自动刷新图形验证码以便重试
      refreshSmsCaptcha();
      document.getElementById("sms-captcha-code").value = "";
    }
  } catch (e) {
    showToast("请求异常: " + e.message, "error");
    btn.innerText = "获取验证码";
    btn.disabled = false;
  }
}

async function submitSmsBind() {
  const accId = document.getElementById("sms-acc-id").value;
  const code = document.getElementById("sms-code").value.trim();

  if (!code) {
    showToast("请输入短信验证码", "error");
    return;
  }

  try {
    const res = await authFetch(`/api/accounts/${accId}/bind-sms`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verificationCode: code })
    });
    const data = await res.json();
    if (res.ok) {
      showToast("设备绑定成功！保活已就绪", "success");
      closeModal("sms-modal");
      loadAccounts();
    } else {
      showToast("绑定失败: " + (data.message || data.error), "error");
    }
  } catch (e) {
    showToast("请求异常: " + e.message, "error");
  }
}

// 5. 自动兑换与抽奖设置
async function openRedeemModal(accId) {
  const acc = accounts.find(a => a.id === accId);
  if (!acc) return;
  document.getElementById("redeem-acc-id").value = acc.id;

  const cfg = acc.redeemConfig || {};
  document.getElementById("redeem-enabled").checked = !!cfg.enabled;
  document.getElementById("redeem-enabled-label").innerText = cfg.enabled ? "已启用自动兑换" : "未启用";

  document.getElementById("redeem-target-type").value = cfg.targetType || "redeem";
  document.getElementById("redeem-schedule-type").value = cfg.scheduleType || "monthly_days";
  document.getElementById("redeem-monthly-days").value = (cfg.monthlyDays || [-1]).join(",");
  document.getElementById("redeem-interval-days").value = cfg.intervalDays || 1;
  document.getElementById("redeem-max-times").value = cfg.maxRedeemTimes || 0;
  const lastResultEl = document.getElementById("redeem-last-result");
  if (lastResultEl) {
    const st = acc.stats || {};
    if (st.lastRedeemError) {
      lastResultEl.textContent = `⚠️ 最近执行失败（${st.lastRedeemAttemptAt || st.lastRedeemErrorAt || "时间未知"}）：${st.lastRedeemError}`;
      lastResultEl.style.color = "var(--danger)";
    } else if (st.lastRedeemDate) {
      const extra = st.lastRedeemTimes ? `，${st.lastRedeemTimes} 次 / ${st.lastRedeemCost || 0} 积分` : "";
      lastResultEl.textContent = `✅ 上次成功：${st.lastRedeemAt || st.lastRedeemDate}${extra}`;
      lastResultEl.style.color = "var(--success)";
    } else {
      lastResultEl.textContent = "尚未执行自动兑换";
      lastResultEl.style.color = "var(--text-muted)";
    }
  }

  onScheduleTypeChange();
  onTargetTypeChange();

  await loadProductList(cfg.prodId);
  loadAccountDesktops(accId, cfg.desktopId);

  openModal("redeem-modal");
}

document.getElementById("redeem-enabled")?.addEventListener("change", (e) => {
  document.getElementById("redeem-enabled-label").innerText = e.target.checked ? "已启用自动兑换" : "未启用";
});

async function loadProductList(selectedProdId) {
  const select = document.getElementById("redeem-product-select");
  select.innerHTML = "<option value=''>正在连接天翼云商城拉取最新奖品...</option>";

  try {
    const res = await authFetch("/api/rewards");
    availableRewards = await res.json();

    select.innerHTML = "";
    availableRewards.forEach(r => {
      const opt = document.createElement("option");
      opt.value = r.prodId;
      opt.innerText = `${r.prodName} (${r.costPoints} 积分)`;
      opt.dataset.name = r.prodName;
      opt.dataset.points = r.costPoints;
      opt.dataset.type = r.prodType;
      if (selectedProdId && Number(selectedProdId) === Number(r.prodId)) {
        opt.selected = true;
      }
      select.appendChild(opt);
    });
  } catch (e) {
    select.innerHTML = "<option value='17023101'>8C16G升配包1天 (500积分)</option>";
  }
}

async function loadAccountDesktops(accId, selectedDesktopId) {
  const select = document.getElementById("redeem-desktop-select");
  select.innerHTML = "<option value=''>正在获取绑定的云电脑...</option>";

  try {
    const res = await authFetch(`/api/accounts/${accId}/desktops`);
    if (res.ok) {
      const list = await res.json();
      if (list.length > 0) {
        select.innerHTML = "";
        list.forEach(d => {
          const opt = document.createElement("option");
          opt.value = d.desktopId;
          opt.innerText = `${d.desktopName || d.desktopCode} (${d.useStatusText || '云电脑'})`;
          if (selectedDesktopId && String(selectedDesktopId) === String(d.desktopId)) {
            opt.selected = true;
          }
          select.appendChild(opt);
        });
        return;
      }
    }
  } catch (e) {}

  select.innerHTML = "<option value='default'>默认主云电脑</option>";
}

function onTargetTypeChange() {
  const type = document.getElementById("redeem-target-type").value;
  const desktopGroup = document.getElementById("group-desktop-select");
  if (type === "lottery") {
    desktopGroup.classList.add("hidden");
  } else {
    desktopGroup.classList.remove("hidden");
  }
}

function onScheduleTypeChange() {
  const type = document.getElementById("redeem-schedule-type").value;
  document.getElementById("group-monthly-days").classList.toggle("hidden", type !== "monthly_days");
  document.getElementById("group-interval-days").classList.toggle("hidden", type !== "interval_days");
}

async function saveRedeemConfig() {
  const accId = document.getElementById("redeem-acc-id").value;
  const enabled = document.getElementById("redeem-enabled").checked;
  const targetType = document.getElementById("redeem-target-type").value;
  const prodSelect = document.getElementById("redeem-product-select");
  const selectedOpt = prodSelect.options[prodSelect.selectedIndex];

  const desktopSelect = document.getElementById("redeem-desktop-select");
  const desktopId = desktopSelect.value;
  const desktopName = desktopSelect.options[desktopSelect.selectedIndex]?.innerText || "";

  const scheduleType = document.getElementById("redeem-schedule-type").value;
  const monthlyStr = document.getElementById("redeem-monthly-days").value.trim();
  const monthlyDays = monthlyStr.split(",").map(s => parseInt(s.trim())).filter(n => !isNaN(n));
  const intervalDays = parseInt(document.getElementById("redeem-interval-days").value) || 1;
  const maxTimes = parseInt(document.getElementById("redeem-max-times").value) || 0;

  const redeemConfig = {
    enabled,
    targetType,
    prodId: selectedOpt ? parseInt(selectedOpt.value) : 17023101,
    prodName: selectedOpt ? selectedOpt.dataset.name : "8C16G升配包1天",
    prodType: selectedOpt ? selectedOpt.dataset.type : "pointstplupgrade",
    costPoints: selectedOpt ? parseInt(selectedOpt.dataset.points) : 500,
    desktopId,
    desktopName,
    scheduleType,
    monthlyDays: monthlyDays.length > 0 ? monthlyDays : [-1],
    intervalDays,
    maxRedeemTimes: maxTimes
  };

  try {
    const res = await authFetch(`/api/accounts/${accId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        features: { autoRedeem: enabled },
        redeemConfig
      })
    });
    if (res.ok) {
      showToast("自动兑换与抽奖配置已保存！", "success");
      closeModal("redeem-modal");
      loadAccounts();
    } else {
      showToast("保存配置失败", "error");
    }
  } catch (e) {
    showToast("请求异常: " + e.message, "error");
  }
}

// ==========================================
// 手动积分兑换 / 幸运抽奖
// ==========================================
async function openManualRedeemModal(accId) {
  const acc = accounts.find(a => a.id === accId);
  if (!acc) return;
  document.getElementById("manual-acc-id").value = acc.id;
  document.getElementById("manual-acc-name").innerText = acc.name || acc.user;
  const pts = acc.liveMetrics?.userPoints || acc.stats?.points || 0;
  document.getElementById("manual-user-points").innerText = pts;
  document.getElementById("manual-order-times").value = 1;

  await loadManualProductList();
  await loadManualDesktops(accId);
  updateManualTotalCost();

  openModal("manual-redeem-modal");
}

async function loadManualProductList() {
  const select = document.getElementById("manual-prod-select");
  select.innerHTML = "<option value=''>加载天翼云商城最新商品...</option>";

  try {
    if (!availableRewards || availableRewards.length === 0) {
      const res = await authFetch("/api/rewards");
      availableRewards = await res.json();
    }

    select.innerHTML = "";
    availableRewards.forEach(r => {
      const opt = document.createElement("option");
      opt.value = r.prodId;
      opt.innerText = `${r.prodName} (${r.costPoints} 积分)`;
      opt.dataset.name = r.prodName;
      opt.dataset.points = r.costPoints;
      opt.dataset.type = r.prodType;
      opt.dataset.desc = r.description || "";
      select.appendChild(opt);
    });
    onManualProductChange();
  } catch (e) {
    select.innerHTML = "<option value='17023101' data-name='8C16G升配包1天' data-points='500' data-type='pointstplupgrade' data-desc='升级云电脑配置'>8C16G升配包1天 (500 积分)</option>";
    onManualProductChange();
  }
}

function onManualProductChange() {
  const select = document.getElementById("manual-prod-select");
  const selectedOpt = select.options[select.selectedIndex];
  if (selectedOpt) {
    document.getElementById("manual-prod-desc").innerText = selectedOpt.dataset.desc || "";
    // 如果是升配包（pointstplupgrade），需要选择云电脑；数据盘、智库等直发型商品无需强制选择设备
    const prodType = selectedOpt.dataset.type;
    const desktopGroup = document.getElementById("group-manual-desktop");
    if (desktopGroup) {
      desktopGroup.style.display = (prodType === 'pointstplupgrade') ? 'block' : 'none';
    }
  }
  updateManualTotalCost();
}

async function loadManualDesktops(accId) {
  const select = document.getElementById("manual-desktop-select");
  select.innerHTML = "<option value='0'>正在获取云电脑设备...</option>";

  try {
    const res = await authFetch(`/api/accounts/${accId}/desktops`);
    if (res.ok) {
      const list = await res.json();
      if (list.length > 0) {
        select.innerHTML = "";
        list.forEach(d => {
          const opt = document.createElement("option");
          opt.value = d.desktopId;
          opt.dataset.prodInstId = d.prodInstId || "";
          opt.innerText = `${d.desktopName || d.desktopCode} (${d.useStatusText || '运行中'})`;
          select.appendChild(opt);
        });
        return;
      }
    }
  } catch (e) {}

  select.innerHTML = "<option value='0'>主云电脑 (默认)</option>";
}

function updateManualTotalCost() {
  const select = document.getElementById("manual-prod-select");
  const selectedOpt = select.options[select.selectedIndex];
  const unitCost = selectedOpt ? (parseInt(selectedOpt.dataset.points) || 0) : 0;
  const times = Math.max(1, parseInt(document.getElementById("manual-order-times").value) || 1);
  const total = unitCost * times;
  document.getElementById("manual-cost-tip").innerText = `单价: ${unitCost}分 | 数量: ${times} | 预计消耗: ${total} 积分`;
}

async function submitManualRedeemOrder() {
  const accId = document.getElementById("manual-acc-id").value;
  const select = document.getElementById("manual-prod-select");
  const selectedOpt = select.options[select.selectedIndex];
  if (!selectedOpt) {
    showToast("请选择要兑换的商品", "error");
    return;
  }

  const prodId = parseInt(selectedOpt.value);
  const prodName = selectedOpt.dataset.name;
  const prodType = selectedOpt.dataset.type;
  const costPoints = parseInt(selectedOpt.dataset.points) || 0;
  const desktopSelect = document.getElementById("manual-desktop-select");
  const desktopId = parseInt(desktopSelect.value) || 0;
  const prodInstId = desktopSelect.options[desktopSelect.selectedIndex]?.dataset.prodInstId || "";
  const times = Math.max(1, parseInt(document.getElementById("manual-order-times").value) || 1);
  const totalCost = costPoints * times;

  const currentPts = parseInt(document.getElementById("manual-user-points").innerText) || 0;
  if (currentPts < totalCost) {
    showToast(`积分不足：当前拥有 ${currentPts} 分，本次兑换需要 ${totalCost} 分！`, "error");
    return;
  }

  if (!confirm(`确认消耗 ${totalCost} 积分立即兑换【${prodName} x${times}】吗？`)) {
    return;
  }

  const btn = document.getElementById("btn-manual-order-submit");
  btn.disabled = true;
  btn.innerText = "正在下单兑换...";

  try {
    const res = await authFetch(`/api/accounts/${accId}/order`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prodId, prodName, prodType, costPoints, desktopId, times })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      showToast(data.message || `🎉 成功兑换 ${prodName} x${times}！`, data.partial ? "warning" : "success");
      closeModal("manual-redeem-modal");
      await loadAccounts();
    } else {
      const errDetail = data.reason ? `${data.error}\n\n🔍 原因分析: ${data.reason}` : (data.error || "兑换下单失败");
      showToast(data.error || "兑换下单失败", "error");
      alert(errDetail);
    }
  } catch (e) {
    showToast("请求异常: " + e.message, "error");
  } finally {
    // 防风控纪律：兑换后按钮强制 10 秒冷却，杜绝连续点击触发天翼云反欺诈
    let cooldown = 10;
    btn.innerText = `冷却中 (${cooldown}s)`;
    const timer = setInterval(() => {
      cooldown--;
      if (cooldown <= 0) {
        clearInterval(timer);
        btn.disabled = false;
        btn.innerText = "立即确认兑换";
      } else {
        btn.innerText = `冷却中 (${cooldown}s)`;
      }
    }, 1000);
  }
}

// ==========================================
// 云电脑电源管理 (开机 / 重启 / 关机)
// ==========================================
// 【2026-09-23 修订】移动云"开机 / 唤醒"已恢复，走 CAG HTTPS 干净通道，故电源管理弹窗
// 中重新显示该按钮；天翼云不受影响。
function setPowerBootButtonEnabled(enabled) {
  const btn = document.getElementById("power-btn-boot");
  if (!btn) return;
  btn.style.display = enabled ? "" : "none";
  btn.disabled = !enabled;
}

async function openPowerModal(accId, desktopId = '', desktopName = '') {
  const acc = accounts.find(a => a.id === accId);
  if (!acc) return;
  document.getElementById("power-acc-id").value = acc.id;
  currentPowerDesktopId = desktopId || '';

  const select = document.getElementById("power-desktop-select");
  select.innerHTML = "<option value=''>正在获取名下云主机...</option>";
  document.getElementById("power-desktop-status").innerHTML = `<span style="color: var(--text-muted);">检测中...</span>`;
  openModal("power-modal");

  if (acc.platform === 'ydpc') {
    // 2026-09-23：开机能力已恢复（CAG 干净通道），重新显示开机按钮
    setPowerBootButtonEnabled(true);
    const vms = (acc.vms && acc.vms.length > 0) ? acc.vms : (acc.desktops || []);
    const localList = vms.map(v => ({
      desktopId: String(v.userServiceId),
      desktopName: v.vmName || '中国移动云电脑',
      useStatusText: v.vmStatus || '未知',
      flavorName: v.cpu ? `${v.cpu}核/${v.memory}G` : ''
    }));
    renderPowerDesktopSelect(localList, desktopId);
    return;
  }

  // 天翼云
  setPowerBootButtonEnabled(true);
  const localList = (acc.desktops && acc.desktops.length > 0) ? acc.desktops : (acc.liveMetrics?.desktopName ? [{
    desktopId: acc.liveMetrics?.desktopId || acc.stats?.desktopId || '0',
    desktopName: acc.liveMetrics?.desktopName,
    useStatusText: '运行中',
    flavorName: ''
  }] : []);

  renderPowerDesktopSelect(localList, desktopId);

  try {
    const res = await authFetch(`/api/accounts/${accId}/desktops`);
    if (res.ok) {
      const list = await res.json();
      if (list && list.length > 0) {
        currentPowerAccountDesktops = list;
        renderPowerDesktopSelect(list, desktopId || currentPowerDesktopId);
      }
    }
  } catch (e) {}
}

function renderPowerDesktopSelect(list, targetDesktopId) {
  const select = document.getElementById("power-desktop-select");
  if (!select) return;
  if (!list || list.length === 0) {
    select.innerHTML = "<option value=''>默认主云电脑</option>";
    onPowerDesktopChange();
    return;
  }

  currentPowerAccountDesktops = list;
  select.innerHTML = "";
  list.forEach((d, idx) => {
    const opt = document.createElement("option");
    opt.value = d.desktopId;
    opt.dataset.status = d.useStatusText || '运行中';
    const flavor = d.flavorName ? ` [${d.flavorName}]` : '';
    opt.innerText = `🖥️ ${d.desktopName || '云电脑'}${flavor} - (${d.useStatusText || '运行中'})`;
    
    // 如果指定了 targetDesktopId，或者首项匹配
    if (targetDesktopId && String(targetDesktopId) === String(d.desktopId)) {
      opt.selected = true;
    } else if (!targetDesktopId && idx === 0) {
      opt.selected = true;
    }
    select.appendChild(opt);
  });

  onPowerDesktopChange();
}

function onPowerDesktopChange() {
  const select = document.getElementById("power-desktop-select");
  const statusEl = document.getElementById("power-desktop-status");
  if (!select || !statusEl) return;

  currentPowerDesktopId = select.value || '';
  const selectedOpt = select.options[select.selectedIndex];
  if (selectedOpt && selectedOpt.dataset.status) {
    const st = selectedOpt.dataset.status;
    const isRunning = st.includes('运行');
    statusEl.innerHTML = `<span style="color: ${isRunning ? 'var(--success)' : 'var(--warning)'}; font-weight:700;">${isRunning ? '🟢 ' : '⚪ '}${st}</span>`;
  } else {
    statusEl.innerHTML = `<span style="color: var(--text-muted);">就绪</span>`;
  }
}

async function executePowerAction(action) {
  const accId = document.getElementById("power-acc-id").value;
  const acc = accounts.find(a => a.id === accId);
  const actionNames = { poweron: '开机 / 唤醒', reboot: '重启', shutdown: '关机' };
  const actionName = actionNames[action] || action;

  if (action === 'shutdown' || action === 'reboot') {
    if (!confirm(`确认要对云电脑下达【${actionName}】指令吗？未保存的数据可能会丢失。`)) {
      return;
    }
  }

  if (acc && acc.platform === 'ydpc') {
    // 【2026-09-23 修订】移动云"开机 / 唤醒"已恢复，走 CAG HTTPS 干净通道；
    // 关机 / 重启仍走官方 SOHO 接口。
    showToast(`正在向移动爱家下发【${actionName}】指令...`, "info");
    try {
      const res = await authFetch(`/api/accounts/${accId}/power/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userServiceId: currentPowerDesktopId })
      });
      const data = await res.json();
      if (res.ok && (data.success || data.code === 2000)) {
        showToast(data.message || `【${actionName}】指令已生效！`, "success");
        closeModal("power-modal");
        await loadAccounts(true);
      } else {
        showToast(`操作未成功: ${data.error || data.msg || '网关拒绝'}`, "error");
      }
    } catch (e) {
      showToast("请求异常: " + e.message, "error");
    }
    return;
  }

  // 天翼云
  showToast(`正在向天翼云下发【${actionName}】指令...`, "info");
  try {
    const query = currentPowerDesktopId ? `?desktopId=${encodeURIComponent(currentPowerDesktopId)}` : '';
    const res = await authFetch(`/api/accounts/${accId}/power/${action}${query}`, { method: "POST" });
    const data = await res.json();
    if (res.ok && data.success) {
      showToast(data.message || `【${actionName}】指令下达成功！`, "success");
      closeModal("power-modal");
      await loadAccounts(true);
      setTimeout(() => loadAccounts(true), 1500);
    } else {
      showToast(data.error || `操作失败: ${data.message || '网关拒绝'}`, "error");
    }
  } catch (e) {
    showToast("请求异常: " + e.message, "error");
  }
}

// ==========================================
// 弹窗浏览器免密直达访问云电脑 (自动匹配设定的分辨率与缩放，手机端全屏横向沉浸)
// ==========================================
async function launchWebDesktop(accId, targetDesktopId = '') {
  const acc = accounts.find(a => a.id === accId);
  if (!acc) return;

  showToast(`正在获取 [${acc.name || acc.user}] 的云电脑直达访问会话...`, "info");

  try {
    const query = targetDesktopId ? `?desktopId=${encodeURIComponent(targetDesktopId)}` : '';
    const res = await authFetch(`/api/accounts/${accId}/web-launch${query}`);
    const data = await res.json();
    if (!res.ok || !data.success) {
      showToast(data.error || "获取访问会话失败", "error");
      return;
    }

    const token = currentAuthToken || localStorage.getItem('ctyun_auth_token') || sessionStorage.getItem('ctyun_auth_token') || '';
    const directViewParam = targetDesktopId ? `&desktopId=${encodeURIComponent(targetDesktopId)}` : '';
    const launchUrl = data.directViewUrl || `/desktop-view?accId=${accId}&token=${encodeURIComponent(token)}${directViewParam}`;

    // 智能设备检测：手机/移动端 (屏幕宽度 <= 768 或触屏移动设备)
    const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) || window.innerWidth <= 768;

    if (isMobile) {
      // 移动端：直接全屏沉浸式在新标签页/全屏视图打开，充分利用手机全部横向像素！
      const mobileWin = window.open(launchUrl, '_blank');
      if (mobileWin) {
        showToast(`📱 正在全屏打开【${data.desktopName}】操作界面！建议将手机横屏使用以获得最佳体验。`, "success");
      } else {
        window.location.href = launchUrl;
      }
    } else {
      // 桌面端：居中独立无边框弹窗
      const winWidth = Math.min(window.screen.availWidth || 1920, 1920);
      const winHeight = Math.min(window.screen.availHeight || 1080, 1080);
      const left = Math.max(0, Math.round((window.screen.availWidth - winWidth) / 2));
      const top = Math.max(0, Math.round((window.screen.availHeight - winHeight) / 2));
      const windowFeatures = `width=${winWidth},height=${winHeight},left=${left},top=${top},menubar=no,toolbar=no,location=no,status=no,resizable=yes,scrollbars=yes`;

      const popup = window.open(launchUrl, `ctyun_desktop_${accId}_${targetDesktopId || 'main'}`, windowFeatures);

      if (popup) {
        popup.focus();
        showToast(`已为您直达打开【${data.desktopName}】云电脑操作界面！已自动完成免密鉴权。`, "success");
      } else {
        showToast("弹窗被浏览器拦截，请在地址栏右侧允许本站点弹出窗口！", "warning");
        window.open(launchUrl, '_blank');
      }
    }
  } catch (e) {
    showToast("访问请求异常: " + e.message, "error");
  }
}

// 云手机「打开」：与天翼云电脑同款独立窗口交互；画面走侧车 JPEG 帧接口。
function launchCloudphoneWebView(accId, phoneId = '') {
  const acc = accounts.find(item => item.id === accId);
  if (!acc) return;
  const token = currentAuthToken
    || localStorage.getItem('ctyun_auth_token')
    || sessionStorage.getItem('ctyun_auth_token')
    || '';
  if (!token) {
    showToast('请先登录仪表盘', 'error');
    return;
  }
  const params = new URLSearchParams({ accId, token, phoneId: String(phoneId || '') });
  const url = `/cloudphone-view?${params.toString()}`;
  const winWidth = Math.min(window.screen.availWidth || 1280, 1280);
  const winHeight = Math.min(window.screen.availHeight || 900, 900);
  const left = Math.max(0, Math.round(((window.screen.availWidth || winWidth) - winWidth) / 2));
  const top = Math.max(0, Math.round(((window.screen.availHeight || winHeight) - winHeight) / 2));
  const features = `width=${winWidth},height=${winHeight},left=${left},top=${top},menubar=no,toolbar=no,location=no,status=no,resizable=yes,scrollbars=no`;
  const popup = window.open(url, `cloudphone_view_${accId}_${phoneId || 'main'}`, features);
  if (popup) {
    popup.focus();
    showToast(`正在打开云手机画面${phoneId ? ' · ' + phoneId : ''}`, 'success');
  } else {
    showToast('弹窗被浏览器拦截，请在地址栏右侧允许本站点弹出窗口', 'warning');
    window.open(url, '_blank');
  }
}

// 6. 手动触发任务与一键全量任务同步
async function syncAccountTasks(accId) {
  const acc = accounts.find(a => a.id === accId);
  if (!acc) return;

  const f = acc.features || {};
  showToast(`正在为【${acc.name || acc.user}】执行已开启项任务即时同步...`, "info");
  
  const tasksToRun = [];
  if (f.autoSign !== false) tasksToRun.push({ type: 'sign', name: '登录打卡' });
  if (f.aiChat !== false) tasksToRun.push({ type: 'aiChat', name: 'AI对话' });
  if (f.cloudHang !== false) tasksToRun.push({ type: 'hang', name: '挂机守护' });
  if (f.autoRedeem) tasksToRun.push({ type: 'redeem', name: '兑换检查' });

  if (tasksToRun.length === 0) {
    showToast(`【${acc.name || acc.user}】未开启任何自动化任务选项，无需同步。`, "warning");
    return;
  }

  try {
    for (const t of tasksToRun) {
      await authFetch(`/api/accounts/${accId}/run/${t.type}`, { method: "POST" });
    }

    showToast(`🎉【${acc.name || acc.user}】已开启任务（${tasksToRun.map(t=>t.name).join('/')}）已即时完成同步！`, "success");
    setTimeout(() => loadAccounts(true), 1200);
  } catch (e) {
    showToast("任务同步异常: " + e.message, "error");
  }
}

async function triggerTask(accId, taskType) {
  const acc = accounts.find(a => a.id === accId);
  const taskNames = { sign: "签到打卡", aiChat: "AI智能对话", hang: "云电脑挂机", redeem: "自动兑换检查" };
  const name = taskNames[taskType] || taskType;

  showToast(`正在向天翼云下发 [${acc?.name}] 的${name}指令并同步真实进度...`, "info");
  try {
    const res = await authFetch(`/api/accounts/${accId}/run/${taskType}`, { method: "POST" });
    const data = await res.json();
    if (res.ok) {
      showToast(data.message || `[${name}] 执行成功，官方状态已刷新！`, "success");
      setTimeout(() => loadAccounts(true), 1500);
    } else {
      showToast("触发失败: " + (data.error || "未知异常"), "error");
    }
  } catch (e) {
    showToast("网络异常: " + e.message, "error");
  }
}

// 7. 重启保活守护
async function restartKeeper() {
  if (!confirm("确定要平滑重置所有云电脑保活守护通道吗？")) return;
  showToast("正在重置保活通道...", "info");
  try {
    await authFetch("/api/keeper/restart", { method: "POST" });
    showToast("指令已发送，保活长连接已重新建立", "success");
  } catch (e) {
    showToast("发送指令失败", "error");
  }
}

// 8. 全局系统与平台调度设置 (仅管理员，独立页面 /settings)
// 兼容旧入口：统一跳转到独立页面。
function openSettingsModal() {
  navigateToPage("settings");
}

// 表单是否已完成一次成功回填：未完成前禁止保存，避免用页面默认值覆盖线上配置。
let settingsFormLoaded = false;

function setSettingsSaveEnabled(enabled) {
  document.querySelectorAll('button[onclick="saveSettings()"]').forEach(btn => {
    btn.disabled = !enabled;
  });
}

// 拉取并回填系统设置表单（进入 /settings 页面时调用）
async function loadSettingsForm() {
  settingsFormLoaded = false;
  setSettingsSaveEnabled(false);
  try {
    const res = await authFetch("/api/settings");
    if (!res.ok) {
      if (res.status === 403) {
        showToast("权限不足：仅管理员可访问全局系统设置", "error");
        return;
      }
      showToast("获取系统设置失败", "error");
      return;
    }
    const settings = await res.json();

    const c = settings.cron || {};
    if (document.getElementById("set-system-title")) {
      document.getElementById("set-system-title").value = settings.systemTitle || "天翼云｜移动云｜云电脑多账号自动化控制平台｜QQ交流群：140807750";
    }
    if (document.getElementById("set-system-subtitle")) {
      document.getElementById("set-system-subtitle").value = settings.systemSubtitle || "多账号长连接保活守护 · 多运营商支持 · 每日签到打卡 · 智能挂机";
    }
    if (document.getElementById("cron-task-time")) {
      document.getElementById("cron-task-time").value = c.executeTime || "01:20";
    }
    const enableSub = c.enableSubCron === true;
    if (document.getElementById("cron-enable-sub")) {
      document.getElementById("cron-enable-sub").checked = enableSub;
    }
    if (document.getElementById("cron-sign")) document.getElementById("cron-sign").value = c.signCron || "";
    if (document.getElementById("cron-aichat")) document.getElementById("cron-aichat").value = c.aiChatCron || "";
    if (document.getElementById("cron-hang")) document.getElementById("cron-hang").value = c.cloudHangCron || "";
    if (document.getElementById("cron-redeem")) document.getElementById("cron-redeem").value = c.redeemCron || "";
    toggleSubCronInputs(enableSub);

    if (document.getElementById("set-allow-reg")) {
      document.getElementById("set-allow-reg").checked = settings.allowRegistration === true;
    }
    // 新用户注册的默认配额已固化为 0（见 auth_manager.register），不再读取旧设置项。
    settingsFormLoaded = true;
    setSettingsSaveEnabled(true);
  } catch (e) {
    showToast("获取设置失败: " + e.message, "error");
  }
}

function toggleSubCronInputs(enabled) {
  const container = document.getElementById("sub-cron-inputs-container");
  if (!container) return;
  const inputs = container.querySelectorAll("input");
  inputs.forEach(input => {
    input.disabled = !enabled;
    input.style.opacity = enabled ? "1" : "0.55";
    input.style.background = enabled ? "var(--bg-surface)" : "var(--bg-muted)";
  });
}

async function saveSettings() {
  if (!settingsFormLoaded) {
    showToast("系统设置尚未加载完成，请稍候再保存", "warning");
    return;
  }
  const customTitle = document.getElementById("set-system-title") ? document.getElementById("set-system-title").value.trim() : "";
  const customSubtitle = document.getElementById("set-system-subtitle") ? document.getElementById("set-system-subtitle").value.trim() : "";
  const payload = {
    systemTitle: customTitle || "天翼云｜移动云｜云电脑多账号自动化控制平台｜QQ交流群：140807750",
    systemSubtitle: customSubtitle || "多账号长连接保活守护 · 多运营商支持 · 每日签到打卡 · 智能挂机",
    keepAliveSeconds: 60,
    pulseIntervalSeconds: 30,
    allowRegistration: document.getElementById("set-allow-reg") ? document.getElementById("set-allow-reg").checked : false,
    cron: {
      executeTime: document.getElementById("cron-task-time") ? document.getElementById("cron-task-time").value.trim() : "01:20",
      enableSubCron: document.getElementById("cron-enable-sub") ? document.getElementById("cron-enable-sub").checked : false,
      signCron: document.getElementById("cron-sign") ? document.getElementById("cron-sign").value.trim() : "",
      aiChatCron: document.getElementById("cron-aichat") ? document.getElementById("cron-aichat").value.trim() : "",
      cloudHangCron: document.getElementById("cron-hang") ? document.getElementById("cron-hang").value.trim() : "",
      redeemCron: document.getElementById("cron-redeem") ? document.getElementById("cron-redeem").value.trim() : ""
    }
  };

  try {
    const res = await authFetch("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (res.ok) {
      showToast("全局系统设置已成功更新！调度已即时热重载", "success");
      if (payload.systemTitle) {
        const titleEl = document.getElementById("main-system-title");
        if (titleEl) titleEl.innerText = payload.systemTitle;
      }
      if (payload.systemSubtitle) {
        const subtitleEl = document.querySelector(".title-group p");
        if (subtitleEl) subtitleEl.innerText = payload.systemSubtitle;
      }
      // 标题变化后同步浏览器标签页标题（保持当前页面不变）。
      showPage("settings", { load: false });
    } else {
      const err = await res.json().catch(() => ({}));
      showToast(err.error || "更新失败", "error");
    }
  } catch (e) {
    showToast("网络请求异常: " + e.message, "error");
  }
}

// 8.5 个人消息通知推送设置 (所有用户通用)
async function loadUserNotifySettings() {
  try {
    const res = await authFetch("/api/user/notify");
    if (!res.ok) {
      showToast("获取个人通知设置失败", "error");
      return;
    }
    const notify = await res.json();

    if (document.getElementById("user-notify-enabled")) {
      document.getElementById("user-notify-enabled").checked = !!notify.enabled;
    }
    if (document.getElementById("user-notify-channel")) {
      document.getElementById("user-notify-channel").value = notify.channel || "webhook";
    }
    if (document.getElementById("user-notify-token")) {
      document.getElementById("user-notify-token").value = notify.webhookUrl || "";
    }
    if (document.getElementById("user-notify-secret")) {
      document.getElementById("user-notify-secret").value = notify.secret || "";
    }
    if (document.getElementById("user-notify-title-tpl")) {
      document.getElementById("user-notify-title-tpl").value = notify.customTitleTemplate || "";
    }
    if (document.getElementById("user-notify-content-tpl")) {
      document.getElementById("user-notify-content-tpl").value = notify.customContentTemplate || "";
    }
    onUserNotifyChannelChange(false);
  } catch (e) {
    showToast("获取个人通知设置失败: " + e.message, "error");
  }
}

function scrollToProfileSection(id) {
  const el = document.getElementById(id);
  if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
}

function openUserNotifyModal() {
  navigateToPage("profile");
  setTimeout(() => scrollToProfileSection("pc-notify-section"), 120);
}

function openChangePwdModal() {
  navigateToPage("profile");
  setTimeout(() => scrollToProfileSection("pc-security-section"), 120);
}

function loadProfileSettings() {
  loadUserNotifySettings().catch(() => {});
  loadSecuritySettings();
}

function onUserNotifyChannelChange(isUserSwitch = true) {
  const channelEl = document.getElementById("user-notify-channel");
  const label = document.getElementById("user-notify-token-label");
  const input = document.getElementById("user-notify-token");
  const secretGroup = document.getElementById("group-user-notify-secret");
  const secretInput = document.getElementById("user-notify-secret");
  const secretHint = document.getElementById("user-notify-secret-hint");
  if (!channelEl || !label || !input) return;

  const channel = channelEl.value;
  const currentVal = input.value.trim();

  // 控制加签密钥输入框的显隐
  if (secretGroup) {
    if (channel === "dingtalk" || channel === "feishu") {
      secretGroup.classList.remove("hidden");
      if (channel === "dingtalk") {
        document.getElementById("user-notify-secret-label").innerText = "钉钉机器人加签密钥 (Secret / 选填)";
        secretInput && (secretInput.placeholder = "例如 SECxxxxxxxx (如未开启加签请留空)");
        secretHint && (secretHint.innerText = "若机器人在钉钉中开启了【加签】安全设置，请填写以 SEC 开头的密钥；若仅使用关键词请留空。");
      } else {
        document.getElementById("user-notify-secret-label").innerText = "飞书机器人签名密钥 (Secret / 选填)";
        secretInput && (secretInput.placeholder = "例如 vQoxxxxxxxxx (如未开启签名校验请留空)");
        secretHint && (secretHint.innerText = "若飞书机器人在安全设置中开启了【签名校验】，请在此填写密钥；如未开启请留空。");
      }
    } else {
      secretGroup.classList.add("hidden");
    }
  }

  // 若用户主动在下拉列表中切换通道类型，且当前输入框中残留了其他通道的特征链接，自动清空避免跨渠道残留
  if (isUserSwitch && currentVal) {
    const isOtherChannelUrl = 
      (channel !== "feishu" && currentVal.includes("open.feishu.cn")) ||
      (channel !== "qywx" && currentVal.includes("qyapi.weixin.qq.com")) ||
      (channel !== "dingtalk" && currentVal.includes("oapi.dingtalk.com")) ||
      (channel !== "bark" && currentVal.includes("api.day.app")) ||
      (channel !== "pushplus" && currentVal.includes("pushplus.plus")) ||
      (channel !== "serverchan" && currentVal.includes("ftqq.com")) ||
      (channel !== "telegram" && currentVal.includes("api.telegram.org"));
    if (isOtherChannelUrl) {
      input.value = "";
      if (secretInput) secretInput.value = "";
    }
  }

  if (channel === "qywx") {
    label.innerText = "企业微信机器人 Webhook 地址";
    input.placeholder = "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xxxx";
  } else if (channel === "dingtalk") {
    label.innerText = "钉钉机器人 Webhook 地址 (或仅输入 Token)";
    input.placeholder = "https://oapi.dingtalk.com/robot/send?access_token=xxxx";
  } else if (channel === "feishu") {
    label.innerText = "飞书机器人 Webhook 地址";
    input.placeholder = "https://open.feishu.cn/open-apis/bot/v2/hook/xxxx";
  } else if (channel === "serverchan") {
    label.innerText = "Server酱 SendKey";
    input.placeholder = "请输入 SendKey (SCTxxxx)";
  } else if (channel === "pushplus") {
    label.innerText = "PushPlus Token";
    input.placeholder = "请输入 PushPlus Token";
  } else if (channel === "bark") {
    label.innerText = "Bark 推送完整 URL";
    input.placeholder = "例如 https://api.day.app/你的Key";
  } else if (channel === "telegram") {
    label.innerText = "TG BotToken (格式: token@chatId)";
    input.placeholder = "BotToken@ChatId";
  } else {
    label.innerText = "自定义 Webhook URL";
    input.placeholder = "https://example.com/webhook";
  }
}

async function testUserNotify() {
  const channel = document.getElementById("user-notify-channel") ? document.getElementById("user-notify-channel").value : "webhook";
  const webhookUrl = document.getElementById("user-notify-token") ? document.getElementById("user-notify-token").value.trim() : "";
  const secret = document.getElementById("user-notify-secret") ? document.getElementById("user-notify-secret").value.trim() : "";
  const customTitleTemplate = document.getElementById("user-notify-title-tpl") ? document.getElementById("user-notify-title-tpl").value.trim() : "";
  const customContentTemplate = document.getElementById("user-notify-content-tpl") ? document.getElementById("user-notify-content-tpl").value.trim() : "";

  if (!webhookUrl) {
    showToast("请先输入推送地址或 Token", "error");
    return;
  }

  showToast("正在发送测试推送...", "info");
  try {
    const res = await authFetch("/api/user/notify/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channel, webhookUrl, secret, customTitleTemplate, customContentTemplate })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      showToast("🎉 推送成功！已向您的专属通道发送测试卡片", "success");
    } else {
      showToast(`推送失败: ${data.message || '网络无法连通或已被系统安全拦截'}`, "error");
    }
  } catch (e) {
    showToast("请求异常: " + e.message, "error");
  }
}

async function saveUserNotify() {
  const payload = {
    enabled: document.getElementById("user-notify-enabled") ? document.getElementById("user-notify-enabled").checked : false,
    channel: document.getElementById("user-notify-channel") ? document.getElementById("user-notify-channel").value : "webhook",
    webhookUrl: document.getElementById("user-notify-token") ? document.getElementById("user-notify-token").value.trim() : "",
    secret: document.getElementById("user-notify-secret") ? document.getElementById("user-notify-secret").value.trim() : "",
    customTitleTemplate: document.getElementById("user-notify-title-tpl") ? document.getElementById("user-notify-title-tpl").value.trim() : "",
    customContentTemplate: document.getElementById("user-notify-content-tpl") ? document.getElementById("user-notify-content-tpl").value.trim() : ""
  };

  try {
    const res = await authFetch("/api/user/notify", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (res.ok && data.success) {
      showToast("个人通知设置已成功保存！", "success");
    } else {
      showToast(data.error || "保存失败", "error");
    }
  } catch (e) {
    showToast("网络请求异常: " + e.message, "error");
  }
}

// 9. 实时控制台日志与分类过滤 (三维绝对隔离：平台筛选 + 业务事件)
function switchPlatformFilter(platform) {
  activePlatformFilter = platform;
  const pAll = document.getElementById('tab-platform-all');
  const pCt = document.getElementById('tab-platform-ctyun');
  const pYd = document.getElementById('tab-platform-ydpc');
  const pEc = document.getElementById('tab-platform-ecloud');
  const pCp = document.getElementById('tab-platform-cloudphone');
  const pMg = document.getElementById('tab-platform-migu');
  const pTa = document.getElementById('tab-platform-teleagent');
  if (pAll) pAll.className = platform === 'all' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  if (pCt) pCt.className = platform === 'ctyun' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  if (pYd) pYd.className = platform === 'ydpc' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  if (pEc) pEc.className = platform === 'ecloud' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  if (pCp) pCp.className = platform === 'cloudphone' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  if (pMg) pMg.className = platform === 'migu' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  if (pTa) pTa.className = platform === 'teleagent' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  renderFilteredLogs();
  // 低频平台（移动公众 / 云手机 / 咪咕）经常被高频日志挤出内存窗口：
  // 切换平台后自动从磁盘补一页该平台最近的历史日志。
  if (platform !== 'all') {
    ensurePlatformLogHistory(platform);
  }
}

/** 历史日志的去重键：磁盘日志的 id 在服务重启后会重复，不能单独作为身份键。 */
function logHistoryKey(item) {
  if (!item) return '';
  return [item.timestamp || '', item.platform || '', item.source || '', item.accountName || '', item.message || ''].join('\u0001');
}

/** 当前过滤条件下最旧一条日志的时间戳，用作「加载更早」的游标。 */
function oldestVisibleLogTimestamp() {
  let oldest = '';
  for (const item of allReceivedLogs) {
    if (!shouldDisplayLogItem(item)) continue;
    const ts = String(item.timestamp || '');
    if (!ts) continue;
    if (!oldest || ts < oldest) oldest = ts;
  }
  return oldest;
}

/** 合并磁盘历史日志：按内容去重、保持时间升序，并遵守内存上限。 */
function mergeLogHistory(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return 0;
  const seen = new Set(allReceivedLogs.map(logHistoryKey));
  let added = 0;
  for (const raw of entries) {
    if (!raw || typeof raw.message !== 'string') continue;
    const key = logHistoryKey(raw);
    if (seen.has(key)) continue;
    seen.add(key);
    allReceivedLogs.push({ ...raw, id: `hist_${++logHistoryEntrySeq}` });
    added++;
  }
  if (added === 0) return 0;
  allReceivedLogs.sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
  if (allReceivedLogs.length > 3000) {
    allReceivedLogs.splice(0, allReceivedLogs.length - 3000);
  }
  renderFilteredLogs();
  return added;
}

async function fetchLogHistory(platform, before = '') {
  const params = new URLSearchParams({
    platform: platform || 'all',
    limit: String(LOG_HISTORY_PAGE_SIZE)
  });
  if (before) params.set('before', before);
  const res = await authFetch(`/api/logs/history?${params.toString()}`);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return res.json();
}

/** 切换平台时自动补一页该平台最近历史；每个平台每次页面会话只自动补一次。 */
async function ensurePlatformLogHistory(platform) {
  if (!platform || platform === 'all' || logHistoryLoadedPlatforms.has(platform)) return;
  logHistoryLoadedPlatforms.add(platform);
  try {
    const data = await fetchLogHistory(platform, '');
    if (data && data.nextBefore) logHistoryCursors.set(platform, data.nextBefore);
    mergeLogHistory(data.entries);
  } catch (e) {
    // 失败允许下次切换重试，但不打断日志流。
    logHistoryLoadedPlatforms.delete(platform);
  }
}

/** 「加载更早」：按当前平台与最旧时间戳继续向磁盘前翻一页。 */
async function loadEarlierLogs() {
  if (logHistoryLoading) return;
  const btn = document.getElementById('btn-load-history');
  const platform = activePlatformFilter;
  const before = logHistoryCursors.get(platform) || oldestVisibleLogTimestamp();
  logHistoryLoading = true;
  if (btn) { btn.disabled = true; btn.textContent = '⏳ 加载中...'; }
  try {
    const data = await fetchLogHistory(platform, before);
    if (data && data.nextBefore) logHistoryCursors.set(platform, data.nextBefore);
    const added = mergeLogHistory(data.entries);
    if (added === 0) {
      showToast('没有更早的日志了', 'info');
    } else {
      showToast(`已加载 ${added} 条更早日志`, 'success');
    }
  } catch (e) {
    showToast(`加载历史日志失败: ${e.message}`, 'error');
  } finally {
    logHistoryLoading = false;
    if (btn) { btn.disabled = false; btn.textContent = '⏪ 加载更早'; }
  }
}

function switchLogFilter(filterType) {
  activeLogFilter = filterType;
  const tTasks = document.getElementById('tab-tasks');
  const tHeart = document.getElementById('tab-heartbeat');
  const tAll = document.getElementById('tab-all');
  if (tTasks) tTasks.className = filterType === 'tasks' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  if (tHeart) tHeart.className = filterType === 'heartbeat' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  if (tAll) tAll.className = filterType === 'all' ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  renderFilteredLogs();
}

// 统一日志可见性判定引擎 (双维过滤：平台隔离 + 业务类型)
function shouldDisplayLogItem(item) {
  if (!item) return false;

  // 1. 平台维度绝对隔离（三平台各自成流：天翼云 / 移动爱家 / 移动公众）
  const isSystemOrAuth = item.source === 'System' || item.source === 'Auth' || item.source === 'Admin' || item.source === 'Notify';
  if (!isSystemOrAuth) {
    if (activePlatformFilter === 'ctyun' && item.platform !== 'ctyun') return false;
    if (activePlatformFilter === 'ydpc' && item.platform !== 'ydpc') return false;
    if (activePlatformFilter === 'ecloud' && item.platform !== 'ecloud') return false;
    if (activePlatformFilter === 'cloudphone' && item.platform !== 'cloudphone') return false;
    if (activePlatformFilter === 'migu' && item.platform !== 'migu') return false;
    if (activePlatformFilter === 'teleagent' && item.platform !== 'teleagent') return false;
  }

  // 2. 业务事件维度过滤 (心跳/长连保活 vs 业务任务)
  //    【2026-09-23】CAGRAW（数据面保活）与 MQTT（官方长连链路）同属心跳保活类，
  //    此前漏配导致它们被误归入「任务」分类。
  //    【2026-09-24】ECLOUD（移动公众协议侧车）同属保活类；日志源独立于 SOHO/CAG，互不混流。
  const isHeartbeat = item.source === 'Heartbeat' || item.source === 'CAG' || item.source === 'CAGRAW'
    || item.source === 'KeepAlive' || item.source === 'SOHO' || item.source === 'MQTT'
    || item.source === 'ECLOUD' || item.source === 'CLOUDPHONE' || item.source === 'MIGU'
    || item.source === 'TeleAgent';
  if (activeLogFilter === 'heartbeat' && !isHeartbeat) return false;
  if (activeLogFilter === 'tasks' && isHeartbeat) return false;
  return true;
}

/**
 * 日志行的稳定身份键：优先用服务端 id；无 id 时退化为"来源+平台+账号+文本"。
 * 折叠更新会保持 id 不变，所以同一件事的新旧快照拿到的是**同一个键**。
 */
function logLineKey(item) {
  if (!item) return '';
  if (item.id) return 'id:' + item.id;
  return 'k:' + (item.source || '') + '|' + (item.platform || '') + '|' + (item.accountName || '') + '|' + (item.message || '');
}

/**
 * 内存日志数组的**幂等插入**：同一身份键只保留一条，就地替换为最新快照并排到末尾。
 *
 * 【为什么必须幂等 · 用户 2026-09-25 第六轮】
 * 服务端每次 SSE 连接都会重发最近 80 条历史。旧逻辑里这些历史走"无条件 push + appendChild"，
 * 于是每重连一次，同一件事就多出一行，且各自带着**当时那一刻**的 xN 快照
 * （用户看到 x3353 / x3354 / x3355 … 连续递增地铺了一屏，就是这么来的）。
 * 改为按身份键就地更新后，重发多少次都只有一行，且始终显示最新计数。
 */
function upsertLogList(list, item) {
  const key = logLineKey(item);
  const idx = list.findIndex(l => logLineKey(l) === key);
  if (idx !== -1) {
    list[idx] = item;
    if (idx !== list.length - 1) {
      list.splice(idx, 1);
      list.push(item);
    }
    return 'updated';
  }
  list.push(item);
  return 'inserted';
}

function logLineInnerHtml(item) {
  const repeatBadge = (item.repeatCount && item.repeatCount > 1)
    ? `<span class="badge-repeat">x${item.repeatCount}</span>`
    : '';
  return `<span class="log-time">[${item.timestamp}]</span><span class="log-source">[${item.source}]</span><span class="log-text">${escapeHtml(item.message)}</span>${repeatBadge}`;
}

function createLogLineElement(item) {
  const line = document.createElement("div");
  line.className = `log-line log-level-${item.level || 'info'}`;
  if (item.id) line.dataset.logId = item.id;
  line.dataset.logKey = logLineKey(item);
  line.innerHTML = logLineInnerHtml(item);
  return line;
}

/** 渲染行数上限：与内存数组 3000 上限同源，避免长期运行后 DOM 无界增长 */
const MAX_RENDERED_LOG_LINES = 2000;

/**
 * 把一条日志（新增 或 折叠更新）**幂等**地落到 DOM 上。
 * 新增与更新走同一条路径 —— 这是"重连重发历史导致整屏翻倍"的根治点。
 */
function upsertLogLine(logBox, item) {
  if (!logBox) return;
  const key = logLineKey(item);
  const existing = renderedLogLines.get(key);

  if (!shouldDisplayLogItem(item)) {
    // 不符合当前平台/类型过滤：已渲染的要从 DOM 移除，避免切过滤后留下幽灵行
    if (existing) {
      existing.remove();
      renderedLogLines.delete(key);
    }
    return;
  }

  if (existing && existing.isConnected) {
    existing.className = `log-line log-level-${item.level || 'info'}`;
    existing.innerHTML = logLineInnerHtml(item);
    existing.classList.remove('log-flash');
    void existing.offsetWidth;
    existing.classList.add('log-flash');
    // appendChild 对已存在的节点是"移动"而非"复制"，保证最新一行始终在末尾
    logBox.appendChild(existing);
    return;
  }

  const emptyEl = logBox.querySelector('.log-line');
  if (emptyEl && emptyEl.innerText.includes('[暂无此类日志]')) emptyEl.remove();
  const line = createLogLineElement(item);
  logBox.appendChild(line);
  renderedLogLines.set(key, line);

  while (renderedLogLines.size > MAX_RENDERED_LOG_LINES) {
    const oldest = logBox.firstElementChild;
    if (!oldest) break;
    const oldestKey = oldest.dataset.logKey;
    if (oldestKey) renderedLogLines.delete(oldestKey);
    oldest.remove();
  }
}

function renderFilteredLogs() {
  const logBox = document.getElementById("log-content");
  if (!logBox) return;
  logBox.innerHTML = "";
  // 整表重建 ⇒ 注册表必须同步清空重建，否则会残留指向已销毁节点的引用
  renderedLogLines.clear();

  const filtered = allReceivedLogs.filter(shouldDisplayLogItem);

  if (filtered.length === 0) {
    logBox.innerHTML = `<div class="log-line" style="color: var(--text-muted); padding: 12px 0; text-align: center;">[暂无此类日志]</div>`;
    return;
  }

  filtered.forEach(item => {
    const line = createLogLineElement(item);
    logBox.appendChild(line);
    renderedLogLines.set(logLineKey(item), line);
  });

  if (autoScroll) logBox.scrollTop = logBox.scrollHeight;
}

async function initLogStream() {
  const statusSpan = document.getElementById("log-status");

  // 未登录时直接不连接日志，保持静默
  if (!currentAuthToken) {
    statusSpan.innerText = "未登录";
    statusSpan.className = "badge badge-offline";
    return;
  }

  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }

  // 仅通过单一的 SSE 流实时推送与初始化历史日志，彻底消除“历史请求+初始流”造成的二次重复！
  const sseUrl = `/api/logs/stream?token=${encodeURIComponent(currentAuthToken)}`;
  eventSource = new EventSource(sseUrl);

  eventSource.onopen = () => {
    statusSpan.innerText = "已连接";
    statusSpan.className = "badge badge-online";
  };

  eventSource.onmessage = (e) => {
    try {
      const item = JSON.parse(e.data);
      const logBox = document.getElementById("log-content");

      // 【2026-09-25 用户要求·第六轮】新增 与 折叠更新 走**同一条幂等路径**。
      //
      // 旧逻辑有两个致命缺口，合起来就是用户看到的"同一件事 x3353、x3354、x3355 … 铺一屏"：
      //   ① isUpdate 分支用 `l.id === item.id || 同 source+account` 在数组里找条目 ——
      //      后半句会把**同源同账号的其它条目**误当作自己，于是数组越换越乱；
      //   ② 非 isUpdate 分支（也就是服务端每次连接都会重发的最近 80 条历史）**无条件 push
      //      与 appendChild** —— 每重连一次就整批再画一遍，且每条都带着"当时那一刻"的 xN 快照。
      // 现在统一为：数组按身份键就地 upsert，DOM 也按身份键就地 upsert。
      upsertLogList(allReceivedLogs, item);
      if (allReceivedLogs.length > 3000) {
        const dropped = allReceivedLogs.shift();
        // 内存淘汰同步反映到 DOM，避免两处视图长期不一致
        const droppedKey = logLineKey(dropped);
        const droppedLine = renderedLogLines.get(droppedKey);
        if (droppedLine) {
          droppedLine.remove();
          renderedLogLines.delete(droppedKey);
        }
      }

      upsertLogLine(logBox, item);
      scheduleOverviewActivityRender();
      if (autoScroll && logBox) logBox.scrollTop = logBox.scrollHeight;
    } catch (err) {}
  };

  eventSource.onerror = (err) => {
    // 区分是未登录还是网络暂时断开
    if (!currentUser) {
      statusSpan.innerText = "未登录";
      statusSpan.style.color = "var(--text-muted)";
    } else {
      statusSpan.innerText = "心跳保持正常 (网络待命中)";
      statusSpan.style.color = "var(--success)";
    }
  };
}

async function clearLogs() {
  allReceivedLogs = [];
  renderedLogLines.clear();
  document.getElementById("log-content").innerHTML = `<div class="log-line" style="color: var(--text-muted); padding: 12px 0; text-align: center;">[日志已彻底清空]</div>`;
  
  // 联动后端持久化清空
  try {
    const res = await authFetch('/api/logs/clear', { method: 'POST' });
    if (res.ok) {
      showToast("控制台与后台历史日志已全部一键清空", "success");
    } else {
      showToast("前端已清屏", "info");
    }
  } catch (e) {
    showToast("前端已清屏", "info");
  }
}

function toggleAutoScroll() {
  autoScroll = !autoScroll;
  document.getElementById("btn-autoscroll").innerText = `自动滚动: ${autoScroll ? '开' : '关'}`;
}

function copyToClipboard(text) {
  navigator.clipboard.writeText(text).then(() => {
    showToast("设备码已复制到剪贴板", "success");
  }).catch(() => {
    showToast("复制失败，请手动复制", "error");
  });
}

function escapeHtml(str) {
  if (!str) return "";
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * 账号备注、历史用户名等文本仍可能包含单引号/反斜杠。
 * 把任意字符串安全嵌入内联 onclick 的单引号 JS 字符串时，必须先做 JS 转义，
 * 再做 HTML 属性转义（escapeHtml），否则会截断属性或执行注入内容。
 */
function escapeJsString(str) {
  return String(str == null ? "" : str)
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
}

/**
 * 【2026-09-25 用户要求】把渲染用的 HTML 片段转成能放进 title 属性的纯文本。
 *
 * 为什么不能直接塞 HTML：title 属性不解析标签，`<b>` 会原样显示成字面量。
 * 为什么还要反转义：这些片段里的用户可见文本已经过 escapeHtml（&amp;/&lt;/&quot;），
 * 再去标签后必须先还原成原字符，否则 escapeHtml 会二次转义、悬停看到 `&amp;` 这类乱码。
 * 注意 `&amp;` 必须最后还原 —— 否则 `&amp;lt;` 会被错解成 `<`。
 */
function htmlToPlainTitle(html) {
  return String(html == null ? '' : html)
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

// ==========================================
// 配置备份与还原 (JSON 导入/导出)
// ==========================================
function openReleaseNotesModal() {
  if (!currentUser && !currentAuthToken) {
    showToast("请先登录账号后再查看版本更新介绍！", "warning");
    location.href = "/login";
    return;
  }
  openModal("release-notes-modal");
}

// 个人中心独立页面：登录身份 + 通知 / 密码 / 退出。
function renderPersonalCenterProfile() {
  const user = currentUser || {};
  const username = user.username || "当前用户";
  const isAdmin = user.role === "admin";
  const nameEl = document.getElementById("pc-username");
  const roleEl = document.getElementById("pc-role");
  const avatarEl = document.getElementById("pc-avatar");
  if (nameEl) nameEl.innerText = username;
  if (roleEl) roleEl.innerText = isAdmin ? "管理员" : "普通用户";
  if (avatarEl) avatarEl.innerText = username[0].toUpperCase();

  const badge = document.getElementById("pc-membership-badge");
  if (badge) {
    if (isAdmin) {
      badge.innerText = "SVIP · 管理员（永久）";
      badge.className = "membership-badge badge-active";
    } else if (user.membership) {
      const m = user.membership;
      if (!m.active) {
        badge.innerText = m.expired ? "会员已过期" : "未开通会员";
        badge.className = "membership-badge badge-expired";
      } else {
        badge.innerText = `${m.label} · ${m.permanent ? "永久有效" : `${formatBeijingDateTime(m.expiresAt)} 到期`}`;
        badge.className = "membership-badge badge-active";
      }
    } else {
      badge.className = "membership-badge hidden";
      badge.innerText = "";
    }
  }
}

function openBackupModal() {
  if (!currentAuthToken) {
    showToast("请先登录后再进行配置备份与还原", "error");
    location.href = "/login";
    return;
  }
  const fullName = document.getElementById("full-backup-file-name");
  const fullInput = document.getElementById("full-backup-file-input");
  if (fullName) fullName.innerText = "未选择文件";
  if (fullInput) fullInput.value = "";
  const fullSection = document.getElementById("admin-full-backup-section");
  if (fullSection) {
    const isAdmin = !!(currentUser && currentUser.role === "admin");
    fullSection.classList.toggle("hidden", !isAdmin);
  }
  openModal("backup-modal");
}

// 超级管理员完整数据备份（全部用户/账号/设置/设备文件；不含日志）
async function exportFullBackup() {
  if (!currentUser || currentUser.role !== "admin") {
    showToast("权限不足：仅超级管理员可导出完整备份", "error");
    return;
  }
  try {
    showToast("正在导出完整数据备份...", "info");
    const res = await authFetch("/api/admin/backup/export");
    if (!res.ok) {
      showToast(await describeApiFailure(res, "导出完整备份失败"), "error");
      if (res.status === 401) location.href = "/login";
      return;
    }
    const blob = await res.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `ctyun_full_backup_${new Date().toISOString().substring(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(url);
    showToast("🎉 完整数据备份已下载（不含日志）", "success");
  } catch (e) {
    showToast("导出完整备份失败: " + e.message, "error");
  }
}

function handleFullBackupSelected(input) {
  if (!input.files || input.files.length === 0) return;
  const file = input.files[0];
  const nameEl = document.getElementById("full-backup-file-name");
  if (nameEl) nameEl.innerText = file.name;

  const reader = new FileReader();
  reader.onload = async (e) => {
    try {
      const json = JSON.parse(e.target.result);
      if (json.format !== "ctyun-dashboard-full-backup"
          || !Array.isArray(json.users) || !Array.isArray(json.accounts)) {
        showToast("文件格式错误：不是本站导出的完整数据备份", "error");
        return;
      }
      const userCount = json.users.length;
      const accountCount = json.accounts.length;
      if (!confirm(`完整恢复将覆盖当前全部用户（${userCount}）、账号（${accountCount}）和系统设置，且不恢复日志。\n\n建议先导出当前完整备份。确定继续吗？`)) {
        return;
      }

      showToast("正在恢复完整数据...", "info");
      const res = await authFetch("/api/admin/backup/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(json)
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        showToast(`恢复完成：${data.users || 0} 个用户、${data.accounts || 0} 个账号`, "success");
        closeModal("backup-modal");
        await checkCurrentUser();
        await loadAccounts();
        loadStatus();
        if (data.requiresRelogin) location.href = "/login";
      } else {
        const detail = data && data.error ? String(data.error) : "";
        if (res.status === 401) {
          showToast("登录已失效，请重新登录后再操作", "error");
          location.href = "/login";
        } else {
          showToast(detail ? `恢复完整备份失败：${detail}` : `恢复完整备份失败（HTTP ${res.status}）`, "error");
        }
      }
    } catch (err) {
      showToast("JSON 解析失败: " + err.message, "error");
    }
  };
  reader.readAsText(file);
}

// ==========================================
// 多用户系统与管理员配额控制
// ==========================================
function openLogoutConfirm() {
  openModal("logout-confirm-modal");
}

function confirmLogout() {
  closeModal("logout-confirm-modal");
  logoutUser();
}

function logoutUser() {
  // 【2026-09-28】退出必须**显式吊销服务端会话**：免登录会话已落盘，
  // 只清浏览器存储的话，容器重启后旧 token 依然有效（等于"退不掉"）。
  const token = currentAuthToken || localStorage.getItem("ctyun_auth_token") || sessionStorage.getItem("ctyun_auth_token") || "";
  if (token) {
    fetch("/api/auth/logout", { method: "POST", headers: { "Authorization": "Bearer " + token } }).catch(() => {});
  }
  currentAuthToken = "";
  localStorage.removeItem("ctyun_auth_token");
  sessionStorage.removeItem("ctyun_auth_token");
  currentUser = null;
  if (eventSource) {
    try { eventSource.close(); } catch (e) {}
    eventSource = null;
  }
  allReceivedLogs = [];
  renderedLogLines.clear();
  const logBox = document.getElementById("log-content");
  if (logBox) logBox.innerHTML = '<div class="log-line"><span class="log-time">[系统]</span> 未登录状态，日志已隐藏</div>';
  // 清空管理员页面残留数据，避免退出后仍可从 DOM 中读到用户/配置信息。
  adminUsersCache = [];
  const usersTbody = document.getElementById("admin-users-tbody");
  if (usersTbody) usersTbody.innerHTML = "";
  settingsFormLoaded = false;
  showToast("已安全退出登录", "info");
  // 退出后停留在主页访客视图（点击「立即登录」时才进独立登录页）。
  checkCurrentUser().then(syncPageAfterAuth);
  loadAccounts();
}

// 管理员用户列表缓存：搜索框只做前端过滤，不重复请求后端。
let adminUsersCache = [];

// 兼容旧入口：统一跳转到独立页面 /users。
function openAdminUsersModal() {
  navigateToPage("users");
}

// 拉取管理员用户列表并渲染（进入 /users 页面时调用）
async function loadAdminUsers() {
  const tbody = document.getElementById("admin-users-tbody");
  const searchInput = document.getElementById("admin-users-search");
  if (searchInput) searchInput.value = "";
  const levelSelect = document.getElementById("admin-users-level-filter");
  if (levelSelect) levelSelect.value = "all";
  adminUsersCache = [];
  tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; padding:12px; color:var(--text-muted);">正在加载用户列表...</td></tr>`;
  const countEl = document.getElementById("admin-users-count");
  if (countEl) countEl.innerText = "";

  try {
    const res = await authFetch("/api/admin/users");
    if (!res.ok) {
      tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; color:var(--danger); padding:12px;">权限不足或获取用户列表失败</td></tr>`;
      return;
    }
    const users = await res.json();
    adminUsersCache = Array.isArray(users) ? users : [];
    renderAdminUsers();
  } catch (e) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; color:var(--danger); padding:12px;">加载异常: ${e.message}</td></tr>`;
  }
}

// 用户名搜索：不区分大小写，按包含关系匹配。
function adminUserMatchesKeyword(user, keyword) {
  if (!keyword) return true;
  return String(user && user.username || "").toLowerCase().includes(keyword);
}

// 会员等级筛选：只认「当前生效等级」，过期与未开通一律归入 none，
// 与后端 getMembershipView 的判定口径一致（管理员恒为 SVIP）。
function adminUserMatchesLevel(user, level) {
  if (!level || level === "all") return true;
  const m = (user && user.membership) || {};
  const effective = m.effectiveLevel || (user && user.role === "admin" ? "svip" : m.level) || "none";
  return effective === level;
}

function renderAdminUsers() {
  const tbody = document.getElementById("admin-users-tbody");
  if (!tbody) return;
  const input = document.getElementById("admin-users-search");
  const keyword = String(input && input.value || "").trim().toLowerCase();
  const levelSelect = document.getElementById("admin-users-level-filter");
  const levelFilter = String(levelSelect && levelSelect.value || "all");
  const users = adminUsersCache.filter(u =>
    adminUserMatchesKeyword(u, keyword) && adminUserMatchesLevel(u, levelFilter)
  );

  const countEl = document.getElementById("admin-users-count");
  if (countEl) {
    countEl.innerText = keyword || levelFilter !== "all"
      ? `匹配 ${users.length} / ${adminUsersCache.length} 个用户`
      : `共 ${adminUsersCache.length} 个用户`;
  }

  if (users.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; padding:12px; color:var(--text-muted);">未找到匹配的用户</td></tr>`;
    return;
  }

  tbody.innerHTML = "";
  users.forEach(u => {
    const tr = document.createElement("tr");
    const isAdmin = u.role === "admin";
    const m = u.membership || { level: 'none', active: false, permanent: true, daysLeft: null, expiresAt: null };
    const level = m.level || 'none';
    const statusText = isAdmin ? '永久有效' : membershipStatusText(m);
    const statusClass = (isAdmin || m.active) ? 'badge-online' : 'badge-offline';
    const expiryValue = level === 'none' ? '' : isoToBeijingInput(m.expiresAt);

    // 配额为 0 时直接留空，不显示任何占位文案。
    const platformCell = (addedCount, inputId, saveFn, value) => {
      const quotaValue = Number(value) > 0 ? value : '';
      return `
      <td class="admin-cell">
        <div class="admin-cell-stack">
          <span class="admin-added">已加 ${addedCount || 0} 台</span>
          <div class="admin-cell-row">
            <input type="number" class="form-control admin-quota-input" id="${inputId}" value="${quotaValue}" min="0">
            <button class="btn btn-sm btn-primary admin-compact-btn" onclick="${saveFn}('${u.id}')">保存</button>
          </div>
        </div>
      </td>`;
    };

    tr.innerHTML = `
      <td class="admin-cell admin-username">${escapeHtml(u.username)}</td>
      <td class="admin-cell admin-role">
        <span class="badge ${isAdmin ? 'badge-online' : 'badge-offline'}">${isAdmin ? '超级管理员' : '普通用户'}</span>
      </td>
      <td class="admin-cell">
        <select class="form-control admin-level-select" id="member-level-${u.id}" onchange="toggleMemberExpiryInput('${u.id}')" ${isAdmin ? 'disabled title="管理员永久 SVIP，不受会员限制"' : ''}>
          <option value="none"${level === 'none' ? ' selected' : ''}>无会员</option>
          <option value="vip"${level === 'vip' ? ' selected' : ''}>VIP</option>
          <option value="svip"${level === 'svip' ? ' selected' : ''}>SVIP</option>
        </select>
      </td>
      <td class="admin-cell">
        <div class="admin-cell-stack">
          <input type="datetime-local" class="form-control admin-expiry-input" id="member-expiry-${u.id}" value="${expiryValue}" ${level === 'none' || isAdmin ? 'disabled' : ''} title="按北京时间选择到期时间；留空表示永久">
          <div class="admin-cell-row">
            <button class="btn btn-sm btn-primary admin-compact-btn" onclick="saveUserMembership('${u.id}')" ${isAdmin ? 'disabled' : ''}>保存</button>
            <button class="btn btn-sm admin-compact-btn" onclick="extendUserMembership('${u.id}', 30)" ${isAdmin ? 'disabled' : ''}>+30天</button>
            <span class="badge ${statusClass}">${escapeHtml(statusText)}</span>
          </div>
        </div>
      </td>
      ${platformCell(u.accountsCount, `quota-input-${u.id}`, 'saveUserQuota', u.maxQuota)}
      ${platformCell(u.cloudphoneCount, `cloudphone-quota-input-${u.id}`, 'saveUserCloudphoneQuota', u.maxCloudphoneQuota)}
      ${platformCell(u.miguCount, `migu-quota-input-${u.id}`, 'saveUserMiguQuota', u.maxMiguQuota)}
      <td class="admin-cell">
        <div class="admin-actions">
          <button class="btn btn-sm admin-compact-btn" onclick="openAdminSetPwdModal('${escapeHtml(escapeJsString(u.id))}', '${escapeHtml(escapeJsString(u.username))}')">修改密码</button>
          ${!isAdmin ? `<button class="btn btn-sm btn-danger admin-compact-btn" onclick="deleteUserAccount('${escapeHtml(escapeJsString(u.id))}', '${escapeHtml(escapeJsString(u.username))}')">删除</button>` : ''}
        </div>
      </td>
    `;
    tbody.appendChild(tr);
  });
}

function filterAdminUsers() {
  renderAdminUsers();
}

function clearAdminUsersSearch() {
  const input = document.getElementById("admin-users-search");
  if (input) {
    input.value = "";
    input.focus();
  }
  // 「清空」同时复位会员筛选，避免用户名清空后列表仍被等级条件挡住。
  const levelSelect = document.getElementById("admin-users-level-filter");
  if (levelSelect) levelSelect.value = "all";
  renderAdminUsers();
}

async function saveUserQuota(userId) {
  const input = document.getElementById(`quota-input-${userId}`);
  const quota = parseInt(input.value) || 0;

  try {
    const res = await authFetch(`/api/admin/users/${userId}/quota`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ maxQuota: quota })
    });
    if (res.ok) {
      showToast(`已成功将该用户的云电脑添加配额设置为 ${quota} 台！`, "success");
      checkCurrentUser();
    } else {
      showToast(await describeApiFailure(res, "设置云电脑配额失败"), "error");
      if (res.status === 401) location.href = "/login";
    }
  } catch (e) {
    showToast("请求异常: " + e.message, "error");
  }
}

async function saveUserCloudphoneQuota(userId) {
  const input = document.getElementById(`cloudphone-quota-input-${userId}`);
  const quota = parseInt(input.value) || 0;

  try {
    const res = await authFetch(`/api/admin/users/${userId}/cloudphone-quota`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ maxCloudphoneQuota: quota })
    });
    if (res.ok) {
      showToast(`已成功将该用户的移动云手机添加配额设置为 ${quota} 台！`, "success");
      checkCurrentUser();
    } else {
      showToast(await describeApiFailure(res, "设置云手机配额失败"), "error");
      if (res.status === 401) location.href = "/login";
    }
  } catch (e) {
    showToast("请求异常: " + e.message, "error");
  }
}

async function saveUserMiguQuota(userId) {
  const input = document.getElementById(`migu-quota-input-${userId}`);
  const quota = parseInt(input.value) || 0;

  try {
    const res = await authFetch(`/api/admin/users/${userId}/migu-quota`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ maxMiguQuota: quota })
    });
    if (res.ok) {
      showToast(`已成功将该用户的咪咕云电脑添加配额设置为 ${quota} 台！`, "success");
      checkCurrentUser();
    } else {
      showToast(await describeApiFailure(res, "设置咪咕云电脑配额失败"), "error");
      if (res.status === 401) location.href = "/login";
    }
  } catch (e) {
    showToast("请求异常: " + e.message, "error");
  }
}

/** 等级切到「无会员」时禁用到期时间输入（无会员不需要到期日）。 */
function toggleMemberExpiryInput(userId) {
  const levelEl = document.getElementById(`member-level-${userId}`);
  const expiryEl = document.getElementById(`member-expiry-${userId}`);
  if (!levelEl || !expiryEl) return;
  const disabled = levelEl.value === 'none';
  expiryEl.disabled = disabled;
  if (disabled) expiryEl.value = '';
}

async function submitUserMembership(userId, payload, successText) {
  try {
    const res = await authFetch(`/api/admin/users/${userId}/membership`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      showToast(await describeApiFailure(res, "设置会员失败"), "error");
      if (res.status === 401) location.href = "/login";
      return false;
    }
    const data = await res.json().catch(() => ({}));
    showToast(successText, "success");
    // 局部刷新该用户行，避免整表重载导致输入焦点丢失。
    const cached = adminUsersCache.find(u => u.id === userId);
    if (cached && data.membership) cached.membership = data.membership;
    renderAdminUsers();
    return true;
  } catch (e) {
    showToast("请求异常: " + e.message, "error");
    return false;
  }
}

async function saveUserMembership(userId) {
  const levelEl = document.getElementById(`member-level-${userId}`);
  const expiryEl = document.getElementById(`member-expiry-${userId}`);
  if (!levelEl) return;
  const level = levelEl.value;
  let expiresAt = null;
  if (level !== 'none' && expiryEl && expiryEl.value) {
    expiresAt = beijingInputToIso(expiryEl.value);
    if (!expiresAt) {
      showToast("到期时间格式不正确，请重新选择", "error");
      return;
    }
  }
  const payload = level === 'none' ? { level } : { level, expiresAt };
  const expireText = level === 'none' ? '无会员' : (expiresAt ? `到期 ${formatBeijingDateTime(expiresAt)}` : '永久有效');
  await submitUserMembership(userId, payload, `已将用户会员设置为 ${level.toUpperCase()}（${expireText}）`);
}

async function extendUserMembership(userId, days = 30) {
  const levelEl = document.getElementById(`member-level-${userId}`);
  const level = levelEl ? levelEl.value : 'none';
  if (level === 'none') {
    showToast("请先选择 VIP 或 SVIP 等级，再点击续期", "error");
    return;
  }
  await submitUserMembership(userId, { level, extendDays: days }, `已为用户续期 ${days} 天`);
}

async function deleteUserAccount(userId, username) {
  if (!confirm(`确定要删除普通用户 [${username}] 吗？`)) return;

  try {
    const res = await authFetch(`/api/admin/users/${userId}`, { method: "DELETE" });
    if (res.ok) {
      showToast("用户已删除", "success");
      loadAdminUsers();
    } else {
      showToast("删除失败", "error");
    }
  } catch (e) {
    showToast("请求异常: " + e.message, "error");
  }
}

// 修改个人密码/修改管理员用户名
function loadSecuritySettings() {
  document.getElementById("new-user-pwd").value = "";
  document.getElementById("confirm-user-pwd").value = "";
  
  // 回显头像设置
  if (document.getElementById("custom-user-avatar")) {
    document.getElementById("custom-user-avatar").value = currentUser?.avatar || "";
  }
  updateAvatarPreview(currentUser?.avatar || (currentUser?.username || "A")[0].toUpperCase());

  const adminGroup = document.getElementById("admin-change-username-group");
  if (adminGroup) {
    const isAdmin = currentUser && currentUser.role === "admin";
    adminGroup.classList.toggle("hidden", !isAdmin);
    if (isAdmin) {
      document.getElementById("new-admin-username").value = currentUser.username || "admin";
    }
  }
}

function selectPresetAvatar(emoji) {
  const input = document.getElementById("custom-user-avatar");
  if (input) input.value = emoji;
  updateAvatarPreview(emoji);
}

function updateAvatarPreview(text) {
  const preview = document.getElementById("current-avatar-preview");
  if (!preview) return;
  const val = (text || '').trim();
  preview.innerText = val ? val.slice(0, 2) : ((currentUser?.username || "A")[0].toUpperCase());
}

async function submitChangeAvatar() {
  const customAvatar = document.getElementById("custom-user-avatar") ? document.getElementById("custom-user-avatar").value.trim() : "";
  if (!customAvatar) {
    showToast("请输入或选择一个头像内容", "error");
    return;
  }

  try {
    const res = await authFetch("/api/auth/change-avatar", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ avatar: customAvatar })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      if (currentUser) currentUser.avatar = customAvatar;
      const headerAvatar = document.getElementById("header-avatar");
      if (headerAvatar) headerAvatar.innerText = customAvatar.slice(0, 2);
      showToast("🎉 头像个性化设置已保存！", "success");
    } else {
      showToast(data.error || "头像设置失败", "error");
    }
  } catch (e) {
    showToast("请求网络异常: " + e.message, "error");
  }
}

async function submitChangeUsername() {
  const newName = document.getElementById("new-admin-username").value.trim();
  if (!newName) {
    showToast("用户名不能为空", "error");
    return;
  }

  try {
    const res = await authFetch("/api/auth/change-username", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ newUsername: newName })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      showToast(`管理员用户名已成功修改为: ${newName}！`, "success");
      await checkCurrentUser();
    } else {
      showToast(data.error || "修改失败", "error");
    }
  } catch (e) {
    showToast("请求异常: " + e.message, "error");
  }
}

async function submitChangePassword() {
  const p1 = document.getElementById("new-user-pwd").value.trim();
  const p2 = document.getElementById("confirm-user-pwd").value.trim();

  if (!p1 || p1.length < 5) {
    showToast("新密码长度不能少于5位", "error");
    return;
  }
  if (p1 !== p2) {
    showToast("两次输入的新密码不一致", "error");
    return;
  }

  try {
    const res = await authFetch("/api/auth/change-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ newPassword: p1 })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      showToast("密码修改成功，请牢记新密码！", "success");
      const pwd1 = document.getElementById("new-user-pwd");
      const pwd2 = document.getElementById("confirm-user-pwd");
      if (pwd1) pwd1.value = "";
      if (pwd2) pwd2.value = "";
    } else {
      showToast(data.error || "修改失败", "error");
    }
  } catch (e) {
    showToast("请求异常: " + e.message, "error");
  }
}

// 管理员修改其他用户密码
function openAdminSetPwdModal(userId, username) {
  document.getElementById("admin-edit-user-id").value = userId;
  document.getElementById("admin-edit-username").value = username;
  document.getElementById("admin-set-new-pwd").value = "";
  openModal("admin-user-pwd-modal");
}

async function submitAdminUserPassword() {
  const userId = document.getElementById("admin-edit-user-id").value;
  const newPassword = document.getElementById("admin-set-new-pwd").value.trim();

  if (!newPassword || newPassword.length < 5) {
    showToast("密码长度至少5位", "error");
    return;
  }

  try {
    const res = await authFetch(`/api/admin/users/${userId}/password`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ newPassword })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      showToast("指定用户密码已成功更新！", "success");
      closeModal("admin-user-pwd-modal");
    } else {
      showToast(data.error || "更新失败", "error");
    }
  } catch (e) {
    showToast("请求异常: " + e.message, "error");
  }
}

// 页面卸载时尽量关闭有头查看会话，避免占着账号显示；服务端租约仍会兜底回收。
window.addEventListener("pagehide", () => {
  for (const [accId, state] of cloudphoneHeadfulState.entries()) {
    if (!state.sessionId) continue;
    try {
      fetch(`/api/accounts/${accId}/cloudphone/headful/stop`, {
        method: "POST",
        keepalive: true,
        headers: {
          "Content-Type": "application/json",
          ...(currentAuthToken ? { Authorization: `Bearer ${currentAuthToken}` } : {})
        },
        body: JSON.stringify({ sessionId: state.sessionId, force: true, reason: "dashboard-unload" })
      }).catch(() => {});
    } catch (error) { /* 页面正在卸载，失败交给租约回收 */ }
  }
});

// 响应式窗口缩放防抖自动重新排版
let resizeGridTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(resizeGridTimer);
  resizeGridTimer = setTimeout(() => {
    if (currentUser) renderAccounts();
  }, 250);
});

