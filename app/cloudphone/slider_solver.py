"""移动云手机登录页「安全验证」滑块拼图自动完成。

背景（2026-10-20 报障）：
    容器内的可见浏览器需要用户完成 cloud.139.com 的滑块拼图后才能收到短信验证码。
    该滑块组件（Vue `slider-captcha`）只监听 touchstart/touchmove/touchend，
    鼠标拖拽（noVNC 默认模式、内置画面查看器的 page.mouse）根本不会触发它，
    所以手动拖动往往“完全没反应”或距离对不上。

本模块只处理该登录页自带的 blockPuzzle（拼图）验证：
    1. 从页面的 `.img_bg img` / `.img_slider img` 取出背景图与拼图块（RGBA）；
    2. 用拼图块 alpha 掩码对背景做逐列 NCC 模板匹配，得到缺口在 310px 原图中的 x；
    3. 通过 CDP `Input.dispatchTouchEvent` 发送带缓动、抖动与末端校正的触摸拖拽；
    4. 监听站点 `/user/checkCaptcha` 响应判定成功/失败，失败等站点换图后自动重试。

坐标换算与站点实现保持一致：
    站点发送 pointJson.x = 310 * moveBlockLeft / 300，
    其中 moveBlockLeft 是滑块的 CSS 像素位移；背景图原始宽 310、展示宽 300。
    因此模板匹配得到的原图列偏移 offset 对应：
        CSS 位移 = offset * 背景展示宽 / 背景原始宽
    服务端收到的 x 恰好还原为 offset。
"""

import asyncio
import base64
import io
import os
import random
import time

# 默认自动完成滑块；设置 CLOUDPHONE_AUTO_SLIDER=0 可关闭，改为手动点「自动滑块」。
AUTO_SLIDER_ENABLED = os.environ.get("CLOUDPHONE_AUTO_SLIDER", "1").strip().lower() not in (
    "0", "false", "off", "no",
)
# 每张验证图最多尝试次数；失败后站点会自动换图，换图后继续下一轮。
SLIDER_MAX_ATTEMPTS = max(1, min(8, int(os.environ.get("CLOUDPHONE_SLIDER_MAX_ATTEMPTS", "5") or 5)))
# 自动巡检间隔：弹窗出现后 1 秒内开始处理，避免和用户输入抢焦点。
AUTO_SLIDER_INTERVAL_SEC = 1.0
# 用户最近一次点击/输入后的静默期，期间不自动拖拽，避免打断手动操作。
USER_INPUT_GRACE_SEC = 1.2

# 站点当前使用的验证弹窗与元素。选择器保持宽松但必须能拿到四件套：
# 背景图、拼图块、拖拽手柄、拖拽轨道。
_DIALOG_SELECTORS = ".newConfirmDialogBlue, .slider-captcha, .van-dialog"
_VISIBLE_JS = """() => {
  const visible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = window.getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0;
  };
  const dialogs = [...document.querySelectorAll('%s')].filter(visible);
  for (const d of dialogs) {
    const bg = d.querySelector('.img_bg img');
    const piece = d.querySelector('.img_slider img');
    const handler = d.querySelector('.dv_handler');
    const box = d.querySelector('.drag_verify_box');
    if (bg && piece && handler && box && bg.naturalWidth > 0 && piece.naturalWidth > 0) {
      const bgRect = bg.getBoundingClientRect();
      const handlerRect = handler.getBoundingClientRect();
      return {
        visible: true,
        bg: bg.src,
        piece: piece.src,
        bgDisplayWidth: bgRect.width,
        bgNaturalWidth: bg.naturalWidth,
        handler: {
          x: handlerRect.x, y: handlerRect.y,
          width: handlerRect.width, height: handlerRect.height
        }
      };
    }
  }
  return { visible: false };
}""" % _DIALOG_SELECTORS


