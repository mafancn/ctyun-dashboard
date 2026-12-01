import asyncio
import base64
import hashlib
import json
import os
import sys
import threading
import time
import uuid
from urllib.parse import parse_qs, urlparse


async def enter_fullscreen(page):
    """有头登录窗口进入全屏（隐藏标签栏/地址栏），noVNC 只显示页面内容。"""
    try:
        session = await page.context.new_cdp_session(page)
        info = await session.send("Browser.getWindowForTarget")
        await session.send("Browser.setWindowBounds", {
            "windowId": info["windowId"],
            "bounds": {"windowState": "fullscreen"},
        })
    except Exception:
        pass


TARGET_URL = "https://cloud.139.com/"
# 直达登录页路由（短信登录表单）。交互式登录不再先落云应用首页再让用户找「去登录」。
LOGIN_URL = "https://cloud.139.com/#/login"
# 面板内短信登录（与咪咕云电脑一致）：后台无头浏览器填写手机号/验证码，
# 不向用户弹出可见浏览器。选择器来自 cloud.139.com 当前登录表单。
LOGIN_FORM_SELECTOR = "#SendCodeLoginForm"
LOGIN_PHONE_SELECTOR = "#SendCodeLoginForm input.van-field__control"
LOGIN_CODE_SELECTOR = "#SendCodeLoginForm input[type='tel']"
LOGIN_SEND_CODE_SELECTOR = "#SendCodeLoginForm .van-field__button button"
LOGIN_SUBMIT_SELECTOR = "#SendCodeLoginForm .btn_code"
LOGIN_PROTOCOL_SELECTOR = "#SendCodeLoginForm .protocol_icon"
# 短信接口最长等待：滑块自动完成 + 平台下发短信。实测站点风控脚本会占用
# 页面主线程约 3 分钟，首次读取滑块 DOM 才返回；必须留足余量。
LOGIN_SEND_CODE_TIMEOUT_SEC = 360
# 单次滑块求解硬超时：超过后重置登录页，避免面板无限等待。
LOGIN_SLIDER_TIMEOUT_SEC = 300
IFRAME_HOST = "capp.139.com"
DEFAULT_SESSION_CHECK_SEC = 60 * 60
STARTUP_COMMAND_TIMEOUT_SEC = 60
REENTRY_CLICK_INTERVAL_SEC = 30
# 同时保活的云手机页面上限（含主控页）。每台会独立解码视频，按内存调整。
MAX_KEEPALIVE_PAGES = max(1, int(os.environ.get("CLOUDPHONE_MAX_PAGES", "10") or 10))
# rotate：单页面逐台轮换（默认，适合平台限制并发/内存有限）；
# multi ：每台一个后台页面同时保活。
KEEPALIVE_MODE = str(os.environ.get("CLOUDPHONE_KEEPALIVE_MODE", "auto")).strip().lower()
ROTATE_DWELL_SEC = max(30, int(os.environ.get("CLOUDPHONE_ROTATE_DWELL_SEC", "120") or 120))
# 独立模式定时主动重新进入（0 = 关闭，默认 600 秒 = 10 分钟）。
INDEPENDENT_REENTRY_SEC = max(0, int(os.environ.get("CLOUDPHONE_INDEPENDENT_REENTRY_SEC", "600") or 600))
# 独立单台重进后白屏：等待稳定后连续两次以白色为主，则退出侧车，
# 由 Node 走自动无头重连（保留已保存的登录态），不在白屏页上空转。
BLANK_CHECK_WAIT_SEC = max(3, int(os.environ.get("CLOUDPHONE_BLANK_CHECK_SEC", "15") or 15))
BLANK_CHECK_GAP_SEC = max(2, int(os.environ.get("CLOUDPHONE_BLANK_CHECK_GAP_SEC", "8") or 8))
try:
    BLANK_SCREEN_RATIO = min(1.0, max(0.5, float(
        os.environ.get("CLOUDPHONE_BLANK_SCREEN_RATIO", "0.85") or 0.85
    )))
except ValueError:
    BLANK_SCREEN_RATIO = 0.85
BLANK_RECONNECT_ENABLED = os.environ.get("CLOUDPHONE_BLANK_RECONNECT", "1") != "0"
# 巡检模式：进入实例后等待平台 WebSocket 的窗口；超过后调用 instancePrepareV2，
# 再等待到硬超时。巡检由 Node 的 CloudPhoneProbeCoordinator 驱动，Python 不做调度。
PROBE_WS_WAIT_SEC = max(5, int(os.environ.get("CLOUDPHONE_PROBE_WS_WAIT_SEC", "15") or 15))
PROBE_HARD_TIMEOUT_SEC = max(60, int(os.environ.get("CLOUDPHONE_PROBE_READY_TIMEOUT_SEC", "180") or 180))
PROBE_FORCE_POWER_ON = os.environ.get("CLOUDPHONE_PROBE_FORCE_POWER_ON", "0") == "1"
# 巡检失败后 Node 侧的重试间隔：H5 进不去就 60 秒后重来，直到真正进入云机内部。
PROBE_RETRY_AFTER_MS = max(10000, int(os.environ.get("CLOUDPHONE_PROBE_RETRY_AFTER_MS", "60000") or 60000))
# 巡检等待期间自动点掉平台弹窗 / 点「重试 / 进入云机」的间隔。
PROBE_UI_ACTION_INTERVAL_SEC = max(2.0, float(os.environ.get("CLOUDPHONE_PROBE_UI_ACTION_SEC", "5") or 5))
PROBE_LIST_PAGE_SIZE = max(30, int(os.environ.get("CLOUDPHONE_PROBE_LIST_PAGE_SIZE", "50") or 50))
PROBE_LIST_MAX_PHONES = max(1, int(os.environ.get("CLOUDPHONE_PROBE_MAX_PHONES", "200") or 200))
# 画面完全进入校验：WS 连上不等于云手机画面已经出来。必须连续两次看到
# 非白屏/非黑屏（或 video 已就绪）且页面没有“加载中/连接中”文案，才算重进成功。
SCREEN_VERIFY_TIMEOUT_SEC = max(10, int(os.environ.get("CLOUDPHONE_SCREEN_VERIFY_TIMEOUT_SEC", "60") or 60))
SCREEN_VERIFY_GAP_SEC = max(2, int(os.environ.get("CLOUDPHONE_SCREEN_VERIFY_GAP_SEC", "5") or 5))
SCREEN_VERIFY_INTERVAL_SEC = 2.0
# 确认进入云机内部后保持 H5 会话的时长：让平台完整登记一次真实进入，再关闭本次
# 巡检页面、进入下一台/下一轮。Node 侧 probe 超时会额外预留 30 秒覆盖这段时间。
PROBE_DWELL_SEC = max(5, int(os.environ.get("CLOUDPHONE_PROBE_DWELL_SEC", "10") or 10))
try:
    SCREEN_WHITE_RATIO = min(1.0, max(0.5, float(
        os.environ.get("CLOUDPHONE_SCREEN_WHITE_RATIO", "0.92") or 0.92
    )))
except ValueError:
    SCREEN_WHITE_RATIO = 0.92
try:
    SCREEN_BLACK_RATIO = min(1.0, max(0.5, float(
        os.environ.get("CLOUDPHONE_SCREEN_BLACK_RATIO", "0.97") or 0.97
    )))
except ValueError:
    SCREEN_BLACK_RATIO = 0.97
SCREEN_LOADING_MARKERS = (
    "加载中", "正在加载", "连接中", "正在连接", "请稍候", "正在进入", "进入中", "初始化", "启动中",
)

# 移动云 H5 公开客户端签名参数（与站点 app.js 内置值一致）。
PLATFORM_APP_ID = "3099801"
PLATFORM_APP_SECRET = "esdkabncgfsfkmlondn"
PLATFORM_CLIENT_ID = "X3qUAu6hA1yO6CegzcMSrQJknuZ7aEs1"
PLATFORM_CLIENT_KEY = "AqXZ3iQtf713yN70ydXRZkCkxdeGo3jo"

# 移动云 H5 在休眠/被挤下线时会自己弹出重连或“进入云机”入口。
# 选择器按 2025 版 H5 的 Vue 结构整理，命中失败只会静默跳过，不会影响 WS 保活。
REENTRY_TARGETS = (
    (".enter-intance", False),
    (".unlocked", False),
    (".van-dialog__confirm", True),
)
REENTRY_BLOCKERS = ("到期", "购买", "续费", "注销", "退出")

# 画面流媒体连接失败时，平台会弹出“温馨提示：连接异常，请检查网络后重试…”提示框。
# 这类弹窗通常只有「确定/知道了」：关闭它只解除遮罩，不会重建已断的 WebSocket，
# 所以关闭后还要观察数秒；仍无平台 WS 才主动重进云手机，避免把瞬时抖动升级成重进。
CONNECTION_ERROR_MARKERS = ("连接异常", "连接失败", "网络异常", "网络连接失败", "连接已断开")
CONNECTION_ERROR_BLOCKERS = ("到期", "续费", "购买", "注销", "退出")
CONNECTION_ERROR_DIALOG_SELECTORS = (
    ".van-dialog",
    ".newConfirmDialogBlue",
    ".van-popup",
    "[class*=confirmDialog]",
    "[class*=message-box]",
)
# Viewer 模式：H5 的 getAuthParams 有时会在 player 创建前先跑一次，被
# `player && player.open(params)` 静默跳过，页面就永远停在“云机正在加载”。
# 这里只在 player 状态仍是 new 时补调组件自己的 getAuthParams（**不调用
# checkStatus**，否则会把已 playing 的会话当成“其他渠道进入”踢掉）。
VIEWER_AUTH_WATCHDOG_JS = r"""
(function () {
  var tries = 0;
  var timer = setInterval(function () {
    tries += 1;
    var el = document.querySelector('#yun-instance');
    var vm = el && el.__vue__;
    var player = vm && vm.player;
    if (!player) {
      if (tries > 90) clearInterval(timer);
      return;
    }
    var state = '';
    try { state = player.getState ? player.getState() : ''; } catch (error) { state = ''; }
    if (state === 'playing' || state === 'closed') {
      clearInterval(timer);
      return;
    }
    if (state === 'new' && tries % 5 === 0 && typeof vm.getAuthParams === 'function') {
      try {
        vm.getAuthParams();
        console.log('CLOUDPHONE_VIEW_WATCHDOG_AUTH', tries);
      } catch (error) {
        console.log('CLOUDPHONE_VIEW_WATCHDOG_ERR', String((error && error.message) || error));
      }
    }
    if (tries > 180) clearInterval(timer);
  }, 1000);
})();
"""

def build_viewer_native_open_js(native_session):
    """用 Node 预取的 auth 会话直接 player.open，绕过 H5 getAuthParams 的时序竞态。"""
    if not isinstance(native_session, dict):
        return ""
    if not native_session.get("token") or not native_session.get("signaling_url") or not native_session.get("boxid"):
        return ""
    payload = json.dumps(native_session, ensure_ascii=True).replace("</", "<\\/")
    return r"""
(function () {
  var nativeSession = __NATIVE_SESSION__;
  var tried = false;
  var timer = setInterval(function () {
    var el = document.querySelector('#yun-instance');
    var vm = el && el.__vue__;
    var player = vm && vm.player;
    if (!player) return;
    var state = '';
    try { state = player.getState ? player.getState() : ''; } catch (error) { state = ''; }
    if (state === 'playing' || state === 'closed') {
      clearInterval(timer);
      return;
    }
    if (state !== 'new' || tried) return;
    tried = true;
    try {
      var userId = (vm.$store && vm.$store.state && vm.$store.state.userId) || '';
      if (player.disableBeforeunload) player.disableBeforeunload(true);
      player.open({
        boxid: nativeSession.boxid,
        token: nativeSession.token,
        roomsession: nativeSession.roomsession || null,
        signaling_url: nativeSession.signaling_url,
        uuid: userId,
        sessionid: nativeSession.token,
        platform: 'cloudphone',
        env: 'phone580',
        profile: vm.profile,
        muted: !!vm.isMute
      });
      console.log('CLOUDPHONE_NATIVE_OPEN');
    } catch (error) {
      console.log('CLOUDPHONE_NATIVE_OPEN_ERR', String((error && error.message) || error));
    }
  }, 800);
})();
""".replace("__NATIVE_SESSION__", payload)


# 平台的“温馨提示”弹窗只有右上角 X、「重试」和「联系客服」，没有「确定」。
# 先按关闭控件匹配（X 常是 van-icon-cross 或仅有 close/cross class），
# 再按文案兜底；绝不能点「联系客服」。
CONNECTION_ERROR_CLOSE_SELECTORS = (
    ".van-dialog__close",
    ".van-popup__close-icon",
    ".van-icon-cross",
    ".el-dialog__close",
    ".ant-modal-close",
    "[aria-label='Close']",
    "[aria-label='关闭']",
    "[class*=close-icon]",
    "[class*=cross]",
    "[class*=close]",
)
CONNECTION_ERROR_BUTTON_SELECTORS = (
    ".van-dialog__confirm",
    "button:has-text('重试')",
    "button:has-text('确定')",
    "button:has-text('确 定')",
    "button:has-text('关闭')",
    "button:has-text('知道了')",
    "button:has-text('我知道了')",
    "button:has-text('取消')",
    # 自定义弹窗不一定是 <button>，再按精确文案兜底一层。
    ":text-is('重试')",
    ":text-is('确定')",
    ":text-is('确 定')",
    ":text-is('关闭')",
    ":text-is('关 闭')",
    ":text-is('知道了')",
    ":text-is('我知道了')",
    ":text-is('取消')",
    "[class*=confirm]",
)
# WS 仍在但画面弹出“连接异常”时，优先点「重试」而不是关掉弹窗/取消。
CONNECTION_ERROR_RETRY_SELECTORS = (
    "button:has-text('重试')",
    ":text-is('重试')",
    ".van-dialog__confirm",
    "button:has-text('确定')",
    "button:has-text('确 定')",
    "button:has-text('知道了')",
    "button:has-text('我知道了')",
)
# 弹窗扫描间隔：连接异常期间每 10 秒看一次，弹窗出现后能尽快解除遮罩。
CONNECTION_ERROR_DIALOG_COOLDOWN_SEC = 10
# 关闭提示框后先等 5 秒，让平台自身有机会自动重连。
CONNECTION_ERROR_RECOVER_GRACE_SEC = 5
# 两次主动重进之间至少间隔 60 秒，避免重进风暴/反复顶号。
CONNECTION_ERROR_REENTRY_COOLDOWN_SEC = 60
# 连续重进仍失败就上报一次并重置预算继续自愈：点「重试」→ 关闭提示 → 重新进入。
# 【2026-11-19 用户要求】绝不自动重启云手机，只允许「重试 + 关闭提示 + 重进」。
CONNECTION_ERROR_MAX_REENTRY_ATTEMPTS = 3

# 远程登录（浏览器内输入）允许的按键白名单。只开放登录/表单场景需要的键，
# 绝不把任意字符串透传给 Playwright keyboard.press。
ALLOWED_KEYS = frozenset({
    "Enter", "Tab", "Escape", "Backspace", "Delete", "Space",
    "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown",
    "Home", "End", "PageUp", "PageDown",
})
# 一次性输入文本上限：手机号/验证码/验证问题远小于该值，避免被当作大字段的传输通道。
MAX_INPUT_TEXT_LEN = 500


def resolve_phone_route(url):
    """解析云手机页面路由，返回 (phoneId, 可恢复页面地址)。

    支持两种 C 端路由：
    - /instance?phoneId=...  直接进入某台云手机；
    - /singleCloudApp?...    云手机外壳页。iframeUrl 里的 i= 是一次性会话凭证，
                             绝不能当作 phoneId；外壳页地址本身结合 Cookie 可用于恢复。
    只接受 cloud.139.com，避免把任意 URL 当作可恢复会话地址写入本机配置。
    """
    if not isinstance(url, str):
        return "", ""
    parsed = urlparse(url)
    if parsed.hostname != "cloud.139.com" or not parsed.fragment.startswith("/"):
        return "", ""
    route, separator, query = parsed.fragment.partition("?")
    params = parse_qs(query)
    phone_id = params.get("phoneId", [""])[0]
    if route == "/instance":
        return phone_id, url if phone_id else ""
    if route == "/singleCloudApp":
        if not phone_id:
            iframe_url = params.get("iframeUrl", [""])[0]
            if iframe_url:
                iframe = urlparse(iframe_url)
                iframe_query = iframe.query or iframe.fragment.partition("?")[2]
                phone_id = parse_qs(iframe_query).get("phoneId", [""])[0]
        return phone_id, url
    return "", ""


def is_reentry_text(text):
    """判断一段页面文案是否是“重连/进入云机”入口，而不是到期/购买类弹窗。"""
    normalized = str(text or "")
    if not normalized:
        return False
    if any(blocker in normalized for blocker in REENTRY_BLOCKERS):
        return False
    return any(keyword in normalized for keyword in ("重连", "重新连接", "进入云机", "进入"))


