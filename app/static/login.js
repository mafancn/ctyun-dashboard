// 独立登录/注册页逻辑（2026-11-14）
// ─────────────────────────────────────────────────────────────────────────────
// 登录/注册从主控制台弹窗改为独立页面 /login：
//   ① 支持 ?mode=register 直接进入注册模式（注册引导按钮的跳转目标）；
//   ② 已有有效会话的访问直接跳回主页，不重复登录；
//   ③ 登录或注册成功后把会话 token 写入与主控制台相同的存储键
//      （ctyun_auth_token，remember 决定 localStorage / sessionStorage），然后跳回主页 /；
//   ④ 注册强制滑动拼图验证（/api/captcha/new，一次性消费），失败自动换新图。

let mode = new URLSearchParams(location.search).get("mode") === "register" ? "register" : "login";
let captchaId = "";
let sliderOffset = 0;
let sliderMaxOffset = 1;
let sliderWidth = 320;
let sliderDragging = false;
let sliderVerified = false;
let sliderVerifySeq = 0;
let submitting = false;

const REGISTER_CREDENTIAL_ALLOWED_RE = /^[A-Za-z0-9]+$/;

function validateRegisterCredential(value, label) {
  const text = typeof value === "string" ? value : "";
  if (!text) return `${label}不能为空`;
  if (!REGISTER_CREDENTIAL_ALLOWED_RE.test(text)) {
    return `${label}只能由大写字母、小写字母、数字组成，不允许中文、空格或特殊符号`;
  }
  // 大写与小写字母算同一类（字母）：必须同时包含字母和数字
  if (!/[A-Za-z]/.test(text)) return `${label}必须包含至少一个字母（大写或小写均可）`;
  if (!/[0-9]/.test(text)) return `${label}必须包含至少一个数字`;
  return "";
}

function tip(text) {
  const el = document.getElementById("form-tip");
  if (!el) return;
  el.innerText = text || "";
  el.classList.toggle("show", !!text);
}

function markFieldInvalid(el) {
  if (!el) return;
  el.classList.add("input-invalid");
  const shell = el.closest(".input-shell");
  if (shell) shell.classList.add("invalid");
  el.focus();
  el.scrollIntoView({ behavior: "smooth", block: "center" });
}

function showFieldError(el, message) {
  markFieldInvalid(el);
  tip(message);
}

// 手机端与首页共用同一套左侧抽屉导航行为。
function toggleMobileNav() {
  const open = document.body.classList.toggle("mobile-nav-open");
  const btn = document.getElementById("mobile-nav-toggle");
  if (btn) btn.setAttribute("aria-expanded", String(open));
}

function closeMobileNav() {
  document.body.classList.remove("mobile-nav-open");
  const btn = document.getElementById("mobile-nav-toggle");
  if (btn) btn.setAttribute("aria-expanded", "false");
}

// 与首页共用同一个折叠状态存储键，登录页侧栏保持一致的收起/展开行为。
function toggleSidebarCollapse() {
  const root = document.documentElement;
  const collapsed = root.classList.toggle("sidebar-collapsed");
  try { localStorage.setItem("sidebar-collapsed-v1", collapsed ? "1" : "0"); } catch (e) { /* 隐私模式忽略 */ }
}

function setMode(next) {
  mode = next;
  const isLogin = mode === "login";
  const loginTab = document.getElementById("btn-tab-login");
  const registerTab = document.getElementById("btn-tab-register");
  if (loginTab) {
    loginTab.classList.toggle("active", isLogin);
    loginTab.setAttribute("aria-selected", String(isLogin));
  }
  if (registerTab) {
    registerTab.classList.toggle("active", !isLogin);
    registerTab.setAttribute("aria-selected", String(!isLogin));
  }
  // 登录/注册切换时同步卡片主标题与副标题。
  const titleEl = document.getElementById("main-system-title");
  if (titleEl) titleEl.innerText = isLogin ? "登录控制台" : "创建新账号";
  const subtitleEl = document.getElementById("auth-subtitle");
  if (subtitleEl) subtitleEl.innerText = isLogin
    ? "使用您的 40086.CN 账号继续访问"
    : "注册 40086.CN 账号，开启独立云运维空间";
  const submitLabel = document.getElementById("submit-label");
  if (submitLabel) submitLabel.innerText = isLogin ? "进入控制台" : "创建账号并登录";
  const pwdHint = document.getElementById("pwd-hint");
  if (pwdHint) pwdHint.style.display = isLogin ? "none" : "block";
  const captchaRow = document.getElementById("captcha-row");
  if (captchaRow) captchaRow.style.display = isLogin ? "none" : "block";
  const pwd = document.getElementById("password");
  if (pwd) {
    pwd.setAttribute("autocomplete", isLogin ? "current-password" : "new-password");
    pwd.placeholder = isLogin ? "请输入登录密码" : "设置登录密码";
  }
  ["username", "password"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      el.classList.remove("input-invalid");
      const shell = el.closest(".input-shell");
      if (shell) shell.classList.remove("invalid");
    }
  });
  tip("");
  if (!isLogin) loadCaptcha();
}