async def has_visible_slider(page):
    """轻量检测：只判断当前是否有可见的拼图验证弹窗，不返回图片数据。"""
    try:
        return bool(await page.evaluate(
            """() => {
              const visible = (el) => {
                if (!el) return false;
                const r = el.getBoundingClientRect();
                const s = window.getComputedStyle(el);
                return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0;
              };
              const dialogs = [...document.querySelectorAll('%s')].filter(visible);
              return dialogs.some(d => d.querySelector('.img_bg img') && d.querySelector('.img_slider img') && d.querySelector('.dv_handler') && d.querySelector('.drag_verify_box'));
            }""" % _DIALOG_SELECTORS
        ))
    except Exception:
        return False


async def read_slider(page):
    """读取当前验证弹窗的背景图、拼图块、手柄位置与展示尺寸。"""
    info = await page.evaluate(_VISIBLE_JS)
    if not isinstance(info, dict) or not info.get("visible"):
        return None
    return info


def _decode_data_url(value):
    if not isinstance(value, str):
        raise ValueError("验证图片地址无效")
    _header, _sep, payload = value.partition(",")
    if not payload:
        raise ValueError("验证图片不是 data URL")
    return base64.b64decode(payload)


def solve_offset(bg_bytes, piece_bytes):
    """返回 (缺口列偏移, NCC 置信度)。

    piece 的 alpha 掩码即拼图块形状；在背景 310x155 上逐列计算归一化互相关。
    背景缺口处保留了原图像素并叠加白色描边，因此掩码内的内容仍能与拼图块匹配；
    实测同一张图的最佳 NCC 约 0.86–0.98，远高于其他列。

    这里刻意**不使用 numpy**：Windows 上首次 import numpy 可能被 DLL 加载锁 /
    安全软件扫描拖住数分钟，且发生在 asyncio 事件循环线程里，会把整个侧车
    冻结（面板一直转圈）。纯 Python + Pillow 在 310x155 图上约 0.5–1 秒，
    足以覆盖登录场景。
    """
    import math

    from PIL import Image

    bg_image = Image.open(io.BytesIO(bg_bytes)).convert("RGB")
    piece_image = Image.open(io.BytesIO(piece_bytes))
    if piece_image.mode != "RGBA":
        piece_image = piece_image.convert("RGBA")

    width, height = piece_image.size
    bg_width, bg_height = bg_image.size
    if bg_width < width or bg_height < height:
        raise ValueError("验证图片尺寸不匹配")

    piece_flat = piece_image.tobytes()  # RGBA 连续字节
    points = []
    for y in range(height):
        row = y * width
        for x in range(width):
            i = (row + x) * 4
            if piece_flat[i + 3] > 10:
                # base 是平移到背景 (x=0) 时的 RGB 下标；平移时只需加 dx*3。
                points.append(((y * bg_width + x) * 3,
                               piece_flat[i], piece_flat[i + 1], piece_flat[i + 2]))
    if len(points) < 50:
        raise ValueError("拼图块透明区域异常，无法定位缺口")

    # 控制纯 Python 计算量：超过 1200 个掩码点时间隔采样，精度基本不受影响。
    if len(points) > 1200:
        step = len(points) // 1200 + 1
        points = points[::step]
    count = len(points)

    mean_r = sum(p[1] for p in points) / count
    mean_g = sum(p[2] for p in points) / count
    mean_b = sum(p[3] for p in points) / count
    centered = [(base, r - mean_r, g - mean_g, b - mean_b) for base, r, g, b in points]
    piece_norm = math.sqrt(sum(cr * cr + cg * cg + cb * cb for _b, cr, cg, cb in centered))
    if piece_norm <= 0:
        raise ValueError("拼图块像素无有效纹理")

    bg_flat = bg_image.tobytes()  # RGB 连续字节
    best_ncc = -2.0
    best_x = 0
    for sx in range(0, bg_width - width + 1):
        shift = sx * 3
        sum_r = sum_g = sum_b = 0
        for base, _cr, _cg, _cb in centered:
            i = base + shift
            sum_r += bg_flat[i]
            sum_g += bg_flat[i + 1]
            sum_b += bg_flat[i + 2]
        avg_r = sum_r / count
        avg_g = sum_g / count
        avg_b = sum_b / count
        dot = 0.0
        region_sq = 0.0
        for base, cr, cg, cb in centered:
            i = base + shift
            dr = bg_flat[i] - avg_r
            dg = bg_flat[i + 1] - avg_g
            db = bg_flat[i + 2] - avg_b
            dot += dr * cr + dg * cg + db * cb
            region_sq += dr * dr + dg * dg + db * db
        denominator = math.sqrt(region_sq) * piece_norm
        ncc = (dot / denominator) if denominator > 0 else -2.0
        if ncc > best_ncc:
            best_ncc = ncc
            best_x = sx
    return best_x, best_ncc