async def try_click_reentry(page):
    """在 WebSocket 未建立时，尝试点击页面自身的重连/进入云机入口。

    只在调用方确认 WS 不活跃时执行；返回命中的选择器，未命中返回空串。
    """
    for frame in page.frames:
        for selector, check_container in REENTRY_TARGETS:
            try:
                locator = frame.locator(selector)
                count = await locator.count()
            except Exception:
                continue
            for index in range(min(count, 3)):
                item = locator.nth(index)
                try:
                    if not await item.is_visible():
                        continue
                    text = await item.inner_text(timeout=1000)
                except Exception:
                    continue
                if not is_reentry_text(text):
                    if not check_container:
                        continue
                    # 确认按钮本身通常只写“确认”，需要看所属弹窗的正文。
                    try:
                        text = await frame.locator(".van-dialog").first.inner_text(timeout=1000)
                    except Exception:
                        continue
                    if not is_reentry_text(text):
                        continue
                try:
                    await item.click(timeout=3000)
                    return selector
                except Exception:
                    continue
    return ""


def is_connection_error_text(text):
    """判断弹窗正文是否为平台“连接异常/网络异常”提示。

    只认明确的断开类文案，并排除到期/续费/注销等业务弹窗；
    不能见弹窗就点，否则可能替用户确认付费或退出登录。
    """
    # Vue 会把文案拆成多个节点并带全角空格/换行，先去掉所有空白再匹配。
    normalized = "".join(str(text or "").split())
    if not normalized:
        return False
    if any(blocker in normalized for blocker in CONNECTION_ERROR_BLOCKERS):
        return False
    return any(marker in normalized for marker in CONNECTION_ERROR_MARKERS)


async def try_dismiss_connection_error(page, prefer_retry=False):
    """关闭平台的“连接异常”提示框，返回命中的弹窗选择器。

    只负责解除遮罩（右上角 X / 重试 / 确定），不判断重连入口；重新进入由
    调用方在确认“关闭后仍无 WebSocket”后执行。未命中返回空串。
    prefer_retry=True 时先点「重试」，用于 WS 仍在但画面提示异常的 viewers。
    """
    for frame in page.frames:
        for dialog_selector in CONNECTION_ERROR_DIALOG_SELECTORS:
            try:
                dialogs = frame.locator(dialog_selector)
                count = await dialogs.count()
            except Exception:
                continue
            for index in range(min(count, 5)):
                dialog = dialogs.nth(index)
                try:
                    if not await dialog.is_visible():
                        continue
                    text = await dialog.inner_text(timeout=1000)
                except Exception:
                    continue
                if not is_connection_error_text(text):
                    continue
                # 0) WS 仍在的 viewer：优先点「重试」，让平台自己恢复画面。
                if prefer_retry:
                    for button_selector in CONNECTION_ERROR_RETRY_SELECTORS:
                        try:
                            button = dialog.locator(button_selector).first
                            if not await button.count() or not await button.is_visible(timeout=500):
                                continue
                            await button.click(timeout=2000)
                            return dialog_selector + ":retry"
                        except Exception:
                            continue
                # 1) 优先点右上角 X / 关闭图标。
                for button_selector in CONNECTION_ERROR_CLOSE_SELECTORS:
                    try:
                        button = dialog.locator(button_selector).first
                        if not await button.count() or not await button.is_visible(timeout=500):
                            continue
                        await button.click(timeout=2000)
                        return dialog_selector
                    except Exception:
                        continue
                # 2) 自定义弹窗的 X 可能没有可识别的 class/text（平台“温馨提示”
                #    就是这种），按弹窗右上角的固定位置补点一次。
                try:
                    box = await dialog.bounding_box()
                    if box and box.get("width", 0) > 40 and box.get("height", 0) > 40:
                        await page.mouse.click(
                            box["x"] + box["width"] - 24,
                            box["y"] + 24,
                        )
                        return dialog_selector + ":corner"
                except Exception:
                    pass
                # 3) 最后按「重试 / 确定 / 关闭 / 取消」等文案兜底。
                for button_selector in CONNECTION_ERROR_BUTTON_SELECTORS:
                    try:
                        button = dialog.locator(button_selector).first
                        if not await button.count() or not await button.is_visible(timeout=500):
                            continue
                        await button.click(timeout=2000)
                        return dialog_selector
                    except Exception:
                        continue
    return ""


async def screenshot_blank_ratios(page):
    """截图并返回 (近白占比, 近黑占比)；失败返回 (None, None)。

    独立重进后常见的异常画面不只白屏：页面加载完外壳后转成纯黑（只剩底部
    导航栏），白屏占比会掉到阈值以下。必须同时识别近黑画面，否则第二次复查
    会误判为“已恢复”，永远等不到无头重连。
    """
    try:
        from PIL import Image
    except Exception:
        return None, None
    try:
        data = await page.screenshot(type="jpeg", quality=60, timeout=5000)
        import io
        image = Image.open(io.BytesIO(data)).convert("RGB")
        image = image.resize((48, 48))
        pixels = list(image.getdata())
        if not pixels:
            return None, None
        total = len(pixels)
        white = sum(1 for r, g, b in pixels if r >= 235 and g >= 235 and b >= 235)
        black = sum(1 for r, g, b in pixels if r <= 20 and g <= 20 and b <= 20)
        return white / total, black / total
    except Exception:
        return None, None


async def reenter_phone_page(page, session_url):
    """关闭提示后真正重新进入当前云手机页面。

    云手机是 hash 路由 SPA：页面已经停在同一个 #/instance?phoneId=... 时，
    page.goto(同一地址) 往往只是一次同文档导航，不会重建页面/平台 WebSocket，
    表现就像“点了重进但提示框还在”。此时必须 reload 才能真正重新进入。
    """
    current_phone, _ = resolve_phone_route(page.url)
    target_phone, _ = resolve_phone_route(session_url)
    if current_phone and target_phone and current_phone == target_phone:
        await page.reload(wait_until="domcontentloaded", timeout=60000)
        return
    await page.goto(session_url, wait_until="domcontentloaded", timeout=60000)


async def try_open_login_form(page):
    """交互式登录：尽量让手机号 + 验证码表单直接可见。

    正常情况下启动地址已是 LOGIN_URL（#/login），表单会直接渲染；
    这里额外兜底两种情况：
      - 站点把 /login 重定向回首页：关掉广告弹窗后点击「去登录」；
      - 已登录用户点「重新登录」但仍停留在云手机页：页面没有「去登录」入口，
        此时不强行退出登录，保持原会话页面。
    返回 True 表示当前已能看到 #SendCodeLoginForm。
    """
    clicked_login_entry = False
    for _ in range(8):
        try:
            form = page.locator("#SendCodeLoginForm").first
            if await form.count() and await form.is_visible(timeout=500):
                return True
        except Exception:
            pass
        # 首页广告弹窗会拦截「去登录」点击，先尝试关闭。
        try:
            close = page.locator(".popup-ads [class*=close]").first
            if await close.count() and await close.is_visible(timeout=300):
                await close.click(timeout=1500)
        except Exception:
            pass
        if not clicked_login_entry:
            try:
                tag = page.locator(".user-tag").first
                if await tag.count() and await tag.is_visible(timeout=300):
                    text = (await tag.inner_text(timeout=1000)).strip()
                    # 只有明确显示「去登录/登录」才点击；已登录时显示昵称，绝不能点进个人页。
                    # 只点一次，避免弹层动画期间反复开合。
                    if "登录" in text:
                        await tag.click(timeout=2500)
                        clicked_login_entry = True
            except Exception:
                pass
        await page.wait_for_timeout(800)
    return False


async def ensure_sms_login_form(page):
    """确保当前页面停在手机号 + 短信验证码登录表单。

    面板内登录由后台无头浏览器完成：先尝试直接读取表单，若页面被重定向
    回首页（广告弹窗/旧会话），再走 try_open_login_form 的兜底点击。
    """
    try:
        form = page.locator(LOGIN_FORM_SELECTOR).first
        if await form.count() and await form.is_visible(timeout=500):
            return True
    except Exception:
        pass
    try:
        if "#/login" not in page.url:
            await page.goto(LOGIN_URL, wait_until="domcontentloaded", timeout=60000)
        return await try_open_login_form(page)
    except Exception:
        return False


async def _fill_login_input(locator, value):
    """清空并逐字输入，确保 Vue 的 input 事件被触发。"""
    await locator.click(timeout=3000)
    await locator.fill("")
    if value:
        await locator.type(str(value), delay=25)


async def _wait_sms_form_ready(page, timeout_sec=30.0):
    """等待短信表单真正可交互（输入框与获取验证码按钮都已渲染）。"""
    deadline = time.time() + max(5.0, timeout_sec)
    while time.time() < deadline:
        try:
            form = page.locator(LOGIN_FORM_SELECTOR).first
            if await form.count() and await form.is_visible(timeout=300):
                phone = page.locator(LOGIN_PHONE_SELECTOR).first
                button = page.locator(LOGIN_SEND_CODE_SELECTOR).first
                if (await phone.count() and await button.count()
                        and await phone.is_visible(timeout=300)
                        and await button.is_visible(timeout=300)):
                    return True
        except Exception:
            pass
        await asyncio.sleep(0.5)
    return False


async def _wait_button_enabled(locator, timeout_sec=8.0):
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        try:
            if not await locator.is_disabled():
                return True
        except Exception:
            pass
        await asyncio.sleep(0.2)
    return False


async def _visible_login_toast(page):
    """读取当前可见的站点提示（登录失败/短信发送失败通常以 toast 显示）。"""
    try:
        return str(await page.evaluate("""() => {
          const selectors = ['.van-toast__text', '.van-toast', '.van-notify__text', '.van-notify', '.van-dialog__message', '.toast'];
          const found = [];
          for (const selector of selectors) {
            for (const el of document.querySelectorAll(selector)) {
              const rect = el.getBoundingClientRect();
              const style = window.getComputedStyle(el);
              if (rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden') {
                const text = (el.innerText || '').trim();
                if (text) found.push(text);
              }
            }
          }
          return found.join(' | ').slice(0, 200);
        }""") or "").strip()
    except Exception:
        return ""


async def confirm_login_protocol_dialog(page):
    """关闭「请阅读并同意用户协议」的温馨提示弹窗。

    未勾选协议直接点「获取验证码」时，站点会弹出 van-dialog 要求确认；
    确认后才继续发送短信。点击页面上的协议图标通常已经视为同意，
    这里只作为兜底，避免站点改版后流程卡死。
    """
    try:
        return bool(await page.evaluate("""() => {
          const dialogs = [...document.querySelectorAll('.van-dialog')]
            .filter(d => { const r = d.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
          for (const dialog of dialogs) {
            const content = dialog.innerText || '';
            // 只处理协议/同意类弹窗，绝不能误点其他业务确认框。
            if (!content.includes('协议') && !content.includes('同意')) continue;
            for (const button of dialog.querySelectorAll('button')) {
              const text = (button.innerText || '').trim();
              // 站点实际使用「确定」；不同版本也见过「确认 / 同意」，一并兼容。
              if (text === '确定' || text === '确认' || text === '同意'
                  || text.includes('确认') || text.includes('确定')) {
                button.click();
                return true;
              }
            }
          }
          return false;
        }"""))
    except Exception:
        return False


async def ensure_login_protocol_checked(page, login_ui_state):
    """勾选登录页「我已阅读并同意用户协议」。

    站点没有文字复选框，只有一张图片；未勾选与已勾选的 img src 不同。
    记住首次看到的未勾选图片，之后通过 src 变化判断当前状态，页面重载也能自愈。
    """
    try:
        icon = page.locator(LOGIN_PROTOCOL_SELECTOR).first
        if not await icon.count():
            return True
        img = icon.locator("img").first
        src = ""
        if await img.count():
            src = await img.get_attribute("src") or ""
        unchecked = login_ui_state.get("protocolUncheckedSrc") or ""
        if not unchecked and src:
            login_ui_state["protocolUncheckedSrc"] = src
            unchecked = src
        if src and unchecked and src != unchecked:
            return True
        # 未勾选（或首次无法判断）：点击一次；首次点击可能只弹协议说明，
        # 因此最多尝试两次，并以图片 src 是否变化作为唯一成功依据。
        for _ in range(2):
            await icon.click(timeout=2500)
            await page.wait_for_timeout(400)
            if await img.count():
                next_src = await img.get_attribute("src") or ""
                if next_src and unchecked and next_src != unchecked:
                    return True
        return False
    except Exception:
        return False


async def request_login_sms_code(page, phone, emit_event, login_ui_state):
    """面板内「获取验证码」：填手机号 → 触发站点短信接口 → 自动完成滑块。"""
    phone = str(phone or "").strip()
    if not await ensure_sms_login_form(page):
        # 页面尚未渲染表单（重新登录时站点偶发加载很慢）：直接回到登录路由等它。
        try:
            await page.goto(LOGIN_URL, wait_until="domcontentloaded", timeout=60000)
        except Exception:
            pass
    if not await _wait_sms_form_ready(page, 30):
        return {"ok": False, "message": "云手机登录页加载超时，请稍后重新点击「获取验证码」"}

    phone_input = page.locator(LOGIN_PHONE_SELECTOR).first
    send_button = page.locator(LOGIN_SEND_CODE_SELECTOR).first
    enabled = False
    last_error = ""
    # 登录页的 Vue 表单可能比 DOM 慢；填一次等不到按钮就重载重填一次。
    for attempt in range(2):
        try:
            await _fill_login_input(phone_input, phone)
        except Exception as error:
            last_error = "填写手机号失败：" + str(error)[:120]
            break
        try:
            value = str(await phone_input.input_value() or "")
            digits = "".join(ch for ch in value if ch.isdigit())
            if digits and digits != phone:
                last_error = "页面未接受手机号（输入框值为 %s）" % value[:20]
        except Exception:
            pass
        enabled = await _wait_button_enabled(send_button, 20 if attempt == 0 else 10)
        if enabled:
            break
        if attempt == 0:
            try:
                await page.goto(LOGIN_URL, wait_until="domcontentloaded", timeout=30000)
            except Exception:
                pass
            await page.wait_for_timeout(800)

    if not enabled:
        toast = await _visible_login_toast(page)
        detail = ("：" + toast) if toast else ""
        if last_error:
            detail = "：" + last_error
        return {
            "ok": False,
            "message": "登录页尚未就绪或手机号未被接受" + detail
            + "，请稍后重新点击「获取验证码」",
        }
    # 先勾选用户协议：未勾选时站点会弹「温馨提示」拦下短信请求。
    await ensure_login_protocol_checked(page, login_ui_state)

    loop = asyncio.get_running_loop()
    send_state = {"result": None}

    def on_response(response):
        if "/user/login/sendCode" not in response.url:
            return

        async def capture():
            try:
                body = await response.json()
            except Exception:
                return
            header = body.get("header") or {}
            # 不能用 `or ""`：数值 0（站点部分版本的成功码）会被吞成空串，
            # 让下面的成功判定误判为失败。
            raw_status = header.get("status")
            send_state["result"] = {
                "status": "" if raw_status is None else str(raw_status),
                "message": str(header.get("errMsg") or ""),
                "at": time.time(),
            }

        loop.create_task(capture())

    page.on("response", on_response)
    try:
        await send_button.click(timeout=5000)
    except Exception as error:
        page.remove_listener("response", on_response)
        return {"ok": False, "message": "点击「获取验证码」失败：" + str(error)[:120]}

    deadline = time.time() + LOGIN_SEND_CODE_TIMEOUT_SEC
    slider_attempts = 0
    protocol_retry = False
    last_solve_at = 0.0
    try:
        while time.time() < deadline:
            if send_state.get("result"):
                break
            # 兜底：协议弹窗仍在时先确认，然后再点一次「获取验证码」。
            if not protocol_retry and await confirm_login_protocol_dialog(page):
                protocol_retry = True
                await page.wait_for_timeout(400)
                try:
                    await send_button.click(timeout=5000)
                except Exception:
                    pass
                continue
            # 站点在发送短信前弹出「安全验证」拼图：自动完成，用户无需操作。
            # 成功后留 2 秒静默期，避免弹窗收起动画期间对同一张图重复拖拽。
            if slider_attempts < 3 and time.time() - last_solve_at > 2:
                try:
                    from slider_solver import has_visible_slider, solve_slider
                    if await has_visible_slider(page):
                        slider_attempts += 1
                        emit_event(
                            "slider_event",
                            state="solving",
                            message="检测到安全验证滑块，正在自动完成（第 %d 次）" % slider_attempts,
                        )
                        # 硬超时：Playwright 的 page.evaluate 没有自带超时，
                        # 页面被杀软/风控脚本冻结时曾出现过无限等待（面板一直转圈）。
                        solve_task = asyncio.create_task(solve_slider(page, emit_event=emit_event))
                        solve_started_at = time.time()
                        done = set()
                        # 每 15 秒回一条进度（含当前 await 所在行），既让面板不显得卡死，
                        # 也便于线上定位 Playwright 调用到底停在哪一步。
                        while True:
                            elapsed = time.time() - solve_started_at
                            remaining = LOGIN_SLIDER_TIMEOUT_SEC - elapsed
                            if remaining <= 0 or solve_task.done():
                                break
                            done, _pending = await asyncio.wait(
                                {solve_task}, timeout=min(15, max(1, remaining))
                            )
                            if solve_task in done:
                                break
                            frames = []
                            try:
                                for frame in solve_task.get_stack():
                                    frames.append("%s:%s" % (
                                        os.path.basename(frame.f_code.co_filename),
                                        frame.f_lineno,
                                    ))
                            except Exception:
                                pass
                            emit_event(
                                "slider_event",
                                state="solving",
                                message="正在处理安全验证（已等待 %d 秒%s）" % (
                                    int(elapsed),
                                    "，卡在 " + ", ".join(frames[-3:]) if frames else "",
                                ),
                            )
                        last_solve_at = time.time()
                        if not solve_task.done():
                            frames = []
                            try:
                                for frame in solve_task.get_stack():
                                    frames.append("%s:%s" % (
                                        os.path.basename(frame.f_code.co_filename),
                                        frame.f_lineno,
                                    ))
                            except Exception:
                                pass
                            solve_task.cancel()
                            try:
                                await solve_task
                            except Exception:
                                pass
                            emit_event(
                                "slider_event",
                                state="failed",
                                message="自动滑块响应超时，正在重置登录页%s" % (
                                    "（卡在 " + ", ".join(frames[-3:]) + "）" if frames else ""
                                ),
                            )
                            # 页面已卡死：重新加载登录页，下一次「获取验证码」从干净状态开始。
                            try:
                                await page.goto(LOGIN_URL, wait_until="domcontentloaded", timeout=30000)
                            except Exception:
                                pass
                            login_ui_state["protocolUncheckedSrc"] = ""
                            return {
                                "ok": False,
                                "message": "安全验证滑块响应超时，登录页已重置，请重新点击「获取验证码」",
                            }
                        result = solve_task.result()
                        if not result.get("ok"):
                            emit_event(
                                "slider_event",
                                state="failed",
                                message="自动滑块未通过：%s" % (result.get("reason") or "未知原因"),
                            )
                except Exception as error:
                    emit_event("slider_event", state="error", message="自动滑块不可用：" + str(error)[:120])
                    slider_attempts = 3
            await asyncio.sleep(0.4)
    finally:
        try:
            page.remove_listener("response", on_response)
        except Exception:
            pass

    result = send_state.get("result")
    if not result:
        try:
            from slider_solver import has_visible_slider
            if await has_visible_slider(page):
                return {"ok": False, "message": "安全验证滑块未通过，请重新点击「获取验证码」"}
        except Exception:
            pass
        return {"ok": False, "message": "发送验证码超时，请稍后重试"}
    # 站点 sendCode 的成功码并不统一：老版本返回 "0000"，2026-11-01 实测
    # 某版本返回 status=0 且 errMsg="OK"（此前只认 "0000"，把已发出的验证码
    # 误报为“失败：OK”，用户被迫反复点击，登录态一直无法恢复）。
    status_value = str(result.get("status") or "").strip()
    message_value = str(result.get("message") or "").strip()
    status_ok = status_value.lower() in ("0000", "0", "200", "ok", "success")
    status_ok = status_ok or (not status_value and message_value.upper() == "OK")
    if not status_ok:
        return {
            "ok": False,
            "message": message_value or ("发送验证码失败（status=%s）" % status_value),
        }
    return {"ok": True, "message": "验证码已发送，请查收短信"}


