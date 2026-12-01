FROM node:22-bookworm-slim AS builder

WORKDIR /app

COPY package.json package-lock.json ./

# 安装纯净精简生产依赖 (仅需原生 ws 协议库，彻底剔除 C++ 二进制 ONNX/图像框架)
RUN npm config set registry https://registry.npmmirror.com && \
    npm install --omit=dev --no-audit && \
    rm -rf /root/.npm \
           node_modules/**/README.md \
           node_modules/**/CHANGELOG.md \
           node_modules/**/.github \
           node_modules/**/test \
           node_modules/**/tests \
           node_modules/**/examples

# -------------------------------------------------------------
# 运行环境
# -------------------------------------------------------------
FROM node:22-bookworm-slim

WORKDIR /app

ENV TZ=Asia/Shanghai \
    PORT=8571 \
    CTYUN_DATA_DIR=/app/data \
    ECLOUD_PYTHON=/usr/bin/python3 \
    ECLOUD_CRED_FILE=/app/data/ecloud_credentials.json \
    ECLOUD_SESSION_FILE=/app/data/ecloud_sessions.json \
    ECLOUD_LOGIN_RATE_LIMIT_FILE=/app/data/ecloud_login_rate_limit.json \
    # 移动云手机 C 端侧车：固定虚拟显示器 + noVNC 完成首次短信登录
    DISPLAY=:99 \
    CLOUDPHONE_PYTHON=/usr/bin/python3 \
    CLOUDPHONE_VNC_PORT=6080 \
    CLOUDPHONE_CHROMIUM_NO_SANDBOX=1 \
    CLOUDPHONE_AUTO_SLIDER=1 \
    CLOUDPHONE_SLIDER_MAX_ATTEMPTS=5 \
    # 咪咕云电脑：浏览器只用于启动/重新登录，保活由 Node 直连 union-access
    MIGU_PYTHON=/usr/bin/python3 \
    MIGU_HEARTBEAT_MS=5000 \
    MIGU_JOIN_TIMEOUT_MS=15000 \
    MIGU_SESSION_TTL_MS=3600000 \
    MIGU_LAUNCH_TIMEOUT_MS=240000 \
    MIGU_HEADLESS=0 \
    # 画面在线时周期性模拟真人操作（鼠标/滚轮/安全键），保持同一会话不重进；
    # 0 关闭。2007 后默认保数据（只告警不重启）；刷新会重置云电脑，默认关闭。
    MIGU_ACTIVITY_SEC=300 \
    MIGU_AUTO_RESTART=0 \
    MIGU_AUTO_RELOAD=0 \
    # 查看画面默认有头（渲染到 Xvfb :99），便于通过 noVNC 直接查看云电脑本体；
    # 若需节省资源可改为 1，此时只能用面板内置截图查看器。
    MIGU_VIEWER_HEADLESS=0 \
    MIGU_CHROMIUM_NO_SANDBOX=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

COPY app/cloudphone/requirements.txt /tmp/cloudphone-requirements.txt

# 国内构建可传入镜像源，例如：
#   docker build --build-arg PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright -t ctyun-dashboard .
ARG PLAYWRIGHT_DOWNLOAD_HOST

# ca-certificates：HTTPS
# python3 + requests + pycryptodome：移动公众协议侧车
# playwright + chromium：移动云手机 C 端网页会话保活
# pillow + numpy：登录页「安全验证」滑块拼图自动识别（见 app/cloudphone/slider_solver.py）
# xvfb + x11vnc + novnc + websockify：无桌面容器里的“可见浏览器”远程登录
# fonts-noto-cjk：保证云手机中文界面正常渲染
# tini：容器 PID 1 必须有子进程回收器。node 作为 PID 1 时只会回收自己 spawn
#   的子进程，Playwright/Chromium 的 crashpad、gpu 等孙进程被 reparent 到 PID 1
#   后无人 wait，实测会累积上百个 <defunct>（线上曾到 161 个）。
RUN ln -snf /usr/share/zoneinfo/$TZ /etc/localtime && echo $TZ > /etc/timezone && \
    (sed -i 's|deb.debian.org|mirrors.tuna.tsinghua.edu.cn|g' /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list 2>/dev/null || true) && \
    apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates tini libatomic1 python3 python3-pip \
        xvfb x11vnc novnc websockify fonts-noto-cjk && \
    pip3 install --no-cache-dir --break-system-packages \
        -i https://pypi.tuna.tsinghua.edu.cn/simple \
        requests pycryptodome -r /tmp/cloudphone-requirements.txt && \
    python3 -m playwright install --with-deps chromium && \
    rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/* /root/.cache /var/cache/apt/*

# 从构建阶段拷贝极速轻量 node_modules
COPY --from=builder /app/node_modules ./node_modules
COPY package.json ./
COPY app ./app
COPY server.js ./
COPY docker/entrypoint.sh /usr/local/bin/ctyun-entrypoint.sh
COPY docker/patch_novnc.py /usr/local/bin/patch_novnc.py

# 侧车源码不携带任何 Python 字节码缓存，保持镜像干净
RUN chmod +x /usr/local/bin/ctyun-entrypoint.sh && \
    (find /app/app -name '__pycache__' -type d -prune -exec rm -rf {} + || true)

EXPOSE 8571 6080

VOLUME ["/app/data"]

# tini 必须是 PID 1 才能收养并回收被 reparent 的孤儿进程（否则会堆积僵尸）。
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/ctyun-entrypoint.sh"]
CMD ["node", "server.js"]