async def _dispatch_touch(cdp, event_type, points):
    await cdp.send(
        "Input.dispatchTouchEvent",
        {
            "type": event_type,
            "touchPoints": [
                {
                    "x": float(point[0]),
                    "y": float(point[1]),
                    "radiusX": 4,
                    "radiusY": 4,
                    "force": 1,
                }
                for point in points
            ],
        },
    )


async def drag_slider(page, distance, duration_ms=None):
    """用可信触摸事件把滑块拖动 distance 个 CSS 像素。

    注意：站点只监听 touch 事件，page.mouse 完全无效；必须走 CDP touch。
    轨迹采用 ease-out + 轻微抖动 + 末端精确落点，避免一步跳到终点。
    """
    handler = None
    try:
        handler = await page.locator(".dv_handler:visible").first.bounding_box()
    except Exception:
        handler = None
    if not handler:
        raise RuntimeError("找不到滑块手柄")

    start_x = handler["x"] + handler["width"] * 0.5
    start_y = handler["y"] + handler["height"] * 0.5
    if duration_ms is None:
        duration_ms = random.randint(680, 1180)

    cdp = await page.context.new_cdp_session(page)
    touch_enabled = False
    try:
        try:
            await cdp.send("Emulation.setTouchEmulationEnabled", {"enabled": True, "maxTouchPoints": 1})
            touch_enabled = True
        except Exception:
            # 已有触摸能力时不需要显式开启；CDP 仍可直接派发 touch 事件。
            pass

        await _dispatch_touch(cdp, "touchStart", [(start_x, start_y)])
        ticks = max(12, int(duration_ms / 1000 * 60))
        for index in range(1, ticks + 1):
            progress = index / ticks
            eased = 1 - (1 - progress) ** 3
            target = distance * eased + random.uniform(-0.8, 0.8)
            target = max(0.0, min(distance + 2.5, target))
            await _dispatch_touch(
                cdp,
                "touchMove",
                [(start_x + target, start_y + random.uniform(-0.6, 0.6))],
            )
            await asyncio.sleep(duration_ms / 1000.0 / ticks * random.uniform(0.7, 1.3))

        # 末端回正：消除抖动并确保最终位移精确等于 distance。
        await _dispatch_touch(cdp, "touchMove", [(start_x + distance, start_y)])
        await asyncio.sleep(random.uniform(0.05, 0.12))
        await _dispatch_touch(cdp, "touchEnd", [])
    finally:
        if touch_enabled:
            try:
                await cdp.send("Emulation.setTouchEmulationEnabled", {"enabled": False})
            except Exception:
                pass
        await cdp.detach()


_DIALOG_STATE_JS = """() => {
  const visible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = window.getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0;
  };
  const dialogs = [...document.querySelectorAll('%s')].filter(visible);
  for (const d of dialogs) {
    const bg = d.querySelector('.img_bg img');
    const handler = d.querySelector('.dv_handler');
    if (bg && handler) return { visible: true, bg: bg.src };
  }
  return { visible: false, bg: '' };
}""" % _DIALOG_SELECTORS


