#!/usr/bin/env python3
"""咪咕快游云电脑启动侧车（Playwright）。

职责只有一件事：打开控制台，让用户登录并进入云电脑，抓取
mg-union-access 的 command 7 join 帧，交给 Node 后的原生保活。

输出协议（stdout，每行一个 JSON）：
  {"event":"browser_ready","url":...}
  {"event":"login_required"}
  {"event":"union_ws","url":...}
  {"event":"launch_ready","wsUrl":...,"joinFrame":"<base64>","capturedAt":...}
  {"event":"storage_state_saved"}
  {"event":"error","message":...}

安全：stdout 会包含带 token 的 wsUrl 和 join 帧，只供父进程读取；
不要把 stdout 直接写进普通日志。
"""

import argparse
import base64
import json
import os
import queue
import random
import secrets
import string
import sys
import threading
import time


def emit(payload):
    print(json.dumps(payload, ensure_ascii=False), flush=True)


# ---------- 画面会话续期 / 模拟真人操作（2026-10-28 / 2026-10-29）----------
#
# 背景：查看器打开后 Node 侧会停掉原生链的心跳/续期，会话完全交给页面。
# 平台会话 TTL 约 71.7 分钟（command 38 返回 4300000），而页面通常只在
# 建连时发一次 command 37。长时间挂机后会话到期，页面弹出
# 「游戏已退出 / 错误码 2007」。这里在页面自身的 union-access WebSocket 上
# 定期补发 command 37，并做退出检测，不另开连接、不触发顶号。
#
# 同一会话不能被刷新/重新进入：咪咕重新进入云电脑会重置桌面。因此防挂机不再
# 只按一次 F15，而是在页面内周期性产生平滑的鼠标移动、滚轮和安全功能键，由
# 云电脑前端通过 WebRTC 控制通道转发到远端，看起来就是真人在操作，且不触发
# 页面导航或重新 join。

FRAME_MAGIC = 0x0D
CMD_RENEW_REQ = 37

# 在页面脚本执行前包装 WebSocket，记住 mg-union-access 实例，供续期使用。
WS_CAPTURE_INIT = r"""
(() => {
  const Native = window.WebSocket;
  if (!Native || Native.__miguWrapped) return;
  const sockets = [];
  function Wrapped(url, protocols) {
    const ws = protocols === undefined ? new Native(url) : new Native(url, protocols);
    try { if (String(url).indexOf('mg-union-access') !== -1) sockets.push(ws); } catch (e) {}
    return ws;
  }
  Wrapped.prototype = Native.prototype;
  ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach(k => { Wrapped[k] = Native[k]; });
  Wrapped.__miguWrapped = true;
  window.WebSocket = Wrapped;
  window.__miguUnionSockets = sockets;
})();
"""

# 记录页面最近一次真实输入（noVNC 透传到 X 的输入、面板内点击/输入都会触发），
# 模拟操作发现人正在用画面时自动让路，避免和用户抢鼠标。
USER_ACTIVITY_INIT = r"""
(() => {
  if (window.__miguUserActivityHook) return;
  window.__miguUserActivityHook = true;
  const mark = () => { try { window.__miguLastInputAt = Date.now(); } catch (e) {} };
  ['pointerdown', 'pointermove', 'wheel', 'keydown', 'touchstart'].forEach((name) => {
    try { window.addEventListener(name, mark, { capture: true, passive: true }); } catch (e) {}
  });
})();
"""

RENEW_JS = r"""
(payload) => {
  const list = window.__miguUnionSockets || [];
  for (let i = list.length - 1; i >= 0; i--) {
    const ws = list[i];
    if (ws && ws.readyState === 1) {
      const bin = atob(payload);
      const arr = new Uint8Array(bin.length);
      for (let j = 0; j < bin.length; j++) arr[j] = bin.charCodeAt(j);
      ws.send(arr.buffer);
      return { ok: true, sockets: list.length };
    }
  }
  return { ok: false, sockets: list.length };
}
"""

PAGE_HEALTH_JS = r"""
() => {
  let text = '';
  try { text = document.body ? document.body.innerText : ''; } catch (e) {}
  const match = text.match(/错误码\s*[:：]?\s*(\d+)/);
  return {
    hasExit: text.indexOf('游戏已退出') !== -1
      || text.indexOf('游戏开小差了') !== -1
      || /错误码\s*[:：]?\s*(2007|99999)/.test(text),
    hasTip: text.indexOf('温馨提示') !== -1 && text.indexOf('继续游戏') !== -1,
    code: match ? match[1] : '',
    tail: text.slice(-260)
  };
}
"""