async def submit_login_sms_code(page, phone, code, emit_event, login_ui_state):
    """面板内「登录」：填手机号与验证码 → 勾选协议 → 提交。"""
    if not await ensure_sms_login_form(page):
        return {"ok": False, "message": "未找到移动云短信登录表单，请稍后重试"}
    phone = str(phone or "").strip()
    code = str(code or "").strip()
    try:
        await _fill_login_input(page.locator(LOGIN_PHONE_SELECTOR).first, phone)
        await _fill_login_input(page.locator(LOGIN_CODE_SELECTOR).first, code)
    except Exception as error:
        return {"ok": False, "message": "填写登录信息失败：" + str(error)[:120]}

    protocol_checked = await ensure_login_protocol_checked(page, login_ui_state)
    if not protocol_checked:
        return {"ok": False, "message": "无法勾选用户协议，请稍后重试"}

    submit_button = page.locator(LOGIN_SUBMIT_SELECTOR).first
    if not await _wait_button_enabled(submit_button):
        return {"ok": False, "message": "登录按钮不可用，请检查手机号与验证码"}
    try:
        await submit_button.click(timeout=5000)
        # 若站点仍要求确认协议（未勾选/换版本），确认后重新提交一次。
        await page.wait_for_timeout(500)
        if await confirm_login_protocol_dialog(page):
            await page.wait_for_timeout(400)
            await submit_button.click(timeout=5000)
    except Exception as error:
        return {"ok": False, "message": "提交登录失败：" + str(error)[:120]}

    # 登录成功最终由主循环（nToken / 云手机路由）确认；这里只做快速反馈。
    # 3 秒足够捕获“验证码错误”等 toast；成功后的自动进入由主循环立即推进，
    # 不再让 HTTP 请求等满 10 秒。
    deadline = time.time() + 3
    failure_markers = (
        "失败", "错误", "无效", "过期", "不正确", "请输入", "验证码有误",
        "未注册", "频繁", "锁定", "限制", "异常",
    )
    while time.time() < deadline:
        try:
            token = await page.evaluate("() => localStorage.getItem('nToken') || ''")
        except Exception:
            token = ""
        if token:
            return {"ok": True, "loggedIn": True, "message": "登录成功，正在进入云手机"}
        toast = await _visible_login_toast(page)
        if toast and any(marker in toast for marker in failure_markers):
            return {"ok": False, "message": toast}
        await asyncio.sleep(0.5)
    return {"ok": True, "loggedIn": False, "message": "已提交验证码，正在等待登录结果"}


def is_platform_host(host):
    """是否为移动云 C 端域名（含所有 *.139.com 子域）。"""
    return bool(host) and (host == "139.com" or host.endswith(".139.com"))


def describe_url_origin(url):
    try:
        parsed = urlparse(url)
        if parsed.scheme and parsed.hostname:
            return parsed.scheme + "://" + parsed.hostname
    except Exception:
        pass
    return ""


def describe_page_route(url):
    """只保留 scheme/host/path 和 hash 路由，丢弃查询串，避免把会话凭证写进日志。"""
    try:
        parsed = urlparse(url)
        route = parsed.fragment.partition("?")[0]
        base = parsed.scheme + "://" + parsed.netloc + parsed.path
        return base + ("#" + route if route else "")
    except Exception:
        return ""


def classify_phone_status(text):
    normalized = str(text or "").lower()
    offline_markers = ("离线", "已关机", "已停止", "休眠", "已关闭", "offline", "shutdown", "stopped")
    running_markers = ("运行中", "在线", "已启动", "运行正常", "running", "online")
    if any(marker in normalized for marker in offline_markers):
        return "offline"
    if any(marker in normalized for marker in running_markers):
        return "running"
    return "unknown"


def emit_event(event, **details):
    payload = {"event": event, **details}
    try:
        print(json.dumps(payload, ensure_ascii=True), flush=True)
    except (BrokenPipeError, OSError):
        # 父进程（dashboard）已退出：放弃本次事件。stdin EOF 会负责让保活循环停下。
        pass


def emit(state, message, **details):
    emit_event("status", state=state, message=message, **details)


def resolve_power_target(url):
    phone_id, _ = resolve_phone_route(url)
    platform_type = "1"
    try:
        parsed = urlparse(url)
        params = parse_qs(parsed.fragment.partition("?")[2])
        platform_type = params.get("platformType", ["1"])[0] or "1"
    except Exception:
        pass
    return phone_id, platform_type


async def call_platform_api(page, path, payload):
    """在已登录页面上下文中调用移动云 H5 官方接口（带站点同款 MD5 签名）。"""
    token = await page.evaluate("() => localStorage.getItem('nToken') || ''")
    if not token:
        return {"ok": False, "message": "页面未登录（nToken 为空），请先完成登录"}
    device_id = await page.evaluate(
        """async () => {
            try { return (await window.shumei_fp_promise) || localStorage.getItem('smidV2') || ''; }
            catch (e) { return localStorage.getItem('smidV2') || ''; }
        }"""
    )
    request_id = str(int(time.time() * 1000)) + uuid.uuid4().hex[:8]
    timestamp = int(time.time() * 1000)
    sign = hashlib.md5(
        (request_id + PLATFORM_APP_ID + token + PLATFORM_APP_SECRET + str(timestamp)).encode("utf-8")
    ).hexdigest()
    headers = {
        "Content-Type": "application/json",
        "requestId": request_id,
        "appId": PLATFORM_APP_ID,
        "sign": sign,
        "token": token,
        "timestamp": str(timestamp),
        "x-kpcc-clientid": PLATFORM_CLIENT_ID,
        "x-kpcc-clientkey": PLATFORM_CLIENT_KEY,
        "platform": "h5",
        "deviceId": device_id,
        "x-channelSrc": "10001",
    }
    result = await page.evaluate(
        """async ({ url, headers, payload }) => {
            try {
                const response = await fetch(url, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(payload)
                });
                let data = null;
                try { data = await response.json(); } catch (e) { data = null; }
                return { httpStatus: response.status, data };
            } catch (error) {
                return { httpStatus: 0, error: String(error && error.message ? error.message : error) };
            }
        }""",
        {"url": path, "headers": headers, "payload": payload},
    )
    if result.get("error"):
        return {"ok": False, "message": "请求失败：" + result["error"]}
    data = result.get("data") or {}
    header = data.get("header") or {}
    status = str(header.get("status", ""))
    message = header.get("errMsg") or header.get("message") or ""
    if result.get("httpStatus") != 200:
        return {"ok": False, "status": status, "message": message or ("HTTP " + str(result.get("httpStatus")))}
    return {"ok": status == "200", "status": status, "message": message, "data": data.get("data")}


def build_instance_url(phone_id, platform_type="1", lock_status=0):
    """构造平台实例深链；只用于导航，不写入账号配置。

    lockStatus 必须使用平台 bookRecord 返回的真实值：锁定机（1）走密码 /
    authId 流程，未锁定机（0）直接进入；一律写 0 会让锁定机进入失败。
    """
    lock = str(lock_status) if str(lock_status) in ("0", "1") else "0"
    return (
        "https://cloud.139.com/#/instance?phoneId="
        + str(phone_id)
        + "&lockStatus="
        + lock
        + "&platformType="
        + str(platform_type or "1")
    )


async def list_all_phones(page):
    """分页拉取账号名下全部云手机。

    平台对 pageSize 的处理并不稳定（实测 50 台账号在 pageSize=30 时返回 50 台，
    但接口也可能按页返回）。这里按页循环并去重，避免 50 台账号只巡检前 30 台。
    """
    phones = []
    seen = set()
    page_num = 1
    last_result = {"ok": True, "message": ""}
    while page_num <= 20:
        result = await call_platform_api(
            page,
            "/uniphone/device/bookRecord",
            {"pageNum": page_num, "pageSize": PROBE_LIST_PAGE_SIZE},
        )
        if not result.get("ok"):
            # 失败时保留已拿到的数据由调用方决定；绝不能在 Node 侧清空已知列表。
            return {
                "ok": False,
                "message": result.get("message") or "",
                "phones": phones,
                "total": None,
            }
        last_result = result
        data = result.get("data")
        chunk = data.get("phoneInstanceList") if isinstance(data, dict) else None
        if not isinstance(chunk, list) or not chunk:
            break
        before_count = len(phones)
        for item in chunk:
            if not isinstance(item, dict):
                continue
            pid = str(item.get("phoneId") or "").strip()
            if not pid or pid in seen:
                continue
            seen.add(pid)
            phones.append(item)
        total = None
        if isinstance(data, dict):
            for key in ("total", "totalCount", "totalNum"):
                if data.get(key) is not None:
                    try:
                        total = int(data.get(key))
                    except (TypeError, ValueError):
                        total = None
                    break
        if total is not None and len(phones) >= total:
            break
        # 接口忽略 pageNum 时会重复返回同一页；没有新增手机就停止，避免无意义翻页。
        if len(phones) == before_count:
            break
        if len(chunk) < PROBE_LIST_PAGE_SIZE and total is None:
            break
        if len(phones) >= PROBE_LIST_MAX_PHONES:
            break
        page_num += 1
    return {
        "ok": True,
        "message": last_result.get("message") or "",
        "phones": phones,
        "total": None,
    }


async def platform_power_action(page, action, phone_id, platform_type="1"):
    """执行移动云电源动作；只返回平台受理结果，不等待实例启动完成。"""
    if action == "precheck":
        # 站点 shutdownPreCheck 使用 cloudId 字段（关机/重启才用 phoneId）。
        path = "/uniphone/device/shutdownPreCheck"
        payload = {"cloudId": phone_id}
    elif action == "power_off":
        path = "/uniphone/device/shutdown"
        payload = {"phoneId": phone_id, "platformType": platform_type}
    elif action == "reboot":
        path = "/uniphone/device/reboot"
        payload = {"phoneId": phone_id, "platformType": platform_type}
    elif action == "power_on":
        path = "/uniphone/device/instancePrepareV2"
        payload = {"instanceId": phone_id, "platformType": platform_type}
    else:
        return {"ok": False, "message": "未知电源操作", "status": ""}
    return await call_platform_api(page, path, payload)


# 登录成功后站点首页常见的广告弹窗关闭按钮。
# 只点 .popup-ads 内部，避免误关登录协议/滑块等业务弹窗。
POPUP_CLOSE_SELECTORS = (
    ".popup-ads [class*=close]",
    ".popup-ads .van-popup__close-icon",
)


async def try_close_popup_ads(page):
    """关闭登录后云手机首页的广告弹窗，返回实际命中的选择器列表。"""
    closed = []
    for selector in POPUP_CLOSE_SELECTORS:
        try:
            items = page.locator(selector)
            count = await items.count()
        except Exception:
            continue
        for index in range(min(count, 3)):
            try:
                item = items.nth(index)
                if await item.is_visible():
                    await item.click(timeout=1500)
                    closed.append(selector)
                    await page.wait_for_timeout(250)
            except Exception:
                continue
    return closed


async def try_enter_first_phone(page):
    """登录成功后自动进入账号下第一台云手机。

    返回 status：
        not_logged_in  —— 登录表单仍可见 / nToken 为空，稍后重试；
        already_entered—— 当前已在实例路由，无需处理；
        no_phones      —— 已登录但名下没有云手机；
        error          —— 调接口或跳转失败；
        entered        —— 已跳转到 #/instance?phoneId=...。
    """
    try:
        if await page.locator("#SendCodeLoginForm").first.is_visible():
            return {"status": "not_logged_in"}
    except Exception:
        pass
    try:
        token = await page.evaluate("() => localStorage.getItem('nToken') || ''")
    except Exception:
        # 页面正在跳转/重载时 evaluate 会失败，视为“还没准备好”，下一轮再试。
        return {"status": "not_logged_in"}
    if not token:
        return {"status": "not_logged_in"}
    current_phone, _ = resolve_phone_route(page.url)
    if current_phone:
        return {"status": "already_entered", "phoneId": current_phone}

    try:
        result = await call_platform_api(
            page,
            "/uniphone/device/bookRecord",
            {"pageNum": 1, "pageSize": 30},
        )
    except Exception as error:
        return {"status": "error", "message": "调用云手机列表失败: " + str(error)[:160]}
    if not result.get("ok"):
        return {"status": "error", "message": result.get("message") or "获取云手机列表失败"}
    data = result.get("data")
    phones = data.get("phoneInstanceList") if isinstance(data, dict) else None
    phones = phones or []
    if not phones:
        return {"status": "no_phones"}

    # 优先选状态正常的设备，其次退回列表第一台。
    phone = next(
        (item for item in phones if str(item.get("validStatus") or "").upper() == "NORMAL"),
        phones[0],
    )
    phone_id = str(phone.get("phoneId") or "").strip()
    platform_type = str(phone.get("platformType") or "1").strip() or "1"
    lock_status = phone.get("lockStatus", 0)
    if not phone_id:
        return {"status": "error", "message": "云手机列表缺少 phoneId"}
    target_url = build_instance_url(phone_id, platform_type, lock_status)
    try:
        await page.goto(target_url, wait_until="domcontentloaded", timeout=60000)
    except Exception as error:
        return {"status": "error", "message": "进入云手机页面失败: " + str(error)[:160]}
    return {
        "status": "entered",
        "phoneId": phone_id,
        "platformType": platform_type,
        "url": target_url,
        "phoneName": str(phone.get("phoneName") or ""),
        "phones": len(phones),
    }