async def _read_dialog_state(page):
    try:
        return await page.evaluate(_DIALOG_STATE_JS)
    except Exception:
        return {"visible": False, "bg": ""}


async def _wait_outcome(page, old_bg_src, check_state, since, timeout_sec=5.0):
    """等待拖拽结果。

    优先看站点自己的 `/user/checkCaptcha` 响应：
        header.status == '0000' → 拼图正确；
        '6111' 等其它状态       → 本次不通过，站点会自动换图。
    不能只等弹窗消失：成功后的弹窗还要等 `/user/login/sendCode` 发短信成功才关闭，
    网络慢或短信接口失败时会误判为超时。
    """
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        response_state = check_state.get("result")
        if response_state and response_state.get("at", 0.0) >= since:
            if (str(response_state.get("status") or "") == "0000"
                    and response_state.get("result") is not False):
                return "solved"
            return "retry"
        state = await _read_dialog_state(page)
        if not state.get("visible"):
            return "solved"
        if state.get("bg") and state.get("bg") != old_bg_src:
            return "retry"
        await asyncio.sleep(0.15)
    return "timeout"


async def _wait_new_image(page, old_bg_src, timeout_sec=3.5):
    """失败后等待站点换一张验证图，避免拿同一张图重复拖拽。"""
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        state = await _read_dialog_state(page)
        if not state.get("visible"):
            return
        if state.get("bg") and state.get("bg") != old_bg_src:
            await asyncio.sleep(0.25)  # 等新图加载与组件重置完成
            return
        await asyncio.sleep(0.15)


# 自动守护与手动按钮可能同时触发；同一时刻只允许一个拖拽流程。
_SOLVE_LOCK = asyncio.Lock()


async def solve_slider(page, emit_event=None, max_attempts=None):
    """自动完成当前可见的滑块拼图。返回 {ok, attempts, offset, ncc, reason}。"""
    async with _SOLVE_LOCK:
        return await _solve_slider_locked(page, emit_event, max_attempts)