// 已持有有效会话的访问直接回主页，避免重复登录。
(async function restoreCheck() {
  try {
    const token = localStorage.getItem("ctyun_auth_token") || sessionStorage.getItem("ctyun_auth_token") || "";
    if (!token) return;
    const res = await fetch("/api/auth/me", { headers: { "Authorization": "Bearer " + token } });
    if (!res.ok) return;
    const data = await res.json();
    if (data.isLoggedIn && data.user) location.replace("/");
  } catch (e) { /* 网络异常时留在登录页 */ }
})();

function setSliderStatus(text, success = false) {
  const el = document.getElementById("slider-status");
  if (!el) return;
  el.innerText = text || "";
  el.classList.toggle("show", !!text);
  el.classList.toggle("ok", !!success);
  el.style.setProperty("color", success ? "var(--success)" : "var(--danger)", "important");
}

function resetSliderPosition() {
  sliderOffset = 0;
  sliderVerified = false;
  sliderVerifySeq++;
  const wrap = document.getElementById("slider-captcha");
  const handle = document.getElementById("slider-handle");
  const fill = document.getElementById("slider-fill");
  const piece = document.getElementById("slider-piece");
  const tip = document.getElementById("slider-tip");
  if (wrap) wrap.classList.remove("verified");
  if (handle) {
    handle.style.left = "0px";
    handle.textContent = "→";
  }
  if (fill) fill.style.width = "0px";
  if (piece) piece.style.left = "0%";
  if (tip) tip.style.opacity = "1";
}

function setSliderLeft(leftPx) {
  const track = document.getElementById("slider-track");
  const handle = document.getElementById("slider-handle");
  const fill = document.getElementById("slider-fill");
  const piece = document.getElementById("slider-piece");
  const tip = document.getElementById("slider-tip");
  if (!track || !handle) return;
  const maxLeft = Math.max(1, track.clientWidth - handle.offsetWidth);
  const left = Math.max(0, Math.min(maxLeft, leftPx));
  if (sliderVerified) {
    sliderVerified = false;
    sliderVerifySeq++;
    const wrap = document.getElementById("slider-captcha");
    if (wrap) wrap.classList.remove("verified");
    if (handle) handle.textContent = "→";
    setSliderStatus("");
  }
  const ratio = left / maxLeft;
  sliderOffset = ratio * sliderMaxOffset;
  handle.style.left = `${left}px`;
  if (fill) fill.style.width = `${left + handle.offsetWidth / 2}px`;
  if (piece) piece.style.left = `${(sliderOffset / sliderWidth) * 100}%`;
  if (tip) tip.style.opacity = sliderOffset > 0 ? "0" : "1";
}

function updateSliderFromPointer(clientX) {
  const track = document.getElementById("slider-track");
  const handle = document.getElementById("slider-handle");
  if (!track || !handle) return;
  const rect = track.getBoundingClientRect();
  setSliderLeft(clientX - rect.left - handle.offsetWidth / 2);
}

function beginSliderDrag(event) {
  if (!captchaId) return;
  sliderDragging = true;
  event.preventDefault();
  updateSliderFromPointer(event.clientX);
}

async function verifyCurrentSlider() {
  if (!captchaId || sliderOffset <= 0 || sliderVerified) return sliderVerified;
  const id = captchaId;
  const offset = Math.round(sliderOffset);
  const seq = ++sliderVerifySeq;
  try {
    const res = await fetch("/api/captcha/slider/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ captchaId: id, captchaOffset: offset })
    });
    const data = await res.json().catch(() => ({}));
    if (seq !== sliderVerifySeq || id !== captchaId) return false;
    if (res.ok && data.success) {
      sliderVerified = true;
      const wrap = document.getElementById("slider-captcha");
      const handle = document.getElementById("slider-handle");
      if (wrap) wrap.classList.add("verified");
      if (handle) handle.textContent = "✓";
      setSliderStatus("✅ 验证成功，可以提交注册", true);
      return true;
    }
    sliderVerified = false;
    await loadCaptcha();
    setSliderStatus("❌ 拼图未对齐，已自动换一张，请重试", false);
    return false;
  } catch (e) {
    if (seq === sliderVerifySeq) setSliderStatus("验证请求失败，请重试", false);
    return false;
  }
}