CLICK_TEXT_JS = r"""
(labels) => {
  const wanted = Array.isArray(labels) ? labels : [labels];
  const nodes = Array.from(document.querySelectorAll('button, [role="button"], a, div, span'));
  for (const el of nodes) {
    const text = (el.innerText || '').trim();
    if (wanted.indexOf(text) !== -1 && el.offsetParent !== null) {
      try { el.click(); return text; } catch (e) {}
    }
  }
  return '';
}
"""


# 模拟操作只使用不会触发危险动作的按键：F13~F15 基本无绑定，单独按
# Shift/Ctrl/Alt 也不产生命令。绝不把任意 env 值直接交给 keyboard.press。
ACTIVITY_SAFE_KEYS = frozenset({"F13", "F14", "F15", "Shift", "Control", "Alt"})


def viewport_size(page, fallback=(1280.0, 800.0)):
    """返回页面真实可视区尺寸。

    优先用 window.innerWidth/Height：有头 kiosk 的实际窗口可能和 Playwright
    默认 viewport 不一致，按 innerWidth 取安全区才不会把鼠标移到窗口外。
    """
    try:
        size = page.evaluate("() => ({ width: window.innerWidth, height: window.innerHeight })") or {}
        width = float(size.get("width") or 0)
        height = float(size.get("height") or 0)
        if width > 0 and height > 0:
            return width, height
    except Exception:
        pass
    try:
        size = page.viewport_size
        if size and size.get("width") and size.get("height"):
            return float(size["width"]), float(size["height"])
    except Exception:
        pass
    return float(fallback[0]), float(fallback[1])


def glide_mouse(page, start, target):
    """带加减速和轻微抖动的鼠标移动，接近真人轨迹。"""
    x0, y0 = start
    x1, y1 = target
    steps = random.randint(6, 12)
    for index in range(1, steps + 1):
        t = index / float(steps)
        eased = t * t * (3.0 - 2.0 * t)  # smoothstep：起步/收尾都慢
        x = x0 + (x1 - x0) * eased + random.uniform(-1.5, 1.5)
        y = y0 + (y1 - y0) * eased + random.uniform(-1.5, 1.5)
        page.mouse.move(x, y)
        page.wait_for_timeout(random.randint(25, 65))
    return float(x1), float(y1)


def last_user_input_at(page):
    """返回页面（含子 frame）最近一次真人输入的时间戳（毫秒），没有则 0。

    云电脑画面可能嵌在跨域 iframe 里，父页面的 window 收不到 pointermove，
    所以逐个 frame 取最大值。
    """
    latest = 0.0
    try:
        frames = list(page.frames)
    except Exception:
        frames = [page]
    for frame in frames:
        try:
            value = float(frame.evaluate("() => window.__miguLastInputAt || 0") or 0)
        except Exception:
            continue
        if value > latest:
            latest = value
    return latest


def simulate_user_activity(page, key="F15", click=False, wheel=True, pointer=None):
    """在当前云电脑画面内模拟一段真人操作，返回 (动作摘要, 新的鼠标位置)。

    只做无破坏性的动作：2~3 段平滑鼠标移动、轻微滚轮、安全功能键；点击默认
    关闭（MIGU_ACTIVITY_CLICK=1 才启用）。坐标限制在画面中部，避开底部任务栏
    和窗口标题栏。
    """
    started = time.time()
    width, height = viewport_size(page)
    left, right = width * 0.10, width * 0.90
    top, bottom = height * 0.12, height * 0.82
    center = (width / 2.0, height / 2.0)
    current = pointer or center
    # 窗口尺寸变化后旧坐标可能落在安全区外，从画面中心重新起步。
    if not (left <= current[0] <= right and top <= current[1] <= bottom):
        current = center
    moves = 0
    for _ in range(random.randint(2, 3)):
        target = (random.uniform(left, right), random.uniform(top, bottom))
        current = glide_mouse(page, current, target)
        moves += 1
        page.wait_for_timeout(random.randint(20, 80))
    wheeled = False
    if wheel and random.random() < 0.5:
        try:
            page.mouse.wheel(0, random.choice((-60, 60)))
            wheeled = True
        except Exception:
            pass
        page.wait_for_timeout(random.randint(30, 90))
    clicked = False
    if click:
        try:
            page.mouse.click(current[0], current[1])
            clicked = True
        except Exception:
            pass
        page.wait_for_timeout(random.randint(30, 90))
    key_ok = False
    try:
        page.keyboard.press(key)
        key_ok = True
    except Exception:
        pass
    return {
        "moves": moves,
        "wheel": wheeled,
        "clicked": clicked,
        "key": key if key_ok else "",
        "durationMs": int((time.time() - started) * 1000),
    }, current


def random_nonce(length=6):
    alphabet = string.ascii_letters + string.digits
    return "".join(secrets.choice(alphabet) for _ in range(length))


def _varint(value):
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            break
    return bytes(out)