async def _solve_slider_locked(page, emit_event=None, max_attempts=None):
    attempts = 0
    last_reason = "未发现滑块验证"
    limit = max_attempts or SLIDER_MAX_ATTEMPTS

    # 监听站点自己的验证结果，避免依赖短信接口成功/弹窗关闭这类间接信号。
    check_state = {"result": None}
    loop = asyncio.get_running_loop()

    def on_response(response):
        if "/user/checkCaptcha" not in response.url:
            return

        async def capture():
            try:
                body = await response.json()
            except Exception:
                return
            header = body.get("header") or {}
            data = body.get("data") or {}
            check_state["result"] = {
                "status": str(header.get("status") or ""),
                "errMsg": header.get("errMsg") or "",
                "result": data.get("result") if isinstance(data, dict) else None,
                "at": time.time(),
            }

        loop.create_task(capture())

    page.on("response", on_response)
    try:
        for attempt in range(1, limit + 1):
            info = await read_slider(page)
            if not info:
                if attempt == 1:
                    return {"ok": False, "attempts": 0, "reason": "当前没有可见的滑块验证弹窗"}
                # 多轮之间弹窗消失：可能是通过后关闭，也可能是用户手动关闭；
                # 成功路径已经由 /user/checkCaptcha 响应单独判定，这里保守报失败。
                return {"ok": False, "attempts": attempts, "reason": "验证弹窗已关闭"}
            attempts = attempt
            try:
                bg_bytes = _decode_data_url(info["bg"])
                piece_bytes = _decode_data_url(info["piece"])
            except Exception as error:
                last_reason = "读取验证图片失败: " + str(error)[:120]
                break
            try:
                offset, ncc = solve_offset(bg_bytes, piece_bytes)
            except ImportError:
                last_reason = "缺少 Pillow，无法自动完成滑块；请先执行 pip install -r app/cloudphone/requirements.txt"
                break
            except Exception as error:
                last_reason = "识别滑块缺口失败: " + str(error)[:120]
                break

            display_width = float(info.get("bgDisplayWidth") or 300)
            natural_width = float(info.get("bgNaturalWidth") or 310)
            if natural_width <= 0 or not (0 <= offset <= natural_width):
                last_reason = "滑块缺口坐标异常"
                break
            distance = offset * display_width / natural_width

            if emit_event:
                emit_event(
                    "slider_event",
                    state="solving",
                    message=f"自动完成滑块拼图（第 {attempt}/{limit} 次，偏移 {offset}px，置信度 {ncc:.2f}）",
                    attempt=attempt,
                    offset=offset,
                    confidence=round(ncc, 3),
                )

            drag_started_at = time.time()
            try:
                await drag_slider(page, distance)
            except Exception as error:
                last_reason = "拖动滑块失败: " + str(error)[:120]
                break

            outcome = await _wait_outcome(page, info["bg"], check_state, drag_started_at, timeout_sec=5.0)
            if outcome == "solved":
                if emit_event:
                    emit_event(
                        "slider_event",
                        state="solved",
                        message=f"滑块验证已通过（偏移 {offset}px，置信度 {ncc:.2f}）",
                        attempt=attempt,
                        offset=offset,
                        confidence=round(ncc, 3),
                    )
                return {"ok": True, "attempts": attempts, "offset": offset, "ncc": ncc}
            if outcome == "timeout":
                last_reason = "滑块验证结果超时"
                break
            # retry：站点已判定不通过并自动换图；等新图就绪再试下一轮。
            await _wait_new_image(page, info["bg"])
    finally:
        try:
            page.remove_listener("response", on_response)
        except Exception:
            pass

    if emit_event:
        emit_event("slider_event", state="failed", message="自动滑块未通过：" + last_reason, attempts=attempts)
    return {"ok": False, "attempts": attempts, "reason": last_reason}


async def auto_slider_worker(page, stop_event, emit_event, interaction_state=None):
    """交互式登录期间的自动滑块守护。

    只在登录页出现验证弹窗时动手；用户刚点击/输入过（1.2 秒内）则让路，
    避免自动拖拽打断手动操作。
    """
    if not AUTO_SLIDER_ENABLED:
        return
    solved_bg = None
    while not stop_event.is_set():
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=AUTO_SLIDER_INTERVAL_SEC)
            break
        except asyncio.TimeoutError:
            pass
        try:
            if page.is_closed():
                break
            if interaction_state is not None:
                last_input = float(interaction_state.get("last_input") or 0)
                if last_input and time.time() - last_input < USER_INPUT_GRACE_SEC:
                    continue
            if not await has_visible_slider(page):
                solved_bg = None
                continue
            # 已通过验证的同一张图不要再拖：成功后站点还要发短信，
            # 弹窗可能多停留几秒，重复拖拽会触发第二次校验。
            state = await _read_dialog_state(page)
            if state.get("bg") and state.get("bg") == solved_bg:
                await asyncio.sleep(0.5)
                continue
            result = await solve_slider(page, emit_event=emit_event)
            if result.get("ok"):
                solved_bg = state.get("bg") or None
                await asyncio.sleep(1.0)
            else:
                # 依赖缺失是环境问题，重试没有意义；给出一次明确错误后停止巡检。
                if "Pillow" in str(result.get("reason") or ""):
                    break
                # 连续失败时退避，避免对验证接口形成高频请求。
                await asyncio.sleep(5.0)
        except asyncio.CancelledError:
            break
        except Exception as error:
            if emit_event:
                emit_event("slider_event", state="error", message="自动滑块巡检异常: " + str(error)[:160])
            await asyncio.sleep(3.0)
