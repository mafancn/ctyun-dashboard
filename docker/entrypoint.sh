#!/bin/sh
# 容器入口：
#   1) 启动固定虚拟显示器 :99；
#   2) 暴露 x11vnc + noVNC，供用户在无桌面环境完成云手机首次短信登录；
#   3) 前台运行 node server.js，容器生命周期跟随主进程。
set -u

DISPLAY="${DISPLAY:-:99}"
VNC_PORT="${CLOUDPHONE_VNC_PORT:-6080}"
DISPLAY_NUM="${DISPLAY#:}"
DISPLAY_NUM="${DISPLAY_NUM%%.*}"

# Xvfb：给 Playwright 的 headless=False 提供显示器。
# 容器重启后 /tmp 会保留上次的 socket/lock；如果 Xvfb 已退出，只看 socket
# 是否存在会误判为“显示器仍在”，导致所有有头 Chromium 启动失败。
X_LOCK="/tmp/.X${DISPLAY_NUM}-lock"
if [ -f "$X_LOCK" ]; then
  X_PID=$(tr -dc "0-9" < "$X_LOCK" 2>/dev/null)
  if [ -z "$X_PID" ] || ! kill -0 "$X_PID" 2>/dev/null; then
    rm -f "$X_LOCK" "/tmp/.X11-unix/X${DISPLAY_NUM}"
  fi
fi
if [ ! -S "/tmp/.X11-unix/X${DISPLAY_NUM}" ]; then
  Xvfb "$DISPLAY" -screen 0 1280x800x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
  for _ in $(seq 1 50); do
    [ -S "/tmp/.X11-unix/X${DISPLAY_NUM}" ] && break
    sleep 0.1
  done
fi

# x11vnc：把 :99 暴露成 VNC。设置 CLOUDPHONE_VNC_PASSWORD 可启用密码。
X11VNC_AUTH="-nopw"
if [ -n "${CLOUDPHONE_VNC_PASSWORD:-}" ]; then
  x11vnc -storepasswd "$CLOUDPHONE_VNC_PASSWORD" /tmp/ctyun-vncpass >/dev/null 2>&1
  X11VNC_AUTH="-rfbauth /tmp/ctyun-vncpass"
fi
x11vnc -display "$DISPLAY" -forever -shared -quiet $X11VNC_AUTH >/tmp/x11vnc.log 2>&1 &

# noVNC：浏览器打开 http://<host>:6080/vnc.html?autoconnect=1&resize=scale&token=<账号ID>
# 每账号独立显示由 Node 侧 vnc_manager.js 分配（Xvfb :100+ / x11vnc 5901+），
# websockify 通过 TokenFile 插件按 token 路由到对应账号的 VNC 端口。
# default 保留给容器级 :99（登录窗口兜底），账号链接请使用各自 token。
VNC_TOKEN_FILE="${NOVNC_TOKEN_FILE:-/tmp/novnc-tokens}"
mkdir -p "$(dirname "$VNC_TOKEN_FILE")" 2>/dev/null || true
touch "$VNC_TOKEN_FILE" 2>/dev/null || true
# Debian 版 noVNC 不转发 ?token=，启动前注入 WebSocket shim（幂等）
python3 /usr/local/bin/patch_novnc.py 2>/dev/null || true
# 隐藏 noVNC Web 根目录列表：根路径返回提示页，而不是罗列 app/core/vendor 等目录
if [ ! -f /usr/share/novnc/index.html ]; then
  cat > /usr/share/novnc/index.html <<'HTML'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>noVNC</title></head>
<body style="font-family:sans-serif;padding:24px;color:#334155;background:#f8fafc;">
<p>请从控制台账号卡片打开远程画面（链接需要包含账号 token）。</p>
</body></html>
HTML
fi
if ! grep -q '^default:' "$VNC_TOKEN_FILE" 2>/dev/null; then
  echo "default: 127.0.0.1:5900" >> "$VNC_TOKEN_FILE"
fi
websockify --web=/usr/share/novnc --token-plugin=TokenFile --token-source="$VNC_TOKEN_FILE" "$VNC_PORT" >/tmp/websockify.log 2>&1 &

echo "[entrypoint] DISPLAY=$DISPLAY, noVNC port=$VNC_PORT, VNC password=$([ -n "${CLOUDPHONE_VNC_PASSWORD:-}" ] && echo enabled || echo disabled)"

exec "$@"