def _field_bytes(num, data):
    return bytes([(num << 3) | 2]) + _varint(len(data)) + data


def _field_varint(num, value):
    return bytes([(num << 3) | 0]) + _varint(value)


def _field_fixed32(num, value):
    return bytes([(num << 3) | 5]) + int(value).to_bytes(4, "little")


def build_renew_frame(nonce=None, protocol_version=6):
    """构造 command 37 续期帧（与 app/migu/migu_protocol.js buildRenew 字节一致）。"""
    nonce = nonce or random_nonce()
    inner = _field_bytes(3, nonce.encode("utf-8"))
    f1 = _field_bytes(1, inner)
    f2 = _field_varint(2, 1)
    body = _field_bytes(3, f1 + f2)
    payload = _field_fixed32(2, protocol_version) + body
    return bytes([FRAME_MAGIC]) + CMD_RENEW_REQ.to_bytes(4, "little") + payload


def enter_fullscreen(page):
    """有头浏览器进入全屏（隐藏标签栏/地址栏），noVNC 只显示页面内容。"""
    try:
        session = page.context.new_cdp_session(page)
        info = session.send("Browser.getWindowForTarget")
        session.send("Browser.setWindowBounds", {
            "windowId": info["windowId"],
            "bounds": {"windowState": "fullscreen"},
        })
    except Exception:
        pass


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", default="https://www.migufun.com/middlepc/tabPage/1006")
    parser.add_argument("--cloud-url", default="")
    parser.add_argument("--timeout", type=int, default=240)
    parser.add_argument("--storage-state", default="")
    parser.add_argument("--save-storage-state", default="")
    parser.add_argument("--headless", action="store_true")
    parser.add_argument("--no-sandbox", action="store_true")
    parser.add_argument("--no-auto-enter", action="store_true")
    parser.add_argument("--keep-open", action="store_true")
    parser.add_argument("--stop-file", default="")
    return parser.parse_args()