def is_instance_url_for(url, phone_id):
    try:
        parsed = urlparse(url)
        if parsed.hostname != "cloud.139.com":
            return False
        params = parse_qs(parsed.fragment.partition("?")[2])
        return params.get("phoneId", [""])[0] == str(phone_id)
    except Exception:
        return False


def attach_phone_page(bg_page, phone_id, activity):
    """为后台保活页面挂上 WebSocket 活动监听。"""
    def on_ws(socket):
        try:
            host = urlparse(socket.url).hostname
        except Exception:
            return
        if not is_platform_host(host):
            return
        activity["sockets"].add(socket)
        activity["last_activity"] = time.time()

        def mark(_payload=None):
            activity["last_activity"] = time.time()

        socket.on("framesent", mark)
        socket.on("framereceived", mark)
        socket.on("close", lambda *_: activity["sockets"].discard(socket))

    bg_page.on("websocket", on_ws)


async def ensure_phone_pages(context, phones, primary_phone_id, phone_pages, phone_activity, instance_urls, pages_lock):
    """为非主控云手机创建后台保活页面（同一浏览器上下文，共享登录态）。"""
    if KEEPALIVE_MODE != "multi":
        # auto/rotate/independent 都只用主控页面，禁止创建后台页面。
        return
    if not context or pages_lock is None:
        return
    async with pages_lock:
        for phone in phones:
            pid = str(phone.get("phoneId") or "").strip()
            if not pid or pid == str(primary_phone_id or "") or pid in phone_pages:
                continue
            if len(phone_pages) + 1 >= MAX_KEEPALIVE_PAGES:
                break
            platform_type = str(phone.get("platformType") or "1")
            target_url = build_instance_url(pid, platform_type, phone.get("lockStatus", 0))
            instance_urls[pid] = target_url
            activity = {"sockets": set(), "last_activity": time.time()}
            phone_activity[pid] = activity
            try:
                bg_page = await context.new_page()
                try:
                    # 后台机使用手机竖屏小视口，显著降低视频解码/渲染内存。
                    await bg_page.set_viewport_size({"width": 360, "height": 640})
                except Exception:
                    pass
                attach_phone_page(bg_page, pid, activity)
                phone_pages[pid] = bg_page
                await bg_page.goto(target_url, wait_until="domcontentloaded", timeout=60000)
                emit_event("phone_page_started", phoneId=pid)
            except Exception as error:
                phone_pages.pop(pid, None)
                phone_activity.pop(pid, None)
                emit_event("error", message="创建云手机后台保活页面失败: " + str(error)[:160])


async def maintain_background_pages(stop_event, phone_pages, phone_activity, instance_urls):
    """后台页面守护：掉回登录页/列表页或长时间无帧时重新进入实例。"""
    while not stop_event.is_set():
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=30)
            break
        except asyncio.TimeoutError:
            pass
        now = time.time()
        for pid, bg_page in list(phone_pages.items()):
            try:
                if bg_page.is_closed():
                    phone_pages.pop(pid, None)
                    phone_activity.pop(pid, None)
                    emit_event("phone_page_closed", phoneId=pid)
                    continue
                expected = instance_urls.get(pid)
                if not expected:
                    continue
                activity = phone_activity.setdefault(pid, {"sockets": set(), "last_activity": 0.0})
                last_activity = activity.get("last_activity", 0.0)
                has_socket = bool(activity.get("sockets"))
                needs_reenter = not is_instance_url_for(bg_page.url, pid)
                # 连接仍在但画面静态时不会有数据帧，不能因此反复刷新页面。
                needs_refresh = (not has_socket) and last_activity and now - last_activity > 10 * 60
                if needs_reenter or needs_refresh:
                    await bg_page.goto(expected, wait_until="domcontentloaded", timeout=60000)
                    activity["last_activity"] = time.time()
            except Exception as error:
                emit_event("error", message="后台云手机保活页面恢复失败: " + str(error)[:160])


async def handle_command(page, command, session_url="", **page_registry):
    """处理 Node 侧发来的实时画面/操作/电源指令。"""
    name = command.get("command")
    request_id = command.get("requestId")
    # 记录用户最近一次主动操作：自动滑块巡检在此期间让路，避免和手动拖拽/输入抢焦点。
    interaction_state = page_registry.get("interaction_state")
    if interaction_state is not None and name in ("click", "tap", "swipe", "type", "key"):
        interaction_state["last_input"] = time.time()
    # 注意：不能用 `or {}`。空字典是有效值，`or {}` 会新建临时字典，
    # 导致后台页面被写进临时对象，主循环永远看不到它们（查看回退 + 重复建页）。
    phone_pages_registry = page_registry.get("phone_pages", {})
    primary_phone_id = str(page_registry.get("primary_phone_id") or "").strip()
    requested_phone_id = str(command.get("phoneId") or "").strip()
    target_missing = bool(
        requested_phone_id
        and requested_phone_id != primary_phone_id
        and requested_phone_id not in phone_pages_registry
    )
    if target_missing:
        # 绝不静默回退到主控画面，否则用户会误以为所有云手机都是同一台。
        message = "该云手机尚未建立独立保活页面（可能超过同时保活上限或仍在创建）；请提高 CLOUDPHONE_MAX_PAGES 或稍后重试"
        if name == "screenshot":
            emit_event("screenshot_result", requestId=request_id, error=message)
        elif name in ("click", "tap", "swipe", "type", "key"):
            emit_event("input_result", requestId=request_id, ok=False, error=message)
        return
    target_page = phone_pages_registry.get(requested_phone_id, page) if requested_phone_id else page
    if name == "screenshot":
        try:
            data = await target_page.screenshot(type="jpeg", quality=60, full_page=False, timeout=5000)
            viewport = target_page.viewport_size or {"width": 1280, "height": 800}
            emit_event(
                "screenshot_result",
                requestId=request_id,
                data=base64.b64encode(data).decode("ascii"),
                width=viewport.get("width", 1280),
                height=viewport.get("height", 800),
            )
        except Exception as error:
            emit_event("screenshot_result", requestId=request_id, error=str(error)[:200])
        return
    if name in ("click", "tap"):
        try:
            x = float(command.get("x", 0))
            y = float(command.get("y", 0))
            await target_page.mouse.click(x, y)
            emit_event("input_result", requestId=request_id, ok=True)
        except Exception as error:
            emit_event("input_result", requestId=request_id, ok=False, error=str(error)[:200])
        return
    if name == "swipe":
        try:
            x1 = float(command.get("x1", 0))
            y1 = float(command.get("y1", 0))
            x2 = float(command.get("x2", 0))
            y2 = float(command.get("y2", 0))
            duration_ms = max(60, min(1500, int(float(command.get("durationMs", 300) or 300))))
            steps = 12
            await target_page.mouse.move(x1, y1)
            await target_page.mouse.down()
            for index in range(1, steps + 1):
                ratio = index / steps
                await target_page.mouse.move(
                    x1 + (x2 - x1) * ratio,
                    y1 + (y2 - y1) * ratio,
                )
                await asyncio.sleep((duration_ms / 1000.0) / steps)
            await target_page.mouse.up()
            emit_event("input_result", requestId=request_id, ok=True)
        except Exception as error:
            emit_event("input_result", requestId=request_id, ok=False, error=str(error)[:200])
        return
    if name == "type":
        # 远程登录：把用户在内置浏览器输入框里敲的文本送进当前聚焦元素。
        # 调用方必须先点击页面上的输入框完成聚焦，这里不替用户猜焦点。
        text = str(command.get("text") or "")
        if not text:
            emit_event("input_result", requestId=request_id, ok=False, error="输入文本为空")
            return
        if len(text) > MAX_INPUT_TEXT_LEN:
            emit_event("input_result", requestId=request_id, ok=False, error="输入文本过长")
            return
        try:
            if all(ord(char) < 128 for char in text):
                # 纯 ASCII（手机号、验证码、密码）逐键输入，触发正常的 keydown/input 事件。
                await target_page.keyboard.type(text, delay=15)
            else:
                # 中文等非键盘字符走 insertText，避免键盘布局无法映射。
                await target_page.keyboard.insert_text(text)
            emit_event("input_result", requestId=request_id, ok=True)
        except Exception as error:
            emit_event("input_result", requestId=request_id, ok=False, error=str(error)[:200])
        return
    if name == "key":
        # 远程登录：回车提交、退格修正等。按键必须命中白名单。
        key = str(command.get("key") or "").strip()
        if key not in ALLOWED_KEYS:
            emit_event("input_result", requestId=request_id, ok=False, error="不支持的按键: " + key[:40])
            return
        try:
            await target_page.keyboard.press(key)
            emit_event("input_result", requestId=request_id, ok=True)
        except Exception as error:
            emit_event("input_result", requestId=request_id, ok=False, error=str(error)[:200])
        return
    if name == "solve_slider":
        # 手动触发一次自动滑块（页面内置登录窗口的「自动滑块」按钮）。
        try:
            from slider_solver import solve_slider as run_slider_solver
        except Exception as error:
            emit_event("input_result", requestId=request_id, ok=False, error="自动滑块模块加载失败: " + str(error)[:160])
            return
        try:
            result = await run_slider_solver(page, emit_event=emit_event)
            emit_event(
                "input_result",
                requestId=request_id,
                ok=bool(result.get("ok")),
                attempts=result.get("attempts"),
                offset=result.get("offset"),
                confidence=result.get("ncc"),
                reason=result.get("reason"),
            )
        except Exception as error:
            emit_event("input_result", requestId=request_id, ok=False, error=str(error)[:200])
        return
    if name == "list_phones":
        result = await list_all_phones(page)
        phones = result.get("phones") if isinstance(result.get("phones"), list) else []
        emit_event(
            "phones_result",
            requestId=request_id,
            ok=bool(result.get("ok")),
            message=result.get("message") or "",
            phones=phones,
        )
        # 接口失败时保留上一次成功的列表：一次临时失败不能把 50 台的巡检状态清空。
        known = page_registry.get("known_phones")
        if result.get("ok") and known is not None:
            known[:] = phones
        if not result.get("ok"):
            return
        if KEEPALIVE_MODE == "auto":
            discovered_mode = "rotate" if len(phones) > 1 else "independent"
        else:
            discovered_mode = KEEPALIVE_MODE
        runtime_settings = page_registry.get("runtime", {})
        effective_dwell = int(runtime_settings.get("rotate_dwell_sec") or ROTATE_DWELL_SEC)
        emit_event(
            "phones_discovered",
            count=len(phones),
            maxPages=MAX_KEEPALIVE_PAGES,
            mode=discovered_mode,
            dwellSec=effective_dwell,
        )
        context = page_registry.get("context")
        if context and phones and KEEPALIVE_MODE == "multi" and page_registry.get("keepalive_loops", True):
            asyncio.create_task(ensure_phone_pages(
                context,
                phones,
                page_registry.get("primary_phone_id") or "",
                phone_pages_registry,
                page_registry.get("phone_activity", {}),
                page_registry.get("instance_urls", {}),
                page_registry.get("pages_lock"),
            ))
        return
    if name == "power":
        action = command.get("action")
        target_phone_id = str(command.get("phoneId") or "").strip()
        target_platform_type = str(command.get("platformType") or "").strip()
        if target_phone_id:
            # 多机管理：电源操作可以指定名下任意一台云手机，无需先切换当前页面。
            phone_id, platform_type = target_phone_id, target_platform_type or "1"
        else:
            phone_id, platform_type = resolve_power_target(page.url)
            if not phone_id and session_url:
                # 关机后 H5 可能退回列表页，此时仍用已保存的实例 URL 取 phoneId。
                phone_id, platform_type = resolve_power_target(session_url)
        if not phone_id:
            emit_event(
                "power_result",
                requestId=request_id,
                ok=False,
                action=action,
                message="当前页面不在云手机实例路由，无法执行电源操作",
            )
            return
        if action not in ("precheck", "power_off", "reboot", "power_on"):
            emit_event(
                "power_result",
                requestId=request_id,
                ok=False,
                action=action,
                message="未知电源操作",
            )
            return
        result = await platform_power_action(page, action, phone_id, platform_type)
        if action == "power_on" and result.get("ok"):
            target_url = build_instance_url(phone_id, platform_type)
            page_to_refresh = phone_pages_registry.get(phone_id, page)
            try:
                await page_to_refresh.goto(target_url, wait_until="domcontentloaded", timeout=60000)
                activity = page_registry.get("phone_activity", {}).get(phone_id)
                if activity is not None:
                    activity["last_activity"] = time.time()
            except Exception as error:
                result["message"] = (result.get("message") or "") + ("（页面刷新失败：" + str(error)[:120] + "）")
        emit_event(
            "power_result",
            requestId=request_id,
            ok=bool(result.get("ok")),
            action=action,
            status=result.get("status") or "",
            message=result.get("message") or "",
        )


