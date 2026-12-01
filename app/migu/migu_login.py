#!/usr/bin/env python3
"""咪咕 union-passport 面板内登录驱动。

不把浏览器窗口交给用户：后台用 Playwright 打开 passport 登录页，
仪表盘通过命令拿二维码 / 提交手机密码 / 轮询状态；登录成功后导出
Playwright storage_state，后续查看/启动直接复用登录态。

输出事件（stdout，每行 JSON）：
  login_ready / qr / qr_status / qr_success / qr_expired
  captcha / password_status / login_done / error

命令（stdin，每行 JSON）：
  {"command":"qr_start"}
  {"command":"qr_poll"}
  {"command":"password_login","phone":"...","password":"...","captcha":"..."}
  {"command":"status"}
  {"command":"stop"}
"""

import argparse
import base64
import json
import os
import queue
import sys
import threading
import time
import urllib.parse


# 微信扫码二维码有效期约 5 分钟；留 1 分钟余量提示刷新。
WECHAT_QR_TTL_SEC = 240


def emit(payload):
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def enter_fullscreen(page):
    """有头登录窗口进入全屏（隐藏标签栏/地址栏），noVNC 只显示页面内容。"""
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
    parser.add_argument("--login-url", required=True)
    parser.add_argument("--callback-url", required=True)
    parser.add_argument("--save-storage-state", required=True)
    parser.add_argument("--stop-file", default="")
    parser.add_argument("--timeout", type=int, default=600)
    parser.add_argument("--headless", action="store_true")
    parser.add_argument("--no-sandbox", action="store_true")
    return parser.parse_args()


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass

    args = parse_args()

    try:
        from playwright.sync_api import sync_playwright
    except Exception as exc:
        emit({"event": "error", "message": f"Playwright 未安装：{exc}"})
        return 2

    cmd_queue = queue.Queue()
    stop_flag = {"stop": False}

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

    def handle_command(page, cmd):
        action = cmd.get("command")
        request_id = cmd.get("requestId")
        try:
            if action == "wechat_qr":
                # 在 passport 登录页内使用官方微信组件（WxLogin 内嵌 iframe）：
                # 扫码确认后微信会把「顶层窗口」跳转到 wechatWebLogin，passport
                # 再回跳 migufun loginResult。独立标签页打开 qrconnect 时，扫码后
                # 只会停在 wechatWebLogin 空白页，passport 侧不会完成登录。
                refresh = bool(cmd.get("refresh"))
                cached = state.get("wechat_qr")
                if (
                    cached
                    and not refresh
                    and time.time() - cached.get("ts", 0) < WECHAT_QR_TTL_SEC
                    and state.get("wechat_active")
                ):
                    emit({
                        "event": "wechat_qr",
                        "requestId": request_id,
                        "image": cached["image"],
                        "cached": True,
                        "expiresInMs": int(max(0, WECHAT_QR_TTL_SEC - (time.time() - cached["ts"])) * 1000),
                    })
                else:
                    frame = open_wechat_widget(page)
                    qr_src = frame.eval_on_selector(
                        'img[src*="/connect/qrcode/"]',
                        "e => e.src",
                    )
                    if not qr_src:
                        raise ValueError("未找到微信二维码图片")
                    response = context.request.get(qr_src, timeout=20000)
                    image = response.body()
                    ctype = (response.headers or {}).get("content-type", "image/png")
                    if "jpeg" in ctype or "jpg" in ctype:
                        mime = "image/jpeg"
                    else:
                        mime = "image/png"
                    data_url = f"data:{mime};base64," + base64.b64encode(image).decode("ascii")
                    state["wechat_qr"] = {"image": data_url, "ts": time.time()}
                    emit({
                        "event": "wechat_qr",
                        "requestId": request_id,
                        "image": data_url,
                        "cached": False,
                        "expiresInMs": WECHAT_QR_TTL_SEC * 1000,
                    })
            elif action == "qr_start":
                result = page.evaluate(
                    """async () => {
                        const r = await fetch('https://passport.migu.cn/api/qrcWeb/qrcLogin?sourceid=206071', {credentials:'include'});
                        return await r.json();
                    }"""
                )
                body = result.get("result") or {}
                state["qr_sessionid"] = body.get("qrc_sessionid") or ""
                emit({
                    "event": "qr",
                    "requestId": request_id,
                    "qrcUrl": body.get("qrcUrl") or "",
                    "qrcSessionid": state["qr_sessionid"],
                    "status": result.get("status"),
                })
            elif action == "qr_poll":
                session_id = state.get("qr_sessionid") or ""
                if not session_id:
                    # 微信扫码模式：微信组件自己完成跳转，这里只按页面状态回报。
                    status, message = wechat_status(context)
                    emit({
                        "event": "qr_status",
                        "requestId": request_id,
                        "status": status,
                        "message": message,
                    })
                    return
                result = page.evaluate(
                    """async (sid) => {
                        const url = 'https://passport.migu.cn/api/qrcWeb/qrcquery?sourceid=206071&qrc_sessionid=' + encodeURIComponent(sid);
                        const r = await fetch(url, {credentials:'include'});
                        return await r.json();
                    }""",
                    session_id,
                )
                status = result.get("status")
                emit({
                    "event": "qr_status",
                    "requestId": request_id,
                    "status": status,
                    "message": result.get("message") or "",
                    "resultKeys": sorted((result.get("result") or {}).keys()),
                })
                if status == 2000:
                    complete_qr_login(page, result.get("result") or {})
                    emit({"event": "qr_success", "requestId": request_id, "resultKeys": sorted((result.get("result") or {}).keys())})
                elif status == 4072:
                    emit({"event": "qr_expired", "requestId": request_id})
            elif action == "password_login":
                do_password_login(page, cmd)
                emit({"event": "password_status", "requestId": request_id, "message": "已提交登录请求"})
            elif action == "sms_send":
                do_sms_request(page, cmd)
                emit({
                    "event": "sms_status",
                    "requestId": request_id,
                    "message": state.get("sms_status", ""),
                })
            elif action == "sms_login":
                do_sms_login(page, cmd)
                emit({
                    "event": "sms_status",
                    "requestId": request_id,
                    "message": state.get("sms_status", ""),
                })
            elif action == "status":
                emit({
                    "event": "status",
                    "requestId": request_id,
                    "url": page.url,
                    "loggedIn": is_logged_in(context),
                    "smsStatus": state.get("sms_status", ""),
                })
            elif action == "stop":
                stop_flag["stop"] = True
            else:
                raise ValueError("未知命令")
        except Exception as exc:
            emit({"event": "command_error", "requestId": request_id, "message": str(exc)})

    state = {
        "qr_sessionid": "",
        "login_done": False,
        # 微信扫码：二维码由 passport 登录页内嵌的 WxLogin 组件生成，扫码后
        # 微信会跳转顶层窗口完成 passport -> migufun 登录，不能再另开标签页。
        "wechat_active": False,
        "wechat_frame": None,
        "wechat_qr": None,
    }

    def sanitize_url(url):
        # 只保留 host/path 和查询参数名，避免 userId/userToken/code 等落日志。
        try:
            parsed = urllib.parse.urlparse(url or "")
            return {
                "host": (parsed.hostname or "").lower(),
                "path": parsed.path or "",
                "query": sorted(urllib.parse.parse_qs(parsed.query).keys()),
            }
        except Exception:
            return {"host": "", "path": "", "query": []}

    def page_snapshot(context):
        pages = []
        for item in context.pages:
            try:
                pages.append(sanitize_url(item.url))
                for frame in item.frames:
                    if frame is item.main_frame:
                        continue
                    entry = sanitize_url(frame.url)
                    if entry["host"]:
                        pages.append(entry)
            except Exception:
                continue
        return pages

    def wechat_status(context):
        """按页面跳转判断微信扫码进度（不返回任何 token）。"""
        for item in context.pages:
            try:
                url = item.url or ""
            except Exception:
                continue
            host = (urllib.parse.urlparse(url).hostname or "").lower()
            if "migufun.com" in host:
                return 2000, "登录已完成，正在打开云电脑…"
            if "wechatwebLogin" in url.lower():
                return 2000, "扫码已确认，正在完成登录…"
        if not state.get("wechat_active"):
            return 4074, "等待生成二维码…"
        cached = state.get("wechat_qr") or {}
        if time.time() - cached.get("ts", 0) > WECHAT_QR_TTL_SEC:
            return 4072, "二维码已过期，请刷新"
        return 4074, "等待微信扫码…"

    def open_wechat_widget(page):
        """在 passport 登录页内打开官方微信扫码组件，返回内嵌二维码的 frame。"""
        if "passport.migu.cn" not in (page.url or ""):
            page.goto(args.login_url, wait_until="domcontentloaded", timeout=60000)
            page.wait_for_timeout(800)
        state["wechat_active"] = False
        state["wechat_frame"] = None
        state["wechat_qr"] = None
        # 微信协议勾选：直接置位，避免点击时弹协议对话框挡住二维码。
        try:
            page.evaluate(
                "() => { const el = document.getElementById('J_mobileReadPrivacy'); if (el) el.value = '1'; }"
            )
        except Exception:
            pass
        # 清掉旧组件，防止界面上残留的旧二维码仍可被扫（扫了也不会回调）。
        try:
            page.evaluate(
                """() => {
                    const back = document.getElementById('J_WeixinQrcodeBack');
                    if (back) back.click();
                    const box = document.getElementById('J_WeixinQrcode_container');
                    if (box) box.innerHTML = '';
                }"""
            )
            page.wait_for_timeout(300)
        except Exception:
            pass
        # 等页面脚本绑定完微信入口；domcontentloaded 后直接点会点空。
        ready_deadline = time.time() + 20
        while time.time() < ready_deadline:
            try:
                if page.evaluate("() => !!(window.jQuery && document.getElementById('J_WeixinLogin'))"):
                    break
            except Exception:
                pass
            page.wait_for_timeout(300)
        # 【2026-10-27 线上实测】res.wx.qq.com 的 wxLogin.js 在该容器内约 20% 概率
        # ERR_TIMED_OUT（DNS 在 A/AAAA 与多个 CDN IP 间波动）。此时 window.WxLogin
        # 未定义，点击只会展开空白浮层。这里在 SDK 未就绪时重载页面再试，
        # 最多 4 次点击机会、总窗口 45 秒，保证偶发网络抖动可以自愈。
        deadline = time.time() + 45
        frame = None
        attempts = 0
        last_reload = 0.0
        while time.time() < deadline and frame is None:
            sdk_ready = False
            try:
                sdk_ready = page.evaluate(
                    "() => typeof window.WxLogin === 'function' && !!document.getElementById('J_WeixinLogin')"
                )
            except Exception:
                sdk_ready = False
            if not sdk_ready:
                # SDK 未加载：节流重载（最多每 3 秒一次），重新走 DNS/连接
                if time.time() - last_reload > 3:
                    last_reload = time.time()
                    try:
                        page.reload(wait_until="domcontentloaded", timeout=60000)
                        page.wait_for_timeout(1200)
                    except Exception:
                        page.wait_for_timeout(500)
                else:
                    page.wait_for_timeout(300)
                continue
            if attempts >= 4:
                break
            attempts += 1
            try:
                page.evaluate(
                    """() => {
                        // 页面脚本初始化会把协议标记重置为 0；必须在点击前再置位，
                        // 否则点击只会弹出协议对话框，微信二维码永远不出现。
                        const agree = document.getElementById('J_mobileReadPrivacy');
                        if (agree) agree.value = '1';
                        const el = document.getElementById('J_WeixinLogin');
                        if (el) el.click();
                    }"""
                )
            except Exception as exc:
                raise ValueError(f"打开微信登录失败：{exc}")
            # 点击后给组件最多 5 秒创建 iframe，再决定是否重试点击。
            for _ in range(25):
                try:
                    for candidate in page.frames:
                        if "open.weixin.qq.com/connect/qrconnect" in (candidate.url or ""):
                            frame = candidate
                            break
                except Exception:
                    frame = None
                if frame is not None:
                    break
                page.wait_for_timeout(200)
        if frame is None:
            # 加载失败也要收起浮层，否则密码/短信页签会被透明浮层挡住无法点击
            close_wechat_overlay(page)
            raise ValueError("微信二维码加载超时")
        try:
            # 二维码图片节点先于可见性出现，等 attached 即可。
            frame.wait_for_selector('img[src*="/connect/qrcode/"]', state="attached", timeout=30000)
        except Exception as exc:
            raise ValueError(f"未找到微信二维码：{exc}")
        state["wechat_frame"] = frame
        state["wechat_active"] = True
        return frame

    def is_logged_in(context):
        for page in context.pages:
            try:
                url = page.url or ""
                parsed = urllib.parse.urlparse(url)
                host = (parsed.hostname or "").lower()
                # passport 页面自身的 callbackURL 查询里也包含 loginResult.html，
                # 必须先限定 migufun 域名，避免刚打开登录页就误判为已登录。
                if "migufun.com" not in host:
                    continue
                if parsed.path.endswith("/loginResult.html"):
                    return True
                query = urllib.parse.parse_qs(parsed.query)
                if query.get("userId") and query.get("userToken"):
                    return True
                try:
                    if page.evaluate("() => !!localStorage.getItem('userId') && !!localStorage.getItem('userToken')"):
                        return True
                except Exception:
                    pass
            except Exception:
                continue
        return False

    def save_login(context):
        if state["login_done"]:
            return
        try:
            # migufun loginResult 页会再把 userId/userToken 写进 localStorage，
            # 立刻导出可能只拿到 cookie；等它落盘后再导出。
            for item in context.pages:
                try:
                    host = (urllib.parse.urlparse(item.url).hostname or "").lower()
                except Exception:
                    continue
                if "migufun.com" in host:
                    item.wait_for_timeout(1500)
                    break
            context.storage_state(path=args.save_storage_state)
            # 若 migufun 的 localStorage 仍为空，最多再等 4 秒重试。
            for _ in range(4):
                try:
                    with open(args.save_storage_state, "r", encoding="utf-8") as handle:
                        snapshot = json.load(handle)
                except Exception:
                    snapshot = {}
                origins = snapshot.get("origins") or []
                migu_origins = [
                    origin for origin in origins
                    if "migufun.com" in (origin.get("origin") or "")
                ]
                if not migu_origins or any(origin.get("localStorage") for origin in migu_origins):
                    break
                time.sleep(1)
                context.storage_state(path=args.save_storage_state)
            state["login_done"] = True
            emit({"event": "login_done"})
        except Exception as exc:
            emit({"event": "error", "message": f"保存登录态失败：{exc}"})

    def complete_qr_login(page, result):
        # QR 扫码成功后优先使用服务端返回的跳转地址；否则回到回调页，
        # 由 passport 会话/回调参数完成 migufun 站点登录。
        redirect = result.get("redirectUrl") or result.get("redirectURL") or ""
        if redirect:
            try:
                page.goto(redirect, wait_until="domcontentloaded", timeout=60000)
                return
            except Exception as exc:
                emit({"event": "qr_status", "message": f"跳转扫码结果失败：{exc}"})
        user_id = result.get("userId") or ""
        user_token = result.get("userToken") or ""
        callback = args.callback_url
        if user_id or user_token:
            sep = "&" if "?" in callback else "?"
            callback += f"{sep}userId={urllib.parse.quote(str(user_id))}&userToken={urllib.parse.quote(str(user_token))}"
        try:
            page.goto(callback, wait_until="domcontentloaded", timeout=60000)
        except Exception as exc:
            emit({"event": "qr_status", "message": f"打开登录回调失败：{exc}"})
        # 若回调页没有带回 userId/userToken，再回登录页；passport 已认证时
        # 通常会直接 302 到带用户信息的回调地址。
        try:
            page.wait_for_timeout(2000)
            if not is_logged_in(context):
                page.goto(args.login_url, wait_until="domcontentloaded", timeout=60000)
        except Exception as exc:
            emit({"event": "qr_status", "message": f"扫码后回跳失败：{exc}"})

    def do_password_login(page, cmd):
        phone = str(cmd.get("phone") or "").strip()
        password = str(cmd.get("password") or "")
        captcha = str(cmd.get("captcha") or "").strip()
        if not phone or not password:
            raise ValueError("手机号和密码不能为空")
        # 微信浮层会拦截密码页签点击：切页签前先收起
        close_wechat_overlay(page)
        # 切到密码登录
        try:
            tab = page.get_by_text("密码登录", exact=False)
            if tab.count():
                tab.first.click(timeout=3000)
                page.wait_for_timeout(500)
        except Exception:
            pass
        # 同意协议（若存在未勾选复选框）
        try:
            boxes = page.locator("input[type=checkbox]")
            for i in range(min(boxes.count(), 4)):
                box = boxes.nth(i)
                if box.is_visible() and not box.is_checked():
                    box.check(timeout=1000)
                    break
        except Exception:
            pass
        page.fill("#J_AccountPsd", phone)
        page.fill("#J_PasswordPsd", password)
        if captcha:
            try:
                page.fill("#J_ImgCodePsd", captcha)
            except Exception:
                pass
        # 【2026-10-27 线上实测】切换页签会把协议标记重置为 0，密码提交会先弹协议
        # 对话框并直接返回（页面只显示“登录失败”，实际未发出 /authn 请求）。
        # 必须在点击提交前重新置位。
        unlock_privacy(page)
        page.wait_for_timeout(200)
        # 点击密码表单里的登录按钮（取可见的那个）
        submitted = False
        try:
            buttons = page.locator("input.login-submit")
            for i in range(buttons.count()):
                btn = buttons.nth(i)
                if btn.is_visible():
                    btn.click(timeout=3000)
                    submitted = True
                    break
        except Exception:
            submitted = False
        if not submitted:
            page.keyboard.press("Enter")
        page.wait_for_timeout(2500)
        # 风控/首次登录可能出现图形验证码：截图整页交给面板显示，
        # 用户输入后带上 captcha 再提交一次。
        try:
            captcha_input = page.locator("#J_ImgCodePsd")
            if captcha_input.count() and captcha_input.first.is_visible():
                shot = page.screenshot(type="jpeg", quality=70)
                emit({
                    "event": "captcha",
                    "image": "data:image/jpeg;base64," + base64.b64encode(shot).decode("ascii"),
                })
                return
        except Exception:
            pass
        try:
            tip = page.locator(".J_LoginTipMark, .common-msg").first
            if tip.count():
                text = tip.inner_text().strip()
                if text:
                    emit({"event": "password_status", "message": text})
        except Exception:
            pass

    # ---- 短信验证码登录 -----------------------------------------------------
    # 直接操作 passport 页面自带的短信表单，由站点脚本完成手机号 RSA 加密、
    # 验证码下发与登录提交；这里不自己实现协议，避免风控参数漂移。
    def sms_read_tip(page):
        texts = []
        for selector in ("#J_CommonMsg", "#J_SuccMsg", ".common-msg", ".J_LoginTipMark"):
            try:
                loc = page.locator(selector)
                if loc.count():
                    text = (loc.first.inner_text() or "").strip()
                    if text:
                        texts.append(text)
            except Exception:
                continue
        return " / ".join(dict.fromkeys(texts))[:200]

    def sms_captcha_visible(page):
        try:
            return page.locator("#J_Imgbox").is_visible()
        except Exception:
            return False

    def sms_emit_captcha(page):
        try:
            image = page.locator("#J_Imgbox .J_ImgCodeView img")
            if image.count() and image.first.is_visible():
                shot = image.first.screenshot(type="jpeg", quality=80)
            else:
                shot = page.screenshot(type="jpeg", quality=70)
            emit({
                "event": "captcha",
                "image": "data:image/jpeg;base64," + base64.b64encode(shot).decode("ascii"),
            })
        except Exception:
            pass

    def close_wechat_overlay(page):
        """关闭 passport 的微信扫码浮层。

        微信 SDK 加载失败时浮层会展开但不含二维码，且会拦截密码页签/短信表单的点击；
        切到密码或短信登录前必须先收起它。
        """
        try:
            page.evaluate(
                """() => {
                    const back = document.getElementById('J_WeixinQrcodeBack');
                    if (back) back.click();
                    const box = document.getElementById('J_WeixinQrcode_container');
                    if (box) box.innerHTML = '';
                }"""
            )
            page.wait_for_timeout(200)
        except Exception:
            pass

    def ensure_sms_form(page):
        try:
            if not page.locator(".J_ValidOneForm").is_visible():
                page.evaluate(
                    "() => { const li = document.querySelector('.J_Tabs li.msgLg'); if (li) li.click(); }"
                )
                page.wait_for_timeout(400)
        except Exception:
            pass

    def unlock_privacy(page):
        # 短信按钮和提交回调都会先检查协议标记；页面初始化会把它重置为 0，
        # 必须在点击前再置位，否则只会弹出协议对话框。
        try:
            page.evaluate(
                "() => { const el = document.getElementById('J_mobileReadPrivacy'); if (el) el.value = '1'; }"
            )
        except Exception:
            pass

    def fill_sms_fields(page, phone, code="", captcha=""):
        page.fill("#J_PhoneOne", phone)
        if captcha:
            try:
                if page.locator("#J_ImgCodeOne").is_visible():
                    page.fill("#J_ImgCodeOne", captcha)
            except Exception:
                pass
        if code:
            page.fill("#J_MsgCodeOne", code)
        page.wait_for_timeout(300)

    def do_sms_request(page, cmd):
        phone = str(cmd.get("phone") or "").strip()
        captcha = str(cmd.get("captcha") or "").strip()
        if not phone:
            raise ValueError("手机号不能为空")
        close_wechat_overlay(page)
        ensure_sms_form(page)
        fill_sms_fields(page, phone, "", captcha)
        unlock_privacy(page)
        try:
            page.locator("#J_GetMsgCodeOne").click(timeout=8000)
        except Exception as exc:
            raise ValueError(f"点击获取验证码失败：{exc}")
        page.wait_for_timeout(2600)
        message = sms_read_tip(page) or "验证码请求已提交"
        if sms_captcha_visible(page):
            sms_emit_captcha(page)
            if "图形" not in message:
                message += "（需要输入图形验证码后重试）"
        state["sms_status"] = message

    def do_sms_login(page, cmd):
        phone = str(cmd.get("phone") or "").strip()
        code = str(cmd.get("code") or "").strip()
        captcha = str(cmd.get("captcha") or "").strip()
        if not phone or not code:
            raise ValueError("手机号和短信验证码不能为空")
        close_wechat_overlay(page)
        ensure_sms_form(page)
        fill_sms_fields(page, phone, code, captcha)
        unlock_privacy(page)
        submitted = False
        try:
            buttons = page.locator(".J_ValidOneForm input.login-submit")
            for i in range(buttons.count()):
                btn = buttons.nth(i)
                if btn.is_visible():
                    btn.click(timeout=5000)
                    submitted = True
                    break
        except Exception:
            submitted = False
        if not submitted:
            try:
                page.locator("#J_MsgCodeOne").press("Enter")
                submitted = True
            except Exception:
                submitted = False
        if not submitted:
            raise ValueError("未找到短信登录按钮")
        page.wait_for_timeout(3000)
        message = sms_read_tip(page) or "已提交短信登录"
        if sms_captcha_visible(page):
            sms_emit_captcha(page)
            message += "（需要输入图形验证码后重试）"
        state["sms_status"] = message

    browser = None
    context = None
    try:
        with sync_playwright() as playwright:
            launch_args = []
            if args.no_sandbox:
                launch_args.append("--no-sandbox")
            if not args.headless:
                # 有头登录窗口用 kiosk 全屏：noVNC 只显示页面内容，不显示标签栏/地址栏
                launch_args.append("--kiosk")
            browser = playwright.chromium.launch(headless=bool(args.headless), args=launch_args)
            # 有头 + 全屏时不要固定 viewport（否则 Playwright 会把窗口拉回普通尺寸）
            context = browser.new_context(
                viewport=None if not args.headless else {"width": 1280, "height": 800},
                locale="zh-CN",
            )
            page = context.new_page()
            if not args.headless:
                enter_fullscreen(page)
            try:
                page.goto(args.login_url, wait_until="domcontentloaded", timeout=60000)
            except Exception as exc:
                emit({"event": "error", "message": f"打开咪咕登录页失败：{exc}"})
                return 2
            emit({"event": "login_ready", "url": page.url})

            deadline = time.time() + max(60, args.timeout)
            last_login_check = 0.0
            last_pages_sig = ""
            while not stop_flag["stop"] and time.time() < deadline:
                if args.stop_file and os.path.exists(args.stop_file):
                    break
                try:
                    cmd = cmd_queue.get(timeout=0.3)
                except queue.Empty:
                    cmd = None
                if cmd is not None:
                    handle_command(page, cmd)
                if time.time() - last_login_check > 1:
                    last_login_check = time.time()
                    # 页面跳转轨迹：只记 host/path 与参数名，便于定位登录停在哪一步。
                    pages = page_snapshot(context)
                    signature = json.dumps(pages, sort_keys=True, ensure_ascii=False)
                    if signature != last_pages_sig:
                        last_pages_sig = signature
                        emit({"event": "page_state", "pages": pages})
                    if is_logged_in(context):
                        save_login(context)
                        # 登录成功后保持页面，等 Node 关闭
                try:
                    page.wait_for_timeout(100)
                except Exception:
                    break

            if not state["login_done"] and is_logged_in(context):
                save_login(context)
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