def main():
    # Windows 控制台默认 GBK；父进程按 UTF-8 解析 JSON，必须显式统一。
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass

    args = parse_args()

    def _env_float(name, default):
        try:
            return float(os.environ.get(name) or default)
        except (TypeError, ValueError):
            return float(default)

    def _env_flag(name, default):
        raw = (os.environ.get(name) or "").strip().lower()
        if not raw:
            return bool(default)
        return raw in ("1", "true", "yes", "on")

    # 画面在线时的自维护参数（Node 侧此时不跑原生链，续期由页面 WS 完成）。
    renew_interval_sec = max(60.0, _env_float("MIGU_RENEW_INTERVAL_MS", 50 * 60 * 1000) / 1000.0)
    # 保活流编码参数：只影响 WebRTC 视频流的尺寸/帧率，不改变远端桌面分辨率。
    # 保活不需要高画质，降低编码尺寸/帧率可以显著减少 Chromium 解码 CPU。
    stream_width = max(320, int(_env_float("MIGU_STREAM_WIDTH", 640)))
    stream_height = max(240, int(_env_float("MIGU_STREAM_HEIGHT", 360)))
    stream_fps = max(1, min(30, int(_env_float("MIGU_STREAM_FPS", 12))))
    # 周期性模拟真人操作；旧 MIGU_ANTI_IDLE_SEC/KEY 继续兼容。0 表示关闭。
    activity_sec = max(0.0, _env_float(
        "MIGU_ACTIVITY_SEC", _env_float("MIGU_ANTI_IDLE_SEC", 300.0)
    ))
    activity_key = (
        os.environ.get("MIGU_ACTIVITY_KEY") or os.environ.get("MIGU_ANTI_IDLE_KEY") or "F15"
    ).strip()
    if activity_key not in ACTIVITY_SAFE_KEYS:
        activity_key = "F15"
    activity_click = _env_flag("MIGU_ACTIVITY_CLICK", False)
    activity_wheel = _env_flag("MIGU_ACTIVITY_WHEEL", True)
    # 最近多少秒内出现过真人输入就让路；必须小于 activity_sec，否则会被自己
    # 上一轮模拟产生的 pointermove 永久推迟。
    activity_quiet_sec = max(0.0, _env_float("MIGU_ACTIVITY_QUIET_SEC", 60.0))
    if activity_sec:
        # 自己上一轮模拟也会写 __miguLastInputAt；quiet 必须明显小于间隔，
        # 否则一旦配反就会永远等不到“安静”窗口。
        activity_quiet_sec = min(activity_quiet_sec, max(5.0, activity_sec * 0.5))
    page_health_sec = max(5.0, _env_float("MIGU_PAGE_HEALTH_SEC", 30))
    # 保数据策略：2007「游戏已退出」默认不自动点「重启」，只上报等待人工处理；
    # 「继续游戏」只是关闭提示、不新建会话，仍然自动点击。
    auto_restart = _env_flag("MIGU_AUTO_RESTART", False)
    # 「继续游戏」= 真正开始游戏会话。手动打开查看器时默认不自动点，
    # 由用户自己决定，避免把正在使用的会话顶掉并重启桌面；
    # 自动恢复（无人值守）时由 Node 侧显式传 1。
    auto_continue = _env_flag("MIGU_AUTO_CONTINUE", False)
    # 刷新页面会重新进入云电脑并重置现场；默认关闭，仅在用户明确接受重置时才开。
    auto_reload = _env_flag("MIGU_AUTO_RELOAD", False)

    try:
        from playwright.sync_api import sync_playwright
    except Exception as exc:  # pragma: no cover - 环境缺失时给出明确原因
        emit({"event": "error", "message": f"Playwright 未安装：{exc}"})
        return 2

    state = {
        "done": False,
        "ws_url": "",
        "join_frame": "",
        "login_notified": False,
        "auto_enter_attempts": {},
        "active_page": None,
        "stop": False,
        "last_console_emit": 0.0,
        "page_renew_seen": False,
        "game_exit_notified": False,
    }

    # 侧车诊断文件：续期/防挂机/退出检测结果只写本机 /tmp，供事后取证。
    diag_path = f"/tmp/migu-viewer-{os.getpid()}.log"

    def diag(event, **fields):
        try:
            line = {"ts": time.strftime("%F %T"), "event": event, **fields}
            with open(diag_path, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(line, ensure_ascii=False) + "\n")
        except Exception:
            pass
    started = time.time()
    deadline = started + max(10, args.timeout)

    # keep-open（查看画面）模式下，Node 通过 stdin 发送截图/点击/文本命令。
    cmd_queue = queue.Queue()
    if args.keep_open:
        def stdin_reader():
            try:
                for line in sys.stdin:
                    text = line.strip()
                    if not text:
                        continue
                    try:
                        cmd_queue.put(json.loads(text))
                    except Exception:
                        continue
            except Exception:
                pass
            cmd_queue.put({"command": "stop"})

        threading.Thread(target=stdin_reader, daemon=True).start()

    def has_cloud_page(pages):
        for candidate in pages:
            try:
                url = candidate.url or ""
            except Exception:
                continue
            if "gameplay" in url and "700000000" in url:
                return True
        return False

    def has_login_frame(pages):
        for candidate in pages:
            try:
                for frame in candidate.frames:
                    frame_url = frame.url or ""
                    if "passport" in frame_url or "/login" in frame_url or "signIn" in frame_url:
                        return True
            except Exception:
                continue
        return False

    def try_auto_enter(pages):
        """尽力点一次「进入/启动云电脑」。

        只点击精确文案，每个文案最多尝试 2 次；找不到/点不动就静默返回，
        用户仍可手动操作。绝不点击「联系客服」「购买」「续费」等危险入口。
        """
        if args.no_auto_enter:
            return False
        for page in pages:
            try:
                url = page.url or ""
            except Exception:
                continue
            if "migufun.com" not in url:
                continue
            texts = ["进入云电脑", "启动云电脑", "立即进入", "立即启动"]
            if "gameplay" in url or "game" in url.lower() or "cloud" in url.lower():
                texts += ["开始游戏", "启动游戏", "进入游戏", "立即玩", "进入", "启动"]
            for text in texts:
                if state["auto_enter_attempts"].get(text, 0) >= 2:
                    continue
                try:
                    locator = page.get_by_text(text, exact=True)
                    if locator.count() <= 0:
                        continue
                    first = locator.first
                    if not first.is_visible():
                        continue
                    state["auto_enter_attempts"][text] = state["auto_enter_attempts"].get(text, 0) + 1
                    first.click(timeout=1500)
                    emit({"event": "auto_enter", "text": text, "url": url})
                    return True
                except Exception:
                    continue
        return False

    def _on_console(msg):
        try:
            if msg.type not in ("error", "warning"):
                return
            now = time.time()
            if now - state.get("last_console_emit", 0.0) < 15:
                return
            state["last_console_emit"] = now
            emit({"event": "page_console", "level": msg.type, "text": (msg.text or "")[:300]})
            diag("page_console", level=msg.type, text=(msg.text or "")[:200])
        except Exception:
            pass

    def _on_page_error(err):
        try:
            emit({"event": "page_error", "message": str(err)[:300]})
            diag("page_error", message=str(err)[:200])
        except Exception:
            pass

    def make_frame_handler(ws):
        def on_framesent(payload):
            if isinstance(payload, (bytes, bytearray)):
                data = bytes(payload)
            else:
                data = str(payload).encode("utf-8", "ignore")
            if len(data) < 5 or data[0] != 0x0D:
                return
            command = int.from_bytes(data[1:5], "little")
            if command == CMD_RENEW_REQ and not state.get("page_renew_seen"):
                state["page_renew_seen"] = True
                emit({"event": "page_renew_observed"})
                diag("page_renew_observed")
            if state["done"] or command != 7:
                return
            state["done"] = True
            state["ws_url"] = ws.url
            state["join_frame"] = base64.b64encode(data).decode("ascii")
            # 必须先落盘登录态，再发 launch_ready：父进程收到事件后会立即收尾并
            # 删除临时目录，晚写会丢 storage state。
            if args.save_storage_state:
                try:
                    context.storage_state(path=args.save_storage_state)
                    emit({"event": "storage_state_saved"})
                except Exception as exc:
                    emit({"event": "error", "message": f"保存登录态失败：{exc}"})
            emit({
                "event": "launch_ready",
                "wsUrl": ws.url,
                "joinFrame": state["join_frame"],
                "capturedAt": int(time.time() * 1000),
            })

        return on_framesent

    def on_websocket(ws, owner_page):
        if "mg-union-access" not in ws.url:
            return
        state["active_page"] = owner_page
        emit({"event": "union_ws", "url": ws.url})
        try:
            ws.on("framesent", make_frame_handler(ws))
            ws.on("close", lambda: emit({"event": "union_ws_close", "url": ws.url}))
            ws.on("socketerror", lambda err: emit({
                "event": "union_ws_error",
                "url": ws.url,
                "message": str(err)[:200],
            }))
        except Exception as exc:  # pragma: no cover
            emit({"event": "error", "message": f"监听 WebSocket 帧失败：{exc}"})

    def attach(owner_page):
        try:
            state["active_page"] = owner_page
            owner_page.on("websocket", lambda ws: on_websocket(ws, owner_page))
            owner_page.on("console", _on_console)
            owner_page.on("pageerror", _on_page_error)
            owner_page.on("close", lambda: emit({"event": "page_closed", "url": owner_page.url}))
        except Exception:
            pass

    browser = None
    context = None
    try:
        with sync_playwright() as playwright:
            launch_args = []
            if args.no_sandbox:
                launch_args.append("--no-sandbox")
            if not args.headless:
                # 有头查看器/登录窗口用 kiosk 全屏：noVNC 只显示页面内容，不显示浏览器 UI
                launch_args.append("--kiosk")
            # Xvfb 下窗口可能被判为后台/遮挡，导致页面定时器与 WebRTC 被节流；
            # 长时间挂机时会表现为画面停止、会话被回收。
            launch_args.extend([
                "--disable-background-timer-throttling",
                "--disable-backgrounding-occluded-windows",
                "--disable-renderer-backgrounding",
            ])
            browser = playwright.chromium.launch(headless=bool(args.headless), args=launch_args)

            context_kwargs = {
                "locale": "zh-CN",
            }
            # 有头 + 全屏时不要固定 viewport，否则 Playwright 会把窗口拉回普通尺寸，
            # 标签栏/地址栏又会显示出来。
            if args.headless:
                context_kwargs["viewport"] = {"width": 1280, "height": 800}
            if args.storage_state and os.path.exists(args.storage_state):
                context_kwargs["storage_state"] = args.storage_state
            context = browser.new_context(**context_kwargs)
            # 保活降质：拦截页面自己的 /launch 请求，覆盖 desiredWidth/Height/maxFps。
            # launch 是明文 JSON；只改编码参数，不新建会话、不改远端桌面分辨率。
            stream_quality_state = {"logged": False}

            def _apply_stream_quality(route, request):
                try:
                    body = request.post_data
                    if body:
                        data = json.loads(body)
                        if isinstance(data, dict) and ("flowId" in data or "connectionType" in data):
                            data["desiredWidth"] = stream_width
                            data["desiredHeight"] = stream_height
                            data["maxFps"] = stream_fps
                            route.continue_(post_data=json.dumps(data))
                            if not stream_quality_state["logged"]:
                                stream_quality_state["logged"] = True
                                emit({
                                    "event": "stream_quality",
                                    "width": stream_width,
                                    "height": stream_height,
                                    "fps": stream_fps,
                                })
                                diag("stream_quality", width=stream_width,
                                     height=stream_height, fps=stream_fps)
                            return
                except Exception:
                    pass
                route.continue_()

            try:
                context.route("**/launch", _apply_stream_quality)
            except Exception as exc:
                emit({"event": "error", "message": f"应用保活流参数失败：{exc}"})
            # 必须在任何页面脚本之前注入，才能拿到页面自己创建的 union-access WebSocket。
            context.add_init_script(WS_CAPTURE_INIT)
            # 记录真人输入时间，供模拟操作让路使用。
            context.add_init_script(USER_ACTIVITY_INIT)
            try:
                browser.on("disconnected", lambda: emit({"event": "browser_disconnected"}))
            except Exception:
                pass

            context.on("page", attach)
            page = context.new_page()
            if not args.headless:
                enter_fullscreen(page)
            state["active_page"] = page
            attach(page)

            def pick_page():
                pg = state.get("active_page")
                if pg is not None:
                    try:
                        if not pg.is_closed():
                            return pg
                    except Exception:
                        pass
                for candidate in list(context.pages):
                    try:
                        if not candidate.is_closed():
                            state["active_page"] = candidate
                            return candidate
                    except Exception:
                        continue
                return page

            def activity_page_ready(pg):
                """模拟操作只在云电脑画面上执行。

                登录页、错误弹窗、自动恢复过程中不动鼠标，避免把真人登录流程
                或「重启/继续游戏」的点击搅乱。
                """
                try:
                    if pg.is_closed():
                        return False
                    url = (pg.url or "").lower()
                except Exception:
                    return False
                if "passport" in url or "/login" in url or "signin" in url:
                    return False
                if state.get("game_exit_notified") or int(state.get("dialog_clicks") or 0) > 0:
                    return False
                return True

            def handle_command(pg, cmd):
                action = cmd.get("command")
                request_id = cmd.get("requestId")
                try:
                    if action == "screenshot":
                        data = pg.screenshot(type="jpeg", quality=70)
                        size = pg.viewport_size or {"width": 1280, "height": 800}
                        emit({
                            "event": "screenshot",
                            "requestId": request_id,
                            "data": base64.b64encode(data).decode("ascii"),
                            "width": int(size.get("width", 1280)),
                            "height": int(size.get("height", 800)),
                        })
                    elif action == "click":
                        pg.mouse.click(float(cmd.get("x", 0)), float(cmd.get("y", 0)))
                        emit({"event": "ack", "requestId": request_id})
                    elif action == "swipe":
                        x1 = float(cmd.get("x1", 0))
                        y1 = float(cmd.get("y1", 0))
                        x2 = float(cmd.get("x2", 0))
                        y2 = float(cmd.get("y2", 0))
                        duration = max(60, min(1500, int(cmd.get("durationMs", 300) or 300)))
                        pg.mouse.move(x1, y1)
                        pg.mouse.down()
                        steps = max(2, min(20, duration // 50))
                        for step in range(1, steps + 1):
                            pg.mouse.move(
                                x1 + (x2 - x1) * step / steps,
                                y1 + (y2 - y1) * step / steps
                            )
                        pg.mouse.up()
                        emit({"event": "ack", "requestId": request_id})
                    elif action == "type":
                        pg.keyboard.type(str(cmd.get("text", ""))[:500])
                        emit({"event": "ack", "requestId": request_id})
                    elif action == "key":
                        key = str(cmd.get("key", ""))
                        allowed = {
                            "Enter", "Backspace", "Tab", "Escape", "Delete",
                            "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
                            "Home", "End", "PageUp", "PageDown", " "
                        }
                        if key not in allowed:
                            raise ValueError("不支持的按键")
                        pg.keyboard.press(key)
                        emit({"event": "ack", "requestId": request_id})
                    elif action == "stop":
                        state["stop"] = True
                        emit({"event": "ack", "requestId": request_id})
                    else:
                        raise ValueError("未知命令")
                except Exception as exc:
                    emit({"event": "command_error", "requestId": request_id, "message": str(exc)})

            def process_commands(pg, wait_ms=200):
                try:
                    cmd = cmd_queue.get(timeout=max(0.02, wait_ms / 1000.0))
                except queue.Empty:
                    cmd = None
                if cmd is not None:
                    handle_command(pg, cmd)
                    try:
                        pg.wait_for_timeout(30)
                    except Exception:
                        pass
                else:
                    try:
                        pg.wait_for_timeout(wait_ms)
                    except Exception:
                        pass

            try:
                page.goto(args.url, wait_until="domcontentloaded", timeout=60000)
            except Exception as exc:
                emit({"event": "error", "message": f"打开咪咕控制台失败：{exc}"})
                return 2

            emit({"event": "browser_ready", "url": page.url})
            if not args.storage_state and not state["login_notified"]:
                emit({"event": "login_required"})
                state["login_notified"] = True

            last_auto_enter = 0.0
            navigated_cloud = False
            cloud_nav_attempts = 0
            last_cloud_nav = 0.0
            while time.time() < deadline and not state["done"] and not state.get("stop"):
                if args.stop_file and os.path.exists(args.stop_file):
                    state["stop"] = True
                    break
                # 登录 iframe / 新窗口可能不改变主页面 URL；同时检查所有页面。
                for candidate in list(context.pages):
                    try:
                        url = candidate.url or ""
                    except Exception:
                        continue
                    if not state["login_notified"] and (
                        "passport" in url or "/login" in url or "signIn" in url
                    ):
                        emit({"event": "login_required"})
                        state["login_notified"] = True
                # 登录成功后直接导航到云电脑页面，避免停在控制台首页。
                # 如果首次导航被重定向到 passport，登录完成后再试，最多 3 次。
                if args.cloud_url and not navigated_cloud and time.time() - started > 5:
                    if has_cloud_page(context.pages):
                        navigated_cloud = True
                    elif cloud_nav_attempts < 3 and time.time() - last_cloud_nav > 12:
                        blocked = has_login_frame(context.pages) or any(
                            ("passport" in (candidate.url or ""))
                            or ("/login" in (candidate.url or ""))
                            or ("signIn" in (candidate.url or ""))
                            for candidate in list(context.pages)
                        )
                        if not blocked:
                            cloud_nav_attempts += 1
                            last_cloud_nav = time.time()
                            try:
                                page.goto(args.cloud_url, wait_until="domcontentloaded", timeout=60000)
                                after_url = page.url or ""
                                if has_cloud_page(context.pages):
                                    navigated_cloud = True
                                emit({"event": "cloud_nav", "url": after_url})
                            except Exception as exc:
                                emit({"event": "cloud_nav_error", "message": str(exc)})

                # 登录成功后，尽力自动进入云电脑；失败则由用户手动点击。
                if time.time() - last_auto_enter > 2.5:
                    if try_auto_enter(list(context.pages)):
                        last_auto_enter = time.time()
                # 登录阶段也处理画面查看命令，内置查看器才能看到并操作登录页。
                process_commands(pick_page(), 300)

            if not state["done"]:
                if state.get("stop") or (args.stop_file and os.path.exists(args.stop_file)):
                    return 0
                emit({"event": "error", "message": "超时：请登录咪咕账号并进入『我的云电脑』→ 启动/进入云电脑"})
                return 2

            if args.save_storage_state:
                try:
                    context.storage_state(path=args.save_storage_state)
                    emit({"event": "storage_state_saved"})
                except Exception as exc:
                    emit({"event": "error", "message": f"保存登录态失败：{exc}"})

            # 查看画面模式：浏览器保持打开，由页面自身维持 WebRTC 与心跳；
            # Node 通过 stop-file 通知关闭，关闭后 MiguClient 再恢复原生心跳。
            if args.keep_open:
                emit({
                    "event": "viewer_ready",
                    "wsUrl": state.get("ws_url", ""),
                    "joinFrame": state.get("join_frame", ""),
                })
                # 首次续期提前到 60 秒（便于确认页面 WS 可写），之后按 renew_interval_sec。
                first_renew_delay = min(60.0, renew_interval_sec)
                last_renew = time.time() - (renew_interval_sec - first_renew_delay)
                last_health = 0.0
                # 首次模拟操作在 60 秒内发生，尽快坐实“有人使用”，之后按
                # activity_sec 随机浮动；activity_sec=0 表示关闭。
                next_activity_at = time.time() + (min(activity_sec, 60.0) if activity_sec else 0.0)
                activity_pointer = None
                while not state.get("stop"):
                    if args.stop_file and os.path.exists(args.stop_file):
                        break
                    if not browser.is_connected():
                        emit({"event": "error", "message": "咪咕画面浏览器已断开"})
                        diag("browser_disconnected")
                        return 2
                    pg = pick_page()
                    try:
                        page_closed = pg.is_closed()
                    except Exception:
                        page_closed = True
                    if page_closed:
                        emit({"event": "error", "message": "咪咕画面页面已关闭"})
                        diag("page_closed")
                        return 2
                    process_commands(pg, 200)
                    now = time.time()

                    # 1) 画面会话续期：在页面自己的 union-access WS 上补发 command 37。
                    if now - last_renew >= renew_interval_sec:
                        last_renew = now
                        payload = base64.b64encode(build_renew_frame()).decode("ascii")
                        try:
                            result = pg.evaluate(RENEW_JS, payload)
                            ok = bool(result and result.get("ok"))
                        except Exception as exc:
                            ok = False
                            result = {"error": str(exc)[:160]}
                        emit({"event": "union_renew", "ok": ok, "detail": result})
                        diag("union_renew", ok=ok, detail=result)

                    # 2) 模拟真人操作：周期性在同一画面内移动鼠标/滚轮/按安全键，
                    # 避免平台按“无操作”回收会话。不刷新、不导航、不重新 join。
                    if activity_sec and now >= next_activity_at:
                        next_activity_at = now + activity_sec * random.uniform(0.8, 1.2)
                        user_recently_active = False
                        if activity_quiet_sec:
                            try:
                                last_input = last_user_input_at(pg)
                                user_recently_active = (
                                    last_input > 0
                                    and (time.time() * 1000.0 - last_input) < activity_quiet_sec * 1000.0
                                )
                            except Exception:
                                user_recently_active = False
                        if user_recently_active:
                            # 真人正在操作画面，本次不打扰；稍后再看。
                            next_activity_at = now + min(activity_sec, 60.0)
                            diag("activity_skipped", reason="user_active")
                        elif not activity_page_ready(pg):
                            next_activity_at = now + min(activity_sec, 60.0)
                            diag("activity_skipped", reason="page_not_ready")
                        else:
                            try:
                                report, activity_pointer = simulate_user_activity(
                                    pg,
                                    key=activity_key,
                                    click=activity_click,
                                    wheel=activity_wheel,
                                    pointer=activity_pointer,
                                )
                                state["activity_count"] = int(state.get("activity_count") or 0) + 1
                                emit({"event": "activity", "ok": True, **report})
                                diag("activity", **report)
                            except Exception as exc:
                                emit({"event": "activity", "ok": False, "message": str(exc)[:120]})
                                diag("activity_failed", message=str(exc)[:120])

                    # 3) 弹窗恢复：游戏退出(2007)、游戏开小差(99999)、温馨提示(继续游戏)。
                    if now - last_health >= page_health_sec:
                        last_health = now
                        try:
                            health = pg.evaluate(PAGE_HEALTH_JS) or {}
                        except Exception:
                            health = {}
                        action = ""
                        if health.get("hasExit"):
                            action = "重启"
                        elif health.get("hasTip"):
                            action = "继续游戏"
                        if action:
                            clicked = ""
                            # 「继续游戏」只是关闭提示，不新建会话，始终允许；
                            # 「重启」会新开会话并重置桌面，保数据策略下默认不点。
                            should_click = (
                                auto_restart if action == "重启"
                                else (auto_continue and action == "继续游戏")
                            )
                            if should_click:
                                try:
                                    clicked = str(pg.evaluate(CLICK_TEXT_JS, [action]) or "")
                                except Exception:
                                    clicked = ""
                                if not clicked:
                                    try:
                                        locator = pg.get_by_text(action, exact=True)
                                        if locator.count() > 0:
                                            locator.last.click(timeout=1500)
                                            clicked = action
                                    except Exception:
                                        clicked = ""
                            attempts = int(state.get("dialog_clicks") or 0) + 1
                            state["dialog_clicks"] = attempts
                            tail = str(health.get("tail") or "")[:200]
                            code = str(health.get("code") or "")
                            if clicked or not state.get("game_exit_notified"):
                                emit({
                                    "event": "game_exit",
                                    "code": code,
                                    "action": action,
                                    "clickedRestart": bool(clicked),
                                    "tail": tail,
                                })
                                diag("game_exit", code=code, action=action, clicked=bool(clicked), tail=tail)
                                state["game_exit_notified"] = True
                            # 刷新页面会重新进入云电脑并重置现场，因此默认不做；只有
                            # 显式设置 MIGU_AUTO_RELOAD=1 且重启多次仍无望时才兜底。
                            if (action == "重启" and attempts >= 4
                                    and auto_reload and not state.get("dialog_reloaded")):
                                try:
                                    pg.reload(wait_until="domcontentloaded", timeout=60000)
                                    state["dialog_reloaded"] = True
                                    state["dialog_reloaded_at"] = time.time()
                                    state["auto_enter_attempts"] = {}
                                    emit({
                                        "event": "recovering",
                                        "message": "「游戏已退出/游戏开小差」重启多次未恢复，已刷新画面页面",
                                    })
                                    diag("dialog_reload", code=code, attempts=attempts)
                                except Exception as exc:
                                    diag("dialog_reload_failed", message=str(exc)[:120])
                            if clicked:
                                # 重启后重新计时，并继续观察下一个弹窗。
                                last_renew = now
                                next_activity_at = now + (
                                    min(activity_sec, 60.0) if activity_sec else 0.0
                                )
                                time.sleep(1)
                        else:
                            state["game_exit_notified"] = False
                            state["dialog_clicks"] = 0
                            state["dialog_reloaded"] = False
                    # 刷新后尽力重新进入云电脑（只点安全的进入文案，每个最多 2 次）。
                    if (state.get("dialog_reloaded")
                            and now - float(state.get("last_auto_enter_after_reload") or 0.0) >= 5):
                        state["last_auto_enter_after_reload"] = now
                        try_auto_enter(list(context.pages))

            # 让 launch_ready 先落盘，再关闭浏览器
            try:
                page.wait_for_timeout(300)
            except Exception:
                pass
            return 0
    finally:
        try:
            if context is not None:
                context.close()
        except Exception:
            pass
        try:
            if browser is not None:
                browser.close()
        except Exception:
            pass


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