async function loadCaptcha() {
  captchaId = "";
  sliderOffset = 0;
  const bg = document.getElementById("slider-bg");
  const piece = document.getElementById("slider-piece");
  if (!bg || !piece) return;
  bg.removeAttribute("src");
  piece.removeAttribute("src");
  resetSliderPosition();
  setSliderStatus("");
  try {
    const res = await fetch("/api/captcha/new", { headers: { "Accept": "application/json" } });
    const data = await res.json();
    if (res.ok && data.captchaId && data.type === "slider" && data.background && data.piece) {
      captchaId = data.captchaId;
      sliderWidth = Number(data.width) || 320;
      const pieceSize = Number(data.pieceSize) || 46;
      const stageHeight = Number(data.height) || 160;
      bg.src = data.background;
      piece.src = data.piece;
      piece.style.width = `${(pieceSize / sliderWidth) * 100}%`;
      piece.style.top = `${(Number(data.pieceY) || 0) / stageHeight * 100}%`;
      sliderMaxOffset = Math.max(1, sliderWidth - pieceSize);
      resetSliderPosition();
    } else {
      setSliderStatus("验证码加载失败，请点击「换一张」重试");
    }
  } catch (e) {
    setSliderStatus("验证码加载失败，请点击「换一张」重试");
  }
}

async function submitForm() {
  const usernameEl = document.getElementById("username");
  const passwordEl = document.getElementById("password");
  const remember = !!(document.getElementById("remember") && document.getElementById("remember").checked);
  // 注册时用户名/密码都不做 trim（空格本身就不合法），登录沿用 trim 行为。
  const username = mode === "register" ? usernameEl.value : usernameEl.value.trim();
  const password = mode === "register" ? passwordEl.value : passwordEl.value.trim();
  tip("");

  if (!username || !password) return tip("请输入用户名和密码");

  let captchaOffset;
  if (mode === "register") {
    const userError = validateRegisterCredential(username, "用户名");
    if (userError) return showFieldError(usernameEl, userError);
    const pwdError = validateRegisterCredential(password, "密码");
    if (pwdError) return showFieldError(passwordEl, pwdError);
    if (!captchaId) {
      loadCaptcha();
      return tip("验证码加载失败，请重新完成拼图");
    }
    if (sliderOffset <= 0) {
      loadCaptcha();
      return tip("请先拖动滑块完成拼图");
    }
    if (!sliderVerified) {
      const verified = await verifyCurrentSlider();
      if (!verified) return tip("请先完成滑动拼图验证");
    }
    captchaOffset = Math.round(sliderOffset);
  }

  if (submitting) return;
  submitting = true;
  const submitBtn = document.getElementById("btn-submit");
  const submitLabel = document.getElementById("submit-label");
  if (submitBtn) submitBtn.disabled = true;
  if (submitLabel) submitLabel.innerText = "处理中...";

  try {
    const res = await fetch(mode === "login" ? "/api/auth/login" : "/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username,
        password,
        remember,
        captchaId: mode === "register" ? captchaId : undefined,
        captchaOffset: mode === "register" ? captchaOffset : undefined
      })
    });
    const data = await res.json();

    if (res.ok && data.success) {
      // 与主控制台相同的存储键：主页加载时据此恢复会话。
      try {
        if (remember) {
          localStorage.setItem("ctyun_auth_token", data.token);
          sessionStorage.removeItem("ctyun_auth_token");
        } else {
          sessionStorage.setItem("ctyun_auth_token", data.token);
          localStorage.removeItem("ctyun_auth_token");
        }
      } catch (e) { /* 隐私模式等存储不可用时仅内存生效 */ }
      // 登录/注册成功 → 跳回主页
      location.replace("/");
      return;
    }

    const message = String(data.error || "操作失败");
    if (data.code === "USERNAME_EXISTS" || /已被注册|用户名已存在/.test(message)) {
      showFieldError(usernameEl, "该用户名已存在，请更换用户名；如果这是你的账号，请点击「用户登录」直接登录");
      return;
    }
    // 后端规则兜底：用户名/密码不合规时定位到对应输入框。
    if (mode === "register" && /用户名|密码/.test(message)) {
      markFieldInvalid(/密码/.test(message) ? passwordEl : usernameEl);
    }
    // 验证码被消费（错误/过期/超限）→ 必须换新图
    if (data.needNewCaptcha) loadCaptcha();
    tip(message);
  } catch (e) {
    tip("网络异常，请稍后重试");
  } finally {
    submitting = false;
    if (submitBtn) submitBtn.disabled = false;
    if (submitLabel) submitLabel.innerText = mode === "login" ? "进入控制台" : "创建账号并登录";
  }
}

