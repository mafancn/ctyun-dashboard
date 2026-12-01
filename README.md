# 🖥️ 云电脑可视化全功能多账号管理平台（天翼云 / 移动云 / 移动云手机 / 咪咕快游 / TeleAgent）

深度逆向**天翼云电脑**与**中国移动云电脑**官方通信协议，打造的**现代化、高性能、超轻量、纯原生协议、零无头浏览器**的多账号云电脑自动化保活与任务管理控制台。

> ✨ **V3.6.2 TeleAgent 云电脑版**：新增 TeleAgent 平台（手机号/账号 + 密码自动登录，服务端自动过滑块、RSA/AES 换取 `operationToken`，密码与 Token 加密落盘，剩余 7 天 / 401 自动续期）；CLINK MAIN/DISPLAY/INPUTS 三通道保活 + 实例关机/排队自动拉起；打开云电脑改为与天翼云电脑一致的全屏观看页（内嵌 `pc.ctyun.cn`，`web-active` 5 秒心跳 + `web-close` 关闭恢复 + 15 秒租约兜底）；CLINK 优雅关闭 + 4 秒释放等待修复首次打开「桌面已在其他页面连接」；回归测试 **467 项通过**，TCP / TLS 两台生产服务器已部署，应用镜像统一为 `ctyun-dashboard:latest`。
> ✨ **V3.6 平台能力闸门版**：产品名统一为「天翼云｜移动云｜云电脑多账号自动化控制平台｜QQ交流群：140807750」（页面标题 / 首页大标题 / 设置占位符 / 页脚 / 启动脚本全量更新）；登录打卡 / AI 对话增加平台能力闸门，调度分项守卫由「只排除 cloudphone」改为「仅放行 ctyun」，非天翼客户端（ydpc / ecloud / migu）优雅跳过，修复 `refreshOfficialTasks is not a function` TypeError 逐分钟刷屏与 AI 对话静默失败；**登录 / 注册改为独立页面 `/login`**（未登录访问控制台自动跳转，成功后跳回主页，支持 `?mode=register` 直达注册），注册新增**图形验证码**（SVG 位图自绘、一次性消费、错 5 次作废）与**按 IP / 全局每日频率限制**（只统计成功、跨重启持久化），防恶意批量注册；回归测试网扩至全量 **403 项通过**；compose 网络加固落地（MTU 1450 / 公共 DNS 直连 / IPv4 解析优先）并取消容器 4G 内存上限；新增《[产品功能说明.md](产品功能说明.md)》。
> ✨ **V3.5 四平台已部署版本**：咪咕云电脑查看画面统一走每账号独立 noVNC（按需启动 x11vnc、只连接已存在的有头窗口、不新建会话），新增「关闭画面（保留原生链）」与启动确认弹窗，保活流默认降质 640×360@12fps，viewer 空闲自动关闭默认关闭；咪咕长链无限重连并按服务端 TTL 自适应续期，2007 / 99999 默认保数据；移动云手机查看画面移除底部工具条、独立重进异常后无头重连；移动云电脑补齐数据面重拨退避与登录限流封禁窗口；天翼云电脑挂机任务账号级互斥与重试预算按日归零；用户与配额管理改为独立页面并重整表格。
> ✨ **v3.1 VIP / SVIP 会员月卡**：新增会员等级与到期时间管理。**VIP** 可用天翼云电脑 / 移动爱家 / 移动公众 / TeleAgent 云电脑（与天翼云共享云电脑配额），**SVIP** 额外可用移动云手机 / 咪咕云电脑；到期或降级后自动停止该用户全部自动化（保活 / 挂机 / 签到 / AI / 兑换 / 自动开机），账号转只读，续费后 30 秒内自动恢复；管理员永久 SVIP 豁免；新注册用户固定为普通用户、三项配额 0、无会员。
> ✨ **v2.3 移动公众全量融合 + SCG 底座打通 + 自动开机守护默认开启**：新增中国移动云电脑公众版（独立登录 + L1/L2 分层保活 + 开机/关机/重启 + 静默会话信号）与移动爱家「深信服 SCG」底座（官方 CEM 控制面，含开机能力恢复）；「🛡️ 自动开机守护」在移动公众与含 SCG 的移动爱家账号默认开启；30 天免登录；L3 占位层整层删除与日志降噪。
> ✨ **v2.2.1 稳定性与链路加固**：彻底解决天翼云每日打卡 40050 报错 (Issue #17) + 移动云 MQTT 官方报文适配与标准 8883 端口纠偏 + 双栈 IPv4 优先选路 + 前端多机周期精准联动 + 存储灾备双备份与钉钉加签支持。
> ✨ **v2.2 重大更新**：单账号多主机精细化独立纳管（Per-VM 独立保活/任务/开机守护）+ 高精度单机独立时间戳时间轮调度（Per-Device Timestamp Wheel）+ 状态层叠动态联动与当日轮次统计。
> ✨ **v2.1 全量融合**：全量融合中国移动云电脑（SOHO REST 签名加密 + ZTEC CAG TCP 三阶段握手），双云同台统一管理与统一配额。
> 📌 **依赖说明**：天翼云与移动爱家保活为零 Python 依赖的纯原生 Node.js 实现；移动公众协议侧车需 Python 3（Docker 镜像已内置 python3 + requests + pycryptodome，本机直跑需自备 Python 3.12）；移动云手机侧车需 Python 3 + Playwright Chromium + Pillow（Docker 镜像已内置，本机运行请执行 `python -m pip install -r app/cloudphone/requirements.txt`），其签名常量已内置公开值、开箱即用（见部署指南 §3）；咪咕快游使用同一套 Python 3 + Playwright Chromium 启动侧车，保活本身是零浏览器的 Node 原生 WebSocket。

---
![控制台总览](https://github.com/user-attachments/assets/1cea9bcb-b06c-4845-8940-74565a3aa88c)


## 🌟 核心功能与技术特性

### 1. ☁️ 天翼云 / 移动云 双平台全量融合
- **天翼云电脑（CtYun）**：WebSocket 长连接 + REDQ RSA-OAEP 挑战应答 + Type 118 身份信令 + Type 112 会话认领 + Type 7 心跳，全协议纯原生实现；
- **移动云电脑（YDPc）**：SOHO REST API（HMAC-SHA256 签名 + RSA 分段加密）+ ZTEC CAG TCP 三阶段握手保活 + 官方 MQTT 3.1.1 over TLS 长连接，**以原生 Node.js 完整实现，零 Python 依赖**；
- **主子账号体系**：移动云支持和家亲主账号与独立子账号，自动识别限时套餐（20 小时/月包）与永久时长，套餐耗尽智能熔断；
- **双云统一配额**：多用户配额体系下，天翼云与移动云账号统一计入配额管理；
- **三平台独立配额**：云电脑、移动云手机、咪咕云电脑三项配额独立计数、互不占用；咪咕云电脑新用户默认配额为 **0 台**，需管理员在「用户与配额管理」中单独放开（存量超级管理员自动按 999 台迁移）。
- **VIP / SVIP 会员制**：VIP 覆盖天翼云电脑 / 移动爱家 / 移动公众 / TeleAgent 云电脑，SVIP 额外覆盖移动云手机 / 咪咕云电脑；会员到期或降级后，该用户所有账号的自动化与平台操作全部停止（只读，可查看 / 删除 / 重新登录），续费后 30 秒内自动恢复。管理员账号永久 SVIP 豁免；存量用户升级时默认补 SVIP 永久，不影响既有运行。

### 2. 📱 手机 App 扫码一键登录 + 凭据安全托管
- **极速免密扫码**：直接通过手机「天翼云电脑 App」或「天翼账号」扫一扫授权登录，**免输图形验证码与短信**，扫码时可同时备注账号名；
- **密码加密落盘**：亦支持传统手机号密码登录，所有凭证均采用 **AES-256-GCM** 工业级加密持久化存盘；
- **多用户与权限隔离**：管理员 / 普通用户权限彻底解耦，全局系统与定时调度设置仅管理员可见；未登录访客完全阻断，普通用户仅能查看与操作自己名下的云电脑。

### 3. ⚡ 纯原生毫秒级通信，零无头浏览器，极低资源占用
- **彻底拔除 Chromium**：抛弃 Puppeteer / Playwright 等臃肿无头浏览器，全流程采用**毫秒级纯原生 HTTP + WebSocket / TCP 协议直连**；
- **内存常驻仅 20MB~35MB**：CPU 平时占用 0%，单核小机器、群晖 / 威联通 / 飞牛 / 绿联 NAS 及各类 VPS 均可长期稳定常驻运行。

### 4. 🛡️ 旁观者脉冲保活机制（彻底解决客户端互踢）
- **挂机模式（时长累加）**：任务未达标时发送完整会话认领包，真实累加官方 3600 秒（1 小时）使用时长，每日轻松拿满 300 积分；同一账号的挂机任务强制串行（定时/Cron/补跑/手动/重试不会并发互踢），重试预算按天归零，面板重启后自动为未达成账号错峰续跑，不再等下一个 Cron；
- **旁观者脉冲模式（防休眠）**：时长达标或未开启挂机时自动切换为**旁观者连接（不发送独占认领包）**，仅做通道心跳重置官方休眠计时器，**官方手机 App / PC 客户端随时接入使用，绝不被踢掉线**；
- **单账号多机全量保活**：单账号名下多台云主机全部纳管保活（天翼云全形态：个人独立机 / 政企桌面池 / 抢占式；移动云全部云主机遍历守护）；
- **脉冲间隔自由配置**：10~3300 秒范围内自定义保活周期，卡片实时倒计时呈现。

### 5. 🖥️ 一键直达远程桌面与电源智能管理
- **Web 远程桌面免密直通**：点击「🚀 打开」在独立窗口直达云电脑桌面，1:1 自适应本机分辨率，鼠标键盘精准无偏移；
- **电源指令全覆盖**：天翼云 开机 / 唤醒 / 关机 / 重启直发官方协议（operationType 1/18/2/3）；移动云仅保留官方 SOHO 的**关机 / 重启**（开机能力已于 2026-09-22 移除）；
- **设备硬件规格展示**：双云统一显示设备 ID 与核心规格（几核几G），按官方套餐版本智能映射。

### 6. 🎯 官方任务自动化与智能兑换
- **每日签到打卡 / AI 智能对话 / 挂机 1 小时**：三大官方任务全自动执行，实时同步官方任务中心进度与总分；
- **多策略自动兑换**：支持每月指定日（含月末 -1）、每日、固定间隔天数三种策略，内置防重复兑换；完全对齐官方下单通道，含 3 秒随机防护与失败自动重试；
- **手动一键兑换**：商品列表直观展示名下绑定机器及当前积分余额，支持手动抢兑。

### 7. ⏰ 准点调度与分项 Cron 定时引擎
- **准点时间点触发**：支持每日准时执行时间点（如 `01:20` 或多时间点 `01:20, 12:00`），做完即休眠，绝不空转；
- **独立 Cron 规则**：可为签到、AI 对话、挂机时长、自动兑换单独设定 Cron 规则；
- **8 大渠道 Webhook 即时推送**：企业微信、钉钉、飞书（Markdown/卡片）、Bark、Server酱、PushPlus、Telegram、自定义 Webhook；**每用户独立推送渠道**，管理员与各普通用户通知互不串扰，内置 SSRF 防御自动拦截内网地址。

### 8. 🧩 现代化交互体验
- **网格自由排版**：账号卡片支持拖拽排序与行内留白放置（允许空位、不产生多余空行），布局状态按用户与平台视图持久化，刷新不走样；
- **无感刷新与滚动锁定**：全面重构为原地增量数据更新（In-Place Update），后台轮询不再整页重绘，彻底消除「刷着刷着跳回顶部」与操作被打断的问题；
- **平台视图切换与日志分流**：双云并存时自动呈现平台 Tab，实时控制台日志支持按平台（天翼/移动）与业务类型（任务/心跳）双维过滤；
- **品牌个性化**：管理员可自定义控制台主标题与副标题，全局即时生效。

### 9. 📱 移动云手机 C 端网页会话保活（cloud.139.com）
- **面板内短信登录，不跳转浏览器**：添加账号或点「📲 重新登录」后，直接在控制台表单输入手机号并获取验证码，后台无头 Chromium 自动打开 `https://cloud.139.com/#/login` 并代填表单；首次获取验证码时自动勾选用户协议，出现「安全验证」滑块时自动完成，短信到达后把验证码填回面板即可。登录成功后自动关闭云手机首页广告弹窗，并通过官方接口获取名下设备、自动进入第一台云手机（优先选择状态正常的设备）；
- **滑块验证自动完成**：自动读取登录页「安全验证」背景图与拼图块，使用 Pillow 逐列 **NCC 模板匹配**定位缺口（纯 Python，避免 Windows 首次导入 numpy 卡死事件循环），再通过 CDP 触摸事件发送带缓动、抖动与末端校正的人手轨迹；以官方 `/user/checkCaptcha` 响应判定结果，失败自动换图重试（默认每张图最多 5 次）；
- **登录态加密托管与自动恢复**：登录成功后把 Playwright `storage_state` 与可恢复的云手机路由通过 **AES-256-GCM** 加密落盘，不写日志、不导出；容器重启或会话中断后用无头 Chromium 自动恢复，异常退出按 5s / 15s / 60s / 180s / 300s 退避重启；
- **会话巡检与防休眠**：观察云手机 iframe 的 WebSocket 帧活动；按账号设置 1 / 10 / 30 / 60 分钟巡检（默认 60 分钟），仅在 WS 失活时恢复页面，健康的空闲会话不刷新；独立模式支持每 1 / 5 / 10 / 30 / 60 分钟主动重进；
- **单机独立 / 多机轮换 / 多页并行**：`auto` 模式自动识别单台独立保活或多台轮换保活，轮换停留支持 1 / 5 / 10 / 30 / 60 分钟；`multi` 模式可为每台云手机建立后台页面并行保活，并用 `CLOUDPHONE_MAX_PAGES` 限制同时保活页面上限；查看某台画面时自动暂停轮换，关闭后恢复；
- **多机纳管与电源管理**：自动发现同一 139 账号名下全部云手机，展示每台的 WebSocket 状态、版本 / 规格 / 套餐与上次进入时间，支持切换当前云手机、逐台开机 / 关机 / 重启（走站点同款签名接口）；
- **后台无头登录 + 可选有头查看**：首次短信登录由无头 Chromium 完成（不向用户弹出浏览器），登录态保存后继续保持无头后台保活；需要全画质操作时可使用账号独立的 x11vnc + noVNC 有头查看入口。移动云手机是平台中唯一使用浏览器会话的模块，天翼云、移动爱家、移动公众仍保持纯原生协议。

---

### 10. 🎮 咪咕快游云电脑原生保活（migufun）

- **面板内 Passport 登录**：添加/重新登录时在弹窗内选择「微信扫码登录」「短信验证码登录」或「手机密码登录」，由后台隐藏的 Playwright 完成 union-passport 会话，不跳转浏览器；微信扫码使用 passport 登录页自带的登录组件（扫码确认后由 passport 回跳 migufun），短信/密码表单支持图形验证码提示。登录成功后导出加密 `storage_state`。
- **浏览器独占会话（防同设备顶号）**：常驻有头浏览器是云电脑会话本体；画面在线时**不再建立或重连原生 `mg-union-access` 长链**，避免平台判为同设备顶号（日志 `4002 same dev connected`）导致云电脑内游戏会话中断。画面退出后才由原生链接管；关闭查看弹窗不会结束会话，只有显式「⛔ 结束会话」才停止（平台可能清空云电脑数据，UI 二次确认）。
- **原生 5 秒心跳**：画面未打开时由 Node 直连 `wss://mg-union-access.tongotech.com/v1/endpoint`，发送实测的 command 5 心跳、接收 command 6；画面在线时由浏览器会话保活，不再重复占用同一设备。
- **会话加密托管**：union-access URL / join 帧与 Playwright `storage_state` 都经 AES-256-GCM 落盘，重启后可静默恢复；日志不打印 token。
- **断线重连与终态处理**：断网、NAT 超时与进程抖动只退避不判死，退避上限 60 秒并带抖动；会话生命周期以服务端 command 8 / 38 / 4000 为准，并按 command 38 返回 TTL 的一半自适应续期；服务端 `code=4000 / game over` 视为会话终态，不再用旧 token 重试。
- **面板内实时画面（noVNC 按需查看，不新建会话）**：初次登录/「重新登录」的常驻有头浏览器一直保持打开；卡片「🖥️ 查看画面（noVNC）」按需启动 x11vnc 并打开账号独立 noVNC，只连接已经存在的画面窗口，不新建会话、不重新进入云电脑。登录 / 添加账号成功后不再自动弹出查看器；需要关闭时用「🛑 关闭画面（保留原生链）」释放 Chromium / Xvfb / x11vnc，原生链继续保活（再次打开会重新进入云电脑并重启桌面，启动前有确认弹窗）。保活流默认 640×360@12fps，可用 `MIGU_STREAM_WIDTH / MIGU_STREAM_HEIGHT / MIGU_STREAM_FPS` 调整；viewer 空闲自动关闭默认关闭（`MIGU_VIEWER_IDLE_SEC=0`）。
- **接口与状态**：`GET /api/accounts/:id/migu/status` 返回长链/心跳/flowId/TTL/viewerLost/模拟操作时间与次数（`viewerActivityAt`、`viewerActivityCount`）；`POST /api/accounts/:id/migu/relaunch` 显式重新登录（可能清空数据）；`POST /api/accounts/:id/migu/login/start|qr|sms/send|sms|password|stop` 与 `GET .../login/status|qr/status` 驱动微信扫码/短信验证码/密码登录；`POST /api/accounts/:id/migu/session/stop` 显式结束会话；`POST .../viewer/start` 打开/恢复内置画面，`GET .../viewer/status` 查询画面状态。
- **原生控制通道（2026-11-01 实测，保活的关键）**：只发心跳/续期、没有真实输入时，平台仍会在 **1.5~2.3 小时**后下发 `code=4000 flow inactive timeout` 并把云电脑关机清空。`app/migu/migu_native_control.js` 因此在不打开 viewer 的前提下自建一条游戏侧控制通道：用会话推送里的 `forwardPort` 段推出端口（launch = 段×100+4，信令 = ×100+15），以 H264 offer 完成 `/launch` → 信令 join → `control` DataChannel，然后**每秒一帧 QoS + 每 60 秒一对真实按键帧（Shift 按下/抬起）**，实测两台连续 5 小时以上零回收、零重连，单账号约 30MB 内存。它和 viewer **互斥**（同一 flow 只允许一个 peer）：viewer 打开时让出、关闭后恢复；会话被平台回收或显式结束时会一并停止。开关：`MIGU_NATIVE_CONTROL=0` 关闭，`MIGU_NATIVE_INPUT_SEC` 调整输入间隔（默认 60，下限 30）。
- **实测边界**：命令 38 返回约 71.7 分钟的会话提示值；Node 按 TTL 一半续期，viewer 在线时由页面补发 command 37 并每 5 分钟发送无副作用防挂机按键；2007 / 99999 在 `MIGU_AUTO_RESTART=0` 下只告警不自动重启，避免重置桌面。

### 11. 🤖 TeleAgent 云电脑保活（teleagent）

TeleAgent（agent.teleai.com.cn）的云电脑有**两层独立的空闲判定**，只做其中一层都保不住：

- **L1 管理面**：`instance/list` 发现 `status=3/5` 时 `instance/start` 拉起；每轮发 `instance/refresh` / `instance/heartbeat`；`instance/connect` 换取桌面入口票据。
- **L2 会话面**：用 `connectURL` 里的 token 匿名调用 `desk.ctyun.cn` 的 `getConnectDataByToken`，拿到 CLINK 网关信息后建立 `MAIN / DISPLAY / INPUTS` 三通道，5s/30s 心跳 + 每 30s 一组 1px 鼠标位移。**只有这一层能让云电脑认为“有人在用”**。
- **凭据**：默认用**手机号 + 密码**登录，服务端自动完成官方滑块验证并换取 `operationToken`（JWT，约 29 天）；也保留手动粘贴整段 Cookie / 裸 JWT 的兜底方式。密码与 Token 都走 `encryptPassword`（AES-256-GCM）落盘，接口只回传 `hasPassword` / `hasToken`。
- **自动续期**：Token 剩余 7 天时自动用保存的密码重登；保活遇到 401 时立即重登并恢复会话。失败后 10 分钟冷却、6 小时告警节流，不会反复打登录接口。
- **会话冲突**：CLINK 是单会话。检测到认证被拒 / `119 CLIENT_OFFLINE` / 干净关闭（1000/1001/1005）即视为“他人接管”，默认让位 **30 分钟**再重连；期间不换票、不抢回。用户从面板“打开云电脑”时 worker 同样让位 30 分钟。
- **绝不双心跳**：会话 READY 期间只发 `instance/refresh`，**不调用 `instance/connect`**；新票据可能顶掉自己。调度器只做 `taskGate` 幂等启停，worker 独占节奏。
- **三种模式**：`session`（三通道全量，默认）/ `pulse`（每轮 20s 短会话）/ `http`（仅管理面，最省资源）。
- **凭据更新**：`POST /api/accounts/:id/teleagent/token`（手动 Token）、`POST .../teleagent/relogin`（账号密码立即重登）；桌面入口：`POST .../teleagent/connect-url`；立即抢回：`POST .../teleagent/reconnect`；电源：沿用 `POST /api/accounts/:id/power/poweron|reboot`（`shutdown` 不支持）。
- **文件**：`app/teleagent/`（`teleagent_api.js` / `ctyun_transport.js` / `clink_channel.js` / `clink_session.js` / `keepalive_worker.js` / `teleagent_client.js`），零新增依赖（复用 `ws`）。

## 🚀 极速部署指南

系统默认运行端口为：**`8571`**

### 方式一：Windows 一键快速启动（免 Docker）

本项目自带智能启动批处理脚本 `start_dashboard.bat`，适合在 Windows 本地电脑 / 虚拟机中直接运行：

1. **下载或克隆本项目**：
   ```bash
   git clone https://github.com/mafancn/ctyun-dashboard.git
   cd ctyun-dashboard
   ```
2. **直接双击运行 `start_dashboard.bat`**：
   - 脚本自动检测系统是否安装 Node.js（未安装会提示并引导至官网下载）；
   - 首次运行自动补齐依赖（`npm install`）；
   - 自动启动服务并输出控制台实时日志。
3. **访问系统**：打开浏览器访问 **`http://127.0.0.1:8571`**。

---

### 方式二：Docker / Docker Compose 部署（飞牛 / 绿联 / 群晖 NAS 推荐）

#### 1. 使用 Docker CLI 一键运行：
```bash
# Docker Hub 镜像 (推荐国内 NAS 用户拉取)
# 6080 = noVNC 有头查看窗口（可选，仅查看/操作云手机画面时使用；登录已改为面板内短信验证）
docker run -d \
  --name ctyun-dashboard \
  -p 8571:8571 \
  -p 6080:6080 \
  -e DISPLAY=:99 \
  -e CLOUDPHONE_VNC_PORT=6080 \
  -e CLOUDPHONE_VNC_PASSWORD=change-me \
  -e CLOUDPHONE_KEEPALIVE_MODE=auto \
  -e CLOUDPHONE_ROTATE_DWELL_SEC=120 \
  --shm-size=1g \
  -v $(pwd)/data:/app/data \
  --restart unless-stopped \
  mafancn/ctyun-dashboard:latest
```

或使用 GitHub Packages (GHCR) 镜像：
```bash
docker run -d \
  --name ctyun-dashboard \
  -p 8571:8571 \
  -p 6080:6080 \
  -e DISPLAY=:99 \
  -e CLOUDPHONE_VNC_PORT=6080 \
  -e CLOUDPHONE_VNC_PASSWORD=change-me \
  -e CLOUDPHONE_KEEPALIVE_MODE=auto \
  -e CLOUDPHONE_ROTATE_DWELL_SEC=120 \
  --shm-size=1g \
  -v $(pwd)/data:/app/data \
  --restart unless-stopped \
  ghcr.io/mafancn/ctyun-dashboard:latest
```

#### 2. 使用 `docker-compose.yml` 部署：
在任意目录下创建 `docker-compose.yml`：
```yaml
version: '3.8'

services:
  ctyun-dashboard:
    image: mafancn/ctyun-dashboard:latest # 或 ghcr.io/mafancn/ctyun-dashboard:latest
    container_name: ctyun-dashboard
    restart: unless-stopped
    ports:
      - "8571:8571"
      - "6080:6080"   # 云手机有头查看（可选；登录已改为面板内短信验证）
    environment:
      - TZ=Asia/Shanghai
      - PORT=8571
      - CTYUN_DATA_DIR=/app/data
      - DISPLAY=:99
      - CLOUDPHONE_VNC_PORT=6080
      - CLOUDPHONE_VNC_PASSWORD=change-me
      - CLOUDPHONE_KEEPALIVE_MODE=auto
      - CLOUDPHONE_ROTATE_DWELL_SEC=120
    volumes:
      - ./data:/app/data
    shm_size: "1gb"
```
运行启动命令：
```bash
docker compose up -d
```

> 💡 由于内置 Chromium，新镜像会比原版大约 1GB+。国内构建如遇浏览器下载缓慢，可加：
> `docker build --build-arg PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright -t ctyun-dashboard .`

#### 3. 📡 移动公众（公众版）：开箱即用，可选覆盖

移动公众的签名常量（AccessKey / SecretKey / RSA 密钥对）是**官方公众线客户端内置的固定材料**（公开信息），镜像与仓库已内置（`app/ecloud_engine/public_credentials.json`），**默认无需任何额外配置即可添加与保活移动公众账号**。加载优先级：

```
环境变量  >  覆盖文件  >  内置公开常量
```

只有在下面两种情况才需要"覆盖"：
- **平台轮换了这套 Key**，而你还不想升级镜像；
- 你想显式指定自己的一份（多环境隔离 / 审计留痕）。

覆盖方式（任选其一）：
- Docker / Compose：把文件放到 compose 同级的 `data/` 目录（容器内即 `/app/data/ecloud_credentials.json`，与 `./data:/app/data` 挂载天然对齐）；或显式挂载 `-v $(pwd)/credentials.json:/app/data/ecloud_credentials.json:ro`；
- 源码直跑：放到 `app/ecloud_engine/credentials.json`；
- 或用环境变量注入：`ECLOUD_ACCESS_KEY` / `ECLOUD_SECRET_KEY` / `ECLOUD_RSA_PUBLIC_PEM` / `ECLOUD_RSA_PRIVATE_PEM`。

字段形状见 `app/ecloud_engine/credentials.example.json`。这些常量**不含任何账号信息**——手机号、密码、会话 token 只存在本地 `data/` 目录，从不随仓库或镜像分发。

---

### 方式三：从源码直接构建运行

```bash
git clone https://github.com/mafancn/ctyun-dashboard.git
cd ctyun-dashboard

# 使用 Docker Compose 本地构建
docker compose up -d --build

# 或者使用 Node.js 直接运行 (Node.js >= 18)
npm install --omit=dev
node server.js
```

#### 移动云云手机 C 端网页会话（本机桌面运行）

该方案由后台无头 Chromium 打开云手机登录页并代填表单：用户在控制台面板输入手机号、点击「获取验证码」，站点出现安全验证滑块时由侧车自动完成，短信到达后在面板填入验证码即可登录，**全程不会弹出可见浏览器**。检测到云手机 iframe WebSocket 帧活动后，会把 Playwright `storage_state` 和当前云手机页面地址通过 Node 服务端 AES-GCM 加密保存在本地配置中，不会回传浏览器、写入日志或导出到备份。重启时使用该状态尝试无头恢复；会话失效时可在卡片点击「📲 重新登录」。不调用逆向 HTTP 接口。需要安装 Python 3、Playwright 和 Chromium：

```powershell
python -m pip install -r app/cloudphone/requirements.txt
python -m playwright install chromium
```

添加云手机账号后**不会弹出任何浏览器**：面板会直接出现手机号/验证码表单，后台无头 Chromium 负责登录。首次登录完成并检测到云手机页面/WebSocket 后，系统会加密保存登录态并继续无头后台保活。后台会话异常退出时会按退避自动重启（最多 5 次）；没有已保存登录态时，服务重启不会自动打开登录页。生产调度仍建议使用移动云正式企业 OpenAPI。

**Docker / NAS 部署说明：**

- 镜像已内置 Playwright Chromium、Xvfb、x11vnc 和 noVNC，宿主机无需安装浏览器；
- **推荐：面板内短信登录（无需额外端口）**。添加账号或点击卡片「📲 重新登录」后，仪表盘直接显示手机号 + 短信验证码表单；后台无头浏览器**直达 `https://cloud.139.com/#/login`** 并自动代填，首次获取验证码时自动勾选用户协议，出现安全验证滑块时自动完成。用户只需在面板输入手机号和收到的验证码，**不会跳转或弹出浏览器**；登录成功后自动加密保存 token 并转入无头后台保活。
- 备用（查看画面/干预）：卡片上的「🖥️ 有头查看」会打开 `http://<Docker宿主机IP>:6080/vnc.html?autoconnect=1&resize=scale&token=<账号ID>`，每个账号有独立的 Xvfb 显示与 token，互不串屏；该入口只用于查看/操作云手机画面，不是登录入口；
- **6080 是纯 HTTP，不能写成 `https://<host>:6080`**（该端口无 TLS，浏览器会握手失败）。经 nginx 的 HTTPS `/vnc/` 反代实测会在数秒后断开 WebSocket，因此前端固定使用 6080 HTTP 链接；如需 TLS，请在 TCP 层用 stunnel 等终止后再代理到 6080，不要走 HTTP 路径反代；
- noVNC 镜像是账号自己的虚拟显示器：**只有该账号的有头浏览器窗口（登录窗口 / `MIGU_VIEWER_HEADLESS=0` 的咪咕查看器）才会显示**。没有窗口时 noVNC 是黑屏，属于正常现象；先点「重新登录 / 查看画面」再打开即可。不带 `token` 的旧链接只会回到 `default`（容器级 `:99`）或连接失败，请始终使用卡片链接；
- **登录滑块自动验证**：点击「获取验证码」后站点会先弹出「安全验证 / 拖动滑块完成拼图」，后台无头浏览器自动识别缺口，并用带缓动、抖动和末端校正的触摸轨迹完成拼图；失败会自动换图重试（每张图最多 `CLOUDPHONE_SLIDER_MAX_ATTEMPTS` 次，默认 5 次）。滑块通过后才会真正下发短信，用户无需操作。注意：该站点滑块只监听 touch 事件，鼠标拖拽本来就不会有反应，因此有头查看时手动拖拽经常看起来“完全没反应”。
- 自动滑块依赖 `Pillow`（镜像已内置；本机运行请重新执行 `python -m pip install -r app/cloudphone/requirements.txt`）。已不再依赖 numpy。
- 建议设置 `CLOUDPHONE_VNC_PASSWORD`，并且只在内网/可信网络暴露 6080；需要公网访问时请在前面加 HTTPS 反向代理；
- **自动识别保活模式**（`CLOUDPHONE_KEEPALIVE_MODE=auto`，默认）：账号下只有 1 台时使用**独立保活**；多台时自动切换为**轮换保活**，只开一个页面按 `CLOUDPHONE_ROTATE_DWELL_SEC`（默认 120 秒）逐台进入，10 台约 20 分钟一轮。
- 卡片「会话巡检」后新增**轮换停留**下拉框，可选 1 / 5 / 10 / 30 / 60 分钟（或继承默认 2 分钟），按账号保存并即时生效。
- 单台独立模式新增**独立重进**下拉框：关闭 / 1 / 5 / 10 / 30 / 60 分钟（或继承默认 10 分钟），定时主动刷新实例页，防止平台忽略后台 WebSocket；查看画面时自动暂停。
- 查看某台画面时自动切到该台并暂停轮换，关闭查看后恢复。单页面内存约 1.5–2.5GB。
- 如需**所有云手机同时保活**：设置 `CLOUDPHONE_KEEPALIVE_MODE=multi`、`CLOUDPHONE_MAX_PAGES=10`；每台约 300–800MB，5 台建议 6GB、10 台建议 8GB+，并相应提高容器内存。
- 容器至少分配 2GB 内存（轮换单页面）/ 6GB（multi 5 台）/ 8GB+（multi 10 台）并设置 `shm_size: 1gb`（Chromium 需要）；登录态保存后会自动切无头，noVNC 页面可以关闭。

#### 云手机生命周期（continuous / hourly）

- **`continuous`（默认，常驻保活）**：每个账号常驻一套 Python + Playwright + Chromium，多台云手机按「轮换保活」逐台进入并自动切换。适合需要随时保持在线、频繁查看的场景。
- **`hourly`（定时重进，按需查看）**：平台规则是云手机 24 小时未被拉起就会关机。该模式下不为账号常驻浏览器，而是**每台云手机按自己的上次重进时间独立计时**；到点临时拉起无头 worker，进入实例、确认平台 WebSocket 建立后立即 `about:blank` 释放并停止 worker。只有点「👁️ 查看画面」时才临时唤醒 viewer worker，通过 JPEG 帧查看/操作；关闭或空闲 10 分钟自动释放。常驻内存接近 0，代价是首次查看需要等待 5–30 秒拉起浏览器。

启用方式（Docker）：

```bash
-e CLOUDPHONE_LIFECYCLE_MODE=hourly \
-e CLOUDPHONE_PROBE_ACCOUNT_IDS=139 \
-e CLOUDPHONE_PROBE_INTERVAL_SEC=3600
```

- `CLOUDPHONE_PROBE_ACCOUNT_IDS` 支持账号 ID、备注名、登录号码，逗号/空格分隔；留空表示所有云手机账号都启用 hourly。
- `CLOUDPHONE_PROBE_INTERVAL_SEC` 是**环境默认间隔**（默认 3600 秒）。账号卡片上的「重进间隔」可在 **1 / 5 / 10 / 30 / 60 分钟**之间单独设置，设置后立即生效并覆盖环境默认；选择「继承默认」则使用环境值。
- 旧部署残留的 `CLOUDPHONE_LIFECYCLE_MODE=probe` 仍按 `continuous` 处理，不会意外激活。
- 每台手机的到期时间互不影响：A 机 10:00 重进、B 机 10:02 重进，在 5 分钟间隔下 A 机下一轮约 10:05、B 机约 10:07。间隔是账号级设置，计时仍按每台手机独立计算。
- **每台链接使用真实参数**：`#/instance?phoneId=<id>&lockStatus=<平台返回的 0/1>&platformType=<1/2>`。锁定机不会再被写死成 `lockStatus=0`。
- **画面完全进入才算成功**：WS 连上后不会立即记成功；侧车会继续观察，要求连续两次满足“无加载中/连接中文案，且 video 已就绪或截图不是白屏/黑屏”。阈值可用 `CLOUDPHONE_SCREEN_VERIFY_TIMEOUT_SEC`（默认 60）、`CLOUDPHONE_SCREEN_VERIFY_GAP_SEC`（默认 5）、`CLOUDPHONE_SCREEN_WHITE_RATIO`（默认 0.92）、`CLOUDPHONE_SCREEN_BLACK_RATIO`（默认 0.97）调整。
- **每台云手机独立 auth token**：进入实例时捕获 `user/instance/auth` 返回的 `deviceToken` / `resource.token`，仅在画面完全进入后回传，AES-GCM 加密保存到账号的 `cloudphonePhoneSessions`；UI 只显示“token 已记录 + 时间”，不暴露 token 本体。每次成功重进都会刷新该机的 token。
- 查看画面会暂停该账号的定时重进（租约最长 2 小时、空闲 10 分钟自动关闭），关闭后恢复。
- 失败重试仍沿用全局 30 分钟起步的指数退避；间隔只决定成功重进后的下一次到期时间。
- `hourly` 模式不保留常驻连接，平台侧只保证“不到 24 小时被拉起”，不保证随时有实时画面；需要常驻在线时请用 `continuous`。

> 2026-10-29 新增 `hourly`。此前的 24h 串行 `probe` 仍处于停用状态；`hourly` 是独立的显式 opt-in，两者的调度目标不同（`hourly` 只重置 24h 关机计时，不追求持续连接）。

#### 云手机 Node 原生保活（native，账号级 opt-in）

卡片上的「⚡ 原生 API 保活」开启后，日常重进改由 Node 直接调用移动云 H5 接口完成，
**不常驻 Chromium，也不建立 signaling WebSocket**：

- 每台到期时依次调用 `bookRecord`（列表）→ `instancePrepareV2`（拉起）→
  `user/instance/auth`（刷新该机 `deviceToken`）→ `queryLastStreamInfo`（诊断）。
- 签名与请求头与站点一致（`md5(requestId + appId + nToken + appSecret + timestamp)`）；
  `nToken`/`smidV2`/cookie 取自加密保存的 `browserStorageState`。
- **平台规则（2026-10-29 用户确认）**：每台云手机在 **24 小时循环内被“拉起”过**，
  就会进入下一个 24 小时循环。native 模式的 `instancePrepareV2` 就是平台自己的拉起
  动作，因此默认每小时 prepare 一次即可持续续期。
- **成功口径是“拉起完成”**：`prepareProgress` 轮询到 `0`。`prepareProgress` 语义
  （2026-10-29 实测）：`0`=就绪、`1`=已关机、`2/3`=过渡中；**关机进行中（3）调用
  `instancePrepareV2` 会被平台忽略**，驱动会先等状态落到 `0/1` 再 prepare。
- `user/instance/auth` 只负责刷新每机 `deviceToken`：auth 返回 50008 时这次拉起仍算
  成功，只标记 `authOk=false`，下个周期再刷新；它不会推翻一次已完成的拉起。
- `validStatus` 是套餐状态（`NORMAL` 不代表已开机），`instanceStatus` 也不是电源信号
  （同一台机器关机后它可能从 `null` 变成 `31`）；`lastStreamTime` 仅作诊断。
- **冷启动实测**：两个账号关机（`shutdown` 200，`prepareProgress` 落到 `1`，
  auth 返回 50008 无 token）后，仅调用 Node 原生 `instancePrepareV2`，
  `prepareProgress` 在 11–30 秒内回到 `0`，auth 重新返回 `deviceToken`。
- 浏览器仍负责：首次短信登录、登录态/`nToken` 刷新、查看画面、有头查看。
  登录成功后会自动解除 `session_expired` 阻断并排一次原生探针。
- 默认每账号每小时一次；卡片「重进间隔」可选 **1 / 3 / 5 / 10 / 30 / 60 分钟**
  （3 分钟仅在 native 模式展示，避免浏览器模式高频重进），覆盖账号值；
  `CLOUDPHONE_NATIVE_INTERVAL_SEC`（默认 3600）是环境默认。
- 原生账号仍受 `features.keepAlive` 总开关约束；关闭开关即停止调度。
- 列表级 401/登录类错误才会标记 `session_expired` 并通知重新登录；单台
  `user/instance/auth` 失败只会让本次 token 未刷新（`authOk=false`），不影响拉起结论，
  也不会误触发重新登录。50008「Overprovisioning backup in progress」只影响 token 刷新。
- 回滚：取消勾选即可，账号立即恢复原 `continuous`/`hourly` 浏览器路径；
  无需改镜像或迁移数据。

> 仍保留的兜底：协调器在“超过 20 小时未成功拉起”时告警，避免任何一次平台接口异常
> 静默拖过 24 小时循环。原来的 26 小时对照实验继续保留观察，但不再是 native 上线的
> 前置条件——24 小时循环规则已由用户确认，“拉起过即进入下一循环”。

若卡片出现 `0xC0000142 STATUS_DLL_INIT_FAILED`：这是 Windows 未能初始化 Python 子进程（不是保活逻辑失败）。侧车现在通过 `CREATE_NO_WINDOW` 完全脱离父控制台，并清理继承的 `PYTHONHOME` / `PYTHONSTARTUP`；如果仍然出现，通常是父控制台已经损坏（本机 Windows 10 LTSC 2019 的 PowerShell 存在 GB18030 控制台崩溃）、杀软拦截或系统需要重启。建议用 `start_dashboard.bat`（cmd 控制台）而不是 PowerShell 启动服务，重启后重新点「重新登录 / 更新登录态」；同时为 Python 安装目录和 Playwright 浏览器目录添加杀软排除。系统不会对该退出码做自动重启。

---

#### 咪咕快游云电脑（migufun）

添加账号后直接在面板内完成登录（微信扫码 / 短信验证码 / 手机密码），不需要打开浏览器：

- **本机桌面 / Docker**：面板弹窗内微信扫码，或输入手机号 + 短信验证码 / 密码；后台隐藏浏览器完成 passport 会话，登录成功后自动打开云电脑画面。触发风控时会显示图形验证码，输入后重试即可。
- **实时画面 / 浏览器独占会话**：面板内查看器按约 2 帧/秒显示 JPEG，支持点击、滑动、文本和按键；默认 `MIGU_VIEWER_HEADLESS=0`，查看画面渲染在账号自己的 Xvfb 显示，可直接通过 noVNC 查看云电脑本体。有头查看器/登录窗口会通过 kiosk + CDP 进入全屏，noVNC 只显示云电脑画面（不显示浏览器标签栏/地址栏），并按窗口等比缩放。设为 `1` 则查看器无头运行（更省资源），此时只能用面板内置截图查看器。画面在线时浏览器独占会话，原生链不再重连（防同设备顶号中断游戏会话）；隐藏弹窗不结束会话，只有「结束会话」才停止。
- **周期性模拟真人操作（不重进、不刷新）**：常驻画面在线时，侧车每 `MIGU_ACTIVITY_SEC`（默认 300 秒，带 ±20% 随机浮动）在同一云电脑会话内产生一段 2~3 秒的真人操作：2~3 段带加减速和抖动的鼠标移动、偶发滚轮、以及 F15 等安全功能键。动作通过页面现有的 WebRTC 控制通道下发，**不导航、不刷新、不重新 join**，因此不会重置云电脑；检测到真人正在操作（`MIGU_ACTIVITY_QUIET_SEC` 内有过页面输入）时自动跳过，避免抢鼠标。`MIGU_ACTIVITY_CLICK=1` 可启用点击（默认关闭，避免误触桌面/游戏按钮）；`MIGU_ACTIVITY_SEC=0` 可关闭。
- **2007 保数据策略**：平台提示「游戏已退出 / 错误码 2007」时，`MIGU_AUTO_RESTART` 默认 `0`，侧车**只告警、不自动点「重启」**，避免新开会话重置桌面；「继续游戏」只是关闭提示、不新建会话，仍然自动点击。设为 `1` 才恢复自动重启（会重置云电脑数据）。侧车连续重启无效时默认也不刷新页面，只有显式 `MIGU_AUTO_RELOAD=1` 才允许刷新兜底。

关键环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `MIGU_PYTHON` | `python3` / `python` | Playwright 解释器 |
| `MIGU_HEARTBEAT_MS` | `5000` | 原生心跳周期；服务端返回 5000 时以服务端为准 |
| `MIGU_JOIN_TIMEOUT_MS` | `15000` | 发送 join 后等待命令 8 的超时 |
| `MIGU_SESSION_TTL_MS` | `3600000` | 本地保守会话寿命；到期后重新走浏览器获取新会话 |
| `MIGU_LAUNCH_TIMEOUT_MS` | `240000` | 等待人工登录/进入云电脑的最长时间 |
| `MIGU_MAX_RECONNECT` | `5` | 非终态断线的最大重连次数 |
| `MIGU_RECONNECT_BACKOFF` | `1000,3000,5000,7000,9000` | 重连退避（毫秒） |
| `MIGU_ACTIVITY_SEC` | `300` | 画面在线时模拟真人操作的间隔（秒，带 ±20% 浮动）；`0` 关闭；兼容旧 `MIGU_ANTI_IDLE_SEC` |
| `MIGU_ACTIVITY_KEY` | `F15` | 模拟操作附带的安全按键；仅支持 `F13`/`F14`/`F15`/`Shift`/`Control`/`Alt`；兼容旧 `MIGU_ANTI_IDLE_KEY` |
| `MIGU_ACTIVITY_CLICK` | `0` | 是否在模拟操作末尾点击一次（`1` 开启；有误触风险） |
| `MIGU_ACTIVITY_WHEEL` | `1` | 是否偶发滚轮动作 |
| `MIGU_ACTIVITY_QUIET_SEC` | `60` | 检测到真人输入后多少秒内不模拟操作；需小于 `MIGU_ACTIVITY_SEC` |
| `MIGU_AUTO_RESTART` | `0` | 2007「游戏已退出」后是否自动点「重启」；默认 `0` 保数据（只告警不重启），`1` 才自动恢复（会重置桌面） |
| `MIGU_AUTO_RELOAD` | `0` | 连续重启无效时是否刷新页面兜底；默认关闭，因为刷新会重新进入并重置云电脑 |
| `MIGU_CHROMIUM_NO_SANDBOX` | `0`（Docker 镜像为 `1`） | 容器内启动 Chromium 需要 |

## 🔑 初始登录信息

- **访问地址**：`http://你的服务器IP:8571`
- **默认管理员账号**：`admin`
- **默认初始密码**：`admin123`
*(首次登录后，请立即在右上角头像菜单中修改密码)*

---

## 📁 项目结构

```
ctyun-dashboard/
├── server.js                 # 核心 HTTP/SSE 服务、双云驱动整合、API 路由
├── app/
│   ├── auth_manager.js       # 多用户会话、密码哈希、个人通知偏好
│   ├── ctyun_encryption.js   # 天翼云 REDQ RSA-OAEP 加解密核心
│   ├── ydpc/                 # 移动云电脑原生驱动 (零 Python 依赖)
│   │   ├── soho_client.js    #   SOHO REST 签名/加密/登录/心跳、官方关机/重启
│   │   ├── cag_client.js     #   ZTEC CAG TCP 三阶段握手
│   │   ├── mqtt_client.js    #   官方 MQTT 3.1.1 over TLS 长连接
│   │   └── ydpc_client.js    #   保活守护看门狗与生命周期管理
│   ├── migu/                 # 咪咕快游：union-access 原生保活 + Playwright 启动侧车
│   │   ├── migu_client.js    #   会话管理、5 秒心跳、退避重连、状态指标
│   │   ├── migu_protocol.js  #   [0x0D][cmd][protobuf] 帧编解码
│   │   ├── migu_constants.js #   端点/命令码/周期集中热修
│   │   ├── migu_launcher.js  #   Node 侧启动器（解析 Python 事件）
│   │   └── migu_launch.py    #   Playwright：登录/进入云电脑/抓 join 帧
│   ├── teleagent/            # TeleAgent：manager API + 天翼云 CLINK 三通道会话保活
│   │   ├── teleagent_api.js  #   实例列表/启动/换票/心跳（operationToken）
│   │   ├── ctyun_transport.js#   RSA 协商 + AES 报文 + getConnectDataByToken
│   │   ├── clink_channel.js  #   单通道 REDQ/SPICE ticket/心跳状态机
│   │   ├── clink_session.js  #   MAIN/DISPLAY/INPUTS 编排 + 假鼠标
│   │   ├── keepalive_worker.js#  L1 巡检 + L2 会话监管 + 让位/退避
│   │   └── teleagent_client.js#  dashboard 客户端契约（resolveTask/worker/metrics）
│   ├── tasks/                # 官方任务自动化 (签到/AI对话/挂机/兑换/调度)
│   └── static/               # 前端控制台 (原生 HTML/CSS/JS，无构建步骤)
├── data/                     # 运行时数据目录 (配置加密落盘，建议挂载持久化)
├── Dockerfile
└── docker-compose.yml
```

---


## 🔒 安全规范

1. **工业级加密**：所有云电脑账号密码及重要凭据均采用 AES-256-GCM 加密落盘；
2. **多租户权限隔离**：未登录访客完全阻断；普通用户仅能查看与操作自己名下的云电脑与日志；全局系统设置仅管理员可访问；
3. **SSRF 防御**：Webhook 推送严格校验目标地址，自动拦截本地回环与私有网段。

---

## 📜 免责声明

*本项目仅供自动化运维、技术研究与学习交流使用，请遵守天翼云、中国移动云电脑平台相关使用规范与协议。*

借鉴了ecloud-cmsszte-alive；leleji/CtYun等项目
