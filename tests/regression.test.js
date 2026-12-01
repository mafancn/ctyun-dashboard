#!/usr/bin/env node
'use strict';

/**
 * ============================================================================
 * 结构性回归测试网 (Regression Net) —— ctyun-dashboard
 * ============================================================================
 * 目的：让"修好 A 却弄坏 B"在机械层面变成不可能。
 *
 * 背景：本项目历史上"签到 / 1 小时挂机 / AI 对话"三类问题反复复发，根因不是某一处
 * 写错，而是四类结构性缺陷被反复重新引入：
 *   暗线 A：开关语义分散读取（keepaliveEnabled / taskEnabled / autoSign / cloudHang 相互渗透）
 *   暗线 B：无客户端在场证据就盲目重连（45 秒顶人 → 被官方客户端踢下线）
 *   暗线 C：用固定时间窗"猜"异步结果（打卡认领窗口结束即当成功）
 *   暗线 D：丢弃错误证据（catch(e){} 静默吞掉 fetch failed / 数据读取失败）
 *
 * 本文件把这些结构性约束固化为可执行断言：任何人再次写出上述模式，`npm test` 立刻变红。
 *
 * 断言分两类：
 *   1) 静态结构断言 —— 直接读源码文本，断言"危险模式不存在 / 安全模式存在"；
 *   2) 行为断言 —— 从 server.js 抽取权威开关解析函数 resolveTaskEnabled 后真实调用，
 *      验证语义正确（尤其是 sign -> autoSign 的字段映射，见 #43）。
 *
 * 零依赖，直接 `node tests/regression.test.js`。
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const membership = require('../app/membership');
const { AuthManager } = require('../app/auth_manager');
const { CloudPhoneClient, isCloudphoneSessionUrl, shouldAutoRestart, computeViewerExpiry, WINDOWS_DLL_INIT_FAILED } = require('../app/cloudphone/web_keepalive_client');
const nativeClient = require('../app/cloudphone/native_client');
const miguProtocol = require('../app/migu/migu_protocol');
const miguConstants = require('../app/migu/migu_constants');
const miguNativeControl = require('../app/migu/migu_native_control');
const { executeNativeSign, executeNativeAiChat } = require('../app/tasks/native_tasks');
const captchaManager = require('../app/captcha');
const teleagentApi = require('../app/teleagent/teleagent_api');
const { spiceTicket } = require('../app/teleagent/clink_channel');
const { buildLoginInfo } = require('../app/teleagent/clink_session');
const { decodeJwtExp } = require('../app/teleagent/keepalive_worker');
const teleagentLogin = require('../app/teleagent/login');
const { TeleAgentClient } = require('../app/teleagent/teleagent_client');
const {
  parseProbeConfig,
  isProbeLifecycle,
  isHourlyLifecycle,
  sanitizeProbeText,
  normalizeProbeRecord,
  nextRetryDelayMs,
  mergeKnownPhones,
  computeDuePhones,
  computeNextDueAt,
  reconcileProbeState,
  resolveCloudphonePowerState,
  ProbeMutex,
  CloudphoneProbeCoordinator
} = require('../app/tasks/cloudphone_probe');

const ROOT = process.env.CTYUN_TEST_ROOT
  ? path.resolve(process.env.CTYUN_TEST_ROOT)
  : path.resolve(__dirname, '..');
// 统一换行符为 LF：源码在 Windows 下是 CRLF，若不正则化，所有跨行正则（如 finally 块、
// 代码块抽取）都会因 \r 静默失配 —— 这是测试网自身最容易踩的坑。
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');

/**
 * 剥离行注释（保留 URL 里的 `//`）。
 *
 * 【测试自身缺陷修复 2026-09-23】凡是"扫描源码里有没有某个调用"的断言，都必须先剥注释：
 * 注释是散文，不是代码。曾出现 `// ... Node fetch(undici) 的默认超时是 ...` 被
 * `/(?<![\w$])fetch\s*\(/` 误判为"裸露的 fetch 调用"，导致测试网误报（第二次踩同类坑：
 * 第一次是把注释里的写法当成生产代码，见组 7 指纹扫描的同类经验）。
 * 本文件不含块注释；URL 的 `//` 前面紧邻 ':'，据此区分。
 */
const stripLineComments = (code) =>
  code
    .split('\n')
    .map((line) => {
      const idx = line.indexOf('//');
      if (idx === -1) return line;
      if (idx > 0 && line[idx - 1] === ':') return line; // http:// 等 URL，保留
      return line.slice(0, idx);
    })
    .join('\n');

const server = read('server.js');
const scheduler = read('app/tasks/scheduler.js');
const native = read('app/tasks/native_tasks.js');

let passed = 0;
let failed = 0;
const lines = [];

function group(title) {
  lines.push(`\n${title}`);
}

function test(name, fn) {
  try {
    const r = fn();
    // 【2026-09-26 新增护栏】禁止把 async 断言注册到 test()。
    // test() 是同步的、不会 await：async 测试的断言失败会变成"未处理的 Promise"，
    // 跑出来既没有 FAIL 行（**静默漏检**），又会让变异验证判 BROKEN。
    // 本条自身就是这么被变异验证抓出来的（M87）。async 一律用 testAsync()。
    if (r && typeof r.then === 'function') {
      if (typeof r.catch === 'function') r.catch(() => {}); // 防止稍后冒泡成未处理拒绝
      throw new Error('async 断言必须用 testAsync() 注册：test() 不会 await，断言会静默失效');
    }
    passed++;
    lines.push(`  ok    ${name}`);
  } catch (e) {
    failed++;
    const msg = String(e && e.message ? e.message : e).split('\n').join('\n        ');
    lines.push(`  FAIL  ${name}`);
    lines.push(`        ${msg}`);
  }
}

/**
 * 异步断言登记。
 *
 * 【2026-09-23 补强】原测试网只能跑同步断言，于是"启动流程里的运行期 ReferenceError /
 * 未被 await 的 Promise 卡死"这类**必须真实执行才能暴露**的缺陷完全无法覆盖 ——
 * 组 13 记录的"移动云保活静默停摆"事故正是这样漏出去的（静态断言只看到符号存在，
 * 而 ReferenceError 只会在默认参数求值时炸）。
 * 登记后的断言在本文件末尾按序 await 执行，再统一出汇总。
 */
const asyncTests = [];
function testAsync(name, fn) {
  asyncTests.push({ name, fn });
}

/** 断言源码中不存在某模式（去掉注释后再匹配，避免注释里的反例说明误报）
 *  顺序很关键：必须先剥行注释，再剥块注释。
 *  因为源码里存在 `app/tasks/` 后跟星号的这种写法，它写在行注释中，却包含块注释的起始符号。
 *  若先剥块注释，就会从该起始符号一路吞到很远处的下一个块注释结束符，连带删掉真实代码。 */
/**
 * 去除 JS 源码中的注释 —— **字符串感知**版本。
 *
 * 【2026-09-23 修正】旧实现用裸正则直接删注释，存在一个会"吃掉真实代码"的缺陷：
 *   源文件里 HTTP 头的 Accept 占位值（形如 星号+斜杠+星号）中的 "斜杠+星号"
 *   会被当成块注释开头，正则一路吞到下一个 "星号+斜杠"，
 *   把中间**真正的运行时代码**（含日志语句）一并删掉。
 *   实测它曾吞掉 cag_boot.js 中一条 warning 日志字符串（约 2300 字符区间），
 *   导致"降级必须留证"这类断言对真实代码视而不见 —— 假阳性/假阴性都会出现。
 *
 * 因此改为状态机扫描：只在**字符串/模板字面量之外**识别并剔除注释。
 */
function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  let state = 'code'; // code | line | block | sq | dq | tpl
  while (i < n) {
    const c = src[i];
    const c2 = src.slice(i, i + 2);
    if (state === 'code') {
      if (c2 === '//') { state = 'line'; i += 2; continue; }
      if (c2 === '/*') { state = 'block'; i += 2; continue; }
      if (c === "'") { state = 'sq'; out += c; i++; continue; }
      if (c === '"') { state = 'dq'; out += c; i++; continue; }
      if (c === '`') { state = 'tpl'; out += c; i++; continue; }
      out += c; i++; continue;
    }
    if (state === 'line') {
      if (c === '\n') { state = 'code'; out += c; }
      i++; continue;
    }
    if (state === 'block') {
      if (c2 === '*/') { state = 'code'; i += 2; continue; }
      if (c === '\n') out += c; // 保留换行，维持行号大致对齐
      i++; continue;
    }
    // 字符串/模板内部：保留内容，仅处理转义与结束引号
    if (c === '\\') { out += c2; i += 2; continue; }
    if (state === 'sq' && c === "'") { state = 'code'; out += c; i++; continue; }
    if (state === 'dq' && c === '"') { state = 'code'; out += c; i++; continue; }
    if (state === 'tpl' && c === '`') { state = 'code'; out += c; i++; continue; }
    out += c; i++;
  }
  return out;
}

const serverCode = stripComments(server);
const schedulerCode = stripComments(scheduler);
const nativeCode = stripComments(native);

// ============================================================================
// 组 1 · 暗线 A：开关语义必须只有单一权威入口
// ============================================================================
group('组 1 · 开关语义单一入口（暗线 A）');

test('server.js 定义 TASK_FEATURE_KEY 且把 sign 映射到 autoSign（#43 字段漂移）', () => {
  assert.ok(/TASK_FEATURE_KEY/.test(serverCode), '未找到 TASK_FEATURE_KEY');
  assert.ok(
    /TASK_FEATURE_KEY\s*=\s*\{[^}]*sign:\s*'autoSign'[^}]*\}/.test(serverCode),
    "TASK_FEATURE_KEY 必须包含 sign: 'autoSign'，否则账号级打卡开关读取到 undefined 而失效"
  );
});

test('server.js 暴露 resolveTask 统一入口', () => {
  assert.ok(/resolveTask\s*\(\s*taskType/.test(serverCode), '缺少 CtYunClient.resolveTask');
  assert.ok(/function\s+resolveTaskEnabled\s*\(/.test(serverCode), '缺少 resolveTaskEnabled');
});

test('server.js 不得再出现挂机/保活执行闸门的原始字段直读', () => {
  const bad = [
    /if\s*\(\s*d\.keepaliveEnabled\s*===\s*false\s*\)\s*continue/,
    /if\s*\(\s*\w+\.taskEnabled\s*===\s*false\s*\)\s*continue/,
  ];
  for (const re of bad) {
    assert.ok(!re.test(serverCode), `检测到原始字段直读闸门：${re}`);
  }
});

test('scheduler.js 不得就地读取 acc.features 的任务开关', () => {
  const bad = [
    /acc\.features\?\.autoSign\s*!==\s*false/,
    /acc\.features\?\.aiChat\s*!==\s*false/,
    /acc\.features\?\.cloudHang\s*!==\s*false/,
    /acc\.features\?\.keepAlive\s*!==\s*false/,
    /\bf\.autoSign\s*!==\s*false/,
    /\bf\.aiChat\s*!==\s*false/,
    /\bf\.cloudHang\s*!==\s*false/,
  ];
  for (const re of bad) {
    assert.ok(!re.test(schedulerCode), `调度器仍在直读开关字段：${re}`);
  }
});

test('scheduler.js 提供 taskGate 统一入口，且兜底映射与 server.js 一致（sign -> autoSign）', () => {
  assert.ok(/taskGate\s*\(/.test(schedulerCode), '缺少 scheduler.taskGate');
  assert.ok(
    /taskType\s*===\s*'sign'\s*\?\s*'autoSign'\s*:\s*taskType/.test(schedulerCode),
    'scheduler.taskGate 兜底映射必须 sign -> autoSign'
  );
});

// ============================================================================
// 组 2 · 暗线 B：不得在无证据情况下重连 / 顶人
// ============================================================================
group('组 2 · 挂机不得盲重连（暗线 B）');

test('server.js 存在 "Unverified Channel Close" 证据缺失标记', () => {
  assert.ok(
    /Unverified Channel Close/.test(server),
    '缺少"通道关闭但无客户端在场证据"的显式标记，退化为 unknow 重连'
  );
});

test('server.js 的挂机中断判定必须返回 unverified 分支（不对称判定）', () => {
  assert.ok(/diagnoseHangInterruption/.test(serverCode), '缺少 diagnoseHangInterruption');
  assert.ok(/unverified/.test(serverCode), '缺少 unverified 判定结果');
});

test('server.js 存在重连预算上限字段（防止无限重连顶人）', () => {
  assert.ok(/hangReconnectCount/.test(serverCode), '缺少 hangReconnectCount 重连预算');
  assert.ok(/hangUnverifiedStreak/.test(serverCode), '缺少 hangUnverifiedStreak 退避计数');
});

// ============================================================================
// 组 2.1 · 挂机并发互踢 / 重试预算 / 重启恢复（2026-10-27 线上排障）
// ----------------------------------------------------------------------------
// 线上现象：大量天翼云账号的「使用1小时」任务耗时 0.5~3.5 小时仍完不成。
// 根因：
//   ① 定时主流程 / 分项 Cron / 新账号补跑 / 手动触发 / 重试定时器可同时为同一
//      账号启动挂机；两个会话互相顶掉，并把对方会话的计时误判为"真实客户端在用"，
//      双方反复让位 → 整天空转。
//   ② hangRetryCount 只在达成时清零，不按天归零；前一天用满 24 次后，第二天首次
//      尝试就报"已达上限"，日志却声称明日会执行。
//   ③ 重试定时器只在内存，重启后丢失；所有分项由 Cron 管辖时开机补跑引擎休眠，
//      未完成账号要等到下一个 04:00/06:00。
//   ④ 中断鉴别把单次延迟落账当成"真实客户端在用"，造成误让位。
// ============================================================================
group('组 2.1 · 挂机必须单账号串行、重试预算按天归零、重启可恢复');

test('runHangTask 必须有账号级互斥入口（并发触发不得重复执行）', () => {
  assert.ok(/hangTaskPromise/.test(serverCode), '缺少 hangTaskPromise 账号级互斥锁');
  assert.ok(
    /async runHangTask\(onLog = console\.log\)[\s\S]{0,900}?hangTaskPromise[\s\S]{0,500}?_runHangTaskInternal/.test(serverCode),
    'runHangTask 必须先检查并持有互斥锁，再转入内部执行体'
  );
  assert.ok(/_runHangTaskInternal\s*\(/.test(serverCode), '内部执行体必须与入口分离');
  assert.ok(/isHangTaskRunning\(\)\s*\{/.test(serverCode), '必须提供 isHangTaskRunning 供调度层复用');
});

test('调度 Cron 触发挂机前必须复用账号级互斥状态', () => {
  const hits = schedulerCode.match(/isHangTaskRunning/g) || [];
  assert.ok(hits.length >= 2, `Cron 的两条触发路径都必须先检查 isHangTaskRunning（实际 ${hits.length} 处）`);
});

test('挂机重试预算必须按北京日期归零，且"未执行"不占用 24 次动作预算', () => {
  assert.ok(/hangRetryDate/.test(serverCode), '缺少 hangRetryDate 记录预算所属日期');
  assert.ok(/_resetHangRetryBudgetIfNewDay/.test(serverCode), '缺少跨日归零方法');
  assert.ok(
    /_resetHangRetryBudgetIfNewDay\(\)/.test(serverCode),
    '跨日归零方法必须被真正调用'
  );
  assert.ok(/hangIdleRetryCount/.test(serverCode), '缺少"未执行续跑"独立计数');
  assert.ok(/countAction\s*!==\s*false/.test(serverCode), 'scheduleHangRetry 必须支持 countAction 选项');
  const idleCalls = serverCode.match(/scheduleHangRetry\(onLog,\s*\{\s*countAction:\s*false\s*\}\)/g) || [];
  assert.ok(
    idleCalls.length >= 4,
    `官方不可读 / 打卡让位 / 网页操作 / 客户端冷却 四类"未执行"续跑不得占用动作预算（实际 ${idleCalls.length} 处）`
  );
});

test('重启后必须为未达成的天翼云账号安排挂机恢复（不能等到下一个 Cron）', () => {
  assert.ok(/function scheduleStartupHangRecovery\(/.test(serverCode), '缺少启动挂机恢复函数');
  assert.ok(
    /scheduleStartupHangRecovery[\s\S]{0,200}?setTimeout|setTimeout\(scheduleStartupHangRecovery/.test(serverCode),
    '启动挂机恢复必须被定时调用'
  );
  assert.ok(/platform === 'ctyun'/.test(serverCode), '启动恢复必须限定天翼云账号');
  assert.ok(
    /resolveTaskEnabled\(acc, null, 'cloudHang'\)/.test(serverCode),
    '启动恢复必须走权威开关入口，而不是直读 features'
  );
  assert.ok(/client\.runHangTask\(/.test(serverCode), '启动恢复必须真正触发挂机执行体');
});

test('中断鉴别必须连续两次增长才判定真实客户端（单次延迟落账不算）', () => {
  assert.ok(/maxRiseStreak/.test(serverCode), '缺少连续增长计数');
  assert.ok(/maxRiseStreak\s*>=\s*2/.test(serverCode), '必须连续两次采样增长才让位');
  assert.ok(
    !/const verdict = delta >= 30/.test(serverCode),
    '不得继续用单次增量阈值作为"真实客户端在用"的唯一判据'
  );
});

// ============================================================================
// 组 3 · 暗线 C：打卡不得用固定窗口"猜"成功
// ============================================================================
group('组 3 · 打卡判定必须以官方确认（暗线 C）');

test('server.js 提供跨分钟复检机制 scheduleSignVerify / isSignTaskDone', () => {
  assert.ok(/scheduleSignVerify/.test(serverCode), '缺少 scheduleSignVerify');
  assert.ok(/isSignTaskDone/.test(serverCode), '缺少 isSignTaskDone');
});

test('native_tasks.js 打卡存在 pendingVerify 待确认态', () => {
  assert.ok(/pendingVerify/.test(nativeCode), '缺少 pendingVerify 待官方确认态');
});

test('native_tasks.js 所有"待确认"返回必须同时显式声明 isCompleted:false', () => {
  const returns = nativeCode.match(/return\s*\{[^}]*pendingVerify\s*:\s*true[^}]*\}/g) || [];
  assert.ok(returns.length > 0, '未找到任何"待官方确认 (pendingVerify: true)"的返回语句');
  for (const r of returns) {
    assert.ok(
      /isCompleted\s*:\s*false/.test(r),
      `"待确认"返回未显式声明 isCompleted:false，存在被解读为成功的风险：${r}`
    );
  }
});

test('native_tasks.js 不得出现"未确认却报成功"的返回（pendingVerify 与 isCompleted:true 并存）', () => {
  const returns = nativeCode.match(/return\s*\{[^}]*\}/g) || [];
  const bad = returns.filter(r => /pendingVerify\s*:\s*true/.test(r) && /isCompleted\s*:\s*true/.test(r));
  assert.strictEqual(
    bad.length, 0,
    `发现 ${bad.length} 处"待官方确认"与"已完成"同时上报的返回值（互斥语义被破坏）：\n${bad.join('\n')}`
  );
});

test('native_tasks.js 硬编码 isCompleted: true 的返回点须恰好 3 处（新增即需显式确认）', () => {
  const hits = nativeCode.match(/isCompleted\s*:\s*true/g) || [];
  assert.strictEqual(
    hits.length,
    3,
    `硬编码 isCompleted: true 出现 ${hits.length} 次，预期 3 次` +
      `（① 官方已完成前置校验 ② 官方已确认达成 ③ 移动云无需挂机）。` +
      `若确为新增的合法确认分支，请同步更新本断言，避免"虚报成功"被静默引入。`
  );
});

// ============================================================================
// 组 4 · 暗线 D：不得丢弃错误证据
// ============================================================================
group('组 4 · 错误证据不得被吞掉（暗线 D）');

test('server.js refreshOfficialTasks 返回可区分可信度的结果 { ok }', () => {
  assert.ok(
    /refreshOfficialTasks\s*\(/.test(serverCode),
    '缺少 refreshOfficialTasks'
  );
  assert.ok(
    /async\s+refreshOfficialTasks\s*\([^)]*\)\s*\{[\s\S]{0,6000}?ok:\s*false/.test(serverCode),
    'refreshOfficialTasks 未返回 { ok: false, reason }，调用方无法区分"未达成"与"没取到数据"'
  );
});

test('native_tasks.js 网络请求必须带主动超时（#35 串行队列卡死）', () => {
  assert.ok(/netFetch/.test(nativeCode), '缺少 netFetch 统一请求封装');
  assert.ok(
    /signal\s*=\s*AbortSignal\.timeout\s*\(/.test(nativeCode),
    'netFetch 未把 AbortSignal.timeout 赋给 signal（仅有 typeof 守卫不算真正的主动超时）'
  );
  assert.ok(
    /fetch\s*\([^)]*signal\s*\?\s*\{[^}]*signal\s*\}\s*:\s*options\s*\)/.test(nativeCode),
    'signal 没有被传入 fetch 请求，超时设置不会真正生效，AI 对话仍可能永久挂起'
  );
});

// ============================================================================
// 组 5 · 调度器不得静默死锁（#32）与虚报（#34）
// ============================================================================
group('组 5 · 调度器健壮性（#32 / #34）');

test('scheduler.js runAllAccounts 必须用 try/finally 复位 isRunning', () => {
  assert.ok(
    /async\s+runAllAccounts\s*\([\s\S]*?\}\s*finally\s*\{\s*this\.isRunning\s*=\s*false;\s*\}/.test(schedulerCode),
    'isRunning 未在 finally 中复位：任一步骤抛错将导致调度器永久死锁'
  );
});

test('scheduler.js 不得存在 "已达成/已达成" 死代码虚报', () => {
  assert.ok(
    !/['"]已达成['"]\s*:\s*['"]已达成['"]/.test(schedulerCode),
    "存在 `? '已达成' : '已达成'` 死代码：无论结果如何都上报已达成"
  );
});

// ============================================================================
// 组 5b · 调度器空转等待（2026-10-27 性能修复）
//
// 现象：分项 Cron 全部接管后，主时间点对每个账号只做只读的 refreshOfficialTasks，
//       却仍串行等待 5~15s 防风控退避 → 64 个账号整轮 25 分钟。
// 约束：只读巡检账号不得等待；真的发过动作的账号必须保留退避。
// ============================================================================
group('组 5b · 调度器空转等待（只读账号不得防抖空等）');

const { TaskScheduler, lastCronMinuteToday, lastExecuteMinuteToday, toBeijingWall } = require('../app/tasks/scheduler');

const ALL_GOVERNED = { sign: true, aiChat: true, cloudHang: true, redeem: true };

function makeCtyunAccount(name, overrides = {}) {
  const calls = { refresh: 0, startWorker: 0 };
  const account = {
    name,
    enabled: true,
    platform: 'ctyun',
    features: {},
    stats: {},
    vms: [],
    _client: {
      wsAlive: true,
      metrics: {},
      resolveTask: () => ({ enabled: true }),
      refreshOfficialTasks: async () => { calls.refresh++; return { ok: true }; },
      startKeepAliveWorker() { calls.startWorker++; this.wsAlive = true; },
      ...overrides
    }
  };
  account._calls = calls;
  return account;
}

function makeScheduler(accounts, opts = {}) {
  const logs = [];
  const scheduler = new TaskScheduler({
    getAccounts: () => accounts,
    getSettings: () => ({ cron: { enableSubCron: true, signCron: '0 2 * * *', aiChatCron: '0 3,20 * * *', cloudHangCron: '0 4,6 * * *', redeemCron: '0 7 * * *' } }),
    getClient: (acc) => acc._client,
    appendLog: (src, msg, lvl) => logs.push({ src, msg, lvl }),
    sendNotification: opts.sendNotification || (() => {}),
    saveConfig: () => {},
    probeCoordinator: {},
    nowProvider: opts.nowProvider
  });
  return { scheduler, logs };
}

testAsync('只读巡检账号（分项全部由 Cron 管辖）不得触发账号间防抖等待', async () => {
  const accounts = [makeCtyunAccount('acc-1'), makeCtyunAccount('acc-2'), makeCtyunAccount('acc-3')];
  const { scheduler, logs } = makeScheduler(accounts);

  const originalSetTimeout = global.setTimeout;
  const delays = [];
  global.setTimeout = (fn, ms, ...args) => {
    delays.push(ms);
    return originalSetTimeout(fn, 0, ...args);
  };
  try {
    await scheduler.runAllAccounts('point_in_time', ALL_GOVERNED);
  } finally {
    global.setTimeout = originalSetTimeout;
  }

  assert.strictEqual(accounts.reduce((n, a) => n + a._calls.refresh, 0), 3, '每个账号仍必须执行一次只读刷新');
  const longWaits = delays.filter((ms) => ms >= 3000);
  assert.deepStrictEqual(longWaits, [], `只读账号不应产生防风控退避等待，实际等待: ${longWaits.join(',')}ms`);
  assert.ok(logs.some((l) => l.msg.includes('跳过账号间防抖等待')), '必须如实记录本轮跳过的空转账号数');
});

testAsync('拉起保活 worker 属于本地调度，不得触发账号间防抖等待', async () => {
  // 脉冲保活：wsAlive 在间隙天然为 false，每轮都会 startKeepAliveWorker。
  // 若把它当"任务动作"，所有账号每轮都要空等 5~15s —— 这正是 2026-10-27 慢的根因。
  const accounts = [makeCtyunAccount('pulse-1', { wsAlive: false }), makeCtyunAccount('pulse-2', { wsAlive: false })];
  const { scheduler } = makeScheduler(accounts);

  const originalSetTimeout = global.setTimeout;
  const delays = [];
  global.setTimeout = (fn, ms, ...args) => {
    delays.push(ms);
    return originalSetTimeout(fn, 0, ...args);
  };
  try {
    await scheduler.runAllAccounts('point_in_time', ALL_GOVERNED);
  } finally {
    global.setTimeout = originalSetTimeout;
  }

  assert.strictEqual(accounts[0]._calls.startWorker, 1, '保活未运行的账号仍必须真的拉起保活 worker');
  const longWaits = delays.filter((ms) => ms >= 3000);
  assert.deepStrictEqual(longWaits, [], `拉起保活 worker 不应产生防风控退避，实际等待: ${longWaits.join(',')}ms`);
});

testAsync('真的发过任务动作的账号必须保留账号间防风控退避', async () => {
  const accounts = [makeCtyunAccount('act-1'), makeCtyunAccount('act-2')];
  for (const acc of accounts) {
    acc.features.autoRedeem = true;
    acc.redeemConfig = { lastRedeemDate: '', prodId: 17000000, prodType: 'points', costPoints: 1, maxRedeemTimes: 1, scheduleType: 'daily' };
    acc._client.getSignedHeaders = () => ({});
  }
  const { scheduler } = makeScheduler(accounts);

  const originalSetTimeout = global.setTimeout;
  const originalFetch = global.fetch;
  const delays = [];
  global.setTimeout = (fn, ms, ...args) => {
    delays.push(ms);
    return originalSetTimeout(fn, 0, ...args);
  };
  global.fetch = async () => ({ json: async () => ({ code: 0 }) });
  try {
    await scheduler.runAllAccounts('point_in_time', { sign: true, aiChat: true, cloudHang: true, redeem: false });
  } finally {
    global.setTimeout = originalSetTimeout;
    global.fetch = originalFetch;
  }

  const jitters = delays.filter((ms) => ms >= 5000 && ms <= 15000);
  assert.ok(jitters.length >= 1, `动作账号必须保留 5~15s 防风控退避，实际等待: ${delays.join(',')}ms`);
});

// ============================================================================
// 组 5d · 个人消息通知必须按账号归属定向推送（多用户禁止串推）
//
// 现象：每日汇总曾以 `this.sendNotification(this.getSettings(), ...)` 走 server.js 的
//       “全局汇总”分支，该分支遍历全部账号并按 owner 逐个发送同一份汇总 ——
//       每个用户都会收到包含其他用户账号明细的通知。
// 约束：汇总明细先按 ownerId 分组，每个用户只收到自己名下账号；无归属的系统级通知
//       只走管理员/全局通道，绝不遍历全部账号群发。
// ============================================================================
group('组 5b-1 · 个人消息通知按账号归属定向推送（禁止多用户串推）');

const { groupSummaryByOwner } = require('../app/tasks/scheduler');

test('groupSummaryByOwner 必须按 ownerId 分组，缺失归属归 u_admin', () => {
  const grouped = groupSummaryByOwner([
    { name: 'a1', ownerId: 'u1' },
    { name: 'b1', ownerId: 'u2' },
    { name: 'legacy' },
    { name: 'a2', ownerId: 'u1' }
  ]);
  assert.deepStrictEqual(grouped.get('u1').map(r => r.name), ['a1', 'a2'], '同一 owner 的账号必须归入同组');
  assert.deepStrictEqual(grouped.get('u2').map(r => r.name), ['b1']);
  assert.deepStrictEqual(grouped.get('u_admin').map(r => r.name), ['legacy'], '缺失 ownerId 的历史账号按管理员口径');
  assert.strictEqual(grouped.size, 3, '不同归属不得合并到同一组');
});

test('每日汇总不得再以 getSettings() 作为通知 target（会触发全局群发）', () => {
  const code = stripLineComments(scheduler);
  assert.ok(
    !/this\.sendNotification\(\s*this\.getSettings\(\)/.test(code),
    '汇总通知仍以 getSettings() 作为 target：会进入全局群发分支，把所有账号明细推给每个用户'
  );
  assert.ok(
    /\{\s*ownerId\s*,\s*name:\s*'每日任务汇总'\s*\}/.test(code),
    '汇总通知必须传入 { ownerId, name } 定向目标'
  );
  assert.ok(
    /groupSummaryByOwner\(summaryResults\)/.test(code),
    '汇总明细必须先按 ownerId 分组再发送'
  );
});

test('server.js 调度器通知兜底不得遍历全部账号群发', () => {
  const code = stripLineComments(server);
  assert.ok(!/const userMap = new Map\(\)/.test(code), '调度器通知兜底仍在遍历全部账号群发（userMap 分支）');
  assert.ok(
    /const adminNotify = appConfig\.settings\?\.notify;/.test(code),
    '无归属的系统级通知只能走管理员/全局通道'
  );
});

testAsync('每日汇总只把本用户名下账号的明细推给该用户', async () => {
  const a1 = makeCtyunAccount('甲-云电脑');
  a1.ownerId = 'u1';
  const b1 = makeCtyunAccount('乙-云电脑');
  b1.ownerId = 'u2';
  const sent = [];
  const { scheduler: s } = makeScheduler([a1, b1], {
    sendNotification: (target, title, content, extraVars) => { sent.push({ target, title, content, extraVars }); }
  });

  // 分项全部排除：只做只读 refreshOfficialTasks，避免测试真的访问天翼云接口。
  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (fn, ms, ...args) => originalSetTimeout(fn, 0, ...args);
  try {
    await s.runAllAccounts('manual', ALL_GOVERNED);
  } finally {
    global.setTimeout = originalSetTimeout;
  }

  assert.strictEqual(sent.length, 2, '两个归属必须各收到且仅收到一条汇总');
  const byOwner = new Map(sent.map(item => [item.target.ownerId, item]));
  assert.deepStrictEqual([...byOwner.keys()].sort(), ['u1', 'u2'], '通知目标必须是账号所有者');
  assert.ok(byOwner.get('u1').content.includes('甲-云电脑'), 'u1 必须收到自己的账号明细');
  assert.ok(!byOwner.get('u1').content.includes('乙-云电脑'), 'u1 的通知不得出现其他用户的账号');
  assert.ok(byOwner.get('u2').content.includes('乙-云电脑'), 'u2 必须收到自己的账号明细');
  assert.ok(!byOwner.get('u2').content.includes('甲-云电脑'), 'u2 的通知不得出现其他用户的账号');
});

// ============================================================================
// 组 5c · 新账号任务补跑
//
// 需求：签到/AI 对话/挂机/兑换都在固定时间点触发。若账号在这些时间点**之后**才添加，
//       不能等到第二天 —— 必须当天检测并自动补做已过点且尚未执行的分项。
// ============================================================================
group('组 5c · 新账号任务补跑（晚于任务时间添加的账号必须当天补做）');

test('补跑判定：cron 表达式今日最近一次触发的分钟数', () => {
  const at = (h, m) => new Date(2026, 9, 27, h, m, 0);
  assert.strictEqual(lastCronMinuteToday('0 3,20 * * *', at(10, 0)), 180, '10:00 时最近一次应为 03:00');
  assert.strictEqual(lastCronMinuteToday('0 3,20 * * *', at(21, 0)), 1200, '21:00 时最近一次应为 20:00');
  assert.strictEqual(lastCronMinuteToday('0 4,6 * * *', at(5, 0)), 240, '05:00 时最近一次应为 04:00');
  assert.strictEqual(lastCronMinuteToday('0 4,6 * * *', at(3, 59)), null, '首触发之前不得视为已触发');
  assert.strictEqual(lastCronMinuteToday('', at(10, 0)), null, '空表达式必须返回 null');
});

test('补跑判定：HH:MM 列表今日最近一次触发的分钟数', () => {
  const at = (h, m) => new Date(2026, 9, 27, h, m, 0);
  assert.strictEqual(lastExecuteMinuteToday('00:40, 02:00', at(1, 0)), 40);
  assert.strictEqual(lastExecuteMinuteToday('00:40, 02:00', at(3, 0)), 120);
  assert.strictEqual(lastExecuteMinuteToday('00:40, 02:00', at(0, 10)), null);
});

test('补跑判定：账号创建时间必须按北京时间墙钟比较', () => {
  const bj = toBeijingWall('2026-10-26T21:00:00.000Z'); // 北京时间 2026-10-27 05:00
  assert.strictEqual(bj.getFullYear(), 2026);
  assert.strictEqual(bj.getMonth(), 9);
  assert.strictEqual(bj.getDate(), 27);
  assert.strictEqual(bj.getHours(), 5);
  assert.strictEqual(toBeijingWall('not-a-date'), null);
});

function makeCatchupScheduler(accounts, now) {
  const { scheduler, logs } = makeScheduler(accounts, { nowProvider: () => new Date(now.getTime()) });
  const calls = [];
  // 替换为纯记录：补跑调度本身的正确性不应依赖真实网络。
  scheduler.runCatchupTask = async (acc, client, task) => { calls.push(`${acc.name}:${task}`); };
  return { scheduler, logs, calls };
}

testAsync('晚于任务时间添加的账号：只补做今日已过点且未做的分项', async () => {
  const now = new Date(2026, 9, 27, 10, 0, 0);
  const accLate = makeCtyunAccount('late-0500');
  accLate.createdAt = '2026-10-26T21:00:00.000Z'; // 北京 05:00：签到 02:00 / AI 03:00 已过，挂机 06:00 未到
  const accEarly = makeCtyunAccount('early-0100');
  accEarly.createdAt = '2026-10-26T17:00:00.000Z'; // 北京 01:00：所有分项都还没触发
  const accOld = makeCtyunAccount('old-yesterday');
  accOld.createdAt = '2026-10-25T02:00:00.000Z';

  const { scheduler, calls, logs } = makeCatchupScheduler([accLate, accEarly, accOld], now);
  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (fn, ms, ...args) => originalSetTimeout(fn, 0, ...args);
  try {
    await scheduler.scanNewAccountCatchup();
  } finally {
    global.setTimeout = originalSetTimeout;
  }

  assert.deepStrictEqual(calls, ['late-0500:sign', 'late-0500:aiChat'], `补跑分项不符合预期: ${calls.join(',')}`);
  assert.ok(
    logs.some((l) => l.msg.includes('自动补跑') && l.msg.includes('每日签到') && l.msg.includes('AI 对话')),
    '必须如实记录本轮补跑的分项'
  );
  assert.strictEqual(accEarly.stats.catchup, undefined, '任务时间未到的账号不应补跑');
  assert.strictEqual(accOld.stats.catchup, undefined, '非今日新增账号不应补跑');
});

testAsync('补跑每天每分项最多一次：重复扫描不重复执行', async () => {
  const now = new Date(2026, 9, 27, 10, 0, 0);
  const acc = makeCtyunAccount('late-0500');
  acc.createdAt = '2026-10-26T21:00:00.000Z';
  const { scheduler, calls } = makeCatchupScheduler([acc], now);

  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (fn, ms, ...args) => originalSetTimeout(fn, 0, ...args);
  try {
    await scheduler.scanNewAccountCatchup();
    scheduler.lastCatchupScanMinute = ''; // 模拟下一分钟的心跳
    await scheduler.scanNewAccountCatchup();
  } finally {
    global.setTimeout = originalSetTimeout;
  }

  assert.deepStrictEqual(calls, ['late-0500:sign', 'late-0500:aiChat'], `补跑被重复执行: ${calls.join(',')}`);
  assert.strictEqual(acc.stats.catchup.date, '2026-10-27');
  assert.strictEqual(acc.stats.catchup.tasks.sign, true);
  assert.strictEqual(acc.stats.catchup.tasks.aiChat, true);
});

testAsync('补跑遵守任务开关：被关闭的分项不得执行', async () => {
  const now = new Date(2026, 9, 27, 10, 0, 0);
  const acc = makeCtyunAccount('gate-off');
  acc.createdAt = '2026-10-26T21:00:00.000Z';
  acc._client.resolveTask = (task) => ({ enabled: task !== 'sign' });
  const { scheduler, calls } = makeCatchupScheduler([acc], now);

  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (fn, ms, ...args) => originalSetTimeout(fn, 0, ...args);
  try {
    await scheduler.scanNewAccountCatchup();
  } finally {
    global.setTimeout = originalSetTimeout;
  }

  assert.deepStrictEqual(calls, ['gate-off:aiChat'], `关闭的分项仍被执行: ${calls.join(',')}`);
});

// ============================================================================
// 组 5d · 兑换分项 Cron 必须真正下单（2026-11-08 修复）
//
// 现象：heartbeatTick 第 2.4 节自初始提交起就是桩代码 —— Cron 触发后只调
//       client.getRewards()（只读拉商城列表，无缓存无副作用，等于什么都没做），
//       从不执行 runAutoRedeem；而主调度第 5 步又因"分项由独立 Cron 管辖"主动跳过。
//       只要用户配置了兑换分项 Cron，自动兑换就永远不会真正发生
//       （用户实测"设置了自动兑换积分但不生效，不会自动兑换"）。
// 约束：① 兑换 Cron 命中分钟必须对开启 autoRedeem 的天翼云账号逐个真实下单；
//       ② 未配置兑换 Cron 时心跳不得直接下单 —— 主时间点 runAllAccounts 第 5 步
//          统一执行，心跳再跑一遍会同分钟并发重复下单（lastRedeemDate 仅成功后落盘）。
// ============================================================================
group('组 5d · 兑换分项 Cron 必须真正下单');

test('调度器：兑换分项 Cron 分支必须真正执行自动兑换（禁止只拉商城列表的桩实现）', () => {
  const code = stripComments(scheduler);
  const anchor = code.indexOf('if (cron.redeemCron?.trim()) {');
  assert.ok(anchor !== -1, '找不到兑换分项 Cron 分支 (2.4)');
  const section = code.slice(anchor, anchor + 800);
  assert.ok(
    /await this\.runAutoRedeem\(/.test(section),
    '兑换 Cron 命中分支必须 await this.runAutoRedeem(acc, client) 真实下单，而不是只调 getRewards()'
  );
  assert.ok(
    !code.includes('getRewards'),
    '调度器不得残留 getRewards 桩调用：只读拉商城列表无任何副作用，不构成兑换动作'
  );
});

testAsync('兑换分项 Cron 命中时必须真实发起下单（而非只拉商城列表）', async () => {
  const acc = makeCtyunAccount('redeem-cron-1');
  acc.features.autoRedeem = true;
  acc.redeemConfig = {
    enabled: true, prodId: 17023101, prodName: '8C16G升配包1天', prodType: 'pointstplupgrade',
    costPoints: 500, desktopId: 123, scheduleType: 'daily', maxRedeemTimes: 1, lastRedeemDate: ''
  };
  acc._client.getSignedHeaders = () => ({});
  const { scheduler: sched, logs } = makeScheduler([acc]);

  const fetchUrls = [];
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    fetchUrls.push(String(url));
    return { json: async () => ({ code: 0 }) };
  };
  // 注入"今天北京时间 07:00"：makeScheduler 默认 redeemCron = '0 7 * * *' 的命中分钟。
  // 注入"今天"是为了与 runAutoRedeem 内部真实时钟的 getBeijingDateStr() 同日，防重标记才能对齐。
  const bjNow = toBeijingWall(new Date());
  bjNow.setHours(7, 0, 0, 0);
  sched.nowProvider = () => new Date(bjNow.getTime());
  try {
    await sched.heartbeatTick();
  } finally {
    global.fetch = originalFetch;
  }

  const ordered = fetchUrls.filter((u) => u.includes('/selforder/paas/placeOrder'));
  assert.strictEqual(
    ordered.length, 1,
    `兑换 Cron 命中后必须真实发起 1 笔下单请求，实际发出的请求: ${fetchUrls.join(', ') || '(无任何请求)'}`
  );
  assert.ok(logs.some((l) => l.msg.includes('✅ 成功一次性完成')), '必须记录兑换成功日志');
  assert.strictEqual(
    acc.redeemConfig.lastRedeemDate,
    new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }),
    '成功后必须落盘当日防重标记'
  );
});

testAsync('未配置兑换分项 Cron 时，心跳不得直接下单（主调度统一执行，避免同分钟并发重复下单）', async () => {
  const acc = makeCtyunAccount('redeem-no-cron');
  acc.features.autoRedeem = true;
  acc.redeemConfig = {
    enabled: true, prodId: 17023101, prodName: '8C16G升配包1天', prodType: 'pointstplupgrade',
    costPoints: 500, desktopId: 123, scheduleType: 'daily', maxRedeemTimes: 1, lastRedeemDate: ''
  };
  // 只关掉签到/AI/挂机这些与本断言无关的分项（主时间点心跳兜底会 fire-and-forget 执行它们），
  // 避免无关任务的异步网络动作污染 fetch 记录；兑换开关走 features.autoRedeem，不受此影响。
  acc._client.resolveTask = () => ({ enabled: false });
  const { scheduler: sched } = makeScheduler([acc]);
  // 仍有其它分项 Cron（subCronActive=true）但兑换分项未配置：旧实现会在主时间点兜底调 getRewards()
  sched.getSettings = () => ({ cron: { enableSubCron: true, signCron: '0 2 * * *', redeemCron: '' } });

  const fetchUrls = [];
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    fetchUrls.push(String(url));
    return { json: async () => ({ code: 0 }) };
  };
  const bjNow = toBeijingWall(new Date());
  bjNow.setHours(1, 20, 0, 0); // 主调度中心默认时间点 01:20
  sched.nowProvider = () => new Date(bjNow.getTime());
  try {
    await sched.heartbeatTick();
  } finally {
    global.fetch = originalFetch;
  }

  assert.deepStrictEqual(
    fetchUrls, [],
    `心跳不得绕过主调度直接发起兑换/商城请求，实际发出的请求: ${fetchUrls.join(', ') || '(无)'}`
  );
  assert.strictEqual(acc.redeemConfig.lastRedeemDate, '', '未到兑换动作，不得误写防重标记');
});

testAsync('自动兑换：maxRedeemTimes>0 时按真实积分自动裁剪次数，并同步 stats 完成状态', async () => {
  const acc = makeCtyunAccount('redeem-clamp');
  acc.features.autoRedeem = true;
  acc.redeemConfig = {
    enabled: true, prodId: 17024101, prodName: '1G数据盘永久扩容', prodType: 'pointsdiskupgrade',
    costPoints: 1200, desktopId: 20872382, scheduleType: 'daily', maxRedeemTimes: 3, lastRedeemDate: ''
  };
  acc._client.getSignedHeaders = () => ({});
  acc._client.refreshOfficialTasks = async function () { this.metrics.userPoints = 2800; return { ok: true }; };
  const { scheduler: sched, logs } = makeScheduler([acc]);

  const orders = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, opts) => {
    orders.push({ url: String(url), body: JSON.parse(opts.body) });
    return { json: async () => ({ code: 0 }) };
  };
  const bjNow = toBeijingWall(new Date());
  bjNow.setHours(7, 0, 0, 0);
  sched.nowProvider = () => new Date(bjNow.getTime());
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
  try {
    await sched.heartbeatTick();
  } finally {
    global.fetch = originalFetch;
  }

  assert.strictEqual(orders.length, 1, '必须只发起一笔合并下单');
  assert.strictEqual(orders[0].body.points, 2400, '2800 积分、单次 1200 时必须自动裁剪为 2 次（2400）');
  assert.strictEqual(acc.redeemConfig.lastRedeemDate, today, '成功后必须写入调度防重日期');
  assert.strictEqual(acc.stats.lastRedeemDate, today, '成功后必须同步 stats.lastRedeemDate（首页进度依赖此字段）');
  assert.strictEqual(acc.stats.lastRedeemTimes, 2, '成功次数必须落盘到 stats');
  assert.strictEqual(acc.stats.lastRedeemResult, 'success');
  assert.strictEqual(acc.stats.lastRedeemError, '');
  assert.ok(logs.some((l) => l.msg.includes('自动调整下单次数')), '裁剪次数必须写入可诊断日志');
});

testAsync('自动兑换：maxRedeemTimes=0 必须按积分余额尽量兑换到底', async () => {
  const acc = makeCtyunAccount('redeem-all-points');
  acc.features.autoRedeem = true;
  acc.redeemConfig = {
    enabled: true, prodId: 17023101, prodName: '8C16G升配包1天', prodType: 'pointstplupgrade',
    costPoints: 500, desktopId: 123, scheduleType: 'daily', maxRedeemTimes: 0, lastRedeemDate: ''
  };
  acc._client.getSignedHeaders = () => ({});
  acc._client.refreshOfficialTasks = async function () { this.metrics.userPoints = 2800; return { ok: true }; };
  const { scheduler: sched, logs } = makeScheduler([acc]);

  const orders = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, opts) => {
    orders.push({ url: String(url), body: JSON.parse(opts.body) });
    return { json: async () => ({ code: 0 }) };
  };
  const bjNow = toBeijingWall(new Date());
  bjNow.setHours(7, 0, 0, 0);
  sched.nowProvider = () => new Date(bjNow.getTime());
  try {
    await sched.heartbeatTick();
  } finally {
    global.fetch = originalFetch;
  }

  assert.strictEqual(orders.length, 1);
  assert.strictEqual(orders[0].body.points, 2500, '0=尽量兑换到底：2800/500 应兑换 5 次，共 2500 积分');
  assert.strictEqual(acc.stats.lastRedeemTimes, 5);
  assert.ok(logs.some((l) => l.msg.includes('尽量兑换到底')), '必须说明 0 次配置的兑换策略');
});

testAsync('自动兑换：积分不足必须在本地跳过下单，并记录可读原因', async () => {
  const acc = makeCtyunAccount('redeem-no-points');
  acc.features.autoRedeem = true;
  acc.redeemConfig = {
    enabled: true, prodId: 17024101, prodName: '1G数据盘永久扩容', prodType: 'pointsdiskupgrade',
    costPoints: 1200, desktopId: 20872382, scheduleType: 'daily', maxRedeemTimes: 0, lastRedeemDate: ''
  };
  acc._client.getSignedHeaders = () => ({});
  acc._client.refreshOfficialTasks = async function () { this.metrics.userPoints = 1000; return { ok: true }; };
  const { scheduler: sched, logs } = makeScheduler([acc]);

  const originalFetch = global.fetch;
  let fetchCount = 0;
  global.fetch = async () => { fetchCount++; return { json: async () => ({ code: 0 }) }; };
  const bjNow = toBeijingWall(new Date());
  bjNow.setHours(7, 0, 0, 0);
  sched.nowProvider = () => new Date(bjNow.getTime());
  try {
    await sched.heartbeatTick();
  } finally {
    global.fetch = originalFetch;
  }

  assert.strictEqual(fetchCount, 0, '余额不足时不得向 placeOrder 发起无效请求');
  assert.strictEqual(acc.redeemConfig.lastRedeemDate, '', '失败不得写入防重日期');
  assert.strictEqual(acc.stats.lastRedeemResult, 'skipped');
  assert.ok(/积分不足/.test(acc.stats.lastRedeemError || ''), '必须把积分不足原因写入 stats 供 UI 展示');
  assert.ok(logs.some((l) => l.msg.includes('积分不足') && l.msg.includes('今日跳过下单')), '必须输出可诊断日志');
});

testAsync('自动兑换：绑定机器不支持权益时只尝试一次，并提示更换绑定机器', async () => {
  const acc = makeCtyunAccount('redeem-unsupported');
  acc.features.autoRedeem = true;
  acc.redeemConfig = {
    enabled: true, prodId: 17023101, prodName: '8C16G升配包1天', prodType: 'pointstplupgrade',
    costPoints: 500, desktopId: 23872421, scheduleType: 'daily', maxRedeemTimes: 0, lastRedeemDate: ''
  };
  acc._client.getSignedHeaders = () => ({});
  acc._client.refreshOfficialTasks = async function () { this.metrics.userPoints = 16600; return { ok: true }; };
  const { scheduler: sched, logs } = makeScheduler([acc]);

  const originalFetch = global.fetch;
  let orders = 0;
  global.fetch = async () => {
    orders++;
    return { json: async () => ({ code: 1, msg: '产品下单失败，该权益仅支持单实例普通云电脑兑换，当前云电脑无法兑换(不支持类型：资源包开通的云电脑)' }) };
  };
  const bjNow = toBeijingWall(new Date());
  bjNow.setHours(7, 0, 0, 0);
  sched.nowProvider = () => new Date(bjNow.getTime());
  try {
    await sched.heartbeatTick();
  } finally {
    global.fetch = originalFetch;
  }

  assert.strictEqual(orders, 1, '不支持类型是确定性失败，禁止 3 次无意义重试');
  assert.strictEqual(acc.redeemConfig.lastRedeemDate, '');
  assert.strictEqual(acc.stats.lastRedeemResult, 'failed');
  assert.ok(/不支持类型/.test(acc.stats.lastRedeemError || ''), '必须保存平台返回的具体失败原因');
  assert.ok(logs.some((l) => l.msg.includes('更换绑定云电脑')), '必须给出可操作的修复提示');
});

test('静态：首页自动兑换进度按策略日统计，并读取配置/统计中的 lastRedeemDate', () => {
  const code = read('app/static/app.js');
  assert.ok(code.includes('function redeemDueOn(acc, today)'), '必须有自动兑换策略日判定');
  assert.ok(code.includes('function redeemDoneOn(acc, today)'), '必须有自动兑换完成判定');
  assert.ok(/redeemConfig\?\.lastRedeemDate \|\| acc\?\.stats\?\.lastRedeemDate/.test(code), '完成状态必须同时兼容配置与 stats');
  assert.ok(/const redeemDueAccounts = ctyun\.filter\(acc => redeemDueOn\(acc, today\)\)/.test(code), '自动兑换分母必须只统计今日应执行账号');
  assert.ok(code.includes('今日无需执行'), '没有到期账号时必须显示“今日无需执行”而不是 0/0');
  assert.ok(read('app/static/index.html').includes('id="redeem-last-result"'), '自动兑换设置必须展示最近执行结果');
  const serverCode = read('server.js');
  assert.ok(serverCode.includes('function syncRedeemStatsFromConfig(accounts)') && serverCode.includes('syncRedeemStatsFromConfig(appConfig.accounts)'), '启动时必须把历史 redeemConfig.lastRedeemDate 回填到 stats，首页进度才能立即正确');
  assert.ok(serverCode.includes('pointsOk') && /return \{ ok, reason, pointsOk \}/.test(serverCode), '刷新积分必须返回可信度，自动兑换不得使用陈旧积分');
});

// ============================================================================
// 组 6 · 行为断言：真实执行权威开关解析函数
// ============================================================================
group('组 6 · resolveTaskEnabled 行为验证（抽取源码真实执行）');

function loadResolveTaskEnabled(gate = () => ({ allowed: true, reason: '' })) {
  const m = server.match(/const TASK_CN_NAME[\s\S]*?\n\}\n/);
  assert.ok(m, '无法从 server.js 抽取 resolveTaskEnabled 代码块');
  const code = m[0];
  assert.ok(/function\s+resolveTaskEnabled/.test(code), '抽取到的代码块不含 resolveTaskEnabled');
  // 会员闸门以参数注入：抽取环境不定义 memberGate，生产环境中由 server.js 的顶层函数提供。
  // eslint-disable-next-line no-new-func
  return new Function('memberGate', `${code}\nreturn { resolveTaskEnabled, TASK_FEATURE_KEY };`)(gate);
}

let resolveTaskEnabled = null;
try {
  resolveTaskEnabled = loadResolveTaskEnabled().resolveTaskEnabled;
  lines.push('  ok    成功抽取并加载 resolveTaskEnabled');
  passed++;
} catch (e) {
  failed++;
  lines.push(`  FAIL  抽取 resolveTaskEnabled 失败: ${e.message}`);
}

if (typeof resolveTaskEnabled === 'function') {
  const acc = (features, extra = {}) => ({ enabled: true, features, ...extra });

  test('打卡：账号级 autoSign=false 必须判定为关闭（#43 核心回归）', () => {
    const r = resolveTaskEnabled(acc({ keepAlive: true, autoSign: false }), null, 'sign');
    assert.strictEqual(r.enabled, false, '账号级打卡开关被忽略 —— 关掉开关任务仍会跑');
  });

  test('打卡：脏字段 features.sign=false 不得影响判定（证明读的是 autoSign）', () => {
    const r = resolveTaskEnabled(acc({ sign: false }), null, 'sign');
    assert.strictEqual(r.enabled, true, '读取了错误的字段名 sign');
  });

  test('打卡：default 开启', () => {
    assert.strictEqual(resolveTaskEnabled(acc({}), null, 'sign').enabled, true);
  });

  test('挂机：保活关闭不得影响挂机任务执行（脱钩验证）', () => {
    const r = resolveTaskEnabled(acc({ keepAlive: false, cloudHang: true }), { taskEnabled: true }, 'cloudHang');
    assert.strictEqual(r.enabled, true, '保活开关错误地影响了任务执行');
  });

  test('挂机：cloudHang=false 关闭', () => {
    assert.strictEqual(resolveTaskEnabled(acc({ cloudHang: false }), null, 'cloudHang').enabled, false);
  });

  test('挂机：单机 taskEnabled=false 关闭', () => {
    assert.strictEqual(
      resolveTaskEnabled(acc({ cloudHang: true }), { taskEnabled: false }, 'cloudHang').enabled,
      false
    );
  });

  test('保活：账号级 keepAlive=false 关闭（不会被任务开关救回）', () => {
    assert.strictEqual(resolveTaskEnabled(acc({ keepAlive: false }), { taskEnabled: true }, 'keepAlive').enabled, false);
  });

  test('保活：单机 keepaliveEnabled=false 关闭', () => {
    assert.strictEqual(
      resolveTaskEnabled(acc({ keepAlive: true }), { keepaliveEnabled: false }, 'keepAlive').enabled,
      false
    );
  });

  test('账号停用：一律关闭', () => {
    assert.strictEqual(resolveTaskEnabled({ enabled: false, features: {} }, null, 'sign').enabled, false);
  });

  test('AI 对话：aiChat=false 关闭', () => {
    assert.strictEqual(resolveTaskEnabled(acc({ aiChat: false }), null, 'aiChat').enabled, false);
  });

  test('自动兑换：必须显式开启（opt-in），未设置或 false 一律关闭', () => {
    assert.strictEqual(resolveTaskEnabled(acc({}), null, 'redeem').enabled, false, 'autoRedeem 未设置时不得默认开启');
    assert.strictEqual(resolveTaskEnabled(acc({ autoRedeem: false }), null, 'redeem').enabled, false);
    assert.strictEqual(resolveTaskEnabled(acc({ autoRedeem: true }), null, 'redeem').enabled, true);
  });

  test('会员闸门：拒绝时所有任务一律停用，并给出到期原因', () => {
    const denyGate = () => ({ allowed: false, reason: '会员已到期或未开通' });
    const gated = loadResolveTaskEnabled(denyGate).resolveTaskEnabled;
    for (const task of ['keepAlive', 'sign', 'aiChat', 'cloudHang', 'redeem']) {
      const r = gated(acc({ keepAlive: true, autoSign: true, aiChat: true, cloudHang: true, autoRedeem: true }), null, task);
      assert.strictEqual(r.enabled, false, `会员到期后 ${task} 必须停用`);
      assert.ok(/会员已到期/.test(r.reason), `${task} 必须说明会员到期原因`);
    }
  });
}

// ============================================================================
// 组 7 · 移动云开机必须走"干净通道"（2026-09-23 修订：禁手段，不禁功能）
// ============================================================================
// 口径：
//   放行：官方通道（CAG HTTPS 的 cs_connectDesktop.action 系、SCG 的 CEM 接口）、
//         账号自身 firm-auth 凭据、动态获取的 RSA 公钥、保留证书校验。
//   拦截：伪造客户端身份（cdpsdk-server-*）、硬编码第三方客户端 ID / RSA 公钥、
//         关闭证书校验，以及任何**未被红线扫描覆盖的新文件**（见下方目录级护栏）。
//
// ⚠️ 这是一道"防脏手段"的红线，不是"防功能"的红线。请勿删除本组 ——
//    它拦的是伪造与关校验，不是拦你要的开机能力。
group('组 7 · 移动云开机必须走干净通道（禁伪造身份 / 关证书 类指纹）');

// 扫描生产源码中的"脏手段"指纹（沙箱内缺失的文件自动跳过）
const BOOT_SCAN_FILES = [
  'server.js',
  'app/tasks/scheduler.js',
  'app/tasks/native_tasks.js',
  'app/ydpc/ydpc_client.js',
  'app/ydpc/soho_client.js',
  'app/ydpc/cag_boot.js',
  'app/ydpc/zte_cag_raw.js',
  'app/ydpc/zte_cag_tls.js',
  // 【2026-09-26】SCG 通道是**第二个**数据面实现，与 cag_boot 同属"移动云开机/保活相关文件"。
  // 该通道同时用到 CEM 客户端 ID 与 RSA 公钥（见下方豁免），必须一并扫 ——
  // 否则"抄协议格式"很容易顺手把来源不明的第三方身份也带进来而无人拦。
  'app/ydpc/scg_keepalive.js',
  'app/static/app.js',
];

// app/ydpc 下与开机/保活链路无关、且各自有独立 TLS 口径的文件（豁免纳入扫描名单）
const YDPC_SCAN_EXEMPT = new Set([
  'app/ydpc/cag_client.js',
  'app/ydpc/mqtt_client.js',
  'app/ydpc/product_route.js',
]);

test('app/ydpc 下不得出现未纳入红线扫描的 .js 文件（新文件的复活路径必须被覆盖）', () => {
  const dir = path.join(ROOT, 'app/ydpc');
  const present = fs.readdirSync(dir)
    .filter((f) => f.endsWith('.js'))
    .map((f) => `app/ydpc/${f}`);
  const missing = present.filter((f) => !BOOT_SCAN_FILES.includes(f) && !YDPC_SCAN_EXEMPT.has(f));
  assert.deepStrictEqual(
    missing,
    [],
    `以下文件既未纳入红线扫描、也不在豁免清单：${missing.join(', ')}。` +
      `新增开机/保活相关文件必须加入 BOOT_SCAN_FILES，否则视为未审查代码。`
  );
});

// 一旦出现即代表"伪造身份 / 硬编码凭据 / 关证书"被重新引入的指纹
// 【2026-09-26 修订】sc-user-5e38ece5 与 sdk2 RSA 公钥经用户批准在 app/ydpc/scg_keepalive.js
//   的 CEM 控制面（保活路径）中合法使用 —— 真机四轮探针实证 firm-auth 的 scAuthCode 只是
//   OAuth ext-grant 令牌，不经 CEM（OAuth → getConnectInfo）边缘对任何输入一律静默丢包。
//   这两个指纹因此对 scg_keepalive.js **豁免**，对其余文件仍然全面禁止（此类手段
//   不得扩散到别处）。
const BOOT_FINGERPRINTS = [
  {
    re: /sc-user-5e38ece5/,
    why: '硬编码的第三方 SC 客户端 ID（伪造官方身份）',
    except: ['app/ydpc/scg_keepalive.js']
  },
  {
    re: /SC_RSA_PK_SDK2/,
    why: '硬编码的第三方 SC RSA 公钥',
    except: ['app/ydpc/scg_keepalive.js']
  },
  { re: /scBootVm\s*\(/, why: 'SC 直连开机函数' },
  { re: /scRsaEncryptVmId/, why: 'SC 专用 VMID 加密函数' },
  { re: /cdpsdk-server/, why: '伪造的官方 SC 客户端身份串' },
  { re: /rejectUnauthorized\s*:\s*false/, why: '关闭 TLS 证书校验（脏手段）' },
];

test('生产源码不得出现"伪造身份 / 硬编码第三方凭据 / 关证书"指纹', () => {
  const hits = [];
  for (const f of BOOT_SCAN_FILES) {
    const abs = path.join(ROOT, f);
    if (!fs.existsSync(abs)) continue;
    const code = stripComments(fs.readFileSync(abs, 'utf8'));
    for (const { re, why, except } of BOOT_FINGERPRINTS) {
      // 例外：server.js 的 rejectUnauthorized 两处均在天翼云路径上
      //   · 2162 行附近：天翼云 WebRTC 的 wss 连接选项
      //   · 3402 行附近：天翼云网页端代理透传的 https.request 选项
      // 与移动云开机无关，故仅在"移动云开机相关文件"上检查关证书项。
      if (re.source.includes('rejectUnauthorized') && f === 'server.js') continue;
      // 例外：CEM 控制面材料（client_id / sdk2 公钥）已获用户批准仅限 scg_keepalive.js
      if (Array.isArray(except) && except.includes(f)) continue;
      const m = code.match(re);
      if (m) hits.push(`${f}  ←  ${why}  ${JSON.stringify(m[0])}`);
    }
  }
  assert.strictEqual(
    hits.length,
    0,
    '检测到移动云开机的脏手段残留（应改用 CAG 通道 + 真实凭据 + 保留证书校验）：\n        ' +
      hits.join('\n        ')
  );
});

test('cag_boot 实现必须：证书校验受控降级 + 公钥动态获取 + 不硬编码凭据', () => {
  const abs = path.join(ROOT, 'app/ydpc/cag_boot.js');
  if (!fs.existsSync(abs)) return; // 未启用开机能力时跳过
  const code = stripComments(fs.readFileSync(abs, 'utf8'));

  // ── 证书校验策略（2026-09-23 据真机实测放宽为"受控降级"）──────────────────
  // 实测：CAG 服务端只下发叶证书、无中间 CA → UNABLE_TO_VERIFY_LEAF_SIGNATURE。
  // 同一端点(8899)的 ZTEC 保活走裸 TCP，不经 TLS ⇒ 该端点本非为严格校验设计。
  // 因此允许**仅在证书链缺陷情形**下降级，但必须同时满足四个硬条件：
  //   ① 存在证书链错误码白名单（不得笼统 catch）
  //   ② 降级前必须留证（有警告日志，记录 host + 错误码）
  //   ③ 不得出现"无条件关闭校验"的写法
  //   ④ 仍保留 CERT_NONE 禁令
  assert.ok(
    !/CERT_NONE/.test(code),
    'cag_boot 使用了 CERT_NONE —— 证书校验不可被完全绕过'
  );

  // ① 必须有明确的证书链错误码白名单
  assert.ok(
    /CERT_CHAIN_ERROR_CODES/.test(code) && /UNABLE_TO_VERIFY_LEAF_SIGNATURE/.test(code),
    'cag_boot 的证书校验降级缺少"证书链错误码白名单"' +
      ' —— 不得笼统捕获所有 TLS 错误后放行'
  );

  // ② 降级必须留证：需要有"证书链验证失败/降级重试"的告警日志
  assert.ok(
    /TLS 证书链验证失败/.test(code) && /降级重试/.test(code),
    'cag_boot 的证书校验降级未留证 —— 每次降级必须打 warning 日志（host + 错误码）'
  );

  // ③ 不得无条件关闭校验：
  //    允许 `rejectUnauthorized = false` 出现在受控分支中，
  //    但必须是由 allowInsecure 这类显式开关驱动，且同一函数内存在严格路径分支。
  const hasAssignFalse = /rejectUnauthorized\s*=\s*false/.test(code);
  if (hasAssignFalse) {
    assert.ok(
      /if\s*\(\s*allowInsecure\s*\)/.test(code),
      'cag_boot 的 rejectUnauthorized=false 未受显式开关（allowInsecure）约束' +
        ' —— 必须保证默认走严格校验路径'
    );
    assert.ok(
      /allowInsecure\s*=\s*false|attempt\s*\(\s*false/.test(code),
      'cag_boot 未见到"严格校验先行"的入口调用 —— 必须默认严格、例外降级'
    );
  }
  // 对象字面量式的无条件关闭仍属违规
  assert.ok(
    !/\{\s*[^}]*rejectUnauthorized\s*:\s*false[^}]*\}/.test(code) ||
      /if\s*\(\s*allowInsecure\s*\)/.test(code),
    'cag_boot 疑似在请求选项中无条件写死 rejectUnauthorized:false'
  );

  assert.ok(
    /cs_sysConfig\.action|sysConfig/.test(code),
    'cag_boot 未通过 cs_sysConfig 动态获取 RSA 公钥，可能退化为硬编码公钥'
  );
  // 关键判定：不得内嵌"带 PEM 头 + 大段 base64 主体"的**完整**公钥字面量。
  // 仅出现 'BEGIN PUBLIC KEY' 字样是允许的 —— 构造 PEM 头的函数必须包含它，
  // 那属于格式封装，不是硬编码公钥本体。
  const embeddedKey = /-----BEGIN[^-]{0,30}PUBLIC KEY-----[\s\S]{100,}-----END/.test(code);
  assert.ok(
    !embeddedKey,
    'cag_boot 内嵌了完整 RSA 公钥字面量（含 PEM 头与 base64 主体）' +
      ' —— 公钥必须从 cs_sysConfig 动态获取'
  );
  assert.ok(
    /getFirmAuth|firmAuth/.test(code),
    'cag_boot 未使用账号自身的 firm-auth 凭据'
  );
});

test('ydpc_client 的开机调用点必须走 cag_boot，而不是 SC 直连', () => {
  const code = stripComments(read('app/ydpc/ydpc_client.js'));
  // 注意：官方 rebootVm 的字符串里含 "bootVm" 子串，会误报，先剔除 rebootVm 再检查
  const noReboot = code.replace(/rebootVm/g, '');
  if (/bootVm\s*\(/.test(noReboot) || /cagBootVm\s*\(/.test(code)) {
    assert.ok(
      /require\s*\(\s*['"][^'"]*cag_boot['"]\s*\)/.test(code),
      'ydpc_client 出现了开机调用点，但未引入 cag_boot 模块 —— 开机必须走 CAG 干净通道'
    );
  }
});

test('scheduler 的移动云开机（若有）必须走 cag_boot', () => {
  const code = stripComments(read('app/tasks/scheduler.js'));
  if (/\bcagBootVm\s*\(/.test(code)) {
    assert.ok(
      /require\s*\(\s*['"][^'"]*cag_boot['"]\s*\)/.test(code),
      'scheduler 出现开机调用点，但未引入 cag_boot 模块'
    );
  }
  assert.ok(!/bootYdpcVmUnified/.test(code), 'scheduler 重新出现 bootYdpcVmUnified 脏入口');
});

// ============================================================================
// 组 8 · ZTE CSAP 加密链路（2026-09-23 补齐协议后新增）
// ----------------------------------------------------------------------------
//   背景：`1000100 用户会话已失效` 的根因是"业务参数放进了 body 而非 query string"，
//   不是平台封禁。补齐了以下几类判据：
//     · 参数全在 query string，body 只发**加密空串**
//     · 恢复 `RspSecurity=1` + 实现 ZTE_Security_Params 的 AES-256-CBC 解密
//     · connectStr 的 AES-128-ECB 二次解密
//     · getToken 的密码用 AES-ECB→Base64→`+`→`%2B` 编码
//
//   本组不只是"形状检查"——直接加载真实模块并**跑加解密往返**，
//   确保算法没写反、填充没写错、密钥没用错。任一环节回归都会变红。
// ============================================================================
group('组 8 · ZTE CSAP 加密链路（参数进 query + 加解密可用）');

const cagBoot = require(path.join(ROOT, 'app/ydpc/cag_boot.js'));

test('ZTE_TRIPLE_KEY：三把对称密钥长度正确（AES-256-CBC / AES-128-ECB）', () => {
  assert.strictEqual(Buffer.byteLength(cagBoot.ZTE_UAS_KEY, 'utf8'), 32, 'UasKey 必须是 32 字节（AES-256）');
  assert.strictEqual(Buffer.byteLength(cagBoot.ZTE_UAS_IV, 'utf8'), 16, 'UasIv 必须是 16 字节');
  assert.strictEqual(Buffer.byteLength(cagBoot.ZTE_CSAP_ID, 'utf8'), 16, 'csapId 必须是 16 字节（AES-128）');
});

test('请求体加密：AES-256-CBC → 大写 hex，且解密可还原（往返一致）', () => {
  const body = { ostype: 10, clienttype: 5, hardware: 25, nettype: 2 };
  const enc = cagBoot.zteEncryptBody(body);
  // 输出必须是**大写** hex（服务端按大写解析）
  assert.ok(/^[0-9A-F]+$/.test(enc), '加密 body 必须是纯大写 hex，实际：' + enc.slice(0, 40));
  assert.strictEqual(enc.length % 32, 0, 'AES block 对齐：hex 长度必须是 32 的整数倍');
  // 反向解密必须还原出**按 key 排序**的 JSON（对应 Python sort_keys=True）
  const back = cagBoot.zteDecryptSecurityParams(enc);
  assert.deepStrictEqual(back, body, 'body 加解密往返必须一致');
});

test('加密空串：ZTE 要求无 body 参数的 action 也发一个非空的加密体', () => {
  const enc = cagBoot.zteEncryptEmptyBody();
  assert.ok(enc && enc.length > 0, '加密空串不得为空 —— 空 body 会被网关判定为未加密');
  assert.ok(/^[0-9A-F]+$/.test(enc), '加密空串必须是大写 hex');
  assert.strictEqual(enc, cagBoot.zteEncryptBody(''), '加密空串应与"加密空字符串"一致');
});

test('stableStringify：字段按字典序排序（顺序错则服务端解不出）', () => {
  const a = cagBoot.stableStringify({ b: 2, a: 1, c: 3 });
  const b = cagBoot.stableStringify({ c: 3, a: 1, b: 2 });
  assert.strictEqual(a, b, '不同键序必须产出同一字符串');
  assert.strictEqual(a, '{"a":1,"b":2,"c":3}', '必须按 key 字典序排序');
});

test('getToken 密码编码：AES-128-ECB → Base64 → 加号转 %2B', () => {
  const enc = cagBoot.zteCsapEncryptQueryValue('p@ssw0rd!');
  assert.ok(enc && enc.length > 0, '密码编码结果不得为空');
  assert.ok(!enc.includes('+'), 'base64 的 "+" 必须已替换为 %2B（否则会被 query 解析成空格）');
  // 必须是合法 base64（去掉 %2B 还原后）
  assert.ok(/^[A-Za-z0-9+/%=]+$/.test(enc), '编码结果必须是 base64 字符集');
  // 同一输入必须稳定（ECB，无 IV）
  assert.strictEqual(enc, cagBoot.zteCsapEncryptQueryValue('p@ssw0rd!'), 'ECB 模式同输入必须同输出');
  // 不同输入必须不同（证明真的加密了，不是透传）
  assert.notStrictEqual(enc, cagBoot.zteCsapEncryptQueryValue('p@ssw0rd?'), '不同密码必须产出不同密文');
});

test('connectStr 解码：AES-128-ECB 解密 → URL decode → 命令行参数解析', () => {
  // 造一个"命令行文本 → URL 转义 → AES-128-ECB 加密 → 大写 hex"的密文，
  // 验证 zteDecodeConnectStr + parseConnectCommand 能还原出参数。
  const cmd = '-k ABCDEFGH --hv6 2409:8c70::25c --proxy-sport 60065 --pv6 5100';
  const key = Buffer.from(cagBoot.ZTE_CSAP_ID, 'utf8');
  const cipher = require('crypto').createCipheriv('aes-128-ecb', key, null);
  const hex = Buffer.concat([
    cipher.update(Buffer.from(encodeURIComponent(cmd), 'utf8')),
    cipher.final()
  ]).toString('hex');

  const decoded = cagBoot.zteDecodeConnectStr(hex);
  assert.strictEqual(decoded, cmd, 'connectStr 解密后必须还原出原始命令行');
  const parsed = cagBoot.parseConnectCommand(decoded);
  assert.strictEqual(parsed.sessionKey, 'ABCDEFGH', '必须解出 -k session-key');
  assert.strictEqual(parsed.spicePort, '60065', '必须解出 --proxy-sport');
  assert.strictEqual(parsed.kcpDestPort, '5100', '必须解出 --pv6');
});

test('响应解密：ZTE_Security_Params（AES-256-CBC）→ 明文 JSON 对象', () => {
  const plain = { result: '0', accessToken: 'tok_123', mesg: 'ok' };
  const sealed = JSON.stringify({ ZTE_Security_Params: cagBoot.zteEncryptBody(plain) });
  const decoded = cagBoot.decodeCagResponse(sealed);
  assert.strictEqual(decoded.decrypted, true, 'ZTE_Security_Params 必须被识别并解密');
  assert.strictEqual(decoded.json.accessToken, 'tok_123', '解密后必须能取到 accessToken');
  assert.strictEqual(decoded.json.result, '0', '解密后必须能取到 result');
});

test('响应解密：明文 JSON 原样通过（兼容不带封装的部署）', () => {
  const decoded = cagBoot.decodeCagResponse(JSON.stringify({ result: '0', rsapub: 'N = AB\nE = 010001' }));
  assert.strictEqual(decoded.decrypted, false, '明文响应不应被标记为已解密');
  assert.strictEqual(decoded.json.result, '0', '明文响应字段必须可读');
});

test('startDesktop 请求：业务参数必须在 query string，不得塞进 body', () => {
  const q = cagBoot.buildConnectDesktopQuery({
    vmId: '41220471',
    vmUserName: 'muyicn',
    accessToken: 'tok_abc',
    identity: { hostName: 'h', mac: 'aa-bb', clientIp: '10.0.0.2', snCode: 'SN1' },
    desktop: { uuid: 'uuid-1', userId: 7, groupId: -1, poolId: 0, connectionType: 0, desktopType: 1 }
  });
  // 1000100 的根因就是参数没进 query —— 这里强制它在
  for (const must of ['accessToken=', 'uuid=', 'vmid=', 'assignRelationtoString=', 'version=', 'RspSecurity=1']) {
    assert.ok(q.includes(must), `startDesktop 的 query 必须包含 ${must}（1000100 的根因就是参数没进 query）`);
  }
  // 参数不得以 body 形式出现
  const body = cagBoot.buildConnectDesktopBody({
    vmId: '41220471', vmUserName: 'muyicn', encryptedPassword: 'x', hostName: 'h', clientIp: 'i'
  });
  assert.ok(!('RspSecurity' in body.body), 'body 中不得出现 RspSecurity（它属于 query）');
});

test('async_query 请求：必须带 accessToken / vmid / RspSecurity 进 query', () => {
  const q = cagBoot.buildAsyncQuery({ vmId: '41220471', accessToken: 'tok_abc' });
  for (const must of ['accessToken=tok_abc', 'vmid=41220471', 'RspSecurity=1']) {
    assert.ok(q.includes(must), `async_query 的 query 必须包含 ${must}`);
  }
});

test('RSA 公钥：ZTE 裸参数（N = hex / E = hex）必须能构造出可用 PEM', () => {
  // 用一对已知 RSA 参数验证 JWK 构造路径没坏
  const { generateKeyPairSync } = require('crypto');
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  const hexOf = (b64) => Buffer.from(b64, 'base64url').toString('hex').toUpperCase();
  const raw = `N = ${hexOf(jwk.n)}\nE = ${hexOf(jwk.e)}`;
  const pem = cagBoot.normalizeRsaPublicKeyPem(raw);
  assert.ok(pem && pem.includes('BEGIN PUBLIC KEY'), 'ZTE 裸参数必须能规整为 PEM');
  // 用该 PEM 实际加密一次，证明公钥可用且填充正确
  const enc = cagBoot.rsaPkcs1Encrypt('secret', pem);
  assert.ok(enc && enc.length > 0, 'PKCS#1 v1.5 加密必须成功');
  assert.strictEqual(Buffer.from(enc, 'base64').length, 256, '2048-bit 密钥的密文必须是 256 字节');
});

test('令牌失效码 1000100 必须被登记为可重试', () => {
  assert.ok(
    cagBoot.CSAP_TOKEN_RETRY_CODES.has('1000100'),
    '1000100 必须登记为可重试 —— 官方归类为 tokenRetry，不是死局'
  );
});

// ============================================================================
// 组 9 · 移动云保活不因"时长耗尽"而熔断（运行中的机器仍要保活）
// ----------------------------------------------------------------------------
//   历史：20 小时限时套餐耗尽后，旧代码用 `isLimitedExpired` 同时卡住了两件事——
//   ① 自动开机（正确：耗尽就不该再拉起）  ② 保活（错误：运行中的机器也不保了）。
//   用户 2026-09-23 明确要求：时长耗尽只熔断"开机/拉起"，不熔断"对运行中机器的保活"。
//   即：在运行中 && 保活开关开 => 即便 20 小时到期，也照常 SOHO 心跳 + CAG 握手。
//
//   断言口径（源码形状级，防再次耦合回去）：
//   - 自动开机闸门必须**仍含** isLimitedExpired（耗尽不拉起，这是对的）；
//   - SOHO 心跳 / CAG 握手两道保活闸门必须**不含** isLimitedExpired（只看 !isVmOff）。
// ============================================================================
group('组 9 · 移动云保活不因"时长耗尽"而熔断（运行中机器仍保活）');

const ydpcCode = stripComments(read('app/ydpc/ydpc_client.js'));

test('自动开机闸门仍须受 isLimitedExpired 约束（耗尽不拉起，方向不可反）', () => {
  // 自动开机执行体已抽为 _maybeAutoBootVm：仍须由 isLimitedExpired 熔断，
  // 且必须排在「单机保活关闭」判定之前，否则关掉保活的机器永远不会被守护拉起。
  assert.ok(/async _maybeAutoBootVm\(vm, accName\) \{/.test(ydpcCode), '找不到 _maybeAutoBootVm 执行体');
  assert.ok(
    /const limited = this\.isVmLimitedExpired\(vm\);[\s\S]{0,900}?if \(limited\) \{/.test(ydpcCode),
    '时长耗尽必须熔断自动开机'
  );
  assert.ok(
    /await this\._maybeAutoBootVm\(vm, accName\);[\s\S]{0,500}?if \(vm\.keepaliveEnabled === false\)/.test(ydpcCode),
    '自动开机必须早于“单机保活关闭”判定 —— 否则关闭保活时守护形同虚设'
  );
  assert.ok(
    /const autoBootWanted = \(this\.account\.vms \|\| \[\]\)\.some/.test(ydpcCode) && /if \(channelsOff\)/.test(ydpcCode),
    '保活通道全关时，只要存在已关机且守护开启的机器，必须继续执行自动开机'
  );
});

test('控制面保活（SOHO 心跳 + CAG 握手）闸门不得再受 isLimitedExpired 约束（运行中即保活）', () => {
  // 【2026-09-23 合并】SOHO 心跳与 CAG 握手共用一个 controlPlaneKeepalive 开关，出现两处闸门。
  // 【2026-09-23 重构】开关可能先被抽成局部常量（如 `const cpOn = ...controlPlaneKeepalive !== false`）
  // 再用于闸门，因此两种形状都要能识别。护栏强度不变：**定义与每一处闸门的谓词**都不得含
  // isLimitedExpired，且闸门必须至少出现两次（证明同一开关确实统管 SOHO 与 CAG 两个动作）。
  const predicates = [];
  let gateCount = 0;

  // 形状 1：闸门内联开关
  const inlineRe = /if\s*\(\s*this\.account\.features\?\.controlPlaneKeepalive\s*!==\s*false\s*&&\s*([^)]+)\)/g;
  let m;
  while ((m = inlineRe.exec(ydpcCode)) !== null) {
    gateCount++;
    predicates.push(m[1]);
  }

  // 形状 2：开关先落成局部常量，再作为闸门首条件
  const constRe = /const\s+(\w+)\s*=\s*this\.account\.features\?\.controlPlaneKeepalive\s*!==\s*false\s*;/g;
  const constNames = [];
  while ((m = constRe.exec(ydpcCode)) !== null) constNames.push(m[1]);

  for (const name of constNames) {
    const def = ydpcCode.match(new RegExp(`const\\s+${name}\\s*=\\s*[^;]+;`));
    assert.ok(def, `未找到 ${name} 的定义`);
    assert.ok(
      !/isLimitedExpired/.test(def[0]),
      `${name} 的定义不得含 isLimitedExpired —— 运行中机器即使时长耗尽也应保活`
    );
    const gateRe = new RegExp(`if\\s*\\(\\s*${name}\\s*&&\\s*([^)]+)\\)`, 'g');
    let g;
    while ((g = gateRe.exec(ydpcCode)) !== null) {
      gateCount++;
      predicates.push(g[1]);
    }
  }

  assert.ok(gateCount > 0, '未找到控制面保活（controlPlaneKeepalive）闸门（内联或局部常量两种形状都不匹配）');
  for (const p of predicates) {
    assert.ok(
      !/isLimitedExpired/.test(p),
      '控制面保活闸门不得再含 isLimitedExpired —— 运行中机器即使时长耗尽也应保活'
    );
  }
  // 闸门必须出现两次（SOHO 心跳 + CAG 握手各一），证明合并开关同时统管两个动作
  assert.ok(gateCount >= 2, `controlPlaneKeepalive 闸门应至少出现 2 次（SOHO + CAG），实际 ${gateCount}`);
});

test('MQTT 保活不得再因时长耗尽而整体关闭（只剩关机/开关闸门）', () => {
  // ensureMqttConnection 的 allOffOrDisabled 谓词只应保留 isVmOff 与 keepaliveEnabled
  const m = ydpcCode.match(/const allOffOrDisabled[\s\S]*?vms\.every\([\s\S]*?\{\s*([\s\S]*?)\s*\}\);/);
  assert.ok(m, '未找到 MQTT 的 allOffOrDisabled 谓词');
  assert.ok(
    !/isLimitedExpired/.test(m[1]),
    'MQTT 谓词不得再含 isLimitedExpired —— 时长耗尽不应关闭对运行中机器的 MQTT 保活'
  );
});

// ============================================================================
// 组 10 · 数据面保活不得在「时长耗尽」机器上无限循环
// ----------------------------------------------------------------------------
//   背景：时长耗尽的机器，网关拒绝下发 connectStr（cs_startDesktop 返回
//   "当前计费周期时长已用完"），数据面保活永远建立不起来。旧实现没检查这一点，
//   导致数据面任务进入「30s 重试 → 报错 → 30s 重试」的无限循环刷屏。
//   用户 2026-09-23 明确指出：到期机器不该循环报错，应停止，等运行中再开。
//
//   正确语义：时长耗尽 → 不做数据面（改走控制面保活，见组 9）；遇耗尽错误 → 停止任务。
// ============================================================================
group('组 10 · 数据面保活不得在时长耗尽机器上无限循环');

test('数据面调度必须排除时长耗尽的机器（耗尽则网关拒绝 connectStr）', () => {
  const m = ydpcCode.match(
    /const wantOn = this\.account\.features\?\.dataPlaneKeepalive[\s\S]*?;/
  );
  assert.ok(m, '未找到数据面调度的 wantOn 判定');
  assert.ok(
    /isVmLimitedExpired/.test(m[0]),
    '数据面调度 wantOn 必须含 isVmLimitedExpired —— 时长耗尽机器拿不到 connectStr，不应数据面保活'
  );
});

test('数据面任务遇时长耗尽错误必须停止（不得 30s 无限重试）', () => {
  // catch 里必须存在"if (exhausted) { ... break; }"分支，且"30s 后重试"只留给非耗尽错误
  const exhaustedBreak = /if\s*\(\s*exhausted\s*\)[\s\S]*?break;/.test(ydpcCode);
  assert.ok(
    exhaustedBreak,
    '数据面任务的 catch 必须在时长耗尽错误时 break —— 不得无限 30s 重试刷屏'
  );
  assert.ok(
    /耗尽，数据面保活无法建立/.test(ydpcCode),
    '耗尽停止时必须有明确日志说明（改由控制面保活接管）'
  );
});

test('时长恢复时应清除耗尽标记（避免 _durationExhausted 永久卡住）', () => {
  assert.ok(
    /remainHours > 0\)[\s\S]{0,120}?vm\._durationExhausted = false/.test(ydpcCode),
    'refreshVms 必须在时长恢复（remainHours>0）时清除 _durationExhausted'
  );
  assert.ok(
    /vm\._durationExhausted = false[\s\S]{0,120}?vm\._hasWarnedExhausted = false/.test(ydpcCode),
    '时长恢复时也必须复位 _hasWarnedExhausted —— 否则"时长已用完"提示从此再也不会出现'
  );
});

// 【2026-09-24 真实故障 · 用户可见】"已关机（未开启自动开机守护），本次不自动拉起"
// 这条提示**每分钟刷一条**（实测单日 8 次/台，间隔稳定 60~61 秒）。
//
// 机理：该提示本身**有**去重标记 `_hasNotifiedOff`，闸门也写对了；问题出在
// `refreshVms` 的差量合并（Diff-Merge）**逐字段列举**要保留的本机状态
// （keepaliveEnabled / lastKeepAliveAt / autoBootEnabled / vendor* / _lastAutoBootAt …），
// 而 `_hasNotifiedOff` / `_hasNotifiedBooting` / `_hasWarnedExhausted` 三个去重标记
// **不在名单里** → 每次刷新重建 vm 对象后标记被清空 → 下一轮保活又满足闸门 → 重复打印。
//
// 修法：按 `_` 前缀**泛化**保留（约定：`_` 前缀 = 本系统自用运行时状态，不来自接口响应），
// 从机制上杜绝"新增一个本机状态字段又忘了加进白名单"。
// 与组 13 同源：**"白名单漏列字段"是静默缺陷的通用形态**，必须机制化消除而非逐次补漏。
test('refreshVms 差异合并必须泛化保留 `_` 前缀的本机运行时状态', () => {
  const merge = ydpcCode.match(/const oldVmsMap = new Map\([\s\S]*?\n {6}\}/);
  assert.ok(merge, '未找到 refreshVms 的差量合并块');

  const body = merge[0];
  assert.ok(
    /for\s*\(\s*const\s+k\s+of\s+Object\.keys\(old\)\s*\)[\s\S]{0,200}?k\.startsWith\('_'\)[\s\S]{0,120}?vm\[k\]\s*=\s*old\[k\]/.test(body),
    '合并块必须按 `_` 前缀泛化保留本机状态 —— 逐字段列举一旦漏项（如 _hasNotifiedOff），' +
    '去重标记就会被每次刷新清空，提示退化成每轮刷屏'
  );

  // 泛化保留必须排在"时长恢复复位"之前，否则会把刚清掉的 _durationExhausted 又还原回来
  const iGeneric = body.search(/k\.startsWith\('_'\)/);
  const iReset = body.search(/vm\._durationExhausted = false/);
  assert.ok(
    iGeneric >= 0 && iReset > iGeneric,
    '泛化保留必须先于 remainHours>0 的复位，否则复位结果会被覆盖（耗尽标记永久卡住）'
  );

  // 去重闸门本身必须还在：提示只能是"状态变化时一次"，不能一辈子只提示一次
  assert.ok(
    /if \(!vm\._hasNotifiedOff\)/.test(ydpcCode) && /_maybeAutoBootVm/.test(ydpcCode),
    '关机提示必须以 _hasNotifiedOff 为闸门（同一次关机期间只提示一次）'
  );
  assert.ok(
    /if\s*\(!isVmOff\)[\s\S]{0,200}?vm\._hasNotifiedOff = false/.test(ydpcCode),
    '机器恢复运行中时必须复位 _hasNotifiedOff —— 否则再次关机将永远不再提示（丢证据）'
  );
});

// ============================================================================
// 组 11 · 保活"有效性"必须可观测：日志落盘 + 独立核验告警
// ----------------------------------------------------------------------------
//   背景（2026-09-23 ZTE样本主号事件）：永久版云电脑自行关机，但事后**无从复盘**——
//   运行日志只存在内存数组里，服务一重启就全丢；同时系统没有任何自动机制能发现
//   "保活其实没生效"：数据面 `hb_recv > 0` 只证明管道通（zte_cag_raw.js 的 onData
//   连内容都不校验），唯一可信判据是**独立查询到的电源状态**。
//
//   本组固化三条结构性约束：
//   ① 日志必须落盘，且**落盘先于折叠**（磁盘留原始流水，折叠只作 UI 优化）；
//   ② "运行中 → 已关机"必须变成显式告警（高亮日志 + 推送通知），不得只是悄悄改状态；
//   ③ 保活效果核验必须**自动**挂进保活循环，且不得把"本就该关机"的机器算作失败。
// ============================================================================
group('组 11 · 保活有效性可观测（日志落盘 + 独立核验告警）');

const persistLogCode = read('app/persist_log.js');

test('appendLog 必须"落盘先于折叠"（磁盘保原始流水，折叠只作 UI 优化）', () => {
  const m = server.match(/function appendLog\([\s\S]*?\n\}/);
  assert.ok(m, '未找到 appendLog 函数');
  const body = m[0];
  const iP = body.indexOf('logPersister.append(entry)');
  const iI = body.indexOf('ingestLogEntry(entry)');
  assert.ok(iP >= 0, 'appendLog 必须调用 logPersister.append(entry) 落盘');
  assert.ok(iI >= 0, 'appendLog 必须调用 ingestLogEntry(entry) 入内存');
  assert.ok(iP < iI, '落盘必须先于折叠 —— 否则被折叠掉的原始流水将永久丢失，无法事后取证');
});

test('日志落盘器必须被初始化，且启动时从磁盘回灌历史', () => {
  assert.ok(/logPersister\.init\(\)/.test(server), '必须调用 logPersister.init()');
  assert.ok(/function bootstrapLogsFromDisk\(/.test(server), '必须实现 bootstrapLogsFromDisk');
  const li = server.indexOf('server.listen(');
  const bi = server.indexOf('= bootstrapLogsFromDisk()');
  assert.ok(li >= 0 && bi > li, '启动时必须回灌历史日志，否则重启后控制台空白、故障无法复盘');
});

test('日志必须按日期滚动且有保留上限（不得无限增长）', () => {
  assert.ok(/retentionDays/.test(persistLogCode), '落盘器必须有保留天数');
  assert.ok(/prune\(\)/.test(persistLogCode) && /unlinkSync/.test(persistLogCode), '必须有超期清理（prune + unlinkSync）');
  assert.ok(/beijingDateString/.test(persistLogCode), '文件名必须按北京日期切分');
  assert.ok(/pruneBeforeYesterday\(\)/.test(persistLogCode), '必须实现“每天 01:00 删除前天及更早日志”的清理');
  assert.ok(/startDailyCleanup\(hour = DAILY_CLEANUP_HOUR\)/.test(persistLogCode), '必须支持每日定时清理');
  assert.ok(/msUntilNextBeijingHour/.test(persistLogCode), '定时器必须按北京时间计算，不能依赖宿主机时区');
  assert.ok(/logPersister\.startDailyCleanup\(1\)/.test(server), '服务启动时必须安排每天凌晨 1 点清理前天日志');
});

test('落盘失败必须降级为仅内存，不得让磁盘问题拖垮主流程', () => {
  assert.ok(
    /catch[\s\S]{0,240}this\.enabled = false/.test(persistLogCode),
    '落盘异常必须把 enabled 置 false 降级，而不是把异常抛进主流程'
  );
});

test('"运行中 → 已关机"必须变成显式告警（不能只是悄悄改状态）', () => {
  assert.ok(/detectKeepAliveFailure\s*\(/.test(ydpcCode), 'ydpc_client 必须实现 detectKeepAliveFailure');
  assert.ok(/this\.detectKeepAliveFailure\(vms, accName\)/.test(ydpcCode), 'refreshVms 必须调用失效检测');
  assert.ok(
    /wasOff === false && isOff && expectedRunning/.test(ydpcCode),
    '失效告警必须以「运行中→已关机」转移为触发条件（独立电源状态），不得靠保活自证'
  );
  assert.ok(/isYdpcVmOff\(vm\)/.test(ydpcCode), '必须使用 isYdpcVmOff 判定电源状态');
});

test('失效告警必须推送通知，且不得把"本就该关机"的机器算作失败', () => {
  const m = ydpcCode.match(/detectKeepAliveFailure\(vms, accName\) \{[\s\S]*?\n  \}/);
  assert.ok(m, '未找到 detectKeepAliveFailure 实现');
  assert.ok(/this\.sendNotification\(/.test(m[0]), '失效告警必须推送通知（不能只写日志）');
  assert.ok(
    /keepaliveEnabled !== false && !this\.isVmLimitedExpired\(vm\)/.test(m[0]),
    'expectedRunning 必须排除保活关闭 / 时长耗尽的机器，否则会永久误报'
  );
});

test('保活效果核验必须自动挂进保活循环（不是只挂手动 API）', () => {
  assert.ok(/startEffectWatchdog\s*\(/.test(ydpcCode), 'ydpc_client 必须实现 startEffectWatchdog');
  const m = ydpcCode.match(/startKeepAliveWorker\(\) \{[\s\S]*?\n\s*const TICK_INTERVAL_MS/);
  assert.ok(m, '未找到 startKeepAliveWorker 起始段');
  assert.ok(/this\.startEffectWatchdog\(\)/.test(m[0]), '保活循环启动时必须自动挂上效果核验看门狗');
  assert.ok(
    /clearTimeout\(this\._effectWatchTimer\)/.test(ydpcCode),
    '停保活时必须清掉核验定时器（否则停保活后仍在打接口）'
  );
});

test('独立核验的判定范围必须只看"预期应在运行"的机器', () => {
  const m = ydpcCode.match(/const expectedIds = new Set\([\s\S]*?\);/);
  assert.ok(m, '未找到独立核验的 expectedIds 过滤');
  assert.ok(
    /isVmLimitedExpired/.test(m[0]) && /keepaliveEnabled !== false/.test(m[0]),
    '核验范围必须排除时长耗尽 / 保活关闭的机器，否则正常账号也会永远核验红灯'
  );
  assert.ok(/lastSnap\.total > 0/.test(ydpcCode), '空范围不得被判为"通过"（避免空集真值）');
});

test('折叠路径不得残留已被重构掉的 inferredPlatform 变量（会直接 ReferenceError）', () => {
  const body = stripComments(server);
  assert.ok(
    !/inferredPlatform/.test(body),
    'appendLog 重构后平台归属由 buildLogEntry 统一推断（inferLogPlatform），' +
    '折叠分支若残留 inferredPlatform 会在运行时 ReferenceError'
  );
  const m = body.match(/function appendLog\([\s\S]*?\n\}/);
  assert.ok(m && /logPersister\.append\(entry\)/.test(m[0]), 'appendLog 必须落盘');
});

test('落盘器行为验证：写入 → 回灌 → 保留清理', () => {
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctyun-log-'));
  try {
    const { LogPersister } = require(path.join(ROOT, 'app', 'persist_log.js'));
    const p = new LogPersister({ dir: tmp, retentionDays: 7 });
    assert.strictEqual(p.init(), true, '落盘器初始化应成功');
    assert.ok(fs.existsSync(tmp), '日志目录应被创建');

    for (let i = 1; i <= 5; i++) {
      const ok = p.append({
        id: 'x' + i, timestamp: '2026-09-23 10:00:0' + i, source: 'Test',
        message: 'm' + i, level: 'info', accountName: '', platform: 'ctyun', repeatCount: 1
      });
      assert.strictEqual(ok, true, `第 ${i} 条应写入成功`);
    }
    const back = p.loadRecent(10);
    assert.strictEqual(back.length, 5, `应回灌出 5 条，实际 ${back.length}`);
    assert.strictEqual(back[0].message, 'm1', '回灌顺序必须为时间升序');
    assert.strictEqual(back[4].message, 'm5', '最后一条应为最新');
    assert.strictEqual(p.loadRecent(2).length, 2, 'loadRecent 必须遵守 maxLines 上限');
    assert.ok(p.currentFile().includes('dashboard-'), 'currentFile 必须落在约定命名上');

    // 保留策略：塞一个超期文件，prune 必须删掉它
    const stale = path.join(tmp, 'dashboard-2020-01-01.jsonl');
    fs.writeFileSync(stale, '{"message":"stale"}\n', 'utf8');
    p.prune();
    assert.strictEqual(fs.existsSync(stale), false, '超期日志文件必须被清理');
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 清理失败忽略 */ }
  }
});

test('日志历史查询：按平台从磁盘回读，低频平台不会被高频日志挤掉', () => {
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctyun-log-history-'));
  try {
    const { LogPersister } = require(path.join(ROOT, 'app', 'persist_log.js'));
    const p = new LogPersister({ dir: tmp, retentionDays: 7 });
    assert.strictEqual(p.init(), true, '落盘器初始化应成功');
    for (let i = 0; i < 50; i++) {
      p.append({
        timestamp: `2026-10-31 10:00:${String(i).padStart(2, '0')}`, source: 'Heartbeat',
        message: `ctyun-${i}`, level: 'info', accountName: 'c', platform: 'ctyun'
      });
    }
    for (let i = 0; i < 5; i++) {
      p.append({
        timestamp: `2026-10-31 10:01:0${i}`, source: 'ECLOUD',
        message: `ecloud-${i}`, level: 'info', accountName: 'e', platform: 'ecloud'
      });
    }
    const ecloud = p.readHistory({ platform: 'ecloud', limit: 10 });
    assert.deepStrictEqual(
      ecloud.entries.map(e => e.message),
      ['ecloud-0', 'ecloud-1', 'ecloud-2', 'ecloud-3', 'ecloud-4'],
      '必须只返回指定平台，且按时间升序'
    );
    const page1 = p.readHistory({ platform: 'ctyun', limit: 10 });
    assert.strictEqual(page1.entries.length, 10, '必须遵守 limit');
    assert.strictEqual(page1.entries[9].message, 'ctyun-49', '第一页应取最新日志');
    assert.ok(page1.nextBefore, '必须返回下一页游标');
    const page2 = p.readHistory({ platform: 'ctyun', limit: 10, before: page1.entries[0].timestamp });
    assert.strictEqual(page2.entries.length, 10, 'before 必须继续向更早翻页');
    assert.ok(
      page2.entries.every(e => e.timestamp < page1.entries[0].timestamp),
      'before 之后的条目必须严格更早'
    );
    const all = p.readHistory({ platform: 'all', limit: 100 });
    assert.strictEqual(all.entries.length, 55, 'platform=all 时不得漏条');
    p.close();
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 清理失败忽略 */ }
  }
});

test('静态：历史日志接口与前端「加载更早」接线完整', () => {
  const server = read('server.js');
  const appJs = read('app/static/app.js');
  const html = read('app/static/index.html');
  assert.ok(/parsedUrl\.pathname === '\''\/api\/logs\/history'\''/.test(server) || /\/api\/logs\/history/.test(server), '服务端必须提供历史日志接口');
  assert.ok(/logPersister\.readHistory\(/.test(server), '历史日志接口必须从磁盘读取');
  assert.ok(/function loadEarlierLogs/.test(appJs), '前端必须提供「加载更早」');
  assert.ok(/ensurePlatformLogHistory/.test(appJs), '切换平台时必须自动补一页历史');
  assert.ok(/id="btn-load-history"/.test(html), '日志工具条必须提供「加载更早」按钮');
});

test('日志每日清理：保留昨天与今天，前天及更早的必须删除', () => {
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctyun-log-daily-'));
  try {
    const { LogPersister, beijingDateString } = require(path.join(ROOT, 'app', 'persist_log.js'));
    const today = beijingDateString();
    const yesterday = beijingDateString(new Date(Date.now() - 86400000));
    const dayBefore = beijingDateString(new Date(Date.now() - 2 * 86400000));
    const older = beijingDateString(new Date(Date.now() - 3 * 86400000));
    const todayFile = path.join(tmp, `dashboard-${today}.jsonl`);
    const yesterdayFile = path.join(tmp, `dashboard-${yesterday}.jsonl`);
    const dayBeforeFile = path.join(tmp, `dashboard-${dayBefore}.jsonl`);
    const olderFile = path.join(tmp, `dashboard-${older}.jsonl`);
    const unrelated = path.join(tmp, 'keep-me.txt');
    for (const file of [todayFile, yesterdayFile, dayBeforeFile, olderFile, unrelated]) {
      fs.writeFileSync(file, 'x\n', 'utf8');
    }

    const p = new LogPersister({ dir: tmp, retentionDays: 7 });
    assert.strictEqual(p.init(), true, '落盘器初始化应成功');
    assert.strictEqual(p.pruneBeforeYesterday(), 2, '必须删除前天与更早的两份日志');
    assert.strictEqual(fs.existsSync(todayFile), true, '当天日志必须保留');
    assert.strictEqual(fs.existsSync(yesterdayFile), true, '昨天日志必须保留，方便第二天继续浏览');
    assert.strictEqual(fs.existsSync(dayBeforeFile), false, '前天日志必须删除');
    assert.strictEqual(fs.existsSync(olderFile), false, '更早的日志也必须删除');
    assert.strictEqual(fs.existsSync(unrelated), true, '非日志文件绝不能被删除');
    p.close();
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 清理失败忽略 */ }
  }
});

test('日志每日清理：按北京时间 01:00 安排，并补跑错过的清理', () => {
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctyun-log-timer-'));
  try {
    const {
      LogPersister, beijingDateString, msUntilNextBeijingHour
    } = require(path.join(ROOT, 'app', 'persist_log.js'));
    const yesterday = beijingDateString(new Date(Date.now() - 86400000));
    const dayBefore = beijingDateString(new Date(Date.now() - 2 * 86400000));
    const kept = path.join(tmp, `dashboard-${yesterday}.jsonl`);
    const stale = path.join(tmp, `dashboard-${dayBefore}.jsonl`);
    fs.writeFileSync(kept, 'x\n', 'utf8');
    fs.writeFileSync(stale, 'x\n', 'utf8');

    const p = new LogPersister({ dir: tmp, retentionDays: 7 });
    assert.strictEqual(p.init(), true, '落盘器初始化应成功');
    // 用 0 点触发确定性的“已过清理时刻”分支：启动即补跑。
    assert.strictEqual(p.startDailyCleanup(0), true, '必须安排每日清理定时器');
    assert.strictEqual(fs.existsSync(kept), true, '昨天日志必须保留');
    assert.strictEqual(fs.existsSync(stale), false, '错过 01:00 后启动必须补删前天日志');
    assert.ok(p.cleanupTimer, '必须保留下一次清理的定时器');
    p.close();
    assert.strictEqual(p.cleanupTimer, null, 'close() 必须清理定时器');

    // 北京时间 00:30 → 距 01:00 还有 30 分钟；01:30 → 顺延到次日 01:00。
    assert.strictEqual(msUntilNextBeijingHour(1, new Date('2026-10-20T16:30:00Z')), 30 * 60 * 1000);
    assert.strictEqual(msUntilNextBeijingHour(1, new Date('2026-10-20T17:30:00Z')), 23.5 * 60 * 60 * 1000);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 清理失败忽略 */ }
  }
});

// ============================================================================
// 组 12 · 移动云多机状态必须"按主机维度"呈现
// ----------------------------------------------------------------------------
// 用户实测症状：移动云账号卡片上「当前动作」长期定格在「保活巡检待命中」。
//
// 两个独立的结构性根因（本组逐条守住）：
//   ① 该文案是**账号级**的 —— 一个账号下多台云电脑（如ZTE样本主号下 2 台）状态可以完全
//      不同（一台运行中在巡检、一台已关机），单行文案在结构上就表达不了；
//   ② 它只在"全部关机"分支里被写过 —— 机器正常运行时永不刷新，于是永远停在初始值。
//
// 因此本组要求：
//   - 后端必须提供**只读、按主机**的状态视图 describeVmKeepAlive(vm)（现算倒计时）；
//   - 后端必须按 userServiceId 记录每台主机最近动作（vmActions，仅内存、不落盘）；
//   - 账号级摘要必须**在运行态也刷新**，不得退回固定文案；
//   - server.js 必须把视图逐台下发；前端移动云卡片必须逐台渲染，
//     **不得回退成账号级单行**，同时**天翼云侧一个字节都不许被改动**。
// ============================================================================
group('组 12 · 移动云多机状态必须按主机维度呈现');

// app.js 参与断言；沙箱缺失时置空串，让相关断言给出明确失败信息而不是整脚本崩溃
let appJs = '';
try { appJs = read('app/static/app.js'); } catch (e) { appJs = ''; }

/** 从 ydpc_client.js 抽取纯函数式方法 + isYdpcVmOff，装配成可真实调用的原型对象 */
function loadYdpcHarness() {
  const isOffSrc = ydpcCode.match(/function isYdpcVmOff\(vm\) \{[\s\S]*?\n\}/);
  assert.ok(isOffSrc, '无法抽取 isYdpcVmOff');
  const names = ['describeVmKeepAlive', 'buildYdpcSummaryText', 'isVmLimitedExpired', '_autoBootArmed'];
  const parts = names.map((n) => {
    const m = ydpcCode.match(new RegExp(`${n}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n  \\}`));
    assert.ok(m, `无法从 ydpc_client.js 抽取 ${n}`);
    return m[0];
  });
  const src = `${isOffSrc[0]}
class Harness {
${parts.map((p) => '  ' + p.split('\n').join('\n  ')).join('\n')}
}
return Harness.prototype;`;
  // eslint-disable-next-line no-new-func
  return new Function(src)();
}

/**
 * 状态视图的行为调用上下文。
 * isVmLimitedExpired 直接注入**源码里的真实实现**（不写 mock）—— mock 会掩盖真实判定逻辑，
 * 让"时长耗尽"这类分支的断言变成自证（本组第一版就是这么被护栏抓出来的）。
 */
function makeViewCtx(proto, overrides = {}) {
  return {
    account: {
      keepaliveInterval: 600,
      features: {
        keepAlive: true, controlPlaneKeepalive: true, mqttKeepAlive: true,
        dataPlaneKeepalive: true, autoBoot: false, ...(overrides.features || {})
      }
    },
    metrics: { vmActions: overrides.vmActions || {} },
    isVmLimitedExpired: proto.isVmLimitedExpired,
    // 【2026-09-28】守护武装判定同样注入源码真实实现（describeVmKeepAlive 内部会调用它）
    _autoBootArmed: proto._autoBootArmed,
    isDataPlaneActive() { return overrides.dataPlaneActive === true; }
  };
}

test('ydpc_client 必须提供"按主机维度"的状态视图 describeVmKeepAlive', () => {
  assert.ok(
    /describeVmKeepAlive\s*\(\s*vm\s*\)/.test(ydpcCode),
    '必须实现 describeVmKeepAlive(vm)：多机状态差异只能逐台描述，账号级单行在结构上表达不了'
  );
  assert.ok(/_recordVmAction\s*\(/.test(ydpcCode), '必须实现/调用 _recordVmAction 记录单机最近动作');
  assert.ok(/vmActions/.test(ydpcCode), '必须有以 userServiceId 为键的单机动作表');
});

test('按主机视图必须只读：不得落盘、不得打日志、不得发通知（它每次序列化都会跑）', () => {
  const m = ydpcCode.match(/describeVmKeepAlive\(vm\) \{[\s\S]*?\n  \}/);
  assert.ok(m, '未找到 describeVmKeepAlive 实现');
  assert.ok(
    !/saveConfig|appendLog|sendNotification|_recordVmAction/.test(m[0]),
    'describeVmKeepAlive 必须是纯推导（只读）—— 它会被 /api/accounts 反复调用，带副作用会刷盘/刷日志'
  );
});

test('单机动作表只应存内存，不得写进账号配置', () => {
  const m = ydpcCode.match(/_recordVmAction\(usid[^)]*\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(m, '未找到 _recordVmAction 实现');
  assert.ok(/this\.metrics\.vmActions/.test(m[0]), '_recordVmAction 必须写入 metrics.vmActions');
  assert.ok(
    !/saveConfig|this\.account\./.test(m[0]),
    '_recordVmAction 不得碰账号配置：临时文案写进 config.json 会在重启后变成过期假象'
  );
});

test('【根因】账号级摘要必须在"机器仍在运行"时也刷新（否则永远停在「保活巡检待命中」）', () => {
  assert.ok(/buildYdpcSummaryText\(\)/.test(ydpcCode), '必须实现账号级摘要 buildYdpcSummaryText()');
  const branch = ydpcCode.match(/if \(!anyRunning\) \{[\s\S]{0,400}?\} else \{[\s\S]{0,200}?buildYdpcSummaryText\(\)/);
  assert.ok(
    branch,
    'refreshVms 原先只在「全部关机」时写 lastHeartbeatResult，机器运行时永不刷新 → ' +
    '界面永远显示「保活巡检待命中」。必须在 else（仍有机在运行）分支里也刷新账号级摘要'
  );
  const calls = (ydpcCode.match(/=\s*this\.buildYdpcSummaryText\(\)/g) || []).length;
  assert.ok(calls >= 2, `账号级摘要应在 refreshVms 与巡检循环两处刷新，实际 ${calls} 处`);
});

test('行为：同一账号下两台状态不同的主机，必须得到不同的「当前动作」文案', () => {
  const proto = loadYdpcHarness();
  const now = Date.now();

  const ctxA = makeViewCtx(proto, { vmActions: { 1001: { text: '✅ 保活巡检完成 · SOHO 心跳 + CAG 握手', level: 'ok', at: now } } });
  const a = proto.describeVmKeepAlive.call(ctxA, {
    userServiceId: '1001', vmName: '西安A', vmStatus: '运行中', vmStatusCode: 1,
    keepaliveEnabled: true, lastKeepAliveAt: now - 60 * 1000
  });

  const ctxB = makeViewCtx(proto);
  const b = proto.describeVmKeepAlive.call(ctxB, {
    userServiceId: '1002', vmName: '西安B', vmStatus: '已关机', vmStatusCode: 23,
    keepaliveEnabled: true, remainText: '♾️ 永久'
  });

  assert.strictEqual(a.running, true, 'A 应被判定为运行中');
  assert.strictEqual(b.running, false, 'B 应被判定为已关机');
  assert.strictEqual(a.tone, 'ok', `A 的正常保活基调应为 ok，实际 ${a.tone}`);
  assert.strictEqual(b.tone, 'off', `B 的已关机基调应为 off，实际 ${b.tone}`);
  assert.ok(a.lastActionText.includes('SOHO 心跳'), 'A 必须带出该机最近一次实际动作');
  assert.ok(a.nextDueAt > now, 'A 的"距下次巡检"必须由单机时间戳 + 单机周期推算');
  assert.notStrictEqual(
    a.actionText, b.actionText,
    '两台状态不同的主机给出了同一个「当前动作」—— 这正是本次要修的问题'
  );
});

test('行为：单机保活关闭 / 时长耗尽 / 数据面在场 必须给出各自的状态（不得都落到默认值）', () => {
  const proto = loadYdpcHarness();
  const now = Date.now();
  const runningVm = (extra = {}) => ({
    userServiceId: '9', vmName: 'X', vmStatus: '运行中', vmStatusCode: 1,
    keepaliveEnabled: true, remainText: '♾️ 永久', lastKeepAliveAt: now - 60 * 1000, ...extra
  });

  const off = proto.describeVmKeepAlive.call(makeViewCtx(proto), runningVm({ keepaliveEnabled: false }));
  assert.strictEqual(off.tone, 'off', '单机保活关闭应为 off 基调');
  assert.ok(off.actionText.includes('单机保活已关闭'), `实际: ${off.actionText}`);

  const exhausted = proto.describeVmKeepAlive.call(makeViewCtx(proto), {
    userServiceId: '9', vmName: 'X', vmStatus: '已关机', vmStatusCode: 23,
    keepaliveEnabled: true, durationMode: 'limited', remainHours: 0, remainText: '⏱️ 0小时'
  });
  assert.strictEqual(exhausted.tone, 'warn', '时长耗尽应为 warn 基调（不是普通的已关机）');
  assert.ok(exhausted.actionText.includes('时长耗尽'), `实际: ${exhausted.actionText}`);

  const dp = proto.describeVmKeepAlive.call(makeViewCtx(proto, { dataPlaneActive: true }), runningVm());
  assert.ok(dp.actionText.includes('数据面'), `数据面在场时当前动作应体现数据面，实际: ${dp.actionText}`);

  // 反证：把 isVmLimitedExpired 换回"只认 _durationExhausted"的粗 mock 时，
  // 上面的耗尽用例就会退化 —— 固定住这一点，防止后人把真实实现又换成 mock
  const looseMock = {
    ...makeViewCtx(proto),
    isVmLimitedExpired: (vm) => vm._durationExhausted === true
  };
  const loose = proto.describeVmKeepAlive.call(looseMock, {
    userServiceId: '9', vmName: 'X', vmStatus: '已关机', vmStatusCode: 23,
    keepaliveEnabled: true, durationMode: 'limited', remainHours: 0, remainText: '⏱️ 0小时'
  });
  assert.notStrictEqual(
    loose.tone, 'warn',
    '时长耗尽判定必须来自源码真实实现：换回粗 mock 后该用例不再能证明任何事'
  );
});

test('行为：账号级摘要必须反映"几台运行中 / 几台已关机 / 几台关闭保活"（不得退回固定文案）', () => {
  const proto = loadYdpcHarness();
  const text = proto.buildYdpcSummaryText.call({
    account: {
      vms: [
        { userServiceId: '1', vmStatus: '运行中', vmStatusCode: 1, keepaliveEnabled: true },
        { userServiceId: '2', vmStatus: '已关机', vmStatusCode: 23, keepaliveEnabled: true },
        { userServiceId: '3', vmStatus: '运行中', vmStatusCode: 1, keepaliveEnabled: false }
      ]
    }
  });
  assert.ok(text.includes('1 台运行中'), `摘要必须写出运行中台数，实际: ${text}`);
  assert.ok(text.includes('1 台已关机'), `摘要必须写出已关机台数，实际: ${text}`);
  assert.ok(text.includes('1 台单机保活关闭'), `摘要必须写出关闭保活的台数，实际: ${text}`);
});

test('server.js 必须逐台下发 keepAliveView，且单机视图计算失败不得打挂整个接口', () => {
  assert.ok(/keepAliveView/.test(server), 'server.js 必须在序列化时给每台移动云主机挂上 keepAliveView');
  assert.ok(
    /client\.describeVmKeepAlive\(vm\)/.test(server),
    '状态视图必须由 client（Node 侧状态所有者）现算，不得在前端猜'
  );
  assert.ok(
    /catch \(e\) \{ keepAliveView = null; \}/.test(server),
    '单机视图计算异常必须静默降级为 null —— 否则一台机器算错就让 /api/accounts 整体 500'
  );
});

test('前端必须按主机渲染移动云「当前动作」，且消费后端下发的视图', () => {
  assert.ok(/function buildYdpcVmMonitorHtml\(/.test(appJs), '必须实现 buildYdpcVmMonitorHtml(acc)');
  assert.ok(/vm\.keepAliveView/.test(appJs), '前端必须消费后端下发的 vm.keepAliveView，不得自行臆造状态');
  assert.ok(
    /id="acc-vm-actions-\$\{acc\.id\}"/.test(appJs),
    '移动云卡片必须有逐台渲染容器 acc-vm-actions'
  );
  assert.ok(
    /acc-vm-actions-\$\{acc\.id\}/.test(appJs) && /vmActionsEl\.innerHTML = buildYdpcVmMonitorHtml\(acc\)/.test(appJs),
    '5 秒轮询的原地更新必须刷新 acc-vm-actions 容器（否则多机状态只在整卡重绘时更新）'
  );
});

test('移动云不得回退成账号级单行动作；天翼云侧必须保持原样', () => {
  const c = (appJs.match(/acc-hb-text-/g) || []).length;
  assert.strictEqual(
    c, 2,
    `acc-hb-text 只应存在于天翼云（卡片渲染 + 原地更新各 1 处），实际 ${c} 处。` +
    '移动云若回退成账号级单行，多机状态差异将再次无法表达'
  );
  assert.ok(/acc-host-\$\{acc\.id\}/.test(appJs), '天翼云「目标设备」行必须保留（本次改动不得触碰天翼侧）');
  assert.ok(/acc-success-count-\$\{acc\.id\}/.test(appJs), '天翼云「当日成功轮次」必须保留');
  assert.ok(/targetDeviceDisplay/.test(appJs), '天翼云多机目标设备展示必须保留');
});

test('移动爱家 ZTEC 监视行不得再显示运行状态徽章（与「名下云主机」重复）', () => {
  const yStart = appJs.indexOf('function buildYdpcVmMonitorHtml(');
  const yEnd = appJs.indexOf('// 📡 移动公众：分层保活状态渲染');
  assert.ok(yStart > -1 && yEnd > yStart, '无法定位移动爱家逐台渲染器（结构已变，请同步本断言）');
  const yMon = appJs.slice(yStart, yEnd);
  assert.ok(
    !/运行中' : '已关机/.test(yMon),
    'ZTEC 握手与心跳监视行不得再渲染「运行中 / 已关机」徽章 —— 用户 2026-09-24：与「名下云主机」列表重复'
  );
  assert.ok(
    /运行中' : '已关机/.test(appJs),
    '「名下云主机」列表仍必须保留运行状态徽章（删的只是监视行那一处，不是全部）'
  );
});

// ============================================================================
// 组 13 · 保活循环"必须真的跑起来"（启动崩溃 + 网络无超时导致的静默停摆）
// ----------------------------------------------------------------------------
// 2026-09-23 实测事故（用户现象："移动云心跳保活日志一条都没有"）：
//
//   `EFFECT_VERIFY_INTERVAL_MS` 等三个常量**只被引用、从未定义**，却用作
//   `startEffectWatchdog()` 的默认参数值 → 无参调用即抛 ReferenceError。
//   而它的调用点在 `startKeepAliveWorker()` 里、打完"看门狗已启动"日志并把
//   `workerRunning` 置为 true **之后**、`setTimeout(runCycle, 2000)` **之前**：
//     ① 保活循环从未被排程 → 该账号下所有主机彻底不保活；
//     ② `if (this.workerRunning) return;` 守卫让每 5 秒的 /api/accounts 轮询也无法自愈；
//     ③ 只剩一条"看门狗已启动"日志，其余全静默 —— 与实测日志逐字吻合。
//
// 本组同时守住第二类同源缺陷：`soho_client.js` 出网请求零超时。保活循环把
// `await refreshVms()` 串在每轮开头，refreshVms 内部可能串行发 4~5 个 SOHO 请求，
// 一次"连上但不回包"的抖动就能让整账号静默停摆 20~30 分钟。
//
// 关键教训：这类缺陷**静态断言看不见**（符号存在、语法正确），必须真实执行启动流程。
// 因此本组含行为断言（组 13 也是引入 tests/regression.test.js 异步断言能力的起因）。
// ============================================================================
group('组 13 · 保活循环必须真的跑起来（启动崩溃 + 网络无超时）');

let sohoCode = '';
try { sohoCode = read('app/ydpc/soho_client.js'); } catch (e) { sohoCode = ''; }

test('核验看门狗的节拍常量必须被真正定义（只引用不定义 = 启动即 ReferenceError）', () => {
  for (const n of ['EFFECT_VERIFY_INTERVAL_MS', 'EFFECT_VERIFY_FIRST_DELAY_MS', 'EFFECT_VERIFY_SAMPLE_SEC']) {
    assert.ok(
      new RegExp(`const\\s+${n}\\s*=`).test(ydpcCode),
      `${n} 被引用但从未定义 —— startEffectWatchdog() 默认参数求值会抛 ReferenceError，` +
      '把 startKeepAliveWorker() 打断在"日志已打、循环未排程"的僵尸状态'
    );
  }
  // 注：更一般的守卫是下方的行为断言（真实执行启动流程），它能抓到任意同类的运行期错误。
});

test('附加能力（核验看门狗）失败不得拖垮保活主循环，且启动失败必须复位 workerRunning', () => {
  const m = ydpcCode.match(/startKeepAliveWorker\(\) \{[\s\S]*?\n  \}/);
  assert.ok(m, '未找到 startKeepAliveWorker 实现');
  assert.ok(
    /try \{[\s\S]{0,160}?this\.startEffectWatchdog\(\)[\s\S]{0,260}?\} catch \(e\) \{/.test(m[0]),
    'startEffectWatchdog() 必须被 try/catch 兜住 —— 它是附加能力，坏掉绝不能让主保活循环启动失败'
  );
  assert.ok(
    /\} catch \(err\) \{[\s\S]{0,700}?this\.workerRunning = false;/.test(m[0]),
    '启动流程抛错时必须复位 workerRunning，否则 `if (this.workerRunning) return;` 守卫会让该账号永久无法再启动保活'
  );
});

test('soho_client 所有出网请求必须带主动超时（超时封装之外不得出现裸 fetch）', () => {
  const helper = sohoCode.match(/async function fetchWithTimeout\([\s\S]*?\n\}/);
  assert.ok(helper, '未找到 fetchWithTimeout 实现 —— SOHO 请求必须统一走带超时的封装');
  assert.ok(
    /AbortSignal\.timeout\(/.test(helper[0]),
    'fetchWithTimeout 必须用 AbortSignal.timeout 兜底；裸 fetch 的默认超时是 5 分钟，足以让保活静默停摆'
  );
  // 剥离注释后再扫（注释里的 "Node fetch(undici)" 会被正则误判为裸调用——测试自身缺陷，已修）。
  const outside = stripLineComments(sohoCode.split(helper[0]).join('\n'));
  const bare = outside.match(/[^a-zA-Z0-9_$]fetch\s*\(/g) || [];
  assert.strictEqual(
    bare.length, 0,
    `soho_client 在超时封装之外仍有 ${bare.length} 处裸 fetch —— 一次"连上但不回包"的抖动` +
    '就能让该账号下所有主机的保活静默停摆 20~30 分钟（无错误、无日志、lastKeepAliveAt 冻结）'
  );
  assert.ok(
    /module\.exports = \{[\s\S]*?fetchWithTimeout[\s\S]*?\};/.test(sohoCode),
    'fetchWithTimeout 必须导出，便于测试与跨模块复用'
  );
});

testAsync('行为：startKeepAliveWorker() 必须真的把保活循环排上（不得抛错后静默卡死）', async () => {
  const { YdpcClient } = require(path.join(ROOT, 'app', 'ydpc', 'ydpc_client.js'));
  const account = {
    id: 'regression-probe', platform: 'ydpc', name: '回归探针', user: 'probe',
    keepaliveInterval: 600,
    features: {
      keepAlive: true, controlPlaneKeepalive: true, mqttKeepAlive: true,
      dataPlaneKeepalive: true, autoBoot: false
    },
    vms: [{ userServiceId: '1', vmName: 'A', vmStatus: '运行中', vmStatusCode: 1 }]
  };
  const logs = [];
  const client = new YdpcClient(account, {
    appendLog: (src, msg) => { logs.push(`${src}:${msg}`); },
    sendNotification: () => {},
    saveConfig: () => {}
  });

  let threw = null;
  try {
    client.startKeepAliveWorker();
  } catch (e) {
    threw = e;
  }

  try {
    assert.strictEqual(
      threw, null,
      `启动保活看门狗抛错：${threw && threw.message} —— 这会让整个账号的保活静默停摆`
    );
    assert.strictEqual(client.workerRunning, true, 'workerRunning 必须为 true');
    assert.ok(
      client.loopTimer,
      '保活循环必须被排程（loopTimer 为空 = runCycle 从未排上，保活完全不工作）'
    );
    assert.ok(client._effectWatchTimer, '保活效果核验看门狗也应被排程');
    assert.ok(
      logs.some((l) => l.includes('看门狗已启动')),
      '应留下"看门狗已启动"日志（否则用户无从判断保活是否真的在跑）'
    );
  } finally {
    client.stopKeepAliveWorker();
  }
});

testAsync('行为：fetchWithTimeout 对"连上但不回包"的服务端必须在超时内抛错且可诊断', async () => {
  const http = require('http');
  const { fetchWithTimeout } = require(path.join(ROOT, 'app', 'ydpc', 'soho_client.js'));

  // 本地故意不响应的服务端：模拟"TCP 连上了但网关不回包"
  const server = http.createServer(() => { /* 故意不响应 */ });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/never-responds`;

  const started = Date.now();
  let err = null;
  // 用 Promise.race 给断言本身加硬上限：若"主动超时"被移除，被断言对象会一直挂着，
  // 绝不能让整个测试网跟着挂住（否则变异验证会卡到 undici 默认的 300s）。
  const outcome = await Promise.race([
    fetchWithTimeout(url, { method: 'GET' }, 300).then(
      () => 'RESOLVED',
      (e) => { err = e; return 'REJECTED'; }
    ),
    new Promise((resolve) => setTimeout(() => resolve('HARD_TIMEOUT'), 5000))
  ]);
  const elapsed = Date.now() - started;

  try { if (server.closeAllConnections) server.closeAllConnections(); } catch (e) { /* 忽略 */ }
  try { server.close(); } catch (e) { /* 忽略 */ }

  assert.strictEqual(
    outcome, 'REJECTED',
    `5 秒内仍未抛错（实际 ${elapsed}ms）—— 说明主动超时没有生效，` +
    '保活循环会被这类"连上但不回包"的请求静默挂死'
  );
  assert.ok(elapsed < 3000, `必须在超时窗口内返回，实际耗时 ${elapsed}ms`);
  assert.strictEqual(err.code, 'SOHO_TIMEOUT', '超时错误必须带 SOHO_TIMEOUT code，便于与业务错误区分');
  assert.ok(
    /超时/.test(err.message) && /never-responds/.test(err.message),
    `超时错误必须可诊断（含超时值与 URL），实际: ${err.message}`
  );
});

// ============================================================================
// 组 14 · 移动公众（ecloud）侧车：凭据外置（方案 B） + 三平台保活不重叠
// ============================================================================
// 背景：2026-09-24 用户拍板四项 —— 协议常量走方案 B（外置）、L3 默认先关闭、
// 网络保持 bridge、P0 改名立即执行；并要求「三个平台的保活机制不要重叠，各自独立，
// 日志也独立」。
//
// 本组把其中**可机制化**的部分固化为断言（不靠人自觉）：
//   ① 协议凭据绝不许回流源码（Public 仓库红线 / 方案 B）；
//   ② 凭据缺失必须**报错**，不许静默降级 —— 静默降级＝"看似正常的失败"，
//      正是本项目历史最忌讳的失败模式；
//   ③ ecloud 保活不得复用移动爱家 / 天翼云的保活实现（用户明令：机制不重叠）；
//   ④ 侧车进程退出绝不许静默（对应方案书风险 R6）；
//   ⑤ 侧车 stdout 只承载 IPC 报文，日志必须走 stderr。
// 另含一条行为断言：真实拉起侧车跑通 IPC（CI 环境必须执行；本机无 Python 时响亮跳过）。
// ============================================================================
group('组 14 · 移动公众侧车：凭据外置 + 三平台保活不重叠');

let ecloudEngineCode = '';
try { ecloudEngineCode = read('app/ecloud/ecloud_engine.js'); } catch (e) { ecloudEngineCode = ''; }
let ecloudConfigPy = '';
try { ecloudConfigPy = read('app/ecloud_engine/config.py'); } catch (e) { ecloudConfigPy = ''; }
let ecloudSidecarPy = '';
try { ecloudSidecarPy = read('app/ecloud_engine/sidecar.py'); } catch (e) { ecloudSidecarPy = ''; }
let gitignoreCode = '';
try { gitignoreCode = read('.gitignore'); } catch (e) { gitignoreCode = ''; }

test('侧车桥接层必须存在且导出完整接口', () => {
  // 注意：本断言**不得**读 tests/ 下的文件 —— 变异验证的沙箱刻意不复制 tests/
  // （mutation_check.js 的 IGNORE_DIRS），读它会 ENOENT 崩溃，把整轮变异验证拖成假 PASS。
  // 「已登记进语法闸门」由 tests/syntax_check.js 的自检负责。
  assert.ok(ecloudEngineCode.length > 500, 'app/ecloud/ecloud_engine.js 缺失或过短');
  for (const sym of ['EcloudEngine', 'EngineState', 'resolvePython']) {
    assert.ok(
      new RegExp(`\\b${sym}\\b`).test(ecloudEngineCode),
      `ecloud_engine.js 必须提供 ${sym}`
    );
  }
  assert.ok(/module\.exports\s*=/.test(ecloudEngineCode), 'ecloud_engine.js 必须导出模块');
});

test('签名常量红线：config.py 本身不得出现字面值（值只许待在专用数据文件里）', () => {
  assert.ok(ecloudConfigPy, 'app/ecloud_engine/config.py 缺失');
  assert.ok(
    !/ACCESS_KEY\s*=\s*["'][0-9a-f]{32}["']/i.test(ecloudConfigPy),
    'ACCESS_KEY 字面值被写回 config.py —— 值只能来自环境变量 / 覆盖文件 / 内置常量文件'
  );
  assert.ok(
    !/SECRET_KEY\s*=\s*["'][0-9a-f]{32}["']/i.test(ecloudConfigPy),
    'SECRET_KEY 字面值被写回 config.py —— 值只能来自环境变量 / 覆盖文件 / 内置常量文件'
  );
  assert.ok(
    !/-----BEGIN [A-Z ]*KEY-----[\s\S]{0,200}?\nM[A-Za-z0-9+/]{40,}/.test(ecloudConfigPy),
    'RSA 密钥实体（PEM 主体）出现在 config.py —— 值只能来自专用数据文件'
  );
});

test('签名常量：内置公开值必须齐备、可被覆盖，且缺失即报错（不许静默降级）', () => {
  assert.ok(/def _load_credentials\(/.test(ecloudConfigPy), '缺少凭据加载器');
  assert.ok(/ECLOUD_ACCESS_KEY/.test(ecloudConfigPy), '必须支持环境变量注入凭据');
  assert.ok(/ECLOUD_CRED_FILE/.test(ecloudConfigPy), '必须支持 ECLOUD_CRED_FILE 指向的覆盖文件');
  assert.ok(/public_credentials\.json/.test(ecloudConfigPy), '必须回落到内置公开常量文件');
  assert.ok(/class CredentialMissing/.test(ecloudConfigPy), '必须定义 CredentialMissing');
  assert.ok(
    /raise CredentialMissing\(/.test(ecloudConfigPy),
    '所有来源都取不到时必须抛错 —— 静默降级会让整条保活链在"看似正常"下失败'
  );

  // 内置公开常量文件：必须存在、可解析、四字段齐全（开箱即用的前提）
  const bundledPath = path.join(ROOT, 'app/ecloud_engine/public_credentials.json');
  assert.ok(fs.existsSync(bundledPath), 'app/ecloud_engine/public_credentials.json 缺失 —— 镜像将无法开箱即用');
  const bundled = JSON.parse(fs.readFileSync(bundledPath, 'utf8'));
  for (const k of ['accessKey', 'secretKey', 'rsaPublicPem', 'rsaPrivatePem']) {
    assert.ok(bundled[k] && String(bundled[k]).trim(), `内置公开常量缺字段 ${k}`);
  }
  // 该文件必须随仓库/镜像分发：任何忽略规则都不得把它挡掉
  assert.ok(
    !/public_credentials/.test(gitignoreCode),
    'public_credentials.json 被 .gitignore 命中 —— 内置常量会随仓库一起丢失'
  );
  assert.ok(
    !/public_credentials/.test(read('.dockerignore')),
    'public_credentials.json 被 .dockerignore 命中 —— 镜像会缺内置常量'
  );
});

test('Public 红线：凭据文件与 Python 缓存必须被 .gitignore', () => {
  assert.ok(/app\/ecloud_engine\/credentials\.json/.test(gitignoreCode), 'credentials.json 未加入 .gitignore');
  assert.ok(/__pycache__/.test(gitignoreCode), '__pycache__ 未加入 .gitignore');
});

test('三平台保活不重叠：ecloud 桥接层不得复用 ydpc / 天翼云保活实现', () => {
  assert.ok(ecloudEngineCode, 'ecloud 桥接层缺失');
  assert.ok(
    !/require\([^)]*ydpc[^)]*\)/.test(ecloudEngineCode),
    'ecloud 保活不得复用移动爱家的 ydpc 实现（用户明令：三平台机制不重叠）'
  );
  assert.ok(
    !/require\([^)]*(ctyun_encryption|soho_client|cag_boot|zte_cag_raw|zte_cag_tls|mqtt_client)[^)]*\)/.test(ecloudEngineCode),
    'ecloud 保活不得复用天翼云 / 移动爱家的保活实现'
  );
  assert.ok(
    !/require\([^)]*server\.js[^)]*\)/.test(ecloudEngineCode),
    'ecloud 桥接层不得反向依赖 server.js（避免宿主与侧车互相缠绕）'
  );
});

test('ecloud 日志必须带 platform 标签（与另两平台日志流分开）', () => {
  assert.ok(
    /platform:\s*'ecloud'/.test(ecloudEngineCode),
    "ecloud 侧车日志必须标记 platform: 'ecloud'，否则会与天翼云/移动爱家日志混流"
  );
});

test('侧车 stdout 只承载 IPC：日志必须走 stderr，不得 print 到 stdout', () => {
  assert.ok(ecloudSidecarPy, 'app/ecloud_engine/sidecar.py 缺失');
  assert.ok(/stream=sys\.stderr/.test(ecloudSidecarPy), '日志必须输出到 stderr，否则污染 JSON-Lines IPC');
  assert.ok(
    !/(?<![\w.])print\(/.test(ecloudSidecarPy),
    'sidecar 不得直接 print() 到 stdout —— 只许通过 _emit() 写 IPC 报文'
  );
});

test('侧车退出绝不静默（方案书 R6）：在途请求必须失败并留"引擎离线"证据', () => {
  assert.ok(/platform: 'ecloud', msg: `协议引擎已离线/.test(ecloudEngineCode.replace(/\n\s*/g, ' ')) ||
           /协议引擎已离线/.test(ecloudEngineCode), '侧车退出必须留下"引擎离线"日志');
  assert.ok(/_failAllPending\(/.test(ecloudEngineCode), '退出/崩溃时在途请求必须立刻失败，不得挂起或假装成功');
  assert.ok(/isOffline\(\)/.test(ecloudEngineCode), '必须对外暴露"引擎离线"状态，供 UI 如实显示');
});

testAsync('侧车可被真实拉起并跑通 IPC（无凭据时报"未就绪"而非崩溃）', async () => {
  const { spawnSync } = require('child_process');
  const { EcloudEngine } = require(path.join(ROOT, 'app/ecloud/ecloud_engine.js'));

  const candidates = [process.env.ECLOUD_PYTHON, 'python3', 'python'].filter(Boolean);
  let py = null;
  for (const c of candidates) {
    const r = spawnSync(c, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
    if (r.status === 0) { py = c; break; }
  }
  if (!py) {
    // 本机无 Python 时跳过（但必须响亮说明）；CI 环境装有 Python，必须真正执行本断言。
    console.log('        (跳过：本机无可用 Python —— 侧车行为断言未执行，CI 必须执行)');
    return;
  }

  const logs = [];
  const eng = new EcloudEngine({
    pythonPath: py,
    onLog: (e) => logs.push(e),
    onStderr: () => {},
    requestTimeoutMs: 20000,
  });
  try {
    const h = await eng.start();
    assert.ok(h && h.engine === 'ecloud', 'health 必须返回 engine=ecloud');
    assert.ok(Number.isInteger(h.protocolVersion) && h.protocolVersion >= 2,
      `IPC 协议版本必须 >= 2（v2 起新增 session.restore / session.relogin 生命周期 op，实际 ${h.protocolVersion}）`);
    assert.ok(eng.isReady(), 'start() 返回后引擎必须处于 ready');

    // 未知 op 必须得到结构化失败，且不能让侧车退出
    let gotStructuredError = false;
    try {
      await eng.request('no.such.op');
    } catch (e) {
      gotStructuredError = /未知 op/.test(e.message);
    }
    assert.ok(gotStructuredError, '未知 op 必须返回结构化错误');
    assert.ok(eng.isReady(), '单个请求失败绝不能让侧车退出（否则一个坏请求就会停掉整平台保活）');

    // 无凭据时：必须明确报告原因，绝不静默
    if (h.credentials !== 'loaded') {
      const reason = `${h.credentialError || ''} ${h.importError || ''}`;
      assert.ok(
        /CredentialMissing|凭据缺失/.test(reason),
        `凭据未就绪时未给出明确原因（实际: ${reason.trim() || '(空)'}）`
      );
      assert.ok(
        logs.some((l) => /凭据未就绪|内核导入失败/.test(l.msg || '')),
        '凭据问题必须上报为日志事件，不得静默'
      );
    }
  } finally {
    await eng.stop();
  }
  assert.ok(eng.isOffline(), 'stop() 之后必须进入离线态');
  assert.ok(
    /协议引擎离线/.test((await eng.health().then(() => 'x').catch((e) => e.message))),
    '离线后请求必须被拒绝，而不是挂起'
  );
});

testAsync('签约常量内置：覆盖文件缺失时，侧车必须靠内置公开常量正常加载（开箱即用）', async () => {
  const { spawnSync } = require('child_process');
  const { EcloudEngine } = require(path.join(ROOT, 'app/ecloud/ecloud_engine.js'));

  const candidates = [process.env.ECLOUD_PYTHON, 'python3', 'python'].filter(Boolean);
  let py = null;
  for (const c of candidates) {
    const r = spawnSync(c, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
    if (r.status === 0) { py = c; break; }
  }
  if (!py) {
    console.log('        (跳过：本机无可用 Python —— 该行为断言未执行，CI 必须执行)');
    return;
  }

  // 场景复现：全新部署、用户没放任何覆盖文件（ECLOUD_CRED_FILE 指向不存在的路径）
  const missingPath = path.join(ROOT, 'data', 'no_such_credentials.json');
  const eng = new EcloudEngine({
    pythonPath: py,
    env: { ECLOUD_CRED_FILE: missingPath },
    onLog: () => {},
    onStderr: () => {},
    requestTimeoutMs: 20000,
  });
  try {
    const h = await eng.start();
    assert.strictEqual(
      h.credentials, 'loaded',
      `覆盖文件缺失时必须回落到内置公开常量（public_credentials.json）并加载成功，` +
        `实际 credentials=${h.credentials}，原因: ${(h.credentialError || h.importError || '(空)').slice(0, 200)}` +
        `（本机如提示缺 Python 包，请 pip install -r app/ecloud_engine/requirements.txt）`
    );
  } finally {
    await eng.stop();
  }
});

test('行为：环境变量必须是最优先来源（内置常量不得反过来覆盖用户的显式注入）', () => {
  const { spawnSync } = require('child_process');
  const ENGINE_DIR = path.join(ROOT, 'app/ecloud_engine');
  const candidates = [process.env.ECLOUD_PYTHON, 'python3', 'python'].filter(Boolean);
  let py = null;
  for (const c of candidates) {
    const r = spawnSync(c, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
    if (r.status === 0) { py = c; break; }
  }
  if (!py) {
    console.log('        (跳过：本机无可用 Python —— 该行为断言未执行，CI 必须执行)');
    return;
  }

  // 用哨兵值验证优先级：ECLOUD_CRED_FILE 指向不存在的路径 + 环境变量给出哨兵
  const sentinelAk = 'SENTINEL_ACCESS_KEY_000000000000';
  const sentinelSk = 'SENTINEL_SECRET_KEY_000000000000';
  const r = spawnSync(
    py,
    ['-c', 'import config, json; print(json.dumps({"ak": config.ACCESS_KEY, "sk": config.SECRET_KEY}))'],
    {
      cwd: ENGINE_DIR,
      encoding: 'utf8',
      env: {
        ...process.env,
        ECLOUD_CRED_FILE: path.join(ROOT, 'data', 'no_such_credentials.json'),
        ECLOUD_ACCESS_KEY: sentinelAk,
        ECLOUD_SECRET_KEY: sentinelSk,
      },
    }
  );
  assert.strictEqual(r.status, 0, `哨兵进程必须成功（stderr: ${(r.stderr || '').slice(0, 200)}）`);
  const got = JSON.parse((r.stdout || '').trim().split('\n').pop());
  assert.strictEqual(got.ak, sentinelAk, '环境变量 ECLOUD_ACCESS_KEY 必须覆盖内置常量');
  assert.strictEqual(got.sk, sentinelSk, '环境变量 ECLOUD_SECRET_KEY 必须覆盖内置常量');
});

// ============================================================================
// 组 15 · 移动公众（ecloud）接入主程序：三平台隔离 + 独立日志 + 分层开关
// ----------------------------------------------------------------------------
// 对应 2026-09-24 用户四条硬约束里"可机制化"的部分：
//   ① 移动爱家 / 移动公众 / 天翼云 的保活代码机制**不要重叠**，日志也各自独立；
//   ④ 保活机制必须**完整**融合（不允许只留一个空壳接口）；
//   ③ 登录 UI 区分（结构侧由组 16 守前端）。
//
// 本组比组 14 更进一步：不再只做"源码里有没有这句话"的静态断言，而是**真实 require
// server.js 并调用权威入口**（resolveTaskEnabled / inferLogPlatform /
// buildEcloudDefaultFeatures），因为"长得像但语义错了"只有行为断言才拦得住。
// ============================================================================
group('组 15 · 移动公众接入主程序：三平台隔离 + 独立日志 + 分层开关');

let _pureHelpers = null;
function helpers() {
  // 刻意**不 require server.js**：变异沙箱按设计不复制 node_modules（也刻意不含 tests/），
  // require 会因缺 `ws` 直接崩在加载期 —— 那就变成"脚本崩溃"而不是"断言变红"，
  // 违背变异验证的判据（只认断言失败）。这里沿用组 6 的做法：抽源码 + 真实执行。
  if (_pureHelpers) return _pureHelpers;
  const mSwitch = server.match(/const TASK_CN_NAME[\s\S]*?\n\}\n/);
  assert.ok(mSwitch, '无法从 server.js 抽取开关权威表与 resolveTaskEnabled');
  assert.ok(/function\s+resolveTaskEnabled/.test(mSwitch[0]), '抽取块不含 resolveTaskEnabled');
  const mFeat = server.match(/function buildEcloudDefaultFeatures\(\)[\s\S]*?\n\}\n/);
  assert.ok(mFeat, '无法从 server.js 抽取 buildEcloudDefaultFeatures');
  const mInf = server.match(/function inferLogPlatform[\s\S]*?\n\}\n/);
  assert.ok(mInf, '无法从 server.js 抽取 inferLogPlatform');
  // memberGate 以参数注入：抽取环境不定义会员模块，生产环境由 server.js 顶层函数提供。
  // eslint-disable-next-line no-new-func
  _pureHelpers = new Function(
    'memberGate',
    `${mSwitch[0]}\n${mFeat[0]}\n${mInf[0]}\nconst ECLOUD_LOG_SOURCE = 'ECLOUD';\n` +
    'return { resolveTaskEnabled, TASK_FEATURE_KEY, TASK_CN_NAME, ECLOUD_KEEPALIVE_TASKS, buildEcloudDefaultFeatures, inferLogPlatform };'
  )(() => ({ allowed: true, reason: '' }));
  return _pureHelpers;
}

test('三平台日志必须严格分流：ECLOUD / SOHO·CAG / 天翼云 三流互不串台', () => {
  const { inferLogPlatform } = helpers();
  assert.strictEqual(inferLogPlatform('ECLOUD', 'ecloud'), 'ecloud', 'ECLOUD 必须归入 ecloud 流');
  assert.strictEqual(inferLogPlatform('SOHO', 'ydpc'), 'ydpc', 'SOHO 必须归入移动爱家流');
  assert.strictEqual(inferLogPlatform('CAG', 'ydpc'), 'ydpc');
  assert.strictEqual(inferLogPlatform('CSAP', 'ydpc'), 'ydpc');
  assert.strictEqual(inferLogPlatform('KeepAlive', 'ctyun'), 'ctyun', '天翼云保活必须归入 ctyun 流');
  assert.strictEqual(inferLogPlatform('Sign', 'ctyun'), 'ctyun');
  // 三流两两不同 —— 这才叫"日志各自独立"
  const a = inferLogPlatform('ECLOUD');
  const b = inferLogPlatform('SOHO');
  const c = inferLogPlatform('KeepAlive');
  assert.strictEqual(new Set([a, b, c]).size, 3, `三平台日志流必须互不相同，实际 ${a}/${b}/${c}`);
});

test('L1/L2 默认开启（【2026-09-26 用户拍板】L3 占位层已整层删除，不再有第三层）', () => {
  const f = helpers().buildEcloudDefaultFeatures();
  assert.strictEqual(f.ecloudL1AccountKeep, true, 'L1 账号态保活默认开启');
  assert.strictEqual(f.ecloudL2DesktopReg, true, 'L2 桌面登记保活默认开启');
  assert.strictEqual(f.keepAlive, true, '账号级保活总开关默认开启');
  assert.strictEqual(
    'ecloudL3SpiceHeart' in f, false,
    'L3 字段必须从默认值里消失 —— 未实现的占位层不得再以任何形式暴露'
  );
});

test('行为：分层开关判定必须走权威入口，且语义正确（含"保活类不得被 taskEnabled 污染"）', () => {
  const { resolveTaskEnabled, buildEcloudDefaultFeatures } = helpers();
  const acc = { id: 'ec_t', platform: 'ecloud', enabled: true, features: buildEcloudDefaultFeatures() };

  assert.strictEqual(resolveTaskEnabled(acc, null, 'ecloudL1AccountKeep').enabled, true);
  assert.strictEqual(resolveTaskEnabled(acc, null, 'ecloudL2DesktopReg').enabled, true);
  // 【2026-09-26 用户拍板】L3 占位层已删除 —— 权威入口的三张表（中文名 / 字段映射 / 保活集合）
  // 里都必须彻底消失（对未知任务类型的通用放行是既有行为，不在此特判）。
  assert.ok(
    !/ecloudL3SpiceHeart/.test(stripLineComments(read('server.js'))),
    'L3 已删除 —— server.js 不得再出现任何 ecloudL3SpiceHeart 痕迹'
  );

  // 单机独立保活关闭 → 三层保活都应被拦下
  assert.strictEqual(
    resolveTaskEnabled(acc, { keepaliveEnabled: false }, 'ecloudL2DesktopReg').enabled, false,
    '单机【独立保活】关闭后 L2 必须停止'
  );
  // 账号级关 L1 → 拦下且给出可读原因
  const acc2 = { ...acc, features: { ...acc.features, ecloudL1AccountKeep: false } };
  const r2 = resolveTaskEnabled(acc2, null, 'ecloudL1AccountKeep');
  assert.strictEqual(r2.enabled, false);
  assert.ok(/L1 账号态保活/.test(r2.reason), `关闭原因必须点名是哪一层，实际: ${r2.reason}`);

  // 🔴 三层属【保活类】：单机 taskEnabled 与它无关。混用会让"关掉任务开关"误停保活。
  assert.strictEqual(
    resolveTaskEnabled(acc, { taskEnabled: false }, 'ecloudL2DesktopReg').enabled, true,
    'ecloud 三层是保活类：单机 taskEnabled 不得影响它'
  );
  // 账号停用 → 一律不等
  assert.strictEqual(resolveTaskEnabled({ ...acc, enabled: false }, null, 'ecloudL2DesktopReg').enabled, false);
});

test('三平台保活实现不得互相 require（机制不重叠的结构保证）', () => {
  const ecloud = stripLineComments(read('app/ecloud/ecloud_client.js'));
  assert.ok(
    !/require\([^)]*(ydpc_client|soho_client|cag_client|cag_boot|zte_cag_raw|zte_cag_tls|mqtt_client|ctyun_encryption)[^)]*\)/.test(ecloud),
    '移动公众客户端不得复用移动爱家 / 天翼云的保活实现'
  );
  assert.ok(
    !/require\([^)]*server\.js[^)]*\)/.test(ecloud),
    '移动公众客户端不得反向依赖 server.js（避免宿主与平台实现互相缠绕）'
  );
  const ydpc = stripLineComments(read('app/ydpc/ydpc_client.js'));
  assert.ok(
    !/require\([^)]*ecloud[^)]*\)/.test(ydpc),
    '移动爱家客户端不得反向复用移动公众的保活实现'
  );
});

test('三态红线：ecloud 客户端必须原样保留 ok=null，且该分支内绝不请求重登（防短信轰炸）', () => {
  const ecloud = read('app/ecloud/ecloud_client.js');
  assert.ok(/ok === null/.test(ecloud), '必须显式处理 ok===null（全端点失败但非 token 错误）');
  assert.ok(
    /ok === null/.test(ecloud) && /不重登|绝不重登|不得重登/.test(ecloud),
    '必须在源码里留下"ok=null 不重登"的依据（这是短信轰炸事故的直接教训）'
  );
  // 把 ok===null 分支切出来（到 L2 方法注释为止），断言里面没有重登动作
  const afterNull = ecloud.split('ok === null')[1] || '';
  const nullBranch = afterNull.split('/** L2')[0] || '';
  assert.ok(/relogged: false/.test(nullBranch), 'ok=null 分支必须明确回报"未重登": ' + nullBranch.slice(0, 200));
  assert.ok(
    !/session\.relogin/.test(nullBranch),
    'ok=null 分支内不得请求重登 —— 每轮全失败就重登会造成高频密码登录 → 短信轰炸'
  );
  // 重登的两条必要前提：只在 ok===false 分支、且侧车侧有冷却期
  const sidecar = read('app/ecloud_engine/sidecar.py');
  assert.ok(/RELOGIN_COOLDOWN_SEC/.test(sidecar), '重登必须带冷却期');
  assert.ok(/skipped": "cooldown"|skipped.*cooldown/.test(sidecar), '冷却期拦截必须显式回报，不得静默跳过');
});

test('保活机制必须"完整融合"：L1/L2 必须真的调用探针实现，不得是空壳接口', () => {
  const sidecar = read('app/ecloud_engine/sidecar.py');
  for (const op of ['health', 'login.begin', 'login.sms', 'session.restore', 'session.relogin',
                    'desktop.list', 'desktop.power', 'keepalive.l1', 'keepalive.l2', 'logout']) {    assert.ok(
      new RegExp(`"${op.replace(/\./g, '\\.')}"\\s*:`).test(sidecar),
      `侧车必须注册 op ${op}（保活机制完整融合的前提）`
    );
  }
  assert.ok(
    /keepalive_mod\.keepalive_probe\(/.test(sidecar),
    'L1 必须真正调用 keepalive_probe（三态判定），不得自己写一个假探针'
  );
  assert.ok(
    /DesktopSession\(/.test(sidecar) && /keepalive_once\(/.test(sidecar),
    'L2 必须真正调用 desktopUptime（desktop_once），不得空壳'
  );
  // Node 侧同样必须真的把请求送到侧车
  const ecloud = read('app/ecloud/ecloud_client.js');
  assert.ok(/engine\.keepaliveL1\(/.test(ecloud) && /engine\.keepaliveL2\(/.test(ecloud),
    'Node 客户端必须真正下发 L1/L2 请求，不得只保留方法名');
});

test('静态：L2 静默会话信号（updateSessionStatus + pushConnectEventData）—— 默认执行 / 无 UI / 无日志', () => {
  // 【2026-09-27 用户要求】把两个会话侧信号融入大众版 L2：「自动默认就执行，UI不显示，日志不显示」。
  // 真机探针已确认两者被服务端接受（响应 "ok"）；machineConnect 需要真实会话 ticket
  //（仅真实连接握手产生，抓包才能拿到）——故用无票的 updateSessionStatus 承载同一语义。
  const ds = stripLineComments(read('app/ecloud_engine/desktop_session.py'));
  const sidecarDs = stripLineComments(read('app/ecloud_engine/sidecar.py'));
  // ① 两个静默信号存在，且被 keepalive_once 无条件附带调用
  assert.ok(/def renew_session_status\(/.test(ds) && /def report_connect_event\(/.test(ds),
    '两个静默会话信号方法必须存在');
  assert.ok(/UPDATE_SESSION_STATUS/.test(ds) && /PUSH_CONNECT_EVENT/.test(ds),
    '必须真正调用 updateSessionStatus 与 pushConnectEventData（不得只留方法名）');
  assert.ok(
    /for signal in \(self\.renew_session_status, self\.report_connect_event\):/.test(ds),
    'keepalive_once 必须默认附带两个信号（用户要求"自动默认就执行"）'
  );
  // ② 静默纪律：两个方法体内不得出现日志调用（用户要求"日志不显示"）
  for (const fn of ['renew_session_status', 'report_connect_event']) {
    const start = ds.indexOf(`def ${fn}(`);
    const end = ds.indexOf('\n    def ', start + 1);
    const body = ds.slice(start, end > start ? end : start + 1600);
    assert.ok(start > -1, `未找到 ${fn}（结构已变，请同步本断言）`);
    assert.ok(!/log\./.test(body), `${fn} 内不得写日志（两个信号全程静默）`);
  }
  // ③ 失败纪律：每个信号独立 try/except，绝不外抛、绝不影响 keepalive_once 返回值
  assert.ok(
    /for signal in \(self\.renew_session_status, self\.report_connect_event\):[\s\S]{0,120}except Exception:[\s\S]{0,40}pass/.test(ds),
    '信号失败必须被吞掉（绝不影响 report_uptime 的判定结果）'
  );
  // ④ loginUid 跨轮稳定（sidecar 按账号会话持久化）
  assert.ok(
    /s\["loginUid"\] = str\(uuid\.uuid4\(\)\)/.test(sidecarDs),
    'sidecar 必须持久化 loginUid（跨轮稳定，服务端据此识别同一登录会话）'
  );
  // ⑤ UI 零暴露：L2 的 IPC 返回契约保持不变（ok/uptime/error/tokenExpired），
  //    侧车不得把这两个信号的方法名/结果带进响应（用户要求"UI不显示"）
  const l2Start = sidecarDs.indexOf('def op_keepalive_l2');
  const l2End = sidecarDs.indexOf('\ndef ', l2Start + 1);
  const l2Body = sidecarDs.slice(l2Start, l2End > l2Start ? l2End : l2Start + 1800);
  assert.ok(l2Start > -1 && /"ok": bool\(alive\)/.test(l2Body), '未找到 L2 op（结构已变，请同步本断言）');
  assert.ok(
    !/renew_session_status|report_connect_event/.test(l2Body),
    '侧车不得把静默信号暴露给 UI/IPC（用户要求"UI不显示"）'
  );
});

test('静态：accessToken 主动续期（平台 TTL≈30 分钟，提前 25 分钟静默刷新，401 不再出现）', () => {
  // 【2026-09-27 用户报障核查】真机统计 111 次 401 中 92 次间隔精确 30.5 分钟（均值 32.7），
  // 规律自 09-24 起就存在 ⇒ 平台 accessToken 有效期约 30 分钟，旧实现为"401 后才被动重登"。
  // 现改为提前续期：密码登录频率不变（仍约 30 分钟一次），但 401 与告警从此消失。
  const ecloud = stripLineComments(read('app/ecloud/ecloud_client.js'));
  const sidecarDs = stripLineComments(read('app/ecloud_engine/sidecar.py'));
  // ① 周期必须提前于 ~30 分钟 TTL（晚于过期则形同虚设）
  assert.ok(/25 \* 60 \* 1000/.test(ecloud), '续期周期必须是 25 分钟（提前于 ~30 分钟的平台 TTL）');
  // ② 主动续期判定与调用都必须存在
  assert.ok(
    /Date\.now\(\) - this\._lastTokenRefreshAt >= ECLOUD_TOKEN_REFRESH_MS/.test(ecloud),
    'runCycle 必须按 ECLOUD_TOKEN_REFRESH_MS 判定是否到点续期'
  );
  assert.ok(/凭证已按周期静默续期/.test(ecloud), '续期成功必须有一条语义准确的日志（"静默续期"而非"重登"）');
  // ③ 失败必须回落（绝不阻断巡检）
  assert.ok(/凭证周期续期失败（将回落为 401 触发重登）/.test(ecloud), '续期失败必须回落为 401 触发重登路径');
  // ④ 冷却期必须被尊重（防短信轰炸）
  assert.ok(/rr && rr\.skipped === 'cooldown'/.test(ecloud), '续期必须尊重侧车重登冷却期（20 分钟）');
  // ⑤ 恢复/登录/L1 重登/L2 重登成功后都必须推进时间戳，否则会在刚刷新后又触发续期
  const stamps = (ecloud.match(/_lastTokenRefreshAt = Date\.now\(\)/g) || []).length;
  assert.ok(stamps >= 4, `恢复/登录/L1 重登/L2 重登成功都必须推进时间戳（实际 ${stamps} 处）`);
  // ⑥ 主动续期走 quiet：抑制侧车的"重登成功"文案（没有 401 却出现"重登"会误导排查）
  assert.ok(/quiet: true/.test(ecloud), '主动续期必须带 quiet:true');
  assert.ok(
    /if not params\.get\("quiet"\):/.test(sidecarDs) && /重登成功，token 已刷新/.test(sidecarDs),
    '侧车必须支持 quiet 参数（quiet 时抑制"重登成功"日志；被动路径文案不变）'
  );
});

test('静态：移动公众开机能力接线（sidecar op → 引擎 → 客户端 → API → UI，受理≠生效的诚实口径）', () => {
  // 【2026-09-28】开机能力正式接入：平台官方 operate 通道（available=开机，asar 客户端同款语义）。
  // 此前服务端对该平台返回 501「暂不支持电源控制」——那正是页面"不具备开机能力"的来源，必须消失。
  const sidecarDs = stripLineComments(read('app/ecloud_engine/sidecar.py'));
  const engineJs = stripLineComments(read('app/ecloud/ecloud_engine.js'));
  const ecloudJs = stripLineComments(read('app/ecloud/ecloud_client.js'));
  const serverJs = stripLineComments(read('server.js'));
  // ① sidecar：op 函数 + 注册 + operate 白名单
  assert.ok(/def op_desktop_power\(/.test(sidecarDs), '侧车必须实现 op_desktop_power');
  assert.ok(/"desktop\.power": op_desktop_power,/.test(sidecarDs), 'op 必须注册进 dispatch 表');
  assert.ok(
    /_POWER_OPERATE_CN = \{"available": "开机", "shutdown": "关机", "restart": "重启"\}/.test(sidecarDs),
    'operate 必须收敛到白名单（available=开机；后端不认识 startup/powerOn）'
  );
  // ② 引擎桥接
  assert.ok(/desktopPower\(sessionId, p\)/.test(engineJs), '引擎桥接必须有 desktopPower');
  // ③ 客户端：走平台通道 + 诚实措辞（受理≠生效）+ 记录动作
  assert.ok(/async powerDesktop\(instanceId, operate = 'available'\)/.test(ecloudJs), '客户端必须有 powerDesktop');
  assert.ok(/平台已受理/.test(ecloudJs) && /受理 ≠ 已开机/.test(ecloudJs), '客户端必须写明"受理≠已开机"');
  assert.ok(/this\.engine\.desktopPower\(/.test(ecloudJs), '客户端必须真正调用引擎桥接');
  // ④ 服务端：501 旧拒绝必须消失，动作映射存在
  assert.ok(!/暂不支持电源控制/.test(serverJs), '旧的 501「暂不支持电源控制」必须删除（能力已接入）');
  assert.ok(
    /poweron: 'available', boot: 'available'/.test(serverJs) && /client\.powerDesktop\(targetInstance, operate\)/.test(serverJs),
    '服务端必须把 poweron 映射为 operate=available 并调用客户端'
  );
  // ⑤ UI：名下云主机列表的「🖥️ 开机」按钮必须真实可点并接线；状态徽章必须用合成判定
  assert.ok(/async function bootEcloudDesktop\(/.test(appJs), '前端必须有 bootEcloudDesktop');
  assert.ok(
    /id="pill-boot-\$\{acc\.id\}-\$\{escapeHtml\(iid\)\}"[\s\S]{0,400}bootEcloudDesktop\('\$\{acc\.id\}'/.test(appJs),
    '「名下云主机」列表必须有真实可点的开机按钮（不再有"开机: 暂不支持"占位）'
  );
  assert.ok(
    !/开机: 暂不支持/.test(appJs),
    '禁用占位「开机: 暂不支持」必须删除（能力已接入，占位是过时且误导的）'
  );
  assert.ok(
    /\(view && view\.powerOnHint\) \?/.test(appJs),
    '开机按钮 title 必须透出平台自己的开机提示（powerOnHint），而不是笼统文案'
  );
  assert.ok(/\/power\/poweron/.test(appJs), 'bootEcloudDesktop 必须走既有 power 端点（服务端按平台分流）');
  // ⑥ 开关机判定必须是合成口径（view.powerState/powerEvidence），不得退回单一平台信号
  assert.ok(
    /const powerState = String\(\(view && view\.powerState\) \|\| d\.powerState \|\| ''\)\.toLowerCase\(\)/.test(appJs),
    '状态徽章必须使用合成判定 powerState（探测 > 操作表 > 平台状态）'
  );
  assert.ok(/view\.powerEvidence/.test(appJs), '徽章 title 必须如实标注判定依据（powerEvidence）');
});

// ============================================================================
// 组 33 · 「30 天内免登录」会话语义（2026-09-28 用户要求）
// ----------------------------------------------------------------------------
// 现状缺陷：会话表是纯内存 Map，容器一重启全部丢失 —— 用户勾了"30 天免登录"也白搭。
// 语义契约（用户原话）：「勾选后登录不管容器重启还是关闭页面什么原因，只有点退出才要重新登录。」
//   勾选 ⇒ 服务端会话说盘（30 天）+ 浏览器 localStorage
//   未勾选 ⇒ 仅内存会话 + 浏览器 sessionStorage（关闭浏览器即失效）
//   登出 ⇒ **显式吊销服务端会话**（含磁盘记录），否则重启后旧 token 复活 = "退不掉"
// ============================================================================
test('行为：30 天免登录 —— 勾选会话说盘且重启可恢复；未勾选绝不落盘；登出即吊销且重启不复活', () => {
  const { AuthManager, hashPassword } = require(path.join(ROOT, 'app/auth_manager.js'));
  const admin = { id: 'u_admin', username: 'admin', passwordHash: hashPassword('admin123'), role: 'admin', maxQuota: 999 };
  let storeData = null;
  const mkStore = () => ({ load: () => storeData, save: (o) => { storeData = o; } });
  const mkCfg = () => ({
    config: { users: [JSON.parse(JSON.stringify(admin))], settings: {}, accounts: [] },
    saveConfig: () => {},
  });

  const a1 = new AuthManager({ ...mkCfg(), sessionStore: mkStore() });
  const r1 = a1.login('admin', 'admin123', true);
  assert.ok(r1.success, '登录必须成功');
  assert.ok(storeData && storeData[r1.token], '勾选免登录 ⇒ 会话必须落盘');
  const r2 = a1.login('admin', 'admin123', false);
  assert.ok(!(storeData && storeData[r2.token]), '未勾选 ⇒ 绝不能落盘（公共电脑不得被持久化）');

  // 模拟"容器重启"：同一块磁盘、全新实例
  const a2 = new AuthManager({ ...mkCfg(), sessionStore: mkStore() });
  assert.ok(a2.verifySession(r1.token), '重启后免登录会话必须仍然有效（这就是"勾选后只有退出才失效"）');
  assert.strictEqual(a2.verifySession(r2.token), null, '未勾选会话重启后必须失效（内存会话不持久）');

  // 登出吊销 ⇒ 重启也不得复活
  a2.destroySession(r1.token);
  const a3 = new AuthManager({ ...mkCfg(), sessionStore: mkStore() });
  assert.strictEqual(a3.verifySession(r1.token), null, '登出后即使重启，旧 token 也绝不允许复活');

  // 过期会话不得恢复（30 天窗口到期）—— 必须查"恢复时就未进会话表"，
  // 只查 verifySession 是测不出的（过期项即使被载入也会在 verify 处被拒，等于放行该变异）
  storeData = { deadbeef: { userId: 'u_admin', username: 'admin', expiresAt: Date.now() - 1000 } };
  const a4 = new AuthManager({ ...mkCfg(), sessionStore: mkStore() });
  assert.ok(!a4.sessions.has('deadbeef'), '过期会话不得被恢复进会话表');
  assert.strictEqual(a4.verifySession('deadbeef'), null, '过期会话不得可验证');
});

test('静态：免登录全链路接线（服务端 sessionStore/remember/logout + 前端勾选与双存储分流）', () => {
  const serverJs = read('server.js');
  // 【2026-11-14】登录/注册迁移至独立页 /login（login.html + login.js），
  // 前端勾选与双存储分流断言随之指向新页面文件。
  const appJs2 = read('app/static/login.js');
  const html = read('app/static/login.html');
  const authJs = read('app/auth_manager.js');
  // ① 服务端：注入存储 + 登录透传 remember + 登出路由吊销
  assert.ok(/sessionStore: authSessionStore/.test(serverJs), 'AuthManager 必须注入磁盘会话存储');
  assert.ok(/authSessionStore = \{/.test(serverJs) && /auth_sessions\.json/.test(serverJs), '存储必须落在 data/auth_sessions.json');
  assert.ok(
    /authManager\.login\(body\.username, body\.password, remember\)/.test(serverJs),
    '登录端点必须把 remember 透传给 AuthManager'
  );
  assert.ok(
    /pathname === '\/api\/auth\/logout'/.test(serverJs) && /authManager\.destroySession\(session\.token\)/.test(serverJs),
    '必须有登出端点并显式吊销服务端会话（否则重启后"退不掉"）'
  );
  // ② AuthManager：恢复/落盘/销毁 三件套 + 只落 remember 会话
  assert.ok(/restoreSessions\(\) \{/.test(authJs) && /this\.restoreSessions\(\);/.test(authJs), '构造时必须恢复磁盘会话');
  assert.ok(/if \(!s\.remember\) continue;/.test(authJs), '只有 remember 会话允许落盘');
  assert.ok(/destroySession\(token\) \{/.test(authJs), '必须有 destroySession');
  // ③ 前端：勾选框 + remember 透传 + 双存储分流 + 登出清双存储并吊销
  assert.ok(/id="remember"/.test(html) && /30 天内免登录/.test(html), '登录页必须有"30 天内免登录"勾选项');
  // 【2026-11-14】注册增加图形验证码后提交体变为多行对象（remember 字段保留不变），
  // 原字面量断言 JSON.stringify({ username, password, remember }) 同步放宽为字段序列断言。
  assert.ok(/JSON\.stringify\(\{\s*username,\s*password,\s*remember,/.test(appJs2), '提交必须带上 remember');
  assert.ok(
    /localStorage\.setItem\("ctyun_auth_token", data\.token\);\n\s*sessionStorage\.removeItem\("ctyun_auth_token"\);/.test(appJs2),
    '勾选 ⇒ localStorage 并清掉 sessionStorage'
  );
  assert.ok(
    /sessionStorage\.setItem\("ctyun_auth_token", data\.token\);\n\s*localStorage\.removeItem\("ctyun_auth_token"\);/.test(appJs2),
    '未勾选 ⇒ sessionStorage 并清掉 localStorage'
  );
  // 登出逻辑仍在主控制台 app.js（登录页只负责进入，不负责退出）。
  const mainAppJs = read('app/static/app.js');
  assert.ok(
    /fetch\("\/api\/auth\/logout"/.test(mainAppJs) && /sessionStorage\.removeItem\("ctyun_auth_token"\)/.test(mainAppJs),
    '登出必须吊销服务端会话并清空两个存储'
  );
});

// ============================================================================
// 组 34 · 移动公众「🛡️ 自动开机守护」（2026-09-28 用户要求）
// ----------------------------------------------------------------------------
// 用户原话：「如果实在做不到避免强制关机的，要做到自动开机」。
// 背景：平台存在约 48 小时强制关机策略（真机实证两次），HTTP 层保活无法阻止 —— 拦不住就自动恢复。
// 设计沿用移动爱家：账号级 features.autoBoot + 单机 autoBootEnabled 双开关 + 同机 10 分钟冷却
//   + 合成判定门禁（_effectivePowerState 只对"确定关机"下发，绝不向运行中的机器盲开）。
// ============================================================================
test('行为：开关机合成判定 _effectivePowerState（探测证据 > 平台操作表 > 平台状态）', () => {
  // eslint-disable-next-line global-require
  const { EcloudClient } = require(path.join(ROOT, 'app/ecloud/ecloud_client.js'));
  const client = new EcloudClient(
    { id: 'ec_unit', platform: 'ecloud', name: '单元测试', features: {} },
    {
      appendLog: () => {}, sendNotification: () => {}, saveConfig: () => {},
      resolveTaskEnabled: () => ({ enabled: true, reason: '' }),
    }
  );
  const now = Date.now();
  // 平台状态直通
  assert.strictEqual(client._effectivePowerState({ powerState: 'on' }).state, 'on');
  assert.strictEqual(client._effectivePowerState({ powerState: 'off' }).state, 'off');
  // 探测证据优先：平台说 on，但刚 NO_UPTIME ⇒ off
  const offByProbe = client._effectivePowerState({ powerState: 'on', _l2NoUptime: true, _l2At: now });
  assert.strictEqual(offByProbe.state, 'off');
  assert.ok(/探测/.test(offByProbe.evidence), '判定必须标注依据来源');
  // 证据过期（>15 分钟）⇒ 回落平台状态（避免一次瞬时探测永久钉死判定）
  assert.strictEqual(
    client._effectivePowerState({ powerState: 'on', _l2NoUptime: true, _l2At: now - 16 * 60 * 1000 }).state, 'on'
  );
  // 平台未知 + 操作表可开机 ⇒ off
  assert.strictEqual(client._effectivePowerState({ powerState: 'unknown', powerOnEnable: true }).state, 'off');
  // 全未知 ⇒ unknown（绝不猜成 off 或 on）
  assert.strictEqual(client._effectivePowerState({}).state, 'unknown');
});

test('静态：自动开机守护接线（账号级/单机双开关 + 冷却 + 合成门禁 + UI 双开关）', () => {
  const ecloud = stripLineComments(read('app/ecloud/ecloud_client.js'));
  // 后端守护块四要素
  assert.ok(
    /ECLOUD_AUTOBOOT_COOLDOWN_MS = 10 \* 60 \* 1000/.test(ecloud),
    '同机 10 分钟冷却常量必须存在'
  );
  assert.ok(
    /this\.account\.features\?\.autoBoot !== false/.test(ecloud),
    '账号级开关必须是"默认开启"口径（!== false；2026-09-28 用户拍板）'
  );
  assert.ok(
    /if \(d\.autoBootEnabled === false\) continue;/.test(ecloud),
    '单机开关必须是"默认开启、显式关闭才跳过"口径（=== false）'
  );
  assert.ok(
    /const st = this\._effectivePowerState\(d\);[\s\S]{0,80}if \(st\.state !== 'off'\) continue;/.test(ecloud),
    '必须用合成判定门禁：只对"确定关机"下发，绝不盲开'
  );
  assert.ok(/await this\.powerDesktop\(d\.instanceId, 'available'\)/.test(ecloud), '守护必须真正调用开机');
  assert.ok(/ECLOUD_AUTOBOOT_COOLDOWN_MS\) continue;/.test(ecloud), '冷却必须真正生效');
  // 视图与守护共用同一判定入口（杜绝两套判定漂移）
  assert.ok(
    /const eff = this\._effectivePowerState\(desktop\);/.test(ecloud),
    'describeDesktopKeepAlive 必须复用 _effectivePowerState（单一判定入口）'
  );
  // 账号默认开关值：新建账号必须显式 autoBoot: true（ecloud）
  assert.ok(
    /ecloudL2DesktopReg: true,[\s\S]{0,200}autoBoot: true/.test(read('server.js')),
    'buildEcloudDefaultFeatures 必须显式 autoBoot: true'
  );
  // UI：分层开关区（账号级）+ 名下列表（单机）
  assert.ok(
    /toggleFeature\('\$\{acc\.id\}', 'autoBoot', this\.checked\)/.test(appJs),
    '分层自动化保活开关区必须有账号级「自动开机守护」开关'
  );
  assert.ok(/🛡️ 自动开机守护<\/span>/.test(appJs), '账号级守护文案必须是「🛡️ 自动开机守护」（无括号后缀）');
  assert.ok(!/自动开机守护（强制关机后自动拉起）/.test(appJs), '标签里的「（强制关机后自动拉起）」必须删除（用户要求）');
  // 移动公众：守护开关必须在分层区**最前面**（先于「账号级保活总开关」）
  {
    const ecStart = appJs.indexOf('分层自动化保活开关');
    const ecEnd = appJs.indexOf('account-card', ecStart) > -1 ? appJs.indexOf('account-card', ecStart) : appJs.length;
    const seg = appJs.slice(ecStart, ecStart + 4000);
    const iGuard = seg.indexOf('🛡️ 自动开机守护');
    const iMaster = seg.indexOf('⚡ 账号级保活总开关');
    assert.ok(iGuard > -1 && iMaster > -1 && iGuard < iMaster, '移动公众的守护开关必须排在「账号级保活总开关」之前（最前面）');
  }
  // 【2026-09-28 修复】移动公众开关区**不得**引用移动爱家的 _ydpcVendors：该变量只在爱家分支内
  // 声明（块级 const），在公众分支求值即 ReferenceError → 整张账号卡片渲染中断（用户界面白块）。
  // 公众口径是一刀切默认开（与 ecloud_client 的 !== false 同源），不存在底座分叉。
  {
    const ecStart = appJs.indexOf('分层自动化保活开关');
    const ecClose = appJs.indexOf('</details>', ecStart);
    const ecSeg = appJs
      .slice(ecStart, ecClose > -1 ? ecClose : ecStart + 4000)
      // 只看代码：注释里提到该标识符（如"本区不得引用…"）不算违规
      .replace(/<!--[\s\S]*?-->/g, '');
    assert.ok(!/_ydpcVendors/.test(ecSeg), '移动公众开关区不得引用 _ydpcVendors（渲染作用域隔离）');
    assert.ok(
      /\$\{f\.autoBoot !== false \? 'checked' : ''\}/.test(ecSeg),
      '移动公众守护 checkbox 必须一刀切默认开（与 ecloud_client 的 !== false 同口径）'
    );
  }
  assert.ok(
    /<input type="checkbox" \$\{f\.autoBoot !== false \? 'checked' : ''\} onchange="toggleFeature\('\$\{acc\.id\}', 'autoBoot', this\.checked\)">/.test(appJs),
    '账号级守护 checkbox 必须默认勾选（f.autoBoot !== false）'
  );
  assert.ok(
    /pill-autoboot-\$\{acc\.id\}-\$\{escapeHtml\(iid\)\}/.test(appJs) && /'autoBootEnabled'/.test(appJs),
    '「名下云主机」列表必须有单机守护胶囊并接线 autoBootEnabled'
  );
  assert.ok(
    /🛡️守护: \$\{d\.autoBootEnabled !== false \? '开' : '关'\}/.test(appJs),
    '单机守护胶囊文案必须按"默认开"口径如实反映状态'
  );
  // 移动爱家（ydpc）：默认口径按底座分叉（含 SCG 的账号默认开；纯 ZTE 保持默认关）
  const ydpcJs = stripLineComments(read('app/ydpc/ydpc_client.js'));
  assert.ok(
    /const armed = this\._autoBootArmed\(vm\)/.test(ydpcJs) && /if \(!armed\)/.test(ydpcJs),
    'ydpc 守护武装判定必须走 _autoBootArmed 单一入口'
  );
  assert.ok(
    /accFlag === undefined[\s\S]{0,80}\.some\(isScg\)/.test(ydpcJs),
    'ydpc 账号级默认：含 SCG 机器 ⇒ 默认开（纯 ZTE ⇒ 默认关）'
  );
  assert.ok(
    /vmFlag === undefined \? isScg\(vm\) : vmFlag !== false/.test(ydpcJs),
    'ydpc 单机默认按底座分叉：SCG 默认开 / ZTE 默认关，显式值优先'
  );
  assert.ok(
    /_ydpcVendors\.includes\('SCG'\)/.test(appJs) && /_isScgVm\(vm\)/.test(appJs),
    '前端守护默认口径必须与后端同源（含 SCG 账号默认勾选 / 单机按 _isScgVm 分叉）'
  );
  // 【2026-09-28 修复】抽取 _autoBootArmed 时的伴生红线：不得残留悬空的开关局部量，
  // 且"未武装原因"必须从同一入口派生 —— 否则关机分支会抛 ReferenceError 中断整账号巡检。
  assert.ok(
    !/accAutoBootOn|vmAutoBootOn/.test(ydpcJs),
    'ydpc 不得残留悬空变量 accAutoBootOn/vmAutoBootOn（判据唯一入口的伴生红线）'
  );
  assert.ok(
    /检测到机器已关机（未开启自动开机守护）/.test(ydpcJs) && /检测到机器已关机（当前套餐时长受限）/.test(ydpcJs),
    '未武装/时长受限原因必须由 _maybeAutoBootVm 单入口给出'
  );
});

test('会话契约：顶层 sessionId 必须被回填进 params（历史缺陷：桥接发顶层、op 读 params → 会话永远找不到）', () => {
  const sidecar = read('app/ecloud_engine/sidecar.py');
  assert.ok(
    /params\["sessionId"\]\s*=\s*req\.get\("sessionId"\)/.test(sidecar),
    'main() 必须把顶层 sessionId 回填进 params —— 否则所有会话内 op 都会报"会话不存在"'
  );
  const ecloudEngine = read('app/ecloud/ecloud_engine.js');
  assert.ok(
    /const payload = \{ id, op, sessionId, params \}/.test(ecloudEngine),
    '桥接层必须把 sessionId 放在报文顶层（与 sidecar 文档一致）'
  );
});

test('scheduler 必须把 ecloud 与"天翼云任务链"隔离，且保活开关走 taskGate', () => {
  const sc = stripLineComments(read('app/tasks/scheduler.js'));
  // 每一处"能力隔离"都必须显式考虑 ecloud：达成度巡检、补跑自检、挂机、
  // 以及 ecloud 自己的独立分支 —— 少一处，移动公众账号就会被当成天翼云账号误跑。
  // 【2026-11-08】兑换隔离已从排除名单升级为 ctyun 白名单（更强，见下一条断言），不再计入黑名单计数。
  const refs = (sc.match(/platform\s*[!=]==\s*'ecloud'/g) || []).length;
  assert.ok(
    refs >= 4,
    `scheduler 必须在每一处能力隔离点都排除 ecloud（达成度/补跑/挂机/独立分支），实际仅 ${refs} 处`
  );
  assert.ok(
    /taskGate\(acc, 'cloudHang'\) && acc\.platform !== 'ydpc' && acc\.platform !== 'ecloud'/.test(sc),
    '【1 小时挂机】必须显式排除 ecloud'
  );
  assert.ok(
    /acc\.platform === 'ctyun'[\s\S]{0,260}taskGate\(acc, 'redeem'/.test(sc),
    '【积分兑换】必须限定天翼云账号，并通过 taskGate 统一校验账号开关/会员'
  );
  assert.ok(
    /taskGate\(acc, 'keepAlive', client\)/.test(sc),
    'ecloud 分支的保活开关必须走 taskGate 统一入口'
  );
});

test('移动公众电源控制：能力已接入（operate 官方通道），且成功口径只报"受理"绝不伪装已开机', () => {
  // 【2026-09-28 修订】原断言要求"未实现必须 501 拒绝"——能力已通过平台官方 operate 通道
  // 真实接入（真机验证可受理），旧 501 分支已删除。现改为锁住两条新红线：
  //   ① 绝不能再用"未实现"拒绝（页面不得再显示"不具备开机能力"）；
  //   ② 成功的措辞只允许"平台已受理"——受理 ≠ 已开机，不得伪装生效。
  assert.ok(
    !/暂不支持电源控制/.test(server) && !/未实现该能力/.test(server),
    '旧的"暂不支持/未实现"拒绝必须删除（开机能力已接入）'
  );
  const idx = server.indexOf("client.powerDesktop(targetInstance, operate)");
  assert.ok(idx > -1, 'ecloud 电源分支必须真正调用 client.powerDesktop');
  const seg = server.slice(Math.max(0, idx - 900), idx + 300);
  assert.ok(/poweron: 'available'/.test(seg), 'poweron 必须映射为平台认得的 operate=available');
  assert.ok(!/success: false/.test(seg), '不得在能力已接入的分支上预置"必然失败"的返回');
});

test('两段式登录的待定会话必须有 TTL 清理（否则侧车进程与登录态会无限堆积）', () => {
  assert.ok(/ECLOUD_PENDING_TTL_MS/.test(server), '待定登录必须有 TTL 常量');
  assert.ok(/pendingEcloudLogins\.delete\(/.test(server), '过期或完成后必须从待定表移除');
  assert.ok(/client\.stop\(/.test(server), '过期的待定会话必须停掉其侧车，避免僵尸进程');
});

testAsync('行为：顶层 sessionId 必须真正送达侧车（IPC 契约自证）', async () => {
  const { spawnSync } = require('child_process');
  const { EcloudEngine } = require(path.join(ROOT, 'app/ecloud/ecloud_engine.js'));

  const candidates = [process.env.ECLOUD_PYTHON, 'python3', 'python'].filter(Boolean);
  let py = null;
  for (const c of candidates) {
    const r = spawnSync(c, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
    if (r.status === 0) { py = c; break; }
  }
  if (!py) {
    console.log('        (跳过：本机无可用 Python —— IPC 契约行为断言未执行，CI 必须执行)');
    return;
  }

  const eng = new EcloudEngine({ pythonPath: py, onLog: () => {}, onStderr: () => {}, requestTimeoutMs: 20000 });
  try {
    await eng.start();
    const h = await eng.request('health', {}, 'sess-contract-probe');
    assert.strictEqual(
      h.sessionId, 'sess-contract-probe',
      `顶层 sessionId 未送达侧车（实际: ${JSON.stringify(h.sessionId)}）—— 这会让所有会话内 op 报"会话不存在"`
    );
    // 未登记的会话必须被明确拒绝，而不是默默返回空数据。
    // 注意：无凭据环境下 _require_ready() 会先于会话查找报"内核不可用"——两者都算
    // "明确拒绝"，因此这里接受任一可诊断原因，但**绝不接受静默成功**。
    let rejectMsg = '';
    try {
      await eng.request('keepalive.l1', {}, 'sess-not-logged-in');
    } catch (e) { rejectMsg = e.message; }
    assert.ok(rejectMsg, '未登录会话必须被明确拒绝（不得静默返回"成功"）');
    assert.ok(
      /会话不存在|未登录|侧车内核不可用/.test(rejectMsg),
      `拒绝原因必须可诊断，实际: ${rejectMsg}`
    );
  } finally {
    await eng.stop();
  }
});

// ============================================================================
// 组 16 · 移动公众前端融合：三平台渲染/日志/登录 UI 互不重叠
// ----------------------------------------------------------------------------
// 背景（用户 2026-09-24 明令）：移动爱家、移动公众、天翼云电脑三者「保活代码机制不要重叠，
// 各是各的，日志也是」，且「移动公众的页面可以参考移动爱家的卡片」「登录 UI 也要区分开来」。
//
// 本组守的是**前端那一侧**的隔离：卡片可以长得像，但渲染函数、字段主键（instanceId）、
// 日志平台流、登录面板必须各自独立 —— 否则一旦有人为了"省事"把移动公众的卡片改成调用
// buildYdpcVmMonitorHtml()，移动爱家的状态语义（运行/关机、userServiceId）就会污染移动公众，
// 而这种污染在界面上**不会报错**，只会静默展示错误状态。
// ============================================================================
group('组 16 · 移动公众前端融合：三平台渲染/日志/登录 UI 互不重叠');

let indexHtml = '';
try { indexHtml = read('app/static/index.html'); } catch (e) { indexHtml = ''; }

test('移动公众必须有**独立**的卡片渲染函数（不得复用移动爱家的渲染器）', () => {
  assert.ok(
    /function buildEcloudDesktopMonitorHtml\(acc\)/.test(appJs),
    '必须实现移动公众专属的 buildEcloudDesktopMonitorHtml(acc)'
  );
  // 【2026-09-24 用户要求】卡片上的「L1/L2/L3 分层总览条」已移除，分层结论改由**日志流**承载
  // （见 ecloud_client.js 的 _logLayerSummary）。因此这里不再要求 buildEcloudLayerStripHtml 存在，
  // 改为断言"分层结论确实落到了日志"，真正的红线在下方专门的一条测试里。
  assert.ok(
    /const ECLOUD_TONE_COLORS\s*=/.test(appJs),
    '移动公众必须有独立的色调表 ECLOUD_TONE_COLORS（不得共用 YDPC_TONE_COLORS）'
  );
  assert.ok(
    /function formatEcloudRemainText\(/.test(appJs),
    '移动公众必须有独立的剩余时间格式化（不得共用 formatYdpcRemainText）'
  );
});

test('分层结论（L1/L2）必须落到日志流（用户 2026-09-24：卡片只留逐台状态）', () => {
  const ecloud = read('app/ecloud/ecloud_client.js');
  // 真实缺陷（用户报障）：原先只有 L1/L2 的**失败 / 重登**路径才 _log，成功路径完全静默，
  // 于是实时控制台里"移动公众"只剩登录记录 —— 用户据此误判"保活根本没在跑"。
  assert.ok(
    /this\._log\([^)]*L1 账号态探针通过/.test(ecloud),
    'L1 成功路径必须写日志（否则日志流里只剩登录记录，看不出保活是否在跑）'
  );
  assert.ok(
    /L2 桌面登记成功/.test(ecloud),
    'L2 成功路径必须写日志'
  );
  assert.ok(
    /_logLayerSummary\(\)\s*\{/.test(ecloud),
    '必须有 _logLayerSummary() 把 L1/L2 两层结论汇总成一条日志'
  );
  assert.ok(
    /this\._logLayerSummary\(\)/.test(ecloud),
    '_logLayerSummary() 必须被调用，否则等于没写'
  );
  // 两层都必须出现在同一条日志里（用户要的正是卡片上那两行信息）
  const idx = ecloud.indexOf('_logLayerSummary() {');
  assert.ok(idx > -1, '无法定位 _logLayerSummary（源码结构已变，请同步本断言）');
  const body = ecloud.slice(idx, idx + 1500);
  for (const must of ['L1 账号态', 'L2 桌面登记']) {
    assert.ok(body.includes(must), `分层日志必须包含「${must}」（卡片已不再展示，日志是唯一出口）`);
  }
  assert.ok(
    !body.includes('L3'),
    '【2026-09-26 用户拍板】L3 占位层已删除 —— 分层日志里不得再出现 L3 字样'
  );
  assert.ok(
    /if \(acted\) this\._logLayerSummary\(\)/.test(ecloud),
    '自动巡检必须只在"本轮确实执行过巡检"时才写分层日志（20s 一次的 tick 不得刷屏）'
  );
});

test('移动公众卡片按用户要求做减法：不得再长出分层总览条与侧车徽章', () => {
  // 这一条是把用户 2026-09-24 的删减决定"焊死"，防止后续重构又把这些元素塞回卡片。
  assert.ok(
    !/buildEcloudLayerStripHtml/.test(appJs),
    '已删除：卡片刻意不再渲染 L1/L2/L3 分层总览条（分层明细改由日志流承载）'
  );
  assert.ok(
    !/acc-ec-layers-/.test(appJs),
    '已删除：分层总览条的容器元素 acc-ec-layers-* 不得复活'
  );
  assert.ok(
    !/engineBadge/.test(appJs),
    '已删除：账号名旁的「侧车 ready」小徽章不得复活（侧车离线改由日志流如实反映）'
  );
  assert.ok(
    !/独立侧车/.test(appJs),
    '已删除：云电脑条目里的「独立侧车」徽章不得复活'
  );
  assert.ok(
    !/分层保活监视（独立协议侧车）/.test(appJs),
    '已删除：卡片标题里的「（独立协议侧车）」字样不得复活'
  );
});

test('移动公众的专属渲染器体内不得引用移动爱家的任何符号（YDPC_* / buildYdpc*）', () => {
  // 覆盖移动公众那一整段辅助函数 + 逐台渲染器（formatEcloudRemainText → buildEcloudDesktopMonitorHtml）
  const start = appJs.indexOf('function formatEcloudRemainText(');
  const end = appJs.indexOf('// 构造单个账号卡片 DOM 节点');
  assert.ok(start > -1 && end > start, '无法定位移动公众渲染函数（源码结构已变，请同步本断言）');
  const body = appJs.slice(start, end);
  const leaks = [];
  for (const sym of ['YDPC_TONE_COLORS', 'YDPC_TONE_DOTS', 'buildYdpcVmMonitorHtml', 'formatYdpcRemainText', 'describeVmKeepAlive']) {
    if (body.includes(sym)) leaks.push(sym);
  }
  assert.strictEqual(
    leaks.length, 0,
    `移动公众渲染器引用了移动爱家的符号 [${leaks.join(', ')}] —— 三平台机制不得重叠`
  );
});

test('移动公众账号卡片分支必须走自己的渲染器（不得调用 buildYdpcVmMonitorHtml）', () => {
  const start = appJs.indexOf('// 📡 移动公众云电脑专属卡片呈现');
  const end = appJs.indexOf('// 📱 移动云电脑专属卡片呈现');
  assert.ok(start > -1 && end > start, '无法定位移动公众卡片分支（源码结构已变，请同步本断言）');
  const branch = appJs.slice(start, end);
  assert.ok(
    branch.includes('buildEcloudDesktopMonitorHtml(acc)'),
    '移动公众卡片必须使用自己的逐台渲染器'
  );
  assert.ok(
    !branch.includes('buildYdpcVmMonitorHtml'),
    '移动公众卡片不得调用移动爱家的 buildYdpcVmMonitorHtml（会把 userServiceId 语义带入 instanceId 场景）'
  );
  assert.ok(
    !branch.includes('userServiceId'),
    '移动公众卡片不得出现 userServiceId —— 该平台单机主键是 instanceId（两平台主键必须各自独立）'
  );
});

test('移动公众单机开关必须按 instanceId 定位（与移动爱家的 userServiceId 各自独立）', () => {
  const hits = (appJs.match(/String\(d\.instanceId\)\s*===\s*String\(vmKey\)/g) || []).length;
  assert.ok(
    hits >= 2,
    `单机开关与周期调整都必须按 instanceId 定位（toggleVmFeature + changeVmInterval），实际命中 ${hits} 处`
  );
  assert.ok(
    /acc\.desktops\.find\(d => String\(d\.instanceId\) === String\(vmKey\)\)/.test(appJs),
    '必须存在 ecloud 专用的 desktops 定位分支'
  );
});

test('日志平台筛选必须对移动公众做绝对隔离（三平台日志各自成流）', () => {
  assert.ok(
    /activePlatformFilter === 'ecloud' && item\.platform !== 'ecloud'/.test(appJs),
    '移动公众日志筛选必须是"绝对隔离"（只显示 platform=ecloud），不得放宽为排除其他平台'
  );
  assert.ok(
    /item\.source === 'ECLOUD'/.test(appJs),
    '移动公众日志源 ECLOUD 必须被归入「心跳保活」业务分类（与 SOHO/CAG 并列但不共用）'
  );
  assert.ok(
    /id="tab-platform-ecloud"/.test(indexHtml),
    '日志面板必须有移动公众的平台筛选按钮'
  );
});

test('平台视图 Tab 必须按"实际出现的平台"显隐（所有平台动态并存，不得写死平台数）', () => {
  assert.ok(
    /function getPresentPlatforms\(\)/.test(appJs),
    '必须有 getPresentPlatforms() 统一判断当前出现哪些平台'
  );
  assert.ok(
    /presentPlatforms\.size >= 2/.test(appJs),
    '平台视图 Tab 的显隐必须以"平台数 >= 2"为准，不得写死 hasCtyun && hasYdpc'
  );
  assert.ok(
    /const tabBtnMap = \{[^}]*cloudphone: 'view-tab-cloudphone'[^}]*\}/.test(appJs),
    '云手机 tab 必须逐个按 presence 显隐（避免出现点了没内容的空 Tab）'
  );
  assert.ok(/id="view-tab-ecloud"/.test(indexHtml), '必须有移动公众的视图切换 Tab');
});

test('登录 UI 必须与另两平台区分：移动公众走「账号+密码 → 短信验证」两段式', () => {
  assert.ok(/id="panel-add-ecloud"/.test(indexHtml), '添加账号模态框必须有独立的移动公众面板');
  assert.ok(/id="platform-tab-ecloud"/.test(indexHtml), '添加账号模态框必须有移动公众平台页签');
  assert.ok(
    /async function saveEcloudAccount\(\)/.test(appJs) && /async function submitEcloudSmsCode\(\)/.test(appJs),
    '必须实现 saveEcloudAccount（第一段）与 submitEcloudSmsCode（第二段）'
  );
  assert.ok(/\/api\/accounts\/ecloud\/add/.test(appJs), '第一段必须调用 /api/accounts/ecloud/add');
  assert.ok(/\/api\/accounts\/ecloud\/login/.test(appJs), '第二段必须调用 /api/accounts/ecloud/login');
  assert.ok(/id="ecloud-sms-group"/.test(indexHtml) && /id="ecloud-sms-code"/.test(indexHtml),
    '必须有独立的短信验证码输入区');

  // 独立性的机械证明：移动公众面板内**不得**出现天翼云扫码/图形验证码、移动爱家验证码控件
  const pStart = indexHtml.indexOf('id="panel-add-ecloud"');
  const pEnd = indexHtml.indexOf('id="sms-modal"');
  assert.ok(pStart > -1 && pEnd > pStart, '无法定位移动公众面板（结构已变，请同步本断言）');
  const panel = indexHtml.slice(pStart, pEnd);
  const forbidden = ['qrcode', 'acc-captcha', 'challenge-id', 'ydpc-captcha', 'random-code'];
  const found = forbidden.filter(f => panel.includes(f));
  assert.strictEqual(
    found.length, 0,
    `移动公众面板内出现了其他平台的登录控件 [${found.join(', ')}] —— 登录 UI 必须区分开来`
  );
  assert.ok(
    !/登录方式切换 Tab/.test(panel),
    '移动公众面板不得复用天翼云的"扫码/密码"登录方式切换 Tab'
  );
});

test('L3 占位层已整层删除（2026-09-26 用户拍板）：UI 不得再有 L3 开关，诚实性口径不变', () => {
  // 【2026-09-26】L3 从未实现，用户要求从 UI 到底层全部删除 —— 此前"开关旁标注未实现"的
  // 断言随之作废，反向改为**禁止复活**：
  assert.ok(
    !/ecloudL3SpiceHeart/.test(appJs),
    'L3 开关（ecloudL3SpiceHeart）已删除 —— 前端不得复活任何 L3 控件'
  );
  assert.ok(
    !/L3 SPICE 心跳/.test(appJs),
    'L3 UI 文案已删除 —— 不得复活"未实现·默认关"开关'
  );
  // 【2026-09-24 用户要求】卡片底部的「诚实性说明」框已删除 —— 诚实性口径**前移到日志流**：
  // ecloud_client.js 的分层日志每轮都会附带「L1/L2 是 HTTP 层探针，成功不代表云电脑不会被关机」。
  // 因此这里拆成两条，**红线一条都不许少**：
  assert.ok(
    !/诚实性说明/.test(appJs),
    '卡片上的诚实性说明框已按用户要求删除，不得复活（口径改由日志流承载）'
  );
  assert.ok(
    /成功不代表云电脑不会被关机|探针成功不等于云电脑不会被关机/.test(read('app/ecloud/ecloud_client.js')),
    '诚实性口径必须仍存在于日志流中（分层日志需附「探针 ≠ 不会被关机」）—— 不许随卡片一起消失'
  );
  // 反向约束：移动公众卡片不得出现笼统的"已保活/保活成功"结论
  const cStart = appJs.indexOf('// 📡 移动公众云电脑专属卡片呈现');
  const cEnd = appJs.indexOf('// 📱 移动云电脑专属卡片呈现');
  const branch = appJs.slice(cStart, cEnd);
  assert.ok(
    !/已保活|保活成功|保证不被关机|已完成保活/.test(branch),
    '移动公众卡片不得出现"已保活/保活成功"等未经证实的结论（HTTP 层没有会话心跳能力）'
  );
});

test('移动公众 UI 一致性（用户 2026-09-24 第二轮）：头像不搞特殊 / 动作色同爱家 / 监视行不带启用与厂商徽章', () => {
  // ① 头像：不再单独覆写品牌色（三平台统一走 .account-avatar 默认浅色）
  assert.ok(
    !/ECLOUD_ACCENT/.test(appJs),
    '移动公众头像不得再为「搞特殊」单独保留品牌色常量（用户 2026-09-24：头像要跟另两平台一致）'
  );
  const cStart = appJs.indexOf('// 📡 移动公众云电脑专属卡片呈现');
  const cEnd = appJs.indexOf('// 📱 移动云电脑专属卡片呈现');
  assert.ok(cStart > -1 && cEnd > cStart, '无法定位移动公众卡片分支（结构已变，请同步本断言）');
  const ecBranch = appJs.slice(cStart, cEnd);
  assert.ok(
    !/account-avatar[^>]*style="/.test(ecBranch),
    '移动公众头像不得内联覆写 style（否则与另两平台头像颜色不一致）'
  );

  // ② 逐台监视行做减法：不得再出现「参与保活 / 未参与」与厂商徽章 CMSSZTE
  const mStart = appJs.indexOf('function buildEcloudDesktopMonitorHtml(');
  const mEnd = appJs.indexOf('// 构造单个账号卡片 DOM 节点');
  assert.ok(mStart > -1 && mEnd > mStart, '无法定位移动公众逐台渲染器（结构已变，请同步本断言）');
  const mon = appJs.slice(mStart, mEnd);
  // 注意：不能笼统地扫 `未参与` —— 第 719 行的"当前动作"降级文案 `'未参与巡检'` 是**要保留**的
  // （用户第 3 条正是要求这行"当前动作"文字与移动爱家同色）。故只扫被删掉的两枚徽章字面量。
  assert.ok(
    !/参与保活/.test(mon),
    '逐台监视行不得再渲染「参与保活」徽章（用户 2026-09-24 要求删除，该信息在「名下云主机」列表里已有）'
  );
  assert.ok(
    !/'未参与'/.test(mon),
    '逐台监视行不得再渲染「未参与」徽章（保留 `未参与巡检` 的当前动作文案，但不许它变回独立徽章）'
  );
  assert.ok(
    !/originCompanyCode/.test(mon),
    '逐台监视行不得再渲染厂商徽章 CMSSZTE（用户 2026-09-24 要求删除）'
  );

  // ③ 厂商徽章在「名下云主机」列表保留，且色板与移动爱家的中兴 ZTE 一致
  assert.ok(
    /background:#f0fdf4;color:#166534;border:1px solid #bbf7d0;[^`]*\$\{escapeHtml\(d\.originCompanyCode\)\}/.test(appJs),
    '厂商徽章必须保留在「名下云主机」列表，且色板与移动爱家的中兴 ZTE 一致（#f0fdf4 / #166534 / #bbf7d0）'
  );

  // ④ 「当前动作」文字色必须与移动爱家同色（两平台各持独立色调表，但**同名色调取值必须一致**）
  // 只比 ok 一条不够 —— 用户的原话是"当前动作颜色一样"，而"当前动作"会落到 idle/warn/off/error
  // 等任一 tone 上。因此这里把两张表都解析出来，逐 key 比对（移动公众多出的 unknown 是它独有语义，豁免）。
  const parseTones = (name) => {
    const m = appJs.match(new RegExp(`const ${name}\\s*=\\s*\\{([\\s\\S]*?)\\};`));
    assert.ok(m, `无法解析 ${name}（结构已变，请同步本断言）`);
    const map = {};
    const re = /(\w+)\s*:\s*'(#[0-9a-fA-F]{3,8}|var\(--[\w-]+\))'/g;
    let hit;
    while ((hit = re.exec(m[1])) !== null) map[hit[1]] = hit[2].toLowerCase();
    return map;
  };
  const ecTones = parseTones('ECLOUD_TONE_COLORS');
  const ydTones = parseTones('YDPC_TONE_COLORS');
  const sharedTones = Object.keys(ydTones).filter((k) => k in ecTones);
  assert.ok(sharedTones.length >= 5, '两平台色调表的同名 key 至少应有 5 个（ok/idle/warn/off/error）');
  const toneDiff = sharedTones.filter((k) => ecTones[k] !== ydTones[k]);
  assert.strictEqual(
    toneDiff.length, 0,
    `移动公众「当前动作」配色必须与移动爱家逐 tone 一致（用户 2026-09-24：不要搞特殊），不一致项：${
      toneDiff.map((k) => `${k} ${ecTones[k]} vs ${ydTones[k]}`).join('; ')}`
  );

  // ⑤ 登录面板「保存移动公众账号」按钮：不得再内联覆写底色（应与另两平台一样走 .btn-primary）
  assert.ok(
    /id="btn-save-account-ecloud"[^>]*style="display: none;"/.test(indexHtml),
    '「保存移动公众账号」按钮的 style 应只剩 display:none（与保存天翼云/移动爱家账号一致）'
  );
  assert.ok(
    !/id="btn-save-account-ecloud"[^>]*#0369a1/.test(indexHtml),
    '「保存移动公众账号」按钮不得再内联覆写品牌色（用户 2026-09-24：要与移动爱家统一）'
  );
});

// ============================================================================
// 组 17 · 移动公众短信登录必须"真的发码"（不得只让界面喊人输验证码）
// ----------------------------------------------------------------------------
// 真实缺陷（2026-09-24 用户报障）：need_* 分支只 registerPendingEcloudLogin 就返回
// needVerification，**从头到尾没有任何一步调用发码接口**；而前端却硬编码写着
// 「已向 138****1234 发送短信验证码」。用户于是永远收不到码 —— 属"假成功"，
// 且比直接报错更难排查（界面看起来一切正常）。
// 实测依据：服务端不会因为密码登录要求二次验证就替客户端发码，
// 官方客户端是在拿到 mobile 后**自己再打一次**发码接口。
// ============================================================================
group('组 17 · 移动公众短信登录必须真正发码（不得只提示不发）');

test('侧车必须注册 login.sendSms op 且实现了 handler', () => {
  const sidecar = read('app/ecloud_engine/sidecar.py');
  assert.ok(
    /"login\.sendSms"\s*:\s*op_login_send_sms\s*,/.test(sidecar),
    '侧车 _OPS 必须注册 login.sendSms → op_login_send_sms（否则发码无从发起）'
  );
  assert.ok(
    /def op_login_send_sms\(/.test(sidecar),
    '侧车必须实现 op_login_send_sms'
  );
});

test('侧车发码必须按分支走正确的接口与 codeType（否则真网 30002004）', () => {
  const sidecar = read('app/ecloud_engine/sidecar.py');
  const start = sidecar.indexOf('def op_login_send_sms(');
  const end = sidecar.indexOf('def op_desktop_list(', start);
  assert.ok(start > -1 && end > start, '必须能定位 op_login_send_sms 函数体');
  const body = sidecar.slice(start, end);

  assert.ok(
    /branch\s*==\s*login_mod\.LoginResult\.NEED_TWO_FACTOR[\s\S]{0,200}send_two_factor_sms\(/.test(body),
    'need_two_factor 分支必须走专用发码接口 send_two_factor_sms(/login/special/getSecondauthSms)'
  );
  assert.ok(
    /branch\s*==\s*login_mod\.LoginResult\.NEED_DEVICE_TRUST[\s\S]{0,220}code_type\s*=\s*"trust"/.test(body),
    'need_device_trust 分支必须 codeType="trust"（官方 certificaty 口径，用 login 会 30002004）'
  );
  assert.ok(
    /branch\s*==\s*login_mod\.LoginResult\.NEED_ENHANCED_SMS[\s\S]{0,220}code_type\s*=\s*"login"/.test(body),
    'need_enhanced_sms 分支必须 codeType="login"'
  );
  // 手机号不得明文进日志
  assert.ok(
    /_mask_mobile\(/.test(sidecar),
    '侧车必须对手机号脱敏（日志里不得出现完整号码）'
  );
});

test('短信分支名必须与 login.LoginResult 常量一致（不得自造短名 —— 历史缺陷：need_device_trust 对不上）', () => {
  const sidecar = read('app/ecloud_engine/sidecar.py');
  const loginPy = read('app/ecloud_engine/login.py');

  // 1) login.py 必须定义这几个真值（本测试的前提）
  for (const v of ['need_device_trust', 'need_two_factor', 'need_enhanced_sms', 'need_4a']) {
    assert.ok(loginPy.includes(`"${v}"`), `login.py 必须定义状态值 ${v}`);
  }

  // 2) 侧车不得再用自造短名做分支判定 —— 这正是用户报障的根因
  //    （login.begin 返回 need_device_trust，侧车却只认 "trust" ⇒ 未知的短信分支）
  for (const bad of ['branch == "trust"', 'branch == "twoFactor"', 'branch == "enhanced"']) {
    assert.ok(
      !sidecar.includes(bad),
      `侧车不得用自造分支名判定（${bad}）—— 必须比对 login_mod.LoginResult.*，否则真网报"未知的短信分支"`
    );
  }

  // 3) 两个短信 op（login.sms / login.sendSms）各 3 个分支 ⇒ 共 ≥6 处常量比对
  const uses = (sidecar.match(/branch\s*==\s*login_mod\.LoginResult\./g) || []).length;
  assert.ok(uses >= 6, `侧车两个短信 op 应有 ≥6 处分支常量比对，实测 ${uses}`);

  // 4) 平台侧尚未开放的 4A 必须被显式拒绝并说明，而不是落到"未知分支"
  assert.ok(
    /LoginResult\.NEED_4A[\s\S]{0,160}暂未实现/.test(sidecar),
    'need_4a 分支必须显式拒绝并说明尚未开放（不得静默降级或假装已发码）'
  );
});

test('桥接层必须暴露 loginSendSms 包装（Node ↔ 侧车契约）', () => {
  const engine = read('app/ecloud/ecloud_engine.js');
  assert.ok(
    /loginSendSms\(sessionId,\s*p\)\s*\{[\s\S]{0,120}'login\.sendSms'/.test(engine),
    'ecloud_engine.js 必须把 login.sendSms 包装成 loginSendSms(sessionId, p)'
  );
});

test('客户端 loginSendSms 未获确认必须抛错，绝不返回"假成功"', () => {
  const client = read('app/ecloud/ecloud_client.js');
  const start = client.indexOf('async loginSendSms(');
  assert.ok(start > -1, 'ecloud_client.js 必须实现 loginSendSms');
  const body = client.slice(start, start + 1400);
  assert.ok(
    /!\s*r\s*\|\|\s*!\s*r\.sent[\s\S]{0,160}throw/.test(body),
    'loginSendSms 必须在侧车未确认 sent 时抛错（不得 return 一个看起来成功的对象）'
  );
});

test('server.js 在 need_* 分支必须真正调用发码，不得只登记 pending 就返回', () => {
  const start = server.indexOf('if (INTERACTIVE_BRANCHES.has(status)) {');
  assert.ok(start > -1, '必须能定位 need_* 分支');
  const end = server.indexOf('jsonResponse(res, {', start);
  assert.ok(end > start, 'need_* 分支内必须有 jsonResponse');
  const block = server.slice(start, end);
  assert.ok(
    /await\s+draftClient\.loginSendSms\(/.test(block),
    'need_* 分支在返回 needVerification 之前**必须**调用 loginSendSms —— 漏掉它 = 界面让人输验证码但手机永远收不到'
  );
});

test('needVerification 响应必须带 smsSent/smsError 如实字段', () => {
  const start = server.indexOf('if (INTERACTIVE_BRANCHES.has(status)) {');
  const block = server.slice(start, start + 3000);
  assert.ok(/smsSent\b/.test(block), '响应必须回传 smsSent（前端据此决定说什么话）');
  assert.ok(/smsError\b/.test(block), '响应必须回传 smsError（发码失败要说清原因）');
  assert.ok(
    /catch\s*\([\s\S]{0,200}appendLog\(ECLOUD_LOG_SOURCE[\s\S]{0,200}短信验证码下发失败/.test(block),
    '发码失败必须落独立日志（不得静默吞掉）'
  );
});

test('前端提示必须按 smsSent 分支，不得无条件宣称"已发送"', () => {
  const appJs = read('app/static/app.js');
  const start = appJs.indexOf('function showEcloudSmsGroup(');
  assert.ok(start > -1, '必须能定位 showEcloudSmsGroup');
  const body = appJs.slice(start, start + 1600);
  assert.ok(
    /info\.smsSent\s*===\s*false/.test(body),
    'showEcloudSmsGroup 必须显式处理 smsSent === false（发码失败要如实说"未发送成功"）'
  );
  assert.ok(
    /验证码未发送成功/.test(body),
    '发码失败必须给出明确文案，不得复用"已下发"的措辞'
  );
});

test('重新发送验证码：必须存在专用路由且复用 pending 会话（不重走密码登录）', () => {
  const idx = server.indexOf("pathname === '/api/accounts/ecloud/resend'");
  assert.ok(idx > -1, '必须提供 /api/accounts/ecloud/resend —— 否则用户只能删号重加，而重加会再走密码登录、撞上 10 分钟 3 次限流');
  const block = server.slice(idx, idx + 1600);
  assert.ok(
    /entry\.client\.loginSendSms\(entry\.branch, mobile\)/.test(block),
    '重发必须走 pending 里已有的客户端会话'
  );
  assert.ok(
    !/loginInteractive\(/.test(block),
    '重发不得再走一次交互式密码登录（否则就是限流陷阱）'
  );
  const appJs = read('app/static/app.js');
  assert.ok(
    /async function resendEcloudSmsCode\(/.test(appJs) && /\/api\/accounts\/ecloud\/resend/.test(appJs),
    '前端必须提供"重新发送"入口并指向 resend 路由'
  );
  const html = read('app/static/index.html');
  assert.ok(
    /id="btn-ecloud-sms-resend"/.test(html) && /resendEcloudSmsCode\(\)/.test(html),
    '短信面板必须有「重新发送」按钮'
  );
});

// ============================================================================
// 组 18 · 卡片监视板块折叠化 + 折叠日志顺序 + 日志默认栏（用户 2026-09-24 第三轮）
// ----------------------------------------------------------------------------
// 三条用户原话：
//   ① 移动爱家「ZTEC 握手与心跳监视」与移动公众「保活监视」两个板块的
//      「保活在线」logo 删掉，改为点击收起/展开；
//      （移动公众标题原为「移动公众 保活监视 · 分层明细见日志」，2026-09-25 第七轮按用户要求
//        精简为「移动公众 保活监视」—— 见本组末尾的反向断言。）
//   ② progress 类日志被折叠后，"自动滚到底部却看不到那条被更新的记录" —— 应把它移到最下面，按时间顺序；
//   ③ 实时控制台日志默认显示的是分栏目，应该「全部」在前、然后「心跳保活」、「任务」在最后。
// ============================================================================
group('组 18 · 卡片监视板块折叠化 / 折叠日志按时间顺序 / 日志默认栏');

test('两个监视板块必须可折叠，且账号级「保活在线」徽章不得复活', () => {
  // ① 徽章：只扫**真实标记**（DOM id / 渲染字符串），不扫散文注释 —— 见 skill 教训 6b
  assert.ok(
    !/id="acc-status-badge/.test(appJs),
    '账号级「保活在线」徽章元素必须删除（用户 2026-09-24 第三轮：删掉保活在线 logo）'
  );
  assert.ok(
    !/getElementById\(`acc-status-badge/.test(appJs),
    '增量刷新里对已删徽章的就地覆写逻辑必须一并移除（否则是死代码，且暗示徽章还在）'
  );
  assert.ok(
    !/<span class="badge badge-online">保活在线<\/span>/.test(appJs),
    '卡片不得再渲染「保活在线」徽章标记'
  );

  // ② 折叠化：两个板块各自成为 details，且带按账号持久化的 key
  const blocks = [
    ['ec-monitor', '移动公众 保活监视', 'acc-ec-mon-actions-'],
    ['yd-monitor', '移动爱家 ZTEC 握手与心跳监视', 'acc-vm-actions-'],
  ];
  for (const [key, title, anchor] of blocks) {
    assert.ok(
      new RegExp(`isDetailsOpen\\(acc\\.id, '${key}'\\)`).test(appJs),
      `「${title}」板块必须以 details 折叠，并用 isDetailsOpen(acc.id, '${key}') 恢复折叠状态`
    );
    assert.ok(
      new RegExp(`saveDetailsState\\('\\$\\{acc\\.id\\}', '${key}', this\\.open\\)`).test(appJs),
      `「${title}」板块必须持久化折叠状态（key=${key}）`
    );
    assert.ok(appJs.includes(title), `折叠后的标题必须仍为「${title}」（不得顺手改文案）`);
    assert.ok(appJs.includes(anchor), `「${title}」板块的内容容器 ${anchor} 必须保留（折叠≠删除内容）`);
  }

  // 【2026-09-25 第七轮】移动公众标题必须**恰好**是「📡 移动公众 保活监视」。
  // 上面那句 includes(title) 太宽（带上旧后缀也照样通过），这里补"紧接 </span>"的精确结尾断言。
  // 反向断言走 stripComments：本文件/源码里"说明这行改过什么"的注释必然含旧后缀，
  // 不剥注释就会自己把自己判红（回归网教训 6/6b 的第三次复现）。
  const appCode = stripComments(appJs);
  assert.ok(
    /📡 移动公众 保活监视<\/span>/.test(appCode),
    '移动公众监视板块标题必须恰好以「📡 移动公众 保活监视」结尾（紧接 </span>）'
  );
  assert.ok(
    !/保活监视 · 分层明细见日志/.test(appCode),
    '「· 分层明细见日志」后缀必须删除（用户 2026-09-25：只留「移动公众 保活监视」）'
  );

  // ③ 折叠提示语与卡片内另两个折叠盒保持一致
  const hintCount = (appJs.match(/点击收起\/展开/g) || []).length;
  assert.ok(hintCount >= 4, `折叠提示语「点击收起/展开」应至少有 4 处（含本次新增 2 处），现 ${hintCount} 处`);
});

test('折叠日志更新后必须移到底部（按时间顺序，最新在最后）', () => {
  // ① 后端：progress 折叠分支必须把该条目移到 logs 末尾
  const anchor = 'prev.repeatCount = (prev.repeatCount || 1) + 1;';
  const pIdx = server.indexOf(anchor);
  assert.ok(pIdx > -1, '无法定位 progress 折叠分支（结构已变，请同步本断言）');
  const foldBlock = server.slice(pIdx, pIdx + 600);
  // 注：查表重构后局部变量由 i 改为 at（at = logs.indexOf(prev)）。
  // 这里只锁"必须 splice + push 移到末尾"这一行为，不锁变量名 —— 变量名是重构自由。
  assert.ok(
    /if \((?:i|at|logger\.index) !== logs\.length - 1\) \{\s*logs\.splice\((?:i|at), 1\);\s*logs\.push\(prev\);\s*\}/.test(foldBlock),
    '后端折叠后必须把该条目移到 logs 末尾 —— 它的时间戳已推进到"现在"，留在原索引会造成时间倒挂'
  );

  // ② 前端：折叠更新路径（现为 upsertLogList / upsertLogLine 单一幂等路径）
  //    必须把内存项与 DOM 行一并移到末尾。
  //    2026-09-25 第六轮：旧 isUpdate 分支已删除，改为 upsert 统一路径，断言随之迁移。
  const ulIdx = appJs.indexOf('function upsertLogList(list, item) {');
  assert.ok(ulIdx > -1, '无法定位前端 upsertLogList（结构已变，请同步本断言）');
  const listBlock = appJs.slice(ulIdx, ulIdx + 800);
  assert.ok(
    /list\.splice\(idx, 1\);\s*list\.push\(item\);/.test(listBlock),
    '前端折叠时必须把数组项移到末尾（否则整表重绘会把它排回旧位置 —— 用户看到的正是这一幕）'
  );

  const uIdx = appJs.indexOf('function upsertLogLine(logBox, item) {');
  assert.ok(uIdx > -1, '无法定位前端 upsertLogLine（结构已变，请同步本断言）');
  const updBlock = appJs.slice(uIdx, uIdx + 2400);
  assert.ok(
    /logBox\.appendChild\(existing\);/.test(updBlock),
    '前端折叠时必须把 DOM 行移动到列表末尾（appendChild 对已存在节点是移动而非复制）'
  );
});

test('实时控制台事件筛选：顺序 全部→心跳保活→任务，且默认选中全部', () => {
  const iAll = indexHtml.indexOf('id="tab-all"');
  const iHb = indexHtml.indexOf('id="tab-heartbeat"');
  const iTask = indexHtml.indexOf('id="tab-tasks"');
  assert.ok(iAll > -1 && iHb > -1 && iTask > -1, '三个事件筛选按钮必须都存在');
  assert.ok(
    iAll < iHb && iHb < iTask,
    '事件筛选按钮顺序必须为 全部 → 心跳保活 → 任务（用户 2026-09-24 第三轮）'
  );
  assert.ok(
    /class="btn btn-sm btn-primary" id="tab-all"/.test(indexHtml),
    '「全部」必须是默认高亮项（默认不得显示分栏目）'
  );
  assert.ok(
    !/class="btn btn-sm btn-primary" id="tab-tasks"/.test(indexHtml),
    '「任务」不得再是默认项'
  );
  assert.ok(
    !/class="btn btn-sm btn-primary" id="tab-heartbeat"/.test(indexHtml),
    '「心跳保活」不得是默认项（默认只允许「全部」）'
  );
  assert.ok(
    /let activeLogFilter = 'all';/.test(appJs),
    "activeLogFilter 的默认值必须为 'all' —— 否则首屏仍按「任务」分栏过滤"
  );
});

// ============================================================================
// 组 19 · 卡片「当前动作」后的文字字号必须与标签一致（用户 2026-09-24 第四轮）
// ----------------------------------------------------------------------------
// 用户原话：「不管是移动爱家还是移动公众，怎么卡片中的当前动作后面的字变这么大看，
//            调整下，大小恢复成跟"当前动作"一样大，颜色不用变」
// 根因（外部事实源=浏览器字号继承规则）：值 <span> 未声明 font-size ⇒ 继承 .account-card
// 正文的 14px，而「当前动作:」标签写死 11.5px。天翼云卡片外层另有 font-size:12px 兜底，
// 所以那一张只差 0.5px、肉眼难以察觉 —— 这也解释了用户为什么只提了另两个平台。
// ============================================================================
group('组 19 · 卡片「当前动作」文字字号与「当前动作」标签一致');

test('三平台「当前动作」后的动作文字必须显式 11.5px，不得继承卡片正文放大的字号', () => {
  // 取 marker 所在 <span> 的完整开始标签
  const openTagEndingAt = (src, marker) => {
    const i = src.indexOf(marker);
    if (i < 0) return null;
    const start = src.lastIndexOf('<span', i);
    const end = src.indexOf('>', i);
    return (start < 0 || end < 0) ? null : src.slice(start, end + 1);
  };
  const sizeOf = (tag) => {
    const m = /font-size:\s*([\d.]+)px/.exec(tag || '');
    return m ? parseFloat(m[1]) : null;
  };

  const cases = [
    ['移动爱家（ydpc）', 'title="${escapeHtml(view.actionText || \'\')}"'],
    ['移动公众（ecloud）', 'title="${escapeHtml(actionText)}"'],
    ['天翼云（ctyun）', 'id="acc-hb-text-'],
  ];
  for (const [name, marker] of cases) {
    const tag = openTagEndingAt(appJs, marker);
    assert.ok(tag, `${name} 卡片定位不到「当前动作」的动作文字 span（结构已变，请同步本断言）`);
    assert.ok(
      sizeOf(tag) === 11.5,
      `${name} 卡片「当前动作」后的动作文字必须显式 font-size: 11.5px（与标签同号）。`
      + '不声明就会继承卡片正文的 14px —— 用户看到的就是「字变这么大」。实测开始标签: '
      + tag.replace(/title="[^"]*"/, 'title="…"')
    );
  }

  // 对照项：标签侧三处都仍是 11.5px，防止"把标签也一起改大"来糊弄本断言
  const labelHits = appJs.match(
    /<span style="flex-shrink: 0; font-size: 11\.5px; color: (?:#64748b|var\(--text-muted\));">当前动作:<\/span>/g
  ) || [];
  assert.ok(
    labelHits.length === 3,
    `三平台的「当前动作:」标签都必须保持 11.5px，现匹配到 ${labelHits.length} 处`
  );
});

// ============================================================================
// 组 20 · 例行日志折叠必须"跨干扰项收敛"（用户 2026-09-25 第五轮）
// ----------------------------------------------------------------------------
// 用户原话 ①：「移动公众的这个保活日志，是不是也应该加个重复标记，重复太多次了」
// 用户原话 ②：「移动爱家这个日志也还是很重复 … progress hb_sent= 后面的不管咋变化，
//              都属于同一种类型，不用重复日志，显示最新的，然后后面 x 几就行」
//
// 真机回放证据（把 data/logs 的 2 万多条**真实**日志按原顺序喂进真的 ingestLogEntry）：
//   ① 第五轮根因：旧实现「遇到同 source 的非同类日志就中断向前搜索」，progress 被正常日志
//      打断一次就新起一条 ⇒ 同源同账号的 progress 一度 21 条（x89 / x49 / x41 …）。
//   ② 第六轮根因：改成"向前扫 300 条窗口"后**仍会溢出** —— 一轮巡检里多账号 progress/心跳
//      能插入上千条日志，窗口外的上一条就找不到 ⇒ 另起一条从 x1 重算。
//      回放里「分层巡检结果」裂成 x190 + x37 两条，正是这个原因。
//   ⇒ 现在改为按折叠键查 routineFoldIndex（O(1) 命中），窗口大小不再影响正确性。
// 而用户看到的"x3353、x3354 … 铺一屏"另有其因：前端把服务端**每次重连都会重发**的
// 最近 80 条历史无条件 append，每条都带着"当时那一刻"的 xN 快照（见组 21）。
// 所以本组用**行为断言**（真跑折叠函数），而不是扫源码字面量。
// ============================================================================
group('组 20 · 例行日志折叠：跨干扰项收敛为一条 + xN，且不依赖扫描窗口');

/** 按大括号配平，从任意源码文本里抽出整个函数体（跨行正则不可靠，见文件头 CRLF 说明） */
function extractFunctionFrom(src, name) {
  const i = src.indexOf('function ' + name + '(');
  assert.ok(i > -1, `无法定位函数 ${name}（结构已变，请同步本断言）`);
  const j = src.indexOf('{', i);
  let depth = 0;
  for (let k = j; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}') { depth--; if (depth === 0) return src.slice(i, k + 1); }
  }
  assert.fail(`${name} 的大括号不平衡，无法抽取`);
}

/** 抽出 server.js 里的顶层 const（用于拿到例行日志模式表与扫描窗口常量） */
function extractServerConst(name) {
  const re = new RegExp('(?:const|let)\\s+' + name + '\\s*=[\\s\\S]*?;');
  const m = server.match(re);
  assert.ok(m, `无法从 server.js 抽取常量 ${name}`);
  return m[0];
}

/** 造一套"真 ingestLogEntry + 独立内存数组/折叠索引"的沙箱（每个场景一套，互不污染） */
function makeFoldHarness() {
  const code = [
    extractFunctionFrom(server, 'normalizeRoutineDigits'),
    extractServerConst('ROUTINE_MESSAGE_PATTERNS'),
    extractFunctionFrom(server, 'routineFoldKey'),
    extractServerConst('routineFoldIndex'),
    extractFunctionFrom(server, 'routineFoldIndexKey'),
    extractFunctionFrom(server, 'isHeartbeatOrRoutine'),
    extractFunctionFrom(server, 'ingestLogEntry'),
  ].join('\n');

  const logs = [];
  const sseClients = new Set();
  let tick = 0;
  const clock = () => {
    const n = tick++;
    return `2026-09-25 00:${String(Math.floor(n / 60) % 60).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
  };
  // eslint-disable-next-line no-new-func
  const api = new Function(
    'logs', 'sseClients', 'canUserSeeLog', 'getBeijingTimeString',
    `${code}\nreturn { ingestLogEntry, routineFoldIndex };`
  )(logs, sseClients, () => true, clock);

  return {
    logs,
    routineFoldIndex: api.routineFoldIndex,
    ingest: (source, accountName, message, level = 'info') =>
      api.ingestLogEntry({
        id: `log_${logs.length + 1}_${tick}`,
        timestamp: clock(),
        source, message, level, accountName,
        platform: 'ydpc', repeatCount: 1,
      }),
    find: (needle) => logs.filter((l) => String(l.message).includes(needle)),
  };
}

test('行为：progress 心跳夹在其它同源/他源日志之间，也必须收敛为 1 条（锁死"一长串 xN"）', () => {
  const h = makeFoldHarness();
  const progress = (k) =>
    `[ZTE样本主号] progress hb_sent=${100 + k * 10} hb_recv=${400 + k * 10} data=2 left=${900 - k * 10}s`;
  for (let k = 0; k < 5; k++) {
    h.ingest('CAGRAW', 'ZTE样本主号', progress(k));                     // 例行心跳指标
    h.ingest('CAGRAW', 'ZTE样本主号', '[ZTE样本主号] 💓 SOHO 心跳保持成功');  // **同源**干扰项
    h.ingest('SOHO', 'ZTE样本主号', '[ZTE样本主号] 隧道建立完成');            // **他源**干扰项
  }

  const prog = h.find('progress hb_sent=');
  assert.strictEqual(
    prog.length, 1,
    `progress 必须收敛成 1 条，实际 ${prog.length} 条 —— 又回到了"x11、x12、x13 一长串"的老样子`
  );
  assert.strictEqual(prog[0].repeatCount, 5, `xN 必须累计全部 5 次，实际 x${prog[0].repeatCount}`);
  assert.ok(
    prog[0].message.includes('hb_sent=140'),
    '折叠后必须显示**最新**一条的文本（用户原话：显示最新的，然后后面 x 几就行）'
  );

  const hb = h.find('SOHO 心跳保持成功');
  assert.strictEqual(hb.length, 1, '同源心跳干扰项自身也应折叠为 1 条');
  assert.strictEqual(hb[0].repeatCount, 5, '干扰项的 xN 也必须正常累计');
  assert.ok(!hb[0].message.includes('progress'), '不同类的例行日志之间绝不允许互相折叠');
});

test('行为：移动公众「L1 探针 / L2 登记 / 分层巡检」这类只有数字在变的日志必须收敛 + xN', () => {
  const h = makeFoldHarness();
  const acc = '公众样本账号';
  for (let k = 1; k <= 4; k++) {
    h.ingest('ECLOUD', acc, `[${acc}] L1 账号态探针通过（HTTP 层探针 ≠ 云电脑不会被关机）`);
    h.ingest('ECLOUD', acc,
      `[${acc}] 📊 分层巡检结果 · L1 账号态: 🟢 通过（累计 ${k} 次） · L2 桌面登记: 累计 ${k} 台成功`
      + ' · 说明: L1/L2 是 HTTP 层探针，成功不代表云电脑不会被关机');
    h.ingest('ECLOUD', acc, `[我的电脑] L2 桌面登记成功 · 在线时长 33小时${k}分1秒`);
    h.ingest('System', acc, '[系统] 与保活无关的事件');  // 干扰项
  }

  const probe = h.find('账号态探针通过');
  const layers = h.find('分层巡检结果');
  const reg = h.find('桌面登记成功');
  assert.strictEqual(probe.length, 1, `L1 探针应折叠为 1 条，实际 ${probe.length} 条（用户报障的正是这一幕）`);
  assert.strictEqual(layers.length, 1, `分层巡检结果应折叠为 1 条，实际 ${layers.length} 条`);
  assert.strictEqual(reg.length, 1, `L2 桌面登记应折叠为 1 条，实际 ${reg.length} 条`);
  assert.strictEqual(probe[0].repeatCount, 4, `L1 探针应为 x4，实际 x${probe[0].repeatCount}`);
  assert.strictEqual(layers[0].repeatCount, 4, `分层巡检应为 x4，实际 x${layers[0].repeatCount}`);
  assert.ok(layers[0].message.includes('累计 4 次'), '必须显示最新一轮的数字，而不是第一轮的');
});

test('行为：同类例行日志之间插入上千条无关日志，仍必须折成同一条（锁死"窗口溢出就另起一条"）', () => {
  const h = makeFoldHarness();
  const acc = 'ZTE样本主号';
  const progress = (k) => `[${acc}] progress hb_sent=${k * 10} hb_recv=${300 + k} data=1 left=${900 - k}s`;

  // 真机上一轮巡检里多账号心跳能插入上千条日志；这里每轮灌 400 条噪音，把旧的"向前扫 300 条"窗口撑爆
  for (let round = 1; round <= 3; round++) {
    h.ingest('CAGRAW', acc, progress(round));
    for (let n = 0; n < 400; n++) {
      h.ingest('SOHO', `噪音机${n}`, `[噪音机${n}] 隧道建立完成 #${round}-${n}`);
    }
  }

  const prog = h.find('progress hb_sent=');
  assert.strictEqual(
    prog.length, 1,
    `中间夹了 1200 条无关日志后 progress 仍必须只有 1 条；实际 ${prog.length} 条 —— 又回到"窗口一溢出就另起一条、各自从 x1 重算"`,
  );
  assert.strictEqual(prog[0].repeatCount, 3, `xN 必须连续累计到 3，实际 x${prog[0].repeatCount}`);
  assert.ok(prog[0].message.includes('hb_sent=30'), '必须显示最新一条的文本');
});

test('行为（护栏）：level 不同 / source 不同 / 非例行消息 绝不允许被折叠', () => {
  const h = makeFoldHarness();
  const probeMsg = '[A] L1 账号态探针通过（HTTP 层探针 ≠ 云电脑不会被关机）';

  h.ingest('ECLOUD', 'A', probeMsg, 'info');
  h.ingest('ECLOUD', 'A', probeMsg, 'error');
  assert.strictEqual(
    h.find('账号态探针通过').length, 2,
    'level 不同的同名日志不得互相折叠 —— 否则真实告警会被折进正常运行记录里被"吃掉"'
  );

  h.ingest('SOHO', 'A', '[A] 💓 心跳保持成功');
  h.ingest('MQTT', 'A', '[A] 💓 心跳保持成功');
  assert.strictEqual(
    h.find('心跳保持成功').length, 2,
    '不同 source 的同文本日志不得折叠 —— 三平台日志必须各自成流'
  );

  h.ingest('ECLOUD', 'A', '[A] 添加移动公众账号失败: CredentialMissing 缺少凭据 #1');
  h.ingest('ECLOUD', 'A', '[A] 添加移动公众账号失败: CredentialMissing 缺少凭据 #2');
  assert.strictEqual(
    h.find('缺少凭据').length, 2,
    '非例行消息不得因"只差一个数字"就被折叠掉 —— 那是在丢取证信息'
  );
});

test('静态：例行折叠必须走 routineFoldIndex 查表，不得退回"向前扫固定窗口"', () => {
  assert.ok(
    !/视为新一轮/.test(server) && !/isProgressMsg/.test(server),
    '旧的"每个间断点新起一条"逻辑必须已删除 —— 它正是 progress 日志"怎么看都还在重复"的根因'
  );

  assert.ok(
    /const routineFoldIndex = new Map\(\)/.test(server),
    '必须建立"折叠键 → 条目"的索引（O(1) 命中上一轮那条）'
  );
  assert.ok(
    !/ROUTINE_FOLD_SCAN_WINDOW/.test(server),
    '不得再依赖"向前扫固定窗口" —— 真机回放证明窗口会被密集日志挤爆，同类日志因此裂成两条（x190 + x37）'
  );

  const i = server.indexOf('const foldKey = routineFoldKey(source, message);');
  assert.ok(i > -1, '例行日志折叠必须统一走 routineFoldKey（不得再只认 progress）');
  const end = server.indexOf('const updatePayload = { ...prev, isUpdate: true };', i);
  const foldBlock = server.slice(i, end > -1 ? end : i + 2000);
  assert.ok(
    /routineFoldIndex\.get\(foldIndexKey\)/.test(foldBlock),
    '必须按折叠索引键取值命中上一轮那条，而不是线性回溯扫描'
  );
  assert.ok(
    !/\bbreak;/.test(foldBlock),
    '例行折叠不得用 break 打断搜索（一旦用 break，第一个干扰项就会中断匹配 → 日志重新分片）'
  );
  assert.ok(
    /logs\.indexOf\(prev\)/.test(foldBlock),
    '索引里可能残留已被淘汰的陈旧条目，命中后必须验明真身仍在内存数组里'
  );

  const patIdx = server.indexOf('ROUTINE_MESSAGE_PATTERNS = [');
  assert.ok(patIdx > -1, '找不到例行日志模式表 ROUTINE_MESSAGE_PATTERNS');
  const patBlock = server.slice(patIdx, server.indexOf('];', patIdx) + 2);
  for (const p of ['分层巡检结果', '桌面登记成功', '账号态探针通过', 'progress hb_sent=']) {
    assert.ok(patBlock.includes(`'${p}'`), `例行模式表必须覆盖「${p}」（否则这类周期性汇报每轮都会新增一行）`);
  }
});

test('悬停可见完整文本：两平台「上次保活 / 周期」行必须挂 title，且由纯文本工具生成', () => {
  assert.ok(/function htmlToPlainTitle\(/.test(appJs), '缺少"渲染片段 → title 纯文本"的工具函数');
  assert.ok(/const timeLineFull = htmlToPlainTitle\(/.test(appJs), '移动爱家时间行必须生成纯文本 title');
  assert.ok(
    /title="\$\{escapeHtml\(timeLineFull\)\}"/.test(appJs),
    '移动爱家「上次保活: …」行必须挂 title —— 否则被 ellipsis 截断后无处可看'
  );
  assert.ok(/const lastTextFull = htmlToPlainTitle\(/.test(appJs), '移动公众时间行必须生成纯文本 title');
  assert.ok(
    /title="\$\{escapeHtml\(lastTextFull\)\}"/.test(appJs),
    '移动公众「上次保活: …」行必须挂 title'
  );

  // 行为：把工具函数抽出来真跑（去标签 + 实体还原，避免悬停看到 &amp; 乱码）
  // eslint-disable-next-line no-new-func
  const htmlToPlainTitle = new Function(
    `${extractFunctionFrom(appJs, 'htmlToPlainTitle')}\nreturn htmlToPlainTitle;`
  )();
  assert.strictEqual(
    htmlToPlainTitle('上次保活: <b style="color: #0f172a;">5 分前</b> · 周期: <b>10 分钟</b> · 距下次 <b>5 分</b>'),
    '上次保活: 5 分前 · 周期: 10 分钟 · 距下次 5 分',
    'title 必须是去掉标签后的纯文本'
  );
  assert.strictEqual(
    htmlToPlainTitle('a &amp; b'), 'a & b',
    '实体必须先还原 —— 否则 escapeHtml 会二次转义，悬停看到 &amp;amp;'
  );
});

// ============================================================================
// 组 21 · 客户端日志渲染必须幂等（用户 2026-09-25 第六轮）
// ----------------------------------------------------------------------------
// 用户原话：「移动爱家的保活提示，还是没有合并啊。progress hb_sent= 后面有区别就不合并了，
//            建议直接按 progress hb_sent= 作为标记，合并」「移动公众的也一样」
//
// 证据链（先回放真实日志证明服务端是对的，再定位到服务端之外的渲染层）：
//   · 把 2 万多条**真实**日志按原顺序喂进真的 ingestLogEntry ⇒ 内存里 progress hb_sent=
//     **只有 1 条**（x6696，说明服务端折叠完全正常）。
//   · 而用户屏幕上同一件事有几十行、xN 逐个递增（x3353 / x3354 / … / x3362）。
//   ⇒ 重复是**渲染层**造出来的：服务端每次 SSE 连接都会重发最近 80 条历史，
//     旧前端把"非 isUpdate 分支"写成无条件 appendChild/push ⇒ 每重连一次就把同一批日志
//     再画一遍，且每条都带着"当时那一刻"的 xN 快照，于是铺出一串 x3353…x3362。
// ============================================================================
group('组 21 · 客户端日志渲染：历史重发必须幂等（同一件事只留一行）');

test('行为：同一 id 的历史重发 10 次（计数 3353…3362），内存列表必须只剩 1 条且显示最新计数', () => {
  // eslint-disable-next-line no-new-func
  const upsertLogList = new Function(
    `${extractFunctionFrom(appJs, 'logLineKey')}\n${extractFunctionFrom(appJs, 'upsertLogList')}\nreturn upsertLogList;`
  )();

  const list = [];
  // 服务端每次重连重发历史时，同一条折叠日志的 xN 会推进 —— 这正是用户截图里的那一串
  for (let k = 3353; k <= 3362; k++) {
    upsertLogList(list, {
      id: 'log_7783', timestamp: '2026-09-25 09:00:00', source: 'CAGRAW', platform: 'ydpc',
      accountName: 'ZTE样本主号', level: 'info', repeatCount: k,
      message: `[ZTE样本主号] progress hb_sent=${k} hb_recv=300 data=1 left=890s`,
    });
  }

  assert.strictEqual(
    list.length, 1,
    `重发 10 次后必须只剩 1 条，实际 ${list.length} 条 —— 这就是"x3353、x3354 … 铺满一屏"的来源`
  );
  assert.strictEqual(list[0].repeatCount, 3362, '必须保留**最新**快照的计数');
  assert.ok(list[0].message.includes('hb_sent=3362'), '必须展示最新文本，而不是第一次重发时的旧文本');

  // 不同 id 的正常日志仍必须各自保留（幂等 ≠ 把所有日志合成一条）
  upsertLogList(list, {
    id: 'log_7784', timestamp: '2026-09-25 09:00:01', source: 'ECLOUD', platform: 'ecloud',
    accountName: '公众样本账号', level: 'info', repeatCount: 1, message: '[公众样本账号] L1 账号态探针通过',
  });
  assert.strictEqual(list.length, 2, '不同 id 的日志不得被合并');
});

test('行为：无 id 的日志按"来源+平台+账号+文本"兜底去重', () => {
  // eslint-disable-next-line no-new-func
  const upsertLogList = new Function(
    `${extractFunctionFrom(appJs, 'logLineKey')}\n${extractFunctionFrom(appJs, 'upsertLogList')}\nreturn upsertLogList;`
  )();
  const list = [];
  const item = { source: 'System', platform: 'ctyun', accountName: '', message: '同一条系统消息' };
  upsertLogList(list, item);
  upsertLogList(list, { ...item });
  assert.strictEqual(list.length, 1, '无 id 时也必须按合成键去重');
  upsertLogList(list, { ...item, message: '另一条系统消息' });
  assert.strictEqual(list.length, 2, '文本不同则是另一条');
});

test('静态：SSE 的"新增"与"折叠更新"必须共用同一条幂等落盘路径', () => {
  assert.ok(/let renderedLogLines = new Map\(\)/.test(appJs), '必须有"行身份键 → 元素"的注册表');
  assert.ok(/function upsertLogLine\(logBox, item\)/.test(appJs), '必须有统一的 upsertLogLine');

  const sse = extractFunctionFrom(appJs, 'initLogStream');
  assert.ok(
    /upsertLogList\(allReceivedLogs, item\)/.test(sse),
    'SSE 收到日志后必须走幂等 upsert 入内存列表'
  );
  assert.ok(
    /upsertLogLine\(logBox, item\)/.test(sse),
    'SSE 收到日志后必须走统一的幂等落盘（新增与折叠更新同一条路径）'
  );
  assert.ok(
    !/logBox\.appendChild\(createLogLineElement\(item\)\)/.test(sse),
    '不得再在 SSE 里无条件 appendChild —— 服务端每次连接都重发最近 80 条历史，那会让日志整屏翻倍'
  );
  assert.ok(
    !/l\.source === item\.source && l\.accountName === item\.accountName/.test(appJs),
    '不得再用"同源同账号"当作同一条日志的判据 —— 它会把同源的其它条目误当成自己'
  );
  assert.ok(
    /renderedLogLines\.clear\(\)/.test(appJs),
    '整表重建 / 清空 / 退出登录时必须同步清空注册表，否则会残留指向已销毁节点的引用'
  );
});

// ============================================================================
// 组 22 · 移动公众卡片：栏目更名 / instanceId 悬停看全 / 运行状态徽章（诚实三态）
// ----------------------------------------------------------------------------
// 用户 2026-09-25 第七轮三条要求：
//   ① 监视板块（「握手与心跳监视」「保活监视」）里的主机名以 16px 渲染 —— 比周围
//      11 / 11.5 / 12px 明显偏大，用户点名「云电脑省侧部署包高阶版月报 / 8C16G版云电脑月包 /
//      我的电脑」这几台。根因（外部事实源=浏览器字号继承规则）：.account-card 与
//      .features-box 都**未声明 font-size** ⇒ 未写 font-size 的主机名落到**浏览器默认 16px**。
//   ② 「移动公众 保活监视 · 分层明细见日志」只留「移动公众 保活监视」。
//   ③「名下云电脑」→「名下云主机」；instanceId 整行省略 + 悬停看全文；
//      右侧补「运行中 / 已关机」徽章（与移动爱家「名下云主机」列表一致）。
//
// ③ 的状态真源：服务端 POST /user/getDesktopStatus 的 resourceStatus
//      → desktop_list.normalize_power_state() → on / off / unknown
// **诚实性红线**：unknown 绝不能渲染成「已关机」——把"不知道"说成"已关机"，
// 会让用户以为机器掉了，比不显示状态更坏。
// ============================================================================
group('组 22 · 移动公众卡片：栏目更名 / instanceId 悬停看全 / 运行状态徽章（诚实三态）');

test('监视板块的主机名必须显式声明 12px（不得继承 16px 浏览器默认）', () => {
  const cases = [
    ['移动爱家监视行', 'vmName'],
    ['移动公众监视行', 'name'],
  ];
  for (const [label, expr] of cases) {
    const re = new RegExp(
      `<span style="font-size: 12px; font-weight: 700; color: (?:#0f172a|var\\(--text-main\\));[^"]*">\\$\\{escapeHtml\\(${expr}\\)\\}</span>`,
      'g'
    );
    const hits = appJs.match(re) || [];
    assert.strictEqual(
      hits.length, 2,
      `${label}：降级分支与正常分支都必须显式声明 font-size: 12px，实际 ${hits.length} 处` +
      '（不给字号就会继承浏览器默认 16px，正是用户看到的"字体偏大"）'
    );
  }
  // 反向：不得再出现"没写 font-size 的主机名 span"（就是本次要修的那种写法）
  const raw = appJs.match(
    /<span style="font-weight: 700; color: (?:#0f172a|var\(--text-main\)); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">\$\{escapeHtml\((?:vmName|name)\)\}<\/span>/g
  ) || [];
  assert.strictEqual(raw.length, 0, `监视行主机名不得再出现未声明字号的写法，实际 ${raw.length} 处`);
});

test('三平台栏目名统一为「名下云主机」（全仓不得再出现旧名）', () => {
  const cardFn = extractFunctionFrom(appJs, 'buildAccountCardElement');
  const ecStart = cardFn.indexOf('if (isEcloud) {');
  const ecEnd = cardFn.indexOf('if (isYdpc) {');
  assert.ok(ecStart > -1 && ecEnd > ecStart, '无法定位移动公众卡片分支（结构已变，请同步本断言）');
  const ecCard = cardFn.slice(ecStart, ecEnd);

  assert.ok(ecCard.includes('名下云主机 ('), '移动公众列表标题必须为「名下云主机 (N台)」');
  assert.ok(
    !ecCard.includes('名下云电脑'),
    '移动公众卡片不得再出现旧栏目名 —— 用户要求与移动爱家统一为「名下云主机」'
  );
  // 监视板块的降级文案也必须跟上，否则同一平台两处叫法不一致
  const monFn = extractFunctionFrom(appJs, 'buildEcloudDesktopMonitorHtml');
  assert.ok(!monFn.includes('名下云电脑'), '移动公众监视板块的降级文案也必须改成「名下云主机」');

  // 【2026-09-25·第七轮补】用户追加：天翼云卡片也必须统一。
  // 本组由"只改移动公众"升级为**全平台口径统一** —— 旧栏目名不得再出现在任何用户可见文案里。
  // ⚠️ 扫描走 stripComments，但**模板串内部的 HTML 注释剥不掉**（它算字符串内容）⇒
  //    源码注释里也一律不得复述旧名，否则这条断言会红在自己写的说明上（回归网教训 6c）。
  assert.ok(
    !/名下云电脑/.test(stripComments(appJs)),
    '旧栏目名已全平台废弃：三张卡片（天翼云 / 移动爱家 / 移动公众）都不得再出现它'
  );
  assert.ok(
    /名下云主机 \(\$\{dList\.length\}台\)/.test(appJs),
    '天翼云卡片标题必须同步更名为「名下云主机 (N台)」（该串同时锁住"确实改到了天翼云那一处"）'
  );
  // 静态页面的用户可见文案同样要跟上（HTML 注释先剥掉，避免说明性注释误伤）
  assert.ok(indexHtml.length > 0, '无法读取 app/static/index.html（结构已变，请同步本断言）');
  assert.ok(
    !/名下云电脑/.test(indexHtml.replace(/<!--[\s\S]*?-->/g, '')),
    'index.html 的用户可见文案（通知说明等）也必须统一为「名下云主机」'
  );
});

test('instanceId 整行必须可省略且悬停可见全文', () => {
  const cardFn = extractFunctionFrom(appJs, 'buildAccountCardElement');
  const ecCard = cardFn.slice(cardFn.indexOf('if (isEcloud) {'), cardFn.indexOf('if (isYdpc) {'));
  assert.ok(
    /const iidLineText = `instanceId: \$\{iid \|\| '—'\}`;/.test(ecCard),
    'instanceId 行文本必须先抽成变量（title 与正文必须同源，不能一处截断一处写死）'
  );
  assert.ok(
    /title="\$\{escapeHtml\(iidLineText\)\}"[\s\S]{0,220}?text-overflow: ellipsis;[\s\S]{0,80}?>\$\{escapeHtml\(iidLineText\)\}<\/div>/.test(ecCard),
    'instanceId 行必须整行 ellipsis 截断 + title 挂完整文本（鼠标移上去能看到完整 ID）'
  );
});

test('运行状态徽章：on/off/unknown 三态必须如实渲染（unknown 绝不当成已关机）', () => {
  const cardFn = extractFunctionFrom(appJs, 'buildAccountCardElement');
  const ecCard = cardFn.slice(cardFn.indexOf('if (isEcloud) {'), cardFn.indexOf('if (isYdpc) {'));

  assert.ok(
    /powerState === 'on'[\s\S]{0,200}运行中<\/span>/.test(ecCard),
    'powerState=on 必须渲染「运行中」徽章'
  );
  assert.ok(
    /powerState === 'off'[\s\S]{0,200}已关机<\/span>/.test(ecCard),
    'powerState=off 必须渲染「已关机」徽章'
  );
  assert.ok(
    /状态未知/.test(ecCard),
    'powerState=unknown 必须如实渲染「状态未知」，不得静默或退化成「已关机」'
  );
  assert.ok(
    /badge-online/.test(ecCard) && /badge-offline/.test(ecCard),
    '两枚徽章必须复用既有 badge-online / badge-offline 样式（与移动爱家视觉一致）'
  );

  // 后端：状态真源必须真的取回来并归一，且侧车把三态下发给前端
  const sidecar = read('app/ecloud_engine/sidecar.py');
  assert.ok(
    /"powerState":\s*desktop_list_mod\.normalize_power_state\(/.test(sidecar),
    '侧车 desktop.list 必须把归一后的 powerState 逐台下发给前端'
  );
  assert.ok(
    /"resourceStatus":\s*raw_status/.test(sidecar),
    '侧车必须同时保留服务端原始 resourceStatus（便于排查对不上的新枚举）'
  );
  assert.ok(
    /desktop_list_mod\.get_desktop_status\(s\["http"\], desktops\)/.test(sidecar),
    '侧车必须真的调用 getDesktopStatus 取运行状态（不得只回填占位值）'
  );
  // 状态是增量信息：查询失败只能降级为 unknown，不得把整个列表拉挂
  assert.ok(
    /except Exception as e:[\s\S]{0,120}log\.warning\([\s\S]{0,160}\n/.test(sidecar),
    '状态查询失败必须降级（try/except + warning），不得让 desktop.list 整体失败'
  );

  const dl = read('app/ecloud_engine/desktop_list.py');
  assert.ok(/def normalize_power_state\(/.test(dl), 'desktop_list 必须提供唯一的电源状态归一化入口');
  assert.ok(
    /if not s:\s*\n\s*return "unknown"/.test(dl),
    '空状态必须归到 unknown（不得猜成 off）'
  );
  assert.ok(
    /return "unknown"\s*$/.test(dl.trim()) || /return "unknown"/.test(dl),
    '归一化必须存在 unknown 兜底分支'
  );
  // 唯一判定入口：旧的"内联白名单"必须已被移除，否则两处判定早晚不一致
  assert.ok(
    !/st\.lower\(\) in \("running", "active", "available", "1", "on", "up"\)/.test(dl),
    'select_running_desktop 不得再内联一份白名单 —— 判定必须统一走 normalize_power_state'
  );
});

// ============================================================================
// 组 23 · 底座闸门（G1）：判定必须可执行、且"不支持"时真的拒绝拨号
// ----------------------------------------------------------------------------
//   底座闸门：SCG / ZTE / ERROR 三分类互斥一次判定，自动查底座、无手选。
//
//   【要修的既有缺陷】`vm.vendor` 在本组之前**只用于界面展示**，没有任何执行路径
//   读过它 —— 于是一台底座为 SCG 的机器每轮仍被 ZTE 握手盲拨；而 getFirmAuth 抛错时
//   旧代码还会按 vmName/skuName 里的"家庭"等字样**猜**一个底座（猜不出就默认 ZTE）。
//
//   本组要求：
//     ① 判定收敛到一个**纯函数**（可单独调用、零网络零凭据），不得散落在业务代码里；
//     ② `spuCode`（官方口径，不随开关机漂移）优先于 firm-auth —— 后者会把一台
//        空闲的 ZTE 机器误判成 SCG（cagIp 只在机器拉起后才下发）；
//     ③ 两级信号都不足 → UNKNOWN，**拒绝猜测**；
//     ④ 闸门判定为"不支持"时，保活轮与开机路径都必须真的**不拨号**；
//     ⑤ 纯函数层不得引入任何凭据 / 指纹 / 网络 / 依赖。
// ============================================================================
group('组 23 · 底座闸门（G1）：纯函数判定 + 不支持时必须拒绝拨号');

const productRouteCode = stripComments(read('app/ydpc/product_route.js'));
// eslint-disable-next-line global-require
const productRoute = require(path.join(ROOT, 'app/ydpc/product_route.js'));

test('底座判定必须收敛到纯函数层 product_route.js，且不得有依赖 / 网络 / 凭据', () => {
  // 注意：必须用 __dirname 直接读，**不能走 read('tests/...')** —— 变异验证的沙箱
  // 刻意不拷贝 tests/ 目录（CTYUN_TEST_ROOT 指向沙箱），走 ROOT 拼路径会 ENOENT 崩溃，
  // 而"崩溃"会被变异判据算作 BROKEN，直接把整轮变异验证拖垮。
  const syntaxCheckSrc = fs.readFileSync(path.join(__dirname, 'syntax_check.js'), 'utf8');
  assert.ok(/app\/ydpc\/product_route\.js/.test(syntaxCheckSrc), 'product_route.js 必须登记进语法闸门的 FILES 清单');
  assert.ok(
    /require\(\s*'\.\/product_route'\s*\)/.test(ydpcCode),
    'ydpc_client.js 必须 require 本地的 product_route 纯函数层（判定不得就地散写）'
  );
  assert.ok(
    !/require\s*\(/.test(productRouteCode),
    'product_route.js 必须是零依赖纯函数层 —— 出现 require 意味着它开始承担 I/O 职责'
  );
  assert.ok(
    !/rejectUnauthorized|sc-user-|SC_RSA_PK|cdpsdk-server|createConnection|https?\.request/.test(productRouteCode),
    'product_route.js 不得出现任何凭据 / 伪造身份指纹 / TLS 开关 / 网络调用'
  );
  assert.ok(
    !/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/.test(productRouteCode),
    'product_route.js 不得硬编码任何 IP —— DNS 才是唯一正确入口'
  );
});

test('行为：spuCode 必须优先于 firm-auth（后者会把空闲 ZTE 机器误判成 SCG）', () => {
  const { resolveVmRoute } = productRoute;

  // 误判陷阱：ZTE 机器在空闲/刚关机时 cagIp 为空，若 scAuthCode 非空，
  // 仅凭 firm-auth 会得出 SCG —— 这正是"每轮盲拨 ZTE 却显示 SCG"的来源。
  const trap = resolveVmRoute({ spuCode: 'zte-cloud-pc' }, { scAuthCode: 'ABC', cagIp: '' });
  assert.strictEqual(trap.kind, 'ZTE', `spuCode=zte-cloud-pc 必须压过 firm-auth 的 SCG 误判，实际 ${trap.kind}`);
  assert.strictEqual(trap.supported, true, 'ZTE 底座必须被标记为受支持');
  assert.strictEqual(trap.source, 'spuCode', '该判定必须记明来自 spuCode，便于日志溯源');

  assert.strictEqual(resolveVmRoute({}, { cagIp: '10.0.0.1' }).kind, 'ZTE', '缺 spuCode 时回退 firm-auth：有 cagIp 即 ZTE');
  assert.strictEqual(resolveVmRoute({}, { vmUserName: 'u' }).kind, 'ZTE', '缺 spuCode 时回退 firm-auth：有 vmUserName 即 ZTE');
  assert.strictEqual(resolveVmRoute({ spuCode: 'sc-cloud-pc' }, { cagIp: '10.0.0.1' }).kind, 'SCG', 'spuCode 命中 SCG 必须判 SCG');

  const scg = resolveVmRoute({}, { scAuthCode: 'X', cagIp: '' });
  assert.strictEqual(scg.kind, 'SCG', '无 spuCode + scAuthCode 非空且 cagIp 为空 → SCG');
  assert.strictEqual(scg.supported, true, 'SCG 通道已实现（app/ydpc/scg_keepalive.js）⇒ 必须标为受支持');

  const unknown = resolveVmRoute({}, {});
  assert.strictEqual(unknown.kind, 'UNKNOWN', '两级信号都不足 → UNKNOWN');
  assert.strictEqual(unknown.supported, false, 'UNKNOWN 不得被当成"可以试试"，必须标为不受支持');
  assert.ok(/拒绝猜测/.test(unknown.reason), `UNKNOWN 的原因必须写明"拒绝猜测"，实际: ${unknown.reason}`);
});

test('行为：闸门对"不支持"必须返回拒绝，对未判定必须放行（fail-open 防自我封锁）', () => {
  const { routeGate } = productRoute;
  assert.strictEqual(routeGate(null).allow, true, '从未判定过（null）必须放行：否则一次探测失败会把机器永久锁死');
  assert.strictEqual(routeGate(undefined).allow, true, 'undefined 同上');
  assert.strictEqual(routeGate({ kind: 'ZTE', supported: true }).allow, true, 'ZTE 必须放行');
  const denied = routeGate({ kind: 'SCG', supported: false, reason: 'scAuthCode 非空' });
  assert.strictEqual(denied.allow, false, 'SCG 必须被闸门拒绝');
  assert.ok(denied.reason.length > 0, '拒绝必须带可读原因，不能只返回一个 false');
  assert.strictEqual(routeGate({ kind: 'UNKNOWN', supported: false, reason: 'x' }).allow, false, 'UNKNOWN 必须被拒绝');
});

test('行为：重启后必须能从已持久化的 vendor 重建判定（否则闸门 fail-open，SCG 机被 ZTE 盲拨）', () => {
  const { routeFromPersistedVendor, routeGate } = productRoute;
  assert.strictEqual(
    typeof routeFromPersistedVendor, 'function',
    'product_route.js 必须导出 routeFromPersistedVendor（重建必须收敛到纯函数层）'
  );

  // 现场缺陷：判定的输入（vendor）落盘、结果（_route）不落盘 ⇒ 重启后闸门 fail-open。
  const zte = routeFromPersistedVendor('ZTE');
  assert.strictEqual(zte.kind, 'ZTE', 'vendor=ZTE 必须重建成 ZTE');
  assert.strictEqual(zte.supported, true, 'ZTE 重建后必须受支持 —— 不得把在正常保活的机器锁死');
  assert.strictEqual(routeGate(zte).allow, true, 'ZTE 重建后闸门必须放行');

  const scg = routeFromPersistedVendor('SCG');
  assert.strictEqual(scg.kind, 'SCG', 'vendor=SCG 必须重建成 SCG');
  assert.strictEqual(
    scg.supported, true,
    'SCG 通道已实现 ⇒ 重建后必须受支持（否则进程重启一次就把 SCG 机器永久锁死）'
  );
  assert.strictEqual(routeGate(scg).allow, true, 'SCG 重建后闸门必须放行（通道已实现，见 scg_keepalive.js）');

  const unknown = routeFromPersistedVendor('');
  assert.strictEqual(unknown.kind, 'UNKNOWN', '认不出的 vendor 必须判 UNKNOWN');
  assert.strictEqual(routeGate(unknown).allow, false, '认不出的 vendor 不得默认放行 —— 那正是盲拨的来源');
});

test('静态：refreshVms 必须对"无判定但有 vendor"的机器补一次重建（fail-open 空洞的机制性拦截）', () => {
  assert.ok(
    /if \(!vm\._route && vm\.vendor\)/.test(ydpcCode),
    'refreshVms 必须补重建：否则进程重启后 _route 永远 undefined，runCycle 里的闸门形同虚设'
  );
  assert.ok(
    /resolveVmRoute\(vm, null\)/.test(ydpcCode),
    '重建必须先尝试 spuCode（零网络权威信号，不依赖任何 HTTP 探测）'
  );
  assert.ok(
    /routeFromPersistedVendor\(vm\.vendor\)/.test(ydpcCode),
    'spuCode 不可用时必须回退纯函数 routeFromPersistedVendor，不得就地散写映射'
  );
});

test('接入点：保活轮与开机路径都必须在拨号前过闸门（且不再是名称猜测）', () => {
  const calls = (ydpcCode.match(/routeGate\s*\(/g) || []).length;
  assert.ok(calls >= 2, `闸门必须在保活轮与开机路径各过一道，实际 ${calls} 处`);
  assert.ok(
    /const gate = routeGate\(vm\._route \|\| null\);/.test(ydpcCode),
    '保活轮必须在 runCycle 内以 vm._route 过闸门（该处正是盲拨 ZTE 的发生地）'
  );
  assert.ok(
    /routeGate\(resolveVmRoute\(vmRef, firmAuth\)\)/.test(ydpcCode),
    '开机路径必须在 cag_boot 之前用**刚取到的** firmAuth 现算并过闸门'
  );
  assert.ok(
    !/\/深信服\|家庭\|SCG\/i/.test(ydpcCode),
    'refreshVms 不得再按 vmName/skuName 的名称字样猜测底座 —— 那是猜，不是判定'
  );
  assert.ok(
    /probeFailed && route\.kind === 'UNKNOWN'/.test(ydpcCode),
    '探测通道本身失败且无信号时不得写入判定（否则瞬时故障会固化成永久拒绝）'
  );
  assert.ok(
    /vm\._lastFailureKind = 'none';/.test(ydpcCode),
    '每轮必须复位失败等级 —— 否则一次瞬时失败会永久挂在卡片上，把"如实"变成恒常误报'
  );
});

// ============================================================================
// 组 24 · 失败分级（G2）：tokenRetry / soft / hard 三分类必须真的分得开
// ----------------------------------------------------------------------------
//   失败三分类（软失败 / 硬失败 / 未执行）。要避免两个方向的错：
//     ① 把"维护窗口 / 时长耗尽 / 限流"当硬失败 → 一维护就整轮熔断（假故障）；
//     ② 把"会话失效"静默吞掉 → 明明重登一次就好，却一直不保活。
//   还有一条**顺序红线**：TLS/证书类必须先于"到期"被识别，否则
//   `CERT_HAS_EXPIRED`（证书真过期）会被"套餐到期"的规则吞成软失败。
// ============================================================================
group('组 24 · 失败分级（G2）：tokenRetry / soft / hard 三分类');

test('行为：错误串必须被分到正确的一档（含关键反例 CERT_HAS_EXPIRED）', () => {
  const { classifyZteError } = productRoute;
  const eq = (text, expect) => assert.strictEqual(
    classifyZteError(text), expect,
    `classifyZteError(${JSON.stringify(text)}) 应为 ${expect}，实际 ${classifyZteError(text)}`
  );

  // tokenRetry：会话 / token 失效 —— 重登一次即可自愈
  eq('CSAP 用户会话已失效 (1000100)', 'tokenRetry');
  eq('移动爱家登录失败 (code 4001)', 'tokenRetry');
  eq('用户未登录', 'tokenRetry');

  // soft：已知非致命 —— 只告警，绝不熔断
  eq('当前计费周期时长已用完', 'soft');
  eq('套餐已到期', 'soft');
  eq('平台正在维护中', 'soft');
  eq('云电脑处于已关机状态', 'soft');
  eq('too many requests', 'soft');

  // hard：TLS / DNS / 网络层 / 未知 —— 兜底
  eq('CERT_HAS_EXPIRED', 'hard');
  eq('UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'hard');
  eq('getaddrinfo ENOTFOUND gwyilian.ctyun.cn', 'hard');
  eq('fetch failed (ECONNRESET)', 'hard');
  eq('请求超时', 'hard');
  eq('未知的神秘错误 xyz', 'hard');
  eq('', 'hard');
  eq(null, 'hard');
  eq(undefined, 'hard');
});

test('行为：只有 hard 才应熔断（soft / tokenRetry 一律不熔断）', () => {
  const { shouldTripBreaker } = productRoute;
  assert.strictEqual(shouldTripBreaker('hard'), true, 'hard 必须熔断本轮');
  assert.strictEqual(shouldTripBreaker('soft'), false, 'soft 不得熔断 —— 否则一次维护窗口就变成假故障');
  assert.strictEqual(shouldTripBreaker('tokenRetry'), false, 'tokenRetry 不得熔断 —— 它的处理方式是重登重试');
});

test('接入点：保活轮必须按分级分流（重登重试 / 只告警 / 记异常）', () => {
  assert.ok(/const runWithGrade = async \(label, fn\)/.test(ydpcCode), '必须实现 runWithGrade 分级包装器');
  assert.ok(
    /if \(kind !== 'tokenRetry'\) return \{ kind, err: e1, retried: false \};[\s\S]{0,400}?await this\.login\(\)/.test(ydpcCode),
    'tokenRetry 必须真的重登一次再试（只分类不处理等于没做分级）'
  );
  assert.ok(/const hbFail = await runWithGrade\('SOHO 心跳'/.test(ydpcCode), 'SOHO 心跳必须走分级');
  assert.ok(/const cagFail = await runWithGrade\('CAG 握手'/.test(ydpcCode), 'CAG 握手必须走分级');
  assert.ok(/bump\('warn', `CAG 握手暂不可用\(软失败,不熔断\)/.test(ydpcCode), 'soft 必须走 warn 且文案写明"不熔断"');
  assert.ok(/bump\('error', `CAG 握手异常/.test(ydpcCode), 'hard 必须走 error');
});

// ============================================================================
// 组 25 · 诚实性不变量（G3）：双标志必须分离，keepaliveProven 恒为 false
// ----------------------------------------------------------------------------
//   两个概念必须**分成两个字段** ——
//     candidateAccepted  : 服务端接受过我们的动作（可以是真的）
//     desktopKeepaliveProven : 保活有效性是否被证明（硬编码 False）
//   理由是它自己的实测结论：响应被接受 ≠ 机器没被关机。
//
//   本项目的既有问题：诚实措辞只存在于散文注释里，**没有任何字段或断言锁住它**，
//   于是后人完全可以把"通道通了一次"顺势说成"保活已验证"而无人能拦。
//   本组把它固化为可执行不变量。
// ============================================================================
group('组 25 · 诚实性不变量（G3）：serverAccepted 与会话是否"被证明"必须分离');

test('静态：keepaliveProven 必须是字面量常量 false，不得被推导', () => {
  assert.ok(
    /keepaliveProven:\s*false\b/.test(ydpcCode),
    '必须显式给出 keepaliveProven 字段且为字面量 false'
  );
  assert.ok(
    !/keepaliveProven:\s*(?!\s*false\b)/.test(ydpcCode),
    'keepaliveProven 不得被赋成任何表达式 —— 它不是推导量，而是"本项目从未证明"的事实'
  );
  assert.ok(
    /serverAccepted:\s*!!\(this\.metrics/.test(ydpcCode),
    '必须另有 serverAccepted 字段承载"服务端接受过"这一（可为真的）事实'
  );
});

test('行为：无论服务端接受多少次、失败等级如何，keepaliveProven 都必须为 false', () => {
  const proto = loadYdpcHarness();
  const now = Date.now();
  const vm = {
    userServiceId: '7001', vmName: '西安A', vmStatus: '运行中', vmStatusCode: 1,
    keepaliveEnabled: true, lastKeepAliveAt: now - 30 * 1000
  };

  // ① 服务端大量接受过、且没有任何失败 —— 最"像成功"的场景
  const ctxOk = makeViewCtx(proto);
  ctxOk.metrics.successCount = 999;
  const okView = proto.describeVmKeepAlive.call(ctxOk, vm);
  assert.strictEqual(okView.serverAccepted, true, 'successCount>0 时 serverAccepted 必须为 true');
  assert.strictEqual(
    okView.keepaliveProven, false,
    'serverAccepted=true 只证明管道通，绝不能顺势变成"保活已被证明"'
  );

  // ② 服务端从未接受过
  const ctxNone = makeViewCtx(proto);
  ctxNone.metrics.successCount = 0;
  assert.strictEqual(proto.describeVmKeepAlive.call(ctxNone, vm).keepaliveProven, false, '恒 false');
  assert.strictEqual(proto.describeVmKeepAlive.call(ctxNone, vm).serverAccepted, false, '未接受过时必须为 false');

  // ③ 携带失败等级 / 路由判定时同样恒 false，且字段如实带出
  const ctxHard = makeViewCtx(proto);
  ctxHard.metrics.successCount = 5;
  const hardView = proto.describeVmKeepAlive.call(ctxHard, {
    ...vm, _lastFailureKind: 'hard', _lastFailureText: 'ECONNRESET', _route: { kind: 'ZTE', supported: true }
  });
  assert.strictEqual(hardView.keepaliveProven, false, '硬失败下更不可能"被证明"');
  assert.strictEqual(hardView.keepaliveProven, false, '同上');
  assert.strictEqual(hardView.failureKind, 'hard', 'failureKind 必须如实带出 runCycle 的分级结论');
  assert.strictEqual(hardView.routeKind, 'ZTE', 'routeKind 必须如实带出 G1 的底座判定');
});

test('行为：失败等级必须驱动基调（soft→warn / hard→error，且不得冒充"保活运行中"）', () => {
  const proto = loadYdpcHarness();
  const now = Date.now();
  const base = {
    userServiceId: '7002', vmName: '西安B', vmStatus: '运行中', vmStatusCode: 1,
    keepaliveEnabled: true, lastKeepAliveAt: now - 30 * 1000
  };

  const soft = proto.describeVmKeepAlive.call(makeViewCtx(proto), { ...base, _lastFailureKind: 'soft', _lastFailureText: '平台维护中' });
  assert.strictEqual(soft.tone, 'warn', `soft 应为 warn 基调（复用既有 🟠），实际 ${soft.tone}`);
  assert.ok(soft.actionText.includes('暂不可用'), `soft 的当前动作应写明通道不可用，实际: ${soft.actionText}`);

  const hard = proto.describeVmKeepAlive.call(makeViewCtx(proto), { ...base, _lastFailureKind: 'hard', _lastFailureText: 'ECONNRESET' });
  assert.strictEqual(hard.tone, 'error', `hard 应为 error 基调（复用既有 🔴），实际 ${hard.tone}`);
  assert.notStrictEqual(hard.actionText, '保活运行中', '真失败绝不能被渲染成"保活运行中"');

  // 未发生失败时不得无端降级（否则"如实"变成"永远报警"，一样是失真）
  const clean = proto.describeVmKeepAlive.call(makeViewCtx(proto), base);
  assert.strictEqual(clean.tone, 'ok', `无失败时应保持 ok，实际 ${clean.tone}`);

  // 底座闸门拒绝必须显式说出来 —— 否则会呈现成"在保活但没效果"，这是最失真的一种展示
  const gated = proto.describeVmKeepAlive.call(makeViewCtx(proto), {
    ...base, _route: { kind: 'SCG', supported: false, reason: 'spuCode=sc-cloud-pc' }
  });
  assert.strictEqual(gated.tone, 'warn', `底座不支持应为 warn 基调，实际 ${gated.tone}`);
  assert.ok(gated.actionText.includes('底座不支持'), `当前动作必须写明底座不支持，实际: ${gated.actionText}`);
  assert.ok(gated.actionText.includes('SCG'), `应带出具体底座，实际: ${gated.actionText}`);
  assert.strictEqual(gated.routeKind, 'SCG', 'routeKind 必须如实带出');
  assert.notStrictEqual(gated.actionText, '保活运行中', '被闸门拒绝的机器不得渲染成"保活运行中"');
});

// ============================================================================
// 组 26 · 地址族路由（G5）：内层主机决定数据面通道，不得一律走 raw
// ----------------------------------------------------------------------------
//   为什么值得单独立组：既有 zte_cag_raw.js 只实现了 IPv6 raw 路径，而它的
//   `ipv6ToBytes()` 遇到 IPv4 字面量会抛 `非法 IPv6 段` —— 那一抛发生在
//   `sock.on('data')` 回调里、**不在 Promise 链上**：既成为未捕获异常，又让返回的
//   Promise 一直挂到 15s 超时。于是这台机器的失败既不是 tokenRetry 也不是 soft/hard，
//   而是**绕过了 G2 失败分级**（无人接管）。
//
//   正确口径：地址族由 connectStr
//   解出的**内层主机字面量**决定，是「每台每次取材料」的属性，**不是账号属性** ——
//   官方同一次取材料会同时给 `-h`(IPv4) 与 `--hv6`(IPv6)，两条通道完全不同。
//     含 `:`          ⇒ raw ZTEC（50B 短头 + 220B blob，不升 TLS）
//     点分四段十进制   ⇒ TLS + CAGMux + raw SPICE（178B 长头 → 同 socket 升 TLS）
//     其余（空/主机名）⇒ 明确拒绝 —— 绝不"先按 raw 试一下"
// ============================================================================
group('组 26 · 地址族路由（G5）：内层主机决定数据面通道，不得一律走 raw');

const innerRouteOf = productRoute.resolveInnerRoute;
const isIpv4LiteralFn = productRoute.isIpv4Literal;

test('静态：判定必须收敛到纯函数，且 ydpc 必须在**拨号前**按 path 分流', () => {
  assert.strictEqual(typeof innerRouteOf, 'function', 'product_route.js 必须导出 resolveInnerRoute');
  assert.ok(/resolveInnerRoute/.test(ydpcCode), 'ydpc_client.js 必须调用 resolveInnerRoute 判定地址族');
  assert.ok(
    /if\s*\(\s*innerRoute\.path === 'reject'\s*\)/.test(ydpcCode),
    "path==='reject' 时必须拒绝拨号 —— 不得猜测通道后继续"
  );
  assert.ok(/if\s*\(\s*innerRoute\.path === 'tls'\s*\)/.test(ydpcCode), 'tls 分支必须显式分流');
  assert.ok(/runTlsSpiceSession\s*\(/.test(ydpcCode), 'tls 分支必须调用 runTlsSpiceSession');
  assert.ok(/dialCagTcpRaw\s*\(/.test(ydpcCode), 'raw 分支必须保留 dialCagTcpRaw');
  assert.ok(
    /require\(\s*'\.\/zte_cag_tls'\s*\)/.test(ydpcCode),
    'ydpc_client.js 调用了 runTlsSpiceSession，却未 require ./zte_cag_tls —— 运行期必然 ReferenceError'
  );
  const iRoute = ydpcCode.indexOf('resolveInnerRoute(');
  const iRaw = ydpcCode.indexOf('dialCagTcpRaw(');
  assert.ok(
    iRoute > -1 && iRaw > -1 && iRoute < iRaw,
    '地址族判定必须早于 raw 拨号 —— 否则又是在 sock 回调里撞，异常无人接管'
  );
});

test('行为：内层主机字面量必须分到正确的通道（IPv6→raw / IPv4→tls / 其余→拒绝）', () => {
  const r6 = innerRouteOf('2409:8c70:3a50:24f7::534');
  assert.strictEqual(r6.path, 'raw', 'IPv6 字面量必须走 raw ZTEC');
  assert.strictEqual(r6.family, 'ipv6', 'kind 必须是 ipv6');

  const r4 = innerRouteOf('36.133.100.80');
  assert.strictEqual(r4.path, 'tls', 'IPv4 字面量必须走 TLS+CAGMux+SPICE，而不是 raw');
  assert.strictEqual(r4.family, 'ipv4', 'family 必须是 ipv4');

  // 带 zone id 的链路本地 IPv6 仍属 IPv6 字面量
  assert.strictEqual(innerRouteOf('fe80::1%eth0').path, 'raw', '带 %zone 的 IPv6 仍走 raw');
  // IPv4 边界：0 与 255 都是合法段，且必须容忍两端空白
  assert.strictEqual(innerRouteOf('0.0.0.0').path, 'tls');
  assert.strictEqual(innerRouteOf('255.255.255.255').path, 'tls');
  assert.strictEqual(innerRouteOf(' 10.1.2.3 ').path, 'tls', '两端空白必须被容忍');

  // 拒绝猜测：既非 IPv4 也非 IPv6 字面量一律拒绝
  const bad = ['', null, undefined, 'example.com', 'cloud-pc.internal',
    '10.1.2', '10.1.2.3.4', '10.1.2.256', '1.2.3.a', '999.1.1.1'];
  for (const b of bad) {
    const r = innerRouteOf(b);
    assert.strictEqual(r.path, 'reject', `非字面量内层主机必须被拒绝：${JSON.stringify(b)} → ${r.path}`);
    assert.ok(r.reason && r.reason.length > 0, '拒绝必须带可读原因');
  }

  // 判据本身：必须只认"点分四段、每段 0-255 的十进制"
  assert.strictEqual(isIpv4LiteralFn('1.2.3.4'), true, '1.2.3.4 是 IPv4');
  assert.strictEqual(isIpv4LiteralFn('1.2.3'), false, '三段不是 IPv4');
  assert.strictEqual(isIpv4LiteralFn('2409::1'), false, 'IPv6 不是 IPv4');
  assert.strictEqual(isIpv4LiteralFn('10.1.2.3.4'), false, '五段不是 IPv4');
  assert.strictEqual(isIpv4LiteralFn('abc.def.ghi.jkl'), false, '非数字段不是 IPv4');
});

test('静态：状态视图不得把通道名写死（地址族是每台的属性，写死会误标 IPv4 机器）', () => {
  const m = ydpcCode.match(/describeVmKeepAlive\(vm\) \{[\s\S]*?\n  \}/);
  assert.ok(m, '未找到 describeVmKeepAlive 实现');
  assert.ok(
    !/数据面保活中 \(raw ZTEC\)/.test(m[0]),
    'describeVmKeepAlive 不得把通道名写死为 raw ZTEC —— IPv4/TLS 机器会被误标成 raw'
  );
  assert.ok(
    /dataPlanePath|dpChannel/.test(m[0]),
    '必须按任务实际 path 推导通道名（raw=IPv6 / tls=IPv4）'
  );
});

// ============================================================================
// 组 27 · IPv4/TLS 数据面（G5）：受控降级 + 异常就地收敛
// ----------------------------------------------------------------------------
//   两个必须守住的点，都直接来自 2026-09-23 的实证与事故：
//   ① **证书校验受控降级**：CAG 服务端只下发叶证书、无中间 CA ⇒ 严格校验必失败
//      （UNABLE_TO_VERIFY_LEAF_SIGNATURE）。因此允许降级，但只允许在"证书链缺陷"
//      白名单内、且必须留证。网络抖动这类通用错误**绝不能**触发降级 —— 那等于
//      把"关掉证书校验"变成默认行为。
//   ② **data 回调必须就地收敛异常**：blob 构造（IPv4 编码）抛错过去发生在
//      `sock.on('data')` 里、不在 Promise 链上 ⇒ 未捕获异常 + Promise 挂到超时
//      ⇒ 绕过 G2 分级。这条已在两个通道文件里修好，必须锁住不得回退。
// ============================================================================
group('组 27 · IPv4/TLS 数据面（G5）：受控降级 + 异常就地收敛');

const tlsCode = stripComments(read('app/ydpc/zte_cag_tls.js'));
const rawCode = stripComments(read('app/ydpc/zte_cag_raw.js'));
// eslint-disable-next-line global-require
const tlsMod = require(path.join(ROOT, 'app/ydpc/zte_cag_tls.js'));

test('静态：证书校验必须"严格先行 + 白名单降级"，不得无条件关校验', () => {
  assert.ok(!/CERT_NONE/.test(tlsCode), '不得使用 CERT_NONE —— 证书校验不可被完全绕过');
  assert.ok(
    /CERT_CHAIN_ERROR_CODES/.test(tlsCode) && /UNABLE_TO_VERIFY_LEAF_SIGNATURE/.test(tlsCode),
    '必须存在证书链错误码白名单（不得笼统 catch 所有 TLS 错误后放行）'
  );
  assert.ok(
    /rejectUnauthorized\s*=\s*false/.test(tlsCode),
    '受控降级必须有"放宽校验"的实现，否则降级是空话'
  );
  assert.ok(
    /if\s*\(\s*allowInsecure\s*\)/.test(tlsCode),
    'rejectUnauthorized=false 必须受 allowInsecure 显式开关约束 —— 默认必须走严格校验'
  );
  assert.ok(
    !/\{\s*[^}]*rejectUnauthorized\s*:\s*false[^}]*\}/.test(tlsCode),
    '不得在请求选项里写死 rejectUnauthorized:false（那是无条件关校验）'
  );
  assert.ok(
    /dialCagTcpTlsOnce\(opts, false\)/.test(tlsCode),
    '必须严格校验先行：第一次拨号必须以 allowInsecure=false 发起'
  );
  assert.ok(
    /CERT_CHAIN_ERROR_CODES\.some\(/.test(tlsCode),
    '是否降级必须查白名单判定，不得无条件重试'
  );
  assert.ok(
    /TLS 证书链验证失败/.test(tlsCode) && /受控降级/.test(tlsCode),
    '降级必须留证 —— 必须打一条含 host + 错误码的 warning'
  );
});

test('行为：证书链白名单只能含证书链缺陷，不得混入通用网络/协议错误', () => {
  const codes = tlsMod.CERT_CHAIN_ERROR_CODES;
  assert.ok(Array.isArray(codes) && codes.length > 0, '必须导出证书链错误码白名单');
  assert.ok(
    codes.includes('UNABLE_TO_VERIFY_LEAF_SIGNATURE'),
    '必须含实测命中的 UNABLE_TO_VERIFY_LEAF_SIGNATURE'
  );
  const generic = ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND',
    'EAI_AGAIN', 'EPIPE', 'ECONNABORTED', 'ERR_SSL_WRONG_VERSION_NUMBER'];
  for (const g of generic) {
    assert.ok(
      !codes.includes(g),
      `白名单不得包含通用网络/协议错误码 ${g} —— 否则一次网络抖动就会触发"无条件放宽校验"`
    );
  }
});

test('静态：TLS 与 raw 拨号的 data 回调都必须就地收敛异常（不得复活未捕获异常）', () => {
  assert.ok(
    /try\s*\{\s*handleData\(chunk\);\s*\}/.test(tlsCode),
    'zte_cag_tls.js 的 data 回调必须 try/catch 包住 handleData —— ' +
      '否则 blob 构造抛错会成为未捕获异常，并让 Promise 挂到超时、绕过 G2 分级'
  );
  assert.ok(
    /try\s*\{\s*handleData\(chunk\);\s*\}/.test(rawCode),
    'zte_cag_raw.js 的 data 回调必须 try/catch 包住 handleData（2026-09-23 修复的缺陷，不得回退）'
  );
});

testAsync('行为：严格先行 + 非证书错误绝不触发降级重拨（只拨一次）', async () => {
  // eslint-disable-next-line global-require
  const net = require('net');
  let accepts = 0;
  // 一个"接了立刻掐断"的假 CAG 端点：认证不可能完成，且错误**不是**证书链缺陷。
  const srv = net.createServer((sock) => { accepts++; sock.destroy(); });
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const port = srv.address().port;
  try {
    let threw = null;
    try {
      await tlsMod.dialCagTcpTls({
        outerHost: '127.0.0.1', outerPort: port,
        innerHost: '10.0.0.1', innerPort: 5100, proxySport: 60065,
        vmId: '0'.repeat(36), timeoutMs: 4000
      });
    } catch (e) { threw = e; }
    assert.ok(threw, '连接被立即掐断时必须抛错，不得静默成功');
    assert.strictEqual(
      accepts,
      1,
      `非证书链错误不得触发降级重拨 —— 期望只拨 1 次，实际 ${accepts} 次` +
        `（若为 2 次，说明降级判定退化成了"无条件重试"，等价于默认关掉证书校验）`
    );
  } finally {
    await new Promise((res) => srv.close(res));
  }
});

// ============================================================================
// 组 28 · 例行日志折叠计数（xN）按天清零（用户 2026-09-26）
// ----------------------------------------------------------------------------
// 用户原话：「[ZTE样本主号] progress hb_sent=261 hb_recv=555 data=5 left=637sx4056
//            类似这样的日志，要按天清零，不然一直循环下去增加数量了。0点更新一下吧。」
// 即：折叠徽章 xN 只增不减（x4056 → x4057 …）→ 改为**按北京时间每天 0 点归 1**，
// 当天内照旧累计，界面上的 xN 于是表示"今日重复次数"。三条不可破的边界：
//   ① 只动 routineFoldKey 非空的**例行日志**；异常 / 业务条目一条都不许碰（取证红线）；
//   ② 只把 repeatCount 归 1 —— 不改文本、不删条目、不动磁盘原始流水；
//   ③ 双保险：appendLog 惰性检查（进程休眠/重启后补上）+ 北京 0 点自续期定时器。
// ============================================================================
group('组 28 · 例行日志折叠计数（xN）按天清零：只动例行、只归 1、北京 0 点');

/** 造一套"真 ingestLogEntry + 真 rolloverRoutineFoldCountsIfNeeded"的沙箱（"今天"由 dayRef 控制） */
function makeRolloverHarness(dayRef) {
  const code = [
    extractFunctionFrom(server, 'normalizeRoutineDigits'),
    extractServerConst('ROUTINE_MESSAGE_PATTERNS'),
    extractFunctionFrom(server, 'routineFoldKey'),
    extractServerConst('routineFoldIndex'),
    extractFunctionFrom(server, 'routineFoldIndexKey'),
    extractFunctionFrom(server, 'isHeartbeatOrRoutine'),
    extractServerConst('routineFoldDay'),
    extractFunctionFrom(server, 'rolloverRoutineFoldCountsIfNeeded'),
    extractFunctionFrom(server, 'ingestLogEntry'),
  ].join('\n');

  const logs = [];
  const sseClients = new Set();
  let tick = 0;
  const clock = () => {
    const n = tick++;
    return `2026-09-26 00:${String(Math.floor(n / 60) % 60).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
  };
  // eslint-disable-next-line no-new-func
  const api = new Function(
    'logs', 'sseClients', 'canUserSeeLog', 'getBeijingTimeString', 'getBeijingDateOnly',
    `${code}\nreturn { ingestLogEntry, routineFoldIndex, rolloverRoutineFoldCountsIfNeeded };`
  )(logs, sseClients, () => true, clock, () => dayRef.value);

  return {
    logs,
    ingest: (source, accountName, message, level = 'info') =>
      api.ingestLogEntry({
        id: `log_${logs.length + 1}_${tick}`,
        timestamp: clock(),
        source, message, level, accountName,
        platform: 'ydpc', repeatCount: 1,
      }),
    rollover: () => api.rolloverRoutineFoldCountsIfNeeded(false),
    find: (needle) => logs.filter((l) => String(l.message).includes(needle)),
  };
}

test('行为：跨天把例行日志的 xN 归 1；同一天内绝不重置（锁死"每次调用都清零"）', () => {
  const dayRef = { value: '2026-09-26' };
  const h = makeRolloverHarness(dayRef);
  const acc = 'ZTE样本主号';
  const progress = (k) => `[${acc}] progress hb_sent=${k * 10} hb_recv=${300 + k} data=1 left=${900 - k}s`;
  for (let k = 1; k <= 5; k++) h.ingest('CAGRAW', acc, progress(k));

  const e = h.find('progress hb_sent=')[0];
  assert.ok(e, 'progress 心跳必须已入库');
  assert.strictEqual(e.repeatCount, 5, `当天内应累计到 5，实际 ${e.repeatCount}`);

  // ① 同一天里调用：必须"什么都不做" —— 否则当天计数被反复清零，xN 永远停在 1，折叠形同虚设
  assert.strictEqual(h.rollover(), 0, '同一天内的清理调用必须返回 0（无条目被重置）');
  assert.strictEqual(e.repeatCount, 5, '同一天内绝不允许清零');

  // ② 跨天：归 1
  dayRef.value = '2026-09-27';
  assert.strictEqual(h.rollover(), 1, '跨天应重置 1 条');
  assert.strictEqual(e.repeatCount, 1, '跨天后 xN 必须归 1');
  assert.strictEqual(h.rollover(), 0, '同一天内重复调用不得再重置');
});

test('行为：跨天只动例行日志 —— 异常条目、条目数、文本一律不得改变（取证红线）', () => {
  const dayRef = { value: '2026-09-26' };
  const h = makeRolloverHarness(dayRef);
  const acc = 'ZTE样本主号';
  const errMsg = `[${acc}] 隧道建立失败：ECONNRESET`;
  h.ingest('CAGRAW', acc, errMsg, 'error');
  h.ingest('CAGRAW', acc, errMsg, 'error'); // 完全同文本相邻重复 ⇒ 折叠成 x2
  h.ingest('CAGRAW', acc, `[${acc}] progress hb_sent=10 hb_recv=1 data=1 left=890s`);
  h.ingest('CAGRAW', acc, `[${acc}] progress hb_sent=20 hb_recv=2 data=1 left=880s`);

  const err = h.find('隧道建立失败')[0];
  const prog = h.find('progress hb_sent=')[0];
  assert.ok(err && prog, '两类日志都必须已入库');
  assert.strictEqual(err.repeatCount, 2, '前提：非例行日志也会因完全同文本相邻重复而折叠');
  assert.strictEqual(prog.repeatCount, 2, '前提：例行日志当天累计到 2');

  const beforeLen = h.logs.length;
  const errTextBefore = err.message;

  dayRef.value = '2026-09-27';
  const n = h.rollover();
  assert.strictEqual(n, 1, `跨天只应重置 1 条（例行那条），实际 ${n}`);
  assert.strictEqual(err.repeatCount, 2, '⚠️ 非例行（异常）条目的计数绝不允许被跨天清零');
  assert.strictEqual(prog.repeatCount, 1, '例行日志的计数应被归 1');
  assert.strictEqual(h.logs.length, beforeLen, '清零不得增删任何条目');
  assert.strictEqual(err.message, errTextBefore, '清零不得改写任何日志文本');
});

test('静态：清零必须落在 appendLog（落新日志之前）+ 北京 0 点自续期定时器', () => {
  const appendSrc = stripLineComments(extractFunctionFrom(server, 'appendLog'));
  const callAt = appendSrc.indexOf('rolloverRoutineFoldCountsIfNeeded');
  assert.ok(callAt > -1, 'appendLog 必须调用 rolloverRoutineFoldCountsIfNeeded');
  const buildAt = appendSrc.indexOf('buildLogEntry');
  assert.ok(buildAt > -1, '无法定位 appendLog 里的 buildLogEntry（结构已变，请同步本断言）');
  assert.ok(
    callAt < buildAt,
    '清零必须在落新日志之前 —— 否则跨天后的第一条会先把 xN+1 再被削回，出现 x(N+1) 瞬时值'
  );

  assert.ok(/function scheduleRoutineFoldDayRollover\s*\(/.test(server), '必须存在 0 点定时器函数');
  assert.ok(
    /msUntilNextBeijingMidnight/.test(server),
    '定时器必须以"距下一个北京 0 点的毫秒数"为界（不得写死 86400000 轮询）'
  );
  assert.ok(
    /scheduleRoutineFoldDayRollover\(\)\s*;/.test(server),
    '定时器必须在启动时就排程（否则第一个 0 点不会触发）'
  );
  assert.ok(
    /routineFoldDay\s*=\s*getBeijingDateOnly\(\)/.test(server),
    '跨天判定必须用北京日期（getBeijingDateOnly），不得用 UTC / 本地日期'
  );
  assert.ok(
    /rolloverRoutineFoldCountsIfNeeded\(true\)/.test(server),
    '定时器路径必须以 notify=true 调用，界面才会在 0 点即时清掉徽章'
  );
});

test('静态：清零函数只允许"归 1"，不得删条目 / 改文本 / 触碰非例行日志', () => {
  const src = stripLineComments(extractFunctionFrom(server, 'rolloverRoutineFoldCountsIfNeeded'));
  assert.ok(/routineFoldKey\s*\(/.test(src), '必须用 routineFoldKey 过滤出例行日志');
  assert.ok(
    /if\s*\(\s*!routineFoldKey\([\s\S]*?\)\s*\)\s*continue\s*;/.test(src),
    '非例行日志必须 continue 跳过（绝不允许被清零）'
  );
  assert.ok(/repeatCount\s*=\s*1\s*;/.test(src), '必须把 repeatCount 归 1');
  assert.ok(/today\s*===\s*routineFoldDay/.test(src), '同日必须直接返回（否则当天计数会被反复清零）');
  assert.ok(!/logs\.(splice|shift|pop)\s*\(/.test(src), '只允许改计数，不得增删内存条目');
  assert.ok(!/entry\.message\s*=[^=]/.test(src), '不得改写任何日志文本（取证红线）');
});

// ============================================================================
// 组 29 · 平台口径必须可回放：状态变化留证 + 在线时长回退告警（用户 2026-09-26）
// ----------------------------------------------------------------------------
// 事故：公众样本账号「我的电脑」09-26 02:01 **真关机**（用户从云电脑自身系统取到的开机/
// 关机时间），我们的卡片却从那一刻起一直显示「运行中」，L1/L2 一路"正常"。
// 复盘才发现：平台原始 `resourceStatus`（当时 available）**从未进过日志** —— 它只落在
// app_config.json 的最后一帧 ⇒ 历史无法回放，只能靠"在线时长"数字反推。
// 本组锁死补上的两条观测：
//   ① 平台电源状态**变化时**必须留一条日志（含原始 resourceStatus 与归一后的 powerState）；
//   ② 平台「在线时长」**回退时**必须告警（回退 = 平台侧会话记录被重建 ⇒ 极可能刚关机/重启）。
// 另锁死"在线时长解析"这一纯函数 —— 它是回退判定的地基，解析错则整条哑火。
// ============================================================================
group('组 29 · 平台口径可回放：状态变化留证 + 在线时长回退告警');

/** 抽取类方法（extractFunctionFrom 只认 `function name(`，方法需自己配平大括号） */
function extractMethodFrom(src, anchor) {
  const i = src.indexOf(anchor);
  assert.ok(i > -1, `无法定位方法 ${anchor}（结构已变，请同步本断言）`);
  const j = src.indexOf('{', i);
  let depth = 0;
  for (let k = j; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}') { depth--; if (depth === 0) return src.slice(i, k + 1); }
  }
  assert.fail(`${anchor} 的大括号不平衡，无法抽取`);
}

test('行为：平台「在线时长」解析必须正确（回退判定的地基，解析错则整条哑火）', () => {
  const ecSrc = read('app/ecloud/ecloud_client.js');
  const fnSrc = extractFunctionFrom(ecSrc, 'parseUptimeSeconds');
  // eslint-disable-next-line no-new-func
  const parseUptimeSeconds = new Function(`${fnSrc}\nreturn parseUptimeSeconds;`)();

  // 真机原值（取自 data/logs/dashboard-2026-09-26.jsonl，可回放核对）
  assert.strictEqual(parseUptimeSeconds('10小时14分33秒'), 36873, '10小时14分33秒 应 = 36873 秒');
  assert.strictEqual(parseUptimeSeconds('57小时37分49秒'), 207469, '57小时37分49秒 应 = 207469 秒');
  assert.strictEqual(parseUptimeSeconds('0小时15分29秒'), 929, '0小时15分29秒 应 = 929 秒');
  assert.strictEqual(parseUptimeSeconds('8秒'), 8, '8秒 应 = 8');
  assert.strictEqual(parseUptimeSeconds('4小时'), 14400, '只给小时也要能算');
  // 未知一律 -1 —— 绝不猜 0（猜 0 会让"回退告警"误触发/漏触发）
  assert.strictEqual(parseUptimeSeconds(''), -1, '空串必须返回 -1');
  assert.strictEqual(parseUptimeSeconds('—'), -1, '占位符必须返回 -1');
  assert.strictEqual(parseUptimeSeconds(null), -1, 'null 必须返回 -1');
});

test('静态：平台电源状态变化必须留证（含原始 resourceStatus，否则事后无法回放）', () => {
  const ecSrc = read('app/ecloud/ecloud_client.js');
  const body = stripLineComments(extractMethodFrom(ecSrc, 'async refreshDesktops()'));
  assert.ok(/resourceStatus/.test(body), 'refreshDesktops 必须读原始 resourceStatus');
  assert.ok(
    /rawPrev\s*!==\s*rawNow/.test(body),
    '必须按"取值是否变化"决定是否留证（变化才写，避免刷屏）'
  );
  assert.ok(/平台电源状态/.test(body), '必须有一条"平台电源状态…"的事件日志');
  assert.ok(
    /_log\(/.test(body) && /powerState/.test(body),
    '该日志必须同时给出归一后的 powerState，便于对照平台原文'
  );
});

test('静态：在线时长回退必须告警（回退 = 平台侧会话记录被重建）', () => {
  const ecSrc = read('app/ecloud/ecloud_client.js');
  const body = stripLineComments(extractMethodFrom(ecSrc, 'async keepaliveL2(desktop)'));
  assert.ok(/parseUptimeSeconds\(/.test(body), 'keepaliveL2 必须解析在线时长');
  assert.ok(/upNow\s*<\s*upPrev/.test(body), '必须比较"本次 < 上次"才算回退');
  assert.ok(/UPTIME_REGRESSION_MIN_SEC/.test(body), '回退判定必须用具名阈值常量');
  assert.ok(/在线时长回退/.test(body), '回退必须落一条可读告警');
  assert.ok(
    /_uptimeSeconds\s*=/.test(body),
    '必须把本次秒数存进 `_` 前缀字段（跨刷新保留），否则永远比不出回退'
  );
  assert.ok(
    /不是虚机运行时长/.test(ecSrc),
    '源码必须写明"在线时长 ≠ 虚机运行时长"的纠偏结论（本次实测得出，防后人误当运行时长用）'
  );
});

// ============================================================================
// 组 30 · SCG 数据面（深信服底座）：第二套通道的协议 / 红线 / 诚实性
// ----------------------------------------------------------------------------
// 为什么单独立组：SCG 与 ZTE 是**两条完全不同的数据面**，且 SCG 的实现是照
// 官方客户端（Go chuanyun）同源行为，**逐字节对齐协议格式**而来。
// "抄协议格式"这件事本身没问题，但它有两个必须被机械拦住的危险：
//   ① 协议常量与身份材料错抄乱带（伪造服务端 UA / CERT_NONE 关校验）；
//   ② 协议格式错一个字节（帧头长度、ExtInfo 长度、偏移量）不会有任何报错，
//      只会在真机上"连得上但永远收不到显示数据"，且看起来像"平台不给"。
//
// 【2026-09-26 真机实测更正】此前本组注释与断言消息里写着"我们不需要 CEM：
// firm-auth 已直接下发 scgIp/scgTcpPort/scAuthCode"——**这条前提是错的**。真机对照确认：
// 产品路径**从不使用 firm-auth 的 scgIp** —— 只取 scAuthCode，而 scgIp/scgTcpPort/
// 刷新后的 scAuthCode 全部由 CEM `getConnectInfo` 下发，
// 且**这一步本身会触发 SCG 会话开通/机器开机**。
// ⇒ 真机"服务端零应答"的机制性成因正是缺了这一步（网关没有属于该会话的上下文）。
// 【2026-09-26 用户放宽红线】经真机四轮探针实证后，用户批准在**保活路径**引入 CEM
// 控制面（OAuth ext grant → getConnectInfo → 就绪轮询），含官方 SDK 内嵌的 client_id 与
// sdk2 RSA 公钥（公钥非机密；伪造服务端 UA cdpsdk-server 与 CERT_NONE 仍然禁止）。
// 本组把"放宽了什么 / 仍然禁止什么 / CEM 必须先于拨号"都固化为可执行断言。
//
// ⚠️ 本组**不**声称 SCG 保活已生效。它锁的只是"我们有没有按协议正确实现、
//    有没有越红线、有没有如实报告"。真机是否被保活，只有实跑才算。
// ============================================================================
group('组 30 · SCG 数据面（深信服底座）：第二套通道的协议 / 红线 / 诚实性');

const SCG_PATH = 'app/ydpc/scg_keepalive.js';
const scgCode = stripComments(read(SCG_PATH));
// eslint-disable-next-line global-require
const scg = require(path.join(ROOT, SCG_PATH));

test('静态：SCG 的 CEM 控制面已获批准（2026-09-26），但 boot 引擎脏手段仍然禁止', () => {
  // 【已放宽】client_id（官方 SDK 内嵌）与 sdk2 公钥允许出现在本文件（组 7 指纹同步豁免）。
  // 【仍禁止】伪造服务端 UA（cdpsdk-server）、CERT_NONE、
  //           无条件关校验、IP 字面量、PEM 形态的公钥字面量、历史脏通道模块引用。
  assert.ok(
    !/cdpsdk-server/.test(scgCode),
    'SCG 通道不得出现 cdpsdk-server（伪造服务端身份串）；保活用的是 cdpsdk-macos 客户端 UA'
  );
  assert.ok(!/CERT_NONE/.test(scgCode), '不得使用 CERT_NONE —— 证书校验不可被完全绕过');
  assert.ok(
    !/\{\s*[^}]*rejectUnauthorized\s*:\s*false[^}]*\}/.test(scgCode),
    '不得在 TLS 选项里写死 rejectUnauthorized:false —— 那等价于无条件关校验'
  );
  assert.ok(
    // 官方 SDK UA（cdpsdk-macos-2.18.21(2.18.21.159)）的版本号形似 IPv4，扫描前剔除
    !/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/.test(scgCode.replace(/cdpsdk-macos-[^(]*\([^)]*\)/g, '')),
    'SCG 通道不得硬编码任何 IP —— 数据面端点必须来自 CEM getConnectInfo 下发的会话绑定材料'
  );
  assert.ok(
    !/-----BEGIN[^-]{0,30}PUBLIC KEY-----[\s\S]{100,}-----END/.test(scgCode),
    '不得内嵌完整 PEM 形态 RSA 公钥字面量 —— SPICE ticket 公钥必须取自服务端本次下发的 LinkReply' +
      '（CEM sdk2 公钥以裸 base64 常量存在，不受本条约束）'
  );
});

test('静态：CEM 控制面必须先于数据面拨号（材料校验 → CEM 三步 → scgConnect）', () => {
  assert.ok(
    /prepareScgSession\(/.test(scgCode) && /cemExchangeToken/.test(scgCode) &&
      /cemGetConnectInfo/.test(scgCode) && /cemBootVm/.test(scgCode),
    'CEM 开机/会话链（OAuth 换 token / getConnectInfo / cemBootVm）必须齐备'
  );
  // 顺序契约：材料校验必须先于任何网络动作（缺料先行拒绝），CEM 必须先于 scgConnect
  // （跳过 CEM 直接拨号 = 边缘无会话上下文 = 静默丢包，正是本轮根因）。
  const iMaterial = scgCode.indexOf('resolveScgMaterial(firmAuth)');
  const iCem = scgCode.indexOf('prepareScgSession(material');
  const iDial = scgCode.indexOf('scgConnect({');
  assert.ok(iMaterial >= 0, 'runScgSession 必须先做材料校验');
  assert.ok(iCem > iMaterial, 'CEM 会话准备必须发生在材料校验之后');
  assert.ok(iDial > iCem, '数据面拨号（scgConnect）必须使用 CEM 会话材料，不得先于 CEM');
  // 就绪轮询未达标必须显式拒绝，不得拿未就绪材料硬拨（那会回到静默丢包的老路）
  assert.ok(
    /SCG_CEM_NOT_READY/.test(scgCode) && /SCG_CEM_MATERIAL_MISSING/.test(scgCode),
    'CEM 未就绪 / 材料缺失必须有独立错误码（不得静默降级为直拨）'
  );
});

test('静态：TLS 必须"严格先行 + 证书链白名单降级一次 + 留证"，非证书错误绝不降级', () => {
  assert.ok(
    /CERT_CHAIN_ERROR_CODES/.test(scgCode) && /UNABLE_TO_VERIFY_LEAF_SIGNATURE/.test(scgCode),
    '必须存在证书链错误码白名单（不得笼统 catch 所有 TLS 错误后放行）'
  );
  assert.ok(
    /rejectUnauthorized\s*:\s*!allowInsecure/.test(scgCode),
    'TLS 校验必须由 allowInsecure 显式驱动（rejectUnauthorized: !allowInsecure）'
  );
  assert.ok(
    /scgConnectOnce\(\{\s*\.\.\.opts,\s*allowInsecure:\s*false\s*\}\)/.test(scgCode),
    '必须严格校验先行：第一次拨号必须以 allowInsecure=false 发起'
  );
  assert.ok(
    /if\s*\(\s*!CERT_CHAIN_ERROR_CODES\.includes\(code\)\s*\)\s*throw\s+e\s*;/.test(scgCode),
    '是否降级必须查白名单判定 —— 不得无条件重试（那等于默认关掉证书校验）'
  );
  // 白名单闸门必须同时守着**两处**降级点：数据面（scgConnect）与 CEM 请求（cemRequestStrict）。
  // 只数一处的话，拆掉另一处不会被静态断言发现（2026-09-26 M71 漏网教训）。
  const whitelistGates = (scgCode.match(/if\s*\(\s*!CERT_CHAIN_ERROR_CODES\.includes\(code\)\s*\)\s*throw\s+e\s*;/g) || []).length;
  assert.ok(
    whitelistGates >= 2,
    `证书链白名单闸门必须同时覆盖数据面与 CEM 请求（期望 ≥2 处，实际 ${whitelistGates} 处）`
  );
  assert.ok(
    /TLS 严格校验失败/.test(scgCode) && /host=\$\{opts\.host\}/.test(scgCode) &&
      /code=\$\{code\}/.test(scgCode) && /'warning'/.test(scgCode),
    '降级必须留证 —— 必须打一条含 host + 错误码的 warning'
  );
});

test('行为：SCG 证书链白名单只能含证书链缺陷，不得混入通用网络/协议错误', () => {
  const codes = scg.CERT_CHAIN_ERROR_CODES;
  assert.ok(Array.isArray(codes) && codes.length > 0, '必须导出证书链错误码白名单');
  assert.ok(
    codes.includes('UNABLE_TO_VERIFY_LEAF_SIGNATURE'),
    '必须含实测命中的 UNABLE_TO_VERIFY_LEAF_SIGNATURE'
  );
  const generic = ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND',
    'EAI_AGAIN', 'EPIPE', 'ECONNABORTED', 'ERR_SSL_WRONG_VERSION_NUMBER'];
  for (const g of generic) {
    assert.ok(
      !codes.includes(g),
      `白名单不得包含通用网络/协议错误码 ${g} —— 否则一次网络抖动就会触发"无条件放宽校验"`
    );
  }
});

test('静态：SCG 通道必须注册进语法闸门 + 被 ydpc 在 cagBootVm **之前**分流', () => {
  const syntaxCheckSrc = fs.readFileSync(path.join(__dirname, 'syntax_check.js'), 'utf8');
  assert.ok(
    /app\/ydpc\/scg_keepalive\.js/.test(syntaxCheckSrc),
    'scg_keepalive.js 必须登记进语法闸门的清单'
  );
  assert.ok(
    /require\(\s*'\.\/scg_keepalive'\s*\)/.test(ydpcCode),
    'ydpc_client.js 必须 require ./scg_keepalive（SCG 通道不得就地散写）'
  );
  assert.ok(/task\.path = 'scg'/.test(ydpcCode), 'SCG 分支必须如实标记 task.path=scg');
  assert.ok(
    /dpPath === 'scg' \? 'SCG · trunk\+SPICE'/.test(ydpcCode),
    '状态视图必须按 path 如实给出 SCG 通道名（不得复用 raw ZTEC / TLS 的文案）'
  );

  const iScg = ydpcCode.indexOf("vm._route.kind === 'SCG'");
  // 必须定位到 startDataPlaneTask **内部**那一次取材料（bootVmViaCag 里也有一次
  // `await cagBootVm(firmAuth`，用宽泛字符串会定位到开机路径、得出相反的结论）。
  const iCagBoot = ydpcCode.indexOf('const boot = await cagBootVm(firmAuth');
  assert.ok(iScg > -1, '未找到 SCG 分流点（结构已变，请同步本断言）');
  assert.ok(iCagBoot > -1, '未找到数据面取材料点（结构已变，请同步本断言）');
  assert.ok(
    iScg < iCagBoot,
    'SCG 必须在 cagBootVm **之前**分流 —— 否则会拿 SCG 材料去撞 CAG 开机路径，' +
      '历史症状就是每 30s 报一次「该机器未暴露 CAG 连接材料（cagIp 缺失），无法开机」'
  );
});

test('静态：SCG 开机走 CEM 通道（2026-09-26 真机打通），材料未下发仍按软失败退避', () => {
  // 【2026-09-26 第三轮修订】SCG 开机已真机验证（畅享版 ~77s 拉起），旧"明确拒绝"断言作废，
  // 反转为：开机必须走 CEM（bootVmViaCem）。材料未下发的软失败退避语义保持不变。
  assert.ok(
    /bootVmViaCem\(/.test(ydpcCode),
    'SCG 开机必须走 bootVmViaCem（CEM 官方通道），不得再拒绝、更不得撞 CAG'
  );
  assert.ok(
    /resolveVmRoute\(vmRef, firmAuth\)\.kind === 'SCG'/.test(ydpcCode),
    '分流必须由**刚取到的** firmAuth 现算判定，不得依赖可能过期的 vm._route'
  );
  assert.ok(/SCG 材料未下发/.test(ydpcCode), '材料未下发必须有一条可读日志（不得只抛英文 code）');
  assert.ok(
    /err\.code === 'SCG_MATERIAL_MISSING'/.test(ydpcCode),
    '必须同时按 err.code 识别（日志措辞可能变，错误码不变）'
  );
  assert.ok(
    /await new Promise\(\(r\) => setTimeout\(r, 60000\)\)/.test(ydpcCode),
    'SCG 材料未下发属于"机器未就绪"的软失败，必须以 60s 退避（不得用 30s 网络抖动节奏）'
  );
});

test('行为：SCG 材料缺失必须**明确拒绝**（必填=scAuthCode+vmId；scgIp/scgTcpPort 为间歇性字段不作门槛）', () => {
  // 【2026-09-27 修订】真机实证：firm-auth 的 scgIp/scgTcpPort 时有时无（会话失效时不下发），
  // 而 CEM getConnectInfo 自带拨号地址 —— 旧实现把它们当必填 ⇒ 数据面每 60s 误报一次。
  const cases = [
    [{}, ['scAuthCode', 'vmId']],
    [{ scgIp: '10.1.2.3', scgTcpPort: 8800 }, ['scAuthCode', 'vmId']],
    [{ scgIp: '10.1.2.3', scgTcpPort: 8800, scAuthCode: 'X' }, ['vmId']],
    [{ scgIpv6: 'fd00::1', scgTcpPort: 8800, vmId: '99887766' }, ['scAuthCode']],
  ];
  for (const [input, missing] of cases) {
    let err = null;
    try { scg.resolveScgMaterial(input); } catch (e) { err = e; }
    assert.ok(err, `材料不全必须抛出：${JSON.stringify(input)}`);
    assert.strictEqual(err.code, 'SCG_MATERIAL_MISSING', '错误码必须是 SCG_MATERIAL_MISSING');
    assert.deepStrictEqual(err.missing, missing, `缺项清单必须逐项列出：期望 ${missing}，实际 ${err.missing}`);
    assert.ok(/SCG 连接材料不完整/.test(err.message), '错误信息必须可读');
  }

  // 齐全（scAuthCode+vmId，无 scgIp/scgTcpPort）必须放行 —— 拨号地址由 CEM 下发
  const m = scg.resolveScgMaterial({ scAuthCode: 'CODE', vmId: '99887766' });
  assert.strictEqual(m.host, '', 'scgIp 缺失时 host 落空串（不拦，仅供日志回带）');
  assert.strictEqual(m.port, 0, 'scgTcpPort 缺失时 port 落 0（不拦）');
  assert.strictEqual(m.scAuthCode, 'CODE');
  assert.strictEqual(m.vmId, '99887766');
  assert.strictEqual(m.bizCode, '10002', 'bizCode 缺省必须回落 10002');

  // 带 scgIp/scgTcpPort 时原样回带（数值归一）
  const m2 = scg.resolveScgMaterial({
    scgIp: '10.1.2.3', scgTcpPort: '8800', scAuthCode: 'CODE', vmId: '99887766'
  });
  assert.strictEqual(m2.host, '10.1.2.3');
  assert.strictEqual(m2.port, 8800, '端口必须归一成数字');

  // presence 只报"有没有"，绝不吐凭据本体
  const pres = scg.describeScgMaterialPresence({
    scgIp: '10.1.2.3', scgTcpPort: 8800, scAuthCode: 'SUPER-SECRET', vmId: '1'
  });
  assert.strictEqual(pres.scgIp, true);
  assert.strictEqual(pres.scgTcpPort, true);
  assert.strictEqual(pres.scAuthCode, true);
  assert.strictEqual(pres.vmId, true);
  assert.ok(
    !JSON.stringify(pres).includes('SECRET'),
    'presence 是给日志用的，绝不能把 scAuthCode 本体吐回去'
  );
});

test('行为：协议编解码必须逐字节对齐抓包样本（帧头 24B / auth 包 2+13+TLV / switch 56B）', () => {
  assert.strictEqual(scg.SCG_FRAME_HEAD_SIZE, 24, 'Chuanyun 帧头必须是 24B');
  assert.strictEqual(scg.SCG_DATA_TYPE, 1, 'DATA 帧类型必须是 1');
  assert.strictEqual(scg.SCG_CONTROL_TYPE, 2, 'CONTROL 帧类型必须是 2');

  const tlv = 'ABCDEF|123456';
  const authPkt = scg.buildScgAuthPacket('ABCDEF', '123456');
  // 明文 = 2B(0x0002) + 8B(ts BE) + 1B(0x03) + 2B(len BE) + TLV = 13 + TLV
  // 密文与明文等长（Go 版 CTR 按明文长度截断），外面再包 2B 前导
  assert.strictEqual(
    authPkt.length, 2 + 13 + tlv.length,
    `auth 包长度应为 2 + 13 + TLV(=13) = 28，实际 ${authPkt.length}`
  );
  assert.strictEqual(authPkt[0], 0x01, 'auth 包首字节必须是 0x01');
  assert.strictEqual(authPkt[1], authPkt.length - 2, 'auth 包第 2 字节是密文长度（低 8 位）');
  // CTR 流必须真的生效（否则等于明文发凭据）：密文里不得直接出现凭据子串
  assert.ok(
    authPkt.indexOf(Buffer.from('ABCDEF|123456', 'utf8')) < 0,
    'auth 包里的 TLV 必须已被 AES-CTR 加密 —— 明文出现即等于把 scAuthCode 裸发'
  );

  const head = scg.frameHeadPack(1, 0, 7, 2);
  assert.strictEqual(head.length, 24, '帧头必须 24B');
  assert.strictEqual(head.readUInt8(0), 1, '帧版本必须是 1');
  assert.strictEqual(head.readUInt8(1), 1, 'pktType 必须写在 [1]');
  assert.strictEqual(head.readBigUInt64LE(8), 7n, 'field1(sid) 必须写在 [8] LE u64');
  assert.strictEqual(head.readBigUInt64LE(16), 2n, 'field2(channelId) 必须写在 [16] LE u64');

  assert.strictEqual(scg.trunkSwitchPack(1, 2, 3, 0, 0, 1, 2).length, 56, 'trunk_switch = 24B 头 + 32B 载荷');

  // 通道认证：ExtInfo(22B) + REDQ 令牌；主/显示/PLAYBACK/RECORD 与 INPUTS/CURSOR 分支长度不同
  const mainAuth = scg.buildChannelAuth(7, scg.SCG_CH_MAIN, scg.SPICE_CH_MAIN_TYPE, 0, 0);
  assert.strictEqual(mainAuth.length, 24 + 22 + 24 + 16 + 42, `main 通道认证长度应为 128，实际 ${mainAuth.length}`);
  const ext = mainAuth.subarray(24, 46);
  assert.strictEqual(ext.length, 22, 'ExtInfo 必须是 22B');
  assert.strictEqual(ext[21], scg.SPICE_CH_MAIN_TYPE, 'ExtInfo 末字节必须被写成 channelType');
  assert.ok(
    ext.subarray(0, 21).equals(Buffer.from('010013f300080000000000010820f1000101f2000104', 'hex').subarray(0, 21)),
    'ExtInfo 模板必须逐字节沿用协议格式（只允许改写末字节与 [10:14]）'
  );
  const vmSlot = scg.buildChannelAuth(7, 1, 1, 0, 67616).subarray(34, 38);
  assert.strictEqual(vmSlot.readUInt32BE(0), 67616, 'vmId 必须写进 ExtInfo[10:14]（BE）');
  const inputAuth = scg.buildChannelAuth(7, scg.SCG_CH_INPUTS, scg.SPICE_CH_INPUTS_TYPE, 0, 0);
  assert.strictEqual(inputAuth.length, 24 + 22 + 24 + 16 + 38, `inputs 通道认证长度应为 124，实际 ${inputAuth.length}`);

  // SPICE LinkReply 公钥提取（运行期材料）
  const fakeReply = Buffer.concat([
    Buffer.alloc(11), Buffer.from('30819f300d', 'hex'), Buffer.alloc(200)
  ]);
  const pub = scg.findReplyPubkey(fakeReply);
  assert.ok(pub && pub.length === 162, '必须能从 LinkReply 里取出 162B 的 DER 公钥');
  assert.strictEqual(scg.findReplyPubkey(Buffer.alloc(50)), null, '取不到必须返回 null（绝不兜底成硬编码公钥）');
});

test('行为：SPICE ticket 必须用**运行期**公钥做 RSA-OAEP(SHA-1) 加密', () => {
  const crypto = require('crypto');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' }
  });
  const ticket = scg.encodeSpiceTicket(publicKey, Buffer.alloc(0));
  assert.ok(Buffer.isBuffer(ticket) && ticket.length === 256, '2048 位密钥的 OAEP 密文应为 256B');
  const plain = crypto.privateDecrypt(
    { key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
    ticket
  );
  assert.strictEqual(plain.length, 0, 'ticket 明文是空口令（SPICE 约定）');

  // 非公钥字节必须抛（说明它真的在做 RSA，而不是把入参原样返回）
  let threw = false;
  try { scg.encodeSpiceTicket(Buffer.alloc(162), Buffer.alloc(0)); } catch (e) { threw = true; }
  assert.ok(threw, '非法公钥必须抛错，绝不静默返回一个"假 ticket"');
});

test('行为：显示面判据必须"发了 DISPLAY_INIT + 收到 MARK + 收到真实显示数据"三者齐全', () => {
  const SP = scg.SPICE_MSG;
  /** 构造 SPICE data 消息（18B data 头；与真机抓包同形） */
  const dataMsg = (type, payload) => {
    const p = Buffer.from(payload || []);
    const head = Buffer.alloc(18);
    head.writeBigUInt64LE(0n, 0);
    head.writeUInt16LE(type, 8);
    head.writeUInt32LE(p.length, 10);
    head.writeUInt32LE(0, 14);
    return Buffer.concat([head, p]);
  };

  // ① 只建立连接 / 只完成通道认证 —— 一概不算
  const p0 = scg.createProtocolProgress();
  assert.strictEqual(scg.isDisplayProven(p0), false, '什么都没收到时必须 unproven');
  assert.strictEqual(
    scg.isDisplayProven({ displayInitSent: true }), false,
    '只发了 DISPLAY_INIT 不算 —— 这正是"假保活声明"最容易被写出来的地方'
  );

  // ② MARK 能被 data 头正确解出（本文件第一版曾因 mini 头贪婪吞字节而永远收不到 MARK）
  const p1 = scg.createProtocolProgress();
  scg.handleDisplayPayload(dataMsg(SP.MARK), p1);
  assert.strictEqual(p1.markReceived, true, 'data 头形式的 MARK 必须被解出（否则 display 永远 unproven）');
  p1.displayInitSent = true;
  assert.strictEqual(scg.isDisplayProven(p1), false, 'DISPLAY_INIT + MARK 仍不算 —— 缺真实显示数据');

  // ③ SURFACE_CREATE 或 DRAW_COPY 到位才算
  scg.handleDisplayPayload(dataMsg(SP.SURFACE_CREATE, Buffer.alloc(20, 7)), p1);
  assert.strictEqual(p1.surfaceCreateReceived, true, 'SURFACE_CREATE 必须被解出');
  assert.strictEqual(scg.isDisplayProven(p1), true, '三者齐全才算 proven');

  const p2 = scg.createProtocolProgress();
  p2.displayInitSent = true;
  scg.handleDisplayPayload(dataMsg(SP.MARK), p2);
  scg.handleDisplayPayload(dataMsg(SP.DRAW_COPY, Buffer.alloc(8)), p2);
  assert.strictEqual(scg.isDisplayProven(p2), true, 'DRAW_COPY 可替代 SURFACE_CREATE');

  // ④ 保活应答：SET_ACK → ACK_SYNC / PING → PONG（且类型号必须是 SPICE 消息号）
  const p3 = scg.createProtocolProgress();
  const ack = Buffer.alloc(8);
  ack.writeUInt32LE(1, 0); ack.writeUInt32LE(20, 4);
  const r1 = scg.handleDisplayPayload(dataMsg(SP.SET_ACK, ack), p3);
  assert.strictEqual(p3.setAckReceived, true);
  assert.strictEqual(p3.ackSyncSent, true);
  assert.strictEqual(r1.length, 1, 'SET_ACK 必须回一条 ACK_SYNC');
  assert.strictEqual(r1[0].readUInt16LE(0), SP.ACK_SYNC, 'ACK_SYNC 的消息号必须是 0x0006');
  const r2 = scg.handleDisplayPayload(dataMsg(SP.PING, Buffer.from([1, 2, 3, 4])), p3);
  assert.strictEqual(p3.pingReceived, true);
  assert.strictEqual(r2.length, 1, 'PING 必须回一条 PONG');
  assert.strictEqual(r2[0].readUInt16LE(0), SP.PONG, 'PONG 的消息号必须是 0x0005');

  // ⑤ 前缀剥离不得吃掉合法 data 帧：serial 恰好为 0x0100 时前两字节就是 `00 01`
  const tricky = dataMsg(SP.MARK);
  tricky.writeBigUInt64LE(0x0100n, 0);
  const p5 = scg.createProtocolProgress();
  scg.handleDisplayPayload(tricky, p5);
  assert.strictEqual(p5.markReceived, true, 'serial=0x0100 的合法 data 帧不得被误当 6B 令牌前缀剥掉');

  // ⑥ 未知字节：停止解析、不抛、不误判
  const p6 = scg.createProtocolProgress();
  scg.handleDisplayPayload(Buffer.from([9, 9, 9, 9, 9, 9, 9]), p6);
  assert.strictEqual(p6.markReceived, false, '未知字节不得被猜成任何消息');
});

test('静态 + 行为：连接成功 / 通道认证 / 显示观察都不得升级成"保活已被证明"', () => {
  // 静态：必须是字面量 false，不得被推导
  assert.ok(
    /keepaliveProven:\s*false\b/.test(scgCode),
    'runScgSession 必须显式给出 keepaliveProven: false'
  );
  assert.ok(
    !/keepaliveProven:\s*(?!\s*false\b)/.test(scgCode),
    'keepaliveProven 不得被赋成任何表达式 —— 它不是推导量，而是"本项目从未证明"的事实'
  );
  assert.ok(
    /displayProven,/.test(scgCode) && /isDisplayProven\(handshake\.progress\)/.test(scgCode),
    '必须另有一个如实的 displayProven 字段承载"是否观察到真实显示数据"'
  );
  assert.ok(
    !/保活成功/.test(scgCode),
    'SCG 模块内不得出现"保活成功"字样（未收到真实显示数据时只称"切片完成 / 重拨"）'
  );
});

testAsync('行为：材料缺失时 runScgSession 必须在**建连之前**就拒绝（不产生任何网络动作）', async () => {
  let err = null;
  try { await scg.runScgSession({ firmAuth: { cagIp: '10.0.0.1' }, holdSeconds: 1 }); } catch (e) { err = e; }
  assert.ok(err, '材料缺失必须抛错，不得静默返回一个"看起来成功"的会话');
  assert.strictEqual(err.code, 'SCG_MATERIAL_MISSING', `错误码应为 SCG_MATERIAL_MISSING，实际 ${err.code}`);
});

testAsync('行为：非证书链错误绝不触发降级重拨（只拨一次）', async () => {
  const net = require('net');
  let accepts = 0;
  // 一个"接了立刻掐断"的假 SCG 端点：认证不可能完成，且错误**不是**证书链缺陷。
  const srv = net.createServer((sock) => { accepts++; sock.destroy(); });
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const port = srv.address().port;
  try {
    const logs = [];
    let threw = null;
    try {
      await scg.scgConnect({
        host: '127.0.0.1', port, scAuthCode: 'X', vmId: '9',
        timeoutMs: 1500, onLog: (label, message) => logs.push(message)
      });
    } catch (e) { threw = e; }
    assert.ok(threw, '连接被立即掐断时必须抛错，不得静默成功');
    assert.strictEqual(
      accepts, 1,
      `非证书链错误不得触发降级重拨 —— 期望只拨 1 次，实际 ${accepts} 次` +
        '（若为 2 次，说明降级判定退化成了"无条件重试"，等价于默认关掉证书校验）'
    );
    assert.ok(
      !logs.some((m) => /降级重连一次/.test(m)),
      '既然没有降级，就不得留下"已降级"的日志（留证必须如实，不能预设结果）'
    );
  } finally {
    await new Promise((res) => srv.close(res));
  }
});

testAsync('行为：状态视图必须按数据面 path 如实给出通道名（scg 不得被写成 raw ZTEC）', async () => {
  const proto = loadYdpcHarness();
  const now = Date.now();
  const usid = '7003';
  const vm = {
    userServiceId: usid, vmName: '公众样本账号SCG', vmStatus: '运行中', vmStatusCode: 1,
    keepaliveEnabled: true, autoBootEnabled: true, lastKeepAliveAt: now - 30 * 1000,
    _route: { kind: 'SCG', supported: true, reason: 'spuCode=sc-cloud-pc' }
  };
  const ctx = makeViewCtx(proto, { features: { autoBoot: true }, dataPlaneActive: true });
  // dataPlaneTasks 是实例字段（见 app/ydpc/ydpc_client.js），makeViewCtx 不代管，就地注入
  ctx.dataPlaneTasks = new Map([[usid, { running: true, path: 'scg' }]]);

  const view = proto.describeVmKeepAlive.call(ctx, vm);
  assert.strictEqual(view.routeKind, 'SCG', 'routeKind 必须如实带出');
  assert.strictEqual(view.dataPlanePath, 'scg', 'dataPlanePath 必须如实带出 scg');
  assert.strictEqual(view.dataPlaneChannel, 'SCG · trunk+SPICE', 'SCG 通道名必须独立，不得复用 ZTE 文案');
  assert.ok(
    !/raw ZTEC/.test(JSON.stringify(view)),
    'SCG 机器绝不能在中显示 raw ZTEC —— 那会把"另一套通道"谎报成 ZTE'
  );
  assert.ok(/SCG/.test(view.actionText), `运行中的 SCG 机器必须点明通道，实际: ${view.actionText}`);

  // 已关机 + 开着守护：SCG 开机已真机打通（CEM 通道）⇒ 如实显示"守护中"，
  // 且必须点明底座（SCG）与通道（CEM），让用户知道这次承诺是真的。
  const off = proto.describeVmKeepAlive.call(ctx, {
    ...vm, vmStatus: '已关机', vmStatusCode: 0
  });
  assert.strictEqual(off.running, false, '前提：该机必须被判为已关机');
  assert.ok(/SCG/.test(off.actionText), `SCG 关机态必须点明底座，实际: ${off.actionText}`);
  assert.ok(
    /自动开机守护中（CEM）/.test(off.actionText),
    `SCG 开机已真机打通（CEM），关机+守护必须如实显示守护中，实际: ${off.actionText}`
  );
});

// ---------------------------------------------------------------------------
// 组 30 追加 · "零应答"不得被渲染成一个字节（编造数据 = 失真）
//
// 现场日志（2026-09-26）：「SCG auth 失败：byte[0]=0x0」。这句话读起来像服务端
// 明确回了零字节，实际上 SCG 侧**一个字节都没回**（超时未回包 / 连接已被断开）：
// 旧代码写的是 `(resp.length ? resp[0] : 0)` —— 空应答被兜底成 0 ⇒ 编造出一个
// 不存在的字节值。同一分支的正确语义是 -1（即"这个字节不存在"），
// 而不是 0（"这个字节等于 0"）。
// 危害：把排查方向从"通道根本没应答"带偏到"协议首字节对不上"——
// 这正是"假故障也是失真"那一类：故障是真的，但描述是编的。
// ---------------------------------------------------------------------------

test('静态：SCG auth 的"零应答"不得被兜底成一个字节值（0 是编出来的）', () => {
  const code = stripComments(read('app/ydpc/scg_keepalive.js'));
  assert.ok(
    !/\(resp\.length \? resp\[0\] : 0\)/.test(code),
    '空应答兜底成 0 是编造数据（把"没收到"写成"收到了 0x00"）—— 必须显式区分零应答'
  );
  assert.ok(
    /SCG_AUTH_NO_RESPONSE/.test(code) && /无应答/.test(code),
    '零应答必须有独立分支与机器可读错误码（否则又会被混进"字节不符"这一类）'
  );
});

testAsync('行为：SCG 服务端一个字都不回时，必须报"无应答"而不是"byte[0]=0x0"', async () => {
  const net = require('net');
  const { scgConnectOnce } = require(path.join(ROOT, 'app', 'ydpc', 'scg_keepalive.js'));
  // 服务端收下 TCP 连接，但一个字都不回 —— 复刻现场情形。
  // ⚠️ 必须自己收好 socket 并显式 destroy：服务端 socket 停在半开态时
  // `await new Promise(res => srv.close(res))` 的回调**永不触发**，
  // 而 Node 在事件循环耗尽时会**以退出码 0 静默退出**
  //（现场实测：整张回归测试网一行输出都没有、退出码 0 —— 与"全绿"无法区分）。
  const held = [];
  const srv = net.createServer((s) => { held.push(s); /* 静默：不回包、也不主动断开 */ });
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const port = srv.address().port;
  let threw = null;
  try {
    await scgConnectOnce({ host: '127.0.0.1', port, scAuthCode: 'X', vmId: '9', timeoutMs: 400 });
  } catch (e) { threw = e; }
  for (const s of held) { try { s.destroy(); } catch (e) { /* 已断开 */ } }
  srv.close(); // 不 await：见上方说明

  assert.ok(threw, '服务端不回包时必须抛错，绝不能当成"认证通过"继续往下走');
  assert.strictEqual(
    threw.code, 'SCG_AUTH_NO_RESPONSE',
    '必须给出"无应答"这一档（不是"字节不符"）—— 两者的排查方向完全不同'
  );
  assert.ok(/无应答/.test(threw.message), `文案必须点明"零应答"，实际: ${threw.message}`);
  assert.ok(
    !/byte\[0\]=0x0/.test(threw.message),
    `绝不能把"一个字都没收到"写成 byte[0]=0x0（编造数据），实际: ${threw.message}`
  );
});

// ============================================================================
// 组 31 · SCG 底座下的 UI 分叉（用户 2026-09-26：「另一套 SCG 的保活，下面的
//        自动化保活开关下面的内容是不是也要变掉了」）
// ----------------------------------------------------------------------------
// 为什么必须分叉而不是"把 raw ZTEC 改成原生协议"一句话了事：SCG 与 ZTE 的差别**不是**
// 措辞差别，而是**能力差别**：
//   · SCG 材料里没有 cagIp / connectStr ⇒ 它不走 CAG 握手，开机/保活走 CEM 控制面；
//   · SCG 的"显示面是否真的出图"未在本项目被证明 ⇒ 不得沿用 ZTE 的「真保活」措辞。
// 因此三处必须按底座分叉渲染，否则就是把"做不到"渲染成"做得到"（假承诺）：
//   ① 开关区的「自动开机守护」——SCG 走 **CEM 通道**（文案按底座分流）；
//   ② 数据面/控制面开关的文案——SCG 不得写成 raw ZTEC / CAG 握手；
//   ③ 单机控制行的「🛡️守护」与「🖥️开机」——所有底座恒渲染，开机按底座走 CAG/CEM。
// 【2026-09-26 第三轮 · 用户】「已经顺利开机了，那么恢复这几个按钮……把你成功试验的
//   开机逻辑放到这个按钮中」—— SCG 开机已真机验证（畅享版：getConnectInfo 触发开机，
//   ~77 秒后运行中）。此前"整块不渲染"的删除决定**随之作废**：控件恢复渲染，
//   且必须接 CEM 开机（cemBootVm）。原文案里的"SCG 机无效"是过时的假承诺，一并禁止。
// 另有一条**容易漏掉的腐化点**：5 秒增量轮询会就地覆写守护胶囊的文案，必须保留
//   "按元素存在性跳过"——元素不存在时 getElementById 为 null 天然跳过，不造幽灵控件。
// ============================================================================
group('组 31 · SCG 底座下的 UI 分叉（开关区 / 单机控制行 / 增量同步）');

test('静态：底座画像必须只读已持久化的 vendor，且**不得**按名称猜底座', () => {
  assert.ok(
    /const _ydpcAllScg = vms\.length > 0/.test(appJs),
    '移动爱家卡片必须有"整账号是否全为 SCG 底座"的判定（开关区据此分叉）'
  );
  assert.ok(
    /const _ydpcVendors = Array\.from\(new Set\(/.test(appJs) &&
      /\(v && v\.vendor\)/.test(appJs),
    '底座画像必须取自 vm.vendor（由后端 refreshVms 持久化），前端不自行嗅探'
  );
  assert.ok(
    /const _isScgVm = \(v\) => String\(\(v && v\.vendor\) \|\| ''\)\.toUpperCase\(\) === 'SCG'/.test(appJs),
    '单机判定必须收敛到一个只读 vendor 的小函数（四处复用同一判据）'
  );
  assert.ok(
    !/家庭/.test(appJs),
    '前端不得再按名称字样（"家庭"等）猜底座 —— 猜测的代价是真 SCG 机被硬判成 ZTE 盲拨'
  );
  assert.ok(
    /_ydpcMixedBase/.test(appJs),
    '混挂多底座必须降级为中性文案（宁可少说，不可说错）'
  );
});

test('静态：「自动开机守护」对全底座恒渲染（SCG 走 CEM 通道 · 真机已验证），过时假承诺文案禁止复活', () => {
  // 【2026-09-26 第三轮】SCG 开机真机打通 ⇒ "整块不渲染"的删除决定作废，控件必须恒渲染：
  assert.ok(
    !/\$\{_ydpcAllScg \? '' : `<div class="feature-row">/.test(appJs),
    '守护开关块不得再按 _ydpcAllScg 隐藏 —— SCG 开机已打通，隐藏它等于砍掉真功能'
  );
  assert.ok(
    /自动开机守护（CEM 通道）/.test(appJs),
    'SCG 全底座账号必须显示 CEM 通道文案（开机真机已验证）'
  );
  assert.ok(
    /自动开机守护（CAG 通道）/.test(appJs),
    'ZTE 底座必须保留原有开关（分叉≠把功能删掉）'
  );
  assert.ok(
    /CAG\/CEM 通道 · 按底座自动分流/.test(appJs),
    '混挂多底座必须写明按底座自动分流（ZTE→CAG / SCG→CEM）'
  );
  assert.ok(
    !/SCG 机无效/.test(appJs),
    '"SCG 机无效"是过时的假承诺 —— SCG 开机已打通，该文案不得复活'
  );
  assert.ok(
    !/自动开机守护（SCG 底座无此通道）/.test(appJs),
    '占位文案必须整体删除（用户 2026-09-26 第二轮：「都删掉吧」）'
  );
  assert.ok(
    /onchange="toggleFeature\('\$\{acc\.id\}', 'autoBoot', this\.checked\)"/.test(appJs),
    '账号级守护开关必须仍然走 toggleFeature(autoBoot)（分叉≠换判定入口）'
  );
});

test('静态：数据面 / 控制面开关文案必须按底座分叉（SCG 不得被写成 raw ZTEC / CAG 握手）', () => {
  assert.ok(
    /数据面保活（SCG · trunk\+SPICE）/.test(appJs),
    'SCG 底座的数据面开关必须写明它走的是 trunk+SPICE'
  );
  assert.ok(
    /控制面保活（SOHO 心跳 · SCG 无 CAG 握手）/.test(appJs),
    'SCG 没有 cagIp ⇒ 控制面开关必须写明"无 CAG 握手"，只驱动 SOHO 心跳'
  );
  // 反向：ZTE 侧文案一字不得少
  assert.ok(/数据面保活（raw ZTEC \/ TLS\+SPICE · 真保活）/.test(appJs), 'ZTE 侧数据面文案必须保留');
  assert.ok(/控制面保活（CAG 握手 \+ SOHO 心跳）/.test(appJs), 'ZTE 侧控制面文案必须保留');
  assert.ok(appJs.includes('移动爱家 ZTEC 握手与心跳监视'), 'ZTE 侧监视板块标题必须保留');

  // 诚实性：ZTE 侧才允许用「真保活」；SCG 侧的文案里不得出现
  const scgLabel = appJs.match(/'📡 数据面保活（SCG · [^']*'/);
  assert.ok(scgLabel, '未找到 SCG 数据面文案（结构已变，请同步本断言）');
  assert.ok(
    !/真保活/.test(scgLabel[0]),
    'SCG 数据面在本项目**尚未被证明**，其开关文案不得沿用 ZTE 的「真保活」措辞'
  );
});

test('静态：单机控制行的守护 / 开机控件对 SCG 恢复渲染（开机按底座走 CAG/CEM）', () => {
  assert.ok(
    !/🛡️守护: 无通道/.test(appJs),
    'SCG 机器的守护占位必须整体删除（用户原话：「守护：无通道的按钮可以直接去掉了」）'
  );
  assert.ok(
    !/🖥️开机: 不支持/.test(appJs),
    'SCG 机器的开机占位必须整体删除（用户原话：「开机：不支持……可以直接去掉了」）'
  );
  // 【2026-09-26 第三轮】SCG 控件恢复渲染 —— 隐藏用的条件必须消失：
  assert.ok(
    !/\$\{_isScgVm\(vm\) \? '' : `<button type="button" class="pill-toggle-btn/.test(appJs),
    '守护胶囊不得再按 _isScgVm 隐藏 —— SCG 开机已打通，控件恢复渲染'
  );
  assert.ok(
    !/!isRunning && !_isScgVm\(vm\)/.test(appJs),
    '「🖥️开机」不得再把 SCG 排除在渲染条件外 —— SCG 关机时同样要有可点的开机按钮'
  );
  assert.ok(
    /通过 CEM 官方通道拉起这台云电脑（深信服底座/.test(appJs),
    'SCG 机器的开机按钮必须标明走 CEM 通道（真机已验证）'
  );
  // 双向：无论底座，控件必须仍然可点且走同一套函数
  assert.ok(
    /onclick="toggleVmFeature\('\$\{acc\.id\}', '\$\{usid\}', 'autoBootEnabled'/.test(appJs),
    '守护胶囊必须仍然走 toggleVmFeature(autoBootEnabled)'
  );
  assert.ok(
    /onclick="bootYdpcVm\('\$\{acc\.id\}', '\$\{usid\}'/.test(appJs),
    '开机按钮必须仍然走 bootYdpcVm（后端按底座分流 CAG/CEM）'
  );
});

test('静态：5 秒增量轮询按元素存在性同步（SCG 控件恢复渲染后同样被同步，不造幽灵控件）', () => {
  assert.ok(
    /if \(pAutoBoot\) \{/.test(appJs),
    '就地覆写守护胶囊前必须判元素存在 —— 元素不存在的机器 getElementById 返回 null 即天然跳过'
  );
  assert.ok(
    !/pAutoBoot\.disabled/.test(appJs),
    '不得保留 disabled 占位过滤 —— 控件已全部真实渲染，再留着它等于承认"还有一个按不动的胶囊"存在'
  );
  assert.ok(
    /pAutoBoot\.innerText = `🛡️守护: /.test(appJs),
    '守护胶囊（含 SCG 机）必须被 5 秒轮询同步（分叉≠把同步删掉）'
  );
});

test('静态：SCG 开机 CEM 接线（bootVmViaCag SCG 分支 → bootVmViaCem → cemBootVm）', () => {
  const scg = stripLineComments(read('app/ydpc/scg_keepalive.js'));
  const ydpc = stripLineComments(read('app/ydpc/ydpc_client.js'));
  // 数据面 / 开机共用的 CEM 开机函数必须存在：
  assert.ok(/async function cemBootVm\(/.test(scg), 'cemBootVm（OAuth → getConnectInfo 触发开机 → ready 轮询）必须存在');
  assert.ok(/timeoutMs: 120000/.test(scg), 'getConnectInfo 对冷启动机器必须放大超时到 120s（真机实测 >30s 才响应）');
  assert.ok(/maxWaitSeconds/.test(scg) && /getVmReadyStatus/.test(scg), '必须轮询 getVmReadyStatus 至 readyStatus=1');
  // 开机按钮 / 守护自动开机 → bootVmViaCag → SCG 分支必须接 CEM：
  assert.ok(/async bootVmViaCem\(/.test(ydpc), 'ydpc_client 必须有 bootVmViaCem（SCG 开机的 CEM 实现）');
  assert.ok(
    /return await this\.bootVmViaCem\(userServiceId, accName, firmAuth\);/.test(ydpc),
    'bootVmViaCag 的 SCG 分支必须转接 bootVmViaCem（复用已取到的 firmAuth）'
  );
  assert.ok(
    !/暂不支持自动开机/.test(ydpc),
    '"SCG 底座暂不支持自动开机"的过时拒绝必须删除 —— 开机已真机打通'
  );
  assert.ok(/maxWaitSeconds: 180/.test(ydpc), '开机路径的就绪等待预算必须 ≥180s（真机实测 ~77s 拉起）');
  // 诚实性：未就绪≠失败 —— 必须区分"已触发启动中"与"完成"
  assert.ok(/开机指令已下发/.test(ydpc), '等待窗口内未就绪必须如实报"已下发、启动中"，不得虚报完成');
});

test('静态：CEM 开机必须把 504/超时当"在途"（真机 2026-09-27：504 后机器照样被拉起）', () => {
  const scg = stripLineComments(read('app/ydpc/scg_keepalive.js'));
  const ydpc = stripLineComments(read('app/ydpc/ydpc_client.js'));
  // ① getConnectInfo 必须把 5xx 与网络超时标记为可重试（在途），而不是致命失败：
  assert.ok(/res\.status >= 500/.test(scg), 'getConnectInfo 必须把 HTTP 5xx（含 504）识别为可重试');
  assert.ok(/err\.retryable = true/.test(scg), '5xx/超时必须携带 retryable 标记（在途语义）');
  assert.ok(/if \(!e\.retryable\) throw e;/.test(scg), '非可重试错误（OAuth 被拒等）必须原样抛出，不得吞');
  assert.ok(/pending: true/.test(scg), '预算耗尽必须返回 pending（开机在途），不得抛致命错误');
  // ② 开机调用方必须先做独立状态核验再下结论（对齐实测结论文档的核验纪律）：
  assert.ok(/async _verifyVmRunning\(/.test(ydpc), '必须有独立状态核验（走 SOHO 列表接口，不依赖开机链路自证）');
  const verifyCalls = (ydpc.match(/this\._verifyVmRunning\(/g) || []).length;
  assert.ok(
    verifyCalls >= 2,
    `开机异常与"在途未就绪"两条路径都必须做独立核验（实际 ${verifyCalls} 处）—— 少一处就会把已成功的开机报成失败`
  );
  const vIdx = ydpc.indexOf('async _verifyVmRunning');
  assert.ok(
    vIdx > -1 && /listCloudPcs/.test(ydpc.slice(vIdx, vIdx + 400)),
    '核验函数体内必须走独立的云电脑列表接口（不得只看开机链路自己的返回）'
  );
  assert.ok(
    /CEM 开机流程异常/.test(ydpc),
    'CEM 异常必须落到日志（此前直接冒泡到 toast，日志里什么都没有）'
  );
  assert.ok(
    /开机已在途并核实生效|开机已生效：独立状态接口显示机器已在运行/.test(ydpc),
    '独立核验显示运行中时必须报"开机生效"，绝不把已成功的开机报成失败'
  );
});

test('静态：移动爱家卡片分支同样不得出现"已保活/保活成功"（诚实性红线，与移动公众一致）', () => {
  const cStart = appJs.indexOf('// 📱 移动云电脑专属卡片呈现');
  const cEnd = appJs.indexOf('// ☁️ 天翼云电脑专属卡片呈现');
  assert.ok(cStart > -1 && cEnd > cStart, '无法定位移动爱家卡片分支（结构已变，请同步本断言）');
  const ydpcBranch = appJs.slice(cStart, cEnd);
  assert.ok(
    !/已保活|保活成功|保证不被关机|已完成保活/.test(ydpcBranch),
    '移动爱家卡片不得出现"已保活/保活成功"等未经证实的结论 —— ' +
      'SCG 通道连"是否观察到显示数据"都只是如实打点，更不得给出保活结论'
  );
});

// ============================================================================
// 组 32 · 电源状态判据唯一化 + 「没做事 ≠ 成功」（用户 2026-09-26 现场日志）
// ----------------------------------------------------------------------------
// 现场症状：SCG 机「家庭云电脑畅享版」状态是「未开机」，卡片显示"已关机"，
//   但保活循环每 10 分钟仍对它打出一条 success 级的「ZTEC CAG TCP 握手保活成功」。
// 两个并存的缺陷：
//   ① **判据分叉**：runCycle 与 MQTT 预检各就地重写了一份"是否关机"，都漏掉了
//      「未开机」文案与 vmStatusCode === 0（权威 isYdpcVmOff() 两者都算关机）
//      ⇒ 同一台机器"卡片说关机、循环说在跑"，于是照常打心跳与握手；
//   ② **假成功**：sendHeartbeat / pingCag 对关机机是**返回** { success:false } 而非抛错，
//      而 runWithGrade 只判"有没有抛" ⇒ 记成成功并打出 success 日志。
// 判据只允许存在一份；"没做事"必须与"做过且成功"区分开。
// ============================================================================
group('组 32 · 电源状态判据唯一化 + 「没做事 ≠ 成功」');

function loadPowerStateFn() {
  const m = ydpcCode.match(/function isYdpcVmOff\(vm\) \{[\s\S]*?\n\}/);
  assert.ok(m, '无法抽取 isYdpcVmOff（结构已变，请同步本断言）');
  // eslint-disable-next-line no-new-func
  return new Function(`${m[0]}\nreturn isYdpcVmOff;`)();
}

test('行为：关机判定必须唯一收敛到 isYdpcVmOff（含「未开机」与状态码 0）', () => {
  const isOff = loadPowerStateFn();
  // 现场真机样本（2026-09-26 getFirmAuth 同批取得）：深信服机「家庭云电脑畅享版」
  assert.strictEqual(isOff({ vmStatus: '未开机', vmStatusCode: 0 }), true, '「未开机」必须判为已关机');
  assert.strictEqual(isOff({ vmStatusCode: 0 }), true, '状态码 0 必须判为已关机');
  assert.strictEqual(isOff({ vmStatus: '已关机', vmStatusCode: 23 }), true, '「已关机」仍必须判为关机');
  assert.strictEqual(isOff({ vmStatus: '运行中', vmStatusCode: 1 }), false, '「运行中」不得误判为关机');
});

test('静态：不得再就地重写关机判据（两处调用必须走同一份权威实现）', () => {
  assert.ok(
    /function isYdpcVmOff\(vm\) \{/.test(ydpcCode),
    '权威判据 isYdpcVmOff 必须仍定义在 ydpc_client.js 顶部'
  );
  assert.ok(
    !/String\(vm\.vmStatus \|\| ''\)\.includes\('关机'\)/.test(ydpcCode),
    'ydpc_client.js 不得再出现就地重写的关机判据 —— 漏一个状态串（如「未开机」）' +
      '就会与卡片口径打架：卡片说已关机、循环说在跑，然后对关机机打心跳'
  );
  const calls = ydpcCode.split('const isVmOff = isYdpcVmOff(vm);').length - 1;
  assert.strictEqual(
    calls,
    2,
    `MQTT 预检与保活循环两处都必须走 isYdpcVmOff(vm)，实际 ${calls} 处（判定不允许有两份口径）`
  );
});

testAsync('行为：对已关机机器 sendHeartbeat / pingCag 必须报 success:false（"待命"不是"完成"）', async () => {
  const { YdpcClient } = require(path.join(ROOT, 'app', 'ydpc', 'ydpc_client.js'));
  const account = {
    id: 'yd_probe_test',
    name: '测试账号',
    // 现场样本：SCG 机「家庭云电脑畅享版」= vmStatus「未开机」+ vmStatusCode 0
    vms: [{ userServiceId: 41371897, vmName: '家庭云电脑畅享版', vmStatus: '未开机', vmStatusCode: 0 }],
    features: {}
  };
  const client = new YdpcClient(account, {
    appendLog: () => {},
    sendNotification: () => {},
    saveConfig: () => {}
  });
  const hb = await client.sendHeartbeat(41371897);
  assert.strictEqual(hb && hb.success, false, 'SOHO 心跳：机器没开机时绝不能报成功');
  const cag = await client.pingCag(41371897, 1);
  assert.strictEqual(cag && cag.success, false, 'CAG 握手：机器没开机时绝不能报成功');
  assert.ok(
    !/success: true, message: '云电脑处于关机状态'/.test(ydpcCode),
    '"关机待命"必须是 success:false —— 旧写法（success:true）正是假成功的源头'
  );
  const offReturns = ydpcCode.split("return { success: false, message: '云电脑处于关机状态' };").length - 1;
  assert.strictEqual(offReturns, 2, `sendHeartbeat 与 pingCag 的关机契约必须一致，实际 ${offReturns} 处`);
});

test('静态：runWithGrade 必须把「不抛异常但 success:false」判为 skipped（不得记成功）', () => {
  assert.ok(
    /r && r\.success === false/.test(ydpcCode),
    'runWithGrade 必须识别"回调没抛异常、但明确没做事"—— 只看"有没有抛"会把' +
      '关机机的 pingCag/sendHeartbeat 记成成功（用户 2026-09-26 看到的就是这条假日志）'
  );
  assert.ok(/skipped: true/.test(ydpcCode), '识别后必须标成 skipped，供调用点与真失败区分');
  assert.ok(
    /!hbFail\.skipped/.test(ydpcCode) && /!cagFail\.skipped/.test(ydpcCode),
    'SOHO 心跳与 CAG 握手两个调用点都必须排除 skipped —— 否则会继续打「握手保活成功」'
  );
  // 反向：真失败的分级告警不得被顺手删掉（skip 与 fail 是两码事）
  assert.ok(
    /SOHO 心跳暂不可用\(软失败,不熔断\)/.test(ydpcCode) &&
      /SOHO 心跳\$\{hbFail\.retried \? '重登后仍失效' : '异常'\}/.test(ydpcCode),
    'SOHO 心跳的真失败分级告警必须保留（分叉≠删除）'
  );
  assert.ok(
    /CAG 握手软失败\(不熔断\)/.test(ydpcCode),
    'CAG 握手的软失败告警必须保留（分叉≠删除）'
  );
});

test('静态：手动心跳 / CAG 按钮必须把「机器未开机」渲染成等待，而不是失败', () => {
  const helper = appJs.match(/function isVmOffSkipResult\(data\) \{[\s\S]*?\n\}/);
  assert.ok(helper, '前端必须有一个统一的"未开机 ⇒ 本次未执行"识别函数');
  assert.ok(
    /data\.success === false && !data\.error/.test(helper[0]),
    '识别条件必须排除 400 兜底路径（那条带 error 字段，是真失败）'
  );
  assert.ok(
    /关机/.test(helper[0]) && /未开机/.test(helper[0]),
    '必须按后端文案（"云电脑处于关机状态"）识别 —— 关机是"待命"，不是"异常"'
  );
  // 只数**调用点**（函数定义那一行也含同名字样，不能用裸字符串计数）
  const CALL = 'else if (isVmOffSkipResult(data)) {';
  const uses = appJs.split(CALL).length - 1;
  assert.strictEqual(uses, 2, `手动心跳与手动 CAG 两个按钮都必须区分"未执行"与"失败"，实际 ${uses} 处`);
  assert.ok(
    /showToast\("云电脑未开机，本次未发送心跳（开机后会自动继续）", "info"\)/.test(appJs),
    '未开机时的心跳提示必须是 info 等待语义'
  );
  assert.ok(
    /showToast\("云电脑未开机，本次未发起 CAG 握手（开机后会自动继续）", "info"\)/.test(appJs),
    '未开机时的 CAG 提示必须是 info 等待语义'
  );
  // 顺序：未执行的分支必须排在失败分支之前，否则照样渲染成报错
  assert.ok(
    appJs.indexOf(CALL) < appJs.indexOf('CAG 握手失败: '),
    '未开机分支必须排在 CAG 失败分支之前'
  );
  assert.ok(
    appJs.lastIndexOf(CALL) < appJs.indexOf('心跳异常: '),
    '未开机分支必须排在心跳失败分支之前'
  );
});

// ============================================================================
// 组 33 · 数据面「假活跃」与 CAG 材料缺失
//        （用户 2026-09-26 现场原话："我一台已经开机了，为什么无法保活？一直自动关机"）
//
// 两处真实缺陷 —— 都不报错、都不影响启动，只有用户会发现：
//   ① 抑制控制面的判据是 `task.running`：一个**每轮都抛错、从未建立过隧道**的重试循环
//      同样是 running ⇒ 数据面（做不成事）在跑，却把控制面（SOHO 心跳 + CAG 握手）压住
//      ⇒ 这台机器**一条保活动作都没有** ⇒ 平台按"无活动"把它关机。
//      同期告警里还写着"数据面保活=活跃" —— 与"假成功"同源的**假活跃**。
//   ② `String(firmAuth.cagIp || firmAuth.cagHost)` 在两者皆空时得到**字面量 "undefined"**，
//      于是真的去解析一个名叫 undefined 的主机 ⇒ `getaddrinfo ENOTFOUND undefined`
//      （用户贴出的原句），再被 classifyZteError 按 /ENOTFOUND|getaddrinfo/ 判成 hard
//      ⇒ 每轮一条 error 告警：把"这台机器没有这条通道"报成了"链路故障"。
// ============================================================================

test('静态：数据面"在场"判据不得只看 task.running（连续失败必须交还控制面）', () => {
  const fn = ydpcCode.match(/isDataPlaneActive\(usid\) \{[\s\S]*?\n  \}/);
  assert.ok(fn, '未找到 isDataPlaneActive 实现');
  assert.ok(
    /failStreak/.test(fn[0]) && /DATA_PLANE_FAIL_LIMIT/.test(fn[0]),
    'isDataPlaneActive 必须把"连续失败次数"纳入判据 —— 只看 task.running 会让一个' +
      '每 30s 抛错、从未建过隧道的任务把控制面永久压住（现场：机器一条保活动作都没有）'
  );
  assert.ok(
    !/return !!\(task && task\.running\);/.test(ydpcCode),
    '旧判据（只看 running）不得复活 —— 那正是"假活跃"的定义'
  );
  const progress = ydpcCode.split('this._noteDataPlaneProgress(task, usid, name);').length - 1;
  assert.ok(progress >= 3, `SCG 切片 / TLS 会话建立 / raw 隧道建成 三处都必须计为"有进展"，实际 ${progress} 处`);
  const failures = ydpcCode.split('this._noteDataPlaneFailure(task, usid, name, errMsg);').length - 1;
  assert.ok(failures >= 2, `"SCG 材料未下发"与"通用异常"两条错误分支都必须累加计数，实际 ${failures} 处`);
  assert.ok(
    /已交还控制面保活/.test(ydpcCode),
    '降级必须留证（写明控制面已接管）—— 否则用户只看到"数据面=活跃"的结论，看不到其实每 30s 都在失败'
  );
  // 留证的**措辞**也必须按底座分叉。SCG 底座的 firm-auth 里根本没有 cagIp
  // （只有 scgIp/scgTcpPort/scAuthCode），控制面上不存在"CAG 握手"这个动作 ——
  // 笼统写"已交还控制面保活（SOHO 心跳 + CAG 握手）"就是在告诉用户
  // 一条**在这台机器上不存在**的保活通道正在跑，与"假成功"同源的失真。
  assert.ok(
    /task\.routeKind === 'SCG'/.test(ydpcCode) && /SCG 底座无 CAG 握手通道/.test(ydpcCode),
    '降级文案必须区分 SCG 底座（无 CAG 握手通道）—— 否则等于宣称一条不存在的保活通道在运行'
  );
  // 但"有分叉"不等于"分叉拿得到标签"：task.routeKind 必须**由 vm 写入**。
  // 写死成空串时，上面的分叉就成了空转 —— 所有底座（含 SCG）都会退回 ZTE 措辞。
  const taskObj = ydpcCode.match(/const task = \{[\s\S]*?\n    \};/);
  assert.ok(taskObj, '未找到 startDataPlaneTask 里的 task 对象字面量');
  assert.ok(
    /routeKind:\s*\(vm && vm\._route && vm\._route\.kind\)/.test(taskObj[0]),
    'task.routeKind 必须从 vm._route.kind 写入 —— 写死空串会让 SCG 机退回"CAG 握手"措辞'
  );
});

testAsync('行为：数据面连续失败到阈值后必须判为"不在场"（控制面必须拿回保活权）', async () => {
  const { YdpcClient } = require(path.join(ROOT, 'app', 'ydpc', 'ydpc_client.js'));
  const logs = [];
  const client = new YdpcClient({ id: 'yd_dp_test', name: '测试账号', vms: [], features: {} }, {
    appendLog: (tag, message, level) => logs.push(`${tag}|${level}|${message}`),
    sendNotification: () => {},
    saveConfig: () => {}
  });
  const usid = 41371819;
  const task = { running: true, failStreak: 0, demoted: false, socket: null };
  client.dataPlaneTasks.set(String(usid), task);

  assert.strictEqual(client.isDataPlaneActive(usid), true, '刚启动（尚未失败）应当算在场');
  client._noteDataPlaneFailure(task, usid, '测试账号', '模拟失败 A');
  assert.strictEqual(client.isDataPlaneActive(usid), true, '单次失败仍给一次机会（避免一次抖动就交还）');

  client._noteDataPlaneFailure(task, usid, '测试账号', '模拟失败 B');
  assert.strictEqual(
    client.isDataPlaneActive(usid), false,
    '连续失败达阈值 ⇒ 隧道并不存在 ⇒ 必须交还控制面（这就是"一直自动关机"的解法）'
  );
  const demoteLines = logs.filter((l) => l.includes('已交还控制面保活'));
  assert.strictEqual(demoteLines.length, 1, '同一次降级只允许留证一次（不得每轮刷屏）');

  client._noteDataPlaneFailure(task, usid, '测试账号', '模拟失败 C');
  assert.strictEqual(
    logs.filter((l) => l.includes('已交还控制面保活')).length, 1,
    '已降级状态下的继续失败不得重复刷屏'
  );

  // ── 措辞按底座分叉（SCG 机器不得被宣称"CAG 握手"在保活）──────────────
  // 现场就是 SCG 机：firm-auth 无 cagIp ⇒ 控制面上**没有** CAG 握手这条路。
  const scgUsid = 29566229;
  const scgLogs = [];
  const scgClient = new YdpcClient(
    { id: 'yd_dp_scg', name: '测试账号', vms: [], features: {} },
    {
      appendLog: (tag, message, level) => scgLogs.push(`${tag}|${level}|${message}`),
      sendNotification: () => {},
      saveConfig: () => {}
    }
  );
  const scgTask = { running: true, failStreak: 0, demoted: false, socket: null, routeKind: 'SCG' };
  scgClient.dataPlaneTasks.set(String(scgUsid), scgTask);
  scgClient._noteDataPlaneFailure(scgTask, scgUsid, '测试账号', 'SCG auth 失败：byte[0]=0x0');
  scgClient._noteDataPlaneFailure(scgTask, scgUsid, '测试账号', 'SCG auth 失败：byte[0]=0x0');
  const scgDemote = scgLogs.filter((l) => l.includes('已交还控制面保活'));
  assert.strictEqual(scgDemote.length, 1, 'SCG 机的降级同样必须留证（且只一次）');
  assert.ok(
    /SCG 底座无 CAG 握手通道/.test(scgDemote[0]),
    'SCG 底座没有 CAG 握手通道 ⇒ 降级文案必须如实说明它只剩什么'
  );
  assert.ok(
    !/SOHO 心跳 \+ CAG 握手/.test(scgDemote[0]),
    '不得对 SCG 机器宣称"CAG 握手"参与保活 —— 这条通道在 SCG 上根本不存在（失真）'
  );

  // 行为：底座标签必须真的由 startDataPlaneTask 写进 task。
  // 只断言"源码里有 routeKind === 'SCG'"是不够的 —— 把赋值写死成空串，分叉照样存在却永不生效。
  const dpClient = new YdpcClient(
    { id: 'yd_dp_tag', name: '测试账号', vms: [], features: {} },
    { appendLog: () => {}, sendNotification: () => {}, saveConfig: () => {} }
  );
  dpClient.sohoClient = { sohoToken: null, getFirmAuth: async () => ({}) };
  // login 永不 resolve ⇒ loop 停在第一行，我们只观察"同步写入 task"这一段：
  // 不触网、不留定时器、也不进任何错误分支（悬挂 promise 无害）。
  dpClient.login = () => new Promise(() => {});
  dpClient.startDataPlaneTask({ _route: { kind: 'SCG' } }, '88001', '测试账号');
  const tagged = dpClient.dataPlaneTasks.get('88001');
  assert.ok(tagged, 'startDataPlaneTask 必须把任务登记进 dataPlaneTasks');
  assert.strictEqual(
    tagged.routeKind, 'SCG',
    'startDataPlaneTask 必须把 vm 的底座标签写进 task —— 否则 SCG 机的降级留证会谎称"CAG 握手在保活"'
  );
  dpClient.startDataPlaneTask({ _route: { kind: 'ZTE' } }, '88002', '测试账号');
  assert.strictEqual(
    dpClient.dataPlaneTasks.get('88002').routeKind, 'ZTE',
    'ZTE 机同样要如实带标签（不得一律写死同一边）'
  );

  client._noteDataPlaneProgress(task, usid, '测试账号');
  assert.strictEqual(client.isDataPlaneActive(usid), true, '隧道重建后必须恢复在场（降级不得被永久焊死）');
  assert.ok(logs.some((l) => l.includes('数据面已恢复')), '恢复也必须有留证（状态变化是双向的）');

  // 任务停掉之后一律不算在场
  task.running = false;
  assert.strictEqual(client.isDataPlaneActive(usid), false, '任务已停止 ⇒ 当然不算在场');
});

testAsync('行为：CAG 材料缺失必须在**拨号前**明确拒绝（不得把 undefined 当主机名去查 DNS）', async () => {
  const { performCagAuthHold } = require(path.join(ROOT, 'app', 'ydpc', 'cag_client.js'));
  const t0 = Date.now();
  let err = null;
  try {
    await performCagAuthHold({ vmId: '41371819' }, 0);
  } catch (e) {
    err = e;
  }
  const cost = Date.now() - t0;

  assert.ok(err, 'cagIp / cagHost 皆空时必须**当场拒绝**，绝不能带着 undefined 去拨号');
  assert.strictEqual(err.code, 'CAG_MATERIAL_MISSING', '必须带机器可读错误码，供调用方按"没材料"处理');
  assert.ok(/未下发 CAG 连接材料/.test(err.message), '文案必须点明"没有材料"，不能伪装成网络故障');
  assert.ok(!/undefined/.test(err.message), '文案里不得出现 undefined（那正是旧 bug 的指纹）');
  assert.ok(cost < 500, `必须在拨号前当场拒绝（实测 ${cost}ms）—— 明显变慢说明已经去碰网络了`);

  const cagCode = stripComments(read('app/ydpc/cag_client.js'));
  assert.ok(
    !/String\(firmAuth\.cagIp \|\| firmAuth\.cagHost\)/.test(cagCode),
    '旧写法 String(firmAuth.cagIp || firmAuth.cagHost) 得到字面量 "undefined" —— ' +
      '本轮现场 getaddrinfo ENOTFOUND undefined 的根因，不得复活'
  );
  assert.ok(
    /Number\(a\.cagPort \|\| 8899\)/.test(cagCode),
    'cagPort 缺省仍要保持历史默认 8899（别顺手把能正常工作的 ZTE 机改坏）'
  );
});

test('静态：pingCag 必须对 SCG 机 / 材料缺失**提前拒绝**（跳过语义，而不是失败）', () => {
  const fn = ydpcCode.match(/async pingCag\(userServiceId, holdSeconds = 3\) \{[\s\S]*?\n  \}/);
  assert.ok(fn, '未找到 pingCag 实现');
  const body = fn[0];
  assert.ok(
    /currentVm\.vendor === 'SCG'/.test(body),
    'SCG 机没有 CAG 通道（firm-auth 里 cagIp/cagPort/vmcIp 全空）⇒ 必须提前拒绝，不得去拨'
  );
  assert.ok(/未下发 CAG 连接材料/.test(body), '材料缺失必须在拨号前拒绝 —— ENOTFOUND undefined 的源头');
  assert.ok(
    body.indexOf("currentVm.vendor === 'SCG'") < body.indexOf('performCagAuthHold'),
    'SCG 判定必须排在真正拨号之前'
  );
  assert.ok(
    body.indexOf('未下发 CAG 连接材料') < body.indexOf('performCagAuthHold'),
    '材料判定必须排在真正拨号之前'
  );
  // 三条"没做事"都必须是 return（而非 throw）：抛错会被 runWithGrade 记成真失败并弹 error 告警
  const returns = body.split('return { success: false, message:').length - 1;
  assert.ok(returns >= 3, `关机 / SCG / 材料缺失 三种"没做事"都必须 return success:false，实际 ${returns} 处`);

  // 前端必须同样认识这两类文案，否则手动点按钮会把"跳过"渲染成「握手失败」
  // （断言打在**函数体**上，不打在文件上 —— 否则改了同文件的注释就能让断言假绿）
  const helper = appJs.match(/function isVmOffSkipResult\(data\) \{[\s\S]*?\n\}/);
  assert.ok(helper, '前端必须保留统一的"未执行"识别函数');
  assert.ok(
    /未发起/.test(helper[0]),
    '识别函数必须认识"未发起" —— 否则 SCG 机/材料缺失被点手动按钮时会渲染成失败（假故障）'
  );
});

testAsync('行为：pingCag 对 SCG 机与材料缺失机必须"返回未执行"而不是抛错、更不得去拨号', async () => {
  // 为什么必须用**行为**断言：静态只能证明"那两行字还在"。
  // 把守卫改成 `if (false)`，字符串依旧在、位置依旧在——静态断言全绿而缺陷复活。
  // 所以这里直接调真函数，靠"返回值 / 是否抛错"来判定守卫是否**真的生效**。
  const { YdpcClient } = require(path.join(ROOT, 'app', 'ydpc', 'ydpc_client.js'));
  const running = { vmStatus: '运行中', vmStatusCode: 1 };
  const account = {
    id: 'yd_ping_test',
    name: '测试账号',
    features: {},
    vms: [
      { userServiceId: 41371819, vmName: '家庭云电脑高级版', vendor: 'SCG', ...running },
      { userServiceId: 29566229, vmName: '中兴某机', vendor: 'ZTE', ...running }
    ]
  };
  const client = new YdpcClient(account, {
    appendLog: () => {},
    sendNotification: () => {},
    saveConfig: () => {}
  });
  // 把网络面打桩：守卫若生效，这两处**一次都不该被调用到**
  let firmAuthCalls = 0;
  client.sohoClient = {
    sohoToken: 'stub',
    getFirmAuth: async () => { firmAuthCalls++; return {}; }
  };
  client.login = async () => { throw new Error('守卫失效：不该走到重新登录'); };

  // ① SCG 机：没有 CAG 通道 ⇒ 必须"未执行"
  const scgRes = await client.pingCag(41371819, 1);
  assert.strictEqual(scgRes && scgRes.success, false, 'SCG 机的 CAG 握手绝不能报成功');
  assert.ok(/SCG/.test(String(scgRes.message || '')), '必须说明白是"SCG 无 CAG 通道"，而不是含糊失败');
  assert.strictEqual(firmAuthCalls, 0, 'SCG 守卫必须在取材料**之前**就返回（一次网络都不该发生）');

  // ② ZTE 机但材料缺失（cagIp 未下发）：也必须"未执行"，不得抛错
  let threw = null;
  let zteRes = null;
  try {
    zteRes = await client.pingCag(29566229, 1);
  } catch (e) {
    threw = e;
  }
  assert.strictEqual(
    threw, null,
    '材料缺失必须 return 而不是 throw —— 抛错会被 runWithGrade 记成真失败并弹 error 告警' +
      '（这正是现场 getaddrinfo ENOTFOUND undefined 被报成"链路故障"的机制）'
  );
  assert.strictEqual(zteRes && zteRes.success, false, '没拨号就绝不能报成功');
  assert.ok(
    /未下发 CAG 连接材料/.test(String(zteRes.message || '')),
    '必须点明"材料未下发"，不能伪装成网络故障'
  );
  assert.strictEqual(firmAuthCalls, 1, '材料判定必须紧跟在取材料之后、在拨号之前');
});

test('cloudphone：账户只承载本地浏览器会话状态，不需要 AK/SK', () => {
  const logs = [];
  const client = new CloudPhoneClient({ name: '本机云手机' }, { appendLog: (...entry) => logs.push(entry) });
  assert.strictEqual(client.workerRunning, false);
  assert.strictEqual(client.metrics.sessionState, 'stopped');
  client._setState('websocket_active', '检测到网页 WebSocket');
  assert.strictEqual(client.metrics.status, 'online');
  assert.strictEqual(client.metrics.sessionState, 'websocket_active');
  assert.strictEqual(logs[0][4], 'cloudphone');
});

test('cloudphone：只打开正式 C 端页面，活动后加密保存登录态且不对外泄露', () => {
  const worker = read('app/cloudphone/web_keepalive.py');
  const clientSource = read('app/cloudphone/web_keepalive_client.js');
  assert.ok(/https:\/\/cloud\.139\.com\//.test(worker));
  assert.ok(/IFRAME_HOST\s*=\s*"capp\.139\.com"/.test(worker));
  assert.ok(/def resolve_phone_route\(url\)/.test(worker), '必须从 /instance 路由提取 phoneId');
  assert.ok(/\/singleCloudApp/.test(worker), '必须兼容文档中的 /singleCloudApp 外壳路由');
  assert.ok(/def classify_phone_status\(text\)/.test(worker), '必须按页面可见状态文案区分运行/离线/未知');
  assert.ok(/framesent|framereceived/.test(worker), '必须观察 iframe WebSocket 帧活跃');
  assert.ok(/session_positive = state in \("websocket_active", "websocket_idle"\) or any_background_active[\s\S]*?context\.storage_state\(\)/.test(worker), '保存登录态必须要求主控或后台云手机的 WebSocket 仍连接');
  assert.ok(/session_verified_this_run and instance_ready_since[\s\S]*?>=\s*10/.test(worker), '实例路由首次保存前必须先观察到过平台 WS，避免保存未登录状态');
  assert.ok(/last_report in \("websocket_active", "websocket_idle"\)[\s\S]*?context\.storage_state\(\)/.test(worker), '停止/重启前必须做最后一次登录态保存');
  assert.ok(/instance_ready = bool\(phone_id\)/.test(worker), '进入 #/instance?phoneId=... 必须被视为已进入云手机，不能继续报等待登录');
  assert.ok(/event: "page_diag"|"page_diag"/.test(worker) && /describe_url_origin/.test(worker), '未匹配到平台 WebSocket 时必须输出脱敏的帧/连接主机诊断');
  assert.ok(!/describe_page_route[\s\S]{0,200}parsed\.query/.test(worker), '页面诊断不得输出查询串（避免泄露会话凭证）');
  assert.ok(/DEFAULT_SESSION_CHECK_SEC\s*=\s*60\s*\*\s*60/.test(worker), '默认会话巡检周期必须为 60 分钟');
  assert.ok(/state in \("iframe_loaded", "login_required"\) and has_restorable_url[\s\S]*?reenter_phone_page\(page, session_url\)/.test(worker), '仅在 WebSocket 未建立时恢复页面，不得刷新健康的空闲会话');
  assert.ok(/socket\.on\("close", lambda \*_/.test(worker), 'close 回调必须接收 Playwright 传入的 socket 参数，否则死连接不会被清理');
  assert.ok(/STARTUP_COMMAND_TIMEOUT_SEC/.test(worker) && /if not sys\.stdin\.isatty\(\)/.test(worker), '必须先接收启动参数再启动 Playwright，避免丢失 storageState');
  assert.ok(/async def try_click_reentry\(page\)/.test(worker), '必须支持 H5 自身“重连/进入云机”入口的自动点击兜底');
  assert.ok(/def is_reentry_text\(text\)/.test(worker), '自动点击必须按文案白名单判断，不能见按钮就点');
  assert.ok(/state in \("iframe_loaded", "login_required"\)[\s\S]*?try_click_reentry\(page\)/.test(worker), '只有 WS 未建立时才允许页面自愈点击');
  assert.ok(/REENTRY_CLICK_INTERVAL_SEC/.test(worker), '页面自愈点击必须有冷却，避免点击风暴');
  assert.ok(/async def try_dismiss_connection_error\(page/.test(worker), '必须能自动关闭平台“连接异常”提示框');
  assert.ok(/def is_connection_error_text\(text\)/.test(worker), '关闭提示框前必须按文案白名单判断，不能见框就点');
  assert.ok(/dismissed_selector = await try_dismiss_connection_error\(page\)/.test(worker), '连接异常提示框必须走统一关闭入口');
  assert.ok(
    /recovery\["dismissedAt"\][\s\S]{0,300}?CONNECTION_ERROR_RECOVER_GRACE_SEC[\s\S]{0,300}?recovery\["attempts"\] \+= 1[\s\S]{0,1500}?await reenter_phone_page\(page, session_url\)/.test(worker),
    '关闭提示框后必须先等恢复窗口，仍无平台 WS 才允许重新进入云手机'
  );
  assert.ok(
    /recovery\["dismissedAt"\]\s+and has_restorable_url/.test(worker),
    '没有可恢复的会话地址时只允许关闭提示框，不得 goto 回登录页/首页'
  );
  assert.ok(
    /recovery\["attempts"\] < CONNECTION_ERROR_MAX_REENTRY_ATTEMPTS/.test(worker)
      && /recovery\["reported"\] = True/.test(worker),
    '连续重进仍失败必须停止自动重试并只上报一次，避免重进风暴/反复顶号'
  );
  assert.ok(/event\.event === 'connection_error_dialog'/.test(clientSource), '关闭连接异常提示框必须在日志中可见');
  assert.ok(/browserStorageState\s*=\s*encryptPassword\(a\.browserStorageState\)/.test(server), 'storage_state 必须 AES-GCM 加密落盘');
  assert.ok(/browserSessionUrl\s*=\s*encryptPassword\(a\.browserSessionUrl\)/.test(server), '临时页面会话 URL 必须 AES-GCM 加密落盘');
  assert.ok(
    /browserStorageState,\s*browserSessionUrl,\s*cloudphonePhoneSessions,\s*\.\.\.safeAccount/.test(server),
    '账号 API 必须剔除浏览器登录态、临时 URL 与每台云手机 auth token'
  );
  assert.ok(/phoneStatus:\s*client\.metrics\?\.phoneStatus/.test(server), '账号 API 必须下发云手机当前状态');
  assert.ok(/cloudphone.*start/.test(server), '服务端应提供受权限保护的重新启动入口');
  assert.ok(!/CLOUDPHONE_API_HOST|\/v1\/instance\/keepalive/.test(server), '不能残留旧 OpenAPI 生产调用路径');
  assert.ok(/cloudphoneCredentialMigration[\s\S]*?delete a\[key\]/.test(server), '旧版云手机 AK/SK 必须在启动迁移时清除');
  assert.ok(
    /if \(acc\.browserStorageState && !isCloudphoneProbeAccount\(acc\)\) client\.startKeepAliveWorker\(\)/.test(server),
    '没有加密登录态或 hourly 重进账号时，后台重启阶段不得拉起常驻浏览器'
  );
  assert.ok(/STATUS_DLL_INIT_FAILED/.test(clientSource), 'Windows 进程初始化失败必须给出可诊断文案，而不是反复重启');
  assert.ok(
    /windowsHide:\s*true/.test(clientSource),
    '侧车只通过 stdio 通信，必须用 CREATE_NO_WINDOW 脱离可能已损坏的父控制台（否则会 0xC0000142）'
  );
  assert.ok(
    /delete childEnv\.PYTHONHOME[\s\S]*?delete childEnv\.PYTHONSTARTUP/.test(clientSource),
    '必须清理会破坏解释器启动的继承变量'
  );
});

test('cloudphone：Docker 无桌面环境必须内置 Playwright + Xvfb + noVNC', () => {
  const dockerfile = read('Dockerfile');
  const entrypoint = read('docker/entrypoint.sh');
  const compose = read('docker-compose.yml');
  const worker = read('app/cloudphone/web_keepalive.py');
  const clientSource = read('app/cloudphone/web_keepalive_client.js');
  const server = read('server.js');
  const appJs = read('app/static/app.js');

  assert.ok(/playwright install --with-deps chromium/.test(dockerfile), '镜像必须安装 Playwright Chromium 及系统依赖');
  assert.ok(/PLAYWRIGHT_BROWSERS_PATH=\/ms-playwright/.test(dockerfile), '浏览器路径必须独立于 /root/.cache，避免清理缓存时误删');
  assert.ok(/xvfb x11vnc novnc websockify/.test(dockerfile), '无桌面容器必须内置 Xvfb + noVNC');
  assert.ok(/EXPOSE 8571 6080/.test(dockerfile), '必须暴露 noVNC 端口');
  assert.ok(/CLOUDPHONE_CHROMIUM_NO_SANDBOX=1/.test(dockerfile), '容器内以 root 运行必须启用 --no-sandbox');
  assert.ok(/Xvfb/.test(entrypoint) && /x11vnc/.test(entrypoint) && /websockify/.test(entrypoint), 'entrypoint 必须启动虚拟显示与 noVNC');
  assert.ok(
    /\.X\$\{DISPLAY_NUM\}-lock/.test(entrypoint) && /kill -0/.test(entrypoint) && /rm -f "\$X_LOCK"/.test(entrypoint),
    '容器重启后必须清理已退出 Xvfb 的残留 lock/socket，否则有头 Chromium 会因缺少 X Server 全部启动失败'
  );
  assert.ok(/exec "\$@"/.test(entrypoint), 'entrypoint 必须前台移交 node server.js');
  assert.ok(/6080:6080/.test(compose) && /shm_size/.test(compose), 'compose 必须暴露 noVNC 并扩大 /dev/shm');
  assert.ok(/--no-sandbox/.test(worker) && /--disable-dev-shm-usage/.test(worker), '容器内 Chromium 必须可启动');
  assert.ok(/vncPort: CLOUDPHONE_VNC_PORT/.test(server), '账号 API 必须下发 noVNC 端口');
  assert.ok(/function openCloudphoneHeadful\(/.test(appJs), '有头查看能力必须保留（API/运维仍可调用）');
  assert.ok(!/🖥️ 有头查看/.test(appJs), '按用户要求，云手机卡片不再渲染有头查看按钮');
  assert.ok(
    /account\.platform === 'cloudphone'[\s\S]{0,600}continue;[\s\S]{0,400}client\.stopKeepAliveWorker\(\)/.test(server),
    '「重启保活」不得停掉云手机浏览器会话（停掉再拉起会被平台视为新会话并要求重新登录）'
  );
  assert.ok(
    /this\.interactiveLogin && !this\.stopping/.test(clientSource),
    '停止流程中的 session_saved 不得反过来触发新的无头重启'
  );
  assert.ok(
    /sessionState === 'websocket_active'[\s\S]{0,120}!confirm/.test(appJs),
    '健康会话下点击重新登录必须二次确认，避免误操作丢失会话'
  );
});

test('cloudphone：浏览器内实时画面、点击操作与无头重连', () => {
  const worker = read('app/cloudphone/web_keepalive.py');
  const clientSource = read('app/cloudphone/web_keepalive_client.js');
  const server = read('server.js');
  const appJs = read('app/static/app.js');
  const html = read('app/static/index.html');

  assert.ok(/async def handle_command\(page, command, session_url=""/.test(worker), '侧车必须处理实时画面/点击/电源指令');
  assert.ok(/page\.screenshot\(type="jpeg"/.test(worker), '实时画面必须以 JPEG 帧输出，避免传输过大');
  assert.ok(/page\.mouse\.click/.test(worker), '必须支持点击转发到云手机页面');
  assert.ok(/screenshot_result/.test(worker) && /input_result/.test(worker), '侧车必须回传截图/操作结果');

  assert.ok(/requestScreenshot\(phoneId/.test(clientSource) && /sendClick\(x, y, phoneId/.test(clientSource), 'Node 客户端必须提供按 phoneId 的截图/点击请求');
  assert.ok(/command: 'screenshot'[\s\S]{0,100}?12000/.test(clientSource), '页面跳转/首帧期间截图超时必须覆盖 12 秒');
  assert.ok(/pendingRequests/.test(clientSource), '必须按 requestId 关联请求与响应');
  assert.ok(/forceRestart/.test(clientSource), '必须支持不切换有头/无头的强制重连');

  assert.ok(/\/cloudphone[\\\/]+screen/.test(server) && /\/cloudphone[\\\/]+input/.test(server), '服务端必须提供画面与输入 API');
  assert.ok(/requestScreenshot\(phoneId/.test(server) && /sendClick\(/.test(server), 'API 必须转发到侧车');

  assert.ok(/function openCloudphoneViewer/.test(appJs) && /function refreshCloudphoneViewer/.test(appJs), '前端必须提供实时画面查看器');
  assert.ok(/wake_event = asyncio\.Event\(\)/.test(worker) && /enqueue_command[\s\S]{0,160}?wake_event\.set\(\)/.test(worker), '画面/输入命令到达时必须立即唤醒侧车主循环');
  assert.ok(/await asyncio\.wait_for\(wake_event\.wait\(\), timeout=0\.5\)/.test(worker), '主循环必须用命令事件唤醒，不能只靠固定节拍');
  assert.ok(/function reconnectCloudphone/.test(appJs), '前端必须提供保留登录态的无头重连');
  assert.ok(/id="cloudphone-viewer-modal"/.test(html), '必须存在云手机画面模态框');
  const cpStart = appJs.indexOf("if (acc.platform === 'cloudphone') {");
  const cpEnd = appJs.indexOf('if (isEcloud)', cpStart);
  const cpCard = appJs.slice(cpStart, cpEnd);
  assert.ok(!/👁️ 查看画面/.test(cpCard), '按用户要求，云手机卡片不再渲染查看按钮');
  assert.ok(!/openCloudphoneViewer\('\$\{acc\.id\}'\)/.test(cpCard), '云手机卡片不再接线查看器');
  assert.ok(
    /(triggerCloudphoneProbe|reconnectCloudphone)\('\$\{acc\.id\}'\)/.test(cpCard)
      && /refreshCloudphonePhones\('\$\{acc\.id\}'\)/.test(cpCard)
      && /launchCloudphoneSession\('\$\{acc\.id\}'\)/.test(cpCard),
    '卡片底部必须保留重进/重连、刷新列表与重新登录入口'
  );
  assert.ok(/websocket_active:\s*'连接活跃'/.test(appJs), '云手机连接活跃状态必须显示中文');
  assert.ok(/websocket_idle:\s*'已连接（空闲）'/.test(appJs), '云手机空闲连接状态必须显示中文');
  assert.ok(
    !/WebSocket 有活动|WS 活跃|WS 已连接|WS 已断开|暂无 WebSocket/.test(appJs),
    '云手机状态不得显示 WebSocket / WS 等英文术语'
  );
  assert.ok(/暂无连接活动/.test(appJs), '无活动时不得显示 WebSocket 帧活动');
  assert.ok(
    /cloudphoneWsStateLabel/.test(clientSource) && /连接 \$\{cloudphoneWsStateLabel/.test(clientSource),
    '日志中的连接状态必须中文化'
  );
  assert.ok(
    /检测到云手机画面连接活跃/.test(worker) && /正在观察画面连接/.test(worker),
    '侧车状态消息必须中文化'
  );
});

test('cloudphone：独立单台重进后异常画面必须改为无头重连（保留登录态）', () => {
  const worker = read('app/cloudphone/web_keepalive.py');
  assert.ok(
    /async def screenshot_blank_ratios/.test(worker) && /from PIL import Image/.test(worker),
    '必须通过截图分析近白/近黑像素占比来判定异常画面'
  );
  assert.ok(
    /r <= 20 and g <= 20 and b <= 20/.test(worker)
      && /blackRatio=round\(float\(black_ratio/.test(worker),
    '第二次复查常见的纯黑画面（只剩底部导航栏）必须被识别，不能只认白屏'
  );
  assert.ok(
    /black_ratio >= BLANK_SCREEN_RATIO\s*\n\s*and not socket_connected/.test(worker),
    '近黑画面只能在平台 WS 未建立时判为异常，避免误伤正常深色游戏画面'
  );
  assert.ok(
    /CLOUDPHONE_BLANK_SCREEN_RATIO/.test(worker) && /BLANK_SCREEN_RATIO/.test(worker),
    '画面异常阈值必须可配置，避免误判'
  );
  assert.ok(
    /await reenter_phone_page\(page, session_url\)[\s\S]{0,400}?blank_check_at = time\.time\(\) \+ BLANK_CHECK_WAIT_SEC/.test(worker),
    '独立重进后必须等待稳定再复查画面'
  );
  assert.ok(
    /effective_mode == "independent"[\s\S]{0,800}?screenshot_blank_ratios\(page\)/.test(worker),
    '异常画面判定只能作用于独立单台模式'
  );
  assert.ok(
    /emit_event\(\s*"blank_screen"[\s\S]{0,300}?action="reconnect"/.test(worker),
    '持续异常画面必须上报 blank_screen(reconnect)'
  );
  assert.ok(
    /改为无头重连（保留登录状态）/.test(worker),
    '异常画面后必须明确改为无头重连并保留登录状态'
  );
  assert.ok(
    /blank_check_at = 0\.0\s*\n\s*break/.test(worker),
    '持续异常画面必须退出侧车，由 Node 用已保存登录态自动重连'
  );
});

test('cloudphone：巡检周期可调与开机/关机/重启电源管理', () => {
  const worker = read('app/cloudphone/web_keepalive.py');
  const clientSource = read('app/cloudphone/web_keepalive_client.js');
  const server = read('server.js');
  const appJs = read('app/static/app.js');

  assert.ok(/command\.get\("command"\) == "set_interval"/.test(worker), '侧车必须支持运行中更新巡检周期');
  assert.ok(/setSessionCheckInterval\(seconds\)/.test(clientSource), '客户端必须能下发巡检周期');
  assert.ok(/sessionCheckIntervalSec !== undefined/.test(server), '服务端必须接受巡检周期更新');
  assert.ok(/configuredSessionCheckIntervalSec: acc\.sessionCheckIntervalSec \|\| 0/.test(server), '必须下发原始配置值，保证“继承默认”回显正确');
  assert.ok(!/acc\.configuredSessionCheckIntervalSec/.test(appJs), '浏览器巡检周期下拉框已隐藏');
  assert.ok(!/<option[^>]*>\s*继承默认（60 分钟）/.test(appJs), '浏览器巡检「继承默认」选项已隐藏');
  // 【2026-10-22 用户要求】云手机页面不再显示账号级保活 / 自动化任务开关；
  // 开关能力仍保留在其它平台与后端，只有云手机卡片不得渲染。
  const cpStart = appJs.indexOf("if (acc.platform === 'cloudphone') {");
  const cpEnd = appJs.indexOf('if (isEcloud) {', cpStart);
  const cpCard = cpStart >= 0 && cpEnd > cpStart ? appJs.slice(cpStart, cpEnd) : '';
  assert.ok(cpCard, '必须能定位云手机卡片渲染分支');
  assert.ok(!/taskEnabled', this\.checked/.test(cpCard), '云手机卡片不得再提供账号级自动化任务开关');

  assert.ok(/path = "\/uniphone\/device\/shutdown"/.test(worker), '关机必须走官方 /device/shutdown 接口');
  assert.ok(/path = "\/uniphone\/device\/reboot"/.test(worker), '重启必须走官方 /device/reboot 接口');
  assert.ok(/path = "\/uniphone\/device\/instancePrepareV2"/.test(worker), '开机必须走官方 instancePrepareV2 接口');
  assert.ok(/PLATFORM_APP_SECRET/.test(worker) && /hashlib\.md5/.test(worker), '电源接口必须使用站点同款 MD5 签名');
  assert.ok(/sendPowerAction\(action/.test(clientSource), '客户端必须支持电源操作');
  assert.ok(/cloudphone[\\\/]+power/.test(server), '服务端必须提供电源管理 API');
  assert.ok(/function cloudphonePower/.test(appJs), '前端必须提供开机/关机/重启按钮');
});

// ============================================================================
// 组 · cloudphone 连接异常自愈（2026-11-19，用户修订：绝不重启云手机）
//
// 现场：136858/715wk93t 长期卡「云机正在加载，请稍后…/连接异常」。用户明确
// 要求的自愈路径：先照常点 3 次「重试」→ 仍异常则关闭提示框并重新进入云手机；
// 预算耗尽后重置预算继续自愈循环，绝不调用重启/电源接口。
// 另保留根因修复：H5 确认前就绪态不得盲目 prepare（prepare 会重置流会话，
// 正是「刚进入就连接异常」的根因之一）。
// ============================================================================
group('cloudphone · 连接异常自愈（点重试 → 关闭提示 → 重新进入，绝不重启）');

test('cloudphone：自愈只允许「重试/关闭提示/重新进入」，严禁重启云手机', () => {
  const worker = read('app/cloudphone/web_keepalive.py');
  const clientSource = read('app/cloudphone/web_keepalive_client.js');
  const probeSource = read('app/tasks/cloudphone_probe.js');

  // ① 全链路不得出现自动重启通道（reboot_request 事件 / 原生重启封装 / 巡检重启）
  assert.ok(!/reboot_request/.test(worker), 'python 不得再发 reboot_request（用户禁止自动重启）');
  assert.ok(!/reboot_request|_handleViewerAutoReboot|rebootPhoneNative/.test(clientSource), '客户端不得处理/封装自动重启');
  assert.ok(!/_autoRebootPhone|_autoRebootDue|AUTO_REBOOT_FAIL_THRESHOLD|lastAutoRebootAt/.test(probeSource), '巡检不得自动重启云手机');

  // ② 点「重试」预算耗尽：必须关闭提示框并重新进入云手机（60 秒冷却限速）
  assert.ok(
    /elif \(not connection_error_recovery\["dialogReported"\]\s*\n\s*and now - escalation_last_reenter >= CONNECTION_ERROR_REENTRY_COOLDOWN_SEC\):/.test(worker),
    '重试预算耗尽必须走升级分支（escalation_last_reenter 限速）'
  );
  assert.ok(
    /关闭提示并重新进入云手机/.test(worker),
    '升级分支的日志/动作必须明确是「关闭提示 + 重新进入」'
  );
  assert.ok(
    /await reenter_phone_page\(page, session_url\)/.test(worker),
    '升级最终动作必须是重新进入云手机页面'
  );

  // ③ 重进预算耗尽：上报后重置预算继续自愈循环，不得停止/重启
  assert.ok(
    /仍提示连接异常；稍后自动关闭提示并重新进入（不重启云手机）/.test(worker),
    '预算耗尽提示必须说明将继续关闭提示并重新进入，且不重启'
  );
  assert.ok(
    /elif not recovery\["reported"\]:[\s\S]*?connection_error_recovery = \{\s*"phoneId": current_phone_key,\s*"attempts": 0,/.test(worker),
    '预算耗尽后必须重置恢复预算继续循环'
  );
});

test('cloudphone：H5 确认前就绪态不得盲目 prepare（防「刚进入就连接异常」）', () => {
  const probeSource = read('app/tasks/cloudphone_probe.js');
  assert.ok(
    /\(\!browserDue \|\| \!lastNativeReady\) && typeof client\.nativeKeepAliveProbe === 'function'/.test(probeSource),
    'H5 确认路径必须只在非就绪态才 prepare'
  );
  assert.ok(
    /const lastNativeReady = nativeReadyRecently\s*\n\s*\|\| \(previousRecord\.lastOk === true\s*\n\s*&& previousRecord\.source === 'native'\s*\n\s*&& String\(previousRecord\.prepareProgress \|\| '0'\) === '0'\);/.test(probeSource),
    '就绪判定必须同时支持「最近原生确认就绪」与 lastOk+native+prepare=0'
  );
  // 【2026-11-24】浏览器失败会覆盖 lastOk/source，必须用独立的 lastNativeReadyAt
  // 记住原生就绪，否则下一轮重复 prepare 会把刚恢复的流会话再次打断。
  assert.ok(/const NATIVE_READY_FRESH_MS = 30 \* 60 \* 1000;/.test(probeSource), '原生就绪必须有 30 分钟新鲜期');
  assert.ok(/lastNativeReadyAt: \(source === 'native' && ok\)/.test(probeSource), '只有原生成功才刷新 lastNativeReadyAt');
  assert.ok(/lastNativeReadyAt: safeNumber\(source\.lastNativeReadyAt\)/.test(probeSource), 'lastNativeReadyAt 必须落盘保留');
  // 浏览器路径下原生成功也必须立即落盘，否则本轮浏览器失败覆盖后下一轮又 prepare。
  assert.ok(
    /if \(nativeKeepAlive && nativeKeepAlive\.ok\) \{\s*\n\s*const readyRecord = this\._probes\(account\)\[phone\.phoneId\];[\s\S]{0,400}?readyRecord\.lastNativeReadyAt = this\.now\(\)/.test(probeSource),
    '浏览器路径下原生成功必须落盘 lastNativeReadyAt'
  );
});

test('cloudphone：一个账号多台云手机与版本显示', () => {
  const worker = read('app/cloudphone/web_keepalive.py');
  const clientSource = read('app/cloudphone/web_keepalive_client.js');
  const server = read('server.js');
  const appJs = read('app/static/app.js');

  assert.ok(/name == "list_phones"/.test(worker), '侧车必须能列出 139 账号名下云手机');
  assert.ok(/select_phone/.test(worker) && /phone_selected/.test(worker), '侧车必须支持切换当前云手机并回传结果');
  assert.ok(/sanitizeCloudPhone/.test(clientSource) && /refreshPhones\(\)/.test(clientSource), '客户端必须缓存并刷新名下云手机列表');
  assert.ok(/selectPhone\(phoneId/.test(clientSource), '客户端必须支持切换云手机');
  assert.ok(/phones: client\.metrics\?\.phones/.test(server) && /activePhoneId/.test(server), '账号 API 必须下发多机列表与当前云手机');
  assert.ok(/cloudphone[\\\/]+select/.test(server), '服务端必须提供切换云手机 API');
  assert.ok(/名下云手机/.test(appJs) && /function selectCloudphone/.test(appJs) && /function refreshCloudphonePhones/.test(appJs), '前端必须提供多机列表与切换');
  assert.ok(/versionText/.test(appJs) && /setMeal/.test(appJs) && /specification/.test(appJs), '标题区必须显示云手机版本/规格/套餐');
});

test('cloudphone：多台同时保活（后台页面 + 每台 WS 状态）', () => {
  const worker = read('app/cloudphone/web_keepalive.py');
  const clientSource = read('app/cloudphone/web_keepalive_client.js');
  const server = read('server.js');
  const appJs = read('app/static/app.js');
  const compose = read('docker-compose.yml');

  assert.ok(/async def ensure_phone_pages/.test(worker), '必须为非主控云手机创建后台保活页面');
  assert.ok(/async def maintain_background_pages/.test(worker), '后台页面必须有掉线/长时间无帧恢复');
  assert.ok(/MAX_KEEPALIVE_PAGES/.test(worker) && /CLOUDPHONE_MAX_PAGES/.test(worker), '必须限制同时保活页面上限');
  assert.ok(/phones_status/.test(worker) && /phones_status/.test(clientSource), '必须回传并合并每台云手机的 WS 状态');
  assert.ok(/requestScreenshot\(phoneId/.test(clientSource) && /sendClick\(x, y, phoneId/.test(clientSource), '截图/点击必须按 phoneId 定位到对应页面');
  assert.ok(/body\.phoneId/.test(server), '点击/电源 API 必须支持指定 phoneId');
  assert.ok(/powerState/.test(appJs) && /原生 API 保活中/.test(appJs), '前端必须显示每台云手机的开关机/保活状态');
  assert.ok(/CLOUDPHONE_MAX_PAGES/.test(compose), 'compose 必须提供同时保活页面上限配置');
  assert.ok(/lastPhoneRefresh = 0/.test(clientSource), '侧车重启后必须重新拉取列表并重建后台页面');
  assert.ok(/phones_discovered/.test(worker) && /phone_page_started/.test(clientSource), '必须输出多机发现与后台页面创建日志');
  assert.ok(/尚未建立独立保活页面/.test(worker), '查看未建立页面的云手机必须显式报错，不能静默回退到主控画面');
});

test('cloudphone：查看器支持拖拽滑动，卡片仅保留人工重启按钮', () => {
  const worker = read('app/cloudphone/web_keepalive.py');
  const clientSource = read('app/cloudphone/web_keepalive_client.js');
  const server = read('server.js');
  const appJs = read('app/static/app.js');
  const html = read('app/static/index.html');

  assert.ok(/name == "swipe"/.test(worker) && /mouse\.down/.test(worker) && /mouse\.up/.test(worker), '侧车必须支持滑动（mouse down/move/up）');
  assert.ok(/sendSwipe\(x1/.test(clientSource), '客户端必须支持滑动指令');
  assert.ok(/sendSwipe\(/.test(server) && /durationMs/.test(server), '服务端 input API 必须支持滑动');
  assert.ok(/handleCloudphoneViewerPointerDown/.test(appJs) && /sendCloudphoneGesture/.test(appJs), '查看器必须支持鼠标/触摸拖拽');
  assert.ok(/touch-action:none/.test(html) && /draggable="false"/.test(html), '画面元素必须禁用原生拖拽与触摸滚动');
  const cpStart = appJs.indexOf("if (acc.platform === 'cloudphone') {");
  const cpEnd = appJs.indexOf('if (isEcloud)', cpStart);
  const cpCard = appJs.slice(cpStart, cpEnd);
  assert.ok(/function cloudphonePower/.test(appJs), '云手机电源函数必须保留（接口/运维仍可调用）');
  assert.ok(!/🔵开机|🔴 关机/.test(cpCard), '云手机卡片不得渲染开机/关机按钮');
  assert.ok(/🔄 重启/.test(cpCard), '必须保留人工重启入口');
  assert.ok(/cloudphonePower\('\$\{acc\.id\}', 'reboot'/.test(cpCard), '重启按钮必须接线人工电源操作');
  assert.ok(!/通过平台官方接口开机\/唤醒/.test(appJs), '账号级电源按钮必须删除');
});

test('cloudphone：任意电脑/手机可在页面内完成登录并保存 token（内置浏览器）', () => {
  const worker = read('app/cloudphone/web_keepalive.py');
  const clientSource = read('app/cloudphone/web_keepalive_client.js');
  const server = read('server.js');
  const appJs = read('app/static/app.js');
  const html = read('app/static/index.html');

  // 侧车：登录页面上的真实 DOM 输入框需要文本与按键，不能只有点击/滑动。
  assert.ok(/name == "type"/.test(worker) && /keyboard\.type\(/.test(worker), '侧车必须支持向登录页输入文本');
  assert.ok(/name == "key"/.test(worker) && /keyboard\.press\(/.test(worker), '侧车必须支持回车/退格/Tab 等按键');
  assert.ok(/ALLOWED_KEYS/.test(worker) && /key not in ALLOWED_KEYS/.test(worker), '按键必须走白名单，不能把任意字符串透传给 Playwright');
  assert.ok(/MAX_INPUT_TEXT_LEN/.test(worker), '文本输入必须有长度上限');
  assert.ok(/insert_text/.test(worker), '非 ASCII 文本必须用 insertText，避免键盘布局无法映射');

  // Node 客户端：新增文本/按键请求，并沿用 requestId 关联机制。
  assert.ok(/sendText\(text, phoneId/.test(clientSource), '客户端必须提供文本输入请求');
  assert.ok(/sendKey\(key, phoneId/.test(clientSource), '客户端必须提供按键请求');

  // 服务端：同一 input API 承载文本/按键，且必须做白名单与长度校验。
  assert.ok(/CLOUDPHONE_KEYS/.test(server) && /sendText\(text, phoneId\)/.test(server) && /sendKey\(key, phoneId\)/.test(server), '输入 API 必须支持文本与按键');
  assert.ok(/body\.text !== undefined/.test(server) && /body\.key !== undefined/.test(server), '必须识别文本与按键请求');
  assert.ok(/CLOUDPHONE_MAX_INPUT_TEXT/.test(server), '服务端必须限制文本长度');

  // 前端：与咪咕云电脑一致的**面板内**短信登录，不再打开可见浏览器登录视图。
  assert.ok(
    /id="cloudphone-phone"/.test(html) && /id="cloudphone-sms-code"/.test(html) && /id="cloudphone-sms-send"/.test(html),
    '添加云手机面板必须提供手机号、短信验证码与获取验证码按钮'
  );
  assert.ok(
    /async function saveCloudphoneAccount/.test(appJs) &&
    /requestCloudphoneAddSmsCode/.test(appJs) &&
    /submitCloudphoneAddSmsCode/.test(appJs) &&
    /pollCloudphoneAddLoginStatus/.test(appJs),
    '前端必须在面板内完成发码、提交验证码并轮询登录结果'
  );
  assert.ok(
    !/openCloudphoneViewer\(accId, '', \{ mode: 'login' \}\)/.test(appJs) &&
    !/openCloudphoneViewer\(accountId, '', \{ mode: 'login' \}\)/.test(appJs),
    '短信登录不得再打开内置浏览器登录视图（不跳转可见浏览器）'
  );
  assert.ok(/cloudphone\\\/login\\\/start/.test(server) && /cloudphone\\\/login\\\/sms\\\/send/.test(server) &&
    /cloudphone\\\/login\\\/status/.test(server), '服务端必须提供面板短信登录的启动/发码/状态接口');
  assert.ok(
    /command\.get\("command"\) in \("sms_send", "sms_login"\)/.test(worker) && /panelLogin=bool\(panel_login\)/.test(worker),
    '侧车必须支持面板短信登录指令并回报 panelLogin'
  );
  assert.ok(/sendLoginSmsCode/.test(clientSource) && /submitLoginSmsCode/.test(clientSource) &&
    /panelLogin = false/.test(clientSource), 'Node 客户端必须提供面板短信登录请求并透传 panelLogin');
  assert.ok(/id="cloudphone-viewer-keyboard"/.test(html) && /id="cloudphone-viewer-text"/.test(html), '查看云手机时仍需文本输入框');
  assert.ok(/handleCloudphoneViewerTextKey/.test(html), '输入框回车必须触发发送');
  assert.ok(/function sendCloudphoneViewerText/.test(appJs) && /function sendCloudphoneViewerKey/.test(appJs), '前端必须能把文本/按键发送到登录页');
  assert.ok(/cloudphoneViewerState\.mode = options\.mode === 'login'/.test(appJs), '查看器必须区分登录模式');
  assert.ok(!/id="cloudphone-add-tab-pwd"/.test(html), '移动云手机不得再提供手机密码页签');
  assert.ok(!/cloudphone[\\\/]+login[\\\/]+password/.test(server), '移动云手机不得再提供手机密码接口');
  assert.ok(!/loginPassword\(phone, password\)/.test(clientSource), '客户端不得再提供手机密码登录');
  assert.ok(!/name == "password_login"/.test(worker), '侧车不得再处理手机密码登录');
  assert.ok(/id="cloudphone-name"/.test(html), '必须保留短信登录的账号备注字段');
  assert.ok(/applyCloudphoneViewerMode/.test(appJs) && /cloudphone-viewer-keyboard/.test(appJs), '必须按模式显示/隐藏键盘栏');
  assert.ok(/mode === 'login' \? 300 : 400/.test(appJs), '登录模式必须更快刷新（约 3 帧/秒），普通查看约 2 帧/秒');

  // 交互式登录必须直达短信登录页，不再先落在 #/cloudAppList 首页。
  assert.ok(/LOGIN_URL\s*=\s*"https:\/\/cloud\.139\.com\/#\/login"/.test(worker), '必须定义直达登录页路由');
  assert.ok(/session_url = LOGIN_URL if interactive_login else TARGET_URL/.test(worker), '交互式登录没有可恢复会话时必须直接打开 #/login');
  assert.ok(/async def try_open_login_form\(page\)/.test(worker), '站点若把 /login 重定向回首页，必须能自动点「去登录」兜底');
  assert.ok(/#SendCodeLoginForm/.test(worker) && /\.user-tag/.test(worker), '兜底逻辑必须识别短信登录表单与登录入口');
  assert.ok(/if "登录" in text/.test(worker), '已登录昵称入口不得被误点，避免跳进个人页');
  assert.ok(/if interactive_login:[\s\S]{0,200}?try_open_login_form\(page\)/.test(worker), '交互式登录启动后必须确保登录表单可见');
});

test('cloudphone：登录成功后自动关闭广告并进入第一台云手机', () => {
  const worker = read('app/cloudphone/web_keepalive.py');
  const clientSource = read('app/cloudphone/web_keepalive_client.js');

  assert.ok(/async def try_close_popup_ads\(page\)/.test(worker), '必须提供登录后广告弹窗关闭逻辑');
  assert.ok(/POPUP_CLOSE_SELECTORS[\s\S]{0,240}?\.popup-ads/.test(worker), '只允许关闭 .popup-ads 广告，避免误关业务弹窗');
  assert.ok(/async def try_enter_first_phone\(page\)/.test(worker), '必须提供自动进入第一台云手机的逻辑');
  assert.ok(/#SendCodeLoginForm/.test(worker) && /localStorage\.getItem\('nToken'\)/.test(worker), '必须确认已完成登录才自动进入');
  assert.ok(/\/uniphone\/device\/bookRecord/.test(worker), '必须通过官方接口获取云手机列表');
  assert.ok(/#\/instance\?phoneId=/.test(worker), '必须直接进入 #/instance 云手机路由');
  assert.ok(
    /if \(interactive_login and not auto_enter_done and not instance_ready[\s\S]{0,900}?try_enter_first_phone\(page\)/.test(worker),
    '只能在交互式登录且尚未进入实例时自动执行'
  );
  assert.ok(/auto_enter_failures >= 3/.test(worker), '自动进入失败必须有次数上限，避免死循环');
  assert.ok(/event\.event === 'auto_enter_phone'/.test(clientSource), '客户端必须记录自动进入/关广告的结果');
});

test('cloudphone：登录页滑块拼图自动完成（触摸轨迹 + 缺口语义）', () => {
  const solver = read('app/cloudphone/slider_solver.py');
  const worker = read('app/cloudphone/web_keepalive.py');
  const clientSource = read('app/cloudphone/web_keepalive_client.js');
  const server = read('server.js');
  const appJs = read('app/static/app.js');
  const html = read('app/static/index.html');
  const requirements = read('app/cloudphone/requirements.txt');
  const dockerfile = read('Dockerfile');
  const compose = read('docker-compose.yml');

  // 站点滑块只监听 touch 事件，鼠标拖拽必然无效，必须走 CDP 触摸事件。
  assert.ok(/Input\.dispatchTouchEvent/.test(solver) && /touchStart/.test(solver) && /touchEnd/.test(solver), '必须用 CDP 派发可信触摸事件，不能只依赖 page.mouse');
  assert.ok(/Emulation\.setTouchEmulationEnabled/.test(solver), '无触摸能力时必须先启用触摸模拟');
  assert.ok(/ease|eased/.test(solver) && /duration_ms/.test(solver), '拖拽必须有缓动与时长，不能一步跳到终点');

  // 缺口识别：拼图块 alpha 掩码 + 逐列 NCC，再按站点 310/300 比例换算 CSS 位移。
  assert.ok(/piece_flat\[i \+ 3\] > 10/.test(solver) && /归一化互相关|NCC/.test(solver), '必须用拼图块透明掩码做模板匹配');
  assert.ok(/offset \* display_width \/ natural_width/.test(solver), '必须按背景原图/展示宽度换算拖拽距离');
  assert.ok(/310 \* moveBlockLeft \/ 300/.test(solver), '注释必须记录站点 pointJson.x 的坐标换算依据');
  assert.ok(
    /from PIL import Image/.test(solver) && /piece_flat\[i \+ 3\] > 10/.test(solver) && /piece_norm/.test(solver),
    '必须使用 Pillow 解码图片，并用拼图块透明掩码做纯 Python NCC 匹配'
  );
  // Windows 上首次 import numpy 会被 DLL 加载锁/安全软件拖住数分钟，且发生在
  // asyncio 事件循环线程里，导致整个登录侧车冻结；滑块匹配必须保持零 numpy。
  assert.ok(!/import numpy as np/.test(solver), '滑块匹配不得再导入 numpy（会阻塞事件循环）');
  assert.ok(/pillow/i.test(requirements) && !/numpy/i.test(requirements), 'requirements.txt 必须声明 Pillow，且不得再要求 numpy');
  assert.ok(/pillow|numpy/i.test(dockerfile), 'Dockerfile 注释或安装必须体现新增依赖');

  // 结果判定：优先看站点 /user/checkCaptcha 响应，不能只等弹窗消失（短信接口慢会误判）。
  assert.ok(/\/user\/checkCaptcha/.test(solver) && /6111|0000/.test(solver), '必须以站点验证响应判定成功/失败');
  assert.ok(/_wait_new_image/.test(solver), '失败后必须等换图再重试，不能拿同一张图重复拖拽');
  assert.ok(/solved_bg/.test(solver), '同一张已通过验证的图不得被自动重复拖拽');

  // 自动守护：只在交互式登录启动；用户刚操作时让路。
  assert.ok(/async def auto_slider_worker/.test(solver) && /AUTO_SLIDER_ENABLED/.test(solver), '必须提供可关闭的自动滑块守护');
  assert.ok(
    /if interactive_login and not panel_login:[\s\S]{0,500}?auto_slider_worker/.test(worker),
    '后台自动滑块守护只用于可见交互式登录；面板登录在 sms_send 命令内精确触发'
  );
  assert.ok(
    /async def request_login_sms_code[\s\S]{0,8000}?solve_slider\(page, emit_event=emit_event\)/.test(worker),
    '面板内获取验证码必须在出现滑块时自动完成后再发短信'
  );
  assert.ok(/interaction_state/.test(worker) && /USER_INPUT_GRACE_SEC/.test(solver), '用户刚点击/输入时自动滑块必须让路');
  assert.ok(/name == "solve_slider"/.test(worker), '侧车必须支持手动触发自动滑块');
  assert.ok(/solveSlider\(\)/.test(clientSource) && /command: 'solve_slider'/.test(clientSource), 'Node 客户端必须提供自动滑块请求');
  assert.ok(/slider_event/.test(clientSource) && /sliderState/.test(clientSource), '必须回传并记录滑块状态');
  assert.ok(/cloudphone[\\\/]+slider-solve/.test(server), '服务端必须提供自动滑块 API');
  assert.ok(/function solveCloudphoneSlider/.test(appJs) && /🧩 自动滑块/.test(html), '内置登录窗口必须提供「自动滑块」按钮');
  assert.ok(/CLOUDPHONE_AUTO_SLIDER/.test(compose) && /CLOUDPHONE_SLIDER_MAX_ATTEMPTS/.test(compose), 'compose 必须提供自动滑块开关与重试上限');
});

test('cloudphone：轮换保活（单页面逐台 + 查看时暂停）', () => {
  const worker = read('app/cloudphone/web_keepalive.py');
  const clientSource = read('app/cloudphone/web_keepalive_client.js');
  const server = read('server.js');
  const appJs = read('app/static/app.js');
  const compose = read('docker-compose.yml');

  assert.ok(/CLOUDPHONE_KEEPALIVE_MODE/.test(worker) && /ROTATE_DWELL_SEC/.test(worker), '侧车必须支持自动/轮换模式与停留时间配置');
  assert.ok(/KEEPALIVE_MODE == "auto"/.test(worker) && /independent/.test(worker), '必须自动识别单台独立、多台轮换');
  assert.ok(/rotation_changed/.test(worker) && /pause_rotation/.test(worker) && /resume_rotation/.test(worker), '必须支持轮换切换与暂停/恢复');
  assert.ok(/KEEPALIVE_MODE != "multi"[\s\S]{0,160}?return/.test(worker), 'auto/rotate/independent 都不得创建后台页面');
  assert.ok(/set_rotation_dwell/.test(worker) && /setRotationDwell\(seconds\)/.test(clientSource), '必须支持运行中更新轮换停留时间');
  assert.ok(/rotationDwellSec !== undefined/.test(server), '服务端必须接受轮换停留时间更新');
  assert.ok(/rotationNextAt/.test(clientSource) && /setRotationPaused/.test(clientSource), '客户端必须下发轮换状态与暂停控制');
  assert.ok(/cloudphone[\\\/]+rotation/.test(server), '服务端必须提供轮换暂停/恢复 API');
  assert.ok(/function openCloudphonePhone/.test(appJs) && /function pauseCloudphoneRotation/.test(appJs), '前端必须支持查看时自动切换并暂停轮换');
  assert.ok(!/轮换待命/.test(appJs) && !/轮换保活/.test(appJs), '移动云手机卡片已隐藏浏览器轮换保活状态');
  assert.ok(/function changeCloudphoneRotationDwell/.test(appJs), '前端必须保留轮换停留时间设置函数');
  assert.ok(/<option value="60"/.test(appJs) && /<option value="300"/.test(appJs) && /<option value="600"/.test(appJs) && /<option value="1800"/.test(appJs) && /<option value="3600"/.test(appJs), '必须提供 1/5/10/30/60 分钟轮换停留选项');
  assert.ok(!/configuredRotationDwellSec/.test(appJs), '移动云手机卡片不得再渲染轮换停留选项');
  assert.ok(/CLOUDPHONE_KEEPALIVE_MODE=auto/.test(compose), 'compose 默认必须使用自动识别模式');
  assert.ok(
    /reason="rotation"/.test(worker) && /reason="startup"/.test(worker) && /reason="interval"/.test(worker),
    '启动、轮换进入、定时巡检都必须产生巡检动作'
  );
  assert.ok(/会话巡检（/.test(clientSource) && /lastSessionCheck/.test(clientSource), '客户端必须记录巡检日志与上次巡检时间');
  assert.ok(!/上次巡检/.test(appJs), '移动云手机卡片已隐藏浏览器巡检时间');
  assert.ok(/runtime\["rotate_dwell_sec"\]/.test(worker), '列表日志必须使用账号当前的轮换停留时间');
  assert.ok(/keepalive_task/.test(worker) && /keepalive_task/.test(clientSource), '独立模式必须产生可见的保活任务');
  assert.ok(/lastKeepAlive/.test(clientSource) && !/上次保活：/.test(appJs), '移动云手机卡片已隐藏浏览器上次保活时间');
  assert.ok(/lastVisitedAt/.test(worker) && /lastVisitedAt/.test(clientSource) && /上次进入/.test(appJs), '轮换必须记录每台的上次进入时间');
  assert.ok(/set_independent_reentry/.test(worker) && /setIndependentReentry\(seconds\)/.test(clientSource), '必须支持独立模式主动重进设置');
  assert.ok(/action="reenter"/.test(worker), '独立模式必须执行定时主动重进任务');
  assert.ok(/independentReentrySec !== undefined/.test(server), '服务端必须接受独立重进周期更新');
  assert.ok(/function changeCloudphoneIndependentReentry/.test(appJs), '前端必须保留独立重进设置函数');
  assert.ok(!/<span>独立重进<\/span>/.test(appJs), '移动云手机卡片已隐藏独立重进设置');
  assert.ok(/CLOUDPHONE_INDEPENDENT_REENTRY_SEC/.test(compose), 'compose 必须提供独立重进默认周期');
  assert.ok(!/configuredIndependentReentry/.test(appJs), '移动云手机卡片不得再渲染独立重进选项');
});

test('cloudphone：只接受正式域名下的 /instance 与 /singleCloudApp 会话地址', () => {
  const instance = 'https://cloud.139.com/#/instance?phoneId=cp-1';
  const shell = 'https://cloud.139.com/#/singleCloudApp?iframeUrl=https%3A%2F%2Fcapp.139.com%23%2F%3Fi%3Dabc';
  assert.strictEqual(isCloudphoneSessionUrl(instance), true);
  assert.strictEqual(isCloudphoneSessionUrl(shell), true);
  assert.strictEqual(isCloudphoneSessionUrl('https://cloud.139.com/'), false, '根页面没有云手机上下文，不能当作可恢复会话');
  assert.strictEqual(isCloudphoneSessionUrl('https://evil.example/#/instance?phoneId=1'), false, '非正式域名必须拒绝');
  assert.strictEqual(isCloudphoneSessionUrl('https://cloud.139.com/#/singleCloudAppX'), false, '前缀相似的未知路由必须拒绝');
  assert.strictEqual(isCloudphoneSessionUrl('javascript:alert(1)'), false);
  assert.strictEqual(isCloudphoneSessionUrl(''), false);
});

test('cloudphone：Windows 0xC0000142 与交互窗口关闭都不得触发自动重启', () => {
  const base = { wasStopping: false, wasInteractive: false, code: 1, keepAliveWanted: true, hasSavedSession: true };
  assert.strictEqual(shouldAutoRestart(base), true, '有登录态的异常退出应允许退避重启');
  assert.strictEqual(
    shouldAutoRestart({ ...base, code: WINDOWS_DLL_INIT_FAILED }),
    false,
    '0xC0000142 (STATUS_DLL_INIT_FAILED) 是进程未启动，重试无意义，必须停止自动重启'
  );
  assert.strictEqual(
    shouldAutoRestart({ ...base, wasInteractive: true }),
    false,
    '用户关闭可见登录窗口后不得自动弹出新浏览器'
  );
  assert.strictEqual(shouldAutoRestart({ ...base, hasSavedSession: false }), false, '没有登录态时后台重启无法恢复');
  assert.strictEqual(shouldAutoRestart({ ...base, wasStopping: true }), false, '主动停止绝不能被自动重启覆盖');
  assert.strictEqual(shouldAutoRestart({ ...base, keepAliveWanted: false }), false, '保活开关关闭时不得重启');
  assert.strictEqual(WINDOWS_DLL_INIT_FAILED, 3221225794, '退出码必须与 Windows 日志一致');
});

test('cloudphone：只有 WebSocket 恢复活动才清零自动重启退避', () => {
  const client = new CloudPhoneClient({ name: '本机云手机' }, {});
  client.restartAttempts = 4;
  client._setState('iframe_loaded', '等待 WebSocket');
  assert.strictEqual(client.restartAttempts, 4, '未观察到 WS 活动时不得清零退避');
  client._setState('websocket_active', '检测到网页 WebSocket');
  assert.strictEqual(client.restartAttempts, 0, 'WS 恢复活动后必须清零退避');
});

test('cloudphone：路由解析兼容 /instance 与 /singleCloudApp，不把一次性 i= 当 phoneId', () => {
  const { spawnSync } = require('child_process');
  const candidates = [process.env.CLOUDPHONE_PYTHON, process.env.ECLOUD_PYTHON, 'python3', 'python'].filter(Boolean);
  let py = null;
  for (const c of candidates) {
    const r = spawnSync(c, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
    if (r.status === 0) { py = c; break; }
  }
  if (!py) {
    console.log('        (跳过：本机无可用 Python —— 云手机路由断言未执行，CI 必须执行)');
    return;
  }

  const instanceUrl = 'https://cloud.139.com/#/instance?phoneId=cp-123';
  const shellUrl = 'https://cloud.139.com/#/singleCloudApp?iframeUrl=https%3A%2F%2Fcapp.139.com%23%2F%3Fi%3DM%2FRFgVmZd7Y%3D&backPagePath=%2FcloudAppList';
  const shellWithId = 'https://cloud.139.com/#/singleCloudApp?iframeUrl=https%3A%2F%2Fcapp.139.com%23%2F%3Fi%3Dabc&phoneId=cp-9';
  const cases = [
    instanceUrl,
    'https://cloud.139.com/#/instance',
    shellUrl,
    shellWithId,
    'https://evil.example/#/instance?phoneId=x',
    'https://cloud.139.com/'
  ];
  const reentryTexts = [
    '重新连接',
    '进入云机',
    '连接已断开，是否重连？',
    '知道了',
    '云手机已到期，请续费',
    '退出登录',
    ''
  ];
  const connectionErrorTexts = [
    '温馨提示\n连接异常，请检查网络后重试，如有疑问可联系客服协调处理',
    '网络连接失败，请稍后重试',
    '连接已断开，是否重连？',
    '云手机已到期，请续费',
    '退出登录',
    '安全验证',
    ''
  ];
  const script = [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'app/cloudphone'))})`,
    'import web_keepalive',
    `cases = ${JSON.stringify(cases)}`,
    `texts = ${JSON.stringify(reentryTexts)}`,
    `error_texts = ${JSON.stringify(connectionErrorTexts)}`,
    'print(json.dumps({',
    '  "routes": [list(web_keepalive.resolve_phone_route(u)) for u in cases],',
    '  "reentry": [web_keepalive.is_reentry_text(t) for t in texts],',
    '  "connection_error": [web_keepalive.is_connection_error_text(t) for t in error_texts]',
    '}))'
  ].join('\n');
  const result = spawnSync(py, ['-c', script], { encoding: 'utf8', timeout: 15000 });
  assert.strictEqual(result.status, 0, `Python 路由/自愈判定执行失败: ${result.stderr || result.error}`);
  const parsed = JSON.parse(result.stdout);
  const routes = parsed.routes;
  assert.deepStrictEqual(routes[0], ['cp-123', instanceUrl], '/instance 必须提取 phoneId 并保留页面地址');
  assert.deepStrictEqual(routes[1], ['', ''], '/instance 缺少 phoneId 时不得视为可恢复会话');
  assert.deepStrictEqual(routes[2], ['', shellUrl], '/singleCloudApp 外壳页必须可恢复，且 i= 一次性凭证不能当 phoneId');
  assert.deepStrictEqual(routes[3], ['cp-9', shellWithId], '外壳页显式 phoneId 必须被识别');
  assert.deepStrictEqual(routes[4], ['', ''], '非正式域名必须拒绝');
  assert.deepStrictEqual(routes[5], ['', ''], '根页面不得视为可恢复会话');
  assert.deepStrictEqual(
    parsed.reentry,
    [true, true, true, false, false, false, false],
    '自动点击只允许匹配重连/进入入口；到期、续费、退出类弹窗绝不点击'
  );
  assert.deepStrictEqual(
    parsed.connection_error,
    [true, true, true, false, false, false, false],
    '“连接异常/连接失败”提示可自动关闭；到期、续费、退出与验证弹窗不得误点'
  );
});

// ============================================================================
// 云手机 24h 巡检模式（probe）
// ============================================================================

test('cloudphone probe：默认 6h 巡检、20 台一批、30 分钟重试', () => {
  const config = parseProbeConfig({});
  assert.strictEqual(config.intervalMs, 6 * 60 * 60 * 1000);
  assert.strictEqual(config.retryMs, 30 * 60 * 1000);
  assert.strictEqual(config.batchSize, 20);
  assert.strictEqual(config.deadlineAlertMs, 20 * 60 * 60 * 1000);
  assert.strictEqual(isProbeLifecycle({ CLOUDPHONE_LIFECYCLE_MODE: 'probe' }), true);
  assert.strictEqual(isProbeLifecycle({ CLOUDPHONE_LIFECYCLE_MODE: 'continuous' }), false);
  assert.strictEqual(isProbeLifecycle({}), false);
});

test('cloudphone hourly：默认每台手机 1 小时重进，可单独覆盖间隔', () => {
  assert.strictEqual(isProbeLifecycle({ CLOUDPHONE_LIFECYCLE_MODE: 'hourly' }), true);
  assert.strictEqual(isHourlyLifecycle({ CLOUDPHONE_LIFECYCLE_MODE: 'hourly' }), true);
  assert.strictEqual(isHourlyLifecycle({ CLOUDPHONE_LIFECYCLE_MODE: 'probe' }), false);
  assert.strictEqual(isHourlyLifecycle({}), false);

  const config = parseProbeConfig({ CLOUDPHONE_LIFECYCLE_MODE: 'hourly' });
  assert.strictEqual(config.intervalMs, 60 * 60 * 1000, 'hourly 默认间隔必须是 1 小时');
  const overridden = parseProbeConfig({
    CLOUDPHONE_LIFECYCLE_MODE: 'hourly',
    CLOUDPHONE_PROBE_INTERVAL_SEC: '7200'
  });
  assert.strictEqual(overridden.intervalMs, 2 * 60 * 60 * 1000, '显式间隔必须覆盖默认值');
});

test('cloudphone hourly：每台云手机按各自上次重进时间独立计时', () => {
  const config = parseProbeConfig({ CLOUDPHONE_LIFECYCLE_MODE: 'hourly' });
  const HOUR = 60 * 60 * 1000;
  const now = 100 * HOUR;
  const known = [{ phoneId: 'a' }, { phoneId: 'b' }];
  const probes = {
    a: { lastProbeAt: now - HOUR - 1000 },
    b: { lastProbeAt: now - 10 * 60 * 1000 }
  };
  const info = computeDuePhones({ knownPhones: known, probes, now, config, phonesDiscoveredAt: now });
  assert.deepStrictEqual(info.due.map(item => item.phoneId), ['a'], '只有自己到期的那台参与重进');
  assert.strictEqual(
    computeNextDueAt({ knownPhones: known, probes, now, config }),
    probes.a.lastProbeAt + HOUR,
    '下一轮必须取最早一台的到期时间，而不是账号级统一顺延'
  );

  // A 已在 now 重进；B 到期时 A 仍在自己的周期内，不能跟着 B 一起重进。
  const probesAfterA = { ...probes, a: { lastProbeAt: now } };
  assert.strictEqual(
    computeNextDueAt({ knownPhones: known, probes: probesAfterA, now: now + 1, config }),
    probes.b.lastProbeAt + HOUR,
    'A 重进后，下一台必须是 B 自己的到期时间'
  );
  const later = probes.b.lastProbeAt + HOUR + 1;
  const info2 = computeDuePhones({
    knownPhones: known,
    probes: probesAfterA,
    now: later,
    config,
    phonesDiscoveredAt: now
  });
  assert.deepStrictEqual(info2.due.map(item => item.phoneId), ['b']);

  // 失败退避优先于正常周期。
  assert.strictEqual(
    computeNextDueAt({
      knownPhones: [{ phoneId: 'a' }],
      probes: { a: { lastProbeAt: now - HOUR, nextRetryAt: now + 5000 } },
      now,
      config
    }),
    now + 5000
  );
});

test('cloudphone：画面卡死单机隔离期间不排期，手动强制可放行一次', () => {
  const HOUR = 60 * 60 * 1000;
  const now = 100 * HOUR;
  const config = parseProbeConfig({ CLOUDPHONE_LIFECYCLE_MODE: 'hourly' });
  const known = [{ phoneId: 'stuck' }, { phoneId: 'healthy' }];
  const probes = {
    stuck: { lastProbeAt: now - 2 * HOUR, quarantineUntil: now + 6 * HOUR },
    healthy: { lastProbeAt: now - 2 * HOUR }
  };
  const due = computeDuePhones({ knownPhones: known, probes, now, config, phonesDiscoveredAt: now });
  assert.deepStrictEqual(due.due.map(item => item.phoneId), ['healthy'], '隔离中的手机不得自动拉起 Chromium');
  const forced = computeDuePhones({ knownPhones: known, probes, now, config, phonesDiscoveredAt: now, forceAll: true });
  assert.ok(forced.due.some(item => item.phoneId === 'stuck'), '用户手动强制时必须放行一次');
  assert.strictEqual(
    computeNextDueAt({ knownPhones: [{ phoneId: 'stuck' }], probes, now, config }),
    now + 6 * HOUR,
    '下一轮到期时间必须尊重单机隔离截止时间'
  );
  const record = normalizeProbeRecord('stuck', { quarantineUntil: now + 6 * HOUR });
  assert.strictEqual(record.quarantineUntil, now + 6 * HOUR, '隔离截止时间必须跨重启保留');
  const src = stripLineComments(read('app/tasks/cloudphone_probe.js'));
  assert.ok(/probe\.requiresRelogin = true/.test(src) && /requiresRelogin === true/.test(src), 'session_expired 必须持久化并阻断自动重进，直到重新登录');
});

test('cloudphone hourly/native：账号级重进间隔支持 1/3/5/10/30/60 分钟', () => {
  const now = 50 * 60 * 60 * 1000;
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [],
    getClient: () => null,
    taskGate: () => true,
    appendLog: () => {},
    saveConfig: () => {},
    sendNotification: () => {},
    env: { CLOUDPHONE_LIFECYCLE_MODE: 'hourly' },
    now: () => now,
    sleep: async () => {}
  });

  assert.strictEqual(coordinator._accountConfig({}).intervalMs, 60 * 60 * 1000, '未设置时继承环境默认');
  for (const seconds of [60, 180, 300, 600, 1800, 3600]) {
    assert.strictEqual(
      coordinator._accountConfig({ reentryIntervalSec: seconds }).intervalMs,
      seconds * 1000,
      `账号间隔 ${seconds} 秒必须生效`
    );
  }
  assert.ok(
    /new Set\(\[60, 180, 300, 600, 1800, 3600\]\)/.test(read('server.js')),
    '服务端必须放行 3 分钟（180 秒）间隔'
  );

  const lastProbeAt = now - 6 * 60 * 1000;
  const account = {
    id: 'cp_interval',
    platform: 'cloudphone',
    name: '139',
    enabled: true,
    features: { keepAlive: true },
    browserStorageState: 'x',
    reentryIntervalSec: 300,
    stats: {
      cloudphoneKnownPhones: [{ phoneId: 'p1', platformType: '1' }],
      cloudphoneProbes: { p1: { lastProbeAt } },
      cloudphoneProbe: { phonesDiscoveredAt: now }
    }
  };

  const view = coordinator.getAccountView(account);
  assert.strictEqual(view.intervalSec, 300);
  assert.strictEqual(view.dueCount, 1, '5 分钟间隔下，6 分钟未重进必须到期');

  // 改成 30 分钟后立即重算，不必等 30 秒 heartbeat。
  account.reentryIntervalSec = 1800;
  coordinator.refreshAccountSchedule(account);
  assert.strictEqual(
    account.stats.cloudphoneProbe.nextSweepAt,
    lastProbeAt + 30 * 60 * 1000,
    '改成 30 分钟后，下次重进时间必须立即顺延'
  );
  assert.strictEqual(coordinator.getAccountView(account).dueCount, 0);
  assert.strictEqual(
    coordinator.getPhoneProbeView(account, 'p1').nextProbeAt,
    lastProbeAt + 30 * 60 * 1000,
    '单台手机的 nextProbeAt 也必须使用账号级间隔'
  );
});

test('cloudphone：关闭原生开关后恢复浏览器 H5 保活', () => {
  const account = {
    id: 'cp_browser_off',
    platform: 'cloudphone',
    name: 'u',
    user: 'u',
    browserStorageState: '{}',
    features: { keepAlive: true },
    nativeKeepAlive: false
  };
  const client = new CloudPhoneClient(account, { probeLifecycle: false });
  assert.strictEqual(client._headlessAllowed(), true, '非原生账号必须允许恢复无头浏览器保活');
  const source = read('app/cloudphone/web_keepalive_client.js');
  assert.ok(
    !/移动云手机仅支持原生 API 保活/.test(source),
    '不得再保留“仅支持原生 API 保活”的硬拦截，否则 H5 巡检永远启动不了 worker'
  );
});

test('cloudphone hourly：常驻保活启动请求必须被拒绝', () => {
  const account = {
    id: 'cp_hourly',
    platform: 'cloudphone',
    name: '139',
    user: '139',
    browserStorageState: '{}',
    features: { keepAlive: true }
  };
  const client = new CloudPhoneClient(account, { probeLifecycle: true });
  assert.strictEqual(client.startKeepAliveWorker({ mode: 'keepalive' }), false, '常驻 keepalive 必须被拒绝');
  assert.strictEqual(client.process, null, '拒绝时不得 spawn Python 子进程');
});

test('cloudphone 重进：链接使用真实 lockStatus，画面完全进入才算成功', () => {
  const worker = read('app/cloudphone/web_keepalive.py');
  const clientSource = read('app/cloudphone/web_keepalive_client.js');
  const serverJs = stripLineComments(read('server.js'));
  const appJs = read('app/static/app.js');

  assert.ok(
    /def build_instance_url\(phone_id, platform_type="1", lock_status=0\)/.test(worker),
    '实例链接必须支持每台手机的真实 lockStatus'
  );
  assert.ok(
    /&lockStatus=/.test(worker) && !/&lockStatus=0&platformType=/.test(worker),
    '不得再把 lockStatus 写死为 0'
  );
  assert.ok(
    /phase == "verify"/.test(worker) && /SCREEN_VERIFY_TIMEOUT_SEC/.test(worker),
    'WS 连上后必须进入画面校验阶段，不能直接报成功'
  );
  assert.ok(
    /screenVerified=bool\(screen_verified\)/.test(worker),
    'probe_result 必须上报 screenVerified'
  );
  assert.ok(
    /phone_session_saved/.test(worker) && /deviceToken/.test(worker),
    '每台云手机独立的 auth token 必须回传 Node'
  );
  assert.ok(
    /phone_session_saved/.test(clientSource) && /cloudphonePhoneSessions/.test(clientSource),
    '客户端必须按 phoneId 加密保存独立 token'
  );
  assert.ok(
    /decryptPassword\(a\.cloudphonePhoneSessions\)/.test(serverJs)
      && /encryptPassword\(a\.cloudphonePhoneSessions\)/.test(serverJs),
    'cloudphonePhoneSessions 必须加密落盘 / 解密加载'
  );
  assert.ok(
    /token 已记录/.test(appJs),
    'UI 必须显示每台云手机的 token 记录时间'
  );
  assert.ok(
    !/画面已进入/.test(appJs),
    '浏览器画面校验文案必须随浏览器保活一并隐藏'
  );
});

testAsync('cloudphone 重进：WS 连上但画面未校验不得记成功', async () => {
  const now = 20_000_000;
  const account = {
    id: 'cp_screen',
    platform: 'cloudphone',
    name: '画面校验账号',
    enabled: true,
    features: { keepAlive: true },
    browserStorageState: 'encrypted-state',
    stats: {
      cloudphoneKnownPhones: [{ phoneId: 'p1', platformType: '1', lockStatus: 0 }],
      cloudphoneProbes: {},
      cloudphoneProbe: { phonesDiscoveredAt: now }
    }
  };
  const client = {
    process: null,
    workerRunning: false,
    workerMode: null,
    metrics: { sessionState: 'stopped' },
    startKeepAliveWorker() {
      this.process = { pid: 1 };
      this.workerRunning = true;
      this.workerMode = 'probe';
      return true;
    },
    async waitForWorkerReady() { return { loginRequired: false }; },
    async listPhonesForProbe() {
      return { ok: true, message: '', phones: [{ phoneId: 'p1', platformType: '1', lockStatus: 0 }] };
    },
    async probePhone() {
      return {
        ok: true,
        screenVerified: false,
        wsState: 'websocket_active',
        phoneStatus: 'running',
        elapsedMs: 10,
        message: '画面未完全进入（白屏）'
      };
    },
    async stopKeepAliveWorkerAsync() {
      this.process = null;
      this.workerRunning = false;
      this.workerMode = null;
    }
  };
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [account],
    getClient: () => client,
    taskGate: () => true,
    appendLog: () => {},
    saveConfig: () => {},
    sendNotification: () => {},
    env: { CLOUDPHONE_LIFECYCLE_MODE: 'hourly' },
    now: () => now,
    sleep: async () => {}
  });
  coordinator.start();
  await coordinator.runAccountSweep(account, 'test');
  const record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.lastOk, false, '画面未校验不得记成功');
  assert.strictEqual(record.screenVerified, false);
  assert.ok(record.nextRetryAt > now, '失败必须安排重试');
});

test('cloudphone probe：账号白名单只灰度指定账号', () => {
  const config = parseProbeConfig({ CLOUDPHONE_PROBE_ACCOUNT_IDS: 'cp_a, cp_b' });
  assert.deepStrictEqual(config.probeAccountIds, ['cp_a', 'cp_b']);
  const accounts = [
    { id: 'cp_a', platform: 'cloudphone', enabled: true, browserStorageState: 'x' },
    { id: 'cp_c', platform: 'cloudphone', enabled: true, browserStorageState: 'x' }
  ];
  const logs = [];
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => accounts,
    getClient: () => null,
    taskGate: () => true,
    appendLog: (source, message) => logs.push(String(message)),
    saveConfig: () => {},
    sendNotification: () => {},
    env: { CLOUDPHONE_LIFECYCLE_MODE: 'probe', CLOUDPHONE_PROBE_ACCOUNT_IDS: 'cp_a' }
  });
  coordinator.start();
  assert.strictEqual(coordinator.isProbeAccount(accounts[0]), true);
  assert.strictEqual(coordinator.isProbeAccount(accounts[1]), false);
  assert.strictEqual(coordinator.getAccountMode(accounts[1]), 'continuous');
  assert.deepStrictEqual(coordinator._eligibleAccounts().map(account => account.id), ['cp_a']);
  assert.ok(logs.some(message => /命中 1 个云手机账号/.test(message)), '白名单命中时必须输出启动日志');

  const missedLogs = [];
  const missedCoordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => accounts,
    getClient: () => null,
    taskGate: () => true,
    appendLog: (source, message) => missedLogs.push(String(message)),
    saveConfig: () => {},
    sendNotification: () => {},
    env: { CLOUDPHONE_LIFECYCLE_MODE: 'probe', CLOUDPHONE_PROBE_ACCOUNT_IDS: 'cp_missing' }
  });
  missedCoordinator.start();
  assert.ok(
    missedLogs.some(message => /未命中任何云手机账号/.test(message)),
    '白名单未命中时必须输出明确告警，避免 Docker 上静默退回常驻模式'
  );
});

test('cloudphone probe：首次运行先发现列表，不凭空生成到期手机', () => {
  const config = parseProbeConfig({});
  const info = computeDuePhones({ knownPhones: [], probes: {}, now: 1000, config, phonesDiscoveredAt: 0 });
  assert.strictEqual(info.needsDiscovery, true);
  assert.deepStrictEqual(info.due, []);
});

test('cloudphone probe：到期计算尊重 interval 与 nextRetryAt，最久未巡检优先', () => {
  const config = parseProbeConfig({});
  const now = 10_000_000;
  const known = [{ phoneId: 'a' }, { phoneId: 'b' }, { phoneId: 'c' }, { phoneId: 'd' }];
  const probes = {
    a: { lastProbeAt: now - 7 * 60 * 60 * 1000 },
    b: { lastProbeAt: now - 60 * 60 * 1000 },
    c: { nextRetryAt: now + 60_000 },
    d: { lastProbeAt: now - 9 * 60 * 60 * 1000, nextRetryAt: now + 60_000 }
  };
  const info = computeDuePhones({ knownPhones: known, probes, now, config, phonesDiscoveredAt: now });
  assert.strictEqual(info.needsDiscovery, false);
  assert.deepStrictEqual(info.due.map(item => item.phoneId), ['a']);
  const forced = computeDuePhones({ knownPhones: known, probes, now, config, phonesDiscoveredAt: now, forceAll: true });
  assert.strictEqual(forced.due.length, 4);
});

test('cloudphone probe：平台列表已缺失的手机不再排期，重新出现后自动恢复', () => {
  const config = parseProbeConfig({ CLOUDPHONE_LIFECYCLE_MODE: 'hourly' });
  const now = 10_000_000;
  const known = [
    { phoneId: 'alive', platformType: '1' },
    { phoneId: 'gone', platformType: '1', missingSince: now - 60_000 }
  ];
  const probes = {
    alive: { lastProbeAt: now - 2 * 60 * 60 * 1000 },
    gone: { lastProbeAt: now - 2 * 60 * 60 * 1000 }
  };
  const info = computeDuePhones({ knownPhones: known, probes, now, config, phonesDiscoveredAt: now });
  assert.deepStrictEqual(info.due.map(item => item.phoneId), ['alive'], '缺失手机不得再排期，避免每轮“平台列表中未找到”');
  const forcedOne = computeDuePhones({
    knownPhones: known, probes, now, config, phonesDiscoveredAt: now, forcePhoneId: 'gone'
  });
  assert.deepStrictEqual(forcedOne.due.map(item => item.phoneId), ['gone'], '用户点名强制时必须放行一次');
  assert.strictEqual(
    computeNextDueAt({ knownPhones: known, probes, now, config }),
    probes.alive.lastProbeAt + config.intervalMs,
    '下次到期只能按仍存在的手机计算'
  );
  const merged = mergeKnownPhones(known, [{ phoneId: 'alive' }, { phoneId: 'gone' }], now);
  assert.strictEqual(merged.knownPhones.find(item => item.phoneId === 'gone').missingSince, 0,
    '手机重新出现在平台列表后必须清空 missingSince 并恢复排期');
});

testAsync('cloudphone probe：强制目标在失败早退后必须被消费，不得绕过 30 分钟阻断', async () => {
  let now = 1_000_000;
  const account = {
    id: 'cp_force', name: 'force', platform: 'cloudphone', enabled: true,
    nativeKeepAlive: true, browserStorageState: '{}', features: { keepAlive: true },
    stats: {
      cloudphoneKnownPhones: [{ phoneId: 'p1', platformType: '1' }],
      cloudphoneProbes: {},
      cloudphoneProbe: {}
    }
  };
  const client = {
    metrics: { sessionState: '' },
    process: null,
    workerRunning: false,
    startKeepAliveWorker() { this.workerRunning = true; return true; },
    async stopKeepAliveWorkerAsync() { this.workerRunning = false; },
    waitForWorkerReady() { return { loginRequired: false }; },
    async listPhonesForProbe() {
      return { ok: false, message: '令牌失效，请重新登录', sessionExpired: true };
    },
    async probePhone() { throw new Error('列表失败时不得探针'); }
  };
  const logs = [];
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [account],
    getClient: () => client,
    taskGate: () => true,
    appendLog: (source, message) => logs.push(String(message)),
    saveConfig: () => {},
    sendNotification: () => {},
    env: {},
    now: () => now,
    sleep: async () => {},
    bootId: 'boot-force'
  });
  coordinator.start();
  assert.strictEqual(coordinator.triggerNow(account.id), true);
  await coordinator.runAccountSweep(account, 'manual');
  assert.strictEqual(coordinator.forceTarget, null, '失败早退后必须清空 forceTarget');
  assert.ok(account.stats.cloudphoneProbe.blockedUntil > now, '登录失效必须安排 30 分钟阻断');
  const sweeps = logs.filter(message => message.includes('开始巡检')).length;
  now += 30000;
  await coordinator.tick('heartbeat');
  assert.strictEqual(logs.filter(message => message.includes('开始巡检')).length, sweeps,
    '阻断期内不得每 30 秒绕过阻断重试');
});

// ============================================================================
// 组 · 云手机保活三类失效的根治（2026-11-24）
//
// 现场（tcp.40086.cn，14 个云手机账号）：
//   ① 7 个账号 nToken 为空被 session_expired 阻断，每账号刷 80 条日志；
//   ② 269 次「原生 API 请求已中止」——复位条件被 `!this.process` 挡住，
//      原生 prepare 从未下发，手机在平台侧保持关机/离线；
//   ③ 单台卡死 19 天无人发现（账号级 deadline 20 小时太长）。
// 约束：修①要长阻断+去重+跳过 Chromium；修②必须无条件复位；修③要 2 小时
// 设备级告警且绝不自动重启云手机。
// ============================================================================
group('cloudphone · 保活失效根治（原生中止 / 登录态 / 设备级告警）');

test('原生探针 stopped 后必须无条件复位，不得再被浏览器 worker 挡住', () => {
  const src = read('app/cloudphone/web_keepalive_client.js');
  assert.ok(
    /if \(driver\.stopped && !this\.stopping\) \{\s*\n\s*driver\.start\(\{ mode: 'probe' \}\);/.test(src),
    '原生探针必须在 stopped 时无条件复位（只允许 this.stopping 阻止）'
  );
  assert.ok(
    !/driver\.stopped && !this\.process && !this\.stopping/.test(src),
    '不得再以 this.process 为空作为复位前提（巡检时 process 往往非空，原生链会被永久判死）'
  );
});

test('登录态失效：长阻断 + 同原因去重 + 原生已判失效时跳过 Chromium', () => {
  const src = stripLineComments(read('app/tasks/cloudphone_probe.js'));
  assert.ok(/SESSION_EXPIRED_BLOCK_MS = 6 \* 60 \* 60 \* 1000/.test(src), '登录态失效必须使用 6 小时长阻断');
  const blockRefs = (src.match(/SESSION_EXPIRED_BLOCK_MS/g) || []).length;
  assert.ok(blockRefs >= 4, `三处 session_expired 阻断都必须使用长阻断（实际引用 ${blockRefs} 次）`);
  assert.ok(!/loginIssue \? 30 \* 60 \* 1000/.test(src), '登录类列表失败不得再退回 30 分钟短阻断');
  assert.ok(
    /probe\.blocked === blocked && safeNumber\(probe\.blockedUntil\) > now/.test(src),
    '同一原因仍在阻断窗口内时必须去重，不重复刷日志/通知'
  );
  assert.ok(
    /if \(nativeKeepAlive && nativeKeepAlive\.sessionExpired === true\)/.test(src),
    '原生探针已明确登录态失效时，本轮不得再拉起 Chromium'
  );
  assert.ok(/cloudphoneSessionExpiredNotifyAt/.test(src), '登录失效通知必须按账号 24 小时去重');
});

test('设备级持续失败 2 小时必须告警，且绝不自动重启云手机', () => {
  const src = stripLineComments(read('app/tasks/cloudphone_probe.js'));
  assert.ok(/STUCK_ALERT_AFTER_MS = 2 \* 60 \* 60 \* 1000/.test(src), '设备级卡死告警阈值为 2 小时');
  assert.ok(/STUCK_ALERT_REPEAT_MS = 24 \* 60 \* 60 \* 1000/.test(src), '同一设备 24 小时内最多告警一次');
  assert.ok(/_maybeAlertStuck\(account, phone/.test(src), '失败记录后必须检查设备级卡死告警');
  assert.ok(/不会自动重启云手机/.test(src), '告警文案必须明确不会自动重启');
  assert.ok(/stuckCount/.test(src), '账号视图必须下发 stuckCount 供卡片徽章使用');
  const appJs = read('app/static/app.js');
  assert.ok(/probeStuck/.test(appJs) && /持续失败需人工/.test(appJs), '云手机卡片必须展示持续失败徽章');
});

test('探针记录必须保留 failSince / stuckAlertAt（跨重启不清零）', () => {
  const rec = normalizeProbeRecord('p1', { failSince: 111, stuckAlertAt: 222 });
  assert.strictEqual(rec.failSince, 111, '连续失败起点必须保留');
  assert.strictEqual(rec.stuckAlertAt, 222, '最近卡死告警时间必须保留');
  const fresh = normalizeProbeRecord('p1', {});
  assert.strictEqual(fresh.failSince, 0, '无失败记录时起点为 0');
});

testAsync('cloudphone probe：timestamp 失效按 5 分钟短阻断并告警，不要求重新登录', async () => {
  let now = 2_000_000;
  const account = {
    id: 'cp_skew', name: 'skew', platform: 'cloudphone', enabled: true,
    nativeKeepAlive: true, browserStorageState: '{}', features: { keepAlive: true },
    stats: {
      cloudphoneKnownPhones: [{ phoneId: 'p1', platformType: '1' }],
      cloudphoneProbes: {},
      cloudphoneProbe: {}
    }
  };
  const client = {
    metrics: { sessionState: '' },
    process: null,
    workerRunning: false,
    startKeepAliveWorker() { this.workerRunning = true; return true; },
    async stopKeepAliveWorkerAsync() { this.workerRunning = false; },
    waitForWorkerReady() { return { loginRequired: false }; },
    async listPhonesForProbe() {
      return { ok: false, clockSkew: true, message: 'timestamp已失效', phones: [] };
    },
    async probePhone() { throw new Error('列表失败时不得探针'); }
  };
  const notifications = [];
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [account],
    getClient: () => client,
    taskGate: () => true,
    appendLog: () => {},
    saveConfig: () => {},
    sendNotification: (target, title, body) => { notifications.push({ title, body }); },
    env: {},
    now: () => now,
    sleep: async () => {},
    bootId: 'boot-skew'
  });
  coordinator.start();
  await coordinator.runAccountSweep(account, 'manual');
  const probe = account.stats.cloudphoneProbe;
  assert.strictEqual(probe.blocked, 'clock_skew', '时钟不同步必须单独标记');
  assert.ok(probe.blockedUntil > now && probe.blockedUntil <= now + 5 * 60 * 1000,
    '时钟不同步只能用 5 分钟短阻断，NTP 校时后尽快恢复');
  assert.strictEqual(notifications.length, 1, '必须发出一次时间不同步告警');
  assert.ok(/时间不同步|NTP/.test(notifications[0].body), '告警必须提示检查 NTP 校时');
  assert.ok(!/重新登录/.test(notifications[0].body), '时钟问题不得提示重新登录');

  now += 6 * 60 * 1000;
  await coordinator.runAccountSweep(account, 'manual');
  assert.strictEqual(notifications.length, 1, '同一账号 1 小时内不得重复告警');
  assert.strictEqual(account.stats.cloudphoneProbe.blocked, 'clock_skew');
  assert.ok(!/重新登录/.test(account.stats.cloudphoneProbe.lastReason || ''));
});

test('cloudphone 保活修复：120 秒启动窗口、进度 1 快速重试、验证码成功码兼容', () => {
  const clientSource = read('app/cloudphone/web_keepalive_client.js');
  assert.ok(/readyTimeoutMs:\s*120000/.test(clientSource), '原生保活必须给平台 120 秒启动窗口');
  const nativeSource = read('app/cloudphone/native_client.js');
  assert.ok(/readyProgress === '1' \? 30000 : 60000/.test(nativeSource), '进度 1（prepare 被忽略）必须 30 秒快速重试');
  const pySource = read('app/cloudphone/web_keepalive.py');
  assert.ok(/"0000", "0", "200", "ok", "success"/.test(pySource), '验证码发送必须兼容站点多种成功码');
  assert.ok(/message_value\.upper\(\) == "OK"/.test(pySource), 'status 缺失且 errMsg=OK 也必须视为成功');
});

test('cloudphone probe：列表合并保留暂缺手机并标记 missingSince', () => {
  const now = 5_000;
  const existing = [
    { phoneId: 'a', platformType: '1', lockStatus: 1, firstSeenAt: 1, lastSeenAt: 1 },
    { phoneId: 'b', firstSeenAt: 1, lastSeenAt: 1 }
  ];
  const merged = mergeKnownPhones(existing, [
    { phoneId: 'a', phoneName: 'A', lockStatus: 1 },
    {
      phoneId: 'c',
      phoneName: 'C',
      lockStatus: 0,
      specification: { name: '专业版' },
      setMeal: { title: '旗舰版' },
      attributes: [{ value: '4核' }],
      startTime: '2026-10-01 00:00:00',
      endTime: '2026-12-01 00:00:00',
      orderType: 'TRY'
    }
  ], now);
  assert.strictEqual(merged.knownPhones.length, 3);
  assert.strictEqual(merged.added.length, 1);
  assert.strictEqual(merged.removed.length, 1);
  assert.strictEqual(merged.knownPhones.find(item => item.phoneId === 'a').lockStatus, '1');
  const mergedC = merged.knownPhones.find(item => item.phoneId === 'c');
  assert.strictEqual(mergedC.lockStatus, '0');
  assert.strictEqual(mergedC.specification.name, '专业版', '已知列表必须持久化型号');
  assert.strictEqual(mergedC.setMeal.title, '旗舰版', '已知列表必须持久化套餐');
  assert.strictEqual(mergedC.endTime, '2026-12-01 00:00:00');
  assert.strictEqual(mergedC.orderType, 'TRY');
  assert.strictEqual(merged.knownPhones.find(item => item.phoneId === 'b').missingSince, now);
  const restored = mergeKnownPhones(merged.knownPhones, [{ phoneId: 'a' }, { phoneId: 'b' }, { phoneId: 'c' }], now + 1);
  assert.strictEqual(restored.knownPhones.find(item => item.phoneId === 'b').missingSince, 0);
  const keptC = restored.knownPhones.find(item => item.phoneId === 'c');
  assert.strictEqual(keptC.specification.name, '专业版', '平台漏返回字段时必须保留上次型号');
  assert.strictEqual(keptC.setMeal.title, '旗舰版', '平台漏返回字段时必须保留上次套餐');
});

test('cloudphone probe：失败退避 30/60/120/240 分钟，封顶 4 小时', () => {
  const config = parseProbeConfig({});
  assert.strictEqual(nextRetryDelayMs(1, config), 30 * 60 * 1000);
  assert.strictEqual(nextRetryDelayMs(2, config), 60 * 60 * 1000);
  assert.strictEqual(nextRetryDelayMs(3, config), 120 * 60 * 1000);
  assert.strictEqual(nextRetryDelayMs(4, config), 240 * 60 * 1000);
  assert.strictEqual(nextRetryDelayMs(10, config), config.maxRetryMs);
});

test('cloudphone probe：日志脱敏去掉 token 与 URL 查询串', () => {
  const out = sanitizeProbeText(
    'POST https://cloud.139.com/#/instance?phoneId=x&token=SECRET nToken=ABC storageState={"a":1} 失败',
    200
  );
  assert.ok(!out.includes('SECRET'), '不得泄露 URL 中的 token');
  assert.ok(!out.includes('ABC'), '不得泄露 nToken');
  assert.ok(out.length <= 200, '脱敏结果必须截断');
  assert.ok(/\[redacted\]/.test(out), '敏感字段必须显式标记为 redacted');
});

test('cloudphone probe：bootId 变化清理 running 状态', () => {
  const account = { stats: { cloudphoneProbe: { running: true, bootId: 'old' } } };
  assert.strictEqual(reconcileProbeState(account, { now: 1, bootId: 'new' }), true);
  assert.strictEqual(account.stats.cloudphoneProbe.running, false);
  assert.strictEqual(account.stats.cloudphoneProbe.bootId, 'new');
  assert.strictEqual(reconcileProbeState(account, { now: 2, bootId: 'new' }), false);
});

test('cloudphone probe：probe 模式禁止自动重启', () => {
  assert.strictEqual(shouldAutoRestart({
    wasStopping: false,
    wasInteractive: false,
    code: 1,
    keepAliveWanted: true,
    hasSavedSession: true,
    probeMode: true
  }), false);
  assert.strictEqual(shouldAutoRestart({
    wasStopping: false,
    wasInteractive: false,
    code: 1,
    keepAliveWanted: true,
    hasSavedSession: true
  }), true);
});

test('cloudphone probe：服务端 / 调度器 / 侧车 / UI 接线完整', () => {
  const server = read('server.js');
  const scheduler = read('app/tasks/scheduler.js');
  const clientSource = read('app/cloudphone/web_keepalive_client.js');
  const worker = read('app/cloudphone/web_keepalive.py');
  const appJs = read('app/static/app.js');

  // 【2026-10-29】hourly 为显式 opt-in：以下路径在 hourly 账号上生效，其余账号仍走 continuous。
  assert.ok(/CLOUDPHONE_LIFECYCLE_MODE/.test(server), 'server 必须支持生命周期配置（见组 36）');
  assert.ok(/CLOUDPHONE_PROBE_ACCOUNT_IDS/.test(server) && /isCloudphoneProbeAccount/.test(server), 'server 必须支持 hourly 灰度白名单（见组 36）');
  assert.ok(/cloudphone[\\\/]+probe/.test(server) && /cloudphone[\\\/]+viewer[\\\/]+start/.test(server), 'server 必须提供重进与 viewer lease API');
  assert.ok(/runCloudphonePower/.test(server), 'hourly 账号的电源操作必须走协调器');
  assert.ok(/probeCoordinator/.test(scheduler) && /probeTick/.test(scheduler), 'TaskScheduler 必须驱动重进协调器（见组 36）');
  assert.ok(/probePhone\(/.test(clientSource) && /stopKeepAliveWorkerAsync/.test(clientSource) && /_killProcessTree/.test(clientSource), '客户端必须支持单台巡检、等待退出与进程组回收');
  assert.ok(/'probe_result'/.test(clientSource) && /worker_ready/.test(clientSource), '客户端必须处理巡检事件');
  assert.ok(/probe_one/.test(worker) && /worker_ready/.test(worker) && /list_all_phones/.test(worker), 'Python 侧车必须支持单台巡检、就绪事件与分页列表');
  assert.ok(!/emit_event\("error",\s*"/.test(worker), '不得保留 emit_event 位置参数 bug');
  assert.ok(/triggerCloudphoneProbe/.test(appJs) && /定时重进/.test(appJs) && /立即重进/.test(appJs), 'UI 必须提供定时重进的进度与手动触发入口');
  assert.ok(
    /changeCloudphoneReentryInterval/.test(appJs) && /reentryIntervalSec/.test(appJs),
    'UI 必须提供账号级重进间隔设置入口'
  );
  assert.ok(
    /<option value="180"/.test(appJs),
    'native 模式必须提供 3 分钟（180 秒）间隔选项'
  );
  assert.ok(
    /body\.reentryIntervalSec !== undefined/.test(server) && /refreshAccountSchedule/.test(server),
    '服务端必须持久化账号级重进间隔，并立即重算下次重进时间'
  );
});

testAsync('cloudphone probe：45 台分批巡检且全局只有一个 worker', async () => {
  const now = 20_000_000;
  const phones = Array.from({ length: 45 }, (_, index) => ({
    phoneId: `p${index}`,
    platformType: '1',
    phoneName: `云机-${index}`
  }));
  const account = {
    id: 'probe-account',
    platform: 'cloudphone',
    name: '巡检账号',
    enabled: true,
    features: { keepAlive: true },
    browserStorageState: 'encrypted-state',
    stats: {
      cloudphoneKnownPhones: phones.map(item => ({ ...item, firstSeenAt: now, lastSeenAt: now, missingSince: 0 })),
      cloudphoneProbes: {},
      cloudphoneProbe: { phonesDiscoveredAt: now }
    }
  };
  let active = 0;
  let maxActive = 0;
  const events = [];
  const client = {
    process: null,
    workerRunning: false,
    workerMode: null,
    metrics: { sessionState: 'stopped' },
    startKeepAliveWorker({ mode = 'keepalive' } = {}) {
      if (active > 0) throw new Error('overlapping worker');
      active += 1;
      maxActive = Math.max(maxActive, active);
      this.process = { pid: 1 };
      this.workerRunning = true;
      this.workerMode = mode;
      events.push('start');
      return true;
    },
    async waitForWorkerReady() {
      events.push('ready');
      return { loginRequired: false, hasStorageState: true };
    },
    async listPhonesForProbe() {
      events.push('list');
      return { ok: true, message: '', phones };
    },
    async probePhone(phoneId) {
      events.push(`probe:${phoneId}`);
      return {
        ok: true,
        screenVerified: true,
        wsState: 'websocket_active',
        phoneStatus: 'running',
        elapsedMs: 50
      };
    },
    async stopKeepAliveWorkerAsync() {
      events.push('stop');
      active = 0;
      this.process = null;
      this.workerRunning = false;
      this.workerMode = null;
      events.push('exit');
    },
    async selectPhone() { return { ok: true }; },
    async sendPowerAction() { return { ok: true }; }
  };
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [account],
    getClient: () => client,
    taskGate: () => true,
    appendLog: () => {},
    saveConfig: () => {},
    sendNotification: () => {},
    isBusy: () => false,
    env: {
      CLOUDPHONE_LIFECYCLE_MODE: 'probe',
      CLOUDPHONE_PROBE_BATCH_SIZE: '5',
      CLOUDPHONE_PROBE_GAP_MS_MIN: '0',
      CLOUDPHONE_PROBE_GAP_MS_MAX: '0',
      CLOUDPHONE_PROBE_LIST_RETRY_DELAY_MS: '0'
    },
    now: () => now,
    sleep: async () => {}
  });
  coordinator.start();
  await coordinator.runAccountSweep(account, 'test');
  assert.strictEqual(maxActive, 1, '同一时刻只能有一个 worker');
  assert.strictEqual(Object.keys(account.stats.cloudphoneProbes).length, 45, '45 台都必须记录巡检结果');
  const starts = events.filter(item => item === 'start');
  assert.strictEqual(starts.length, 9, '45 台 / 每批 5 台 = 9 次 worker 启动');
  for (let index = 1; index < events.length; index++) {
    if (events[index] === 'start') {
      assert.strictEqual(events[index - 1], 'exit', '下一次 start 必须发生在上一轮 exit 之后');
    }
  }
  assert.strictEqual(events.filter(item => item === 'probe:p0').length, 1, '已成功的手机不得在同一轮重复巡检');
});

testAsync('cloudphone probe：ProbeMutex 串行交接', async () => {
  const mutex = new ProbeMutex();
  const releaseFirst = await mutex.acquire({ kind: 'probe', timeoutMs: 1000 });
  let secondAcquired = false;
  let releaseSecond = null;
  const waiting = mutex.acquire({ kind: 'viewer', timeoutMs: 1000 }).then(release => {
    secondAcquired = true;
    releaseSecond = release;
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.strictEqual(secondAcquired, false, '锁被占用时第二个 acquire 必须等待');
  releaseFirst();
  await waiting;
  assert.strictEqual(secondAcquired, true, 'release 后必须把锁交给下一个等待者');
  releaseSecond();
  assert.strictEqual(mutex.isHeld(), false);
});

testAsync('cloudphone probe：暂停引用计数与 TTL', async () => {
  let clock = 1000;
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [],
    getClient: () => null,
    taskGate: () => true,
    appendLog: () => {},
    saveConfig: () => {},
    sendNotification: () => {},
    env: { CLOUDPHONE_LIFECYCLE_MODE: 'probe' },
    now: () => clock,
    sleep: async () => {}
  });
  await coordinator.pause('viewer:a:s1', { ttlMs: 1000 });
  assert.strictEqual(coordinator.isPaused(), true);
  clock += 1001;
  assert.strictEqual(coordinator.isPaused(), false, 'pause TTL 到期后必须自动恢复');
});

testAsync('cloudphone probe：手动电源 power_on 只写 lastAttemptAt 并安排确认', async () => {
  const now = 30_000_000;
  const account = {
    id: 'power-account',
    platform: 'cloudphone',
    name: '电源账号',
    enabled: true,
    features: { keepAlive: true },
    browserStorageState: 'encrypted-state',
    stats: { cloudphoneProbes: {} }
  };
  let powerCalls = 0;
  const client = {
    process: null,
    workerRunning: false,
    workerMode: null,
    metrics: { sessionState: 'stopped' },
    startKeepAliveWorker() {
      this.process = { pid: 2 };
      this.workerRunning = true;
      this.workerMode = 'action';
      return true;
    },
    async waitForWorkerReady() { return { loginRequired: false }; },
    async sendPowerAction(action) {
      powerCalls++;
      assert.strictEqual(action, 'power_on');
      return { ok: true, message: 'accepted' };
    },
    async stopKeepAliveWorkerAsync() {
      this.process = null;
      this.workerRunning = false;
      this.workerMode = null;
    }
  };
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [account],
    getClient: () => client,
    taskGate: () => true,
    appendLog: () => {},
    saveConfig: () => {},
    sendNotification: () => {},
    env: { CLOUDPHONE_LIFECYCLE_MODE: 'probe' },
    now: () => now,
    sleep: async () => {}
  });
  const result = await coordinator.runPower(account.id, 'power_on', 'p1', '1');
  assert.strictEqual(result.ok, true);
  assert.strictEqual(powerCalls, 1);
  const record = account.stats.cloudphoneProbes.p1;
  assert.ok(record.lastAttemptAt === now, '电源受理必须记录 lastAttemptAt');
  assert.ok(!record.lastProbeAt, '电源受理不能直接记成功');
  assert.ok(record.nextRetryAt > now, '必须安排后续巡检确认');
});

// ============================================================================
// 组 35 · 移动云手机独立配额 + 云手机卡片按钮收敛（2026-10-22 用户要求）
// ----------------------------------------------------------------------------
// 用户要求：
//   1) 超级管理员可以单独修改"移动云手机"的添加上限（配额），与云电脑配额互不影响；
//   2) 云手机页面不再显示账号级保活 / 自动化任务两个开关。
// 契约：
//   user.maxCloudphoneQuota 独立落库；云手机新增只按该配额校验；
//   云电脑配额只统计非 cloudphone 账号；管理员用户管理表可分别修改两项配额。
// ============================================================================
test('行为：移动云手机配额独立于云电脑配额（用户列表/默认注册/单独更新）', () => {
  const { AuthManager, hashPassword } = require(path.join(ROOT, 'app/auth_manager.js'));
  let saved = 0;
  const cfg = {
    config: {
      users: [
        { id: 'u_admin', username: 'admin', passwordHash: hashPassword('admin123'), role: 'admin', maxQuota: 999 },
        { id: 'u1', username: 'alice', passwordHash: hashPassword('alice123'), role: 'user', maxQuota: 2, maxCloudphoneQuota: 1 }
      ],
      settings: { allowRegistration: true, defaultQuota: 3, defaultCloudphoneQuota: 4 },
      accounts: [
        { id: 'ct1', ownerId: 'u1', platform: 'ctyun' },
        { id: 'yd1', ownerId: 'u1', platform: 'ydpc' },
        { id: 'cp1', ownerId: 'u1', platform: 'cloudphone' }
      ]
    },
    saveConfig: () => { saved++; }
  };
  const am = new AuthManager(cfg);
  const alice = am.getUsers().find(u => u.id === 'u1');
  assert.strictEqual(alice.accountsCount, 2, '云电脑计数必须排除云手机账号');
  assert.strictEqual(alice.cloudphoneCount, 1, '云手机计数必须单独返回');
  assert.strictEqual(alice.maxCloudphoneQuota, 1, '云手机配额必须单独返回');

  assert.strictEqual(am.updateUserCloudphoneQuota('u1', 6), true);
  assert.strictEqual(am.getUserById('u1').maxCloudphoneQuota, 6, '管理员必须能单独修改云手机配额');
  assert.strictEqual(am.getUserById('u1').maxQuota, 2, '修改云手机配额不得改动云电脑配额');
  assert.ok(saved >= 1, '修改配额必须持久化');

  const reg = am.register('bob1', 'bob12345');
  assert.ok(reg.success, '开放注册时必须能注册');
  // 【2026-10-30 用户拍板】注册用户固定为普通用户 + 三项配额 0，不再沿用设置里的默认配额。
  assert.strictEqual(reg.user.maxQuota, 0, '新用户云电脑配额必须固定为 0');
  assert.strictEqual(reg.user.maxCloudphoneQuota, 0, '新用户云手机配额必须固定为 0');
});

// ============================================================================
// 组 36 · 咪咕云电脑独立配额（2026-10-27 用户要求）
// ----------------------------------------------------------------------------
// 用户要求：咪咕云电脑配额单独控制，用户注册时默认为 0。
// 契约：user.maxMiguQuota 独立落库；咪咕新增只按该配额校验；
//       云电脑配额与云手机配额都不统计咪咕账号；管理端可单独修改。
// ============================================================================
test('行为：咪咕云电脑配额独立于云电脑/云手机配额（列表/默认注册/单独更新）', () => {
  const { AuthManager, hashPassword } = require(path.join(ROOT, 'app/auth_manager.js'));
  let saved = 0;
  const cfg = {
    config: {
      users: [
        { id: 'u_admin', username: 'admin', passwordHash: hashPassword('admin123'), role: 'admin', maxQuota: 999, maxCloudphoneQuota: 999 },
        { id: 'u1', username: 'alice', passwordHash: hashPassword('alice123'), role: 'user', maxQuota: 2, maxCloudphoneQuota: 1, maxMiguQuota: 0 }
      ],
      settings: { allowRegistration: true, defaultQuota: 3, defaultCloudphoneQuota: 4, defaultMiguQuota: 0 },
      accounts: [
        { id: 'ct1', ownerId: 'u1', platform: 'ctyun' },
        { id: 'cp1', ownerId: 'u1', platform: 'cloudphone' },
        { id: 'mg1', ownerId: 'u1', platform: 'migu' }
      ]
    },
    saveConfig: () => { saved++; }
  };
  const am = new AuthManager(cfg);
  const alice = am.getUsers().find(u => u.id === 'u1');
  assert.strictEqual(alice.accountsCount, 1, '云电脑计数必须排除云手机与咪咕账号');
  assert.strictEqual(alice.miguCount, 1, '咪咕计数必须单独返回');
  assert.strictEqual(alice.maxMiguQuota, 0, '咪咕配额必须单独返回且默认 0');

  assert.strictEqual(am.updateUserMiguQuota('u1', 2), true);
  assert.strictEqual(am.getUserById('u1').maxMiguQuota, 2, '管理员必须能单独修改咪咕配额');
  assert.strictEqual(am.getUserById('u1').maxQuota, 2, '修改咪咕配额不得改动云电脑配额');
  assert.strictEqual(am.getUserById('u1').maxCloudphoneQuota, 1, '修改咪咕配额不得改动云手机配额');
  assert.ok(saved >= 1, '修改配额必须持久化');

  const reg = am.register('carol1', 'carol12345');
  assert.ok(reg.success, '开放注册时必须能注册');
  assert.strictEqual(reg.user.maxMiguQuota, 0, '新用户咪咕配额默认必须为 0');
  // 【2026-10-30 用户拍板】注册用户固定三项配额 0。
  assert.strictEqual(reg.user.maxQuota, 0, '新用户云电脑配额必须固定为 0');
});

test('静态：咪咕配额全链路（新增拦截 + 云电脑计数排除 + 管理端三配额）', () => {
  const serverJs = stripLineComments(read('server.js'));
  const authJs = read('app/auth_manager.js');
  const appJs = read('app/static/app.js');
  const html = read('app/static/index.html');

  // ① 咪咕新增只按 maxMiguQuota 校验，且对所有角色生效
  const addStart = serverJs.indexOf("pathname === '/api/accounts/migu/add'");
  const addEnd = serverJs.indexOf('const body = await parseJsonBody(req);', addStart);
  const addQuota = addStart >= 0 && addEnd > addStart ? serverJs.slice(addStart, addEnd) : '';
  assert.ok(addQuota, '必须能定位咪咕新增配额校验代码');
  assert.ok(/a\.platform === 'migu'\)\.length/.test(addQuota), '咪咕配额必须只统计 migu 账号');
  assert.ok(/currentUser\.maxMiguQuota/.test(addQuota), '咪咕新增必须按 maxMiguQuota 校验');
  assert.ok(!/currentUser\.role !== 'admin'/.test(addQuota), '咪咕配额不得对超级管理员豁免');

  // ② 云电脑配额不得统计咪咕账号
  const desktopChecks = serverJs.match(/a\.platform !== 'cloudphone' && a\.platform !== 'migu'/g) || [];
  assert.ok(desktopChecks.length >= 4, `云电脑配额必须同时排除云手机与咪咕（实际 ${desktopChecks.length} 处）`);

  // ③ 管理员独立端点和导入校验
  assert.ok(
    /pathname\.endsWith\('\/migu-quota'\)/.test(serverJs) &&
      /authManager\.updateUserMiguQuota\(userId, body\.maxMiguQuota\)/.test(serverJs),
    '必须有独立的管理员咪咕配额更新端点'
  );
  assert.ok(/ownedMigu \+ importedMigu > miguQuota/.test(serverJs), '导入配置必须单独校验咪咕配额');
  assert.ok(/defaultMiguQuota: 0/.test(serverJs), '默认设置必须包含咪咕配额 0');

  // ④ AuthManager
  assert.ok(/maxMiguQuota: u\.maxMiguQuota \|\| 0/.test(authJs), '用户列表必须返回咪咕配额');
  assert.ok(/miguCount/.test(authJs), '用户列表必须返回咪咕已添加数量');
  assert.ok(/updateUserMiguQuota\(userId, maxMiguQuota\)/.test(authJs), '必须有独立的咪咕配额更新方法');

  // ⑤ 管理端 UI
  // 【2026-10-30】注册配额固定为 0，设置页不再提供默认配额开关。
  assert.ok(!/id="set-default-migu-quota"/.test(html), '设置页不应再提供默认咪咕配额（注册固定 0）');
  assert.ok(/migu-quota-input-\$\{u\.id\}/.test(appJs), '用户管理表必须提供咪咕配额输入框');
  assert.ok(/async function saveUserMiguQuota\(/.test(appJs), '用户管理表必须有保存咪咕配额的方法');
});

test('静态：云手机配额与按钮收敛全链路（服务端分流 + 管理端双配额 + 卡片无账号级开关）', () => {
  const serverJs = stripLineComments(read('server.js'));
  const authJs = read('app/auth_manager.js');
  const appJs = read('app/static/app.js');
  const html = read('app/static/index.html');

  // ① 服务端：云手机新增只按 maxCloudphoneQuota 校验，且不再占用云电脑配额
  assert.ok(
    /appConfig\.accounts\.filter\(a => a\.ownerId === currentOwnerId && a\.platform === 'cloudphone'\)\.length[\s\S]{0,220}currentUser\.maxCloudphoneQuota/.test(serverJs),
    '云手机新增必须按独立配额 maxCloudphoneQuota 校验'
  );
  // 【2026-10-22 修订】云手机配额对超级管理员同样生效（配额 0 时必须拦住，包括 admin 自己）
  const cpAddStart = serverJs.indexOf("pathname === '/api/accounts/cloudphone/add'");
  const cpAddEnd = serverJs.indexOf('const newAccount = {', cpAddStart);
  const cpAddQuota = cpAddStart >= 0 && cpAddEnd > cpAddStart ? serverJs.slice(cpAddStart, cpAddEnd) : '';
  assert.ok(cpAddQuota, '必须能定位云手机新增配额校验代码');
  assert.ok(!/currentUser\.role !== 'admin'/.test(cpAddQuota), '云手机新增配额不得再对超级管理员豁免');
  assert.ok(/if \(currentUser\) \{/.test(cpAddQuota), '云手机新增配额必须对所有已登录用户校验');
  // 2026-10-27：云电脑配额同时排除云手机与咪咕账号。
  const desktopQuotaChecks = serverJs.match(/appConfig\.accounts\.filter\(a => a\.ownerId === currentOwnerId && a\.platform !== 'cloudphone' && a\.platform !== 'migu'\)\.length/g) || [];
  assert.ok(
    desktopQuotaChecks.length >= 4,
    `移动爱家/移动公众/天翼云等新增入口的云电脑配额必须排除云手机与咪咕（实际 ${desktopQuotaChecks.length} 处）`
  );
  assert.ok(
    /pathname\.endsWith\('\/cloudphone-quota'\)/.test(serverJs) &&
      /authManager\.updateUserCloudphoneQuota\(userId, body\.maxCloudphoneQuota\)/.test(serverJs),
    '必须有独立的管理员云手机配额更新端点'
  );
  // 导入也必须分别校验两项配额
  assert.ok(
    /ownedCloudphones \+ importedCloudphones > cloudphoneQuota/.test(serverJs),
    '导入配置必须单独校验云手机配额'
  );
  assert.ok(
    /currentUser\.role !== 'admin' && ownedDesktops \+ importedDesktops > desktopQuota/.test(serverJs),
    '导入时云手机配额不得对超级管理员豁免；管理员豁免只能作用于云电脑配额'
  );

  // ② AuthManager：用户列表与更新方法
  assert.ok(/maxCloudphoneQuota: u\.maxCloudphoneQuota \|\| 0/.test(authJs), '用户列表必须返回云手机配额');
  assert.ok(/cloudphoneCount/.test(authJs), '用户列表必须返回云手机已添加数量');
  assert.ok(/updateUserCloudphoneQuota\(userId, maxCloudphoneQuota\)/.test(authJs), '必须有独立的云手机配额更新方法');

  // ③ 管理端 UI：双配额列 + 保存函数
  assert.ok(!/id="set-default-cloudphone-quota"/.test(html), '设置页不应再提供默认云手机配额（注册固定 0）');
  assert.ok(/cloudphone-quota-input-\$\{u\.id\}/.test(appJs), '用户管理表必须提供云手机配额输入框');
  assert.ok(/async function saveUserCloudphoneQuota\(/.test(appJs), '用户管理表必须有保存云手机配额的方法');

  // 用户名搜索：输入框 + 前端过滤（不重复请求后端）
  assert.ok(/id="admin-users-search"/.test(html), '用户管理页必须提供用户名搜索框');
  assert.ok(/oninput="filterAdminUsers\(\)"/.test(html), '搜索框输入时必须触发过滤');
  assert.ok(
    /function adminUserMatchesKeyword\(user, keyword\)/.test(appJs) &&
      /\.toLowerCase\(\)\.includes\(keyword\)/.test(appJs),
    '用户名匹配必须不区分大小写并按包含关系过滤'
  );
  assert.ok(
    /adminUsersCache\.filter\(u =>\s*adminUserMatchesKeyword\(u, keyword\) && adminUserMatchesLevel\(u, levelFilter\)\s*\)/.test(appJs),
    '搜索与会员筛选必须基于已加载用户列表做前端过滤'
  );

  // 会员等级筛选：VIP / SVIP / 无会员
  assert.ok(
    /id="admin-users-level-filter"/.test(html) &&
      /<option value="vip">VIP<\/option>/.test(html) &&
      /<option value="svip">SVIP<\/option>/.test(html) &&
      /<option value="none">无会员<\/option>/.test(html),
    '用户管理页必须提供 VIP / SVIP / 无会员 三档筛选下拉'
  );
  assert.ok(
    /onchange="filterAdminUsers\(\)"/.test(html),
    '切换会员筛选时必须触发过滤'
  );
  assert.ok(
    /function adminUserMatchesLevel\(user, level\)/.test(appJs) &&
      /m\.effectiveLevel \|\|/.test(appJs),
    '会员筛选必须按当前生效等级（effectiveLevel）匹配，过期归入无会员'
  );

  // ④ 云手机卡片：账号级保活 / 自动化任务开关必须删除
  const cpStart = appJs.indexOf("if (acc.platform === 'cloudphone') {");
  const cpEnd = appJs.indexOf('if (isEcloud) {', cpStart);
  assert.ok(cpStart >= 0 && cpEnd > cpStart, '必须能定位云手机卡片渲染分支');
  const cpCard = appJs.slice(cpStart, cpEnd);
  assert.ok(!/onchange="toggleFeature\(/.test(cpCard), '云手机卡片不得再渲染账号级保活/自动化任务开关');
  assert.ok(!/账号级保活/.test(cpCard), '云手机卡片不得再显示「账号级保活」文字');
  assert.ok(!/自动化任务/.test(cpCard), '云手机卡片不得再显示「自动化任务」文字');
});

// ============================================================================
// 组 36 · hourly 每小时重进是显式 opt-in（2026-10-29 用户要求）
// ----------------------------------------------------------------------------
// 用户要求：移动云手机 24 小时未拉起会被平台关机；需要每台云手机按自己的
// 上次重进时间独立计时、每小时后台重进一次，查看画面时才临时调取。
// 契约：只有显式 CLOUDPHONE_LIFECYCLE_MODE=hourly 才启用；旧部署残留的
//       probe 值必须继续归一为 continuous，避免意外激活。
// ============================================================================
test('静态：hourly 每小时重进是显式 opt-in，旧 probe 配置不得意外激活', () => {
  const serverJs = stripLineComments(read('server.js'));
  const schedulerJs = stripLineComments(read('app/tasks/scheduler.js'));
  const compose = read('docker-compose.yml');

  assert.ok(
    /process\.env\.CLOUDPHONE_LIFECYCLE_MODE/.test(serverJs),
    '服务端必须读取显式生命周期配置'
  );
  assert.ok(
    /CLOUDPHONE_HOURLY_MODE = CLOUDPHONE_LIFECYCLE_MODE === 'hourly'/.test(serverJs),
    '只有显式 hourly 才能启用定时重进'
  );
  assert.ok(
    /function isCloudphoneProbeAccount\(account\) \{[\s\S]{0,400}account\.nativeKeepAlive === true\) return true;[\s\S]{0,200}if \(!CLOUDPHONE_HOURLY_MODE\) return false;/.test(serverJs),
    '只有显式 hourly 或账号级 nativeKeepAlive 才启用协调器调度'
  );
  assert.ok(
    /process\.env\.CLOUDPHONE_PROBE_ACCOUNT_IDS/.test(serverJs),
    '服务端必须支持灰度白名单'
  );
  assert.ok(
    /requestedLifecycle === 'hourly' \? 'hourly' : 'continuous'/.test(schedulerJs),
    'TaskScheduler 必须把旧 probe 值归一为 continuous，只放行 hourly'
  );
  assert.ok(/CLOUDPHONE_LIFECYCLE_MODE=hourly/.test(compose), '灰度期部署必须显式启用 hourly');
  const probeLine = (compose.split('\n').find(l => /^\s*-\s*CLOUDPHONE_PROBE_ACCOUNT_IDS=/.test(l)) || '').trim();
  const probeIds = (probeLine.split('=')[1] || '').split(',').filter(Boolean);
  assert.ok(probeIds.length > 0 && probeIds.every(id => /^cp_[a-z0-9]+$/.test(id)),
    '灰度白名单必须为显式账号 ID 列表（其余账号保持 continuous）');
  assert.ok(probeIds.length <= 3, '白名单只允许浏览器型账号（当前 3 个），不得把原生账号也纳入');
});

// ============================================================================
// 组 37 · 超级管理员完整数据备份/还原（2026-10-22 用户要求）
// ----------------------------------------------------------------------------
// 用户要求：在“配置导出与备份还原”页，超级管理员可导出 data 下所有天翼云账号、
// 分辨率、自动兑换与系统设置的完整 JSON；并可恢复所有数据文件；日志不参与。
// 契约：备份包含 users/settings/accounts/devices 的完整字段；恢复保留 ownerId；
//       导出/恢复均不触碰 logs；登录会话不参与备份。
// ============================================================================
test('静态：超级管理员完整数据备份/还原（完整字段、保留归属、不含日志）', () => {
  const serverJs = stripLineComments(read('server.js'));
  const appJs = read('app/static/app.js');
  const html = read('app/static/index.html');

  assert.ok(/pathname === '\/api\/admin\/backup\/export'/.test(serverJs), '必须有完整备份导出接口');
  assert.ok(/pathname === '\/api\/admin\/backup\/restore'/.test(serverJs), '必须有完整备份恢复接口');
  assert.ok(/FULL_BACKUP_FORMAT = 'ctyun-dashboard-full-backup'/.test(serverJs), '完整备份必须有独立格式标识');
  assert.ok(
    /pathname === '\/api\/admin\/backup\/export'[\s\S]{0,500}session\.role !== 'admin'/.test(serverJs) &&
      /pathname === '\/api\/admin\/backup\/restore'[\s\S]{0,500}session\.role !== 'admin'/.test(serverJs),
    '完整备份导出/恢复都必须仅限超级管理员'
  );

  const exportStart = serverJs.indexOf("pathname === '/api/admin/backup/export'");
  const restoreStart = serverJs.indexOf("pathname === '/api/admin/backup/restore'", exportStart);
  const exportEnd = restoreStart;
  const restoreEnd = serverJs.indexOf("pathname === '/api/config/export'", restoreStart);
  assert.ok(exportStart >= 0 && restoreStart > exportStart && restoreEnd > restoreStart, '必须能定位完整备份两个路由');
  const exportBlock = serverJs.slice(exportStart, exportEnd);
  const restoreBlock = serverJs.slice(restoreStart, restoreEnd);

  // 导出：完整对象直接落盘，不做标准化裁剪；显式排除日志与会话
  assert.ok(/settings: appConfig\.settings \|\| \{\}/.test(exportBlock), '备份必须包含系统设置');
  assert.ok(/users: appConfig\.users \|\| \[\]/.test(exportBlock), '备份必须包含全部用户');
  assert.ok(/accounts: appConfig\.accounts \|\| \[\]/.test(exportBlock), '备份必须包含全部账号的完整字段（含分辨率/自动兑换）');
  assert.ok(/devices: collectDeviceFilesForBackup\(\)/.test(exportBlock), '备份必须包含设备数据文件');
  assert.ok(/excluded: \['logs', 'auth_sessions'\]/.test(exportBlock), '必须显式声明日志与登录会话不参与备份');
  assert.ok(!/LOG_DIR/.test(exportBlock), '完整备份不得读取日志目录');

  // 恢复：覆盖用户/账号/设置/设备，保留 ownerId，绝不写日志
  assert.ok(/appConfig\.users = backupUsers/.test(restoreBlock), '恢复必须覆盖用户列表');
  assert.ok(/appConfig\.accounts = backupAccounts/.test(restoreBlock), '恢复必须覆盖账号列表');
  assert.ok(/appConfig\.settings = \{ \.\.\.getDefaultConfig\(\)\.settings, \.\.\.body\.settings \}/.test(restoreBlock), '恢复必须覆盖系统设置');
  assert.ok(/account\.ownerId = session\.userId/.test(restoreBlock), '缺失归属的账号必须回落到当前管理员，保留原有 ownerId');
  assert.ok(/restoreDeviceFilesFromBackup\(body\.devices\)/.test(restoreBlock), '恢复必须还原设备数据文件');
  assert.ok(/saveConfig\(appConfig\)/.test(restoreBlock) && /initAllKeepAlive\(\)/.test(restoreBlock), '恢复后必须落盘并重启保活');
  assert.ok(!/LOG_DIR/.test(restoreBlock), '完整恢复不得触碰日志目录');

  // 前端：只保留超级管理员完整备份区块；旧的标准导出/导入入口必须删除
  assert.ok(!/导出配置备份 \(JSON\)/.test(html), '旧「导出配置备份 (JSON)」区块必须删除');
  assert.ok(!/导入还原配置 \(JSON\)/.test(html), '旧「导入还原配置 (JSON)」区块必须删除');
  assert.ok(!/exportConfigJson|handleFileSelected|import-file-input|import-mode-select/.test(appJs + html), '旧标准导入/导出前端入口与函数必须删除');
  assert.ok(/id="admin-full-backup-section"/.test(html), '备份弹窗必须有超级管理员完整备份区块');
  assert.ok(/id="full-backup-file-input"/.test(html), '必须有完整备份文件选择入口');
  assert.ok(/async function exportFullBackup\(/.test(appJs), '前端必须有完整备份导出函数');
  assert.ok(/function handleFullBackupSelected\(/.test(appJs), '前端必须有完整备份恢复函数');
  assert.ok(/json\.format !== "ctyun-dashboard-full-backup"/.test(appJs), '恢复前必须校验完整备份格式标识');
});

// ============================================================================
// 组 38 · AI 对话连接超时回退（2026-10-23 天翼云电脑公版网络异常）
// ----------------------------------------------------------------------------
// 现象：gwyilian.ctyun.cn:443 在 Cloud PC 上 10s ConnectTimeout，报 fetch failed。
// 根因候选：IPv6 有解析但无路由；undici 默认 10s 连接超时。
// 契约：进程优先 IPv4；连接层失败时按 IPv4→IPv6 直连回退，且必须保留 SNI/证书校验。
// ============================================================================
test('行为：AI 对话连接失败判定与 IPv4 优先排序', () => {
  const { isConnectLevelFailure, orderAddressesForFallback } = require(path.join(ROOT, 'app/tasks/native_tasks.js'));

  assert.strictEqual(isConnectLevelFailure('[0] TypeError → [1] ConnectTimeoutError code=UND_ERR_CONNECT_TIMEOUT'), true);
  assert.strictEqual(isConnectLevelFailure('code=ETIMEDOUT syscall=connect'), true);
  assert.strictEqual(isConnectLevelFailure('code=ENETUNREACH'), true);
  assert.strictEqual(isConnectLevelFailure('CERT_HAS_EXPIRED'), false, 'TLS 证书错误不得触发直连回退');
  assert.strictEqual(isConnectLevelFailure('HTTP 500'), false, '业务 HTTP 错误不得触发直连回退');

  const ordered = orderAddressesForFallback([
    { address: '240e:981:93ec:8701::1', family: 6 },
    { address: '121.229.168.226', family: 4 }
  ]);
  assert.deepStrictEqual(ordered.map(a => a.family), [4, 6], '回退必须 IPv4 优先');
  assert.deepStrictEqual(orderAddressesForFallback(null), []);
});

test('静态：AI 对话 netFetch 连接超时 → IPv4 直连回退（保留 SNI 与证书校验）', () => {
  const nativeJs = stripLineComments(read('app/tasks/native_tasks.js'));
  assert.ok(/dns\.setDefaultResultOrder\('ipv4first'\)/.test(nativeJs), '必须进程级优先 IPv4，避免 IPv6 无路由拖到 10s 超时');
  assert.ok(/isConnectLevelFailure\(detail\)/.test(nativeJs), '连接层失败必须触发回退');
  assert.ok(/httpsFetchCompat\(/.test(nativeJs), '必须提供指定 IP 的 HTTPS 直连回退');
  assert.ok(/servername: target\.hostname/.test(nativeJs), '直连回退必须保留 SNI，否则 WAF/证书校验会失败');
  assert.ok(/rejectUnauthorized: true/.test(nativeJs), '直连回退绝不能关闭证书校验');
  assert.ok(/onLog\(src, `\[网络诊断\] 直连尝试 /.test(nativeJs), '回退必须逐地址记录诊断日志');
});

// ============================================================================
// 组 39 · 云手机画面“连接异常”诊断与浏览器内自愈（2026-10-24 修订）
// ----------------------------------------------------------------------------
// 现象：进入云手机画面提示“连接异常，请检查网络后重试”，sidecar 长期
//       frames=[chrome-error://..., cloud.139.com]、sockets=[]。
// 契约：记录失败请求 origin（不含查询串）；现场截图；连续 3 分钟 chrome-error
//       且无平台 WS 时，先关闭平台提示框，再重新进入云手机；不得退出侧车
//       重建浏览器（用户会看到画面被“重启”）。
// ============================================================================
test('静态：云手机画面连接异常诊断与浏览器内自愈', () => {
  const py = read('app/cloudphone/web_keepalive.py');
  assert.ok(/page\.on\("requestfailed", on_request_failed\)/.test(py), '必须监听失败请求，定位具体子域名');
  assert.ok(/emit_event\("request_failed", url=key\[0\], failure=key\[1\]\)/.test(py), '失败请求必须写入诊断事件（仅 origin）');
  assert.ok(/cloudphone-page-diag\.png/.test(py), 'page_diag 必须留现场截图');
  assert.ok(/chrome-error:\/\//.test(py), '必须识别 chrome-error 卡死帧');
  assert.ok(!/sys\.exit\(7\)/.test(py), '连接异常不得退出侧车/重建浏览器');
  assert.ok(
    /diag_stuck_count >= 3[\s\S]{0,1800}?try_dismiss_connection_error\(page\)[\s\S]{0,1800}?await reenter_phone_page\(page, session_url\)/.test(py),
    '连续 3 分钟 chrome-error 必须先关闭提示框，再重新进入云手机'
  );
  assert.ok(
    /CONNECTION_ERROR_CLOSE_SELECTORS[\s\S]{0,600}?van-icon-cross[\s\S]{0,400}?\[class\*=close\]/.test(py),
    '必须能识别平台“温馨提示”右上角的 X（含 van-icon-cross / close class）'
  );
  assert.ok(/button:has-text\('重试'\)/.test(py), '必须支持“重试”兜底');
  assert.ok(
    !/button:has-text\('联系客服'\)/.test(py) && !/:text-is\('联系客服'\)/.test(py),
    '绝不能自动点击“联系客服”'
  );
  assert.ok(
    /bounding_box\(\)[\s\S]{0,600}?:corner/.test(py),
    '自定义 X 没有可识别 class/text 时必须按弹窗右上角位置兜底点击'
  );
  assert.ok(
    /async def reenter_phone_page\(page, session_url\)/.test(py) && /page\.reload\(/.test(py),
    '同一 SPA 路由重进必须 reload，否则 page.goto 只是同文档导航，提示框不会消失'
  );
  assert.ok(!/重启浏览器侧车/.test(py), '连接异常恢复不得再使用“重启浏览器侧车”文案');
  assert.ok(/if socket_connected:\s*\n\s*diag_stuck_count = 0/.test(py), 'WS 恢复健康后必须清零卡死计数');
});

test('静态：H5 巡检进入实例必须自动点重试/重进，失败 60 秒后再试', () => {
  const py = read('app/cloudphone/web_keepalive.py');
  assert.ok(
    /PROBE_RETRY_AFTER_MS/.test(py) && /retryAfterMs=\(0 if ok else PROBE_RETRY_AFTER_MS\)/.test(py),
    '巡检失败必须回报 retryAfterMs，Node 才能按 60 秒快速重试'
  );
  assert.ok(
    /phase == "wait"[\s\S]{0,1600}?try_dismiss_connection_error\(page, prefer_retry=True\)/.test(py),
    '等待进入云机时必须自动点掉「连接异常/温馨提示」并优先点「重试」'
  );
  assert.ok(
    /phase == "wait"[\s\S]{0,2200}?try_click_reentry\(page\)/.test(py),
    '弹窗关闭后仍进不去时必须自动点 H5 自带的「重连/进入云机」入口'
  );
  assert.ok(/phase="dismiss_dialog"/.test(py) && /phase="click_reentry"/.test(py),
    '自动点击动作必须写入巡检进度事件，便于日志追查'
  );
  assert.ok(/phase="verify_retry"/.test(py), '画面校验阶段被异常弹窗挡住时也必须自动点重试');
});

test('静态：H5 进入云机内部后保持 10 秒再关闭，进入下一轮', () => {
  const py = read('app/cloudphone/web_keepalive.py');
  assert.ok(
    /PROBE_DWELL_SEC = max\(5, int\(os\.environ\.get\("CLOUDPHONE_PROBE_DWELL_SEC", "10"\)/.test(py),
    '必须提供 10 秒保持窗口，并可用 CLOUDPHONE_PROBE_DWELL_SEC 覆盖'
  );
  assert.ok(
    /screen_ok[\s\S]{0,4000}?probe_state\["phase"\] = "dwell"/.test(py)
      && /phase="dwell"/.test(py),
    '画面校验通过后必须先进入 dwell 阶段，不能立刻结束巡检'
  );
  assert.ok(
    /phase == "dwell"[\s\S]{0,2200}?page\.goto\("about:blank"[\s\S]{0,1200}?finish_probe\(\s*True/.test(py),
    '保持满 10 秒后必须关闭本次 H5 页面，再上报成功进入下一台/下一轮'
  );
  assert.ok(/dwellSeconds=PROBE_DWELL_SEC/.test(py), 'dwell 进度必须带保持秒数，便于日志核对');
});

// ============================================================================
// 组 40 · 咪咕 union-access 原生协议（2026-10-26 实测）
// ----------------------------------------------------------------------------
// 契约：帧格式 [0x0D][uint32 LE 命令码][protobuf]；命令 5 心跳的字段顺序必须与
//       实测逐字节一致；命令 6 必须解析出 5000ms；join 必须解析出 token/gid/
//       指纹/启动参数。任何“猜 saasSocket/235”的回退都在这里被拦住。
// ============================================================================
group('组 40 · 咪咕 union-access 原生协议（2026-10-26 实测）');

test('migu：心跳帧与实测字节结构一致', () => {
  const token = '2-100000000-2000_abcdefghij';
  const frame = miguProtocol.buildHeartbeat(token, 'AbC123');
  assert.strictEqual(miguProtocol.frameCommand(frame), miguConstants.CMD.HEARTBEAT_REQ);
  assert.strictEqual(frame.readUInt32LE(1), 5);
  // 5 字节帧头 + 5 字节固定头 + field3/field1 长度（本 token 长度对应 0x27）
  assert.strictEqual(frame.slice(0, 12).toString('hex'), '0d0500000015060000001a27');
  const parsed = miguProtocol.parseFrame(frame);
  const f2 = miguProtocol.findField(parsed.fields, 2);
  assert.strictEqual(f2.wire, 5);
  assert.strictEqual(f2.value, 6);
  const f3 = miguProtocol.decodeFields(miguProtocol.findFieldBytes(parsed.fields, 3));
  const f1 = miguProtocol.decodeFields(miguProtocol.findFieldBytes(f3, 1));
  assert.strictEqual(miguProtocol.findFieldBytes(f1, 2).toString('utf8'), token);
  assert.strictEqual(miguProtocol.findFieldBytes(f1, 3).toString('utf8'), 'AbC123');
});

test('migu：心跳响应解析出 5000ms 与 ok', () => {
  const token = '2-100000000-2000_abcdefghij';
  const nonce = 'k3zFCk';
  const inner = Buffer.concat([
    miguProtocol.encodeVarintField(1, 1792991907),
    miguProtocol.encodeBytesField(2, Buffer.from(token)),
    miguProtocol.encodeBytesField(3, Buffer.from(nonce))
  ]);
  const status = miguProtocol.encodeBytesField(2, Buffer.from('ok'));
  const f3 = Buffer.concat([
    miguProtocol.encodeBytesField(1, inner),
    miguProtocol.encodeBytesField(2, status),
    miguProtocol.encodeVarintField(3, 5000)
  ]);
  const payload = Buffer.concat([
    miguProtocol.encodeFixed32Field(2, 6),
    miguProtocol.encodeBytesField(3, f3)
  ]);
  const frame = miguProtocol.buildFrame(miguConstants.CMD.HEARTBEAT_RESP, payload);
  const parsed = miguProtocol.parseHeartbeatResponse(frame);
  assert.strictEqual(parsed.ok, 'ok');
  assert.strictEqual(parsed.intervalMs, 5000);
  assert.strictEqual(parsed.token, token);
  assert.strictEqual(parsed.nonce, nonce);
});

test('migu：join 帧解析出 token/gid/指纹/启动参数', () => {
  const token = '2-123-2000_abcdefghij';
  const nonce = 'JntJvc';
  const fingerprint = Buffer.from(JSON.stringify({ uid: 'u', gameId: '7000000000', network: 3 }), 'utf8')
    .toString('base64');
  const launch = Buffer.from(JSON.stringify({ gid: 3783, clientType: 'web-pc' }), 'utf8');
  const f1 = miguProtocol.encodeBytesField(1, Buffer.concat([
    miguProtocol.encodeBytesField(2, Buffer.from(token)),
    miguProtocol.encodeBytesField(3, Buffer.from(nonce))
  ]));
  const f3 = Buffer.concat([
    f1,
    miguProtocol.encodeVarintField(2, 3783),
    miguProtocol.encodeVarintField(3, 1),
    miguProtocol.encodeVarintField(4, 0),
    miguProtocol.encodeBytesField(5, Buffer.from(fingerprint)),
    miguProtocol.encodeBytesField(7, Buffer.from('UA')),
    miguProtocol.encodeBytesField(8, launch),
    miguProtocol.encodeVarintField(10, 65535)
  ]);
  const frame = miguProtocol.buildFrame(miguConstants.CMD.JOIN_REQ, Buffer.concat([
    miguProtocol.encodeFixed32Field(2, 6),
    miguProtocol.encodeBytesField(3, f3)
  ]));
  const parsed = miguProtocol.parseJoinFrame(frame);
  assert.strictEqual(parsed.token, token);
  assert.strictEqual(parsed.nonce, nonce);
  assert.strictEqual(parsed.gid, 3783);
  assert.strictEqual(parsed.fingerprint.gameId, '7000000000');
  assert.strictEqual(parsed.launchParams.gid, 3783);
  assert.strictEqual(parsed.userAgent, 'UA');
});

test('migu：command 37 续期帧与 command 38 TTL 解析', () => {
  const frame = miguProtocol.buildRenew('AbC123');
  assert.strictEqual(frame.length, 24, '续期帧长度必须与实测一致');
  assert.strictEqual(frame.readUInt32LE(1), miguConstants.CMD.RENEW_REQ);
  const inner = Buffer.concat([
    miguProtocol.encodeVarintField(1, 1792991289),
    miguProtocol.encodeBytesField(3, Buffer.from('AbC123'))
  ]);
  const status = Buffer.concat([
    miguProtocol.encodeBytesField(2, Buffer.from('ok')),
    miguProtocol.encodeVarintField(3, 4300000)
  ]);
  const f3 = Buffer.concat([
    miguProtocol.encodeBytesField(1, inner),
    miguProtocol.encodeBytesField(2, status)
  ]);
  const response = miguProtocol.buildFrame(
    miguConstants.CMD.RENEW_RESP,
    Buffer.concat([miguProtocol.encodeFixed32Field(2, 6), miguProtocol.encodeBytesField(3, f3)])
  );
  const parsed = miguProtocol.parseRenewResponse(response);
  assert.strictEqual(parsed.ok, 'ok');
  assert.strictEqual(parsed.nonce, 'AbC123');
  assert.strictEqual(parsed.ttlHintMs, 4300000);
});

test('migu：token 解析与脱敏', () => {
  assert.deepStrictEqual(
    miguProtocol.tokenInfo('2-100000000-2000_demoflow01'),
    { userId: '100000000', flowId: '2000_demoflow01' }
  );
  const redacted = miguProtocol.redactToken('2-100000000-2000_demoflow01');
  assert.ok(!redacted.includes('demoflow'), '脱敏不能保留 flowId 主体');
});

test('静态：server.js 已接入咪咕平台且会话加密落盘', () => {
  assert.ok(/platform === 'migu'/.test(server), 'getClient/序列化必须识别 migu');
  assert.ok(/new MiguClient\(/.test(server), '必须实例化 MiguClient');
  assert.ok(/if \(a\.miguSession\)[\s\S]{0,120}encryptPassword/.test(server), 'miguSession 必须加密落盘');
  assert.ok(/appendLog\('MIGU'/.test(server), '日志 source 统一为 MIGU');
});

test('静态：咪咕不得回退到未实测的 saasSocket/235', () => {
  const client = read('app/migu/migu_client.js');
  const protocolSource = read('app/migu/migu_protocol.js');
  const combined = `${client}\n${protocolSource}`;
  assert.ok(!/saasSocket/i.test(combined), '不得使用未实测的 saasSocket');
  assert.ok(!/updateStandbyDuration/i.test(combined), '不得使用未实测的 235 续时');
  assert.ok(/mg-union-access/.test(read('app/migu/migu_constants.js')), '必须指向实测的 union-access 主机');
});

test('静态：咪咕 4000 / game over 必须按终态处理，不得重试旧 token', () => {
  const client = read('app/migu/migu_client.js');
  assert.ok(/code === 4000 \|\| \/game\\s\*over\/i\.test\(reasonText\)/.test(client), '必须识别 4000 / game over');
  assert.ok(
    /_handleSessionExpired\(reason\)[\s\S]{0,700}?this\.session = null;[\s\S]{0,250}?delete this\.account\.miguSession/.test(client),
    '非画面场景的终态必须清空会话，避免拿旧 token 反复重连'
  );
  assert.ok(
    /if \(this\.viewerActive\)[\s\S]{0,600}?画面在线/.test(client),
    '画面浏览器仍在线时不得清空会话'
  );
  const expiredBody = client.slice(
    client.indexOf('_handleSessionExpired(reason)'),
    client.indexOf('_onSocketClosed(')
  );
  assert.ok(!/_bootstrap\(/.test(expiredBody), '会话终态不得自动重新启动浏览器/新会话');
});

test('静态：咪咕侧车必须先保存 storage_state 再发 launch_ready', () => {
  const py = read('app/migu/migu_launch.py');
  const saveAt = py.indexOf('context.storage_state(path=args.save_storage_state)');
  const readyAt = py.indexOf('"event": "launch_ready"');
  assert.ok(saveAt > 0, '必须保存 Playwright storage_state');
  assert.ok(readyAt > 0, '必须发 launch_ready');
  assert.ok(saveAt < readyAt, '保存登录态必须早于 launch_ready，否则父进程收尾会删掉临时文件');
});

test('静态：咪咕查看画面必须直接导航到云电脑页面', () => {
  const constants = read('app/migu/migu_constants.js');
  const py = read('app/migu/migu_launch.py');
  const client = read('app/migu/migu_client.js');
  assert.ok(/gameplay\\\/700000000|gameplay\/700000000/.test(constants), '缺少实测云电脑页面地址');
  assert.ok(/--cloud-url/.test(py), 'Python 侧车必须接受 --cloud-url');
  assert.ok(/page\.goto\(args\.cloud_url/.test(py), '登录后必须直接 goto 云电脑页面');
  assert.ok(/cloudUrl: this\.config\.cloudUrl/.test(client), '客户端必须把 cloudUrl 传给侧车');
});

test('静态：咪咕添加弹窗与天翼云同款扫码/密码页签', () => {
  const html = read('app/static/index.html');
  const js = read('app/static/app.js');
  assert.ok(/id="migu-add-tab-qr"/.test(html) && /id="migu-add-tab-pwd"/.test(html), '缺少咪咕登录方式页签');
  assert.ok(/id="migu-add-qr-img"/.test(html) && /id="migu-add-qr-status"/.test(html), '缺少二维码区域');
  assert.ok(/id="migu-password"/.test(html) && /id="migu-add-captcha"/.test(html), '缺少密码/验证码字段');
  assert.ok(/function switchMiguAddLoginTab\(/.test(js) && /function startMiguAddQr\(/.test(js), '缺少添加弹窗扫码逻辑');
  assert.ok(/function submitMiguAddPassword\(/.test(js), '缺少添加弹窗密码登录逻辑');
});

test('静态：咪咕面板内 Passport 登录接线完整', () => {
  const html = read('app/static/index.html');
  const js = read('app/static/app.js');
  const py = read('app/migu/migu_login.py');
  const login = read('app/migu/migu_login.js');
  assert.ok(/id="migu-login-modal"/.test(html), '缺少登录弹窗');
  assert.ok(/function openMiguLogin\(/.test(js) && /function submitMiguPasswordLogin\(/.test(js), '缺少扫码/密码前端逻辑');
  assert.ok(/migu[\\\/]+login[\\\/]+qr/.test(server) && /migu[\\\/]+login[\\\/]+password/.test(server), '缺少登录接口');
  assert.ok(/qrcLogin\?sourceid=206071/.test(py), 'Python 必须保留实测二维码接口');
  // 2026-10-27：改为在 passport 登录页内使用官方微信组件（WxLogin）。
  // 独立标签页打开 qrconnect 时，扫码确认只会停在 wechatWebLogin 空白页，
  // passport 主页面收不到登录完成，面板会一直等待。
  assert.ok(/wechat_qr/.test(py) && /J_WeixinLogin/.test(py), '必须走 passport 页内微信组件扫码');
  assert.ok(/J_mobileReadPrivacy/.test(py), '微信/短信按钮点击前必须重新置位协议标记');
  assert.ok(/startWechatQr\(/.test(login), 'Node 必须提供微信二维码命令');
  assert.ok(/微信扫码登录/.test(html), '前端必须显示微信扫码登录');
  assert.ok(/#J_AccountPsd/.test(py) && /#J_PasswordPsd/.test(py), 'Python 必须填写 passport 密码表单');
  assert.ok(/class MiguLoginSession/.test(login), '缺少 Node 登录会话');
  assert.ok(/PASSPORT_LOGIN_SOURCE_ID/.test(read('app/migu/migu_constants.js')), '缺少 passport sourceid 常量');
});

test('静态：微信 SDK 偶发失败必须自动重载重试，且浮层不得挡住其它登录方式', () => {
  const loginPy = read('app/migu/migu_login.py');
  // 【2026-10-27 线上故障】容器内 res.wx.qq.com 的 wxLogin.js 约 20% 概率超时，
  // window.WxLogin 未定义 → 微信浮层空白，并拦截密码/短信页签点击。
  // 实测 --disable-ipv6 在 headed 模式下反而必现超时，不得使用。
  assert.ok(!/--disable-ipv6/.test(loginPy), '不得使用 --disable-ipv6（headed 模式下会必现 wxLogin.js 超时）');
  assert.ok(
    /typeof window\.WxLogin === 'function'/.test(loginPy),
    '必须先探测微信 SDK 是否就绪，再决定点击/重载'
  );
  assert.ok(
    /typeof window\.WxLogin === 'function'[\s\S]{0,900}?page\.reload\(/.test(loginPy),
    'SDK 未就绪时必须重载登录页再试，不能只重复点击空白浮层'
  );
  const overlayCalls = loginPy.match(/close_wechat_overlay\(page\)/g) || [];
  assert.ok(
    overlayCalls.length >= 3,
    `密码登录、短信发码、短信登录前必须收起微信浮层（实际 ${overlayCalls.length} 处）`
  );
  assert.ok(
    /page\.fill\("#J_AccountPsd"[\s\S]{0,700}?unlock_privacy\(page\)[\s\S]{0,250}?login-submit/.test(loginPy),
    '密码提交前必须重新置位协议标记（切换页签会把它重置为 0）'
  );
  assert.ok(
    /if frame is None:[\s\S]{0,200}?close_wechat_overlay\(page\)/.test(loginPy),
    '微信二维码加载失败时也必须收起浮层，避免挡住其它登录方式'
  );
});

test('静态：咪咕短信验证码登录接线完整', () => {
  const html = read('app/static/index.html');
  const js = read('app/static/app.js');
  const py = read('app/migu/migu_login.py');
  const login = read('app/migu/migu_login.js');
  assert.ok(/id="migu-login-tab-sms"/.test(html) && /id="migu-login-panel-sms"/.test(html), '缺少短信登录页签/面板');
  assert.ok(/id="migu-add-panel-sms"/.test(html), '添加账号也必须支持短信登录');
  assert.ok(/function sendMiguSmsCode\(/.test(js) && /function submitMiguSmsLogin\(/.test(js), '缺少短信发送/登录前端逻辑');
  assert.ok(/function requestMiguAddSmsCode\(/.test(js) && /function submitMiguAddSmsLogin\(/.test(js), '缺少添加账号的短信逻辑');
  assert.ok(/migu[\\\/]+login[\\\/]+sms[\\\/]+send/.test(server) && /migu[\\\/]+login[\\\/]+sms\b/.test(server), '缺少短信登录接口');
  assert.ok(/action == "sms_send"/.test(py) && /action == "sms_login"/.test(py), 'Python 必须支持短信发送/登录命令');
  assert.ok(/#J_PhoneOne/.test(py) && /#J_MsgCodeOne/.test(py) && /#J_GetMsgCodeOne/.test(py), 'Python 必须驱动 passport 短信表单');
  assert.ok(/sendSmsCode\(/.test(login) && /smsLogin\(/.test(login), 'Node 必须提供短信命令');
  assert.ok(/async sendSmsCode\(/.test(read('app/migu/migu_client.js')) && /async smsLogin\(/.test(read('app/migu/migu_client.js')), '客户端必须暴露短信登录方法');
});

test('静态：咪咕内置查看器（截图/输入）接线完整', () => {
  const html = read('app/static/index.html');
  const js = read('app/static/app.js');
  const py = read('app/migu/migu_launch.py');
  const viewer = read('app/migu/migu_viewer.js');
  assert.ok(/id="migu-viewer-modal"/.test(html), '缺少内置查看器弹窗');
  assert.ok(/function openMiguViewer\(/.test(js) && /function refreshMiguViewer\(/.test(js), '缺少查看器打开/刷新逻辑');
  assert.ok(/migu[\\\/]+screen/.test(server) && /migu[\\\/]+input/.test(server), '缺少截图/输入接口');
  assert.ok(/action == "screenshot"/.test(py), 'Python 侧车必须支持截图命令');
  assert.ok(/requestScreenshot\(/.test(viewer) && /sendClick\(/.test(viewer) && /sendText\(/.test(viewer), '侧车必须支持截图/点击/文本');
});

test('静态：咪咕查看画面只走 noVNC，不得再自动打开内置查看器', () => {
  const js = read('app/static/app.js');
  assert.ok(/查看画面（noVNC）/.test(js), '卡片必须提供 noVNC 查看入口');
  assert.ok(/miguVncUrl/.test(js) && /vnc\.html/.test(js), 'noVNC 链接必须来自账号独立 token');
  assert.ok(/function openMiguVnc\(/.test(js), '缺少按需启动 noVNC 的前端逻辑');
  assert.ok(/migu\\?\/vnc\\?\/open/.test(js), '前端必须调用按需启动 noVNC 接口');
  assert.ok(!/onMiguAddLoginSuccess[\s\S]{0,900}?openMiguViewer\(accId\);/.test(js), '添加账号登录成功后不得自动打开内置查看器');
  assert.ok(!/onMiguLoginSuccess[\s\S]{0,900}?openMiguViewer\(accId\);/.test(js), '重新登录成功后不得自动打开内置查看器');
  assert.ok(/onclick="openMiguVnc\('\$\{acc\.id\}'\)/.test(js), 'noVNC 按钮必须调用按需接口');
  assert.ok(!/启动画面（会重置桌面）/.test(js), '不得再提供会重置桌面的独立启动按钮');
});

test('静态：咪咕 noVNC 按需启动 x11vnc，且绝不新建会话', () => {
  const server = read('server.js');
  const vnc = read('app/vnc_manager.js');
  const client = read('app/migu/migu_client.js');
  assert.ok(/async ensureDisplay\(/.test(vnc), 'vnc_manager 必须支持只启动 Xvfb');
  assert.ok(/async ensure\(/.test(vnc) && /_ensureX11vnc/.test(vnc), 'vnc_manager 必须支持按需启动 x11vnc');
  assert.ok(/vncStarted/.test(vnc), '必须记录 x11vnc 是否已启动，避免重复拉起');
  assert.ok(/ensureDisplay\(this\.account\.id\)/.test(client), '有头浏览器只申请显示，不预启动 x11vnc');
  assert.ok(!/vncManager\.ensure\(this\.account\.id\)/.test(client), '客户端不得再无条件启动 x11vnc');
  const startAt = server.indexOf('// 咪咕云电脑 noVNC');
  const endAt = server.indexOf('client.startViewer()', startAt);
  assert.ok(startAt > 0 && endAt > startAt, '缺少咪咕 noVNC 路由');
  const block = server.slice(startAt, endAt);
  assert.ok(/vncManager\.ensure\(account\.id\)/.test(block), 'noVNC 路由必须按需启动显示');
  assert.ok(/buildAccountVncUrl\(account\)/.test(block), '必须返回账号独立 noVNC 链接');
  assert.ok(!/client\.startViewer\(/.test(block), 'noVNC 路由绝不能调用 startViewer');
});

test('静态：咪咕关闭画面必须保留原生链（viewer/stop 而非 session/stop）', () => {
  const js = read('app/static/app.js');
  const server = read('server.js');
  assert.ok(/function closeMiguViewerKeepNative\(/.test(js), '缺少关闭画面但保留原生链的前端逻辑');
  assert.ok(/关闭画面（保留原生链）/.test(js), '卡片缺少关闭画面按钮');
  assert.ok(/migu\/viewer\/stop/.test(js), '关闭画面必须调用 viewer/stop');
  const start = js.indexOf('async function closeMiguViewerKeepNative');
  const end = js.indexOf('// 【2026-10-30 用户要求】', start);
  const block = start > 0 && end > start ? js.slice(start, end) : '';
  assert.ok(block && !/migu\/session\/stop/.test(block), '关闭画面绝不能调用 session/stop');
  assert.ok(/原生链单独最多维持约 2 小时/.test(js), '关闭画面必须提示原生链约 2 小时上限');
  assert.ok(/flow inactive timeout 回收会话/.test(js), '必须说明超过 2 小时会被平台回收');
  assert.ok(!/当前只有原生链，平台约 2 小时后会回收/.test(js), '卡片不得再渲染原生链 2 小时提示');
  assert.ok(/migu[\\\/]+viewer[\\\/]+stop/.test(server), '服务端必须提供 viewer/stop');
  assert.ok(/client\.stopViewer\(\)/.test(server), 'viewer/stop 必须调用 stopViewer');
});

test('静态：咪咕 viewer 空闲切换必须默认关闭，避免自动重启', () => {
  const server = read('server.js');
  assert.ok(/MIGU_VIEWER_IDLE_SEC/.test(server), '必须提供空闲阈值');
  assert.ok(/function startViewerIdleMonitor\(/.test(server), '缺少 viewer 空闲监测');
  assert.ok(/if \(!Number\.isFinite\(idleSec\) \|\| idleSec <= 0\)/.test(server), 'MIGU_VIEWER_IDLE_SEC=0 必须禁用自动切换');
  assert.ok(/viewer 保持常开，避免重新进入导致桌面重启/.test(server), '默认关闭时必须说明原因');
  assert.ok(/\/proc\/net\/tcp/.test(server), '必须检测 x11vnc 连接');
  const refs = (server.match(/viewerLastAccess\.set\(/g) || []).length;
  assert.ok(refs >= 4, '截图/输入/启动/noVNC 路由都必须刷新观看活跃时间');
  const start = server.indexOf('function startViewerIdleMonitor');
  const end = server.indexOf('function startAccountAutomation', start);
  const block = start > 0 && end > start ? server.slice(start, end) : '';
  assert.ok(block && /client\.stopViewer\(\)/.test(block), '启用后空闲必须关闭 viewer');
  assert.ok(block && !/session\/stop/.test(block), '空闲切换绝不能结束会话');
  assert.ok(/startViewerIdleMonitor\(\);/.test(server), '启动时必须调用空闲监测入口');
});

test('静态：viewer 空闲计时不得在等待期间自我刷新', () => {
  const server = read('server.js');
  assert.ok(/if \(connections > 0\) \{[\s\S]{0,160}?viewerLastAccess\.set\(id, now\)/.test(server), '只有存在连接时才刷新活跃时间');
  assert.ok(/if \(\(now - last\) < idleMs\) continue;/.test(server), '未到阈值时只等待，不得刷新活跃时间');
  assert.ok(!/connections > 0 \|\| \(now - last\) < idleMs/.test(server), '不得把等待条件与活动条件合并后一起刷新');
});

test('静态：咪咕启动画面确认框必须提示会重启桌面', () => {
  const js = read('app/static/app.js');
  const html = read('app/static/index.html');
  assert.ok(/id="migu-start-confirm-modal"/.test(html), '缺少面板内启动确认弹窗');
  assert.ok(/openModal\('migu-start-confirm-modal'\)/.test(js), '启动前必须打开面板内确认弹窗');
  assert.ok(/ok\.onclick = \(\) =>/.test(js), '确认按钮必须触发启动');
  assert.ok(/启动画面会重新进入云电脑，导致桌面重启/.test(js), '必须明确警告会重启桌面');
  assert.ok(/只有保持 viewer 常开、用 noVNC 查看才不会重启/.test(js), '必须说明唯一不重启的方式');
  assert.ok(!/附着当前会话（flowId 不变）/.test(js), '不得再宣称 flowId 不变就不会重启');
});

test('静态：咪咕保活流默认降质到 640x360@12，且不改变会话', () => {
  const py = read('app/migu/migu_launch.py');
  assert.ok(/"MIGU_STREAM_WIDTH", 640/.test(py), '缺少默认宽度 640');
  assert.ok(/"MIGU_STREAM_HEIGHT", 360/.test(py), '缺少默认高度 360');
  assert.ok(/"MIGU_STREAM_FPS", 12/.test(py), '缺少默认帧率 12');
  assert.ok(/context\.route\("\*\*\/launch"/.test(py), '必须拦截页面自己的 /launch 请求');
  assert.ok(/desiredWidth/.test(py) && /desiredHeight/.test(py) && /maxFps/.test(py), '必须覆盖流编码参数');
  assert.ok(/route\.continue_\(post_data=/.test(py), '必须以修改后的请求体继续，而不是重新导航');
});

test('静态：咪咕实时画面接线完整', () => {
  const viewer = read('app/migu/migu_viewer.js');
  const client = read('app/migu/migu_client.js');
  const py = read('app/migu/migu_launch.py');
  const js = read('app/static/app.js');
  assert.ok(/class MiguViewer/.test(viewer), '缺少 MiguViewer');
  assert.ok(/async startViewer\(/.test(client) && /async stopViewer\(/.test(client), '缺少开始/关闭画面');
  assert.ok(/_attachNativeSession\(\)/.test(client), '常驻画面就绪后必须同时连接原生链');
  assert.ok(!/_pauseNativeForViewer/.test(client), '不得暂停原生链');
  assert.ok(!/viewerStarting \|\| this\.viewerActive/.test(client), '画面期间不得抑制原生链重连');
  assert.ok(/viewerLost = true/.test(client), '画面意外关闭必须标记 viewerLost');
  assert.ok(/stopSession\(/.test(client) && /migu[\\\/]+session[\\\/]+stop/.test(server), '必须支持显式结束会话');
  assert.ok(/--keep-open/.test(py) && /viewer_ready/.test(py), 'Python 侧车必须支持 keep-open');
  assert.ok(/migu[\\\/]+viewer[\\\/]+start/.test(server), '缺少画面接口');
  assert.ok(/function endMiguSession\(/.test(js), '缺少结束会话逻辑');
  assert.ok(/查看画面（noVNC）/.test(js), '卡片必须提供 noVNC 查看入口');
  assert.ok(/onclick="openMiguVnc\('\$\{acc\.id\}'\)/.test(js), 'noVNC 按钮必须调用按需接口');
  assert.ok(!/启动画面（会重置桌面）/.test(js), '不得再提供会重置桌面的独立启动按钮');
});

test('静态：咪咕前端 Tab/面板/卡片/重新登录接线完整', () => {
  const html = read('app/static/index.html');
  const js = read('app/static/app.js');
  assert.ok(/id="view-tab-migu"/.test(html), '缺少平台视图 Tab');
  assert.ok(/id="panel-add-migu"/.test(html), '缺少新增账号面板');
  assert.ok(/id="btn-save-account-migu"/.test(html), '缺少保存按钮');
  assert.ok(/function saveMiguAccount\(/.test(js), '缺少 saveMiguAccount');
  assert.ok(/function relaunchMiguAccount\(/.test(js), '缺少重新登录入口');
  assert.ok(/acc\.platform === 'migu'/.test(js), '卡片必须识别 migu 平台');
});

// ============================================================================
// 组 37 · 每账号独立 noVNC（2026-10-27 用户要求）
// ----------------------------------------------------------------------------
// 线上问题：容器里只有一块 Xvfb :99，所有账号的有头浏览器都画在同一屏幕，
// 不同账号打开同一个 6080 链接看到的是同一画面。
// 契约：
//   1) app/vnc_manager.js 按账号分配独立 display / x11vnc 端口；
//   2) websockify 用 TokenFile 插件按 token 路由，token = 账号 ID；
//   3) 咪咕登录/查看器、云手机交互登录都使用账号自己的 DISPLAY；
//   4) 面板 noVNC 链接必须带 token=账号ID。
// ============================================================================
group('组 37 · 每账号独立 noVNC（独立 display + token 路由）');

testAsync('行为：VNC 管理器为不同账号分配互不冲突的显示与 token', async () => {
  const { VncDisplayManager } = require(path.join(ROOT, 'app/vnc_manager.js'));
  const tokenFile = '/tmp/novnc-tokens-test';
  const store = new Map([[tokenFile, 'default: 127.0.0.1:5900\n']]);
  const fakeFs = {
    existsSync: (p) => (p.includes('/tmp/.X11-unix/') ? true : store.has(p)),
    readFileSync: (p) => {
      if (!store.has(p)) throw new Error('ENOENT');
      return store.get(p);
    },
    writeFileSync: (p, data) => { store.set(p, String(data)); },
    renameSync: (from, to) => {
      if (!store.has(from)) throw new Error('ENOENT');
      store.set(to, store.get(from));
      store.delete(from);
    },
    mkdirSync: () => {},
    unlinkSync: () => {}
  };
  const fakeChild = { exitCode: null, on: () => {} };
  const mgr = new VncDisplayManager({
    tokenFile,
    spawnImpl: () => fakeChild,
    fs: fakeFs,
    probePort: async () => true,
    log: () => {}
  });
  const a = await mgr.ensure('accA');
  const b = await mgr.ensure('accB');
  assert.strictEqual(a.display, ':100', '第一个账号必须分配 :100');
  assert.strictEqual(a.rfbPort, 5901, '第一个账号必须使用 5901');
  assert.strictEqual(b.display, ':101', '第二个账号必须分配 :101');
  assert.strictEqual(b.rfbPort, 5902, '第二个账号必须使用 5902');
  const again = await mgr.ensure('accA');
  assert.strictEqual(again.display, ':100', '同一账号必须复用同一显示');
  const tokens = store.get(tokenFile);
  assert.ok(/accA: 127\.0\.0\.1:5901/.test(tokens), 'token 文件必须包含账号 A 的映射');
  assert.ok(/accB: 127\.0\.0\.1:5902/.test(tokens), 'token 文件必须包含账号 B 的映射');
  assert.ok(/default: 127\.0\.0\.1:5900/.test(tokens), '必须保留 default 映射');
});

test('静态：websockify 必须按 token 路由，账号链接必须带 token', () => {
  const entry = read('docker/entrypoint.sh');
  const js = read('app/static/app.js');
  const serverJs = read('server.js');
  assert.ok(/--token-plugin=TokenFile/.test(entry), 'websockify 必须启用 TokenFile 插件');
  assert.ok(/--token-source="?\$VNC_TOKEN_FILE"?/.test(entry), 'websockify 必须读取 token 文件');
  assert.ok(/default: 127\.0\.0\.1:5900/.test(entry), 'token 文件必须保留 default → :99 映射');
  const patch = read('docker/patch_novnc.py');
  assert.ok(/novnc-token-shim/.test(patch), '必须为 noVNC 注入 token 转发 shim');
  assert.ok(/searchParams\.set\('token'/.test(patch) || /searchParams\.set\("token"/.test(patch), 'shim 必须把 token 追加到 WebSocket URL');
  assert.ok(/\/vnc\/websockify/.test(patch), 'HTTPS 同源路径下 WebSocket 必须改走 /vnc/websockify');
  assert.ok(/patch_novnc\.py/.test(entry), '容器入口必须执行 noVNC shim 注入');
  assert.ok(/\/usr\/share\/novnc\/index\.html/.test(entry), '根路径必须用 index.html 隐藏 noVNC 目录列表');
  assert.ok(
    !/location\.protocol === 'https:'[\s\S]{0,200}?\/vnc\/vnc\.html/.test(js),
    'noVNC 链接不得走 HTTPS /vnc/ 反代（实测 WebSocket 数秒后断开），必须使用 6080 HTTP 端口'
  );
  assert.ok(/function buildVncUrl\(/.test(js) && /&token=\$\{encodeURIComponent\(acc\.vncToken\)\}/.test(js.replace(/\s+/g, '')), '前端 noVNC 链接必须带 token');
  assert.ok(/vncToken: acc\.id/.test(serverJs) && /vncToken: account\.id/.test(serverJs), '服务端必须下发账号 token');
  assert.ok(/NOVNC_PUBLIC_BASE/.test(serverJs), '必须支持 NOVNC_PUBLIC_BASE 配置每账号 HTTPS 入口');
  assert.ok(/buildAccountVncUrl\(acc\)/.test(serverJs), '账号视图必须使用每账号 HTTPS 链接（含 token）');
});

test('静态：有头浏览器必须全屏，noVNC 只显示页面内容', () => {
  for (const file of ['app/migu/migu_launch.py', 'app/migu/migu_login.py', 'app/cloudphone/web_keepalive.py']) {
    const code = read(file);
    assert.ok(/enter_fullscreen/.test(code), `${file} 必须实现有头全屏`);
    assert.ok(/Browser\.setWindowBounds/.test(code), `${file} 必须通过 CDP 设置窗口全屏`);
    assert.ok(/windowState.*fullscreen/.test(code), `${file} 必须设置 fullscreen 状态`);
  }
});

test('静态：咪咕/云手机交互式浏览器必须使用账号独立 DISPLAY', () => {
  const client = read('app/migu/migu_client.js');
  const login = read('app/migu/migu_login.js');
  const viewer = read('app/migu/migu_viewer.js');
  const launcher = read('app/migu/migu_launcher.js');
  const cloudphone = read('app/cloudphone/web_keepalive_client.js');
  assert.ok(/vncManager\.(ensureDisplay|ensure)\(this\.account\.id\)/.test(client), '咪咕登录/查看器必须申请账号显示');
  assert.ok(/display: this\.loginDisplay/.test(client) && /display: this\.viewerDisplay/.test(client), '必须把显示传给侧车');
  for (const [name, code] of [['migu_login.js', login], ['migu_viewer.js', viewer], ['migu_launcher.js', launcher]]) {
    assert.ok(/DISPLAY: this\.display/.test(code), `${name} 必须把 DISPLAY 传给子进程`);
  }
  assert.ok(/childEnv\.DISPLAY = this\.vncDisplay/.test(cloudphone), '云手机交互式登录必须使用账号独立 DISPLAY');
  assert.ok(/display = await vncManager\.ensure/.test(read('server.js')) || /await vncManager\.ensure\(/.test(read('server.js')), '云手机登录路由必须申请账号显示');
});

// 组 38 · 云手机有头查看（账号独立显示 + kiosk + noVNC 租约）
group('组 38 · 云手机有头查看（账号独立显示 + kiosk + noVNC 租约）');

test('静态：侧车必须支持 headful 查看模式（保留已保存登录态）', () => {
  const worker = read('app/cloudphone/web_keepalive.py');
  assert.ok(/headful = startup\.get\("headful"\) is True/.test(worker), '侧车必须解析 headful 启动参数');
  assert.ok(
    /bool\(storage_state\) and not interactive_login and not headful/.test(worker),
    '有头查看必须覆盖“有登录态就无头”的默认判断'
  );
  assert.ok(
    /panel_login and not headful/.test(worker),
    '面板内短信登录必须无头运行，不得弹出可见浏览器'
  );
  assert.ok(
    /headful=bool\(headful\),[\s\S]{0,200}?phoneId=active_phone_id or None,/.test(worker),
    'worker_ready 必须回报 headful 与固定云手机 ID'
  );
  assert.ok(/launch_args\.append\("--kiosk"\)/.test(worker), '有头查看必须使用 kiosk 全屏');
  assert.ok(/await enter_fullscreen\(page\)/.test(worker), '有头查看必须通过 CDP 进入全屏');
});

test('静态：Node 侧必须把 headful 透传到侧车并注入账号 DISPLAY', () => {
  const client = read('app/cloudphone/web_keepalive_client.js');
  assert.ok(/startKeepAliveWorker\(\{[^}]*headful = false[^}]*sessionUrl = ''/.test(client), '启动参数必须支持 headful 与固定 sessionUrl');
  assert.ok(/\(this\.interactiveLogin \|\| this\.workerHeadful\) && this\.vncDisplay/.test(client), '有头查看必须使用账号独立 DISPLAY');
  assert.ok(/headful: this\.workerHeadful/.test(client), '启动指令必须把 headful 传给侧车');
  assert.ok(
    /await this\.stopKeepAliveWorkerAsync\(\{ timeoutMs: 15000 \}\)[\s\S]{0,900}?mode: 'viewer',\s*headful: true/.test(client),
    '有头查看必须先等无头 worker 退出，再以 viewer+headful 启动（同一账号只允许一个浏览器会话）'
  );
  assert.ok(/_restartHeadlessKeepAlive\(/.test(client), '查看结束必须恢复无头保活');
  assert.ok(/_scheduleHeadfulRecovery\('查看窗口异常退出'\)/.test(client), '查看进程异常退出必须只做一次无头恢复');
});

test('静态：服务端必须提供有头查看路由且不得回退共享 :99', () => {
  const server = read('server.js');
  assert.ok(
    /headful\\\/start/.test(server) && /headful\\\/heartbeat/.test(server) &&
    /headful\\\/stop/.test(server) && /headful\\\/status/.test(server),
    '必须提供启动/心跳/停止/状态四个路由'
  );
  const startAt = server.indexOf('cloudphone\\/headful\\/start');
  assert.ok(startAt > 0, '必须存在 headful/start 路由');
  const block = server.slice(startAt, startAt + 3500);
  assert.ok(/canUserAccessAccount\(session, account\)/.test(block), '有头查看必须做账号权限校验');
  assert.ok(/vncManager\.ensure\(account\.id\)/.test(block), '必须为账号分配独立显示');
  assert.ok(
    /isCloudphoneProbeAccount\(account\)/.test(block) && /PROBE_MODE_USE_INLINE_VIEWER/.test(block),
    'hourly 重进账号必须拒绝有头查看，统一改走按需 JPEG 查看'
  );
  assert.ok(!/':99'/.test(block), '显示分配失败时绝不能回退到共享 :99');
  assert.ok(/buildHeadfulVncUrl\(account\)/.test(block) && /vncToken: account\.id/.test(block), '必须返回带账号 token 的 noVNC 地址');
  assert.ok(/headfulViewer: typeof client\.getHeadfulViewerStatus/.test(server), '账号视图必须下发有头查看状态');
  assert.ok(
    /if \(activeViewer && \(activeViewer\.active \|\| activeViewer\.starting\)\) \{\s*\n\s*jsonResponse\(res, \{ error: '有头查看窗口进行中/.test(server),
    '查看进行中必须阻止重连/重新登录抢占会话'
  );
});

test('静态：前端必须先同步开标签再启动查看，并用心跳回收', () => {
  const appJs = read('app/static/app.js');
  assert.ok(/function openCloudphoneHeadful\(/.test(appJs), '必须实现有头查看入口');
  assert.ok(
    /window\.open\('about:blank', '_blank'\)[\s\S]{0,1500}?authFetch\(`\/api\/accounts\/\$\{accId\}\/cloudphone\/headful\/start`/.test(appJs),
    '必须同步打开标签页，避免 await 后被弹窗拦截'
  );
  assert.ok(/tab\.location\.replace\(data\.vncUrl\)/.test(appJs), '启动成功后必须把标签页跳到 noVNC 地址');
  assert.ok(/cloudphone\/headful\/heartbeat/.test(appJs) && /tab\.closed/.test(appJs), '必须用心跳续租并在标签关闭后停止查看');
  assert.ok(/pagehide[\s\S]{0,700}?headful\/stop/.test(appJs), '面板卸载时必须兜底停止查看');
  assert.ok(/stopCloudphoneHeadfulIfActive\(accId\)/.test(appJs), '重连/重新登录前必须先结束有头查看');
  assert.ok(/acc\.hasStorageState \|\| acc\.hasSavedSession/.test(appJs), '没有保存登录态时必须禁用有头查看');
});

test('行为：有头查看租约续期受最长时限约束', () => {
  const now = 1000000;
  assert.strictEqual(computeViewerExpiry(now, 180000, now + 7200000), now + 180000, '续租必须按租约时长顺延');
  assert.strictEqual(computeViewerExpiry(now, 180000, now + 60000), now + 60000, '续租不得超过单次查看最长时限');
  assert.strictEqual(computeViewerExpiry(now, 0, 0), now + 1000, '非法租约时长必须回退为最小安全值');
});

test('行为：启动时必须清掉上次进程遗留的 noVNC token 映射', () => {
  const { VncDisplayManager } = require(path.join(ROOT, 'app/vnc_manager.js'));
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novnc-reset-'));
  const file = path.join(dir, 'tokens');
  fs.writeFileSync(file, 'default: 127.0.0.1:5900\nold-account: 127.0.0.1:5901\n');
  const mgr = new VncDisplayManager({ tokenFile: file });
  assert.strictEqual(mgr.resetTokenFile(), true, '必须能重置 token 文件');
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(/^default: 127\.0\.0\.1:5900$/m.test(text), '必须保留 default 映射');
  assert.ok(!/old-account/.test(text), '必须删除上次进程遗留的账号映射，避免旧 token 连到别的账号显示');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('静态：服务启动时必须调用 resetTokenFile 清理旧映射', () => {
  const server = read('server.js');
  const vnc = read('app/vnc_manager.js');
  assert.ok(/resetTokenFile\(\) \{/.test(vnc), 'VNC 管理器必须提供 token 文件重置');
  assert.ok(/vncManager\.resetTokenFile\(\)/.test(server), '服务启动时必须清理旧 noVNC token 映射');
});

// ============================================================================
// 组 38 · 有头显示回收 + 僵尸进程回收（2026-10-29 线上 CPU 打满）
// ----------------------------------------------------------------------------
// 线上现象：8 核机器 load 36、CPU 90%+，容器内 8 条 Xvfb 各挂一个有头 Chromium，
// 单个渲染进程吃 40–80% CPU；另有 161 个 <defunct> 子进程。
// 根因：
//   1) vnc_manager 只分配显示、从不释放，查看窗口关掉后 Xvfb/x11vnc 常驻；
//   2) 容器 PID 1 是 node，被 reparent 的 Chromium 孙进程无人 wait，全部变僵尸。
// 契约：会话结束要释放显示；PID 1 必须有 init 回收子进程。
// ============================================================================
group('组 38 · 有头显示回收 + 僵尸进程回收');

function makeFakeDisplayChild() {
  const listeners = new Map();
  const child = {
    exitCode: null,
    signals: [],
    on: (ev, fn) => { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); },
    once: (ev, fn) => { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); },
    kill(signal) {
      this.signals.push(signal);
      this.exitCode = 0;
      const pending = listeners.get('exit') || [];
      listeners.set('exit', []);
      pending.forEach((fn) => fn(0, signal));
      return true;
    }
  };
  return child;
}

function makeFakeDisplayFs() {
  const store = new Map();
  return {
    store,
    existsSync: (p) => (String(p).includes('/tmp/.X11-unix/') ? true : store.has(p)),
    readFileSync: (p) => {
      if (!store.has(p)) throw new Error('ENOENT');
      return store.get(p);
    },
    writeFileSync: (p, data) => { store.set(p, String(data)); },
    renameSync: (from, to) => {
      if (!store.has(from)) throw new Error('ENOENT');
      store.set(to, store.get(from));
      store.delete(from);
    },
    mkdirSync: () => {},
    unlinkSync: () => {}
  };
}

testAsync('行为：会话结束后释放显示，归还 display 并删除 token', async () => {
  const { VncDisplayManager } = require(path.join(ROOT, 'app/vnc_manager.js'));
  const tokenFile = '/tmp/novnc-tokens-release-test';
  const fakeFs = makeFakeDisplayFs();
  fakeFs.store.set(tokenFile, 'default: 127.0.0.1:5900\n');
  const children = [];
  const mgr = new VncDisplayManager({
    tokenFile,
    fs: fakeFs,
    spawnImpl: () => {
      const child = makeFakeDisplayChild();
      children.push(child);
      return child;
    },
    probePort: async () => true,
    log: () => {},
    killTimeoutMs: 50
  });

  const a = await mgr.ensure('accA');
  await mgr.ensure('accB');
  assert.ok(/accA: 127\.0\.0\.1:5901/.test(fakeFs.store.get(tokenFile)), '前置：token 必须已写入');

  const released = await mgr.release('accA', { reason: 'viewer-stopped' });
  assert.strictEqual(released, true, '有分配时 release 必须返回 true');
  assert.strictEqual(mgr.get('accA'), null, '释放后不得再持有该账号的显示');
  assert.ok(!/accA:/.test(fakeFs.store.get(tokenFile)), '释放后必须删除该账号 token，否则 noVNC 会连到已关闭的显示');
  assert.ok(/accB: 127\.0\.0\.1:5902/.test(fakeFs.store.get(tokenFile)), '不得影响其它账号的 token 映射');
  assert.ok(!mgr.list().some((item) => item.token === 'accA'), 'list() 不得再列出已释放的账号');
  assert.ok(children.some((c) => c.signals.includes('SIGTERM')), '必须先 SIGTERM 让 x11vnc/Xvfb 自行收尾');

  // 归还 display 后，同一账号重新查看应能重新拿到显示（复用最小号 :100）
  const again = await mgr.ensure('accA');
  assert.strictEqual(again.display, ':100', '释放后重新分配必须复用归还的显示号');
  assert.strictEqual(await mgr.release('nobody'), false, '未分配的账号 release 必须是无害的 no-op');
});

testAsync('行为：空闲回收必须跳过仍在跑浏览器的账号', async () => {
  const { VncDisplayManager } = require(path.join(ROOT, 'app/vnc_manager.js'));
  const tokenFile = '/tmp/novnc-tokens-sweep-test';
  const fakeFs = makeFakeDisplayFs();
  fakeFs.store.set(tokenFile, 'default: 127.0.0.1:5900\n');
  const mgr = new VncDisplayManager({
    tokenFile,
    fs: fakeFs,
    spawnImpl: () => makeFakeDisplayChild(),
    probePort: async () => true,
    log: () => {},
    killTimeoutMs: 50
  });

  await mgr.ensure('busyAcc');
  await mgr.ensure('idleAcc');
  mgr.lastUsedAt.set('busyAcc', 0);
  mgr.lastUsedAt.set('idleAcc', 0);

  const released = await mgr.sweep({ idleMs: 1000, isBusy: (id) => id === 'busyAcc', now: Date.now() });
  assert.deepStrictEqual(released, ['idleAcc'], '只回收空闲且不忙的显示');
  assert.ok(mgr.get('busyAcc'), '仍在使用显示的账号绝不能被回收');
  assert.strictEqual(mgr.get('idleAcc'), null, '空闲账号的显示必须被回收');
});

test('行为：按 /proc cmdline 回捞残留 Xvfb（参数是 NUL 分隔）', () => {
  const { VncDisplayManager } = require(path.join(ROOT, 'app/vnc_manager.js'));
  const fakeFs = {
    readdirSync: (dir) => (dir === '/proc' ? ['1', '99', '4242', 'self'] : []),
    readFileSync: (file) => {
      if (file === '/proc/1/cmdline') return 'node\x00server.js\x00';
      if (file === '/proc/4242/cmdline') return 'Xvfb\x00:100\x00-screen\x000\x001280x800x24\x00-nolisten\x00tcp\x00';
      if (file === '/proc/99/cmdline') return 'Xvfb\x00:1000\x00-screen\x000\x001280x800x24\x00';
      throw new Error('ENOENT');
    }
  };
  const mgr = new VncDisplayManager({ fs: fakeFs, log: () => {}, platform: 'linux' });
  assert.deepStrictEqual(mgr._findPidsByCmdline('Xvfb :100 '), [4242], '必须能匹配 NUL 分隔的 cmdline，且不能误伤 :1000');
  assert.deepStrictEqual(mgr._findPidsByCmdline('-display :100 '), [], '没有匹配时必须返回空数组');
});

test('静态：容器 PID 1 必须是 init，负责回收被 reparent 的僵尸进程', () => {
  const dockerfile = read('Dockerfile');
  const flat = dockerfile.replace(/\s*\\\n\s*/g, ' ').replace(/\n\s*/g, ' ');
  assert.ok(/apt-get install[^&]*\btini\b/.test(flat), '镜像必须安装 tini');
  assert.ok(/ENTRYPOINT \["\/usr\/bin\/tini", "--", /.test(dockerfile), 'tini 必须作为 PID 1 启动入口，否则 Chromium 孙进程会堆积为 <defunct>');
  assert.ok(/exec "\$@"/.test(read('docker/entrypoint.sh')), '入口脚本必须 exec 主进程，保持 tini 为 PID 1');
});

test('静态：各平台会话结束时必须释放账号显示', () => {
  const migu = read('app/migu/migu_client.js');
  const cloudphone = read('app/cloudphone/web_keepalive_client.js');
  const server = read('server.js');
  assert.ok(/vncManager\.release\(this\.account\.id/.test(migu), '咪咕关闭画面/结束会话必须释放显示');
  assert.ok(/_releaseDisplayIfIdle\(/.test(migu), '咪咕必须按“无浏览器占用”判断后再释放');
  assert.ok(/vncManager\.release\(this\.account\.id/.test(cloudphone), '云手机有头查看结束必须释放显示');
  assert.ok(/releaseDisplay = true/.test(cloudphone), '释放必须可通过参数关闭（接管场景复用同一块显示）');
  assert.ok(/startVncDisplayReaper\(\)/.test(server), '服务启动时必须启用空闲显示兜底回收');
  assert.ok(/releaseDisplay: false/.test(server), '接管场景不得释放正在复用的显示');
});

testAsync('行为：没有账号独立显示或登录态时不得启动有头查看', async () => {
  const account = { id: 'acc_test', name: 'test', platform: 'cloudphone', enabled: true, features: { keepAlive: true } };
  const client = new CloudPhoneClient(account, {});
  await assert.rejects(
    () => client.startHeadfulViewer({ display: '', phoneId: 'p1' }),
    /独立显示/,
    '没有账号显示时必须拒绝'
  );
  await assert.rejects(
    () => client.startHeadfulViewer({ display: ':100', phoneId: 'p1' }),
    /登录态/,
    '没有保存登录态时必须拒绝'
  );
  assert.strictEqual(client.process, null, '拒绝时不得拉起任何浏览器进程');
});

test('静态：咪咕画面在线时不得再拉起/重连原生链（同设备顶号）', () => {
  const client = read('app/migu/migu_client.js');
  assert.ok(
    /_attachNativeSession\(\)[\s\S]{0,900}?if \(this\.viewerActive\)/.test(client),
    '画面在线时 _attachNativeSession 必须跳过并关闭已有原生链'
  );
  assert.ok(
    /if \(this\.viewerActive\) return true;/.test(client),
    '画面在线时 startKeepAliveWorker 不得重新拉起原生链'
  );
  assert.ok(
    /_onSocketClosed[\s\S]{0,2200}?if \(this\.viewerActive\)[\s\S]{0,300}?不再重连/.test(client),
    '画面在线时原生链断开不得自动重连（4002 same dev connected 会中断游戏会话）'
  );
});

test('静态：咪咕长链必须无限重连，短暂断网不得判死会话', () => {
  const client = read('app/migu/migu_client.js');
  const constants = read('app/migu/migu_constants.js');
  assert.ok(
    /reconnectForever: env\.MIGU_RECONNECT_FOREVER !== '0'/.test(constants),
    '默认必须无限重连，否则一次短断网就会终结会话并重置云电脑'
  );
  assert.ok(
    /DEFAULT_RECONNECT_BACKOFF_MS = \[1000, 3000, 5000, 10000, 20000, 30000, 60000\]/.test(constants),
    '退避序列必须在 60 秒封顶后持续重试，不能 5 次就放弃'
  );
  assert.ok(/RECONNECT_MAX_DELAY_MS = 60 \* 1000/.test(constants), '必须定义重连延迟上限');
  assert.ok(
    /_onSocketClosed[\s\S]{0,2600}?this\._shouldReconnect\(\)/.test(client),
    '断开后必须走无限重连判断，而不是直接按次数用尽判死'
  );
  assert.ok(
    /_scheduleReconnect\(reason = ''\)[\s\S]{0,1600}?this\._connect\(this\.session\)/.test(client),
    '必须定义 _scheduleReconnect（同步建连失败路径也会调用）'
  );
  assert.ok(
    /_shouldReconnect\(\)[\s\S]{0,400}?this\.config\.reconnectForever[\s\S]{0,120}?return true/.test(client),
    '无限模式下即使重试很多次也必须返回 true'
  );
  assert.ok(
    /_sessionUsable\(\)[\s\S]{0,500}?本地不做 TTL 判死/.test(client),
    '不得按 capturedAt 本地判死会话，否则面板重启后无法用原 join 帧续命'
  );
});

test('行为：咪咕普通断链只重连、不清会话', () => {
  const { MiguClient } = require('../app/migu/migu_client');
  const client = new MiguClient({ id: 't_migu_1', name: 't_migu_1', platform: 'migu' }, {
    launcher: {},
    config: {
      reconnectForever: true,
      reconnectBackoffMs: [1000, 3000, 5000, 10000, 20000, 30000, 60000],
      reconnectMaxDelayMs: 60000,
      reconnectJitterRatio: 0
    }
  });
  client.session = { wsUrl: 'wss://example.invalid/v1/endpoint', joinFrame: Buffer.alloc(5), capturedAt: 1 };
  client.state = 'active';
  client._onSocketClosed(1006, '');
  assert.ok(client.session, '普通断链必须保留会话，不得判死');
  assert.strictEqual(client.state, 'reconnecting', '普通断链必须进入重连状态');
  assert.ok(client.reconnectTimer, '普通断链必须安排重连');
  assert.strictEqual(client._sessionUsable(), true, '长跑会话不得因 capturedAt 过期被本地判死');
  client.stopping = true;
  client._clearTimers();
});

test('行为：咪咕重连退避封顶且无限模式下永不放弃', () => {
  const { MiguClient } = require('../app/migu/migu_client');
  const client = new MiguClient({ id: 't_migu_2', name: 't_migu_2', platform: 'migu' }, {
    launcher: {},
    config: {
      reconnectForever: true,
      reconnectBackoffMs: [1000, 3000, 5000, 10000, 20000, 30000, 60000],
      reconnectMaxDelayMs: 60000,
      reconnectJitterRatio: 0
    }
  });
  client.session = { wsUrl: 'wss://example.invalid/v1/endpoint', joinFrame: Buffer.alloc(5), capturedAt: 1 };
  client.reconnectAttempts = 0;
  assert.strictEqual(client._reconnectDelay(), 1000, '首次重连 1 秒');
  client.reconnectAttempts = 3;
  assert.strictEqual(client._reconnectDelay(), 10000, '按退避序列递增');
  client.reconnectAttempts = 99;
  assert.strictEqual(client._reconnectDelay(), 60000, '超过序列后必须封顶 60 秒');
  assert.strictEqual(client._shouldReconnect(), true, '无限模式下重试很多次也必须继续');
});

test('行为：咪咕续期间隔按 command 38 的 TTL 自适应', () => {
  const { MiguClient } = require('../app/migu/migu_client');
  const client = new MiguClient({ id: 't_migu_3', name: 't_migu_3', platform: 'migu' }, {
    launcher: {},
    config: { renewIntervalMs: 50 * 60 * 1000, renewTtlRatio: 0.5 }
  });
  assert.strictEqual(client._renewIntervalMs(), 50 * 60 * 1000, '没有 TTL 时使用兜底间隔');

  const token = '2-100000000-2000_demoflow01';
  const inner = Buffer.concat([
    miguProtocol.encodeVarintField(1, 1792991907),
    miguProtocol.encodeBytesField(2, Buffer.from(token)),
    miguProtocol.encodeBytesField(3, Buffer.from('AbC123'))
  ]);
  const status = Buffer.concat([
    miguProtocol.encodeBytesField(2, Buffer.from('ok')),
    miguProtocol.encodeVarintField(3, 4300000)
  ]);
  const f3 = Buffer.concat([
    miguProtocol.encodeBytesField(1, inner),
    miguProtocol.encodeBytesField(2, status)
  ]);
  const payload = Buffer.concat([
    miguProtocol.encodeFixed32Field(2, 6),
    miguProtocol.encodeBytesField(3, f3)
  ]);
  client.state = 'active';
  client._onMessage(miguProtocol.buildFrame(miguConstants.CMD.RENEW_RESP, payload));
  assert.strictEqual(client.ttlHintMs, 4300000, '必须记录 command 38 的 TTL');
  assert.ok(client.sessionExpiresAt > Date.now(), '必须按 TTL 更新会话到期时间');
  assert.strictEqual(client._renewIntervalMs(), 2150000, '拿到 TTL 后必须取一半作为续期间隔');
  client._clearTimers();
});

test('静态：咪咕查看器必须会话续期、模拟真人操作并按保数据策略处理 2007', () => {
  const py = read('app/migu/migu_launch.py');
  const viewer = read('app/migu/migu_viewer.js');
  const client = read('app/migu/migu_client.js');
  assert.ok(
    /WS_CAPTURE_INIT/.test(py) && /context\.add_init_script\(WS_CAPTURE_INIT\)/.test(py),
    '必须在页面脚本前注入 WebSocket 捕获，才能拿到页面自己的 union-access 连接'
  );
  assert.ok(
    /CMD_RENEW_REQ = 37/.test(py) && /def build_renew_frame/.test(py),
    '必须实现 command 37 续期帧（与 migu_protocol.buildRenew 字节一致）'
  );
  assert.ok(
    /MIGU_RENEW_INTERVAL_MS/.test(py) && /pg\.evaluate\(RENEW_JS/.test(py),
    '画面在线期间必须定期在页面 WS 上补发续期，避免 71.7 分钟会话 TTL 到期'
  );
  assert.ok(
    /游戏已退出/.test(py) && /游戏开小差了/.test(py) && /99999/.test(py),
    '必须同时识别「游戏已退出 / 2007」与「游戏开小差了 / 99999」'
  );
  assert.ok(
    /CLICK_TEXT_JS/.test(py) && /clickedRestart/.test(py) && /action/.test(py),
    '必须保留「重启 / 继续游戏」的识别与点击代码'
  );
  assert.ok(
    /继续游戏/.test(py) && /hasTip/.test(py),
    '出现「温馨提示」时必须自动点「继续游戏」（不新建会话）'
  );
  assert.ok(
    /_env_flag\("MIGU_AUTO_RESTART", False\)/.test(py),
    '保数据策略：2007「游戏已退出」默认不得自动重启'
  );
  assert.ok(
    /should_click = \(\s*auto_restart if action == "重启"\s*else \(auto_continue and action == "继续游戏"\)/.test(py),
    '「继续游戏」会真正开始游戏会话，必须由调用方显式开启才自动点（手动查看时交给用户）'
  );
  assert.ok(
    /_env_flag\("MIGU_AUTO_CONTINUE", False\)/.test(py),
    'MIGU_AUTO_CONTINUE 默认必须是关闭的：自动点击会顶掉正在使用的会话并重启桌面'
  );
  assert.ok(
    /event\.event === 'game_exit'/.test(viewer) && /this\.onGameExit\(info\)/.test(viewer),
    'MiguViewer 必须处理 game_exit，并在未自动重启时触发告警'
  );
  assert.ok(
    /onGameExit: \(info\) => this\._onViewerGameExit\(info\)/.test(client)
      && /保数据策略未自动重启/.test(client),
    'MiguClient 必须把未自动重启的游戏退出推送通知给用户'
  );
  assert.ok(
    /dialog_reloaded/.test(py) && /pg\.reload\(wait_until="domcontentloaded"/.test(py),
    '刷新页面兜底代码仍需保留，但必须默认关闭'
  );
  assert.ok(
    /_env_flag\("MIGU_AUTO_RELOAD", False\)/.test(py)
      && /auto_reload and not state\.get\("dialog_reloaded"\)/.test(py),
    '刷新会重新进入云电脑并重置现场，必须只在显式 MIGU_AUTO_RELOAD=1 时执行'
  );
  assert.ok(
    /MIGU_ACTIVITY_SEC/.test(py) && /def simulate_user_activity/.test(py),
    '长时间挂机必须周期性模拟真人操作，而不是只按一次 F15'
  );
  assert.ok(
    /page\.mouse\.move\(/.test(py) && /page\.mouse\.wheel\(/.test(py)
      && /page\.keyboard\.press\(key\)/.test(py),
    '模拟操作必须包含平滑鼠标移动、滚轮与安全按键'
  );
  assert.ok(
    /USER_ACTIVITY_INIT/.test(py) && /add_init_script\(USER_ACTIVITY_INIT\)/.test(py)
      && /activity_quiet_sec/.test(py),
    '真人正在操作画面时模拟动作必须让路'
  );
  assert.ok(
    /MIGU_ACTIVITY_CLICK/.test(py) && /activity_page_ready/.test(py),
    '点击必须可配置且只在云电脑画面上执行，登录/错误弹窗期间不得动鼠标'
  );
  assert.ok(
    !/anti_idle_key/.test(py) && /activity_sec/.test(py),
    '旧的单一 F15 防挂机必须被真人操作模拟取代'
  );
  assert.ok(
    /disable-background-timer-throttling/.test(py) && /disable-backgrounding-occluded-windows/.test(py),
    'Xvfb 下的查看器必须关闭后台节流，避免页面计时器/WebRTC 停摆'
  );
  assert.ok(
    /browser\.is_connected\(\)/.test(py) && /咪咕画面页面已关闭/.test(py),
    '页面/浏览器关闭必须退出侧车，不能永久空转并锁死 viewerActive'
  );
});

test('静态：咪咕查看器必须上报模拟真人操作状态', () => {
  const viewer = read('app/migu/migu_viewer.js');
  const client = read('app/migu/migu_client.js');
  assert.ok(
    /event\.event === 'activity'/.test(viewer) && /this\.activityCount \+= 1/.test(viewer),
    'MiguViewer 必须处理 activity 事件并累计次数'
  );
  assert.ok(
    /viewerActivityAt: this\.viewer/.test(client) && /viewerActivityCount: this\.viewer/.test(client),
    'getStatus 必须暴露最近一次模拟操作时间与次数'
  );
  assert.ok(
    /lastActivityAt: this\.viewer/.test(client) && /lastActivity: this\.viewer/.test(client),
    'getViewerStatus 必须暴露模拟操作详情'
  );
});

// 组 39 · 移动端账号平台筛选栏横向滑动
group('组 39 · 移动端账号平台筛选栏横向滑动');

test('静态：移动端筛选栏必须可横向滑动且不影响桌面布局', () => {
  const html = read('app/static/index.html');
  const css = read('app/static/style.css');
  assert.ok(/class="section-actions"/.test(html), '筛选栏容器必须有可定位的 class');
  assert.ok(
    /#account-view-tabs-group\s*\{[^}]*flex:\s*1 1 auto;[\s\S]{0,240}?overflow-x:\s*auto;/.test(css),
    '移动端筛选栏必须可横向滑动，不能被视口裁掉'
  );
  assert.ok(
    /#account-view-tabs-group \.btn-sm\s*\{[^}]*flex:\s*0 0 auto;/.test(css),
    '筛选按钮不得被压缩，必须保持单行可滑动'
  );
  assert.ok(/-webkit-overflow-scrolling:\s*touch/.test(css), '手机端必须启用惯性滑动');
});

// ============================================================================
// 组 40 · 重试风暴抑制（2026-10-29 线上实测）
// ----------------------------------------------------------------------------
// 线上两个账号在一天内刷出：mxs1528412 8404 次 TLS 握手失败（数据面 2–4 秒
// 一轮重拨）、13938959419.w79f6f 2381 次「交互登录被限流拦截」（桌面刷新失败
// 后每个 20s tick 都重试登录）。两者机理相同：失败路径不推进时间戳、不设封禁。
// 契约：
//   1) 桌面列表刷新失败也必须推进刷新时间戳，不得跟随 tick 重试；
//   2) 登录被限流/需要人工验证时必须进入封禁窗口，窗口内一次登录接口都不打；
//   3) 数据面切片提前中断必须指数退避，跑满的切片不引入延迟。
// ============================================================================
group('组 40 · 重试风暴抑制（失败路径必须推进时间戳 / 进入封禁窗口）');

function makeEcloudClient() {
  const { EcloudClient } = require(path.join(ROOT, 'app/ecloud/ecloud_client.js'));
  return new EcloudClient(
    { id: 'ec_storm_test', platform: 'ecloud', name: '风暴账号', features: {} },
    {
      appendLog: () => {}, sendNotification: () => {}, saveConfig: () => {},
      resolveTaskEnabled: () => ({ enabled: true, reason: '' })
    }
  );
}

testAsync('行为：桌面列表刷新失败也必须推进刷新时间戳（否则每 tick 重试登录）', async () => {
  const client = makeEcloudClient();
  client.ensureSession = async () => { throw new Error('登录被限流：账号已锁定'); };
  const before = client._lastDesktopRefreshAt;

  const list = await client.refreshDesktops();
  assert.deepStrictEqual(list, [], '失败时返回已有列表（不得抛到调用方）');
  assert.ok(client._lastDesktopRefreshAt > before, '失败也必须推进刷新时间戳');
  assert.ok(
    Date.now() - client._lastDesktopRefreshAt < 1000,
    '刷新时间戳必须落在本次失败时刻，而不是保持 0'
  );
});

testAsync('行为：登录封禁窗口内不得调用任何登录接口', async () => {
  const client = makeEcloudClient();
  let calls = 0;
  client.startEngine = async () => { calls += 1; };
  client.engine = {
    request: async () => { calls += 1; return { restored: false }; },
    loginBegin: async () => { calls += 1; return { status: 'success' }; }
  };
  client._loginBlockedUntil = Date.now() + 60000;
  client._loginBlockedReason = '登录被平台限流';

  await assert.rejects(() => client.ensureSession(), /限流/, '封禁窗口内必须直接拒绝');
  assert.strictEqual(calls, 0, '封禁窗口内一次登录接口都不许打 —— 这正是 20s 一轮刷屏的成因');
});

testAsync('行为：平台返回锁定必须按 unlockInSec 设置封禁窗口', async () => {
  const client = makeEcloudClient();
  client.startEngine = async () => {};
  client.engine = {
    request: async () => ({ restored: false }),
    loginBegin: async () => ({ status: 'locked', error: '10 分钟内重登不得超过 3 次', unlockInSec: 300 })
  };

  await assert.rejects(() => client.ensureSession(), /限流/);
  const waitMs = client._loginBlockedUntil - Date.now();
  assert.ok(waitMs > 250000 && waitMs <= 300000, `封禁窗口必须贴合 unlockInSec（实际 ${Math.round(waitMs / 1000)}s）`);
  assert.ok(/限流/.test(client._loginBlockedReason), '封禁原因必须可读');
});

testAsync('行为：数据面切片提前中断必须指数退避，跑满的切片不退避', async () => {
  const { YdpcClient } = require(path.join(ROOT, 'app', 'ydpc', 'ydpc_client.js'));
  const client = new YdpcClient({ id: 'yd_storm', name: '测试账号', vms: [], features: {} }, {
    appendLog: () => {}, sendNotification: () => {}, saveConfig: () => {}
  });
  const task = { running: true, stopFlag: false };

  assert.strictEqual(
    client._sliceRedialDelayMs(task, { elapsedSec: 900, healthy: true, holdSec: 900 }),
    0,
    '跑满 15 分钟的切片不得引入任何延迟'
  );
  const ladder = [];
  for (let i = 0; i < 6; i += 1) {
    ladder.push(client._sliceRedialDelayMs(task, { elapsedSec: 2, healthy: false, holdSec: 900 }));
  }
  assert.deepStrictEqual(
    ladder,
    [60000, 120000, 240000, 480000, 960000, 1800000],
    '提前中断必须指数退避并封顶 30 分钟 —— 否则稳定失败账号仍会每分钟重拨一次'
  );
  assert.strictEqual(
    client._sliceRedialDelayMs(task, { elapsedSec: 900, healthy: true, holdSec: 900 }),
    0,
    '恢复健康后必须清零退避计数'
  );
  assert.strictEqual(task._sliceRetry, 0, '退避计数必须真的被清零');

  // 健康切片走异步入口也不得真的 sleep
  const t0 = Date.now();
  const waited = await client._sliceRedialBackoff(task, { elapsedSec: 900, healthy: true, holdSec: 900, name: 'x' });
  assert.strictEqual(waited, 0);
  assert.ok(Date.now() - t0 < 200, '健康切片不得产生等待');
});

testAsync('YDPC：SOHO 账号密码/验证码错误必须熔断，不能按 60s 反复登录刷屏', async () => {
  const { YdpcClient } = require(path.join(ROOT, 'app', 'ydpc', 'ydpc_client.js'));
  const logs = [];
  const acc = { name: 'auth-test', user: 'user1', password: 'bad-pass', features: {}, stats: {}, vms: [] };
  const client = new YdpcClient(acc, {
    appendLog: (src, msg, level) => logs.push({ src, msg, level }),
    sendNotification: () => {},
    saveConfig: () => {}
  });
  let loginCalls = 0;
  client.sohoClient.login = async () => { loginCalls++; throw new Error('账号或密码错误'); };

  const first = await client.login();
  assert.strictEqual(first.success, false);
  assert.strictEqual(first.blocked, true);
  assert.strictEqual(first.fatal, true);
  assert.ok(Number(acc.stats.ydpcAuthBlockedUntil) > Date.now(), '必须写入 6 小时熔断截止时间');
  assert.ok(/账号或密码错误/.test(acc.stats.lastYdpcAuthError || ''), '必须保存可读失败原因');

  const second = await client.login();
  assert.strictEqual(second.blocked, true);
  assert.strictEqual(loginCalls, 1, '熔断期内不得再次调用 SOHO 登录接口');
  assert.ok(logs.filter(l => /SOHO 登录失败/.test(l.msg)).length === 1, '熔断期不得刷重复失败日志');

  client.clearAuthBlock();
  assert.ok(!acc.stats.ydpcAuthBlockedUntil, '解除熔断必须清理 stats 截止时间');
  client.sohoClient.login = async () => ({ userId: 'u1' });
  const recovered = await client.login();
  assert.strictEqual(recovered.success, true, '重新验证/修改凭据后必须恢复登录');
});

test('静态：两条数据面分支都必须接上重拨退避', () => {
  const code = stripComments(read('app/ydpc/ydpc_client.js'));
  const hits = code.match(/await this\._sliceRedialBackoff\(task, \{/g) || [];
  assert.strictEqual(hits.length, 2, 'TLS 与 raw 两条分支都必须接上退避');
  assert.ok(/_sliceRedialDelayMs\(/.test(code), '退避阶梯必须是可单测的纯函数');
});

// ============================================================================
// 组 41 · 云手机 Node 原生 API 保活（native 模式）
// ----------------------------------------------------------------------------
// 账号级 opt-in：不用浏览器，Node 直接签名调用平台接口做日常重进。
// 关键契约：列表级 401 才算登录失效；单端点 auth 失败不升级；成功必须有平台确认。
// ============================================================================
function nativeStorageState() {
  const now = Math.floor(Date.now() / 1000);
  return JSON.stringify({
    cookies: [
      { name: 'smidV2', value: 'dev-cookie', domain: '.139.com', expires: now + 3600 },
      { name: 'expired', value: 'x', domain: 'cloud.139.com', expires: now - 10 },
      { name: 'other', value: 'y', domain: 'example.com', expires: now + 3600 }
    ],
    origins: [{
      origin: 'https://cloud.139.com',
      localStorage: [
        { name: 'nToken', value: 'token-abc' },
        { name: 'smidV2', value: 'dev-abc' }
      ]
    }]
  });
}

function nativeAccount(extra = {}) {
  return {
    id: 'cp_native',
    platform: 'cloudphone',
    name: '原生测试',
    user: '13900000000',
    enabled: true,
    features: { keepAlive: true },
    nativeKeepAlive: true,
    browserStorageState: nativeStorageState(),
    ...extra
  };
}

function fakeResponse(status, body) {
  return { status, text: async () => JSON.stringify(body) };
}

const okEnvelope = data => ({ header: { status: '200' }, data });

test('cloudphone native：签名算法与 Python 侧车一致', () => {
  const crypto = require('crypto');
  const worker = read('app/cloudphone/web_keepalive.py');
  const pick = name => {
    const hit = new RegExp(`${name} = "([^"]+)"`).exec(worker);
    assert.ok(hit, `Python 侧车必须保留 ${name}`);
    return hit[1];
  };
  assert.strictEqual(nativeClient.PLATFORM_API.appId, pick('PLATFORM_APP_ID'));
  assert.strictEqual(nativeClient.PLATFORM_API.appSecret, pick('PLATFORM_APP_SECRET'));
  assert.strictEqual(nativeClient.PLATFORM_API.clientId, pick('PLATFORM_CLIENT_ID'));
  assert.strictEqual(nativeClient.PLATFORM_API.clientKey, pick('PLATFORM_CLIENT_KEY'));

  const headers = nativeClient.buildSignedHeaders(
    { token: 't', deviceId: 'd', cookieHeader: 'a=b' },
    { requestId: 'rid', timestamp: 1700000000000 }
  );
  const expected = crypto.createHash('md5')
    .update('rid' + nativeClient.PLATFORM_API.appId + 't'
      + nativeClient.PLATFORM_API.appSecret + '1700000000000')
    .digest('hex');
  assert.strictEqual(headers.sign, expected, '签名串必须是 requestId+appId+token+secret+timestamp');
  assert.strictEqual(headers.token, 't');
  assert.strictEqual(headers.deviceId, 'd');
  assert.strictEqual(headers.Cookie, 'a=b');
  assert.strictEqual(headers['x-kpcc-clientid'], nativeClient.PLATFORM_API.clientId);
  assert.strictEqual(headers.platform, 'h5');
});

test('cloudphone native：storageState 解析 nToken / smidV2 / 139 cookie', () => {
  const auth = nativeClient.parseStorageState(nativeStorageState());
  assert.strictEqual(auth.ok, true);
  assert.strictEqual(auth.token, 'token-abc');
  assert.strictEqual(auth.deviceId, 'dev-abc');
  assert.ok(auth.cookieHeader.includes('smidV2=dev-cookie'));
  assert.ok(!auth.cookieHeader.includes('expired='), '过期 cookie 必须丢弃');
  assert.ok(!auth.cookieHeader.includes('other='), '非 139 域 cookie 必须丢弃');

  const missing = nativeClient.parseStorageState(JSON.stringify({ cookies: [], origins: [] }));
  assert.strictEqual(missing.ok, false);
  assert.strictEqual(missing.sessionExpired, true);
});

test('cloudphone native：鉴权失败/瞬时错误/成功三态区分', () => {
  const expired = nativeClient.classifyResponse({ http: 401, json: { header: { status: '401', errMsg: '登录态失效' } } });
  assert.strictEqual(expired.sessionExpired, true);
  assert.strictEqual(expired.transient, false);

  const transient = nativeClient.classifyResponse({ http: 200, json: { header: { status: '50008', message: 'Overprovisioning backup in progress. Please try again later.' } } });
  assert.strictEqual(transient.sessionExpired, false, '50008 不得触发重新登录');
  assert.strictEqual(transient.transient, true);

  const ok = nativeClient.classifyResponse({ http: 200, json: okEnvelope({ x: 1 }) });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.sessionExpired, false);

  const skew = nativeClient.classifyResponse({ http: 200, json: { header: { status: '500', errMsg: 'timestamp已失效' } } });
  assert.strictEqual(skew.clockSkew, true, 'timestamp 失效必须识别为主机时间不同步');
  assert.strictEqual(skew.sessionExpired, false, '时间不同步不能要求重新登录');
});

testAsync('cloudphone native：probePhone 平台确认成功并刷新每机 token', async () => {
  const account = nativeAccount();
  let saves = 0;
  const calls = [];
  const fetchImpl = async (url) => {
    const pathname = new URL(url).pathname;
    calls.push(pathname);
    if (pathname.endsWith('/instancePrepareV2')) {
      return fakeResponse(200, okEnvelope({ devicePrepareInfos: [{ status: '0' }] }));
    }
    if (pathname.endsWith('/user/instance/auth')) {
      return fakeResponse(200, okEnvelope({
        deviceToken: 'dt-1',
        resource: {
          token: 'rt-1',
          deviceId: 'rd-1',
          rtc: { iceSignaling: { signaling_url: 'https://cpcommunication.buy.139.com:3000/' } }
        }
      }));
    }
    if (pathname.endsWith('/queryLastStreamInfo')) {
      return fakeResponse(200, okEnvelope({ streamInfoList: [{ lastStreamTime: 123456 }] }));
    }
    if (pathname.endsWith('/device/prepareProgress')) {
      return fakeResponse(200, okEnvelope({ status: 0 }));
    }
    return fakeResponse(500, { header: { status: '500' } });
  };
  const driver = new nativeClient.CloudphoneNativeClient({
    account,
    fetchImpl,
    saveConfig: () => { saves++; },
    now: () => 1700000000000
  });
  const result = await driver.probePhone('p1', '1', {
    phone: { phoneId: 'p1', platformType: '1', lockStatus: 0, validStatus: 'NORMAL' }
  });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.source, 'native');
  assert.strictEqual(result.platformConfirmed, true);
  assert.strictEqual(result.screenVerified, false, '原生探针没有画面校验，不能谎报 true');
  assert.strictEqual(result.progressBeforePrepare, '0', '运行中的机器 prepare 前应为 0');
  assert.strictEqual(result.validStatus, 'NORMAL');
  assert.strictEqual(result.lastStreamTime, 123456);
  assert.ok(calls.some(item => item.endsWith('/instancePrepareV2')));
  assert.ok(calls.some(item => item.endsWith('/user/instance/auth')));

  const stored = JSON.parse(account.cloudphonePhoneSessions);
  assert.strictEqual(stored.p1.deviceToken, 'dt-1');
  assert.strictEqual(stored.p1.signalingUrl, 'https://cpcommunication.buy.139.com:3000/');
  assert.ok(saves >= 1, '新 token 必须触发加密落盘');

  // 同一 token 再探一次不得重复写盘。
  const before = saves;
  await driver.probePhone('p1', '1', {
    phone: { phoneId: 'p1', platformType: '1', lockStatus: 0, validStatus: 'NORMAL' }
  });
  assert.strictEqual(saves, before, 'token 未变化时不得重复 saveConfig');
});

testAsync('cloudphone native：prepareProgress 2→0 才记平台确认', async () => {
  const account = nativeAccount();
  let progressCalls = 0;
  const fetchImpl = async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('/device/prepareProgress')) {
      progressCalls++;
      // prepare 前是 1（已关机），prepare 后先 2（启动中），再 0（就绪）。
      const status = progressCalls === 1 ? 1 : (progressCalls === 2 ? 2 : 0);
      return fakeResponse(200, okEnvelope({ status }));
    }
    if (pathname.endsWith('/instancePrepareV2')) {
      return fakeResponse(200, okEnvelope({ devicePrepareInfos: [{ status: '1' }] }));
    }
    if (pathname.endsWith('/user/instance/auth')) {
      return fakeResponse(200, okEnvelope({ deviceToken: 'dt', resource: {} }));
    }
    return fakeResponse(200, okEnvelope({ streamInfoList: [] }));
  };
  const driver = new nativeClient.CloudphoneNativeClient({ account, fetchImpl, saveConfig: () => {} });
  const result = await driver.probePhone('p1', '1', {
    phone: { phoneId: 'p1', platformType: '1', lockStatus: 0 },
    readyTimeoutMs: 10000
  });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.platformConfirmed, true);
  assert.strictEqual(result.prepareProgress, '0');
  assert.strictEqual(result.progressBeforePrepare, '1', '必须记录 prepare 前是“已关机”');
  assert.ok(progressCalls >= 3, '必须轮询 prepareProgress 直到 0');
});

testAsync('cloudphone native：auth 50008 不影响已完成的拉起，只标记 token 未刷新', async () => {
  const account = nativeAccount();
  let authCalls = 0;
  const fetchImpl = async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('/instancePrepareV2')) {
      return fakeResponse(200, okEnvelope({ devicePrepareInfos: [{ status: '0' }] }));
    }
    if (pathname.endsWith('/user/instance/auth')) {
      authCalls++;
      return fakeResponse(200, { header: { status: '50008', message: 'Overprovisioning backup in progress. Please try again later.' } });
    }
    if (pathname.endsWith('/device/prepareProgress')) {
      return fakeResponse(200, okEnvelope({ status: 0 }));
    }
    return fakeResponse(200, okEnvelope({ streamInfoList: [] }));
  };
  const driver = new nativeClient.CloudphoneNativeClient({
    account, fetchImpl, saveConfig: () => {}, retries: 1
  });
  const result = await driver.probePhone('p1', '1', {
    phone: { phoneId: 'p1', platformType: '1', lockStatus: 0, validStatus: 'NORMAL' }
  });
  // 平台的“拉起”已经成功（prepareProgress=0）；auth 只是 token 刷新。
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.platformConfirmed, true);
  assert.strictEqual(result.prepareProgress, '0');
  assert.strictEqual(result.authOk, false);
  assert.ok(/Overprovisioning/.test(result.authMessage));
  assert.strictEqual(result.sessionExpired, false, '50008 不得触发重新登录');
  assert.strictEqual(result.transient, false);
  assert.strictEqual(result.retryAfterMs, undefined);
  assert.strictEqual(authCalls, 2, '50008 必须重试一次后放弃');
  assert.ok(!account.cloudphonePhoneSessions, 'auth 失败时不得写入 deviceToken');
});

testAsync('cloudphone native：列表 401 才是账号级登录失效', async () => {
  const account = nativeAccount();
  const fetchImpl = async () => fakeResponse(401, { header: { status: '401', errMsg: '请重新登录' } });
  const driver = new nativeClient.CloudphoneNativeClient({ account, fetchImpl, saveConfig: () => {} });
  const listed = await driver.listPhones();
  assert.strictEqual(listed.ok, false);
  assert.strictEqual(listed.sessionExpired, true);
});

test('cloudphone native：协调器只按平台确认记成功，保留 null 语义', () => {
  const now = 20_000_000;
  const account = nativeAccount();
  account.stats = { cloudphoneKnownPhones: [], cloudphoneProbes: {}, cloudphoneProbe: {} };
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [account],
    getClient: () => null,
    appendLog: () => {},
    saveConfig: () => {},
    env: { CLOUDPHONE_LIFECYCLE_MODE: 'continuous' },
    now: () => now
  });
  const phone = { phoneId: 'p1', platformType: '1', lockStatus: 0 };

  coordinator._recordResult(account, phone, {
    ok: true, source: 'native', platformConfirmed: true, screenVerified: false,
    validStatus: 'NORMAL', prepareStatus: '0', authOk: true, lastStreamTime: 111, elapsedMs: 10
  });
  let record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.lastOk, true);
  assert.strictEqual(record.source, 'native');
  assert.strictEqual(record.screenVerified, false);
  assert.strictEqual(record.platformConfirmed, true);
  assert.strictEqual(record.lastProbeAt, now);
  assert.strictEqual(record.nextRetryAt, 0);

  // 原生驱动说 ok 但平台未确认 → 不得记成功。
  coordinator._recordResult(account, phone, {
    ok: true, source: 'native', platformConfirmed: false, screenVerified: false, validStatus: null
  });
  record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.lastOk, false);
  assert.strictEqual(record.validStatus, null, 'validStatus=null 不得被转成空字符串');

  // 原生确认成功后再走 H5 失败：画面失败不得把“平台已确认”覆盖成未确认。
  coordinator._recordResult(account, phone, {
    ok: true, source: 'native', platformConfirmed: true, screenVerified: false,
    validStatus: 'NORMAL', prepareStatus: '0', prepareProgress: '0', authOk: true
  });
  coordinator._recordResult(account, phone, { ok: true, source: 'browser', screenVerified: false });
  record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.lastOk, false, 'H5 未校验画面仍不能算完整成功');
  assert.strictEqual(record.platformConfirmed, true, 'H5 失败不得覆盖原生平台确认');

  // 浏览器探针原有契约不变：没有 screenVerified 不算成功。
  coordinator._recordResult(account, phone, {
    ok: true, source: 'native', platformConfirmed: false, screenVerified: false, validStatus: null
  });
  coordinator._recordResult(account, phone, { ok: true, source: 'browser', screenVerified: false });
  record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.lastOk, false);
  assert.strictEqual(record.platformConfirmed, false);
});

test('cloudphone probe：H5 进不去时 60 秒快速重试，多次失败后再退避（浏览器账号）', () => {
  const now = 30_000_000;
  const account = nativeAccount({ nativeKeepAlive: false });
  account.stats = { cloudphoneKnownPhones: [], cloudphoneProbes: {}, cloudphoneProbe: {} };
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [account],
    getClient: () => null,
    appendLog: () => {},
    saveConfig: () => {},
    env: { CLOUDPHONE_LIFECYCLE_MODE: 'hourly' },
    now: () => now
  });
  const phone = { phoneId: 'p1', platformType: '1', lockStatus: 0 };
  const fail = { ok: false, source: 'browser', screenVerified: false, retryAfterMs: 60000, message: '等待画面完全进入超时' };

  coordinator._recordResult(account, phone, fail);
  let record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.failCount, 1);
  assert.strictEqual(record.nextRetryAt - now, 60000, '首次进不去必须 60 秒后重试');

  for (let i = 2; i <= 5; i++) coordinator._recordResult(account, phone, fail);
  record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.failCount, 5);
  assert.strictEqual(record.nextRetryAt - now, 60000, '前 5 次失败保持 60 秒快速重试');

  coordinator._recordResult(account, phone, fail); // 6
  record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.failCount, 6);
  assert.strictEqual(record.nextRetryAt - now, 5 * 60 * 1000, '第 6 次起放宽到 5 分钟');

  for (let i = 7; i <= 10; i++) coordinator._recordResult(account, phone, fail);
  record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.failCount, 10);
  assert.strictEqual(record.nextRetryAt - now, 5 * 60 * 1000);

  coordinator._recordResult(account, phone, fail); // 11
  record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.failCount, 11);
  assert.strictEqual(record.nextRetryAt - now, 30 * 60 * 1000, '连续 10 次失败后回到 30 分钟退避');

  coordinator._recordResult(account, phone, {
    ok: true, source: 'browser', screenVerified: true, wsState: 'websocket_active'
  });
  record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.failCount, 0, '进入云机内部后失败计数必须清零');
  assert.strictEqual(record.nextRetryAt, 0);
  assert.strictEqual(record.lastOk, true);
});

test('cloudphone probe：浏览器确认间隔跟随账号重进间隔（浏览器账号）', () => {
  let now = 40_000_000;
  const account = nativeAccount({ nativeKeepAlive: false });
  account.stats = { cloudphoneKnownPhones: [], cloudphoneProbes: {}, cloudphoneProbe: {} };
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [account],
    getClient: () => null,
    appendLog: () => {},
    saveConfig: () => {},
    env: { CLOUDPHONE_LIFECYCLE_MODE: 'hourly' },
    now: () => now
  });
  const phone = { phoneId: 'p1', platformType: '1', lockStatus: 0 };

  coordinator._recordResult(account, phone, {
    ok: true, source: 'native', platformConfirmed: true, prepareProgress: '0', progressBeforePrepare: '0'
  });
  let record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.lastBrowserConfirmedAt, 0, '原生成功不得冒充浏览器确认');
  assert.strictEqual(record.browserDueAt, 0);
  assert.strictEqual(coordinator._browserConfirmationDue(account, phone), true, '从未浏览器确认必须排一次');

  coordinator._recordResult(account, phone, {
    ok: true, source: 'browser', screenVerified: true, wsState: 'websocket_active'
  });
  record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.lastBrowserConfirmedAt, now);
  assert.strictEqual(coordinator._browserConfirmationDue(account, phone), false);

  now += 60 * 60 * 1000 - 1000;
  assert.strictEqual(coordinator._browserConfirmationDue(account, phone), false, '一个重进间隔内不重复拉起浏览器');
  now += 2000;
  assert.strictEqual(coordinator._browserConfirmationDue(account, phone), true, '满一个重进间隔必须重新确认');

  // 【2026-11-17 CPU 优化】账号级重进间隔改 10 分钟只加速原生探针；
  // 浏览器 H5 确认有独立下限（默认 1 小时），不得因此变成每 10 分钟启停一次 Chromium。
  account.reentryIntervalSec = 600;
  coordinator._recordResult(account, phone, {
    ok: true, source: 'browser', screenVerified: true, wsState: 'websocket_active'
  });
  const confirmedAt = now;
  now = confirmedAt + 600 * 1000 - 1000;
  assert.strictEqual(coordinator._browserConfirmationDue(account, phone), false, 'H5 最小间隔内不得重复确认');
  now = confirmedAt + 60 * 60 * 1000 - 1000;
  assert.strictEqual(coordinator._browserConfirmationDue(account, phone), false,
    '原生间隔 10 分钟时，H5 确认仍受 1 小时下限保护');
  now += 2000;
  assert.strictEqual(coordinator._browserConfirmationDue(account, phone), true,
    '满 H5 最小间隔（1 小时）才重新拉起浏览器');

  // 原生发现被关机：立刻排一次浏览器补确认。
  coordinator._recordResult(account, phone, {
    ok: true, source: 'native', platformConfirmed: true, prepareProgress: '0', progressBeforePrepare: '1'
  });
  record = account.stats.cloudphoneProbes.p1;
  assert.ok(record.browserDueAt > now, '关机后必须排浏览器补确认');
  now += 1000;
  assert.strictEqual(coordinator._browserConfirmationDue(account, phone), true);
});

test('cloudphone native：H5 失败不得拖住原生保活，画面异常独立计数', () => {
  let now = 60_000_000;
  const account = nativeAccount({ reentryIntervalSec: 300 });
  account.stats = { cloudphoneKnownPhones: [], cloudphoneProbes: {}, cloudphoneProbe: {} };
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [account],
    getClient: () => null,
    appendLog: () => {},
    saveConfig: () => {},
    env: { CLOUDPHONE_LIFECYCLE_MODE: 'continuous' },
    now: () => now
  });
  const phone = { phoneId: 'p1', platformType: '1', lockStatus: 0 };

  coordinator._recordResult(account, phone, {
    ok: true, source: 'native', platformConfirmed: true, screenVerified: false,
    prepareProgress: '0', prepareStatus: '0', progressBeforePrepare: '0', authOk: true
  });
  let record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.nextRetryAt, 0);
  assert.strictEqual(record.platformConfirmed, true);

  now += 5 * 60 * 1000;
  coordinator._recordResult(account, phone, {
    ok: false, source: 'browser', screenVerified: false, retryAfterMs: 60000,
    message: '云机正在加载，video=0x0'
  });
  record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.nextRetryAt - now, 5 * 60 * 1000,
    'H5 失败后原生保活仍按账号 5 分钟间隔重试，不得被 1 小时浏览器退避拖住');
  assert.strictEqual(record.browserNextAt - now, 6 * 60 * 60 * 1000,
    'H5 画面确认必须独立冷却 6 小时');
  assert.strictEqual(record.platformConfirmed, true, 'H5 失败不得覆盖原生平台确认');
  assert.strictEqual(record.streamFailCount, 1, '画面失败必须独立计数');
  assert.strictEqual(record.streamFailSince, now, '从未成功确认过画面时从本次失败开始计时');

  // 原生下一次成功只清平台失败计数，不清画面失败计数。
  now += 5 * 60 * 1000;
  coordinator._recordResult(account, phone, {
    ok: true, source: 'native', platformConfirmed: true, screenVerified: false,
    prepareProgress: '0', prepareStatus: '0', progressBeforePrepare: '0', authOk: true
  });
  record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.nextRetryAt, 0);
  assert.strictEqual(record.streamFailCount, 1, '原生成功不得清零画面异常计数');

  // H5 画面真正成功后才清空画面异常。
  coordinator._recordResult(account, phone, {
    ok: true, source: 'browser', screenVerified: true, wsState: 'websocket_active'
  });
  record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.streamFailCount, 0);
  assert.strictEqual(record.streamFailSince, 0);
  assert.strictEqual(record.lastBrowserConfirmedAt, now);
  assert.strictEqual(record.browserNextAt, 0);
  assert.strictEqual(record.platformConfirmed, true, 'H5 成功也不得清掉原生平台确认');

  // 原生账号 H5 降频到 6 小时；原生 5 分钟探针不受影响。
  assert.strictEqual(coordinator._browserConfirmationDue(account, phone), false);
  now += 6 * 60 * 60 * 1000 - 1000;
  assert.strictEqual(coordinator._browserConfirmationDue(account, phone), false,
    '6 小时冷却期内不得拉起 Chromium');
  now += 2000;
  assert.strictEqual(coordinator._browserConfirmationDue(account, phone), true,
    '满 6 小时才允许再次 H5 确认');
});

test('cloudphone probe：手动立即重进必须清除 H5 冷却窗口', () => {
  const now = 80_000_000;
  const account = nativeAccount();
  account.stats = {
    cloudphoneKnownPhones: [],
    cloudphoneProbes: { p1: { browserNextAt: now + 6 * 60 * 60 * 1000 } },
    cloudphoneProbe: {}
  };
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [account],
    getClient: () => null,
    appendLog: () => {},
    saveConfig: () => {},
    env: { CLOUDPHONE_LIFECYCLE_MODE: 'continuous' },
    now: () => now
  });
  assert.strictEqual(coordinator.triggerNow(account.id, 'p1'), true);
  const record = coordinator._probes(account).p1;
  assert.strictEqual(record.browserNextAt, 0, '手动触发必须跳过 H5 冷却');
  assert.strictEqual(record.browserDueAt, now, '手动触发必须安排一次 H5 真实验证');
});

test('cloudphone native：查看器出画面后，H5 网页失败不得再判画面卡死', () => {
  let now = 90_000_000;
  const account = nativeAccount({ reentryIntervalSec: 300 });
  account.stats = {
    cloudphoneKnownPhones: [{ phoneId: 'p1', platformType: '1' }],
    cloudphoneProbes: {
      p1: {
        phoneId: 'p1', platformType: '1', lastOk: false, source: 'browser',
        platformConfirmed: true, streamFailCount: 3, streamFailSince: now - 3 * 60 * 60 * 1000,
        updating: true, updatingSince: now - 3 * 60 * 60 * 1000,
        browserNextAt: now + 60 * 60 * 1000, prepareProgress: '0'
      }
    },
    cloudphoneProbe: {}
  };
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [account],
    getClient: () => null,
    appendLog: () => {},
    saveConfig: () => {},
    sendNotification: () => {},
    env: { CLOUDPHONE_LIFECYCLE_MODE: 'continuous' },
    now: () => now
  });
  assert.strictEqual(coordinator.markViewerScreenOk(account, 'p1'), true);
  let record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.lastOk, true);
  assert.strictEqual(record.screenVerified, true);
  assert.strictEqual(record.platformConfirmed, true);
  assert.strictEqual(record.lastViewerOkAt, now);
  assert.strictEqual(record.streamFailCount, 0);
  assert.strictEqual(record.streamFailSince, 0);
  assert.strictEqual(record.updating, false);
  assert.strictEqual(record.browserNextAt, 0);

  // 6 小时内查看器出过画面，H5 网页即使仍显示“更新中/加载中”，也只算网页自检失败。
  now += 60 * 60 * 1000;
  coordinator._recordResult(account, account.stats.cloudphoneKnownPhones[0], {
    ok: false, source: 'browser', screenVerified: false,
    message: '云机更新中，请稍后再试；video=0x0'
  });
  record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.platformConfirmed, true, '查看器健康证据必须保留平台确认');
  assert.strictEqual(record.streamFailCount, 0, '查看器已出画面时 H5 失败不得累计画面卡死');
  assert.strictEqual(record.streamFailSince, 0);
  assert.strictEqual(record.updating, false, '查看器能出画面时不得标记平台更新中');
  assert.strictEqual(record.lastH5ErrorAt, now, 'H5 网页失败只记录为网页自检错误');
  assert.strictEqual(record.browserNextAt - now, 6 * 60 * 60 * 1000);

  const server = read('server.js');
  assert.ok(/markViewerScreenOk\(account, phoneId\)/.test(server), '查看器截图成功后必须刷新探针健康状态');
  assert.ok(/CLOUDPHONE_VIEWER_FRAME_MIN_BYTES/.test(server) && /buffer\.length >= CLOUDPHONE_VIEWER_FRAME_MIN_BYTES/.test(server), '加载页/黑屏小图不得当作真实画面健康证据');
});

test('cloudphone native：云机更新中按 10 分钟复查，不误判为画面卡死', () => {
  let now = 70_000_000;
  const account = nativeAccount({ reentryIntervalSec: 300 });
  account.stats = { cloudphoneKnownPhones: [], cloudphoneProbes: {}, cloudphoneProbe: {} };
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [account],
    getClient: () => null,
    appendLog: () => {},
    saveConfig: () => {},
    sendNotification: () => {},
    env: { CLOUDPHONE_LIFECYCLE_MODE: 'continuous' },
    now: () => now
  });
  const phone = { phoneId: 'p1', platformType: '1', lockStatus: 0 };
  coordinator._recordResult(account, phone, {
    ok: true, source: 'native', platformConfirmed: true, prepareProgress: '0', authOk: true
  });
  now += 5 * 60 * 1000;
  coordinator._recordResult(account, phone, {
    ok: false, source: 'browser', screenVerified: false,
    message: '云机更新中，请稍后再试'
  });
  let record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.updating, true);
  assert.strictEqual(record.updatingSince, now);
  assert.strictEqual(record.browserNextAt - now, 10 * 60 * 1000, '更新中必须 10 分钟后复查');
  assert.strictEqual(record.nextRetryAt - now, 5 * 60 * 1000, '更新中仍按原生 5 分钟保活');
  assert.strictEqual(record.streamFailSince, now, '更新状态从本次检测开始计时，不能沿用旧的画面失败时间');
  assert.strictEqual(record.platformConfirmed, true);

  // 原生成功不能把“更新中”误清掉；只有 H5 画面成功才清除。
  now += 5 * 60 * 1000;
  coordinator._recordResult(account, phone, {
    ok: true, source: 'native', platformConfirmed: true, prepareProgress: '0', authOk: true
  });
  record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.updating, true);

  coordinator._recordResult(account, phone, {
    ok: true, source: 'browser', screenVerified: true, wsState: 'websocket_active'
  });
  record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.updating, false);
  assert.strictEqual(record.updatingSince, 0);
  assert.strictEqual(record.streamFailCount, 0);
});

testAsync('cloudphone probe：60 分钟内只走原生 API，不启动浏览器 worker', async () => {
  const now = 50_000_000;
  const account = {
    id: 'cp_native_only',
    platform: 'cloudphone',
    name: 'native-only',
    enabled: true,
    features: { keepAlive: true },
    nativeKeepAlive: true,
    browserStorageState: '{}',
    stats: {
      cloudphoneKnownPhones: [{ phoneId: 'p1', platformType: '1' }],
      cloudphoneProbes: {
        p1: {
          phoneId: 'p1',
          lastProbeAt: now - 2 * 60 * 60 * 1000,
          lastBrowserConfirmedAt: now - 60 * 1000,
          nextRetryAt: 0
        }
      },
      cloudphoneProbe: { phonesDiscoveredAt: now - 1000 }
    }
  };
  let workerStarts = 0;
  let nativeCalls = 0;
  const client = {
    metrics: { sessionState: '' },
    process: null,
    workerRunning: false,
    startKeepAliveWorker() { workerStarts++; this.workerRunning = true; return true; },
    async stopKeepAliveWorkerAsync() { this.workerRunning = false; },
    waitForWorkerReady() { return { loginRequired: false }; },
    async listPhonesForProbe() { return { ok: true, phones: [{ phoneId: 'p1', platformType: '1' }] }; },
    async probePhoneBrowser() { throw new Error('60 分钟内不得打开浏览器'); },
    async nativeKeepAliveProbe() {
      nativeCalls++;
      return {
        ok: true, source: 'native', platformConfirmed: true,
        prepareProgress: '0', progressBeforePrepare: '0', validStatus: 'NORMAL', elapsedMs: 10
      };
    }
  };
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [account],
    getClient: () => client,
    taskGate: () => true,
    appendLog: () => {},
    saveConfig: () => {},
    sendNotification: () => {},
    env: { CLOUDPHONE_LIFECYCLE_MODE: 'hourly' },
    now: () => now,
    sleep: async () => {},
    bootId: 'boot-native-only'
  });
  await coordinator.runAccountSweep(account, 'manual');
  assert.strictEqual(workerStarts, 0, '60 分钟内只走原生，不得启动 Chromium');
  assert.strictEqual(nativeCalls, 1, '必须执行原生 prepare/auth');
  const record = account.stats.cloudphoneProbes.p1;
  assert.strictEqual(record.source, 'native');
  assert.strictEqual(record.lastOk, true);
});

test('cloudphone native：continuous 模式下的 native 账号也由协调器调度', () => {
  const account = nativeAccount();
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [account],
    getClient: () => null,
    appendLog: () => {},
    saveConfig: () => {},
    env: { CLOUDPHONE_LIFECYCLE_MODE: 'continuous' }
  });
  assert.strictEqual(coordinator.isProbeAccount(account), true);
  assert.strictEqual(coordinator.isEnabled(), true, '账号级 native 不得依赖全局 hourly');
  assert.strictEqual(coordinator.getAccountMode(account), 'native');
  const view = coordinator.getAccountView(account);
  assert.strictEqual(view.lifecycleMode, 'native');
  assert.strictEqual(view.intervalSec, 3600, 'native 默认 1 小时一次');
});

testAsync('cloudphone native：协调器 probe 不 spawn Python，且 keepalive 必须被拒绝', async () => {
  const client = new CloudPhoneClient(nativeAccount(), { probeLifecycle: true, saveConfig: () => {} });
  assert.strictEqual(client.startKeepAliveWorker({ mode: 'keepalive' }), false);
  assert.strictEqual(client.process, null);

  assert.strictEqual(client.startKeepAliveWorker({ mode: 'probe' }), true);
  assert.strictEqual(client.process, null, '原生探针不得 spawn Python 子进程');
  assert.strictEqual(client.workerRunning, true);
  const ready = await client.waitForWorkerReady(1000);
  assert.strictEqual(ready.native, true);
  assert.strictEqual(client.metrics.sessionState, 'native_ready');
  assert.strictEqual(client._headlessAllowed(), false);

  await client.stopKeepAliveWorkerAsync({ timeoutMs: 50 });
  assert.strictEqual(client.workerRunning, false);
});

test('静态：native 开关、服务端热切换与前端接线完整', () => {
  const server = stripLineComments(read('server.js'));
  const appJs = read('app/static/app.js');
  const driver = read('app/cloudphone/native_client.js');

  assert.ok(/nativeKeepAlive/.test(server), '服务端必须持久化账号级 nativeKeepAlive');
  assert.ok(/setNativeEnabled\(/.test(server), 'PUT 开关必须热切换原生驱动');
  assert.ok(/handleCloudphoneAuthRefreshed/.test(server), '登录成功必须解除 session_expired 阻断');
  assert.ok(/lifecycleMode: nativeMode \? 'native'/.test(server), '账号视图必须给出 native 模式');
  assert.ok(/changeCloudphoneNativeKeepalive/.test(appJs), '前端必须提供原生保活开关');
  assert.ok(/isCloudphoneCoordinatorMode/.test(appJs), '门禁与 viewer lease 必须识别 native');
  assert.ok(/平台已确认/.test(appJs), '原生探针徽章必须显示平台确认');
  assert.ok(!/setInterval\s*\(/.test(driver), '原生驱动不得内置第二个调度器');
});

test('cloudphone 状态：0=开机运行中，非 0=云机已关机；浏览器回退 WS', () => {
  assert.strictEqual(resolveCloudphonePowerState({ prepareProgress: '0' }), 'running');
  assert.strictEqual(resolveCloudphonePowerState({ prepareProgress: '1' }), 'stopped');
  assert.strictEqual(resolveCloudphonePowerState({ prepareProgress: '2' }), 'stopped');
  assert.strictEqual(resolveCloudphonePowerState({ prepareProgress: '3' }), 'stopped');
  assert.strictEqual(resolveCloudphonePowerState({ wsState: 'websocket_active' }), 'running');
  assert.strictEqual(resolveCloudphonePowerState({ wsState: 'websocket_idle' }), 'running');
  assert.strictEqual(resolveCloudphonePowerState({ wsState: 'closed' }), 'stopped');
  assert.strictEqual(resolveCloudphonePowerState({ phoneStatus: 'offline' }), 'stopped');
  assert.strictEqual(resolveCloudphonePowerState({}), 'unknown');

  const appJs = read('app/static/app.js');
  assert.ok(/开机运行中/.test(appJs), 'UI 必须展示“开机运行中”');
  assert.ok(/云机已关机/.test(appJs), 'UI 必须展示“云机已关机”');
  assert.ok(/powerState/.test(appJs) && /powerBadge/.test(appJs), 'UI 必须按平台开关机状态渲染徽章');
  const server = stripLineComments(read('server.js'));
  assert.ok(/resolveCloudphonePowerState\(/.test(server), '服务端必须统一计算云手机开关机状态');
  assert.ok(/powerState,/.test(server) && /probe: phoneProbe/.test(server), '账号视图必须下发每台手机的 powerState');
});

testAsync('cloudphone 调度：查看 A 账号不得暂停 B 账号的探针', async () => {
  const makeAccount = (id, user) => ({
    id,
    platform: 'cloudphone',
    name: user,
    user,
    enabled: true,
    features: { keepAlive: true },
    nativeKeepAlive: true,
    browserStorageState: 'x',
    stats: {
      cloudphoneKnownPhones: [{ phoneId: `p_${id}`, platformType: '1' }],
      cloudphoneProbes: {},
      cloudphoneProbe: { phonesDiscoveredAt: 1 }
    }
  });
  const accountA = makeAccount('cp_a', 'A');
  const accountB = makeAccount('cp_b', 'B');
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [accountA, accountB],
    getClient: () => null,
    taskGate: () => true,
    appendLog: () => {},
    saveConfig: () => {},
    env: { CLOUDPHONE_LIFECYCLE_MODE: 'continuous' },
    now: () => 1_000_000,
    sleep: async () => {}
  });
  await coordinator.pause('viewer:cp_a:view_1', { abort: true, ttlMs: 60_000 });
  assert.strictEqual(coordinator.isAccountPaused(accountA), true);
  assert.strictEqual(coordinator.isAccountPaused(accountB), false);
  const eligible = coordinator._eligibleAccounts();
  assert.ok(eligible.some(item => item.id === 'cp_b'), 'B 账号必须仍可调度');
  assert.ok(!eligible.some(item => item.id === 'cp_a'), 'A 账号查看期间必须暂停');
  coordinator.resume('viewer:cp_a:view_1');
  assert.strictEqual(coordinator.isAccountPaused(accountA), false);
});

test('cloudphone native：发现已关机并拉起必须写入可检索日志', () => {
  const logs = [];
  const account = nativeAccount();
  account.stats = { cloudphoneKnownPhones: [], cloudphoneProbes: {}, cloudphoneProbe: {} };
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [account],
    getClient: () => null,
    appendLog: (source, message, level) => logs.push({ source, message, level }),
    saveConfig: () => {},
    env: { CLOUDPHONE_LIFECYCLE_MODE: 'continuous' }
  });
  coordinator._recordResult(account, { phoneId: 'p1', platformType: '1' }, {
    ok: true,
    source: 'native',
    platformConfirmed: true,
    screenVerified: false,
    validStatus: 'NORMAL',
    prepareStatus: '1',
    prepareProgress: '0',
    progressBeforePrepare: '1',
    authOk: true,
    elapsedMs: 12000
  });
  assert.ok(
    logs.some(item => item.message.includes('检测到云机已关机')),
    '日志必须明确记录“已关机 -> 原生 API 拉起”，便于事后检索'
  );
});

test('静态：云手机「打开」独立窗口复用 JPEG 画面与输入转发', () => {
  const server = read('server.js');
  const appJs = read('app/static/app.js');
  const cpStart = appJs.indexOf("if (acc.platform === 'cloudphone') {");
  const cpEnd = appJs.indexOf('if (isEcloud)', cpStart);
  const cpCard = appJs.slice(cpStart, cpEnd);
  assert.ok(
    /launchCloudphoneWebView\('\$\{acc\.id\}', '\$\{pid\}'\)/.test(cpCard),
    '每台云手机必须提供「打开」按钮'
  );
  assert.ok(/🚀 打开/.test(cpCard), '打开按钮文案必须与天翼云电脑一致');
  assert.ok(/function launchCloudphoneWebView/.test(appJs), '必须实现独立窗口打开函数');
  assert.ok(/\/cloudphone-view\?/.test(appJs), '打开函数必须指向独立画面窗口');

  const routeStart = server.indexOf("if (pathname === '/cloudphone-view')");
  assert.ok(routeStart > 0, '服务端必须提供 /cloudphone-view 页面');
  const routeEnd = server.indexOf('// 1. 静态资源', routeStart);
  const block = server.slice(routeStart, routeEnd > routeStart ? routeEnd : routeStart + 16000);
  assert.ok(/canUserAccessAccount\(session, account\)/.test(block), '独立画面窗口必须校验账号权限');
  assert.ok(/cloudphone\/screen/.test(block), '画面窗口必须复用云手机 JPEG 画面接口');
  assert.ok(/cloudphone\/input/.test(block), '画面窗口必须复用云手机输入转发接口');
  assert.ok(
    /cloudphone\/viewer\/start/.test(block) && /cloudphone\/viewer\/stop/.test(block),
    '画面窗口必须管理临时查看租约'
  );
});

testAsync('cloudphone native：viewer 预取原生会话并注入侧车直接 player.open', async () => {
  const account = nativeAccount();
  const fetchImpl = async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('/user/instance/auth')) {
      return fakeResponse(200, okEnvelope({
        deviceToken: 'dt-view',
        resource: {
          deviceId: 'box-1',
          roomSession: 'room-1',
          token: 'rt-1',
          rtc: { iceSignaling: { signaling_url: 'https://sig.example' } }
        }
      }));
    }
    return fakeResponse(200, okEnvelope({}));
  };
  const client = new CloudPhoneClient(account, { probeLifecycle: true, saveConfig: () => {} });
  client.native = new nativeClient.CloudphoneNativeClient({ account, fetchImpl, saveConfig: () => {} });
  const session = await client.fetchNativeViewerSession('p1', '1');
  assert.ok(session, '必须能预取原生 viewer 会话');
  assert.strictEqual(session.boxid, 'box-1');
  assert.strictEqual(session.token, 'dt-view');
  assert.strictEqual(session.roomsession, 'room-1');
  assert.strictEqual(session.signaling_url, 'https://sig.example');

  const clientSource = read('app/cloudphone/web_keepalive_client.js');
  assert.ok(/fetchNativeViewerSession/.test(clientSource), '客户端必须提供原生 viewer 会话预取');
  assert.ok(/nativeSession:\s*nativeSession/.test(clientSource), '启动参数必须把预取会话传给侧车');
  const coordinator = read('app/tasks/cloudphone_probe.js');
  assert.ok(/fetchNativeViewerSession\(targetPhoneId/.test(coordinator), '查看会话启动前必须预取原生 auth');
  const worker = read('app/cloudphone/web_keepalive.py');
  assert.ok(
    /build_viewer_native_open_js/.test(worker) && /CLOUDPHONE_NATIVE_OPEN/.test(worker),
    '侧车必须支持用预取会话直接 player.open'
  );
  assert.ok(/nativeSession/.test(worker), '侧车必须接收原生预取会话');
});

test('cloudphone viewer：H5 getAuthParams 时序竞态必须有看门狗重试', () => {
  const worker = read('app/cloudphone/web_keepalive.py');
  assert.ok(/VIEWER_AUTH_WATCHDOG_JS/.test(worker), '必须定义 viewer 看门狗');
  assert.ok(
    /mode == "viewer"[\s\S]{0,600}add_init_script\(VIEWER_AUTH_WATCHDOG_JS\)/.test(worker),
    'viewer 模式必须注入看门狗'
  );
  const wdStart = worker.indexOf('VIEWER_AUTH_WATCHDOG_JS = r"""');
  const wdEnd = worker.indexOf('"""', wdStart + 30);
  const watchdog = worker.slice(wdStart, wdEnd > wdStart ? wdEnd : wdStart + 3000);
  assert.ok(/getAuthParams/.test(watchdog), '看门狗必须补调 getAuthParams');
  assert.ok(
    /state === 'new'/.test(watchdog) && /state === 'playing'/.test(watchdog),
    '看门狗只能在 player 仍为 new 时重试，playing 后必须停止'
  );
  assert.ok(!/checkStatus/.test(watchdog), '看门狗不得调用 checkStatus（会把已 playing 的会话当成其他渠道进入）');
  assert.ok(
    /for goto_attempt in range\(3\)/.test(worker) && /goto retry/.test(worker),
    '平台页面 ERR_TIMED_OUT 时侧车必须重试导航，不能第一次超时就退出'
  );
  const coordinator = read('app/tasks/cloudphone_probe.js');
  assert.ok(
    /Math\.max\(this\.config\.workerReadyTimeoutMs, this\.config\.readyTimeoutMs\)/.test(coordinator),
    'viewer 就绪等待必须覆盖 3 次导航重试'
  );
});

test('cloudphone viewer：WS 仍在时的连接异常弹窗必须自动点重试', () => {
  const worker = read('app/cloudphone/web_keepalive.py');
  assert.ok(/CONNECTION_ERROR_RETRY_SELECTORS/.test(worker), '必须定义重试优先选择器');
  assert.ok(
    /try_dismiss_connection_error\(page, prefer_retry=True\)/.test(worker),
    'WS 仍在时必须优先点「重试」，而不是只关闭弹窗'
  );
  assert.ok(
    /dialogRetries/.test(worker) && /dialogReported/.test(worker),
    '自动重试必须有次数上限与一次性上报，避免 viewer 循环点击'
  );
  assert.ok(/action="retry"/.test(worker), '必须记录 connection_error_dialog retry 事件');
});

testAsync('cloudphone native：列表二次清洗不得丢失规格/型号', async () => {
  const client = new CloudPhoneClient(nativeAccount(), { probeLifecycle: true, saveConfig: () => {} });
  client.listPhones = async () => ({
    ok: true,
    message: '',
    phones: [{
      phoneId: 'p1',
      phoneName: '云手机专业版',
      specification: { name: '专业版' },
      setMeal: { title: '旗舰版' },
      attributes: [{ name: 'CPU', code: 'CPU', value: '4核' }],
      endTime: '2026-12-01',
      orderType: 'TRY'
    }]
  });
  const result = await client.listPhonesForProbe();
  assert.strictEqual(result.phones[0].attributes[0].value, '4核', '规格不能被二次清洗丢掉');
  assert.strictEqual(result.phones[0].specification.name, '专业版');
  assert.strictEqual(result.phones[0].orderType, 'TRY');
});

// ============================================================================
// 组 · 管理员独立页面（2026-10-30 用户要求：“全局系统与平台调度”和“平台用户与配额管理”各自单独一页）
// ----------------------------------------------------------------------------
test('管理员独立页面：/settings 与 /users 复用 SPA 外壳，且不再使用模态框', () => {
  const serverJs = read('server.js');
  const html = read('app/static/index.html');
  const appJs = read('app/static/app.js');

  assert.ok(
    /pathname === '\/settings' \|\| pathname === '\/users'/.test(serverJs),
    '服务器必须识别 /settings 与 /users 两个独立页面路由'
  );
  // 只截取独立页面分支本身，避免根路由的 serveStatic 让断言假通过。
  const adminRouteStart = serverJs.indexOf('isAdminPagePath');
  const adminRouteEnd = serverJs.indexOf("if (pathname === '/' || pathname === '/index.html')", adminRouteStart);
  const adminRoute = adminRouteStart >= 0 && adminRouteEnd > adminRouteStart
    ? serverJs.slice(adminRouteStart, adminRouteEnd)
    : '';
  assert.ok(
    /serveStatic\(res, path\.join\(STATIC_DIR, 'index\.html'\), 'text\/html'\)/.test(adminRoute),
    '独立页面分支必须自己返回 index.html 外壳'
  );
  assert.ok(/pathname === '\/settings\/'/.test(adminRoute), '独立页面路由必须兼容尾部斜杠');
  assert.ok(/id="page-settings"/.test(html), '必须存在「全局系统与平台调度」独立页面容器');
  assert.ok(/id="page-users"/.test(html), '必须存在「平台用户与配额管理」独立页面容器');
  assert.ok(!/id="settings-modal"/.test(html), '全局系统设置不得再使用模态框');
  assert.ok(!/id="admin-users-modal"/.test(html), '用户与配额管理不得再使用模态框');
  assert.ok(/id="admin-users-search"/.test(html), '独立用户页必须保留用户名搜索框');
  // 【2026-10-30】注册用户固定三项配额 0：设置页的默认配额输入框必须移除。
  assert.ok(!/id="set-default-cloudphone-quota"/.test(html), '设置页默认云手机配额必须移除');
  assert.ok(!/id="set-default-migu-quota"/.test(html), '设置页默认咪咕配额必须移除');
  assert.ok(/id="admin-users-tbody"/.test(html), '独立用户页必须保留用户表格容器');

  assert.ok(/function currentPageFromPath\(\)/.test(appJs), '必须按 pathname 解析当前页面');
  assert.ok(/function navigateToPage\(/.test(appJs), '必须提供页面导航函数');
  assert.ok(/function syncPageAfterAuth\(\)/.test(appJs), '登录态确认后必须校正管理员页面访问');
  assert.ok(/async function loadSettingsForm\(\)/.test(appJs), '设置加载逻辑必须拆为页面加载函数');
  assert.ok(/async function loadAdminUsers\(\)/.test(appJs), '用户列表加载逻辑必须拆为页面加载函数');
  assert.ok(
    /function openSettingsModal\(\) \{\n\s*navigateToPage\("settings"\);/.test(appJs),
    '旧设置入口必须转发到 /settings 独立页面'
  );
  assert.ok(
    /function openAdminUsersModal\(\) \{\n\s*navigateToPage\("users"\);/.test(appJs),
    '旧用户管理入口必须转发到 /users 独立页面'
  );

  // 删除弹窗节点后若仍调用 openModal(已删除 id) 会直接抛 null 异常。
  assert.ok(!/openModal\("settings-modal"\)/.test(appJs), '不得再打开已删除的设置模态框');
  assert.ok(!/openModal\("admin-users-modal"\)/.test(appJs), '不得再打开已删除的用户管理模态框');
  // 登录态确认前不得展示管理员页外壳。
  assert.ok(
    /const canReveal = \(!ADMIN_PAGES\.has\(page\) \|\| isCurrentUserAdmin\(\)\)/.test(appJs),
    '管理员页面必须在确认管理员身份后才允许展示'
  );
  assert.ok(/function syncDocumentTitle\(/.test(appJs), '标签页标题必须跟随当前页面');
  assert.ok(
    /if \(!settingsFormLoaded\) \{[\s\S]{0,120}?请稍候再保存/.test(appJs),
    '设置表单未加载完成前必须拒绝保存'
  );
  assert.ok(/setSettingsSaveEnabled\(false\)/.test(appJs), '加载期间必须禁用保存按钮');

  // 结构完整性：重复 id 与 div 配平（历史上的多余 </div> 会被这些断言拦下）。
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
  assert.strictEqual(new Set(ids).size, ids.length, 'index.html 不得出现重复 id');
  const divOpens = (html.match(/<div\b/g) || []).length;
  const divCloses = (html.match(/<\/div>/g) || []).length;
  assert.strictEqual(divOpens, divCloses, 'index.html 的 div 标签必须配平');
});

test('cloudphone：新建账号默认走 H5 巡检，原生保活为显式 opt-in', () => {
  const server = read('server.js');
  const appJs = read('app/static/app.js');
  assert.ok(
    /nativeKeepAlive: false,[\s\S]{0,200}stats: \{ keepAliveStatus: 'offline' \}/.test(server),
    '新建云手机账号默认必须走浏览器 H5 巡检（进入云机内部才算成功）'
  );
  assert.ok(
    /a\.nativeKeepAlive === undefined[\s\S]{0,160}a\.nativeKeepAlive = false/.test(server),
    '历史/未显式配置的云手机账号必须迁移为 H5 巡检'
  );
  assert.ok(
    /sameName\.nativeKeepAlive = false/.test(server),
    '复用未完成登录的同名账号时也必须走 H5 巡检'
  );
  assert.ok(
    !/浏览器保活参数/.test(appJs) && !/云手机浏览器保活监视/.test(appJs),
    '云手机卡片不得再暴露浏览器保活界面'
  );
  assert.ok(
    /📱 云手机原生保活监视/.test(appJs),
    '监视区标题必须固定为原生保活'
  );
});

testAsync('cloudphone 调度：混合巡检共用浏览器锁，残留租约自动释放', async () => {
  const account = {
    id: 'cp_x',
    platform: 'cloudphone',
    name: 'x',
    enabled: true,
    features: { keepAlive: true },
    nativeKeepAlive: true,
    browserStorageState: 'x',
    stats: {}
  };
  let released = false;
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [account],
    getClient: () => ({ process: null, workerRunning: false }),
    appendLog: () => {},
    saveConfig: () => {},
    env: { CLOUDPHONE_LIFECYCLE_MODE: 'continuous' },
    now: () => 1000
  });
  coordinator.viewerLeases.set('s1', {
    accountId: 'cp_x',
    sessionId: 's1',
    mode: 'viewer',
    lastActivity: 1000,
    release: () => { released = true; }
  });
  coordinator.pauseReasons.set('viewer:cp_x:s1', { expiresAt: 999999, abort: true });
  await coordinator._housekeeping();
  assert.strictEqual(coordinator.viewerLeases.size, 0, 'worker 已退出的查看租约必须被清理');
  assert.strictEqual(released, true, '清理租约必须释放全局 worker 锁');
  assert.strictEqual(coordinator.pauseReasons.has('viewer:cp_x:s1'), false, '清理后必须恢复该账号调度');

  const src = read('app/tasks/cloudphone_probe.js');
  assert.ok(
    /kind: 'probe'[\s\S]{0,120}timeoutMs: this\.config\.lockTimeoutMs/.test(src),
    '混合巡检必须共用全局浏览器 worker 锁'
  );
  assert.ok(
    /startKeepAliveWorker\(\{ mode: 'probe', forceBrowser: true \}\)/.test(src),
    '即使账号勾选原生保活，也必须强制拉起浏览器 H5 巡检'
  );
  assert.ok(
    /nativeKeepAliveProbe/.test(src) && /probePhoneBrowser/.test(src),
    '混合巡检必须同时执行原生 API 补充保活和浏览器进入确认'
  );
});

testAsync('cloudphone 查看：同一账号重复打开必须复用存活租约', async () => {
  const account = {
    id: 'cp_v',
    platform: 'cloudphone',
    name: 'v',
    enabled: true,
    features: { keepAlive: true },
    nativeKeepAlive: true,
    browserStorageState: 'x',
    stats: {}
  };
  const client = {
    process: null,
    workerRunning: true,
    workerMode: 'viewer',
    stopKeepAliveWorkerAsync: async () => {}
  };
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [account],
    getClient: () => client,
    appendLog: () => {},
    saveConfig: () => {},
    env: { CLOUDPHONE_LIFECYCLE_MODE: 'continuous' },
    now: () => 1000
  });
  coordinator.viewerLeases.set('s-existing', {
    accountId: 'cp_v',
    phoneId: 'p1',
    mode: 'viewer',
    sessionId: 's-existing',
    lastActivity: 900,
    expiresAt: 2000,
    release: () => {}
  });
  coordinator.pauseReasons.set('viewer:cp_v:s-existing', { expiresAt: 2000, abort: true });
  const result = await coordinator.openViewer('cp_v', { phoneId: 'p1', mode: 'viewer' });
  assert.strictEqual(result.reused, true, '重复打开必须复用已存活的查看会话');
  assert.strictEqual(result.sessionId, 's-existing');
  assert.strictEqual(coordinator.viewerLeases.size, 1, '不得累积新的 viewer 租约');

  const src = read('app/tasks/cloudphone_probe.js');
  assert.ok(/_safeHousekeeping/.test(src), 'housekeeping 必须能在巡检运行中清理死租约');
  assert.ok(/while \(this\.mutex\.isHeld\(\)\)/.test(src), '_waitForIdle 只等浏览器 worker 锁，不等 native 巡检');
});

testAsync('cloudphone 查看：不同账号的查看器不互相阻塞全局锁', async () => {
  const makeAccount = id => ({
    id,
    platform: 'cloudphone',
    name: id,
    enabled: true,
    features: { keepAlive: true },
    nativeKeepAlive: true,
    browserStorageState: 'x',
    stats: {}
  });
  const accountA = makeAccount('cp_a');
  const accountB = makeAccount('cp_b');
  const clients = {};
  for (const id of ['cp_a', 'cp_b']) {
    clients[id] = {
      process: null,
      workerRunning: false,
      startKeepAliveWorker: () => true,
      waitForWorkerReady: async () => ({ ok: true }),
      selectPhone: async () => {},
      stopKeepAliveWorkerAsync: async () => {}
    };
  }
  const coordinator = new CloudphoneProbeCoordinator({
    getAccounts: () => [accountA, accountB],
    getClient: acc => clients[acc.id],
    appendLog: () => {},
    saveConfig: () => {},
    env: { CLOUDPHONE_LIFECYCLE_MODE: 'continuous' },
    now: () => 1000
  });
  // A 账号的查看器仍占着全局 worker 锁，B 账号的查看器不得排队等待。
  const releaseGlobal = await coordinator.mutex.acquire({
    kind: 'viewer',
    accountId: 'cp_a',
    timeoutMs: 1000
  });
  const result = await coordinator.openViewer('cp_b', { phoneId: 'p1', mode: 'viewer' });
  assert.ok(result && result.sessionId, 'B 账号查看器必须能直接打开');
  assert.strictEqual(coordinator.viewerLeases.size, 1);
  releaseGlobal();
});

test('cloudphone：多台云手机列表与原生保活监视默认展开且可折叠', () => {
  const appJs = read('app/static/app.js');
  assert.ok(/const multiPhone = phones\.length > 1/.test(appJs), '只在多台时启用折叠');
  assert.ok(
    /isDetailsOpen\(acc\.id, 'cp-phones-v2', true\)/.test(appJs),
    '多台云手机列表必须默认展开'
  );
  assert.ok(
    /saveDetailsState\('\$\{acc\.id\}', 'cp-phones-v2', this\.open\)/.test(appJs),
    '折叠状态必须按账号持久化'
  );
  assert.ok(
    /isDetailsOpen\(acc\.id, 'cp-monitor-v2', true\)/.test(appJs),
    '云手机原生保活监视必须默认展开'
  );
  assert.ok(
    /saveDetailsState\('\$\{acc\.id\}', 'cp-monitor-v2', this\.open\)/.test(appJs),
    '监视区折叠状态必须按账号持久化'
  );
  assert.ok(/点击收起\/展开/.test(appJs), '必须显示点击收起/展开提示');
});

// ============================================================================
// 组 30 · VIP / SVIP 会员制
// ============================================================================
group('组 30 · VIP/SVIP 会员制（等级 / 到期 / 平台准入 / 注册默认值）');

const MEMBER_NOW = Date.parse('2026-10-30T12:00:00.000Z');
const mkMember = (level, expiresAt = null, role = 'user') => ({ id: 'u1', role, membership: { level, expiresAt } });

test('VIP 仅覆盖天翼云 / 移动爱家 / 移动公众', () => {
  const u = mkMember('vip', '2099-01-01T00:00:00.000Z');
  for (const p of ['ctyun', 'ydpc', 'ecloud']) {
    assert.strictEqual(membership.canUsePlatform(u, p, MEMBER_NOW).allowed, true, `VIP 应可用 ${p}`);
  }
  for (const p of ['cloudphone', 'migu']) {
    const gate = membership.canUsePlatform(u, p, MEMBER_NOW);
    assert.strictEqual(gate.allowed, false, `VIP 不应可用 ${p}`);
    assert.strictEqual(gate.required, 'svip');
    assert.ok(/SVIP/.test(gate.reason), '拒绝原因必须说明需要 SVIP');
  }
});

test('SVIP 覆盖全部五个平台', () => {
  const u = mkMember('svip', '2099-01-01T00:00:00.000Z');
  for (const p of ['ctyun', 'ydpc', 'ecloud', 'cloudphone', 'migu']) {
    assert.strictEqual(membership.canUsePlatform(u, p, MEMBER_NOW).allowed, true, `SVIP 应可用 ${p}`);
  }
});

test('无会员：五个平台全部禁止', () => {
  const u = mkMember('none');
  for (const p of ['ctyun', 'ydpc', 'ecloud', 'cloudphone', 'migu']) {
    assert.strictEqual(membership.canUsePlatform(u, p, MEMBER_NOW).allowed, false, `无会员不应可用 ${p}`);
  }
  assert.deepStrictEqual(membership.allowedPlatforms(u, MEMBER_NOW), []);
});

test('到期边界：now >= expiresAt 即失效', () => {
  assert.strictEqual(membership.getEffectiveLevel(mkMember('vip', '2026-10-30T12:00:00.000Z'), MEMBER_NOW), 'none');
  assert.strictEqual(membership.getEffectiveLevel(mkMember('vip', '2026-10-30T12:00:00.001Z'), MEMBER_NOW), 'vip');
});

test('永久会员：expiresAt=null 永不过期', () => {
  const u = mkMember('svip', null);
  assert.strictEqual(membership.getEffectiveLevel(u, MEMBER_NOW), 'svip');
  assert.strictEqual(membership.getMembershipView(u, MEMBER_NOW).permanent, true);
  assert.strictEqual(membership.getMembershipView(u, MEMBER_NOW).daysLeft, null);
});

test('管理员永久 SVIP，完全豁免 membership 字段', () => {
  const admin = { id: 'u_admin', role: 'admin' };
  assert.strictEqual(membership.getEffectiveLevel(admin, MEMBER_NOW), 'svip');
  assert.strictEqual(membership.canUsePlatform(admin, 'migu', MEMBER_NOW).allowed, true);
  assert.strictEqual(membership.getMembershipView(admin, MEMBER_NOW).permanent, true);
});

test('账号闸门：按 ownerId 解析并拒绝超出等级的平台', () => {
  const users = [{ id: 'u1', role: 'user', membership: { level: 'vip', expiresAt: null } }];
  const ctyun = { id: 'a1', ownerId: 'u1', platform: 'ctyun' };
  const migu = { id: 'a2', ownerId: 'u1', platform: 'migu' };
  assert.strictEqual(membership.getAccountGate(ctyun, users, MEMBER_NOW).allowed, true);
  const gate = membership.getAccountGate(migu, users, MEMBER_NOW);
  assert.strictEqual(gate.allowed, false);
  assert.strictEqual(gate.required, 'svip');
});

test('账号闸门：到期用户的账号全部冻结', () => {
  const users = [{ id: 'u1', role: 'user', membership: { level: 'svip', expiresAt: '2026-10-30T11:59:59.000Z' } }];
  const acc = { id: 'a1', ownerId: 'u1', platform: 'ctyun' };
  const gate = membership.getAccountGate(acc, users, MEMBER_NOW);
  assert.strictEqual(gate.allowed, false);
  assert.strictEqual(gate.level, 'none');
  assert.ok(/会员已到期/.test(gate.reason));
});

test('账号闸门：历史无 ownerId 账号按管理员口径放行', () => {
  assert.strictEqual(membership.getAccountGate({ id: 'legacy', platform: 'migu' }, [], MEMBER_NOW).allowed, true);
});

test('normalizeUpdate：extendDays 从较晚者顺延，续费不会缩短', () => {
  const current = { level: 'vip', expiresAt: '2026-11-10T00:00:00.000Z' };
  const r = membership.normalizeUpdate({ level: 'vip', extendDays: 30 }, current, MEMBER_NOW);
  assert.strictEqual(r.expiresAt, new Date(Date.parse('2026-11-10T00:00:00.000Z') + 30 * 86400000).toISOString());

  const expired = { level: 'vip', expiresAt: '2026-10-01T00:00:00.000Z' };
  const r2 = membership.normalizeUpdate({ level: 'vip', extendDays: 30 }, expired, MEMBER_NOW);
  assert.strictEqual(r2.expiresAt, new Date(MEMBER_NOW + 30 * 86400000).toISOString());
});

test('normalizeUpdate：非法等级拒绝；none 强制清空到期时间', () => {
  assert.ok(membership.normalizeUpdate({ level: 'gold' }).error);
  assert.deepStrictEqual(membership.normalizeUpdate({ level: 'none', expiresAt: '2099-01-01T00:00:00.000Z' }), { level: 'none', expiresAt: null });
});

test('注册用户固定为普通用户 + 三项配额 0 + 无会员（忽略历史默认配额设置）', () => {
  const cfg = {
    users: [{ id: 'u_admin', username: 'admin', passwordHash: 'x', role: 'admin', maxQuota: 999, maxCloudphoneQuota: 999, maxMiguQuota: 999 }],
    accounts: [],
    settings: { allowRegistration: true, defaultQuota: 5, defaultCloudphoneQuota: 3, defaultMiguQuota: 2 }
  };
  const mgr = new AuthManager({ config: cfg, saveConfig: () => {}, sessionStore: null });
  const r = mgr.register('newbie1', 'secret123');
  assert.strictEqual(r.success, true, r.error);
  assert.strictEqual(r.user.role, 'user');
  assert.strictEqual(r.user.maxQuota, 0);
  assert.strictEqual(r.user.maxCloudphoneQuota, 0);
  assert.strictEqual(r.user.maxMiguQuota, 0);
  assert.strictEqual(r.user.membership.level, 'none');
  assert.strictEqual(r.user.membership.active, false);
});

// ============================================================================
// 组 30.1 · 注册用户名/密码规则（2026-11-26 用户要求）
// ----------------------------------------------------------------------------
// 契约：注册用户名与密码仅允许大写/小写字母和数字；大写与小写算同一类（字母），
//       必须同时包含字母和数字；中文、空格、特殊符号一律拒绝。
//       规则仅作用于注册，不改变已有账号登录与修改密码。
// ============================================================================
test('注册用户名/密码规则：仅字母+数字，禁止特殊符号/中文/空格，仅注册生效', () => {
  const cfg = {
    users: [{ id: 'u_admin', username: 'admin', passwordHash: 'x', role: 'admin', maxQuota: 999, maxCloudphoneQuota: 999, maxMiguQuota: 999 }],
    accounts: [],
    settings: { allowRegistration: true }
  };
  const mgr = new AuthManager({ config: cfg, saveConfig: () => {}, sessionStore: null });

  const badValues = [
    ['plainlower', '纯小写字母（无数字）'],
    ['12345678', '纯数字（无字母）'],
    ['!!!@@@###', '纯特殊符号'],
    ['abc123!', '包含特殊符号'],
    ['Abc-987', '包含特殊符号'],
    ['Abc_987', '包含特殊符号'],
    ['User 123', '包含空格'],
    ['用户123', '包含中文']
  ];

  // 用户名沿用同一规则：默认密码合法，确保失败原因来自用户名。
  badValues.forEach(([name, why]) => {
    const r = mgr.register(name, 'Abc987');
    assert.strictEqual(r.success, false, `${why}的用户名必须被拒绝: ${name}`);
    assert.ok(/用户名/.test(r.error), `用户名拒绝说明必须点名用户名: ${r.error}`);
  });

  // 密码沿用同一规则：默认用户名合法，确保失败原因来自密码。
  badValues.forEach(([pwd, why], i) => {
    const r = mgr.register(`baduser${i}`, pwd);
    assert.strictEqual(r.success, false, `${why}的密码必须被拒绝: ${pwd}`);
    assert.ok(/密码/.test(r.error), `密码拒绝说明必须点名密码: ${r.error}`);
  });

  const ok = mgr.register('User123', 'Abc987');
  assert.strictEqual(ok.success, true, ok.error);
  const dup = mgr.register('User123', 'Abc987');
  assert.strictEqual(dup.success, false, '用户名重复仍应拒绝');
  assert.strictEqual(dup.code, 'USERNAME_EXISTS', '用户名重复必须返回可识别的错误码');

  const upper = mgr.register('GOODUser2', 'ABC987');
  assert.strictEqual(upper.success, true, `大小写字母 + 数字必须注册成功: ${upper.error || ''}`);
  const lower = mgr.register('lowercase3', 'abc987');
  assert.strictEqual(lower.success, true, `纯小写字母 + 数字必须注册成功: ${lower.error || ''}`);

  const html = read('app/static/login.html');
  assert.ok(/id="pwd-hint"/.test(html), '注册界面必须展示用户名/密码规则说明');
  assert.ok(/账号规则/.test(html) && /注册必读/.test(html), '注册界面必须有醒目的账号规则卡片');
  assert.ok(/字母 \+ 数字/.test(html), '规则必须写明字母与数字均需出现');
  assert.ok(/仅 A-Z a-z 0-9/.test(html), '规则必须写明仅允许大小写字母和数字');
  assert.ok(/禁止中文 \/ 空格 \/ 符号/.test(html), '规则必须明确禁止中文/空格/特殊符号');
  assert.ok(/User123/.test(html) && /Abc987/.test(html), '说明文案必须给出合法示例');

  // 【2026-11-26 用户补充】用户名或密码不合规时必须显式提示并高亮对应输入框，
  // 不能只在表单底部显示一行不显眼的文字。
  const loginJs = read('app/static/login.js');
  assert.ok(loginJs.includes('showFieldError') && loginJs.includes('markFieldInvalid'),
    '注册规则错误必须定位对应输入框');
  assert.ok(/showFieldError\(usernameEl, userError\)/.test(loginJs), '用户名不合规必须提示在用户名字段');
  assert.ok(/showFieldError\(passwordEl, pwdError\)/.test(loginJs), '密码不合规必须提示在密码字段');
  assert.ok(/该用户名已存在/.test(loginJs), '用户名重复必须给出明确文案');
  assert.ok(loginJs.includes('input-invalid'), '不合规的输入框必须加错误高亮');
  const css = read('app/static/style.css');
  assert.ok(/\.form-control\.input-invalid/.test(css), '必须为不合规输入框提供醒目的红色边框样式');
  assert.ok(/#form-tip\s*\{[^}]*color:\s*var\(--danger\)\s*!important/.test(css), '表单错误提示必须覆盖弱化灰色，显示为红色');

  const appJs = read('app/static/app.js');
  assert.ok(/escapeJsString\(u\.username\)/.test(appJs), '用户名进入内联 onclick 前必须做 JS 转义');
});

test('存量用户迁移：缺少 membership 时补 SVIP 永久', () => {
  const cfg = {
    users: [{ id: 'u_admin', username: 'admin', passwordHash: 'x', role: 'admin', maxQuota: 999, maxCloudphoneQuota: 999, maxMiguQuota: 999 },
            { id: 'u_old', username: 'old', passwordHash: 'x', role: 'user', maxQuota: 2, maxCloudphoneQuota: 1, maxMiguQuota: 1 }],
    accounts: [],
    settings: {}
  };
  const mgr = new AuthManager({ config: cfg, saveConfig: () => {}, sessionStore: null });
  const old = cfg.users.find(u => u.id === 'u_old');
  assert.strictEqual(old.membership.level, 'svip');
  assert.strictEqual(old.membership.expiresAt, null);
});

test('服务端：resolveTaskEnabled 接入会员闸门', () => {
  assert.ok(/function\s+memberGate\s*\(/.test(server), 'server.js 必须定义 memberGate');
  assert.ok(/const memberAccess = memberGate\(account\)/.test(server), 'resolveTaskEnabled 必须调用 memberGate');
});

test('服务端：五个添加账号入口都做平台会员校验', () => {
  for (const p of ['ctyun', 'ydpc', 'ecloud', 'cloudphone', 'migu']) {
    assert.ok(
      new RegExp(`rejectIfPlatformUnavailable\\(res, (?:currentUser|qrUser), '${p}'\\)`).test(server),
      `添加 ${p} 账号前必须做会员平台校验`
    );
  }
});

test('服务端：GET /api/accounts 不会为冻结账号重新拉起保活', () => {
  assert.ok(/const accountAccess = memberGate\(acc\);/.test(server), '账号列表接口必须过会员闸门');
  assert.ok(/if \(!accountAccess\.allowed\) \{[\s\S]{0,160}client\.stopKeepAliveWorker\(\)/.test(server),
    '冻结账号在列表接口里必须停止 worker，而不是重新拉起');
});

test('服务端：开关 / 开机 / 设备绑定 / 导入等重启保活路径不得绕过会员闸门', () => {
  assert.ok(/const canAutomateThisAccount = memberGate\(acc\)\.allowed;/.test(server),
    '功能开关接口重启保活前必须过会员闸门');
  assert.ok(/if \(memberGate\(newAcc\)\.allowed\) \{[\s\S]{0,80}const client = getClient\(newAcc\)/.test(server),
    '导入账号不得为冻结平台拉起保活');
  assert.ok(/if \(memberGate\(acc\)\.allowed\) client\.startKeepAliveWorker\(\);/.test(server),
    '设备绑定成功后只能在会员允许时恢复保活');
  assert.ok(/if \(isRunning && memberGate\(this\.account\)\.allowed/.test(server),
    '“检测到已开机”自愈逻辑不得为冻结账号重开保活');
  assert.ok(server.includes('\\/power\\/[^/]+$'), '电源操作必须纳入冻结路由拦截');
});

test('调度器：taskGate / heartbeat / 分项 Cron 均接入会员闸门', () => {
  assert.ok(/if \(!this\.memberGate\(acc\)\) return false;/.test(scheduler), 'taskGate 首行必须过会员闸门');
  assert.ok(/this\.membershipSweep\(\);/.test(scheduler), 'heartbeatTick 必须执行会员巡检');
  assert.ok(/filter\(a => a\.enabled && this\.memberGate\(a\)\)/.test(scheduler), '分项 Cron 账号必须过会员闸门');
});

test('调度器：会员巡检每轮收敛停机，续费后恢复启动', () => {
  let allowed = false;
  const stopped = [];
  const started = [];
  const s = new TaskScheduler({
    getAccounts: () => [{ id: 'a1', ownerId: 'u1', platform: 'ctyun', enabled: true, features: { keepAlive: true } }],
    getSettings: () => ({}),
    getClient: () => ({ workerRunning: false }),
    appendLog: () => {},
    sendNotification: () => {},
    saveConfig: () => {},
    probeCoordinator: {},
    getMemberGate: () => ({ allowed }),
    stopAccountAutomation: acc => stopped.push(acc.id),
    startAccountAutomation: acc => started.push(acc.id)
  });
  s.membershipSweep();
  s.membershipSweep();
  // 冻结期间每轮都尝试停止：防止“冻结后又被重新登录/手动操作拉起”的 worker 逃逸。
  assert.deepStrictEqual(stopped, ['a1', 'a1']);
  assert.deepStrictEqual(started, []);

  allowed = true;
  s.membershipSweep();
  assert.deepStrictEqual(started, ['a1'], '续费/升级后必须重新拉起自动化');
});

test('前端：用户页提供会员等级 / 到期时间列，注册不再暴露默认配额开关', () => {
  const html = read('app/static/index.html');
  assert.ok(/<th>会员等级<\/th>/.test(html), '用户表必须有会员等级列');
  assert.ok(/<th>到期时间<\/th>/.test(html), '用户表必须有到期时间列');
  assert.ok(!/id="set-default-quota"/.test(html), '默认配额开关必须移除（注册固定 0）');
});

// ============================================================================
// 组 61 · 咪咕原生控制通道（2026-11-01 实测，保活只能靠真实输入）
// ----------------------------------------------------------------------------
// 实测结论：union-access 心跳 + command 37 续期正常，平台仍然会在 1.5~2.3 小时后
// 下发 code=4000 flow inactive timeout。只有"真实输入事件"才能续命。
// 本组把三条踩过的坑固化成断言：
//   1) KeyClick 帧必须与抓包逐字节一致（字段位置错一位，客户机就收不到按键）；
//   2) 端口必须由会话推送的 forwardPort 段推出（launch=+4，信令=+15）；
//   3) /launch 的 forwardIp 必须是本机当前公网 IP，且会话 id 必须来自当前推送。
// ============================================================================
group('组 61 · 咪咕原生控制通道（2026-11-01 实测）');

test('咪咕原生控制：KeyClick 帧与抓包逐字节一致', () => {
  const frame = miguNativeControl.buildKeyFrame({
    action: 3, keyCode: 0x52, seq: 256, seq2: 2, timestampMs: 3475778
  });
  assert.strictEqual(frame.length, 34, 'KeyClick 帧固定 34 字节');
  assert.strictEqual(
    frame.toString('hex'),
    '06021e001a0000000000000a03000000015200000000000000020002bc9200350942',
    '帧结构必须与 SDK 抓包一致（类型 0x0206 / KeyClick 0x0a / 序号 / 虚拟键码 / 大端时间戳）'
  );
  const up = miguNativeControl.buildKeyFrame({
    action: 4, keyCode: 0xa0, seq: 257, seq2: 3, timestampMs: 3475850
  });
  assert.strictEqual(up[12], 4, '抬起动作必须是 4');
  assert.strictEqual(up[17], 0xa0, 'Shift 的虚拟键码是 0xA0');
  assert.strictEqual(up.readUInt16LE(15), 257, '序号按小端写入');
  assert.strictEqual(up.readUInt32BE(30), 3475850, '时间戳按大端毫秒写入');
});

test('咪咕原生控制：端口由 forwardPort 段推出（launch=+4，信令=+15）', () => {
  assert.deepStrictEqual(
    miguNativeControl.derivePorts(238),
    { base: 23800, launch: 23804, signaling: 23815 },
    '推送里给的是端口段（238），实际端口是 23800 起'
  );
  assert.deepStrictEqual(
    miguNativeControl.derivePorts(23800),
    { base: 23800, launch: 23804, signaling: 23815 },
    '已经是完整端口时不得再乘 100'
  );
  assert.strictEqual(miguNativeControl.derivePorts(0), null, '缺端口段时不能瞎猜');
  assert.strictEqual(miguNativeControl.derivePorts(undefined), null, '缺端口段时不能瞎猜');
});

test('咪咕原生控制：launch 请求体携带当前 forwardIp 与当前会话 id', () => {
  const body = miguNativeControl.buildLaunchBody({
    userId: '100000001',
    flowId: '2000_example_flow',
    gid: 3783,
    devId: '0123456789abcdef0123456789abcdef',
    forwardIp: '198.51.100.10',
    launchPort: 23804,
    aSessionId: 'sessAAAA0001',
    vSessionId: 'sessBBBB0001',
    cSessionId: 'sessCCCC0001'
  });
  assert.strictEqual(body.forwardIp, '198.51.100.10', 'buildLaunchBody 对 forwardIp 只做透传');
  assert.strictEqual(body.forwardPort, 0,
    'forwardPort 是我们自己的回连端口，必须为 0；填服务端端口段会让候选指向无人监听的端口，ICE 卡死');
  assert.strictEqual(body.flowId, '2000_example_flow');
  assert.strictEqual(body.userId, '100000001');
  assert.strictEqual(body.clientId, '0123456789abcdef0123456789abcdef');
  assert.strictEqual(body.deviceId, body.clientId, 'clientId 与 deviceId 必须是同一个 dev_id');
  assert.strictEqual(body.aSessionId, 'sessAAAA0001', '会话 id 必须透传，传空服务端也回空导致 uid 无效');
  assert.strictEqual(body.restartGame, 0, '不得要求重启游戏（会重置云电脑桌面）');
  assert.strictEqual(body.clientType, 'web-pc');
});

test('咪咕原生控制：union-access 地址可解析出 userId/flowId/dev_id', () => {
  const parsed = miguNativeControl.parseAccessUrl(
    'wss://mg-union-access.tongotech.com:443/v1/endpoint?token=2-100000001-2000_example_flow&dev_id=0123456789ab'
  );
  assert.strictEqual(parsed.userId, '100000001');
  assert.strictEqual(parsed.flowId, '2000_example_flow');
  assert.strictEqual(parsed.devId, '0123456789ab');
  const empty = miguNativeControl.parseAccessUrl('');
  assert.strictEqual(empty.userId, '');
  assert.strictEqual(empty.flowId, '');
});

test('咪咕原生控制：会话参数不全时拒绝启动', () => {
  const ctl = new miguNativeControl.MiguNativeControl({ accountId: 'mg_test' });
  const wsUrl = 'wss://mg-union-access.tongotech.com/v1/endpoint?token=2-1-2000_abc&dev_id=dev1';
  assert.strictEqual(
    ctl.configure(wsUrl, { signalingHost: 'dx.test.com', forwardPort: 238 }),
    false,
    '缺 aSessionId/vSessionId/cSessionId 时不得启动'
  );
  assert.strictEqual(
    ctl.configure(wsUrl, {
      signalingHost: 'dx.test.com', forwardPort: 238,
      aSessionId: 'a', vSessionId: 'v', cSessionId: 'c'
    }),
    true,
    '参数齐全时应当可以启动'
  );
  assert.strictEqual(ctl.getStatus().running, false, '仅仅 configure 不应把通道标记为运行中');
});

test('咪咕原生控制：forwardIp 必须留空（实测唯一能打通 ICE 的取值）', () => {
  const src = read('app/migu/migu_native_control.js');
  assert.ok(/const forwardIp = '';/.test(src),
    'forwardIp 必须留空：沿用旧集群 IP 或填本机公网 IP 都会让 ICE 停在 checking，'
    + '只有留空时服务端才会返回 srflx + host 两个候选');
});

test('咪咕：平台结束会话后必须自动恢复（2026-11-03 05:07 四台同时 game over）', () => {
  const cfg = miguConstants.getRuntimeConfig({});
  assert.strictEqual(cfg.autoRelaunchOnSessionEnd, true, '默认必须开启，否则凌晨被平台统一结束后会一直关着');
  assert.strictEqual(cfg.autoRelaunchDelayMs, 180000, '默认等 3 分钟再重进，避开平台维护窗口');
  assert.strictEqual(cfg.autoRelaunchMinIntervalMs, 1800000, '自动恢复最少间隔 30 分钟，避免平台拒服时反复开关');
  assert.strictEqual(miguConstants.getRuntimeConfig({ MIGU_AUTO_RELAUNCH: '0' }).autoRelaunchOnSessionEnd, false,
    '必须支持 MIGU_AUTO_RELAUNCH=0 关闭');

  const src = read('app/migu/migu_client.js');
  assert.ok(/_handleSessionExpired\(reason\)[\s\S]{0,1200}_scheduleAutoRelaunch\(reason\)/.test(src),
    '会话终态处理必须调度自动恢复');
  assert.ok(/if \(this\.stopping \|\| this\.userStoppedSession\) return false;/.test(src),
    '用户显式结束后不得自动恢复');
  assert.ok(/features\.keepAlive === false\) return false/.test(src),
    '账号保活关闭时不得自动恢复');
  assert.ok(/if \(!this\.account\.browserStorageState\)/.test(src),
    '没有登录态时不得盲目重进，只能记日志');
  assert.ok(/lastAutoRelaunchAt[\s\S]{0,120}autoRelaunchMinIntervalMs/.test(src),
    '自动恢复必须做速率限制');
});

test('静态：原生控制通道失败时绝不允许自动重新进入云电脑', () => {
  const src = read('app/migu/migu_client.js');
  const body = src.slice(src.indexOf('_onNativeControlFailure(count, reason) {'));
  const block = body.slice(0, body.indexOf('_syncNativeControl()'));
  assert.ok(!/startViewer\(/.test(block),
    '原生通道失败时不得打开查看器：打开查看器 = 重新进入云电脑 = 桌面重置，用户明确禁止');
  assert.ok(!/stopViewer\(/.test(block), '这里不应该再有"烧热后关闭查看器"的流程');
  assert.ok(/仅继续重试，不会重新进入云电脑/.test(block), '失败只允许重试并记录日志');
});

test('静态：viewer 与原生控制通道必须互斥（同一 flow 只有一个 peer）', () => {
  const src = read('app/migu/migu_client.js');
  assert.ok(/nativeControl\.stop\('viewer-active'\)/.test(src),
    '打开 viewer 前必须让出原生控制通道');
  assert.ok(/viewerActive \|\| this\.viewerStarting\)\s*\{\s*\n\s*this\.nativeControl\.stop\('viewer-active'\)/.test(src),
    '_syncNativeControl 必须在 viewer 在场时停止通道');
  assert.ok(/nativeControl\.stop\('session-expired'\)/.test(src),
    '会话被平台回收后必须停止通道，避免对已销毁的 flow 反复 launch');
  assert.ok(/nativeControl\.stop\('session-stopped'\)/.test(src),
    '显式结束会话时必须停止通道');
  assert.ok(/viewerActive: this\.viewerActive,\s*\n\s*nativeControl: this\.nativeControl/.test(src),
    '状态里必须暴露原生控制通道状态，便于面板排障');
});

test('静态：原生控制通道默认开启且输入间隔可配置', () => {
  const cfg = miguConstants.getRuntimeConfig({});
  assert.strictEqual(cfg.nativeControlEnabled, true, '默认必须开启（否则会话 2 小时后必被回收）');
  assert.strictEqual(cfg.nativeInputIntervalMs, 60000, '默认每 60 秒注入一次真实输入');
  const off = miguConstants.getRuntimeConfig({ MIGU_NATIVE_CONTROL: '0' });
  assert.strictEqual(off.nativeControlEnabled, false, '必须支持 MIGU_NATIVE_CONTROL=0 关闭');
  const slower = miguConstants.getRuntimeConfig({ MIGU_NATIVE_INPUT_SEC: '10' });
  assert.strictEqual(slower.nativeInputIntervalMs, 30000, '输入间隔有 30 秒下限，避免打爆输入通道');
});

// ============================================================================
// 登录打卡 / AI 对话的平台能力闸门（2026-11-13/14 实测事故回归网）
// ydpc / ecloud / migu 客户端没有 refreshOfficialTasks，调度分项守卫旧版只排除
// cloudphone，导致每个触发分钟 TypeError 刷屏（登录打卡异常）且 AI 对话被
// .catch(() => {}) 静默吞掉。
// ============================================================================
testAsync('登录打卡：非天翼客户端（缺 refreshOfficialTasks）必须优雅跳过而非抛 TypeError', async () => {
  const logs = [];
  const res = await executeNativeSign({}, { name: '移动爱家账号' }, (src, msg) => logs.push(`${src}|${msg}`));
  assert.strictEqual(res.success, true, '跳过应视为成功（不触发失败告警/重试风暴）');
  assert.strictEqual(res.isCompleted, false);
  assert.ok(logs.some(l => l.startsWith('Sign|') && l.includes('非天翼云协议')),
    `应有平台闸门跳过日志，实际: ${JSON.stringify(logs)}`);
});

testAsync('登录打卡：client 为 undefined 时同样优雅跳过（手动触发接口可能拿到未连接客户端）', async () => {
  const res = await executeNativeSign(undefined, { name: '任意账号' }, () => {});
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.isCompleted, false);
});

testAsync('AI 对话：非天翼客户端必须优雅跳过而非抛 TypeError', async () => {
  const logs = [];
  const res = await executeNativeAiChat({}, { name: '移动公众账号' }, (src, msg) => logs.push(`${src}|${msg}`));
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.isCompleted, false);
  assert.ok(logs.some(l => l.startsWith('AIChat|') && l.includes('非天翼云协议')),
    `应有平台闸门跳过日志，实际: ${JSON.stringify(logs)}`);
});

test('静态：调度分项守卫必须只放行 ctyun 账号（sign / aiChat 各两处：Cron 分支 + 主时间点兜底）', () => {
  const src = read('app/tasks/scheduler.js');
  const signGuards = src.match(/acc\.platform === 'ctyun' && this\.taskGate\(acc, 'sign'\)/g) || [];
  const aiChatGuards = src.match(/acc\.platform === 'ctyun' && this\.taskGate\(acc, 'aiChat'\)/g) || [];
  assert.strictEqual(signGuards.length, 2, `登录打卡守卫应有 2 处 ctyun 限定，实际 ${signGuards.length}`);
  assert.strictEqual(aiChatGuards.length, 2, `AI 对话守卫应有 2 处 ctyun 限定，实际 ${aiChatGuards.length}`);
  assert.ok(!/platform !== 'cloudphone' && this\.taskGate\(acc, '(?:sign|aiChat)'/.test(src),
    "旧守卫（只排除 cloudphone）必须彻底移除，否则 ydpc/ecloud/migu 仍会传入无能力客户端");
});

// ============================================================================
// 注册图形验证码（2026-11-14 恶意批量注册防护回归网）
// ============================================================================
testAsync('注册验证码：正确验证码一次性通过，且大小写不敏感', async () => {
  captchaManager._resetForTests();
  const cap = captchaManager.newCaptcha();
  assert.ok(cap.captchaId && cap.svg.includes('<svg'), '下发必须包含 captchaId 与 SVG');
  assert.strictEqual(cap.ttlSeconds, 300, '有效期必须为 5 分钟');
  const code = captchaManager._store.get(cap.captchaId).code;
  assert.strictEqual(code.length, 4);
  const v1 = captchaManager.verifyCaptcha(cap.captchaId, code.toLowerCase());
  assert.strictEqual(v1.ok, true, '正确验证码（含大小写不敏感）必须通过');
  const v2 = captchaManager.verifyCaptcha(cap.captchaId, code);
  assert.strictEqual(v2.ok, false, '验证码一次性消费：二次使用必须失效');
});

testAsync('注册验证码：连续错 5 次后整体作废，正确答案也不放行', async () => {
  captchaManager._resetForTests();
  const cap = captchaManager.newCaptcha();
  const code = captchaManager._store.get(cap.captchaId).code;
  const wrong = code === 'AAAA' ? 'BBBB' : 'AAAA';
  let last;
  for (let i = 0; i < 5; i++) last = captchaManager.verifyCaptcha(cap.captchaId, wrong);
  assert.strictEqual(last.ok, false);
  assert.strictEqual(last.reason, 'attempts_exceeded', '第 5 次错误必须触发作废');
  const final = captchaManager.verifyCaptcha(cap.captchaId, code);
  assert.strictEqual(final.ok, false, '作废后再输入正确答案也不放行（已从内存移除）');
});

testAsync('注册验证码：过期 / 缺参 / 未知 id 一律拒绝', async () => {
  captchaManager._resetForTests();
  const cap = captchaManager.newCaptcha();
  const code = captchaManager._store.get(cap.captchaId).code;
  captchaManager._store.get(cap.captchaId).expiresAt = Date.now() - 1;
  assert.strictEqual(captchaManager.verifyCaptcha(cap.captchaId, code).ok, false, '过期必须拒绝');
  assert.strictEqual(captchaManager.verifyCaptcha('', 'ABCD').ok, false, '缺 id 必须拒绝');
  assert.strictEqual(captchaManager.verifyCaptcha(cap.captchaId, '').ok, false, '缺答案必须拒绝');
  assert.strictEqual(captchaManager.verifyCaptcha('nonexistent-id', 'ABCD').ok, false, '未知 id 必须拒绝');
});

test('注册验证码：SVG 内不得出现明文答案（位图渲染防脚本正则提取）', () => {
  for (let i = 0; i < 8; i++) {
    const cap = captchaManager.newCaptcha();
    const code = captchaManager._store.get(cap.captchaId).code;
    assert.ok(!cap.svg.includes(code), `SVG 不得包含明文验证码 ${code}`);
    assert.ok(!/<text[\s>]/i.test(cap.svg), 'SVG 不得包含 text 节点（防止脚本直接提取答案）');
    assert.ok(cap.svg.includes('<rect'), '字形必须以位图方块渲染');
  }
});

testAsync('滑动拼图：对齐通过、偏差拒绝、一次性消费', async () => {
  captchaManager._resetForTests();
  const cap = captchaManager.newSliderCaptcha();
  assert.strictEqual(cap.type, 'slider');
  assert.ok(cap.captchaId && cap.background.startsWith('data:image/svg+xml;base64,') && cap.piece.startsWith('data:image/svg+xml;base64,'), '必须下发背景与拼图块');
  assert.strictEqual(cap.ttlSeconds, 300, '滑动拼图有效期必须为 5 分钟');
  assert.ok(!('targetX' in cap), '目标横坐标不得下发给前端');
  const entry = captchaManager._store.get(cap.captchaId);
  assert.strictEqual(entry.type, 'slider');
  assert.ok(entry.targetX > 0 && entry.targetX <= cap.width - cap.pieceSize, '目标横坐标必须在有效范围');
  assert.strictEqual(captchaManager.verifySliderCaptcha(cap.captchaId, entry.targetX + 2).ok, true, '容差内必须通过');
  assert.strictEqual(captchaManager.verifySliderCaptcha(cap.captchaId, entry.targetX).ok, false, '一次性消费：二次使用必须失效');

  const cap2 = captchaManager.newSliderCaptcha();
  const target2 = captchaManager._store.get(cap2.captchaId).targetX;
  assert.strictEqual(captchaManager.verifySliderCaptcha(cap2.captchaId, target2 + 50).ok, false, '偏差过大必须拒绝');
  assert.strictEqual(captchaManager.verifySliderCaptcha(cap2.captchaId, target2).ok, true, '一次失败后仍可在容差内通过');
});

testAsync('滑动拼图：连续错 5 次作废，过期 / 缺参一律拒绝', async () => {
  captchaManager._resetForTests();
  const cap = captchaManager.newSliderCaptcha();
  const target = captchaManager._store.get(cap.captchaId).targetX;
  let last;
  for (let i = 0; i < 5; i++) last = captchaManager.verifySliderCaptcha(cap.captchaId, target + 99);
  assert.strictEqual(last.ok, false);
  assert.strictEqual(last.reason, 'attempts_exceeded', '第 5 次错误必须触发作废');
  assert.strictEqual(captchaManager.verifySliderCaptcha(cap.captchaId, target).ok, false, '作废后正确答案也不放行');

  const expired = captchaManager.newSliderCaptcha();
  captchaManager._store.get(expired.captchaId).expiresAt = Date.now() - 1;
  assert.strictEqual(captchaManager.verifySliderCaptcha(expired.captchaId, 10).reason, 'expired');
  assert.strictEqual(captchaManager.verifySliderCaptcha('', 10).ok, false, '缺 id 必须拒绝');
  assert.strictEqual(captchaManager.verifySliderCaptcha(expired.captchaId, '').ok, false, '缺偏移量必须拒绝');
});

testAsync('滑动拼图：拖动即时校验不消费，注册提交后再一次性消费', async () => {
  captchaManager._resetForTests();
  const cap = captchaManager.newSliderCaptcha();
  const target = captchaManager._store.get(cap.captchaId).targetX;
  assert.strictEqual(captchaManager.checkSliderCaptcha(cap.captchaId, target).ok, true, '对齐后即时校验必须通过');
  assert.ok(captchaManager._store.has(cap.captchaId), '即时校验不得消费验证码');
  assert.strictEqual(captchaManager._store.get(cap.captchaId).verified, true, '即时校验必须标记 verified');
  assert.strictEqual(captchaManager.verifySliderCaptcha(cap.captchaId, target).ok, true, '注册提交时仍可通过');
  assert.strictEqual(captchaManager._store.has(cap.captchaId), false, '注册提交后必须一次性消费');

  // 成功建号后的 consume 只接受已通过即时校验的拼图；未验证/过期一律拒绝。
  const unverified = captchaManager.newSliderCaptcha();
  assert.strictEqual(captchaManager.consumeSliderCaptcha(unverified.captchaId), false,
    '未经即时校验的拼图不得被消费');
  assert.ok(captchaManager._store.has(unverified.captchaId), '拒绝消费时不得误删验证码');
  const verified = captchaManager.newSliderCaptcha();
  const vt = captchaManager._store.get(verified.captchaId).targetX;
  assert.strictEqual(captchaManager.checkSliderCaptcha(verified.captchaId, vt).ok, true);
  assert.strictEqual(captchaManager.consumeSliderCaptcha(verified.captchaId), true, '注册成功后必须能消费已验证拼图');
  assert.strictEqual(captchaManager._store.has(verified.captchaId), false, '同一拼图不得用于第二次注册');
});

test('静态：注册接口必须在建号前强制校验图形验证码，并公开下发接口', () => {
  const src = read('server.js');
  const registerIdx = src.indexOf("pathname === '/api/auth/register'");
  assert.ok(registerIdx > 0, '注册接口必须存在');
  const verifyIdx = src.indexOf('captchaManager.checkSliderCaptcha', registerIdx);
  const regCallIdx = src.indexOf('authManager.register', registerIdx);
  assert.ok(verifyIdx > registerIdx && verifyIdx < regCallIdx,
    '滑动验证必须发生在 authManager.register 建号之前');
  // 拖动/提交校验不消费：用户名或密码不合规时用户可修正后直接重提，不必重拼。
  assert.ok(!src.slice(registerIdx, regCallIdx).includes('verifySliderCaptcha'),
    '建号前不得一次性消费滑动验证码（否则修正输入后还得重拼）');
  assert.ok(/if \(result\.success\) \{[\s\S]{0,160}captchaManager\.consumeSliderCaptcha/.test(src),
    '只有注册成功后才消费滑动验证码');
  assert.ok(src.includes('captchaManager.newSliderCaptcha()'), '必须公开下发滑动拼图验证码');
  assert.ok(src.includes("pathname === '/api/captcha/new'"), '必须公开 GET /api/captcha/new 下发接口');
  assert.ok(src.includes('needNewCaptcha'), '校验失败必须返回 needNewCaptcha 让前端换新图');
  const html = read('app/static/login.html');
  assert.ok(html.includes('id="captcha-row"'), '注册表单必须有验证码行');
  for (const id of ['slider-captcha', 'slider-stage', 'slider-bg', 'slider-piece', 'slider-track', 'slider-handle']) {
    assert.ok(html.includes(`id="${id}"`), `滑动拼图缺少 ${id}`);
  }
  assert.ok(!html.includes('id="captcha-code"'), '旧字符验证码输入框必须移除');
  const loginJs = read('app/static/login.js');
  assert.ok(loginJs.includes('captchaId: mode === "register" ? captchaId : undefined'),
    '注册提交必须携带 captchaId');
  assert.ok(loginJs.includes('captchaOffset: mode === "register" ? captchaOffset : undefined'),
    '注册提交必须携带滑动偏移量');
  assert.ok(loginJs.includes('"/api/captcha/new"'), '前端必须实现滑动验证码拉取');
  assert.ok(loginJs.includes('beginSliderDrag') && loginJs.includes('updateSliderFromPointer'),
    '前端必须实现鼠标/触摸拖动拼图');
  assert.ok(loginJs.includes('verifyCurrentSlider') && loginJs.includes('/api/captcha/slider/verify'),
    '拖动结束必须即时调用服务端校验');
  assert.ok(loginJs.includes('拼图未对齐，已自动换一张'), '拖动失败必须自动换一张');
  assert.ok(loginJs.includes('验证成功，可以提交注册'), '拖动到位必须显示验证成功提示');
  assert.ok(src.includes("pathname === '/api/captcha/slider/verify'"), '服务端必须提供即时校验接口');
});

test('静态：登录/注册独立页（/login）接线完整，旧弹窗彻底移除', () => {
  const src = read('server.js');
  assert.ok(src.includes("pathname === '/login'") && src.includes("pathname === '/register'"),
    '服务端必须提供 /login 与 /register 路由');
  assert.ok(/serveStatic\(res, path\.join\(STATIC_DIR, 'login\.html'\)/.test(src),
    '/login 必须渲染 login.html');
  const html = read('app/static/index.html');
  assert.ok(!html.includes('id="auth-modal"'), '主控制台不得再保留旧登录弹窗');
  const appjs = read('app/static/app.js');
  // 【2026-11-14 用户要求】主页保持默认可浏览：访客不得被强制跳转，
  // 只有点击「登录 / 注册」入口时才跳转独立登录页。
  assert.ok(!appjs.includes('location.replace("/login")'), '未登录访问主页不得强制跳转登录页');
  assert.ok(appjs.includes('location.href = "/login"'), '登录入口必须以点击跳转方式进入登录页');
  assert.ok(!/function logoutUser\(\)[\s\S]{0,1200}location\.replace\("\/login"\)/.test(appjs),
    '退出登录后必须停留在主页访客视图');
  assert.ok(!appjs.includes('function submitAuth') && !appjs.includes('function openAuthModal'),
    '旧弹窗逻辑必须从主控制台移除');
  assert.ok(appjs.includes("'/login?mode=register'"), '注册引导按钮必须指向带注册模式的登录页');
  const loginJs = read('app/static/login.js');
  const loginHtml = read('app/static/login.html');
  assert.ok(/location\.replace\("\/"\)/.test(loginJs), '登录/注册成功必须跳回主页');
  assert.ok(loginHtml.includes('href="/"'), '登录页「返回控制台」必须能跳回主页');
  assert.ok(loginHtml.includes('class="app-sidebar'), '登录页侧栏必须复用首页 app-sidebar 结构');
  assert.ok(loginHtml.includes('class="side-nav"'), '登录页必须保留左侧导航侧栏');
  assert.ok(loginHtml.includes("location.href='/settings'"), '左侧侧栏必须保留系统设置入口');
  assert.ok(loginHtml.includes('id="site-stat-active"') && loginHtml.includes('id="side-run-state"'), '登录页侧栏必须与首页一样展示站点统计与运行状态');
  assert.ok(loginHtml.includes('/static/login.css'), '登录页必须加载独立的登录样式');
  assert.ok(!loginHtml.includes('id="theme-toggle"'), '登录页必须删除独立的颜色切换按钮');
  assert.ok(loginHtml.includes('id="side-collapse"'), '登录页侧栏必须与首页一样支持收起');
  assert.ok(loginHtml.includes('id="mobile-nav-toggle"') && loginHtml.includes('id="mobile-nav-backdrop"'), '手机端必须复用首页的左侧抽屉导航');
  assert.ok(loginJs.includes('toggleMobileNav') && loginJs.includes('closeMobileNav'), '手机端抽屉导航必须具备打开/关闭逻辑');
  assert.ok(loginJs.includes('get("mode")'), '必须支持 /login?mode=register 直接进入注册模式');
  assert.ok(/isLogin \? "登录控制台" : "创建新账号"/.test(loginJs), '切换登录/注册时必须同步页面主标题');
  assert.ok(loginJs.includes('addEventListener("submit"') && loginJs.includes('submitForm()'), '登录页必须绑定表单提交事件');
  assert.ok(loginJs.includes('side-uptime') && loginJs.includes('/api/status'), '左侧侧栏必须展示真实累计运行状态');
  assert.ok(loginJs.includes('"ui-theme-v4"') && loginJs.includes('addEventListener("storage"'), '登录页必须继承首页主题开关并跨标签同步');
  assert.ok(loginJs.includes('toggleSidebarCollapse') && loginJs.includes('sidebar-collapsed-v1'), '登录页侧栏折叠必须与首页共用状态');
  const loginCss = read('app/static/login.css');
  assert.ok(loginCss.includes('.auth-body') && loginCss.includes('grid-template-columns: 200px'), '独立登录样式必须包含 200px 侧栏与表单卡片');
  assert.ok(loginCss.includes('--page: var(--bg-primary)') && !loginCss.includes('html[data-theme="dark"]'), '登录页颜色必须继承首页主题变量，不再维护独立色板');
  assert.ok(loginCss.includes('html[data-theme="light"] .auth-shell .brand-panel'), '品牌舱浅色样式必须跟随首页浅色主题');
  assert.ok(/@media \(max-width: 860px\)[\s\S]{0,240}\.auth-panel[^}]*justify-content:\s*flex-start/.test(loginCss), '手机端登录/注册页必须顶部对齐，不能垂直居中留出大块空白');
});

test('静态：注册频率限制（按 IP / 全局每日上限）必须接线完整且跨重启生效', () => {
  const src = read('server.js');
  // ① 校验顺序：图形验证码 → 频率限制 → 建号
  const capIdx = src.indexOf('captchaManager.verifyCaptcha');
  const rateIdx = src.indexOf('checkRegisterRateLimit(clientIp)');
  const regIdx = src.indexOf('authManager.register(body.username, body.password)');
  assert.ok(capIdx > 0 && rateIdx > capIdx && regIdx > rateIdx,
    '必须按「验证码 → 频率限制 → 建号」顺序接线');
  // ② 只统计注册成功
  assert.ok(/recordRegisterSuccess\(clientIp\)/.test(src), '注册成功才计数');
  assert.ok(/if \(result\.success\) \{[\s\S]{0,220}recordRegisterSuccess/.test(src), '计数必须在 success 分支内');
  // ③ 持久化 + 跨日归零 + 环境变量可调
  assert.ok(/register_rate_limit\.json/.test(src), '计数必须持久化（重启不重置攻击窗口）');
  assert.ok(/REGISTER_IP_DAILY_LIMIT/.test(src) && /REGISTER_GLOBAL_DAILY_LIMIT/.test(src),
    '上限必须可用环境变量 REGISTER_IP_DAILY_LIMIT / REGISTER_GLOBAL_DAILY_LIMIT 调整');
  assert.ok(/rollRegisterRateWindow\(\)/.test(src), '计数必须按北京日期归零');
  // ④ 超限响应：429 + rateLimited + 换新验证码
  assert.ok(/rateLimited: true/.test(src) && /, 429\)/.test(src), '超限必须返回 429 并标记 rateLimited');
  // ⑤ 启动恢复计数
  assert.ok(/loadRegisterRateState\(\);/.test(src), '启动时必须恢复今日计数');
});

test('静态：注册按 IP 每日上限默认 10 个，第二天自动重置（2026-11-22 用户要求）', () => {
  const src = read('server.js');
  // ① 默认上限 3 → 10（可用 REGISTER_IP_DAILY_LIMIT 覆盖）
  assert.ok(
    /parseInt\(process\.env\.REGISTER_IP_DAILY_LIMIT, 10\) \|\| 10/.test(src),
    'REGISTER_IP_DAILY_LIMIT 默认值必须是 10'
  );
  assert.ok(
    !/parseInt\(process\.env\.REGISTER_IP_DAILY_LIMIT, 10\) \|\| 3/.test(src),
    '旧的默认 3 必须移除'
  );
  assert.ok(
    /parseInt\(process\.env\.REGISTER_GLOBAL_DAILY_LIMIT, 10\) \|\| 20/.test(src),
    '全局每日上限默认仍为 20'
  );
  // ② 第二天重置：窗口日期与北京日期不一致时清空计数（既有机制，防止回归）
  const roll = src.match(/function rollRegisterRateWindow\(\) \{[\s\S]*?\n\}/);
  assert.ok(roll, 'rollRegisterRateWindow 必须存在');
  assert.ok(
    /registerRateState\.date !== today/.test(roll[0])
      && /registerRateState\.byIp = new Map\(\)/.test(roll[0])
      && /registerRateState\.total = 0/.test(roll[0]),
    '跨日（北京日期变化）必须同时清空按 IP 计数与全局计数'
  );
  assert.ok(
    /loadRegisterRateState\(\);/.test(src) && /checkRegisterRateLimit\(ip\) \{\s*\n\s*rollRegisterRateWindow\(\)/.test(src),
    '校验与计数前必须先滚动窗口，保证每天从 0 开始'
  );
});

// ============================================================================
// 配置落盘合并（2026-11-17 性能事故回归网）
// 现象：容器 582% CPU / 196GB 磁盘写入 / 宿主 load 15+。
// 根因：每条保活心跳成功都 saveConfig()，1.2MB 配置深拷贝+AES 加密+三份原子写，
//       实测 77 次/分钟（约 260GB/天）。
// ============================================================================
test('静态：saveConfig 必须合并统计类变更，仅在结构/设置变化时立即落盘', () => {
  const src = read('server.js');
  assert.ok(/const SAVE_COALESCE_MS = 60000/.test(src), '统计类变更必须合并为最多 1 次/分钟');
  assert.ok(/function configShapeSignature\(cfg\)/.test(src),
    '必须有结构指纹函数，避免心跳统计字段被误判为结构变更');
  const sig = src.slice(src.indexOf('function configShapeSignature'));
  const sigBody = sig.slice(0, sig.indexOf('\n}') + 2);
  assert.ok(!/successCount|keepAliveStatus|lastHeartbeat|todaySuccessCount/.test(sigBody),
    '结构指纹不得包含心跳统计字段（否则每条心跳都会立即落盘）');
  assert.ok(/if \(!structural && !opts\.immediate && now - _lastConfigWriteAt < SAVE_COALESCE_MS\)/.test(src),
    '非结构变更在窗口内必须走合并路径');
  assert.ok(/_pendingSaveTimer\.unref/.test(src), '尾随定时器必须 unref，不得阻止进程退出');
  assert.ok(/function flushPendingConfigSave/.test(src), '必须有退出前冲刷，避免末段统计丢失');
  assert.ok(/process\.on\('exit'[\s\S]{0,500}flushPendingConfigSave\(\)/.test(src),
    'exit 钩子必须冲刷待落盘变更');
});

test('静态：落盘必须紧凑序列化，且 .bak 降频（主文件仍每次原子写）', () => {
  const src = read('server.js');
  const fn = src.slice(src.indexOf('function writeConfigToDisk'), src.indexOf('function saveConfig(cfg, opts'));
  assert.ok(/JSON\.stringify\(diskClone\);/.test(fn), '主配置必须紧凑序列化（避免 1.2MB 格式化放大）');
  assert.ok(/SAVE_BAK_MIN_INTERVAL_MS/.test(fn) && /structural \|\| now - _lastBakWriteAt/.test(fn),
    '.bak 必须降频为结构性变更或定时一次');
  assert.ok(/atomicWriteFileSync\(CONFIG_FILE, jsonStr/.test(fn), '主文件必须保持每次原子写');
  assert.ok(!/JSON\.stringify\(diskClone, null, 2\)/.test(fn), '不得回退到格式化序列化');
});

// ============================================================================
// 2026-11-17 CPU 优化三项护栏
// ① 日志降噪：心跳成功流水节流，但错误/警告与首条必须保留
// ② 浏览器启停：H5 确认与原生探针解耦，设有最小间隔
// ③ 生命周期：hourly 灰度仅对白名单账号生效
// ============================================================================
test('静态：日志降噪只能节流 info 级心跳成功流水，错误/警告必须完整保留', () => {
  const src = read('server.js');
  assert.ok(/ROUTINE_LOG_THROTTLE_MS/.test(src), '必须有节流窗口配置');
  assert.ok(/LOG_ROUTINE_THROTTLE_SEC/.test(src), '窗口必须可配置（0 = 关闭）');
  const fn = src.slice(src.indexOf('function shouldThrottleRoutineLog'));
  const body = fn.slice(0, fn.indexOf('\n}') + 2);
  assert.ok(/if \(level !== 'info'\) return false;/.test(body),
    '只有 info 级可被节流 —— warning/error/success 是故障证据，绝不能丢');
  assert.ok(/ROUTINE_LOG_THROTTLE_MS <= 0\) return false/.test(body), '0 必须等于关闭节流');
  assert.ok(/_routineLogThrottle\.size > 5000/.test(body), '节流表必须有上限，防内存无限增长');
  const append = src.slice(src.indexOf('function appendLog('), src.indexOf('function appendLog(') + 800);
  const iThrottle = append.indexOf('shouldThrottleRoutineLog');
  const iPersist = append.indexOf('logPersister.append(entry)');
  assert.ok(iThrottle > 0 && iThrottle < iPersist, '节流必须在落盘之前判定');
});

test('静态：云手机浏览器 H5 确认必须与原生探针解耦，且有最小间隔下限', () => {
  const src = read('app/tasks/cloudphone_probe.js');
  assert.ok(/CLOUDPHONE_BROWSER_CONFIRM_MIN_SEC/.test(src), '必须提供浏览器确认最小间隔配置');
  assert.ok(/browserConfirmMinMs/.test(src), '必须解析 browserConfirmMinMs');
  assert.ok(/cfg\.browserConfirmMs = Math\.max\(cfg\.intervalMs \|\| 0, minConfirmMs\)/.test(src),
    '浏览器确认间隔 = max(账号重进间隔, 最小间隔)，原生探针不受影响');
  const fn = src.slice(src.indexOf('_browserConfirmationDue(account, phone)'));
  const body = fn.slice(0, fn.indexOf('\n  }') + 4);
  assert.ok(/browserConfirmMs/.test(body), 'H5 确认必须使用解耦后的间隔');
  assert.ok(!/const confirmMs = this\._accountConfig\(account\)\.intervalMs/.test(body),
    '不得回退到直接用原生间隔判断 H5 确认');
});

test('静态：hourly 生命周期灰度必须只对白名单账号生效，其余保持 continuous', () => {
  const yml = read('docker-compose.yml');
  assert.ok(/CLOUDPHONE_LIFECYCLE_MODE=hourly/.test(yml), '灰度期启用 hourly');
  assert.ok(/CLOUDPHONE_PROBE_ACCOUNT_IDS=cp_[a-z0-9]+/.test(yml),
    '必须给出白名单账号 ID（灰度只影响 1 个账号）');
  assert.ok(/CLOUDPHONE_BROWSER_CONFIRM_MIN_SEC=3600/.test(yml), 'compose 必须显式声明浏览器确认最小间隔');
  const src = read('app/tasks/cloudphone_probe.js');
  assert.ok(/if \(account\.nativeKeepAlive === true\) return true;/.test(src),
    '原生账号必须始终由协调器调度（不受白名单影响）');
  assert.ok(/return \[account\.id, account\.name, account\.user\]/.test(src),
    '白名单必须同时支持 id / 备注名 / 登录号码');
});

// ============================================================================
// 2026-11-17 云手机巡检可恢复性（136858 连续 76 次失败事故）
// ① 失败退避封顶从 4h 降为 1h（仍指数增长），抖动后更快自愈
// ② 失败原因必须带判定依据（命中标记/画面比例/video/文字样本），可事后区分
//    「画面真没进入」与「加载标记误判」
// ============================================================================
test('静态：云手机巡检失败退避上限必须为 1 小时（compose 显式声明）', () => {
  const compose = read('docker-compose.yml');
  assert.ok(/CLOUDPHONE_PROBE_MAX_RETRY_SEC=3600/.test(compose),
    '失败退避必须封顶 1 小时：4 小时退避会让一次抖动锁死半天并误触发 20 小时告警');
  const cfg = read('app/tasks/cloudphone_probe.js');
  assert.ok(/maxRetryMs: envInt\(env, 'CLOUDPHONE_PROBE_MAX_RETRY_SEC'/.test(cfg),
    '退避上限必须可配置');
  assert.ok(/const cap = config\.maxRetryMs \|\| PROBE_DEFAULTS\.maxRetryMs/.test(cfg),
    '退避计算必须受上限约束');
});

test('静态：巡检失败原因必须携带判定依据（加载标记/画面比例/video/文字样本）', () => {
  const py = read('app/cloudphone/web_keepalive.py');
  const idx = py.indexOf('画面未完全进入（页面仍在加载；命中=');
  assert.ok(idx > 0, 'loading 失败必须输出命中标记与画面诊断，否则无法区分误判与真失败');
  const block = py.slice(Math.max(0, idx - 700), idx + 900);
  assert.ok(/SCREEN_LOADING_MARKERS if m in visible_text/.test(block), '必须列出实际命中的加载标记');
  assert.ok(/white_ratio/.test(block) && /video_info\.get\("width"\)/.test(block), '必须带画面白屏比例与 video 尺寸');
  assert.ok(/reason\[:300\]/.test(py), '诊断信息不得被 200 字截断');
});

// ============================================================================
// 2026-11-18 原生 API 保活永久「请求已中止」修复
// 根因：driver.stop() 把 stopped 永久置 true，而 nativeKeepAliveProbe 不走
//       _startNativeWorker（不会复位），于是浏览器巡检接管过一次的账号，
//       此后每次原生探针都在 callApi 入口直接 aborted。
// ============================================================================
test('静态：原生探针发请求前必须无条件复位 driver.stopped（仅停止中除外）', () => {
  const src = read('app/cloudphone/web_keepalive_client.js');
  const idx = src.indexOf('nativeKeepAliveProbe(phoneId');
  assert.ok(idx > 0, '必须存在 nativeKeepAliveProbe');
  const body = src.slice(idx, idx + 1800);
  assert.ok(/if \(driver\.stopped && !this\.stopping\)/.test(body),
    '必须在调用 probePhone 前复位 stopped；只有客户端正在停止时才允许跳过');
  assert.ok(/driver\.start\(\{ mode: 'probe' \}\)/.test(body), '复位必须走 driver.start');
  const iReset = body.indexOf('driver.stopped && !this.stopping');
  const iProbe = body.indexOf('driver.probePhone');
  assert.ok(iReset > 0 && iReset < iProbe, '复位必须在 probePhone 之前');
  // 【2026-11-24】不得再以 this.process 为空作为复位前提：巡检时浏览器 worker
  // 常常还没退干净，旧条件会让原生 prepare 永远不下发（现场 269 次「请求已中止」）。
  const head = body.slice(0, iProbe);
  assert.ok(!/driver\.stopped && !this\.process/.test(head),
    '复位条件不得再依赖 this.process（浏览器 worker 占用时也必须复位）');
});

test('静态：native client 的 stop/start 语义必须保持（stop 置位、start 复位）', () => {
  const src = read('app/cloudphone/native_client.js');
  const startFn = src.slice(src.indexOf('  start({ mode = \'probe\' } = {}) {'));
  const startBody = startFn.slice(0, startFn.indexOf('\n  }') + 4);
  assert.ok(/this\.stopped = false;/.test(startBody), 'start() 必须复位 stopped');
  const stopFn = src.slice(src.indexOf('  stop() {'));
  const stopBody = stopFn.slice(0, stopFn.indexOf('\n  }') + 4);
  assert.ok(/this\.stopped = true;/.test(stopBody), 'stop() 必须置位 stopped');
});

// ============================================================================
// 组 · 站点访问统计（左下角：今日活跃 / 今日更新 / 累计 / 今日 / 访客 IP）
// ============================================================================
group('站点访问统计 · 左下角统计栏');

test('服务端：统计只埋 / 与 /login 页面 GET，并持久化到 data/site_stats.json', () => {
  const src = read('server.js');
  assert.ok(/pathname === '\/api\/site-stats'/.test(src), '必须提供公开只读 /api/site-stats');
  assert.ok(/function trackSitePageVisit\(req, res, pathname\)/.test(src), '必须有页面访问埋点');
  assert.ok(
    /if \(pathname !== '\/' && pathname !== '\/login'\) return;/.test(src),
    '只允许统计 / 与 /login 页面，不得统计静态资源/API'
  );
  assert.ok(/site_stats\.json/.test(src), '统计必须持久化（重启不丢累计访问）');
  assert.ok(/visitorHashes/.test(src) && /createHmac\('sha256'/.test(src), '访客去重必须使用匿名哈希，不落原始 IP');
  assert.ok(/function computeCodeFingerprint\(\)/.test(src), '必须有代码指纹计算函数');
  assert.ok(/function detectCodeUpdate\(\)/.test(src) && /detectCodeUpdate\(\);/.test(src), '启动时必须检测代码指纹变化');
  assert.ok(/siteStats\.codeFingerprint !== fingerprint/.test(src), '只有代码指纹变化才计入“今日更新”');
  assert.ok(/codeFingerprint: siteStats\.codeFingerprint/.test(src), '代码指纹必须随统计一起持久化');
  assert.ok(!/function recordSiteUpdate\(\)/.test(src), '账号增删改不应再计入“今日更新”');
  assert.ok(/Set-Cookie[\s\S]{0,160}HttpOnly/.test(src), '访客标识 cookie 必须 HttpOnly');
});

test('前端：统计栏位于左下角“运行状态”上方并绑定 /api/site-stats', () => {
  const html = read('app/static/index.html');
  const appjs = read('app/static/app.js');
  const css = read('app/static/style.css');
  assert.ok(/id="site-stats-bar"/.test(html), '左下角必须有统计栏容器');
  assert.ok(/class="side-friend-link"[^>]*href="https:\/\/hub\.40086\.cn\/"/.test(html), '侧栏必须有数字社区友情链接');
  assert.ok(html.indexOf('side-friend-link') < html.indexOf('site-stats-bar'), '友情链接必须位于活跃统计上方');
  assert.ok(/class="side-foot"[\s\S]*id="site-stats-bar"[\s\S]*id="side-run-state"/.test(html), '统计栏必须位于左侧栏底部区域');
  assert.ok(/📌 当前版本: (?:<b>)?V3\.6\.2/.test(html), '左下角版本号必须显示为“📌 当前版本: V3.6.2”');
  for (const id of ['site-stat-active', 'site-stat-updates', 'site-stat-total', 'site-stat-today', 'site-stat-ip']) {
    assert.ok(html.includes(`id="${id}"`), `缺少统计字段 ${id}`);
  }
  assert.ok(/fetch\("\/api\/site-stats"/.test(appjs), '前端必须从统计接口取数');
  assert.ok(/resolveVisitorIp/.test(appjs), 'frp 隧道下必须由浏览器侧解析真实公网 IP');
  assert.ok(/ipv4\.icanhazip\.com/.test(appjs), '必须优先查询公网 IPv4，避免手机端显示 IPv6');
  assert.ok(/!ip\.includes\(":"\)/.test(appjs), 'IPv4 首选阶段必须排除 IPv6 地址');
  assert.ok(/\.side-stats-ip\.ipv6/.test(css), 'IPv6 地址必须完整换行显示，不能省略');
  assert.ok(/\.side-stats\{/.test(css) && /\.side-version\{/.test(css), '左下角统计与版本号必须有配套样式');
  assert.ok(/\.side-friend-link\{/.test(css), '友情链接必须有配套侧栏样式');
});

group('首页侧栏 · 版本灰框 / 顶部登录入口 / 累计运行时长');

test('服务端：/api/status 返回跨重启累计运行时长并持久化', () => {
  const src = read('server.js');
  assert.ok(/function getServiceUptimeTotalSeconds\(\)/.test(src), '必须提供累计运行时长');
  assert.ok(/service_uptime\.json/.test(src), '累计运行时长必须持久化到 data/service_uptime.json');
  assert.ok(/process\.hrtime\.bigint\(\)/.test(src), '进程内增量必须使用单调时钟，避免系统改时间导致跳变');
  assert.ok(/function loadServiceUptime\(\)/.test(src) && /loadServiceUptime\(\);/.test(src), '启动时必须读取上次累计值');
  assert.ok(/setInterval\(flushServiceUptimeNow, 30000\)/.test(src), '运行期间必须定时落盘');
  assert.ok(/flushServiceUptimeNow\(\);/.test(src), '退出/重启前必须落盘');
  assert.ok(!/getServiceUptimeTodaySeconds/.test(src), '不得再使用每日清零的旧口径');
  const hits = src.match(/uptimeSeconds: getServiceUptimeTotalSeconds\(\)/g) || [];
  assert.ok(hits.length >= 2, '游客与登录用户的 /api/status 都必须返回 uptimeSeconds');
});

test('前端：版本号灰框、运行状态显示时长、顶部仅保留主题切换', () => {
  const html = read('app/static/index.html');
  const appjs = read('app/static/app.js');
  const css = read('app/static/style.css');
  assert.ok(/id="side-version"/.test(html), '左下角必须有版本号节点');
  assert.ok(/\.side-version\{[\s\S]*?border:1px solid var\(--border\)[\s\S]*?background:var\(--bg-muted\)/.test(css), '版本号必须放在灰色框内');
  assert.ok(/id="side-uptime"/.test(html), '“服务在线”后必须有运行时长节点');
  assert.ok(/function formatServiceUptime\(seconds\)/.test(appjs), '前端必须格式化运行时长');
  assert.ok(/uptimeEl\.textContent = formatServiceUptime\(data\.uptimeSeconds\)/.test(appjs), '必须把累计运行时长写入侧栏');
  assert.ok(/id="theme-toggle"/.test(html), '顶部右侧必须保留主题切换');
  assert.ok(!/id="btn-auth-action"/.test(html), '顶部不得再显示“立即登录”按钮');
  assert.ok(/function syncSideVersionAccess\(isAuthed\)/.test(appjs), '左下角版本号必须有登录态权限同步');
  assert.ok(appjs.includes("el.onclick = enabled ? openReleaseNotesModal : null;"), '仅登录后允许点击版本号打开版本说明');
  assert.ok(/syncSideVersionAccess\(true\)/.test(appjs) && /syncSideVersionAccess\(false\)/.test(appjs), '登录/游客态都必须同步版本号点击权限');
  assert.ok(/\.side-version\.is-clickable/.test(css), '仅可点击状态显示手型光标');
});

test('系统设置：备份还原与重启保活入口迁入左侧系统设置，顶栏系统管理删除', () => {
  const html = read('app/static/index.html');
  const headerHtml = html.slice(0, html.indexOf('</header>'));
  assert.ok(!/id="settings-dropdown-container"/.test(headerHtml), '顶栏「系统管理」下拉必须删除');
  assert.ok(!/⚙️ 系统管理/.test(headerHtml), '顶栏不得再出现系统管理文字');
  const settingsStart = html.indexOf('id="page-settings"');
  const usersStart = html.indexOf('id="page-users"');
  assert.ok(settingsStart > 0 && usersStart > settingsStart, '系统设置页必须存在且位于用户页之前');
  const settingsPage = html.slice(settingsStart, usersStart);
  assert.ok(/📦 配置导出与备份还原/.test(settingsPage), '系统设置页必须包含配置导出与备份还原');
  assert.ok(
    settingsPage.indexOf('精准时间点自动化调度') < settingsPage.indexOf('配置导出与备份还原')
      && settingsPage.indexOf('配置导出与备份还原') < settingsPage.indexOf('平台与品牌个性化'),
    '配置导出与备份还原必须位于「精准时间点自动化调度」下方'
  );
  assert.ok(/onclick="openBackupModal\(\)"/.test(settingsPage), '系统设置页必须能打开备份还原');
  assert.ok(/onclick="restartKeeper\(\)"/.test(settingsPage), '系统设置页必须保留重启保活入口');
  assert.ok(!/page-foot-actions/.test(settingsPage), '系统设置页底部不得重复渲染取消/保存按钮');
});

test('版本：V3.6.2 版本说明与版本号必须同步', () => {
  const html = read('app/static/index.html');
  const pkg = JSON.parse(read('package.json'));
  assert.strictEqual(pkg.version, '3.6.2', 'package.json 必须为 3.6.2');
  assert.ok(/📌 当前版本: (?:<b>)?V3\.6\.2/.test(html), '侧栏版本号必须为 V3.6.2');
  assert.ok(/🚀 版本更新说明 \(V3\.6\.2\)/.test(html), '版本说明弹窗标题必须为 V3.6.2');
  assert.ok(/V3\.6\.2 TeleAgent 云电脑版/.test(html), '必须包含 V3.6.2 版本说明正文');
  assert.ok(/TeleAgent|CLINK|web-active/.test(html), '版本说明必须覆盖本次功能');
  assert.ok(/V3\.6\.1 移动端体验与云手机保活增强版/.test(html), '历史 V3.6.1 版本说明必须保留');
  assert.ok(/<div class="mark"><img src="\/static\/logo\.png/.test(html), '侧栏品牌图标必须使用 Logo 图片');
  assert.ok(/<div class="logo-icon"><img src="\/static\/logo\.png/.test(html), '顶部品牌图标必须使用 Logo 图片');
});

test('侧栏：品牌精简、支持收起展开、今日已有、累计运行无前缀', () => {
  const html = read('app/static/index.html');
  const appjs = read('app/static/app.js');
  const css = read('app/static/style.css');
  assert.ok(/<b>40086\.CN<\/b><b class="side-brand-subname">数字云运维<\/b>/.test(html), '品牌只保留 40086.CN 与数字云运维');
  assert.ok(!/多云资源观测 · 运维技术研究项目/.test(html), '品牌副标题必须删除');
  assert.ok(/id="side-collapse"/.test(html) && /function toggleSidebarCollapse\(\)/.test(appjs), '必须提供侧边栏收起/展开按钮');
  assert.ok(/html\.sidebar-collapsed \.app-sidebar\{width:72px/.test(css), '收起后侧边栏必须变为图标栏');
  assert.ok(/今日已有/.test(html) && !/>今日有</.test(html), '统计标签必须为今日已有');
  assert.ok(/uptimeEl\.textContent = formatServiceUptime\(data\.uptimeSeconds\)/.test(appjs), '累计运行只显示时长，标签与数值分离');
  assert.ok(/<span class="k">累计运行<\/span>\s*<span class="v" id="side-uptime">-<\/span>/.test(html), '累计运行必须与统计模块同样左右对齐');
  assert.ok(/\.side-card \.side-status-line\{gap:8px\}/.test(css), '运行状态与服务在线间距必须加大');
});

test('总览页：平台健康矩阵 / 异常待办 / 任务进度 / 快捷状态 / 重要动态', () => {
  const html = read('app/static/index.html');
  const appjs = read('app/static/app.js');
  const css = read('app/static/style.css');
  for (const id of ['overview-dashboard', 'ov-platform-list', 'ov-alert-list', 'ov-task-list', 'ov-activity-list', 'ov-uptime', 'ov-updates']) {
    assert.ok(html.includes(`id="${id}"`), `总览页缺少 ${id}`);
  }
  for (const fn of ['renderOverviewPlatforms', 'renderOverviewAlerts', 'renderOverviewTasks', 'renderOverviewActivity', 'renderOverviewDashboard']) {
    assert.ok(new RegExp(`function ${fn}\(\)`).test(appjs), `缺少总览渲染函数 ${fn}`);
  }
  assert.ok(/renderAccounts\(\);\s*renderOverviewDashboard\(\);/.test(appjs), '账号数据刷新后必须同步刷新总览');
  assert.ok(/scheduleOverviewActivityRender\(\)/.test(appjs), '实时日志必须刷新最近重要动态');
  assert.ok(/\.ov-grid\{[^}]*grid-template-columns:minmax\(0,1\.55fr\)/.test(css), '总览双栏布局必须有响应式样式');
});

test('页面：总览 / 账号管理 / 运行日志拆分为独立页面与路由', () => {
  const html = read('app/static/index.html');
  const appjs = read('app/static/app.js');
  const server = read('server.js');
  const dashboardAt = html.indexOf('id="page-dashboard"');
  const accountsAt = html.indexOf('id="page-accounts"');
  const logsAt = html.indexOf('id="page-logs"');
  assert.ok(dashboardAt > 0 && accountsAt > dashboardAt && logsAt > accountsAt, '三个独立页面必须按总览/账号/日志顺序存在');
  const accountsPage = html.slice(accountsAt, logsAt);
  assert.ok(/id="accounts-container"/.test(accountsPage), '账号卡片必须位于账号管理页面');
  const logsPage = html.slice(logsAt, html.indexOf('id="page-settings"'));
  assert.ok(/id="main-log-panel"/.test(logsPage), '日志面板必须位于运行日志页面');
  assert.ok(/data-page="accounts"[^>]*onclick="navigateToPage\('accounts'\)"/.test(html), '账号管理必须跳转独立路由');
  assert.ok(/data-page="logs"[^>]*onclick="navigateToPage\('logs'\)"/.test(html), '运行日志必须跳转独立路由');
  assert.ok(/accounts: "\/accounts"/.test(appjs) && /logs: "\/logs"/.test(appjs), '必须声明 /accounts 与 /logs 路由');
  assert.ok(server.includes("pathname === '/accounts'") && server.includes("pathname === '/logs'"), '服务端必须支持直接访问两个页面');
});

test('个人中心：侧栏登录后进入独立页面，包含身份/通知/密码/退出', () => {
  const html = read('app/static/index.html');
  const appjs = read('app/static/app.js');
  const server = read('server.js');
  const navStart = html.indexOf('<nav class="side-nav">');
  const navEnd = html.indexOf('</nav>', navStart);
  const nav = html.slice(navStart, navEnd);
  assert.ok(/class="auth-only"[^>]*onclick="navigateToPage\('profile'\)"/.test(nav), '侧栏个人中心必须仅登录后显示并跳转独立页面');
  const headerHtml = html.slice(0, html.indexOf('</header>'));
  assert.ok(!/user-dropdown-container|header-avatar|dropdown-username/.test(headerHtml), '顶栏个人头像下拉必须删除');
  assert.ok(/id="page-profile"/.test(html), '必须有个人中心独立页面');
  assert.ok(!/id="personal-center-modal"/.test(html), '个人中心不得再使用弹窗');
  for (const text of ['登录身份', '个人消息通知设置', '修改密码', '退出登录']) {
    assert.ok(html.includes(text), `个人中心必须包含：${text}`);
  }
  assert.ok(/id="pc-notify-section"/.test(html) && /id="pc-security-section"/.test(html), '通知与密码必须内联在个人中心页面');
  assert.ok(!/id="user-notify-modal"/.test(html) && !/id="change-pwd-modal"/.test(html), '通知与密码不得再使用弹窗');
  for (const id of ['user-notify-enabled', 'user-notify-channel', 'new-user-pwd', 'confirm-user-pwd']) {
    assert.ok(html.includes(`id="${id}"`), `个人中心必须包含表单字段 ${id}`);
  }
  assert.ok(/onclick="saveUserNotify\(\)"/.test(html) && /onclick="submitChangePassword\(\)"/.test(html), '内联表单必须有保存/提交按钮');
  assert.ok(/const PAGE_PATHS = \{[^}]*profile: "\/profile"/.test(appjs), '个人中心必须有独立路由 /profile');
  assert.ok(/function renderPersonalCenterProfile\(\)/.test(appjs), '必须有个人中心页面渲染函数');
  assert.ok(server.includes("pathname === '/profile'"), '服务端必须能直接访问 /profile');
  assert.ok(/function openUserNotifyModal\(\)/.test(appjs) && /function openChangePwdModal\(\)/.test(appjs) && /logoutUser\(\)/.test(appjs), '三个操作必须接线');
  assert.ok(/navigateToPage\("profile"\)/.test(appjs), '顶栏快捷入口必须跳转到个人中心页面而非弹窗');
  const identityAt = html.indexOf('id="pc-avatar"');
  const logoutAt = html.indexOf('onclick="openLogoutConfirm()"');
  const securityAt = html.indexOf('id="pc-security-section"');
  const notifyAt = html.indexOf('id="pc-notify-section"');
  assert.ok(identityAt > 0 && logoutAt > identityAt && logoutAt < securityAt, '退出登录必须位于登录身份之后、内容区之前');
  assert.ok(/class="pc-profile-grid"/.test(html) && securityAt < notifyAt, '账号与安全必须在个人消息通知设置前面，并水平排列');
  assert.ok(/\.pc-profile-grid\{[^}]*grid-template-columns:repeat\(2/.test(read('app/static/style.css')), '个人中心内容区必须双栏布局');
  assert.ok(/id="logout-confirm-modal"/.test(html), '退出登录必须有确认弹窗');
  assert.ok(/onclick="closeModal\('logout-confirm-modal'\)">取消/.test(html) && /onclick="confirmLogout\(\)">确认退出/.test(html), '退出确认必须提供取消与确认退出');
  assert.ok(/function openLogoutConfirm\(\)/.test(appjs) && /function confirmLogout\(\)/.test(appjs), '退出确认函数必须接线');
});

test('免责声明：位于版本号下方，游客无需登录即可点击查看全文', () => {
  const html = read('app/static/index.html');
  const css = read('app/static/style.css');
  const versionAt = html.indexOf('id="side-version"');
  const disclaimerAt = html.indexOf('id="side-disclaimer"');
  assert.ok(versionAt > 0 && disclaimerAt > versionAt, '免责声明入口必须位于版本号下方');
  assert.ok(/onclick="openModal\('disclaimer-modal'\)"/.test(html), '免责声明入口必须可点击打开弹窗');
  assert.ok(/id="disclaimer-modal"/.test(html), '必须有免责声明弹窗');
  for (const text of [
    '本项目为个人技术学习、网络协议研究演示项目',
    '本项目不提供账号托管、自动操控、代运维等服务',
    '禁止用于非本人账号、违规批量访问等场景',
    '所有操作风险由使用者自行承担'
  ]) {
    assert.ok(html.includes(text), `免责声明必须包含：${text}`);
  }
  assert.ok(/\.side-disclaimer\{/.test(css), '免责声明入口必须有配套样式');
  assert.ok(!/class="[^"]*auth-only[^"]*"[^>]*id="side-disclaimer"/.test(html), '免责声明不得限制为登录用户可见');
});

test('手机端：侧边栏以抽屉形式保留，顶部菜单按钮可打开', () => {
  const html = read('app/static/index.html');
  const appjs = read('app/static/app.js');
  const css = read('app/static/style.css');
  assert.ok(/class="app-sidebar" id="app-sidebar"/.test(html), '侧边栏必须有可被菜单按钮控制的 id');
  assert.ok(/id="mobile-nav-toggle"/.test(html), '手机端必须有 ☰ 菜单按钮');
  assert.ok(/id="mobile-nav-backdrop"/.test(html), '手机端必须有抽屉遮罩');
  assert.ok(/id="side-close"/.test(html), '手机端抽屉必须有“关闭”按钮');
  assert.ok(/function openMobileNav\(\)/.test(appjs) && /function closeMobileNav\(\)/.test(appjs) && /function toggleMobileNav\(\)/.test(appjs), '必须提供抽屉开关函数');
  assert.ok(/window\.innerWidth > 860[\s\S]{0,40}closeMobileNav\(\)/.test(appjs), '恢复桌面宽度时必须自动收起抽屉');
  assert.ok(/body\.mobile-nav-open \.app-sidebar\{transform:translateX\(0\)\}/.test(css), '抽屉打开时必须滑入侧边栏');
  assert.ok(/@media \(max-width:860px\)[\s\S]*?\.side-foot\{display:flex\}/.test(css), '手机端抽屉必须保留统计与版本区域');
  assert.ok(/body:not\(\.is-authed\) \.header-actions\{[^}]*justify-content:flex-end/.test(css), '游客手机端主题切换必须靠右');
  assert.ok(/\.title-group h1\{[^}]*display:block[^}]*white-space:normal/.test(css), '手机端主标题必须自然换行完整展开');
  assert.ok(/\.title-group p\{[^}]*display:block[^}]*white-space:normal/.test(css), '手机端副标题必须完整显示');
  assert.ok(!/body:not\(\.is-authed\) \.title-group p\{display:none\}/.test(css), '游客手机端不得隐藏副标题');
});

// ============================================================================
// 组 · TeleAgent 云电脑（manager API + CLINK 会话保活）
// ----------------------------------------------------------------------------
// 该平台有两层空闲判定：实例生命周期（manager API）与桌面会话（CLINK）。
// 断言的目的是锁死三条底线：
//   ① 调度器只做幂等收敛，绝不代发 connect/refresh（第二套真相 = 双重心跳）；
//   ② 会话 READY 期间不得重新换票（新票据会顶掉自己）；
//   ③ 凭据只落加密字段，序列化不把 Token 回传给浏览器。
// ============================================================================
test('TeleAgent：connectURL token 提取必须兼容 hash / query / 缺失', () => {
  const { extractConnectToken } = teleagentApi;
  assert.strictEqual(extractConnectToken('https://x/y#/desk?token=abc&a=1'), 'abc');
  assert.strictEqual(extractConnectToken('https://x/y?token=def'), 'def');
  assert.strictEqual(extractConnectToken('https://x/y#token=ghi'), 'ghi');
  assert.strictEqual(extractConnectToken('https://x/y'), '');
});

test('TeleAgent：Cookie 只取 operationToken，不把整段 Cookie 当凭据', () => {
  const { normalizeOperationToken } = teleagentApi;
  assert.strictEqual(normalizeOperationToken('operationToken=abc.def; other=1'), 'abc.def');
  assert.strictEqual(normalizeOperationToken('  abc.def  '), 'abc.def');
});

test('TeleAgent：SPICE ticket 必须是 k 字节裸 RSA，且 EM 首字节为 0', () => {
  const crypto = require('crypto');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const ticket = spiceTicket(der);
  assert.strictEqual(ticket.length, 128, '1024-bit 公钥必须得到 128 字节 ticket');
  const em = crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_NO_PADDING }, ticket);
  assert.strictEqual(em[0], 0, 'OAEP 编码后的 EM 首字节必须为 0');
  assert.strictEqual(em.length, 128);
});

test('TeleAgent：112 登录信息必须 36 字节头 + NUL 串，偏移正确', () => {
  const buf = buildLoginInfo(1234, 'tok', '60', 'web_x', '');
  const tokenLen = Buffer.byteLength('tok') + 1;
  assert.strictEqual(buf.readUInt32LE(0), 1234);
  assert.strictEqual(buf.readUInt32LE(4), tokenLen);
  assert.strictEqual(buf.readUInt32LE(8), 36);
  assert.strictEqual(buf.toString('utf8', 36, 36 + tokenLen - 1), 'tok');
  assert.strictEqual(
    buf.length,
    36 + tokenLen + Buffer.byteLength('60') + 1 + Buffer.byteLength('web_x') + 1 + 1
  );
});

test('TeleAgent：JWT exp 解析必须容错', () => {
  const payload = Buffer.from(JSON.stringify({ exp: 2000000000 })).toString('base64url');
  assert.strictEqual(decodeJwtExp('a.' + payload + '.c'), 2000000000);
  assert.strictEqual(decodeJwtExp('bad'), 0);
});

test('TeleAgent：会员等级与天翼云一致（vip），共享云电脑配额', () => {
  assert.strictEqual(membership.PLATFORM_REQUIREMENT.teleagent, 'vip');
  assert.strictEqual(membership.PLATFORM_LABEL.teleagent, 'TeleAgent 云电脑');
});

test('TeleAgent：server.js 必须有独立添加/凭据/入口路由，序列化不回传 Token', () => {
  const server = read('server.js');
  assert.ok(server.includes("pathname === '/api/accounts/teleagent/add'"), '缺少 TeleAgent 添加路由');
  assert.ok(server.includes("pathname.includes('/teleagent/')"), '缺少 TeleAgent 动作路由');
  assert.ok(server.includes('TeleAgentClient'), '未接入 TeleAgentClient');
  assert.ok(
    /platform === 'teleagent'[\s\S]{0,600}operationTokenEnc/.test(server),
    '序列化分支必须显式剥离 operationTokenEnc'
  );
});

test('TeleAgent：调度器只做幂等收敛，绝不代发 connect/refresh', () => {
  const sched = read('app/tasks/scheduler.js');
  const start = sched.indexOf("if (acc.platform === 'teleagent') {");
  const end = sched.indexOf("if (acc.platform === 'cloudphone') {", start);
  assert.ok(start > -1 && end > start, '未找到 TeleAgent 调度分支');
  const block = sched.slice(start, end);
  assert.ok(/startKeepAliveWorker/.test(block) && /stopKeepAliveWorker/.test(block), '分支必须按 taskGate 启停 worker');
  assert.ok(
    !/connectInstance|refreshInstance|ensureInstance|instance\/connect/.test(block),
    '调度器不得代发平台动作（否则 session READY 期间换票会顶掉自己）'
  );
});

test('TeleAgent：前端必须有添加面板、保存入口与专属卡片', () => {
  const js = read('app/static/app.js');
  const html = read('app/static/index.html');
  assert.ok(html.includes('panel-add-teleagent'), '缺少 TeleAgent 添加面板');
  assert.ok(html.includes("switchAddAccountPlatform('teleagent')"), '缺少平台 Tab');
  assert.ok(js.includes('saveTeleAgentAccount'), '缺少保存入口');
  assert.ok(js.includes("acc.platform === 'teleagent'"), '缺少 TeleAgent 专属卡片分支');
});

testAsync('TeleAgent API：业务错误码必须抛错，HTTP 401 必须识别为凭据失效', async () => {
  const mk = (json, statusCode = 200) => async () => ({
    statusCode,
    headers: {},
    text: JSON.stringify(json),
    json
  });

  const okApi = new teleagentApi.TeleAgentApi({
    token: 't',
    transport: mk({ error: { code: 0 }, data: [{ id: 'i1', status: 100 }] })
  });
  const list = await okApi.listInstances();
  assert.strictEqual(list[0].id, 'i1');

  const bad = new teleagentApi.TeleAgentApi({
    token: 't',
    transport: mk({ error: { code: 500, message: 'boom' } })
  });
  await assert.rejects(() => bad.listInstances(), /boom/);

  const auth = new teleagentApi.TeleAgentApi({ token: 't', transport: mk({}, 401) });
  await assert.rejects(() => auth.listInstances(), (e) => teleagentApi.isAuthError(e));
});

testAsync('TeleAgent API：connect 缺 connectURL 必须报错，不得假装换票成功', async () => {
  const mk = (json) => async () => ({ statusCode: 200, headers: {}, text: JSON.stringify(json), json });
  const api = new teleagentApi.TeleAgentApi({ token: 't', transport: mk({ error: { code: 0 }, data: {} }) });
  await assert.rejects(() => api.connectInstance('i1'), /connectURL/);
});

test('TeleAgent 登录：AAD 必须与官方客户端拼接顺序一致', () => {
  assert.strictEqual(
    teleagentLogin.buildAad({
      loginName: 'a@b.com',
      keyId: 'kid',
      timestamp: 123,
      requestId: 'rid',
      clientId: 'cid'
    }),
    'loginName=a@b.com&keyId=kid&timestamp=123&requestId=rid&clientId=cid'
  );
});

test('TeleAgent 登录：PNG 解码与滑块模板匹配必须可用', () => {
  const zlib = require('zlib');
  const table = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c;
    }
    return t;
  })();
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const makePng = (width, height, ch, pixels) => {
    const colorType = ch === 4 ? 6 : 2;
    const stride = width * ch;
    const raw = Buffer.alloc(height * (stride + 1));
    for (let y = 0; y < height; y++) {
      raw[y * (stride + 1)] = 0; // filter: None
      pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
    }
    const chunk = (type, payload) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(payload.length);
      const body = Buffer.concat([Buffer.from(type, 'ascii'), payload]);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(body));
      return Buffer.concat([len, body, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = colorType;
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', zlib.deflateSync(raw)),
      chunk('IEND', Buffer.alloc(0))
    ]);
  };

  const width = 24;
  const height = 12;
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      pixels[i] = (x * 37 + y * 11) & 0xff;
      pixels[i + 1] = (x * 13 + y * 29) & 0xff;
      pixels[i + 2] = (x * 7 + y * 53) & 0xff;
    }
  }
  const orig = makePng(width, height, 3, pixels);
  const decoded = teleagentLogin.decodePng(orig);
  assert.strictEqual(decoded.width, width);
  assert.strictEqual(decoded.height, height);
  assert.strictEqual(decoded.ch, 3);
  assert.strictEqual(decoded.data[0], pixels[0]);

  // 官方 jigsaw 图是「与页面同高的窄条」：拼图块在其真实 y 位置，其余透明。
  // 因此这里也生成 10×12 的 RGBA 条带，块位于 y=2，x 偏移由模板匹配求出。
  const pw = 10;
  const px = 7;
  const py = 2;
  const piece = Buffer.alloc(pw * height * 4);
  for (let y = py; y < py + 10; y++) {
    for (let x = 0; x < pw; x++) {
      const src = (y * width + (px + x)) * 3;
      const dst = (y * pw + x) * 4;
      piece[dst] = pixels[src];
      piece[dst + 1] = pixels[src + 1];
      piece[dst + 2] = pixels[src + 2];
      piece[dst + 3] = 255;
    }
  }
  const jigsaw = makePng(pw, height, 4, piece);
  const solved = teleagentLogin.solveOffsetByTemplate(orig, jigsaw);
  assert.strictEqual(solved.x, px, '模板匹配必须找回滑块 x 偏移');
  assert.ok(solved.score < 0.001, '完全匹配时差异应接近 0');
});

testAsync('TeleAgent：账号密码登录成功后必须写回加密 Token 并更新 API', async () => {
  const acc = {
    id: 'ta_test',
    platform: 'teleagent',
    name: 't',
    user: '13800000000',
    passwordEnc: 'pw',
    operationTokenEnc: '',
    features: { keepAlive: true },
    stats: {}
  };
  let used = null;
  const client = new TeleAgentClient(acc, {
    decryptPassword: (s) => s,
    encryptPassword: (s) => 'ENC:' + s,
    resolveTaskEnabled: () => ({ enabled: true }),
    login: {
      loginByPassword: async (user, password) => {
        used = [user, password];
        return { operationToken: 'new-token' };
      }
    },
    apiTransport: async () => ({ statusCode: 200, headers: {}, text: '{}', json: { error: { code: 0 }, data: [] } })
  });
  const ok = await client.relogin('manual');
  assert.strictEqual(ok, true);
  assert.deepStrictEqual(used, ['13800000000', 'pw']);
  assert.strictEqual(acc.operationTokenEnc, 'ENC:new-token');
  assert.strictEqual(client.api.token, 'new-token');
});

testAsync('TeleAgent 登录：密码必须按官方协议加密，回跳 Set-Cookie 必须被捕获', async () => {
  const crypto = require('crypto');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  let loginBody = null;

  const fetchImpl = async (url, init) => {
    const target = String(url);
    if (target.includes('/accountNameLogin')) {
      loginBody = JSON.parse(init.body);
      return new Response(JSON.stringify({
        code: '10980001',
        data: { redirectUri: 'https://agent.teleai.com.cn/superCowork/sapi/cowork/auth?code=one' }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (target.includes('/superCowork/sapi/cowork/auth')) {
      return new Response('<html></html>', {
        status: 200,
        headers: { 'set-cookie': 'operationToken=abc.def.ghi; Path=/; HttpOnly' }
      });
    }
    throw new Error('unexpected request: ' + target);
  };

  const login = new teleagentLogin.TeleAgentLogin({ fetchImpl });
  login.getRsaKey = async () => ({ publicKey: publicB64, keyId: 'kid' });
  login.solveCaptcha = async () => ({ captchaVerification: 'cap' });

  const r = await login.loginByPassword('User@Example.com', 'Secret123');
  assert.strictEqual(r.operationToken, 'abc.def.ghi');
  assert.strictEqual(loginBody.loginName, 'user@example.com');
  assert.strictEqual(loginBody.captchaCheckResult.captchaVerification, 'cap');

  const keyIv = crypto.privateDecrypt(
    {
      key: privateKey,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256'
    },
    Buffer.from(loginBody.encryptedKeyIv, 'base64')
  );
  const aesKey = keyIv.subarray(0, 16);
  const iv = keyIv.subarray(16, 28);
  const aad = teleagentLogin.buildAad({
    loginName: loginBody.loginName,
    keyId: loginBody.keyId,
    timestamp: loginBody.timestamp,
    requestId: loginBody.requestId,
    clientId: loginBody.clientId
  });
  const decipher = crypto.createDecipheriv('aes-128-gcm', aesKey, iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(Buffer.from(loginBody.tag, 'base64'));
  const password = Buffer.concat([
    decipher.update(Buffer.from(loginBody.ciphertext, 'base64')),
    decipher.final()
  ]).toString('utf8');
  assert.strictEqual(password, 'Secret123');
});

test('TeleAgent：观看页心跳必须能续期让位，关闭后自动恢复保活', () => {
  const { KeepAliveWorker } = require('../app/teleagent/keepalive_worker');
  const w = new KeepAliveWorker({ account: {}, api: {}, log: () => {} });
  w.running = false;

  w.holdFor(60000);
  assert.strictEqual(w.state, 'yield', '观看页心跳必须让保活进入让位');
  assert.ok(w.yieldUntil > Date.now() + 50000, '心跳必须续出新的让位截止时间');
  const firstUntil = w.yieldUntil;
  w.holdFor(60000);
  assert.ok(w.yieldUntil >= firstUntil, '重复心跳必须延长而不是缩短让位');
  w.resumeNow();
  assert.strictEqual(w.yieldUntil, 0, 'resumeNow 必须立即清除让位');

  w.resumeNow();
  assert.ok(w.resumeGraceUntil > Date.now(), 'resumeNow 必须开启 30 秒恢复宽限');
  w._onKicked('旧会话尚未释放');
  assert.strictEqual(w.state, 'error', '宽限期内被踢不能直接让位 30 分钟');
  assert.strictEqual(w.yieldUntil, 0);
  assert.ok(w.nextRetryAt > Date.now(), '应安排 10 秒短退避');

  w.resumeGraceUntil = 0;
  w._onKicked('真人接管');
  assert.strictEqual(w.state, 'yield');
  assert.ok(w.yieldUntil > Date.now() + 1000, '宽限期外仍按被接管让位');

  const viewer = read('app/static/teleagent-viewer.html');
  assert.ok(viewer.includes('/web-active'), '观看页必须复用天翼云电脑的 web-active 心跳');
  assert.ok(viewer.includes('/web-close'), '观看页必须复用天翼云电脑的 web-close 关闭恢复');
  assert.ok(viewer.includes('beforeunload') || viewer.includes('pagehide'), '观看页必须监听页面关闭');
  assert.ok(viewer.includes('setInterval(beat, 5000)'), '观看页必须 5 秒一次心跳');
  assert.ok(viewer.includes('navigator.sendBeacon'), '关闭时必须用 sendBeacon 才能送达');
  assert.ok(viewer.includes('holdSec: 60'), '观看页必须用 60 秒短让位窗口');

  const server = read('server.js');
  assert.ok(
    /acc\.platform === 'teleagent'[\s\S]{0,200}holdFor\(15000\)/.test(server),
    'web-active 必须为 TeleAgent 续 15 秒让位'
  );
  assert.ok(
    /acc\.platform === 'teleagent'[\s\S]{0,200}resumeNow\(\)/.test(server),
    'web-close 必须为 TeleAgent 立即恢复保活'
  );

  const js = read('app/static/app.js');
  assert.ok(js.includes('/teleagent-viewer?accId='), '面板必须打开同源观看页');
  assert.ok(!js.includes('watchTeleAgentDesktopClose'), '不得再依赖不可靠的 window.closed 轮询');
});

test('TeleAgent：添加账号必须支持账号密码，且密码只加密落盘、不回传', () => {
  const server = read('server.js');
  assert.ok(server.includes('TeleAgentLogin'), '未接入账号密码登录模块');
  assert.ok(server.includes('passwordEnc: password ? encryptPassword(password)'), '密码必须以 passwordEnc 落盘');
  assert.ok(
    /platform === 'teleagent'[\s\S]{0,800}hasPassword/.test(server),
    '序列化必须只暴露 hasPassword，不回传密码密文'
  );
  const html = read('app/static/index.html');
  assert.ok(html.includes('teleagent-password'), '添加/编辑面板缺少密码输入');
  assert.ok(html.includes('teleagent-auth-mode'), '缺少登录方式切换');
  const js = read('app/static/app.js');
  assert.ok(js.includes('reloginTeleAgent'), '缺少手动触发账号密码登录的入口');
});

// ============================================================================
// 汇总输出（先跑完全部异步断言，再统一出结果）
// ============================================================================
(async () => {
  for (const t of asyncTests) {
    try {
      await t.fn();
      passed++;
      lines.push(`  ok    ${t.name}`);
    } catch (e) {
      failed++;
      const msg = String(e && e.message ? e.message : e).split('\n').join('\n        ');
      lines.push(`  FAIL  ${t.name}`);
      lines.push(`        ${msg}`);
    }
  }

  console.log(lines.join('\n'));
  console.log('\n' + '='.repeat(64));
  console.log(`通过 ${passed} 项，失败 ${failed} 项`);
  console.log('='.repeat(64));

  // 显式退出：测试中可能残留定时器（保活循环句柄 / 永不回包的本地服务端），
  // 不能让进程挂在这里。
  process.exit(failed > 0 ? 1 : 0);
})();