// 滑动拼图交互：鼠标 / 触摸拖动，支持键盘左右键微调。
(function initSliderCaptcha() {
  ["username", "password"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("input", () => {
      el.classList.remove("input-invalid");
      const shell = el.closest(".input-shell");
      if (shell) shell.classList.remove("invalid");
    });
  });
  const track = document.getElementById("slider-track");
  const handle = document.getElementById("slider-handle");
  if (!track || !handle) return;
  track.addEventListener("pointerdown", beginSliderDrag);
  document.addEventListener("pointermove", (event) => {
    if (!sliderDragging) return;
    event.preventDefault();
    updateSliderFromPointer(event.clientX);
  }, { passive: false });
  const stopDrag = () => {
    const shouldVerify = sliderDragging && sliderOffset > 0;
    sliderDragging = false;
    if (shouldVerify) verifyCurrentSlider();
  };
  document.addEventListener("pointerup", stopDrag);
  document.addEventListener("pointercancel", stopDrag);
  handle.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const current = parseFloat(handle.style.left) || 0;
    setSliderLeft(current + (event.key === "ArrowRight" ? 8 : -8));
  });
})();

// 登录页 UI 接线：登录/注册切换、换一张、密码显示、主题与侧栏运行状态。
(function initLoginChrome() {
  const form = document.getElementById("auth-form");
  if (form) form.addEventListener("submit", (event) => {
    event.preventDefault();
    submitForm();
  });

  const loginTab = document.getElementById("btn-tab-login");
  const registerTab = document.getElementById("btn-tab-register");
  if (loginTab) loginTab.addEventListener("click", () => setMode("login"));
  if (registerTab) registerTab.addEventListener("click", () => setMode("register"));

  const refresh = document.getElementById("refresh-captcha");
  if (refresh) refresh.addEventListener("click", () => loadCaptcha());

  const eye = document.getElementById("eye-toggle");
  const pwd = document.getElementById("password");
  if (eye && pwd) {
    eye.addEventListener("click", () => {
      const show = pwd.type === "password";
      pwd.type = show ? "text" : "password";
      eye.setAttribute("aria-label", show ? "隐藏密码" : "显示密码");
      eye.setAttribute("title", show ? "隐藏密码" : "显示密码");
      eye.classList.toggle("revealed", show);
    });
  }

  function formatUptime(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const mins = Math.floor((total % 3600) / 60);
    if (days > 0) return `${days}天${hours}小时`;
    if (hours > 0) return `${hours}小时${mins}分`;
    if (mins > 0) return `${mins}分钟`;
    return `${total}秒`;
  }

  function setSidebarText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  function isPrivateIpText(ip) {
    const v = String(ip || "").trim();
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

  (async function loadSiteStats() {
    try {
      const res = await fetch("/api/site-stats", { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      const fmt = (n) => Number(n || 0).toLocaleString("zh-CN");
      setSidebarText("site-stat-active", fmt(data.todayActive));
      setSidebarText("site-stat-updates", fmt(data.todayUpdates));
      setSidebarText("site-stat-total", fmt(data.totalVisits));
      setSidebarText("site-stat-today", fmt(data.todayVisits));
      const setIpText = (value) => {
        const el = document.getElementById("site-stat-ip");
        if (!el) return;
        const ip = String(value || "—");
        el.textContent = ip;
        const row = el.closest(".side-stats-ip");
        if (row) row.classList.toggle("ipv6", ip.includes(":"));
      };
      setIpText(isPrivateIpText(data.ip) ? "—" : data.ip);
      resolveVisitorIp().then((ip) => { if (ip) setIpText(ip); });
    } catch (e) { /* 统计接口失败不影响登录 */ }
  })();

  (async function loadSidebarStatus() {
    const uptimeEl = document.getElementById("side-uptime");
    const statusEl = document.getElementById("side-run-state");
    const statusValue = statusEl ? statusEl.closest(".side-status-value") : null;
    if (!uptimeEl) return;
    try {
      const res = await fetch("/api/status", { cache: "no-store" });
      if (!res.ok) throw new Error("status unavailable");
      const data = await res.json();
      if (Number.isFinite(Number(data.uptimeSeconds))) {
        uptimeEl.textContent = formatUptime(data.uptimeSeconds);
        uptimeEl.title = "服务器累计运行时长，重启、更新后继续累加，不会清零";
      }
    } catch (e) {
      if (statusEl) statusEl.textContent = "状态未知";
      if (statusValue) statusValue.classList.add("offline");
    }
  })();

  window.addEventListener("storage", (event) => {
    if (event.key === "ui-theme-v4") {
      document.documentElement.setAttribute("data-theme", event.newValue === "dark" ? "dark" : "light");
    }
    if (event.key === "sidebar-collapsed-v1") {
      document.documentElement.classList.toggle("sidebar-collapsed", event.newValue === "1");
    }
  });
})();

setMode(mode);
