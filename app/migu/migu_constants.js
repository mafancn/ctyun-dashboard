'use strict';

/**
 * 咪咕快游云电脑协议常量。
 *
 * 2026-10-26 实测结论（见 migu_reverse/protocol_findings.md）：
 *   - 保活长链是 TONGOTECH mg-union-access，不是 saasSocket；
 *   - 帧格式：[0x0D][uint32 LE 命令码][protobuf]；
 *   - 命令 5/6 是心跳，服务端返回 5000ms；
 *   - 命令 7/8 是 join，命令 17 是会话推送，37/38 只在建连后出现一次。
 *
 * 所有端点与消息码集中在这里，平台改版时只改这一处。
 */

const path = require('path');

const CONSOLE_URL = 'https://www.migufun.com/middlepc/tabPage/1006';
// 实测「进入云电脑」后的页面地址（gameId 700000000 = 云电脑）。
// 查看画面/启动时直接导航到这里，避免停在控制台首页。
const CLOUD_URL = 'https://www.migufun.com/miguplay/middleGame/gameplay/700000000?gameName=%E4%BA%91%E7%94%B5%E8%84%91';
// union-passport 登录（2026-10-27 实测）：
//   qrcLogin/qrcquery 支持扫码；/login 页面支持手机密码（页面内 RSA）。
const PASSPORT_LOGIN_BASE = 'https://passport.migu.cn/login';
const PASSPORT_LOGIN_SOURCE_ID = '206071';
const LOGIN_CALLBACK_URL = 'https://www.migufun.com/miguplay/html/login/loginResult.html';
const LOGIN_ORIGIN_URL = 'https://www.migufun.com/middlepc/tabPage/1006';
const UNION_WS_HOST = 'mg-union-access.tongotech.com';
const UNION_WS_PATH = '/v1/endpoint';
const GAMELINK_WS_HOST = 'gamelink-pc.migufun.com';

const FRAME_MAGIC = 0x0D;

const CMD = Object.freeze({
  HEARTBEAT_REQ: 5,
  HEARTBEAT_RESP: 6,
  JOIN_REQ: 7,
  JOIN_RESP: 8,
  SESSION_PUSH: 17,
  RENEW_REQ: 37,
  RENEW_RESP: 38
});

const DEFAULT_HEARTBEAT_MS = 5000;
const MIN_HEARTBEAT_MS = 1000;
const DEFAULT_JOIN_TIMEOUT_MS = 15000;
// 长链断开后按此序列退避；超过末项后固定在末项（默认 60 秒）继续重试。
// 旧默认只有 1/3/5/7/9 秒共 5 次，累计约 25 秒就判死，一次稍长的断网
// 就会让会话终结、云电脑桌面被平台重置。
const DEFAULT_RECONNECT_BACKOFF_MS = [1000, 3000, 5000, 10000, 20000, 30000, 60000];
const RECONNECT_MAX_DELAY_MS = 60 * 1000;
// 兼容旧配置：仅当 MIGU_RECONNECT_FOREVER=0 时，maxReconnect 才作为重试上限。
const DEFAULT_MAX_RECONNECT = 5;
const DEFAULT_RECONNECT_FOREVER = true;
const RECONNECT_JITTER_RATIO = 0.2;
// 命令 38 实测返回 4300000（约 71.7 分钟）。本地不再用它判死会话，
// 只作为续期调度的参考：下一次续期 = TTL * RENEW_TTL_RATIO。
const DEFAULT_SESSION_TTL_MS = 60 * 60 * 1000;
const RENEW_TTL_RATIO = 0.5;
const MIN_RENEW_MS = 30 * 1000;
const DEFAULT_LAUNCH_TIMEOUT_MS = 240 * 1000;