async def run():
    # 诊断开关：每隔 20 秒由独立看门狗线程打印所有线程堆栈，
    # 用于定位主事件循环被同步调用卡死的问题（不影响正常运行）。
    if os.environ.get("CLOUDPHONE_DEBUG_STACKS") == "1":
        try:
            import faulthandler
            faulthandler.dump_traceback_later(20, repeat=True)
        except Exception:
            pass
    try:
        from playwright.async_api import async_playwright
    except ImportError:
        emit(
            "error",
            "缺少 Playwright。请在项目 Python 环境执行 pip install playwright，然后执行 playwright install chromium。",
        )
        return 2

    browser = None
    try:
        loop = asyncio.get_running_loop()
        commands = asyncio.Queue()
        stop_requested = asyncio.Event()
        # 实时画面/点击命令到达时立即唤醒主循环，不再额外等待一个 0.5 秒节拍。
        wake_event = asyncio.Event()

        def signal_stop():
            stop_requested.set()
            wake_event.set()

        def enqueue_command(command):
            commands.put_nowait(command)
            wake_event.set()

        def read_commands():
            while True:
                line = sys.stdin.readline()
                if not line:
                    loop.call_soon_threadsafe(signal_stop)
                    return
                try:
                    command = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if command.get("command") == "stop":
                    loop.call_soon_threadsafe(signal_stop)
                    return
                loop.call_soon_threadsafe(enqueue_command, command)

        threading.Thread(target=read_commands, daemon=True).start()

        # 必须先拿到 Node 侧车写入的启动参数再启动 Playwright：
        # Playwright 驱动初始化可能超过几秒，若先启动再读参数，超时回退会丢掉
        # storageState，后台无头恢复会退化成弹出可见浏览器并要求重新登录。
        startup = {}
        if not sys.stdin.isatty():
            get_startup = asyncio.ensure_future(commands.get())
            wait_stop = asyncio.ensure_future(stop_requested.wait())
            done, pending = await asyncio.wait(
                {get_startup, wait_stop},
                timeout=STARTUP_COMMAND_TIMEOUT_SEC,
                return_when=asyncio.FIRST_COMPLETED,
            )
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
            if get_startup in done:
                startup = get_startup.result()
        if stop_requested.is_set():
            emit("stopped", "启动阶段收到停止信号，未打开浏览器")
            return 0

        emit("starting", "正在启动本机浏览器")
        async with async_playwright() as playwright:
            storage_state = startup.get("storageState")
            mode = str(startup.get("mode") or "keepalive").strip().lower()
            if mode not in ("keepalive", "probe", "viewer", "login", "action"):
                mode = "keepalive"
            interactive_login = startup.get("interactiveLogin") is True or mode == "login"
            # 面板内短信登录：仍然属于交互式登录（需要主循环自动进入云手机），
            # 但浏览器保持无头运行，用户只在控制台表单里输入手机号和验证码。
            panel_login = startup.get("panelLogin") is True and interactive_login
            # 有头查看：复用已保存登录态，在账号自己的 Xvfb 上 kiosk 全屏渲染，供 noVNC 查看。
            headful = startup.get("headful") is True
            native_viewer_session = startup.get("nativeSession") if isinstance(startup, dict) else None
            probe_mode = mode == "probe"
            viewer_mode = mode in ("viewer", "action", "login")
            keepalive_loops = mode == "keepalive"
            startup_phone_id, session_url = resolve_phone_route(startup.get("sessionUrl"))
            has_restorable_url = bool(session_url)
            startup_session_url = session_url
            if panel_login:
                # 重新登录时必须从登录页开始，不能直接回到旧会话地址。
                session_url = LOGIN_URL
                has_restorable_url = False
            elif not has_restorable_url:
                # 交互式登录直接进入短信登录页，不再先落到 #/cloudAppList 首页。
                # 无头恢复仍使用根地址，避免把 #/login 当成可恢复的云手机会话地址。
                session_url = LOGIN_URL if interactive_login else TARGET_URL
            try:
                session_check_interval = max(60, int(startup.get("sessionCheckIntervalSec") or DEFAULT_SESSION_CHECK_SEC))
            except (TypeError, ValueError):
                session_check_interval = DEFAULT_SESSION_CHECK_SEC
            try:
                requested_dwell = int(startup.get("rotationDwellSec") or 0)
            except (TypeError, ValueError):
                requested_dwell = 0
            rotate_dwell_sec = max(30, requested_dwell) if requested_dwell > 0 else ROTATE_DWELL_SEC
            runtime = {"rotate_dwell_sec": rotate_dwell_sec}
            raw_independent_reentry = startup.get("independentReentrySec")
            if raw_independent_reentry is None:
                independent_reentry_sec = INDEPENDENT_REENTRY_SEC
            else:
                try:
                    parsed_reentry = int(raw_independent_reentry)
                except (TypeError, ValueError):
                    parsed_reentry = -1
                if parsed_reentry == 0:
                    independent_reentry_sec = 0
                elif parsed_reentry > 0:
                    independent_reentry_sec = max(30, parsed_reentry)
                else:
                    independent_reentry_sec = INDEPENDENT_REENTRY_SEC
            # 面板登录没有 storageState 也必须无头：用户只在面板里输入，不需要可见浏览器。
            headless = (
                (bool(storage_state) and not interactive_login and not headful)
                or (panel_login and not headful)
            )
            launch_args = []
            # Docker 默认以 root 运行，Chromium 沙箱无法启用；Xvfb 场景需要 --no-sandbox。
            if os.environ.get("CLOUDPHONE_CHROMIUM_NO_SANDBOX") == "1" or (
                hasattr(os, "geteuid") and os.geteuid() == 0
            ):
                launch_args.append("--no-sandbox")
            if os.name != "nt":
                # 容器默认 /dev/shm 很小，显式禁用共享内存路径避免页面崩溃。
                launch_args.append("--disable-dev-shm-usage")
            if not headless:
                # 交互式登录窗口用 kiosk 全屏：noVNC 只显示页面内容，不显示浏览器 UI
                launch_args.append("--kiosk")
            browser = await playwright.chromium.launch(headless=headless, args=launch_args)
            context_options = {}
            # 有头 + 全屏时不要固定 viewport（否则 Playwright 会把窗口拉回普通尺寸）
            if headless:
                context_options["viewport"] = {"width": 1280, "height": 800}
            if storage_state:
                context_options["storage_state"] = storage_state
            context = await browser.new_context(**context_options)
            # 仅 viewer 模式修复 H5 时序竞态；登录/电源/常驻保活不注入。
            if mode == "viewer":
                native_viewer_js = build_viewer_native_open_js(native_viewer_session)
                if native_viewer_js:
                    await context.add_init_script(native_viewer_js)
                await context.add_init_script(VIEWER_AUTH_WATCHDOG_JS)
            page = await context.new_page()
            # 调试开关：拦截短信接口并返回成功，用于复现登录流程而不真的发短信。
            if os.environ.get("CLOUDPHONE_LOGIN_MOCK_SENDCODE") == "1":
                async def _mock_send_code(route):
                    try:
                        await route.fulfill(
                            status=200,
                            content_type="application/json",
                            body='{"header":{"status":"0000","errMsg":""},"data":{}}',
                        )
                    except Exception:
                        pass
                await page.route("**/*sendCode*", _mock_send_code)
                emit_event("debug", message="sendCode 已被 mock（CLOUDPHONE_LOGIN_MOCK_SENDCODE=1）")
            if not headless:
                await enter_fullscreen(page)
            phone_pages = {}
            phone_activity = {}
            instance_urls = {}
            known_phones = []
            pages_lock = asyncio.Lock()
            active_sockets = set()
            last_socket_activity = 0.0
            last_platform_activity = 0.0
            last_state_save = 0.0
            last_reentry_attempt = 0.0
            last_diag_emit = 0.0
            # 连续页面诊断次数：用于识别 chrome-error 卡死并触发侧车进程级重启。
            diag_stuck_count = 0
            instance_ready_since = None
            active_phone_id = startup_phone_id
            session_verified_this_run = False
            # 每台云手机独立的 user/instance/auth 结果；由 page response 监听捕获。
            phone_auth_capture = {}
            phone_session_emitted = {}

            def on_websocket(socket):
                nonlocal last_socket_activity, last_platform_activity
                try:
                    host = urlparse(socket.url).hostname
                except Exception:
                    return
                # 不再只认 capp.139.com：当前 H5 可能把流媒体放在其他 139 子域。
                # 所有连接都记录用于诊断，只有 *.139.com 才参与保活状态判定。
                platform_socket = is_platform_host(host)
                active_sockets.add(socket)
                last_socket_activity = time.time()
                if platform_socket:
                    last_platform_activity = last_socket_activity

                def mark_activity(_payload=None):
                    nonlocal last_socket_activity, last_platform_activity
                    now = time.time()
                    last_socket_activity = now
                    if platform_socket:
                        last_platform_activity = now

                socket.on("framesent", mark_activity)
                socket.on("framereceived", mark_activity)
                # Playwright 的 close 事件会把 socket 自身作为参数传入，回调必须能接收它，
                # 否则回调抛 TypeError，已关闭的 socket 会一直滞留在 active_sockets 中。
                socket.on("close", lambda *_: active_sockets.discard(socket))

            page.on("websocket", on_websocket)

            # 捕获 H5 进入云手机时发起的 user/instance/auth 响应。
            # 该响应里的 deviceToken / resource.token 是**每台云手机独立**的，
            # 但绝不写日志；只在画面完全进入后通过 phone_session_saved 交给 Node 加密保存。
            async def capture_phone_auth(response):
                try:
                    if "/user/instance/auth" not in response.url:
                        return
                    payload = await response.json()
                except Exception:
                    return
                try:
                    data = (payload or {}).get("data") or {}
                    resource = data.get("resource") or {}
                    rtc = resource.get("rtc") or {}
                    signaling = rtc.get("iceSignaling") or {}
                    phone_id = str(resource.get("instanceId") or "")
                    platform_type = "1"
                    lock_status = "0"
                    try:
                        route_params = parse_qs(urlparse(page.url).fragment.partition("?")[2])
                        platform_type = route_params.get("platformType", ["1"])[0] or "1"
                        lock_status = route_params.get("lockStatus", ["0"])[0] or "0"
                        if not phone_id:
                            phone_id = route_params.get("phoneId", [""])[0]
                    except Exception:
                        pass
                    if not phone_id:
                        phone_id = str(active_phone_id or "")
                    session = {
                        "phoneId": phone_id,
                        "deviceToken": str(data.get("deviceToken") or ""),
                        "resourceToken": str(resource.get("token") or ""),
                        "resourceDeviceId": str(resource.get("deviceId") or ""),
                        "signalingUrl": str(signaling.get("signaling_url") or ""),
                        "platformType": platform_type,
                        "lockStatus": lock_status,
                        "capturedAt": int(time.time() * 1000),
                    }
                    if phone_id and session["deviceToken"]:
                        phone_auth_capture.clear()
                        phone_auth_capture.update({"phoneId": phone_id, "session": session})
                except Exception:
                    pass

            def on_response(response):
                asyncio.create_task(capture_phone_auth(response))

            page.on("response", on_response)

            # 【2026-10-23】画面连接异常时，记录失败请求的 origin 与原因（不含查询串）。
            # 用于区分“平台侧云机更新/占用”和“宿主网络/子域名不可达”。
            request_fail_log = {}
            def on_request_failed(request):
                try:
                    key = (
                        describe_url_origin(request.url),
                        str(request.failure or "")[:100],
                    )
                    now_ts = time.time()
                    if now_ts - request_fail_log.get(key, 0) < 60:
                        return
                    if len(request_fail_log) > 200:
                        request_fail_log.clear()
                    request_fail_log[key] = now_ts
                    emit_event("request_failed", url=key[0], failure=key[1])
                except Exception:
                    pass
            page.on("requestfailed", on_request_failed)

            # 平台页面间歇性 ERR_TIMED_OUT：viewer/保活都不应第一次超时就退出，
            # 连续重试 3 次（每次 60 秒），仍失败才交给 Node 侧退避。
            goto_error = None
            for goto_attempt in range(3):
                try:
                    await page.goto(session_url, wait_until="domcontentloaded", timeout=60000)
                    goto_error = None
                    break
                except Exception as error:
                    goto_error = error
                    if goto_attempt < 2:
                        emit_event(
                            "request_failed",
                            url=describe_url_origin(session_url),
                            failure="goto retry: " + str(error)[:120],
                        )
                        await asyncio.sleep(3)
            if goto_error:
                raise goto_error
            login_form_ready = False
            if interactive_login:
                # #/login 正常情况下直接渲染表单；若站点重定向回首页，再自动点「去登录」。
                login_form_ready = await try_open_login_form(page)
            if not storage_state or interactive_login:
                if panel_login:
                    message = (
                        "已进入短信登录页，请在面板输入手机号获取验证码"
                        if login_form_ready
                        else "正在等待云手机短信登录页加载"
                    )
                else:
                    message = (
                        "已直接进入短信登录页，请输入手机号并获取验证码"
                        if login_form_ready
                        else "浏览器已打开，请在窗口完成手机号验证码登录并进入云手机"
                    )
                emit("login_required", message)
            else:
                emit("restoring_session", "正在使用本机加密保存的登录态恢复云手机会话")
            emit_event(
                "worker_ready",
                mode=mode,
                hasStorageState=bool(storage_state),
                restorableUrl=bool(has_restorable_url),
                loginRequired=bool((not storage_state) or interactive_login),
                headful=bool(headful),
                panelLogin=bool(panel_login),
                phoneId=active_phone_id or None,
            )

            last_report = ""
            last_emit = 0.0
            last_session_check = time.time()
            last_phones_status = 0.0
            last_page_ensure = 0.0
            last_rotation = time.time()
            last_independent_reentry = time.time()
            # 独立重进后的白屏复查：0 表示没有待复查的白屏。
            blank_check_at = 0.0
            blank_first_seen = 0.0
            loop_started_at = time.time()
            rotation_pause_until = 0.0
            rotation_check_phone = ""
            initial_check_done = False
            phone_last_visit = {}
            # 交互式登录成功后：关广告弹窗 + 自动进入第一台云手机。
            auto_enter_last_attempt = 0.0
            auto_enter_failures = 0
            auto_enter_done = False
            interaction_state = {"last_input": 0.0}
            # 面板短信登录的页面状态：未勾选协议的图片地址，用于判断协议是否已勾选。
            login_ui_state = {"protocolUncheckedSrc": ""}
            # 连接异常弹窗的恢复状态：按云手机计数；WS 恢复或切换云手机后清零。
            connection_error_recovery = {
                "phoneId": "",
                "attempts": 0,
                "lastDismiss": 0.0,
                "dismissedAt": 0.0,
                "lastReentry": 0.0,
                "reported": False,
                "dialogRetries": 0,
                "dialogReported": False,
            }
            # 【2026-11-19 用户要求】点「重试」预算耗尽后的升级路径是「关闭提示 +
            # 重新进入云手机」，绝不重启云手机；该升级动作按重进冷却（60 秒）限速。
            escalation_last_reenter = 0.0
            # 巡检状态：由 Node 的 probe_one 命令填充，主循环负责导航/等待/上报。
            # 不放进 handle_command，是因为它无法更新主循环的 active_phone_id、
            # instance_ready_since 等局部变量。字典原地修改，避免 nonlocal 重绑定。
            probe_state = {"active": False}
            probe_saved_this_worker = False

            def emit_phone_session_if_ready(phone_id):
                captured = phone_auth_capture.get("session") or {}
                captured_phone = str(phone_auth_capture.get("phoneId") or "")
                if not captured or captured_phone != str(phone_id or "") or not captured.get("deviceToken"):
                    return False
                captured_at = str(captured.get("capturedAt") or "")
                if not captured_at or phone_session_emitted.get(captured_phone) == captured_at:
                    return False
                phone_session_emitted[captured_phone] = captured_at
                emit_event("phone_session_saved", phoneId=captured_phone, session=captured)
                return True

            async def finish_probe(ok, ws_state, status, message, screen_verified=False,
                                   white_ratio=None, black_ratio=None, video_info=None):
                nonlocal active_sockets, last_socket_activity, last_platform_activity
                nonlocal instance_ready_since, last_report, last_emit, last_reentry_attempt
                nonlocal probe_saved_this_worker
                request_id = probe_state.get("requestId")
                phone_id = probe_state.get("phoneId") or ""
                elapsed_ms = int((time.time() - float(probe_state.get("startedAt") or time.time())) * 1000)
                # 巡检模式没有周期保存；每批 worker 首次成功时保存一次最新 Cookie。
                # 只保存 storageState，不写回巡检目标 phoneId/会话 URL。
                if ok and startup_session_url and not probe_saved_this_worker:
                    try:
                        emit_event(
                            "session_saved",
                            storageState=await context.storage_state(),
                            sessionUrl=startup_session_url,
                            phoneId="",
                        )
                        probe_saved_this_worker = True
                    except Exception:
                        pass
                # 只有画面完全进入后才把该机独立的 auth token 交给 Node 加密保存。
                if ok and screen_verified:
                    emit_phone_session_if_ready(phone_id)
                emit_event(
                    "probe_result",
                    requestId=request_id,
                    phoneId=phone_id,
                    ok=bool(ok),
                    wsState=ws_state,
                    phoneStatus=status,
                    poweredOn=bool(probe_state.get("poweredOn")),
                    elapsedMs=elapsed_ms,
                    screenVerified=bool(screen_verified),
                    whiteRatio=(round(float(white_ratio), 3) if white_ratio is not None else None),
                    blackRatio=(round(float(black_ratio), 3) if black_ratio is not None else None),
                    videoWidth=int((video_info or {}).get("width") or 0),
                    videoHeight=int((video_info or {}).get("height") or 0),
                    videoReadyState=int((video_info or {}).get("readyState") or 0),
                    # 没进入云机内部就 60 秒后重来；Node 侧据此排下一次巡检。
                    retryAfterMs=(0 if ok else PROBE_RETRY_AFTER_MS),
                    message=(message or "")[:200],
                )
                probe_state.clear()
                probe_state.update({"active": False})
                active_sockets.clear()
                last_socket_activity = 0.0
                last_platform_activity = 0.0
                instance_ready_since = None
                last_report = ""
                last_emit = 0.0
                last_reentry_attempt = 0.0
                # 释放上一台的视频/解码缓冲，再进入下一台。
                try:
                    if not page.is_closed():
                        await page.goto("about:blank", wait_until="domcontentloaded", timeout=5000)
                except Exception:
                    pass

            async def advance_probe(state, socket_connected, socket_recent, current_phone_id, current_phone_status):
                nonlocal active_sockets, last_socket_activity, last_platform_activity
                nonlocal instance_ready_since, last_report, last_emit, last_reentry_attempt, active_phone_id
                if not probe_state.get("active"):
                    return False
                now = time.time()
                target = str(probe_state.get("phoneId") or "")
                platform_type = str(probe_state.get("platformType") or "1")
                target_url = str(
                    probe_state.get("targetUrl")
                    or build_instance_url(target, platform_type, probe_state.get("lockStatus") or "0")
                )
                phase = str(probe_state.get("phase") or "enter")

                def begin_verify(ws_state):
                    """WS 已连上后先别报成功，进入画面校验阶段。"""
                    probe_state["phase"] = "verify"
                    probe_state["wsState"] = ws_state
                    probe_state["verifyDeadline"] = time.time() + SCREEN_VERIFY_TIMEOUT_SEC
                    probe_state["verifyFirstOkAt"] = 0.0
                    probe_state["nextVerifyAt"] = 0.0
                    emit_event(
                        "probe_progress",
                        requestId=probe_state.get("requestId"),
                        phoneId=target,
                        phase="verify_screen",
                    )

                if phase == "enter":
                    # 当前页面已经是目标云手机且 WS 仍在：直接确认，避免无意义地
                    # reload 页面或对正在运行的实例调用开机接口。
                    if (not probe_state.get("forcePowerOn")
                            and current_phone_id == target and socket_connected):
                        begin_verify("websocket_active" if socket_recent else "websocket_idle")
                        return True
                    if probe_state.get("forcePowerOn") and not probe_state.get("poweredOn"):
                        result = await platform_power_action(page, "power_on", target, platform_type)
                        probe_state["poweredOn"] = bool(result.get("ok"))
                        probe_state["prepareSent"] = bool(result.get("ok"))
                        if not result.get("ok"):
                            probe_state["lastError"] = result.get("message") or "instancePrepareV2 失败"
                    try:
                        await page.goto(target_url, wait_until="domcontentloaded", timeout=30000)
                    except Exception as error:
                        await finish_probe(False, "", current_phone_status, "进入云手机页面失败: " + str(error)[:160])
                        return True
                    active_sockets.clear()
                    last_socket_activity = 0.0
                    last_platform_activity = 0.0
                    instance_ready_since = None
                    active_phone_id = target
                    last_report = ""
                    last_emit = 0.0
                    last_reentry_attempt = 0.0
                    probe_state["phase"] = "wait"
                    probe_state["wsDeadline"] = time.time() + PROBE_WS_WAIT_SEC
                    probe_state["prepareSent"] = bool(probe_state.get("prepareSent"))
                    probe_state["retryAt"] = time.time() + 30
                    emit_event("probe_progress", requestId=probe_state.get("requestId"), phoneId=target, phase="wait_ws")
                    return True
                if phase == "wait":
                    if current_phone_id == target and socket_connected:
                        begin_verify("websocket_active" if socket_recent else "websocket_idle")
                        return True
                    # 平台在进入云机失败时会弹「连接异常/温馨提示」，或停在
                    # 「重连 / 进入云机」入口。按固定间隔自动点「重试」/关闭弹窗，
                    # 再点 H5 自带的重连入口；点不动就由下面的 30 秒重导航兜底。
                    if (not socket_connected
                            and (not probe_state.get("nextUiActionAt")
                                 or now >= float(probe_state.get("nextUiActionAt") or 0))):
                        probe_state["nextUiActionAt"] = now + PROBE_UI_ACTION_INTERVAL_SEC
                        if not page.is_closed():
                            dismissed_selector = await try_dismiss_connection_error(page, prefer_retry=True)
                            if dismissed_selector:
                                emit_event(
                                    "probe_progress",
                                    requestId=probe_state.get("requestId"),
                                    phoneId=target,
                                    phase="dismiss_dialog",
                                    message=dismissed_selector[:120],
                                )
                            clicked_selector = await try_click_reentry(page)
                            if clicked_selector:
                                emit_event(
                                    "probe_progress",
                                    requestId=probe_state.get("requestId"),
                                    phoneId=target,
                                    phase="click_reentry",
                                    message=clicked_selector[:120],
                                )
                    if not probe_state.get("prepareSent") and now >= float(probe_state.get("wsDeadline") or 0):
                        result = await platform_power_action(page, "power_on", target, platform_type)
                        probe_state["prepareSent"] = True
                        if result.get("ok"):
                            probe_state["poweredOn"] = True
                        else:
                            probe_state["lastError"] = result.get("message") or "instancePrepareV2 失败"
                        emit_event(
                            "probe_progress",
                            requestId=probe_state.get("requestId"),
                            phoneId=target,
                            phase="power_on",
                            message=(probe_state.get("lastError") or "")[:200],
                        )
                        try:
                            await page.goto(target_url, wait_until="domcontentloaded", timeout=30000)
                        except Exception as error:
                            probe_state["lastError"] = "开机后进入页面失败: " + str(error)[:160]
                        active_sockets.clear()
                        last_socket_activity = 0.0
                        last_platform_activity = 0.0
                        instance_ready_since = None
                        probe_state["retryAt"] = time.time() + 30
                        return True
                    if now >= float(probe_state.get("hardDeadline") or 0):
                        await finish_probe(
                            False,
                            "",
                            current_phone_status,
                            probe_state.get("lastError") or "等待平台连接超时",
                        )
                        return True
                    if probe_state.get("prepareSent") and now >= float(probe_state.get("retryAt") or 0):
                        try:
                            await page.goto(target_url, wait_until="domcontentloaded", timeout=30000)
                        except Exception:
                            pass
                        active_sockets.clear()
                        last_socket_activity = 0.0
                        last_platform_activity = 0.0
                        instance_ready_since = None
                        probe_state["retryAt"] = time.time() + 30
                        return True
                    return False
                if phase == "verify":
                    ws_state = str(
                        probe_state.get("wsState")
                        or ("websocket_active" if socket_recent else "websocket_idle")
                    )
                    if current_phone_id != target:
                        probe_state["phase"] = "enter"
                        return True
                    if not socket_connected:
                        probe_state["phase"] = "wait"
                        probe_state["wsDeadline"] = time.time() + PROBE_WS_WAIT_SEC
                        probe_state["retryAt"] = time.time() + 30
                        return True
                    # 画面校验阶段仍可能被平台「连接异常」提示框挡住；每 10 秒
                    # 自动点一次「重试」，不主动重进，避免打断还在加载的视频流。
                    if (not probe_state.get("nextVerifyUiAt")
                            or now >= float(probe_state.get("nextVerifyUiAt") or 0)):
                        probe_state["nextVerifyUiAt"] = now + max(10.0, PROBE_UI_ACTION_INTERVAL_SEC * 2)
                        if not page.is_closed():
                            dismissed_selector = await try_dismiss_connection_error(page, prefer_retry=True)
                            if dismissed_selector:
                                emit_event(
                                    "probe_progress",
                                    requestId=probe_state.get("requestId"),
                                    phoneId=target,
                                    phase="verify_retry",
                                    message=dismissed_selector[:120],
                                )
                    if now >= float(probe_state.get("hardDeadline") or 0):
                        await finish_probe(False, "", current_phone_status, "等待画面完全进入超时")
                        return True
                    if now < float(probe_state.get("nextVerifyAt") or 0):
                        return False
                    probe_state["nextVerifyAt"] = now + SCREEN_VERIFY_INTERVAL_SEC
                    white_ratio, black_ratio = await screenshot_blank_ratios(page)
                    visible_text = ""
                    try:
                        visible_text = await page.locator("body").inner_text(timeout=1000)
                    except Exception:
                        pass
                    video_info = {"hasVideo": False, "width": 0, "height": 0, "readyState": 0}
                    for frame in page.frames:
                        try:
                            info = await frame.evaluate(
                                """() => {
                                    const videos = Array.from(document.querySelectorAll('video'));
                                    const video = videos.find(item => item.videoWidth > 0 && item.videoHeight > 0) || videos[0];
                                    if (!video) return { hasVideo: false, width: 0, height: 0, readyState: 0 };
                                    return {
                                        hasVideo: true,
                                        width: video.videoWidth || 0,
                                        height: video.videoHeight || 0,
                                        readyState: video.readyState || 0
                                    };
                                }"""
                            )
                        except Exception:
                            continue
                        if not isinstance(info, dict):
                            continue
                        try:
                            text = await frame.locator("body").inner_text(timeout=800)
                        except Exception:
                            text = ""
                        if text:
                            visible_text += " " + text
                        if info.get("hasVideo") and int(info.get("width") or 0) > 0:
                            video_info = info
                    loading = any(marker in visible_text for marker in SCREEN_LOADING_MARKERS)
                    video_ok = (
                        video_info.get("hasVideo") is True
                        and int(video_info.get("width") or 0) > 0
                        and int(video_info.get("height") or 0) > 0
                        and int(video_info.get("readyState") or 0) >= 2
                    )
                    ratio_ok = (
                        white_ratio is not None
                        and black_ratio is not None
                        and white_ratio < SCREEN_WHITE_RATIO
                        and black_ratio < SCREEN_BLACK_RATIO
                    )
                    screen_ok = (video_ok or ratio_ok) and not loading
                    if screen_ok:
                        first_ok = float(probe_state.get("verifyFirstOkAt") or 0)
                        if first_ok <= 0:
                            probe_state["verifyFirstOkAt"] = now
                            probe_state["nextVerifyAt"] = now + SCREEN_VERIFY_GAP_SEC
                            emit_event(
                                "probe_progress",
                                requestId=probe_state.get("requestId"),
                                phoneId=target,
                                phase="screen_stable",
                                whiteRatio=(round(float(white_ratio), 3) if white_ratio is not None else None),
                                blackRatio=(round(float(black_ratio), 3) if black_ratio is not None else None),
                                videoWidth=int(video_info.get("width") or 0),
                                videoHeight=int(video_info.get("height") or 0),
                                videoReadyState=int(video_info.get("readyState") or 0),
                            )
                            return False
                        if now - first_ok >= SCREEN_VERIFY_GAP_SEC - 0.5:
                            # 画面已稳定进入云机内部：先保持 H5 会话 PROBE_DWELL_SEC，
                            # 让平台完整登记这次进入，再关闭页面进入下一台/下一轮。
                            probe_state["phase"] = "dwell"
                            probe_state["dwellUntil"] = now + PROBE_DWELL_SEC
                            probe_state["dwellWs"] = ws_state
                            probe_state["dwellWhite"] = white_ratio
                            probe_state["dwellBlack"] = black_ratio
                            probe_state["dwellVideo"] = video_info
                            emit_event(
                                "probe_progress",
                                requestId=probe_state.get("requestId"),
                                phoneId=target,
                                phase="dwell",
                                dwellSeconds=PROBE_DWELL_SEC,
                                whiteRatio=(round(float(white_ratio), 3) if white_ratio is not None else None),
                                blackRatio=(round(float(black_ratio), 3) if black_ratio is not None else None),
                                videoWidth=int(video_info.get("width") or 0),
                                videoHeight=int(video_info.get("height") or 0),
                            )
                            return True
                    else:
                        probe_state["verifyFirstOkAt"] = 0.0
                    if now >= float(probe_state.get("verifyDeadline") or 0):
                        # 【2026-11-17 取证增强】失败时把判定依据写进 reason：
                        # 命中的加载标记、画面白/黑比例、video readyState、文字样本。
                        # 背景：136858 连续 75 次「页面仍在加载」，但 WS/帧同时活跃 ——
                        # 需要区分「画面真没进入」与「加载标记误判（隐藏模板文字）」。
                        if loading:
                            _hit = [m for m in SCREEN_LOADING_MARKERS if m in visible_text]
                            _text_sample = " ".join(str(visible_text or "").split())[:60]
                            reason = (
                                "画面未完全进入（页面仍在加载；命中=%s；白屏=%.0f%%；video=%dx%d@rs%d；文字=%s）"
                                % (
                                    ",".join(_hit)[:30] or "?",
                                    (white_ratio or 0) * 100,
                                    int(video_info.get("width") or 0),
                                    int(video_info.get("height") or 0),
                                    int(video_info.get("readyState") or 0),
                                    _text_sample
                                )
                            )
                        elif white_ratio is None or black_ratio is None:
                            reason = "画面未完全进入（无法读取画面，请检查 Pillow）"
                        elif white_ratio is not None and white_ratio >= SCREEN_WHITE_RATIO:
                            reason = "画面未完全进入（白屏 %.0f%%）" % (white_ratio * 100)
                        elif black_ratio is not None and black_ratio >= SCREEN_BLACK_RATIO:
                            reason = "画面未完全进入（黑屏 %.0f%%）" % (black_ratio * 100)
                        else:
                            reason = "画面未完全进入"
                        await finish_probe(False, "", current_phone_status, reason[:300])
                        return True
                    return False
                if phase == "dwell":
                    if current_phone_id != target or not socket_connected:
                        probe_state["phase"] = "wait"
                        probe_state["wsDeadline"] = time.time() + PROBE_WS_WAIT_SEC
                        probe_state["retryAt"] = time.time() + 30
                        return True
                    if now < float(probe_state.get("dwellUntil") or 0):
                        return False
                    # 保持满 PROBE_DWELL_SEC 后释放本次 H5 页面/视频流，再由 Node
                    # 记录成功并继续下一台；原生 API 保活由 Node 侧紧接着执行。
                    try:
                        if not page.is_closed():
                            await page.goto("about:blank", wait_until="domcontentloaded", timeout=5000)
                    except Exception:
                        pass
                    await finish_probe(
                        True,
                        str(probe_state.get("dwellWs")
                            or ("websocket_active" if socket_recent else "websocket_idle")),
                        current_phone_status,
                        "",
                        screen_verified=True,
                        white_ratio=probe_state.get("dwellWhite"),
                        black_ratio=probe_state.get("dwellBlack"),
                        video_info=probe_state.get("dwellVideo"),
                    )
                    return True
                await finish_probe(False, "", current_phone_status, "未知巡检阶段")
                return True

            background_task = asyncio.create_task(
                maintain_background_pages(stop_requested, phone_pages, phone_activity, instance_urls)
            )
            # 交互式登录：自动完成登录页的滑块拼图。无头保活模式不会出现验证弹窗，
            # 因此只在 interactive_login 时启动，避免无意义的后台巡检。
            # 面板登录由 sms_send 命令在点击「获取验证码」后精确触发滑块处理，
            # 不再启动后台巡检，避免两路同时拖拽同一张验证图。
            slider_task = None
            if interactive_login and not panel_login:
                try:
                    from slider_solver import auto_slider_worker
                    slider_task = asyncio.create_task(
                        auto_slider_worker(page, stop_requested, emit_event, interaction_state)
                    )
                except Exception as error:
                    emit_event("slider_event", state="error", message="自动滑块模块不可用: " + str(error)[:160])
            while not page.is_closed() and not stop_requested.is_set():
                # 优先处理实时查看/点击指令，保证画面轮询和操作的延迟尽量低。
                while True:
                    try:
                        command = commands.get_nowait()
                    except asyncio.QueueEmpty:
                        break
                    if command.get("command") == "probe_one":
                        request_id = command.get("requestId")
                        phone_id = str(command.get("phoneId") or "").strip()
                        platform_type = str(command.get("platformType") or "1")
                        lock_status = str(command.get("lockStatus") if command.get("lockStatus") is not None else "0")
                        if probe_state.get("active"):
                            emit_event(
                                "probe_result",
                                requestId=request_id,
                                phoneId=phone_id,
                                ok=False,
                                poweredOn=False,
                                elapsedMs=0,
                                message="已有巡检任务在进行",
                            )
                        elif not probe_mode:
                            emit_event(
                                "probe_result",
                                requestId=request_id,
                                phoneId=phone_id,
                                ok=False,
                                poweredOn=False,
                                elapsedMs=0,
                                message="当前会话不是巡检模式",
                            )
                        elif not phone_id:
                            emit_event(
                                "probe_result",
                                requestId=request_id,
                                phoneId=phone_id,
                                ok=False,
                                poweredOn=False,
                                elapsedMs=0,
                                message="phoneId 不能为空",
                            )
                        else:
                            now = time.time()
                            probe_state.clear()
                            probe_state.update({
                                "active": True,
                                "requestId": request_id,
                                "phoneId": phone_id,
                                "platformType": platform_type,
                                "lockStatus": lock_status,
                                "targetUrl": build_instance_url(phone_id, platform_type, lock_status),
                                "phase": "enter",
                                "startedAt": now,
                                "hardDeadline": now + PROBE_HARD_TIMEOUT_SEC,
                                "forcePowerOn": command.get("forcePowerOn") is True or PROBE_FORCE_POWER_ON,
                                "poweredOn": False,
                                "prepareSent": False,
                                "lastError": "",
                            })
                            emit_event("probe_started", requestId=request_id, phoneId=phone_id)
                        continue
                    if command.get("command") == "set_interval":
                        try:
                            session_check_interval = max(60, int(command.get("seconds") or DEFAULT_SESSION_CHECK_SEC))
                        except (TypeError, ValueError):
                            pass
                        last_session_check = time.time()
                        last_emit = 0.0
                        continue
                    if command.get("command") == "set_independent_reentry":
                        raw_seconds = command.get("seconds")
                        if raw_seconds is None:
                            independent_reentry_sec = INDEPENDENT_REENTRY_SEC
                        else:
                            try:
                                parsed_seconds = int(raw_seconds)
                            except (TypeError, ValueError):
                                parsed_seconds = -1
                            if parsed_seconds == 0:
                                independent_reentry_sec = 0
                            elif parsed_seconds > 0:
                                independent_reentry_sec = max(30, parsed_seconds)
                            else:
                                independent_reentry_sec = INDEPENDENT_REENTRY_SEC
                        last_independent_reentry = time.time()
                        last_emit = 0.0
                        continue
                    if command.get("command") == "set_rotation_dwell":
                        try:
                            seconds = int(command.get("seconds") or 0)
                        except (TypeError, ValueError):
                            seconds = 0
                        rotate_dwell_sec = max(30, seconds) if seconds > 0 else ROTATE_DWELL_SEC
                        runtime["rotate_dwell_sec"] = rotate_dwell_sec
                        last_rotation = time.time()
                        last_emit = 0.0
                        continue
                    if command.get("command") == "pause_rotation":
                        rotation_pause_until = time.time() + 600
                        emit_event("rotation_state", paused=True)
                        continue
                    if command.get("command") == "resume_rotation":
                        rotation_pause_until = 0.0
                        last_rotation = time.time()
                        emit_event("rotation_state", paused=False)
                        continue
                    if command.get("command") in ("sms_send", "sms_login"):
                        # 面板内短信登录：由 Node 转交用户在控制台填写的手机号/验证码。
                        # 认证/滑动验证全部在后台无头浏览器内完成，主循环仍是唯一调度者。
                        request_id = command.get("requestId")
                        if not interactive_login:
                            emit_event(
                                "login_result",
                                requestId=request_id,
                                ok=False,
                                message="当前浏览器会话不是短信登录模式",
                            )
                            continue
                        try:
                            if command.get("command") == "sms_send":
                                result = await request_login_sms_code(
                                    page,
                                    command.get("phone"),
                                    emit_event,
                                    login_ui_state,
                                )
                            else:
                                result = await submit_login_sms_code(
                                    page,
                                    command.get("phone"),
                                    command.get("code"),
                                    emit_event,
                                    login_ui_state,
                                )
                            # 验证码已受理：主循环进入「快速自动进入」窗口，
                            # 每 2 秒尝试进入云手机，不再等 12 秒巡检间隔。
                            if command.get("command") == "sms_login":
                                interaction_state["login_pending_until"] = (
                                    time.time() + 60 if result.get("ok") else 0
                                )
                            emit_event(
                                "login_result",
                                requestId=request_id,
                                ok=bool(result.get("ok")),
                                message=result.get("message") or "",
                                loggedIn=result.get("loggedIn") is True,
                            )
                        except Exception as error:
                            emit_event(
                                "login_result",
                                requestId=request_id,
                                ok=False,
                                message="短信登录操作失败: " + str(error)[:160],
                            )
                        continue
                    if command.get("command") == "select_phone":
                        request_id = command.get("requestId")
                        target_url = str(command.get("sessionUrl") or "")
                        target_phone_id, _ = resolve_phone_route(target_url)
                        if not target_phone_id:
                            emit_event("phone_selected", requestId=request_id, ok=False, error="无效的云手机地址")
                            continue
                        try:
                            await page.goto(target_url, wait_until="domcontentloaded", timeout=60000)
                            session_url = target_url
                            has_restorable_url = True
                            active_phone_id = str(command.get("phoneId") or target_phone_id)
                            instance_ready_since = None
                            last_report = ""
                            last_emit = 0.0
                            last_session_check = time.time()
                            last_reentry_attempt = 0.0
                            active_sockets.clear()
                            last_socket_activity = 0.0
                            last_platform_activity = 0.0
                            # 用户主动查看/切换时暂停轮换 10 分钟。
                            rotation_pause_until = time.time() + 600
                            last_rotation = time.time()
                            emit_event("phone_selected", requestId=request_id, ok=True, phoneId=active_phone_id)
                        except Exception as error:
                            emit_event("phone_selected", requestId=request_id, ok=False, error=str(error)[:200])
                        continue
                    await handle_command(
                        page,
                        command,
                        session_url,
                        context=context,
                        phone_pages=phone_pages,
                        phone_activity=phone_activity,
                        instance_urls=instance_urls,
                        pages_lock=pages_lock,
                        primary_phone_id=active_phone_id,
                        known_phones=known_phones,
                        runtime=runtime,
                        interaction_state=interaction_state,
                        keepalive_loops=keepalive_loops,
                    )
                if probe_mode:
                    effective_mode = "probe"
                elif viewer_mode:
                    effective_mode = "viewer"
                elif KEEPALIVE_MODE == "auto":
                    effective_mode = "rotate" if len(known_phones) > 1 else "independent"
                else:
                    effective_mode = KEEPALIVE_MODE
                if effective_mode == "rotate" and len(known_phones) > 1:
                    now_rotation = time.time()
                    if now_rotation >= rotation_pause_until and now_rotation - last_rotation >= rotate_dwell_sec:
                        phone_ids = [str(p.get("phoneId") or "") for p in known_phones]
                        phone_ids = [pid for pid in phone_ids if pid]
                        if phone_ids:
                            current_phone = str(active_phone_id or "")
                            next_index = (
                                (phone_ids.index(current_phone) + 1) % len(phone_ids)
                                if current_phone in phone_ids else 0
                            )
                            target_pid = phone_ids[next_index]
                            target_phone = next(
                                (p for p in known_phones if str(p.get("phoneId") or "") == target_pid),
                                None,
                            )
                            if target_phone and target_pid != current_phone:
                                platform_type = str(target_phone.get("platformType") or "1")
                                target_url = build_instance_url(
                                    target_pid, platform_type, target_phone.get("lockStatus", 0)
                                )
                                try:
                                    await page.goto(target_url, wait_until="domcontentloaded", timeout=60000)
                                    session_url = target_url
                                    active_phone_id = target_pid
                                    has_restorable_url = True
                                    instance_ready_since = None
                                    last_report = ""
                                    last_emit = 0.0
                                    last_reentry_attempt = 0.0
                                    rotation_check_phone = target_pid
                                    phone_last_visit[str(target_pid)] = time.time()
                                    active_sockets.clear()
                                    last_socket_activity = 0.0
                                    last_platform_activity = 0.0
                                    emit_event(
                                        "rotation_changed",
                                        phoneId=target_pid,
                                        total=len(phone_ids),
                                        nextAt=int(time.time() + rotate_dwell_sec),
                                    )
                                except Exception as error:
                                    emit_event("error", message="轮换进入云手机失败: " + str(error)[:160])
                            last_rotation = time.time()
                main_frame = page.main_frame
                stream_frames = [frame for frame in page.frames if frame != main_frame and frame.url]
                iframe_loaded = bool(stream_frames)
                platform_sockets = [
                    socket for socket in active_sockets
                    if is_platform_host(urlparse(socket.url).hostname)
                ]
                socket_connected = bool(platform_sockets)
                socket_recent = bool(
                    socket_connected and last_platform_activity
                    and time.time() - last_platform_activity <= 45
                )
                phone_id, current_session_url = resolve_phone_route(page.url)
                if phone_id:
                    active_phone_id = phone_id
                if current_session_url:
                    session_url = current_session_url
                    has_restorable_url = True
                # 进入 #/instance?phoneId=... 本身就是平台层面“已选云机”的确认，
                # 不能再因为找不到 capp.139.com iframe 就判定为未登录。
                instance_ready = bool(phone_id)
                if instance_ready and instance_ready_since is None:
                    instance_ready_since = time.time()

                visible_text = ""
                if active_phone_id:
                    for frame in stream_frames:
                        try:
                            visible_text = await frame.locator("body").inner_text(timeout=1000)
                        except Exception:
                            visible_text = ""
                        if visible_text:
                            break
                phone_status = classify_phone_status(visible_text)
                if socket_recent:
                    state = "websocket_active"
                elif socket_connected:
                    state = "websocket_idle"
                elif instance_ready:
                    state = "instance_ready"
                elif iframe_loaded:
                    state = "iframe_loaded"
                else:
                    state = "login_required"
                # 只有真正观察到平台 WebSocket 才算“会话已验证”。实例路由可能只是
                # 深链先匹配、随后被站点重定向回登录页，不能单独作为保存依据。
                if state in ("websocket_active", "websocket_idle"):
                    session_verified_this_run = True
                if instance_ready:
                    auto_enter_done = True

                if probe_mode:
                    if await advance_probe(state, socket_connected, socket_recent, phone_id, phone_status):
                        continue

                # 交互式登录成功后：云手机首页常有广告弹窗，且不会自动进入实例。
                # 这里自动关闭 .popup-ads 广告，并用官方接口取列表后进入第一台云手机。
                # 只在“已登录但尚未进入实例”时执行；未登录/登录页会静默等待。
                # 验证码提交后的 60 秒内每 2 秒尝试进入，避免等完整的 12 秒巡检间隔。
                login_pending = time.time() < float(interaction_state.get("login_pending_until") or 0.0)
                if (interactive_login and not auto_enter_done and not instance_ready
                        and not socket_connected and state in ("iframe_loaded", "login_required")
                        and (time.time() - loop_started_at > 6 or login_pending)
                        and time.time() - auto_enter_last_attempt > (2 if login_pending else 12)
                        # 用户刚在查看器里点击/输入时让路，避免自动跳转打断手动操作。
                        and time.time() - float(interaction_state.get("last_input") or 0.0) > 3):
                    auto_enter_last_attempt = time.time()
                    closed_popups = await try_close_popup_ads(page)
                    if closed_popups:
                        emit_event("auto_enter_phone", action="close_popup", selectors=closed_popups)
                    enter_result = await try_enter_first_phone(page)
                    enter_status = str(enter_result.get("status") or "")
                    if enter_status == "entered":
                        active_phone_id = str(enter_result.get("phoneId") or "")
                        session_url = str(enter_result.get("url") or "")
                        has_restorable_url = bool(session_url)
                        instance_ready_since = None
                        last_report = ""
                        last_emit = 0.0
                        last_reentry_attempt = 0.0
                        active_sockets.clear()
                        last_socket_activity = 0.0
                        last_platform_activity = 0.0
                        phone_last_visit[active_phone_id] = time.time()
                        auto_enter_done = True
                        emit_event(
                            "auto_enter_phone",
                            action="entered",
                            phoneId=active_phone_id,
                            phoneName=enter_result.get("phoneName") or "",
                            phones=enter_result.get("phones") or 0,
                        )
                        # 重新进入下一轮，让新页面的路由/WebSocket 状态立即生效。
                        continue
                    if enter_status == "already_entered":
                        auto_enter_done = True
                    elif enter_status in ("no_phones", "error"):
                        auto_enter_failures += 1
                        if auto_enter_failures == 1:
                            message = (
                                "登录成功，但账号名下暂无云手机"
                                if enter_status == "no_phones"
                                else "自动进入云手机失败：" + str(enter_result.get("message") or "未知错误")
                            )
                            emit_event("auto_enter_phone", action="failed", status=enter_status, message=message)
                        if auto_enter_failures >= 3:
                            auto_enter_done = True
                # 启动后首次进入在线状态：产生一次明确的巡检动作（两种模式都可见）。
                if not initial_check_done and state in ("websocket_active", "websocket_idle", "instance_ready"):
                    # auto 模式先等手机列表返回，避免多台账号被短暂按“独立”启动。
                    waiting_for_discovery = (
                        KEEPALIVE_MODE == "auto"
                        and not known_phones
                        and time.time() - loop_started_at < 15
                    )
                    if not waiting_for_discovery:
                        initial_check_done = True
                        emit_event("session_check", phoneId=active_phone_id or None, phoneStatus=phone_status, reason="startup")
                        if active_phone_id:
                            phone_last_visit[str(active_phone_id)] = time.time()
                        emit_event(
                            "keepalive_task",
                            phoneId=active_phone_id or None,
                            mode=effective_mode,
                            action="startup",
                            wsState=state,
                            phoneStatus=phone_status,
                        )
                # 轮换进入新云手机后，等页面就绪再记录一次该机的巡检动作。
                if rotation_check_phone and state in ("websocket_active", "websocket_idle", "instance_ready"):
                    emit_event("session_check", phoneId=rotation_check_phone, phoneStatus=phone_status, reason="rotation")
                    rotation_check_phone = ""

                # 后台多机保活状态（每台一个独立页面和 WebSocket）
                now = time.time()
                if keepalive_loops and known_phones and KEEPALIVE_MODE == "multi" and now - last_page_ensure >= 60:
                    # 后台页面崩溃/被关闭后，最多 60 秒自动补拉，不必等下一次列表刷新。
                    last_page_ensure = now
                    asyncio.create_task(ensure_phone_pages(
                        context,
                        known_phones,
                        active_phone_id,
                        phone_pages,
                        phone_activity,
                        instance_urls,
                        pages_lock,
                    ))
                background_statuses = []
                any_background_active = False
                for bg_phone_id, bg_page in list(phone_pages.items()):
                    activity = phone_activity.get(bg_phone_id) or {}
                    last_activity = activity.get("last_activity", 0.0)
                    closed = bg_page.is_closed()
                    background_active = bool(last_activity and now - last_activity <= 45)
                    if background_active:
                        any_background_active = True
                    has_socket = bool(activity.get("sockets"))
                    if closed:
                        ws_state = "closed"
                    elif background_active:
                        ws_state = "active"
                    elif has_socket:
                        ws_state = "idle"
                    else:
                        ws_state = "disconnected"
                    background_statuses.append({
                        "phoneId": bg_phone_id,
                        "isPrimary": False,
                        "wsState": ws_state,
                        "lastSocketActivity": int(last_activity) if last_activity else None,
                    })

                rotation_paused = now < rotation_pause_until
                rotation_next_at = 0 if rotation_paused else int(last_rotation + rotate_dwell_sec)
                message = {
                    "websocket_active": "检测到云手机画面连接活跃；该信号不等同于平台确认云机不会休眠",
                    "websocket_idle": "连接仍保持，当前无画面活动（静态画面属正常）",
                    "instance_ready": "已进入云手机页面（phoneId=%s）；页面保持打开即可保活，正在观察画面连接" % (active_phone_id or "未知"),
                    "iframe_loaded": "云手机画面已加载，等待连接建立",
                    "login_required": "等待在浏览器中完成登录并打开云手机",
                }[state]
                state_cn = {
                    "websocket_active": "连接活跃",
                    "websocket_idle": "已连接",
                    "instance_ready": "已进入云手机",
                    "iframe_loaded": "画面已加载",
                    "login_required": "等待登录",
                }.get(state, "未知状态")
                report_state = state
                report_message = message
                if state not in ("websocket_active", "websocket_idle") and any_background_active:
                    report_state = "websocket_active"
                    report_message = "名下 %d 台云手机保持连接；主控机状态：%s" % (len(phone_pages) + 1, state_cn)
                if report_state != last_report or now - last_emit >= 30:
                    emit(
                        report_state,
                        report_message,
                        lastSocketActivity=int(last_platform_activity) if last_platform_activity else None,
                        phoneId=active_phone_id or None,
                        phoneStatus=phone_status,
                        sessionCheckIntervalSec=session_check_interval,
                        backgroundPhones=len(phone_pages),
                        keepaliveMode=effective_mode,
                        rotationNextAt=rotation_next_at,
                        rotationPaused=rotation_paused,
                        rotationDwellSec=rotate_dwell_sec,
                        independentReentrySec=independent_reentry_sec,
                    )
                    last_report = report_state
                    last_emit = now
                primary_status = {
                    "phoneId": active_phone_id or "",
                    "isPrimary": True,
                    "wsState": state,
                    "lastSocketActivity": int(last_platform_activity) if last_platform_activity else None,
                    "lastVisitedAt": int(phone_last_visit.get(str(active_phone_id or ""), 0)) or None,
                }
                if now - last_phones_status >= 10:
                    last_phones_status = now
                    if effective_mode == "rotate":
                        phone_statuses = []
                        for phone in known_phones:
                            pid = str(phone.get("phoneId") or "")
                            if not pid:
                                continue
                            if pid == str(active_phone_id or ""):
                                phone_statuses.append(primary_status)
                            else:
                                phone_statuses.append({
                                    "phoneId": pid,
                                    "isPrimary": False,
                                    "wsState": "rotating",
                                    "lastSocketActivity": None,
                                    "lastVisitedAt": int(phone_last_visit.get(pid, 0)) or None,
                                })
                        if active_phone_id and not any(
                            item.get("phoneId") == str(active_phone_id) for item in phone_statuses
                        ):
                            phone_statuses.append(primary_status)
                        emit_event(
                            "phones_status",
                            phones=phone_statuses,
                            rotationMode=True,
                            keepaliveMode=effective_mode,
                            rotationCurrentPhoneId=active_phone_id or "",
                            rotationNextAt=rotation_next_at,
                            rotationPaused=rotation_paused,
                            rotationDwellSec=rotate_dwell_sec,
                            independentReentrySec=independent_reentry_sec,
                        )
                    else:
                        emit_event(
                            "phones_status",
                            phones=[primary_status] + background_statuses,
                            rotationMode=False,
                            keepaliveMode=effective_mode,
                            rotationNextAt=rotation_next_at,
                            rotationPaused=rotation_paused,
                            rotationDwellSec=rotate_dwell_sec,
                            independentReentrySec=independent_reentry_sec,
                        )
                # 已进入实例但没匹配到平台 WS 时，输出脱敏后的页面/帧/连接主机。
                # 只保留 origin，绝不写查询串或会话凭证。
                if instance_ready and (not socket_connected or not iframe_loaded) and time.time() - last_diag_emit >= 60:
                    last_diag_emit = time.time()
                    try:
                        page_title = (await page.title())[:80]
                    except Exception:
                        page_title = ""
                    # 留一张现场截图，便于直接看到平台弹窗/加载态（容器内 /tmp，不落 data）。
                    try:
                        await page.screenshot(path="/tmp/cloudphone-page-diag.png", full_page=False)
                    except Exception:
                        pass
                    frame_origins = sorted({describe_url_origin(frame.url) for frame in page.frames if frame.url})
                    has_chrome_error = any(
                        str(frame.url or "").startswith("chrome-error://")
                        for frame in page.frames
                    )
                    # 连续 3 分钟仍是 chrome-error 且无平台 WS：不再退出侧车。
                    # 退出侧车会让 Node 客户端重建整个浏览器，用户看到的是画面被
                    # “重启”；改为先关闭平台“连接异常”提示框，再重新进入云手机。
                    if not socket_connected and has_chrome_error:
                        diag_stuck_count += 1
                    else:
                        diag_stuck_count = 0
                    emit_event(
                        "page_diag",
                        page=describe_page_route(page.url),
                        title=page_title,
                        frames=frame_origins,
                        sockets=sorted({describe_url_origin(socket.url) for socket in active_sockets}),
                    )
                    if diag_stuck_count >= 3:
                        # 计数清零后再恢复：仍失败则 3 分钟后再次尝试，全程保持
                        # 同一个侧车/浏览器，绝不触发进程级重启。
                        diag_stuck_count = 0
                        if not probe_mode:
                            dismissed_selector = await try_dismiss_connection_error(page)
                            if dismissed_selector:
                                emit_event(
                                    "connection_error_dialog",
                                    action="dismissed",
                                    selector=dismissed_selector,
                                    phoneId=active_phone_id or None,
                                )
                            if has_restorable_url:
                                emit(
                                    "recovering",
                                    "云手机画面连续 3 分钟连接异常，已关闭提示并重新进入云手机"
                                    if dismissed_selector
                                    else "云手机画面连续 3 分钟连接异常，正在重新进入云手机",
                                    phoneId=active_phone_id or None,
                                )
                                active_sockets.clear()
                                last_socket_activity = 0.0
                                last_platform_activity = 0.0
                                last_reentry_attempt = 0.0
                                instance_ready_since = None
                                last_report = ""
                                last_emit = 0.0
                                try:
                                    await reenter_phone_page(page, session_url)
                                except Exception as error:
                                    emit("error", "连接异常后重新进入失败：" + str(error)[:160])
                                continue
                            emit(
                                "error",
                                "云手机画面连续 3 分钟连接异常，但没有可恢复的会话地址；请重新登录后再试",
                                phoneId=active_phone_id or None,
                            )
                # 平台连接异常提示框：先关闭解除遮罩，5 秒后仍无平台 WS 再主动重进。
                # 只关闭不重进，画面通常仍是断的；只重进不关闭，则可能看不到平台的
                # 自动重连机会。连续失败必须停下并上报，避免反复重进/顶号。
                current_phone_key = str(active_phone_id or "")
                if socket_connected:
                    diag_stuck_count = 0
                    # WS 仍在但平台可能弹出“连接异常”提示（查看器里会挡住画面）。
                    # 优先点「重试」，不重进、不重置 WS；最多 3 次。
                    if (not probe_mode) and (instance_ready or iframe_loaded):
                        if connection_error_recovery["dialogRetries"] < CONNECTION_ERROR_MAX_REENTRY_ATTEMPTS:
                            if now - connection_error_recovery["lastDismiss"] >= CONNECTION_ERROR_DIALOG_COOLDOWN_SEC:
                                connection_error_recovery["lastDismiss"] = now
                                dismissed_selector = await try_dismiss_connection_error(page, prefer_retry=True)
                                if dismissed_selector:
                                    connection_error_recovery["dialogRetries"] += 1
                                    emit_event(
                                        "connection_error_dialog",
                                        action="retry",
                                        selector=dismissed_selector,
                                        phoneId=active_phone_id or None,
                                    )
                                else:
                                    connection_error_recovery["dialogRetries"] = 0
                                    connection_error_recovery["dialogReported"] = False
                        elif (not connection_error_recovery["dialogReported"]
                                and now - escalation_last_reenter >= CONNECTION_ERROR_REENTRY_COOLDOWN_SEC):
                            # 【2026-11-19 用户要求】点「重试」预算耗尽后绝不重启云手机：
                            # 关闭提示框并重新进入云手机（按 60 秒重进冷却限速）。
                            connection_error_recovery["dialogReported"] = True
                            escalation_last_reenter = now
                            emit(
                                "error",
                                "云手机画面持续提示连接异常，已自动重试 %d 次；关闭提示并重新进入云手机"
                                % CONNECTION_ERROR_MAX_REENTRY_ATTEMPTS,
                                phoneId=active_phone_id or None,
                            )
                            dismissed_selector = await try_dismiss_connection_error(page)
                            if dismissed_selector:
                                emit_event(
                                    "connection_error_dialog",
                                    action="dismissed",
                                    selector=dismissed_selector,
                                    phoneId=active_phone_id or None,
                                )
                            emit(
                                "recovering",
                                "已关闭连接异常提示，正在重新进入云手机",
                                phoneId=active_phone_id or None,
                            )
                            active_sockets.clear()
                            last_socket_activity = 0.0
                            last_platform_activity = 0.0
                            last_reentry_attempt = 0.0
                            instance_ready_since = None
                            last_report = ""
                            last_emit = 0.0
                            try:
                                await reenter_phone_page(page, session_url)
                            except Exception as error:
                                emit("error", "连接异常后重新进入失败：" + str(error)[:160])
                            connection_error_recovery = {
                                "phoneId": current_phone_key,
                                "attempts": 0,
                                "lastDismiss": 0.0,
                                "dismissedAt": 0.0,
                                "lastReentry": now,
                                "reported": False,
                                "dialogRetries": 0,
                                "dialogReported": False,
                            }
                            continue
                    if connection_error_recovery["attempts"] or connection_error_recovery["reported"]:
                        connection_error_recovery = {
                            "phoneId": current_phone_key,
                            "attempts": 0,
                            "lastDismiss": 0.0,
                            "dismissedAt": 0.0,
                            "lastReentry": 0.0,
                            "reported": False,
                            "dialogRetries": 0,
                            "dialogReported": False,
                        }
                elif (not probe_mode) and (instance_ready or iframe_loaded):
                    if connection_error_recovery["phoneId"] != current_phone_key:
                        # 切换/轮换到另一台云手机后，上一台的失败计数不能沿用。
                        connection_error_recovery = {
                            "phoneId": current_phone_key,
                            "attempts": 0,
                            "lastDismiss": 0.0,
                            "dismissedAt": 0.0,
                            "lastReentry": 0.0,
                            "reported": False,
                            "dialogRetries": 0,
                            "dialogReported": False,
                        }
                    recovery = connection_error_recovery
                    if recovery["attempts"] < CONNECTION_ERROR_MAX_REENTRY_ATTEMPTS:
                        if now - recovery["lastDismiss"] >= CONNECTION_ERROR_DIALOG_COOLDOWN_SEC:
                            recovery["lastDismiss"] = now
                            dismissed_selector = await try_dismiss_connection_error(page)
                            if dismissed_selector:
                                recovery["dismissedAt"] = now
                                emit_event(
                                    "connection_error_dialog",
                                    action="dismissed",
                                    selector=dismissed_selector,
                                    phoneId=active_phone_id or None,
                                )
                        if (recovery["dismissedAt"]
                                and has_restorable_url
                                and now - recovery["dismissedAt"] >= CONNECTION_ERROR_RECOVER_GRACE_SEC
                                and now - recovery["lastReentry"] >= CONNECTION_ERROR_REENTRY_COOLDOWN_SEC):
                            recovery["attempts"] += 1
                            recovery["lastReentry"] = now
                            recovery["dismissedAt"] = 0.0
                            emit(
                                "recovering",
                                "云手机画面提示连接异常，正在重新进入（第 %d/%d 次）"
                                % (recovery["attempts"], CONNECTION_ERROR_MAX_REENTRY_ATTEMPTS),
                                phoneId=active_phone_id or None,
                            )
                            active_sockets.clear()
                            last_socket_activity = 0.0
                            last_platform_activity = 0.0
                            last_reentry_attempt = 0.0
                            instance_ready_since = None
                            last_report = ""
                            last_emit = 0.0
                            try:
                                await reenter_phone_page(page, session_url)
                            except Exception as error:
                                emit("error", "连接异常后重新进入失败：" + str(error)[:160])
                            continue
                    elif not recovery["reported"]:
                        recovery["reported"] = True
                        emit(
                            "error",
                            "云手机连续 %d 次重新进入仍提示连接异常；稍后自动关闭提示并重新进入（不重启云手机）"
                            % CONNECTION_ERROR_MAX_REENTRY_ATTEMPTS,
                            phoneId=active_phone_id or None,
                        )
                        # 【2026-11-19 用户要求】绝不重启云手机：重置预算继续自愈循环，
                        # 每次重进仍受 60 秒冷却限制，不会形成重进风暴。
                        connection_error_recovery = {
                            "phoneId": current_phone_key,
                            "attempts": 0,
                            "lastDismiss": 0.0,
                            "dismissedAt": 0.0,
                            "lastReentry": now,
                            "reported": False,
                            "dialogRetries": 0,
                            "dialogReported": False,
                        }
                # WS 未建立时先走页面自愈：点击 H5 自身的“重连 / 进入云机”入口，
                # 比直接 goto 更贴近真实用户操作，也不会拆掉已健康的连接。
                if (not probe_mode
                        and state in ("iframe_loaded", "login_required")
                        and time.time() - last_reentry_attempt >= REENTRY_CLICK_INTERVAL_SEC):
                    last_reentry_attempt = time.time()
                    clicked_selector = await try_click_reentry(page)
                    if clicked_selector:
                        emit_event("reentry_click", selector=clicked_selector, phoneId=active_phone_id or None)
                # 首次保存：WS 已连接，或已进入实例且本次运行确实观察到过平台 WS。
                # 进入实例后再等 10 秒，等 Cookie/localStorage 落定。
                # 周期性保存只允许在 WS 仍连接时进行，绝不能用“路由短暂匹配但已被
                # 踢下线”的未登录状态覆盖已保存的登录态。
                session_positive = state in ("websocket_active", "websocket_idle") or any_background_active
                if last_state_save == 0:
                    save_due = session_positive or (
                        instance_ready and session_verified_this_run and instance_ready_since
                        and time.time() - instance_ready_since >= 10
                    )
                else:
                    save_due = session_positive and time.time() - last_state_save >= 300
                if save_due and has_restorable_url and not probe_mode:
                    # 登录/进入后如果已捕获到该机的 auth，先单独加密保存 token。
                    # 这样“登录以后”即可记录，不必等下一轮定时重进。
                    emit_phone_session_if_ready(active_phone_id or "")
                    emit_event(
                        "session_saved",
                        storageState=await context.storage_state(),
                        sessionUrl=session_url,
                        phoneId=active_phone_id or "",
                    )
                    last_state_save = time.time()
                # 独立模式定时主动重新进入：平台若忽略后台 WS，仅靠常驻页面仍可能休眠。
                if (keepalive_loops
                        and effective_mode == "independent"
                        and independent_reentry_sec > 0
                        and now - last_independent_reentry >= independent_reentry_sec
                        and now >= rotation_pause_until
                        and state in ("websocket_active", "websocket_idle", "instance_ready")
                        and has_restorable_url):
                    last_independent_reentry = now
                    emit_event(
                        "keepalive_task",
                        phoneId=active_phone_id or None,
                        mode="independent",
                        action="reenter",
                        wsState=state,
                        phoneStatus=phone_status,
                        intervalSec=independent_reentry_sec,
                    )
                    emit("recovering", "独立保活：定时主动重新进入云手机", phoneId=active_phone_id or None)
                    active_sockets.clear()
                    last_socket_activity = 0.0
                    last_platform_activity = 0.0
                    last_reentry_attempt = 0.0
                    instance_ready_since = None
                    last_report = ""
                    last_emit = 0.0
                    try:
                        await reenter_phone_page(page, session_url)
                    except Exception as error:
                        emit("error", "独立保活重新进入失败：" + str(error)[:160])
                    if BLANK_RECONNECT_ENABLED:
                        # 重进后先等页面稳定，再复查是否白屏（见主循环末尾）。
                        blank_check_at = time.time() + BLANK_CHECK_WAIT_SEC
                        blank_first_seen = 0.0
                    last_session_check = time.time()
                if keepalive_loops and time.time() - last_session_check >= session_check_interval:
                    # 只在 WebSocket 确实没建立时恢复页面。websocket_idle 表示连接仍在，
                    # 此时刷新页面反而会拆掉健康的保活链路；首次登录尚未识别路由时也不刷新。
                    # 交互式重新登录期间，用户可能正在输入验证码；在本次运行观察到
                    # WebSocket 连接之前不做自动刷新，避免打断登录。
                    if (state in ("iframe_loaded", "login_required") and has_restorable_url
                            and not instance_ready
                            and (session_verified_this_run or not interactive_login)):
                        emit("recovering", "定时巡检发现页面未进入云手机，正在恢复已选云手机页面", phoneId=active_phone_id or None)
                        if effective_mode == "independent":
                            emit_event(
                                "keepalive_task",
                                phoneId=active_phone_id or None,
                                mode="independent",
                                action="recover",
                                wsState=state,
                                phoneStatus=phone_status,
                            )
                        active_sockets.clear()
                        last_socket_activity = 0.0
                        last_platform_activity = 0.0
                        last_reentry_attempt = 0.0
                        instance_ready_since = None
                        try:
                            await reenter_phone_page(page, session_url)
                        except Exception as error:
                            emit("error", "云手机页面恢复失败：" + str(error))
                    elif state in ("websocket_active", "websocket_idle", "instance_ready"):
                        emit_event("session_check", phoneId=active_phone_id or None, phoneStatus=phone_status, reason="interval")
                        if effective_mode == "independent":
                            if active_phone_id:
                                phone_last_visit[str(active_phone_id)] = time.time()
                            emit_event(
                                "keepalive_task",
                                phoneId=active_phone_id or None,
                                mode="independent",
                                action="interval",
                                wsState=state,
                                phoneStatus=phone_status,
                            )
                    last_session_check = time.time()
                # 独立单台重进后白屏 → 退出侧车，由 Node 走自动无头重连（保留登录态）。
                if (blank_check_at and BLANK_RECONNECT_ENABLED and not probe_mode
                        and keepalive_loops and effective_mode == "independent"
                        and time.time() >= blank_check_at):
                    white_ratio, black_ratio = await screenshot_blank_ratios(page)
                    white_blank = white_ratio is not None and white_ratio >= BLANK_SCREEN_RATIO
                    # 黑屏只在平台 WS 未建立时算异常：正常的深色游戏画面也可能
                    # 大面积近黑，不能仅凭颜色就拆掉健康会话。
                    black_blank = (
                        black_ratio is not None
                        and black_ratio >= BLANK_SCREEN_RATIO
                        and not socket_connected
                    )
                    if (white_blank or black_blank) and instance_ready:
                        if blank_first_seen <= 0.0:
                            blank_first_seen = time.time()
                            blank_check_at = time.time() + BLANK_CHECK_GAP_SEC
                            emit(
                                "recovering",
                                "独立重进后画面异常（白 %.0f%% / 黑 %.0f%%），%d 秒后复查"
                                % (
                                    (white_ratio or 0.0) * 100,
                                    (black_ratio or 0.0) * 100,
                                    BLANK_CHECK_GAP_SEC,
                                ),
                                phoneId=active_phone_id or None,
                            )
                        elif time.time() - blank_first_seen >= max(1, BLANK_CHECK_GAP_SEC - 1):
                            emit_event(
                                "blank_screen",
                                phoneId=active_phone_id or None,
                                whiteRatio=round(float(white_ratio or 0.0), 3),
                                blackRatio=round(float(black_ratio or 0.0), 3),
                                action="reconnect",
                                phoneStatus=phone_status,
                            )
                            emit(
                                "recovering",
                                "独立重进后持续异常画面，改为无头重连（保留登录状态）",
                                phoneId=active_phone_id or None,
                            )
                            blank_check_at = 0.0
                            break
                        else:
                            blank_check_at = time.time() + 1
                    else:
                        blank_check_at = 0.0
                        blank_first_seen = 0.0
                # 命令到达时立即唤醒；0.5 秒仅作为状态巡检的兜底节拍。
                # 先清事件再检查队列/停止标记，避免“清除瞬间到达”的命令丢失唤醒。
                wake_event.clear()
                if stop_requested.is_set():
                    break
                if not commands.empty():
                    continue
                try:
                    await asyncio.wait_for(wake_event.wait(), timeout=0.5)
                except asyncio.TimeoutError:
                    pass

            if slider_task is not None:
                slider_task.cancel()
                try:
                    await slider_task
                except asyncio.CancelledError:
                    pass
            background_task.cancel()
            try:
                await background_task
            except asyncio.CancelledError:
                pass
            if probe_state.get("active"):
                emit_event(
                    "probe_aborted",
                    requestId=probe_state.get("requestId"),
                    phoneId=probe_state.get("phoneId") or "",
                )
                probe_state.clear()
                probe_state.update({"active": False})
            # 停止/重启前做最后一次保存：容器重启、keeper 停止或用户关闭窗口时，
            # 尽量把最新的 Cookie/localStorage 落盘，减少“重启后回到登录页”。
            if last_report in ("websocket_active", "websocket_idle") and has_restorable_url:
                try:
                    # 巡检模式只保存 Cookie/localStorage，不把最后巡检的云手机
                    # 写回账号默认会话，避免巡检改变用户下次打开的那台。
                    save_url = startup_session_url if probe_mode else session_url
                    save_phone_id = "" if probe_mode else (active_phone_id or "")
                    if save_url:
                        emit_event(
                            "session_saved",
                            storageState=await context.storage_state(),
                            sessionUrl=save_url,
                            phoneId=save_phone_id,
                        )
                except Exception:
                    pass
            emit("stopped", "浏览器窗口已关闭，会话保活停止")
            return 0
    except Exception as error:
        emit("error", "浏览器保活进程异常：" + str(error))
        return 1
    finally:
        if browser:
            try:
                await browser.close()
            except Exception:
                pass


if __name__ == "__main__":
    try:
        sys.exit(asyncio.run(run()))
    except KeyboardInterrupt:
        emit("stopped", "收到停止信号，浏览器会话已关闭")