function readInt(env, name, fallback) {
  const raw = env[name];
  if (raw == null || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.floor(value) : fallback;
}

function readRatio(env, name, fallback) {
  const raw = env[name];
  if (raw == null || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function parseBackoff(raw, fallback) {
  if (!raw) return fallback;
  const values = String(raw)
    .split(',')
    .map((item) => Number(item.trim()))
    .filter((value) => Number.isFinite(value) && value > 0);
  return values.length > 0 ? values : fallback;
}

function getRuntimeConfig(env = process.env) {
  return {
    heartbeatMs: Math.max(MIN_HEARTBEAT_MS, readInt(env, 'MIGU_HEARTBEAT_MS', DEFAULT_HEARTBEAT_MS)),
    joinTimeoutMs: Math.max(1000, readInt(env, 'MIGU_JOIN_TIMEOUT_MS', DEFAULT_JOIN_TIMEOUT_MS)),
    reconnectBackoffMs: parseBackoff(env.MIGU_RECONNECT_BACKOFF, DEFAULT_RECONNECT_BACKOFF_MS),
    // 默认无限重连：断网、NAT 超时、进程抖动都只退避，不主动放弃会话。
    reconnectForever: env.MIGU_RECONNECT_FOREVER !== '0',
    maxReconnect: Math.max(0, readInt(env, 'MIGU_MAX_RECONNECT', DEFAULT_MAX_RECONNECT)),
    reconnectMaxDelayMs: Math.max(1000, readInt(env, 'MIGU_RECONNECT_MAX_DELAY_MS', RECONNECT_MAX_DELAY_MS)),
    reconnectJitterRatio: Math.min(0.5, Math.max(0, readRatio(env, 'MIGU_RECONNECT_JITTER', RECONNECT_JITTER_RATIO))),
    sessionTtlMs: Math.max(60 * 1000, readInt(env, 'MIGU_SESSION_TTL_MS', DEFAULT_SESSION_TTL_MS)),
    // 未拿到 command 38 的 TTL 时使用该兜底间隔；拿到后按 TTL * renewTtlRatio 自适应。
    renewIntervalMs: Math.max(60 * 1000, readInt(env, 'MIGU_RENEW_INTERVAL_MS', 50 * 60 * 1000)),
    renewTtlRatio: Math.min(0.9, Math.max(0.1, readRatio(env, 'MIGU_RENEW_TTL_RATIO', RENEW_TTL_RATIO))),
    initialRenewDelayMs: Math.max(0, readInt(env, 'MIGU_INITIAL_RENEW_DELAY_MS', 5000)),
    launchTimeoutMs: Math.max(30 * 1000, readInt(env, 'MIGU_LAUNCH_TIMEOUT_MS', DEFAULT_LAUNCH_TIMEOUT_MS)),
    python: env.MIGU_PYTHON || '',
    cloudUrl: env.MIGU_CLOUD_URL || CLOUD_URL,
    launcherScript: path.join(__dirname, 'migu_launch.py'),
    headless: env.MIGU_HEADLESS === '1',
    // 查看画面默认无头：由面板内 JPEG 查看器显示，不弹外部 Chromium。
    // 若某些环境 WebRTC 视频截图异常，可设 MIGU_VIEWER_HEADLESS=0 用有头窗口。
    viewerHeadless: env.MIGU_VIEWER_HEADLESS !== '0',
    noSandbox: env.MIGU_CHROMIUM_NO_SANDBOX === '1',
    // 原生控制通道：不打开 viewer 也能持续产生真实输入，避免平台 flow inactive 回收。
    // 实测心跳/续期正常仍会在 1.5~2.3 小时后被回收，只有真实输入才续命。
    nativeControlEnabled: env.MIGU_NATIVE_CONTROL !== '0',
    nativeInputIntervalMs: Math.max(30 * 1000, readInt(env, 'MIGU_NATIVE_INPUT_SEC', 60) * 1000),
    nativeRetryDelayMs: Math.max(10 * 1000, readInt(env, 'MIGU_NATIVE_RETRY_SEC', 30) * 1000),
    // 平台侧结束会话（code=4000 game over / flow inactive timeout）后自动重新进入云电脑。
    // 实测 2026-11-03 05:07 四台在同一秒被判 game over，不自动恢复就会一直关着。
    // 此时会话已由平台销毁，重新进入不会额外损失数据。
    autoRelaunchOnSessionEnd: env.MIGU_AUTO_RELAUNCH !== '0',
    autoRelaunchDelayMs: Math.max(30 * 1000, readInt(env, 'MIGU_AUTO_RELAUNCH_DELAY_SEC', 180) * 1000),
    autoRelaunchMinIntervalMs: Math.max(5 * 60 * 1000, readInt(env, 'MIGU_AUTO_RELAUNCH_INTERVAL_SEC', 1800) * 1000)
  };
}

module.exports = {
  CONSOLE_URL,
  CLOUD_URL,
  PASSPORT_LOGIN_BASE,
  PASSPORT_LOGIN_SOURCE_ID,
  LOGIN_CALLBACK_URL,
  LOGIN_ORIGIN_URL,
  UNION_WS_HOST,
  UNION_WS_PATH,
  GAMELINK_WS_HOST,
  FRAME_MAGIC,
  CMD,
  DEFAULT_HEARTBEAT_MS,
  MIN_HEARTBEAT_MS,
  DEFAULT_JOIN_TIMEOUT_MS,
  DEFAULT_RECONNECT_BACKOFF_MS,
  RECONNECT_MAX_DELAY_MS,
  DEFAULT_MAX_RECONNECT,
  DEFAULT_RECONNECT_FOREVER,
  RECONNECT_JITTER_RATIO,
  DEFAULT_SESSION_TTL_MS,
  RENEW_TTL_RATIO,
  MIN_RENEW_MS,
  DEFAULT_LAUNCH_TIMEOUT_MS,
  getRuntimeConfig
};
