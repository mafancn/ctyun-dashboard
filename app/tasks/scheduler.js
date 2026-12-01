const { executeNativeAiChat, executeNativeSign, executeNativeHang } = require('./native_tasks');
const { CloudphoneProbeCoordinator } = require('./cloudphone_probe');

function getBeijingDate() {
  const d = new Date();
  return new Date(d.toLocaleString('en-US', { timeZone: 'Asia/Shanghai' }));
}

function getBeijingDateStr() {
  const d = new Date();
  return d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
}

function getBeijingTimeString() {
  const d = new Date();
  return d.toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' });
}

function matchCronField(field, val) {
  if (field === '*') return true;
  const parts = field.split(',');
  for (const part of parts) {
    if (part.includes('/')) {
      const [range, step] = part.split('/');
      const stepNum = parseInt(step, 10);
      if (range === '*') {
        if (val % stepNum === 0) return true;
      } else {
        const [start, end] = range.split('-').map(Number);
        if (val >= start && val <= end && (val - start) % stepNum === 0) return true;
      }
    } else if (part.includes('-')) {
      const [start, end] = part.split('-').map(Number);
      if (val >= start && val <= end) return true;
    } else {
      if (parseInt(part, 10) === val) return true;
    }
  }
  return false;
}

function shouldRunCron(cronExpr, date = new Date()) {
  if (!cronExpr) return false;
  const parts = cronExpr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const [minStr, hourStr, domStr, monthStr, dowStr] = parts;
  const min = date.getMinutes();
  const hour = date.getHours();
  const dom = date.getDate();
  const month = date.getMonth() + 1;
  const dow = date.getDay();

  return matchCronField(minStr, min) &&
         matchCronField(hourStr, hour) &&
         matchCronField(domStr, dom) &&
         matchCronField(monthStr, month) &&
         matchCronField(dowStr, dow);
}

/** 把任意时间点转换为“北京时间墙钟”Date（字段即北京时间），与 getBeijingDate 同口径。 */
function toBeijingWall(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (!d || Number.isNaN(d.getTime())) return null;
  return new Date(d.toLocaleString('en-US', { timeZone: 'Asia/Shanghai' }));
}

function toMinuteOfDay(d) {
  return d.getHours() * 60 + d.getMinutes();
}

/**
 * 今日 00:00 ~ now 之间，cron 表达式最近一次触发的分钟数（0~1439）。
 * 今日尚未触发返回 null。分钟粒度遍历，兼容 "0 3,20 * * *" 这类多触发表达式。
 */
function lastCronMinuteToday(cronExpr, nowBj) {
  if (!cronExpr || !String(cronExpr).trim()) return null;
  const end = toMinuteOfDay(nowBj);
  const dayStart = new Date(nowBj);
  dayStart.setHours(0, 0, 0, 0);
  let last = null;
  for (let m = 0; m <= end; m++) {
    const d = new Date(dayStart.getTime() + m * 60000);
    if (shouldRunCron(cronExpr, d)) last = m;
  }
  return last;
}

/** 今日 "HH:MM" 列表里 <= now 的最晚一枚，返回分钟数；没有则 null。 */
function lastExecuteMinuteToday(rawTimes, nowBj) {
  const end = toMinuteOfDay(nowBj);
  let last = null;
  for (const part of String(rawTimes || '').split(/[,，\s]+/)) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(part.trim());
    if (!m) continue;
    const minutes = Number(m[1]) * 60 + Number(m[2]);
    if (minutes <= end && (last === null || minutes > last)) last = minutes;
  }
  return last;
}

/**
 * 按账号归属（ownerId）对汇总行分组。
 * 个人消息通知只能发送给自己名下的账号：历史上汇总通知走全局设置，
 * 会把所有用户的账号明细推送给每一个用户，这里按 ownerId 切开杜绝串推。
 * 缺失 ownerId 的历史账号按管理员口径归入 u_admin，与账号闸门保持一致。
 */
function groupSummaryByOwner(summaryResults) {
  const grouped = new Map();
  for (const row of summaryResults || []) {
    const ownerId = (row && row.ownerId) || 'u_admin';
    if (!grouped.has(ownerId)) grouped.set(ownerId, []);
    grouped.get(ownerId).push(row);
  }
  return grouped;
}

class TaskScheduler {
  constructor({ getAccounts, getSettings, getClient, appendLog, sendNotification, saveConfig, probeCoordinator, nowProvider, getMemberGate, startAccountAutomation, stopAccountAutomation }) {
    this.getAccounts = getAccounts;
    this.getSettings = getSettings;
    this.getClient = getClient;
    this.appendLog = appendLog;
    this.sendNotification = sendNotification;
    this.saveConfig = saveConfig;
    // 会员闸门与启停回调由 server.js 注入（调度器不解释会员规则，避免第二套真相）。
    this.getMemberGate = typeof getMemberGate === 'function' ? getMemberGate : null;
    this.startAccountAutomation = typeof startAccountAutomation === 'function' ? startAccountAutomation : null;
    this.stopAccountAutomation = typeof stopAccountAutomation === 'function' ? stopAccountAutomation : null;
    // 上次会员准入结果（accId -> boolean）：只在状态翻转时停机/恢复并写日志，避免 30 秒刷屏。
    this.memberGateState = new Map();
    // 便于测试注入固定时钟；默认返回“北京时间墙钟”Date（字段即北京时间）。
    this.nowProvider = typeof nowProvider === 'function' ? nowProvider : getBeijingDate;
    // 新账号补跑检测：每分钟最多扫一次，且同一账号不会并发重复补跑。
    this.catchupScanRunning = false;
    this.lastCatchupScanMinute = '';
    this.catchupAccounts = new Set();
    this.timer = null;
    this.probeTickRunning = false;
    this.lastTriggerMinute = '';
    this.lastCompletedDate = '';
    this.isRunning = false;
    // 巡检协调器只由 TaskScheduler 的 30s heartbeat 驱动，不新增独立调度器。
    // 【2026-10-29 用户要求】新增显式 opt-in 的 hourly 生命周期；旧部署残留的
    // CLOUDPHONE_LIFECYCLE_MODE=probe 仍归一为 continuous，避免意外激活。
    const requestedLifecycle = String(process.env.CLOUDPHONE_LIFECYCLE_MODE || '').trim().toLowerCase();
    this.cloudphoneLifecycleMode = requestedLifecycle === 'hourly' ? 'hourly' : 'continuous';
    this.probeCoordinator = probeCoordinator || new CloudphoneProbeCoordinator({
      getAccounts: this.getAccounts,
      getClient: this.getClient,
      taskGate: (acc, client) => this.taskGate(acc, 'keepAlive', client || this.getClient(acc)),
      appendLog: this.appendLog,
      saveConfig: this.saveConfig,
      sendNotification: this.sendNotification,
      isBusy: () => this.isRunning,
      env: { ...process.env, CLOUDPHONE_LIFECYCLE_MODE: this.cloudphoneLifecycleMode }
    });
  }

  /**
   * 开关语义统一入口 (暗线 A 的结构性修复 · 与 server.js resolveTaskEnabled 同源)
   * ----------------------------------------------------------
   * 历史缺陷：调度器各处就地读取 acc.features.autoSign / aiChat / cloudHang / keepAlive，
   * 与"任务类型常量 sign"之间存在名称漂移风险（打卡的账号级字段叫 autoSign，任务类型叫 sign），
   * 一旦某处写错字段名，开关就会静默失效 —— 这正是"关掉打卡但任务照跑"类投诉的根源。
   * 现在统一走 client.resolveTask()；client 不支持时按同一套映射就地兜底。
   */
  taskGate(acc, taskType, client) {
    // 会员总闸优先：到期/平台降级时任何任务都不允许执行。
    if (!this.memberGate(acc)) return false;
    const c = client || this.getClient(acc);
    if (c && typeof c.resolveTask === 'function') {
      return c.resolveTask(taskType).enabled;
    }
    // 兜底：与 server.js 的 TASK_FEATURE_KEY 保持一致（sign -> autoSign）
    const key = taskType === 'sign' ? 'autoSign' : taskType;
    if (acc.enabled === false) return false;
    return (acc.features || {})[key] !== false;
  }

  /**
   * 账号维度的会员准入。未注入闸门（单测/旧部署）时一律放行。
   */
  memberGate(acc) {
    if (!this.getMemberGate || !acc) return true;
    try {
      return this.getMemberGate(acc).allowed !== false;
    } catch (e) {
      // 判定异常时按“允许”处理，避免因配置脏数据误停全部用户；
      // 服务端 resolveTaskEnabled 里仍有同一道闸门兜底。
      return true;
    }
  }

  /**
   * 会员状态巡检（30 秒一次，随 heartbeatTick 执行，不新增调度器）。
   * - 冻结期间每一轮都执行停机：即便 worker 是冻结后由“重新登录/手动操作”启动的，
   *   也会在 30 秒内被收敛（停机是幂等的，只在 worker 运行时才真正动作）；
   * - 到期/降级日志按 owner 聚合，只写一次，避免一个用户几十个账号刷屏；
   * - false → true（续费/升级）按平台差异重新拉起自动化。
   */
  membershipSweep() {
    const accounts = this.getAccounts() || [];
    const frozenByOwner = new Map();
    for (const acc of accounts) {
      if (!acc || !acc.id) continue;
      const allowed = this.memberGate(acc);
      const prev = this.memberGateState.get(acc.id);
      this.memberGateState.set(acc.id, allowed);

      if (!allowed) {
        try {
          if (this.stopAccountAutomation) this.stopAccountAutomation(acc);
          else {
            const client = this.getClient(acc);
            if (client && client.workerRunning) client.stopKeepAliveWorker();
            if (client && typeof client.clearHangRetry === 'function') client.clearHangRetry();
          }
        } catch (e) { /* 停机失败不阻塞巡检；下一轮还会再试 */ }
        if (prev === true) {
          const ownerId = acc.ownerId || 'u_admin';
          const entry = frozenByOwner.get(ownerId) || { count: 0, sample: [] };
          entry.count += 1;
          if (entry.sample.length < 2) entry.sample.push(acc.name || acc.user || acc.id);
          frozenByOwner.set(ownerId, entry);
        }
        continue;
      }

      if (prev === false && acc.enabled !== false) {
        try {
          if (this.startAccountAutomation) this.startAccountAutomation(acc);
        } catch (e) { /* 恢复失败留待用户手动开启或下一轮调度 */ }
        this.appendLog('Membership', `[${acc.name || acc.user || acc.id}] 会员已恢复，正在重新拉起该账号的自动化。`, 'success', acc.name, acc.platform);
      }
    }

    for (const [ownerId, entry] of frozenByOwner.entries()) {
      const suffix = entry.count > entry.sample.length ? ' 等' : '';
      this.appendLog(
        'Membership',
        `用户 [${ownerId}] 的会员已到期或当前等级不覆盖部分平台，已停止 ${entry.count} 个账号的自动化（${entry.sample.join('、')}${suffix}）。续费后会自动恢复。`,
        'warning'
      );
    }
  }

  start() {
    this.appendLog('Scheduler', '⏰ 自动化调度引擎已启动 (准时时间点主导 + 30秒无缝巡检)...', 'success');
    // 立即计算并挂载下一次精准时间点延时器
    this.scheduleNextRun();
    // 同时启动轻量级 30 秒轮询看门狗：防止设置热更新失效、跨日兜底，并支持高级分项Cron自定义触发
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => this.heartbeatTick(), 30000);
    // 立即执行一次开机/重启检测
    setTimeout(() => this.checkStartupCatchup(), 2000);
    // 协调器无条件启动：账号级 native 保活可能在 continuous 启动后才开启，
    // 不能因为启动时的全局生命周期而让 tick 永远不执行。
    if (this.probeCoordinator && typeof this.probeCoordinator.start === 'function') {
      this.probeCoordinator.start();
      setTimeout(() => this.probeTick('startup'), 5000);
    }
  }

  /**
   * 云手机协调器是否可用。兼容测试注入的空对象与旧版本协调器。
   * hourly/probe 全局模式或任一账号 nativeKeepAlive=true 时返回 true。
   */
  _cloudphoneCoordinatorEnabled() {
    const coordinator = this.probeCoordinator;
    if (!coordinator) return false;
    if (typeof coordinator.isEnabled === 'function') return coordinator.isEnabled();
    return typeof coordinator.isProbeMode === 'function' && coordinator.isProbeMode();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.nextRunTimer) {
      clearTimeout(this.nextRunTimer);
      this.nextRunTimer = null;
    }
    if (this.probeCoordinator) this.probeCoordinator.stop();
  }

  async probeTick(reason = 'timer') {
    if (!this._cloudphoneCoordinatorEnabled()) return;
    if (this.probeTickRunning) return;
    this.probeTickRunning = true;
    try {
      await this.probeCoordinator.tick(reason);
    } catch (error) {
      this.appendLog('CLOUDPHONE', `云手机巡检调度异常: ${error && error.message ? error.message : error}`, 'error');
    } finally {
      this.probeTickRunning = false;
    }
  }

  triggerCloudphoneProbe(accountId = '', phoneId = '') {
    if (!this._cloudphoneCoordinatorEnabled()) return false;
    this.probeCoordinator.triggerNow(accountId, phoneId);
    setImmediate(() => this.probeTick('manual'));
    return true;
  }

  pauseCloudphoneProbe(reason, options) {
    return this._cloudphoneCoordinatorEnabled()
      ? this.probeCoordinator.pause(reason, options)
      : Promise.resolve();
  }

  resumeCloudphoneProbe(reason) {
    if (this._cloudphoneCoordinatorEnabled()) {
      this.probeCoordinator.resume(reason);
    }
  }

  getCloudphoneProbeStatus() {
    return this.probeCoordinator ? this.probeCoordinator.getStatus() : null;
  }

  openCloudphoneViewer(accountId, options = {}) {
    if (!this._cloudphoneCoordinatorEnabled()) return Promise.resolve(null);
    return this.probeCoordinator.openViewer(accountId, options);
  }

  touchCloudphoneViewer(accountId, sessionId, phoneId = '') {
    if (!this._cloudphoneCoordinatorEnabled()) return Promise.resolve(null);
    return this.probeCoordinator.touchViewer(accountId, sessionId, phoneId);
  }

  closeCloudphoneViewer(accountId, sessionId) {
    if (!this._cloudphoneCoordinatorEnabled()) return Promise.resolve(false);
    return this.probeCoordinator.closeViewer(accountId, sessionId);
  }

  runCloudphonePower(accountId, action, phoneId, platformType = '1') {
    if (!this._cloudphoneCoordinatorEnabled()) return null;
    return this.probeCoordinator.runPower(accountId, action, phoneId, platformType);
  }

  clearCloudphoneProbeBlock(accountId) {
    if (!this._cloudphoneCoordinatorEnabled()) return false;
    return this.probeCoordinator.clearSessionBlock(accountId);
  }

  getTargetTimes() {
    const settings = this.getSettings() || {};
    const cron = settings.cron || {};
    const rawTimes = cron.executeTime || cron.taskTime || '01:20';
    const list = rawTimes.split(/[,，\s]+/).map(t => t.trim()).filter(Boolean);
    return list.length > 0 ? list : ['01:20'];
  }

  /**
   * 开机或配置热更新时自检：分项级补跑兜底。
   * - 已被分项 Cron 管辖的任务类型：绝不开机抢跑，等待其 Cron 下一个匹配分钟自然触发；
   * - 未被分项管辖的任务类型：若今日未达成且已过主时间点，则仅补跑该分项。
   */
  async checkStartupCatchup() {
    const todayStr = getBeijingDateStr();
    const accounts = this.getAccounts() || [];
    const subCronMap = this.getSubCronMap();

    // 判断是否存在"未被分项 Cron 管辖"的待补跑任务 (全部被管辖时补跑引擎直接休眠)
    let anyUngovernedTask = false;
    for (const acc of accounts) {
      if (!acc.enabled || acc.platform === 'ydpc' || acc.platform === 'ecloud' || acc.platform === 'cloudphone' || acc.platform === 'teleagent') continue;
      const f = acc.features || {};
      if ((this.taskGate(acc, 'sign') && !subCronMap.sign) ||
          (this.taskGate(acc, 'aiChat') && !subCronMap.aiChat) ||
          (this.taskGate(acc, 'cloudHang') && !subCronMap.cloudHang) ||
          (f.autoRedeem && !subCronMap.redeem)) {
        anyUngovernedTask = true;
        break;
      }
    }

    if (!anyUngovernedTask) {
      this.appendLog('Scheduler', `🛰️ 所有任务分项均由独立 Cron 精准管辖，开机补跑引擎转入休眠，各分项将由其 Cron 在匹配时间点独立触发。`, 'info');
      return;
    }

    let allDone = accounts.length > 0;
    for (const acc of accounts) {
      if (!acc.enabled) continue;
      if (acc.platform === 'ydpc') continue; // 移动云保活为常态巡检，无需达成度判定
      if (acc.platform === 'ecloud') continue; // 移动公众保活为常态巡检，无官方任务达成度可言
      if (acc.platform === 'cloudphone') continue; // 云手机仅执行实例保活，不参与云电脑任务达成度
      if (acc.platform === 'teleagent') continue; // TeleAgent 只做实例/会话保活，无平台任务中心
      const f = acc.features || {};
      const client = this.getClient(acc);
      try {
        await client.refreshOfficialTasks();
      } catch (e) {}
      const tasks = client?.metrics?.officialTasks || [];

      // 仅考核用户自身开启且未被分项 Cron 管辖的任务项是否达成
      const loginTask = tasks.find(t => t.name.includes('登录AI云电脑'));
      const aiTask = tasks.find(t => t.name.includes('AI对话'));
      const hangTask = tasks.find(t => t.name.includes('使用1小时'));

      if (this.taskGate(acc, 'sign') && !subCronMap.sign && !(loginTask && (loginTask.status === 2 || loginTask.current >= loginTask.total))) {
        allDone = false;
        break;
      }
      if (this.taskGate(acc, 'aiChat') && !subCronMap.aiChat && !(aiTask && (aiTask.status === 2 || aiTask.current >= aiTask.total))) {
        allDone = false;
        break;
      }
      if (this.taskGate(acc, 'cloudHang') && !subCronMap.cloudHang && !(hangTask && (hangTask.status === 2 || hangTask.current >= hangTask.total))) {
        allDone = false;
        break;
      }
    }

    if (allDone) {
      this.lastCompletedDate = todayStr;
      this.appendLog('Scheduler', `✅ 检测确认：所有账号已开启的自动化任务均已圆满达成，系统转入低功耗休眠，等待设定时间准时触发。`, 'success');
      return;
    }

    // 检查当前北京时间是否已达到或超过预设的目标时间
    const targetTimes = this.getTargetTimes();
    const bj = getBeijingDate();
    const currentVal = bj.getHours() * 60 + bj.getMinutes();

    let shouldCatchup = false;
    for (const t of targetTimes) {
      const parts = t.split(':').map(Number);
      const tVal = parts[0] * 60 + (parts[1] || 0);
      if (currentVal >= tVal) {
        shouldCatchup = true;
        break;
      }
    }

    if (shouldCatchup && this.lastCompletedDate !== todayStr) {
      const excludedTasks = this.getExcludedTasksInfo(subCronMap);
      this.appendLog('Scheduler', `🚀 准时补跑机制触发：当前时间 (${String(bj.getHours()).padStart(2, '0')}:${String(bj.getMinutes()).padStart(2, '0')}) 已达或超过预设时间点 (${targetTimes.join(', ')})，执行分项级自动补跑...`, 'info');
      if (excludedTasks.list.length > 0) {
        this.appendLog('Scheduler', `🛰️ 以下分项由独立 Cron 管辖，本次补跑跳过: ${excludedTasks.text} (将由其 Cron 在下一个匹配时间点触发)`, 'info');
      }
      await this.runAllAccounts('catchup_or_scheduled', subCronMap);
    }
  }

  /**
   * 计算下次触发时间并挂载精确的延时器
   * 到点后按分项管辖表执行：被分项 Cron 管辖的任务类型跳过，仅兜底执行未管辖分项
   */
  scheduleNextRun() {
    if (this.nextRunTimer) {
      clearTimeout(this.nextRunTimer);
      this.nextRunTimer = null;
    }

    const targetTimes = this.getTargetTimes();
    const bj = getBeijingDate();
    const currentMs = bj.getTime();

    let nextTargetDate = null;
    for (const timeStr of targetTimes) {
      const [h, m] = timeStr.split(':').map(Number);
      const candidate = new Date(bj.getTime());
      candidate.setHours(h, m, 0, 0);
      if (candidate.getTime() > currentMs) {
        if (!nextTargetDate || candidate.getTime() < nextTargetDate.getTime()) {
          nextTargetDate = candidate;
        }
      }
    }

    if (!nextTargetDate) {
      const [h, m] = targetTimes[0].split(':').map(Number);
      const tomorrow = new Date(bj.getTime() + 24 * 3600 * 1000);
      tomorrow.setHours(h, m, 0, 0);
      nextTargetDate = tomorrow;
    }

    const delayMs = Math.max(1000, nextTargetDate.getTime() - currentMs);
    const targetH = String(nextTargetDate.getHours()).padStart(2, '0');
    const targetM = String(nextTargetDate.getMinutes()).padStart(2, '0');
    const hoursAway = (delayMs / 3600000).toFixed(1);

    this.appendLog('Scheduler', `⏰ 下一次自动化任务将在北京时间 ${targetH}:${targetM} 准时执行 (约 ${hoursAway} 小时后)。`, 'info');

    this.nextRunTimer = setTimeout(async () => {
      // 快照此刻的分项管辖表：分项 Cron 配置的任务类型由其自身 Cron 触发，主时间点只兜底未管辖分项
      const subCronMap = this.getSubCronMap();
      const excludedTasks = this.getExcludedTasksInfo(subCronMap);
      if (excludedTasks.list.length > 0) {
        this.appendLog('Scheduler', `⏰ 到达主调度时间点，以下分项由独立 Cron 精准管辖，本次主调度跳过: ${excludedTasks.text}`, 'info');
      }
      await this.runAllAccounts('point_in_time', subCronMap);
      this.scheduleNextRun();
    }, delayMs);
  }

  /**
   * 判断辅助规则是否启用且包含有效规则
   */
  hasActiveSubCronRules() {
    const settings = this.getSettings() || {};
    const cron = settings.cron || {};
    if (!cron.enableSubCron) return false;
    return !!(cron.signCron?.trim() || cron.aiChatCron?.trim() || cron.cloudHangCron?.trim() || cron.redeemCron?.trim());
  }

  /**
   * 分项管辖表：分项 Cron 一旦填写，该分项完全由自己的 Cron 精准管辖，
   * 主时间点与开机补跑一律跳过，绝不重复执行。
   * @returns {{sign: boolean, aiChat: boolean, cloudHang: boolean, redeem: boolean}}
   */
  getSubCronMap() {
    const settings = this.getSettings() || {};
    const cron = settings.cron || {};
    if (!cron.enableSubCron) {
      return { sign: false, aiChat: false, cloudHang: false, redeem: false };
    }
    return {
      sign: !!cron.signCron?.trim(),
      aiChat: !!cron.aiChatCron?.trim(),
      cloudHang: !!cron.cloudHangCron?.trim(),
      redeem: !!cron.redeemCron?.trim()
    };
  }

  /**
   * 根据分项管辖表生成主调度需排除的任务类型列表与中文描述
   */
  getExcludedTasksInfo(excludeSet) {
    const names = { sign: '每日签到', aiChat: 'AI 对话', cloudHang: '云电脑挂机', redeem: '自动兑换' };
    const excluded = Object.keys(names).filter(k => excludeSet[k]);
    return { list: excluded, text: excluded.map(k => names[k]).join('、') || '无' };
  }

  /**
   * 30 秒巡检看门狗：负责准点分钟匹配、高级 Cron 触发以及热更新重调度
   */
  async heartbeatTick() {
    // 会员状态巡检必须每 30 秒执行一次（含早退分支之外）：到期/降级的账号要尽快停机。
    this.membershipSweep();
    // 云手机巡检必须每 30 秒有机会推进；放在“每分钟只跑一次”的早退之前。
    void this.probeTick('heartbeat');
    // 新账号补跑：同样放在早退之前，内部自带“每分钟最多一次”的节流。
    void this.scanNewAccountCatchup();
    // 与 scanNewAccountCatchup 同口径：走 nowProvider（默认即北京时间墙钟），便于回归测试注入固定时钟。
    const bj = this.nowProvider();
    const currentMinKey = bj.toISOString().substring(0, 16); // YYYY-MM-DDTHH:mm
    if (this.lastTriggerMinute === currentMinKey) return;

    const currentHm = `${String(bj.getHours()).padStart(2, '0')}:${String(bj.getMinutes()).padStart(2, '0')}`;
    const targetTimes = this.getTargetTimes();
    const todayStr = getBeijingDateStr();

    const settings = this.getSettings() || {};
    const cron = settings.cron || {};
    const subCronActive = this.hasActiveSubCronRules();

    // 1. 如果未启用辅助规则，或者虽然启用了辅助规则但没有填写任何具体规则：
    // 则以【每日任务准时触发时间点 (主调度中心)】为主触发机制
    if (!subCronActive) {
      if (targetTimes.includes(currentHm)) {
        this.lastTriggerMinute = currentMinKey;
        if (this.lastCompletedDate !== todayStr) {
          this.appendLog('Scheduler', `⏰ 到达主调度中心每日任务准时触发时间点 [${currentHm}]，正在启动全自动流程...`, 'info');
          await this.runAllAccounts('scheduled_point');
          this.scheduleNextRun();
          return;
        }
      }
      return;
    }

    // 2. 如果启用了辅助规则且填写了具体 Cron 表达式：
    // 则严格以用户填写的各项辅助规则为准独立执行，未填写的分项则兜底遵循主调度中心时间
    // 分项 Cron 同样先过会员闸门（含直接读 features 的自动兑换分支）。
    const accounts = (this.getAccounts() || []).filter(a => a.enabled && this.memberGate(a));

    // 2.1 每日签到打卡分项规则
    // ⚠️ 登录打卡 / AI 对话是天翼云官方任务中心专属能力，只有 ctyun 账号参与：
    //    ydpc / ecloud / migu 的客户端没有 refreshOfficialTasks，
    //    旧守卫只排除 cloudphone，曾致「登录打卡异常: client.refreshOfficialTasks
    //    is not a function」TypeError 每个触发分钟逐账号刷屏（2026-11-13/14 实测）。
    if (cron.signCron?.trim()) {
      if (shouldRunCron(cron.signCron.trim(), bj)) {
        this.lastTriggerMinute = currentMinKey;
        this.appendLog('Scheduler', `⏰ 触发分项辅助规则 [签到打卡] (Cron: ${cron.signCron})...`, 'info');
        for (const acc of accounts) {
          if (acc.platform === 'ctyun' && this.taskGate(acc, 'sign')) {
            const client = this.getClient(acc);
            executeNativeSign(client, acc, (src, msg, lvl) => this.appendLog(src, `[${acc.name}] ${msg}`, lvl))
              .then(signRes => {
                if (signRes && signRes.isCompleted) {
                  acc.stats.lastSignTime = getBeijingTimeString();
                  this.saveConfig();
                }
              })
              .catch(() => {});
          }
        }
      }
    } else if (targetTimes.includes(currentHm) && this.lastCompletedDate !== todayStr) {
      // 辅助规则未配置该项，按主时间点兜底
      for (const acc of accounts) {
        if (acc.platform === 'ctyun' && this.taskGate(acc, 'sign')) {
          const client = this.getClient(acc);
          executeNativeSign(client, acc, (src, msg, lvl) => this.appendLog(src, `[${acc.name}] ${msg}`, lvl))
            .then(signRes => {
              if (signRes && signRes.isCompleted) {
                acc.stats.lastSignTime = getBeijingTimeString();
                this.saveConfig();
              }
            })
            .catch(() => {});
        }
      }
    }

    // 2.2 AI 智能对话分项规则
    if (cron.aiChatCron?.trim()) {
      if (shouldRunCron(cron.aiChatCron.trim(), bj)) {
        this.lastTriggerMinute = currentMinKey;
        this.appendLog('Scheduler', `⏰ 触发分项辅助规则 [AI 对话] (Cron: ${cron.aiChatCron})...`, 'info');
        for (const acc of accounts) {
          if (acc.platform === 'ctyun' && this.taskGate(acc, 'aiChat')) {
            const client = this.getClient(acc);
            executeNativeAiChat(client, acc, (src, msg, lvl) => this.appendLog(src, `[${acc.name}] ${msg}`, lvl)).catch(() => {});
          }
        }
      }
    } else if (targetTimes.includes(currentHm) && this.lastCompletedDate !== todayStr) {
      // 辅助规则未配置该项，按主时间点兜底
      for (const acc of accounts) {
        if (acc.platform === 'ctyun' && this.taskGate(acc, 'aiChat')) {
          const client = this.getClient(acc);
          executeNativeAiChat(client, acc, (src, msg, lvl) => this.appendLog(src, `[${acc.name}] ${msg}`, lvl)).catch(() => {});
        }
      }
    }

    // 2.3 云电脑挂机守护分项规则
    if (cron.cloudHangCron?.trim()) {
      if (shouldRunCron(cron.cloudHangCron.trim(), bj)) {
        this.lastTriggerMinute = currentMinKey;
        this.appendLog('Scheduler', `⏰ 触发分项辅助规则 [云电脑挂机] (Cron: ${cron.cloudHangCron})...`, 'info');
        for (const acc of accounts) {
          if (acc.platform !== 'cloudphone' && acc.platform !== 'teleagent' && this.taskGate(acc, 'cloudHang')) {
            const client = this.getClient(acc);
            // 【2026-10-27】已有挂机执行体时跳过：Cron/补跑/手动/重试并发会互相顶掉会话。
            if (typeof client.isHangTaskRunning === 'function' && client.isHangTaskRunning()) continue;
            executeNativeHang(client, acc, (src, msg, lvl) => this.appendLog(src, `[${acc.name}] ${msg}`, lvl)).catch(() => {});
          }
        }
      }
    } else if (targetTimes.includes(currentHm) && this.lastCompletedDate !== todayStr) {
      // 辅助规则未配置该项，按主时间点兜底
      for (const acc of accounts) {
        if (this.taskGate(acc, 'cloudHang') && acc.platform !== 'ydpc' && acc.platform !== 'ecloud' && acc.platform !== 'cloudphone' && acc.platform !== 'teleagent') {
          const client = this.getClient(acc);
          if (typeof client.isHangTaskRunning === 'function' && client.isHangTaskRunning()) continue;
          executeNativeHang(client, acc, (src, msg, lvl) => this.appendLog(src, `[${acc.name}] ${msg}`, lvl)).catch(() => {});
        }
      }
    }

    // 2.4 自动兑换与抽奖分项规则
    // 【2026-11-08 修复】原实现 Cron 触发后只调 client.getRewards()（只读拉商城列表，
    // 无缓存无副作用，等于什么都没做），从不执行 runAutoRedeem；而主调度第 5 步又因
    // "分项 [自动兑换] 由独立 Cron 管辖"主动跳过 —— 只要配置了兑换分项 Cron，
    // 自动兑换就永远不会真正下单（"设置了自动兑换积分但不生效"的根因）。
    if (cron.redeemCron?.trim()) {
      if (shouldRunCron(cron.redeemCron.trim(), bj)) {
        this.lastTriggerMinute = currentMinKey;
        this.appendLog('Scheduler', `⏰ 触发分项辅助规则 [自动兑换/抽奖] (Cron: ${cron.redeemCron})...`, 'info');
        for (const acc of accounts) {
          // 兑换是天翼云专属能力：ydpc / ecloud / cloudphone 一律不参与（与主调度第 5 步口径一致）。
          if (acc.platform === 'ctyun') {
            const client = this.getClient(acc);
            // 统一走 taskGate（会员/账号开关/客户端能力），策略日/防重/重试仍由 runAutoRedeem 内部完成。
            if (!this.taskGate(acc, 'redeem', client)) continue;
            await this.runAutoRedeem(acc, client);
          }
        }
      }
    }
    // 未配置兑换分项 Cron 时不在此兜底执行：主时间点 runAllAccounts 第 5 步已按兑换策略执行
    // （scheduleNextRun 定时器与心跳在同一分钟触发）。兑换是真实扣积分动作且 lastRedeemDate
    // 仅在成功后落盘，这里再跑一遍会同分钟并发重复下单，故原 getRewards() 兜底一并移除。
  }

  /**
   * 执行所有账号的自动化任务流
   * @param {string} reason 触发来源标识 (point_in_time / catchup_or_scheduled / manual)
   * @param {object|null} excludeSet 分项管辖排除表 {sign, aiChat, cloudHang, redeem}，为 true 的分项本次跳过
   *                                 (手动触发时传 null，强制全量执行)
   */
  async runAllAccounts(reason = 'scheduled', excludeSet = null) {
    if (this.isRunning) return;
    this.isRunning = true;

    // isRunning 必须用 try/finally 复位 (新发现 #32)：
    // 原实现把 this.isRunning = false 放在函数末尾，若末尾的通知/日志/落盘任一处抛错，
    // isRunning 会永久停留在 true —— 调度器从此静默死锁，此后所有账号的所有任务都不再执行，
    // 而日志里没有任何异常提示。用户只能看到"任务没跑"。
    // 以下 try 块内的缩进保持原样，以便审阅时 diff 最小化。
    try {

    const todayStr = getBeijingDateStr();
    const accounts = (this.getAccounts() || []).filter(a => a.enabled);

    this.appendLog('Scheduler', `🔔 开始按序执行 ${accounts.length} 个云电脑的原生任务流程 (触发来源: ${reason})...`, 'info');

    const summaryResults = [];

    // 辅助防风控随机延时：步骤间 2~5 秒离散等待
    const sleepStepJitter = async (accName, stepName) => {
      const ms = Math.floor(Math.random() * 3000) + 2000; // 2000ms ~ 5000ms
      this.appendLog('Scheduler', `[${accName}] 🛡️ [防风控] 任务步骤 (${stepName}) 间随机防抖，等待 ${(ms / 1000).toFixed(1)} 秒...`, 'info');
      await new Promise(r => setTimeout(r, ms));
    };

    // 【2026-10-27 性能修复】账号间 5~15s 防抖只对"真的向平台发了动作"的账号生效。
    // 分项 Cron 全接管时，主时间点对每个账号只做一次只读的 refreshOfficialTasks，
    // 却照样等 5~15s —— 64 个账号光空等就要 ~10 分钟，整轮跑 25 分钟。
    // 只读查询不构成风控压力，因此这类账号不再等待，并把省下的空转如实记入汇总日志。
    let noActionAccounts = 0;

    for (let i = 0; i < accounts.length; i++) {
      const acc = accounts[i];
      // 会员闸门必须排在 getClient 之前：冻结账号不应因为调度器实例化客户端而发起任何网络动作。
      // 用 continue 而不是过滤数组，保证“已运行的长连接”会被真正停掉。
      if (!this.memberGate(acc)) {
        try {
          if (this.stopAccountAutomation) this.stopAccountAutomation(acc);
        } catch (e) { /* 停机失败不阻塞其它账号 */ }
        continue;
      }
      const client = this.getClient(acc);
      // ownerId 必须随汇总一起记录：个人推送只发给账号所属用户，绝不能把
      // 其他用户账号的明细混进同一条通知里（多用户互相串推的根因）。
      const accSummary = { name: acc.name, ownerId: acc.ownerId || 'u_admin', sign: false, aiChat: false, hang: false };
      // 本账号这一轮是否真的向平台发起过任务动作（打卡/AI/挂机/兑换/保活连接）。
      // 仅此值为 true 时才执行账号间防风控退避。
      let didAction = false;

      // 移动云电脑 (YDPc) 独立调度分支：仅执行 SOHO 心跳与 CAG TCP 握手保活
      // 【2026-09-22 用户要求】原"关机自动拉起"已移除（自动开机守护改由客户端侧按双开关独立判定），
      // 本分支不再下发任何电源指令。
      if (acc.platform === 'ydpc') {
        // 移动爱家分支每轮都会真实连平台（refreshVms / SOHO 心跳 / CAG 握手），属于动作类。
        didAction = true;
        try {
          this.appendLog('Scheduler', `[${acc.name}] 正在执行移动爱家例行保活巡检...`, 'info', acc.name, 'ydpc');
          if (client.refreshVms) await client.refreshVms();
          const vms = acc.vms || client.metrics?.vms || [];
          for (const vm of vms) {
            if (vm.keepaliveEnabled !== false) {
              // 【2026-09-23 合并】SOHO 心跳与 CAG 握手共用一个"控制面保活"开关
              if (acc.features?.controlPlaneKeepalive !== false && client.sendHeartbeat) {
                await client.sendHeartbeat(vm.userServiceId).catch(() => {});
              }
              if (acc.features?.controlPlaneKeepalive !== false && client.pingCag) {
                await client.pingCag(vm.userServiceId, 3).catch(() => {});
              }
            }
          }
        } catch (err) {
          this.appendLog('Scheduler', `[${acc.name}] 移动爱家保活巡检异常: ${err.message}`, 'error', acc.name, 'ydpc');
        }

        // 账号间防风控随机退避
        if (didAction && i < accounts.length - 1) {
          const accountJitterMs = Math.floor(Math.random() * 8000) + 3000;
          await new Promise(r => setTimeout(r, accountJitterMs));
        }
        continue;
      }

      // 移动公众（ecloud）独立调度分支
      // ----------------------------------------------------------
      // 保活由 EcloudClient 自己的看护循环按「账号级开关 + 单机独立周期」执行，
      // 这里**只做幂等收敛**（确保看护在跑 / 关了要停），绝不重复下发一次保活 ——
      // 否则就会与看护循环形成第二套下发真相（这正是历史缺陷的形态）。
      if (acc.platform === 'ecloud') {
        try {
          // 开关判定一律走 taskGate（统一入口）—— 绝不就地读 acc.features.keepAlive
          const on = this.taskGate(acc, 'keepAlive', client);
          if (on && !client.workerRunning) {
            this.appendLog('Scheduler', `[${acc.name}] 移动公众保活看护未在运行，正在拉起...`, 'info', acc.name, 'ecloud');
            client.startKeepAliveWorker();
            didAction = true;
          } else if (!on && client.workerRunning) {
            this.appendLog('Scheduler', `[${acc.name}] 移动公众账号级保活已关闭，停止看护循环`, 'info', acc.name, 'ecloud');
            client.stopKeepAliveWorker();
            didAction = true;
          }
        } catch (err) {
          this.appendLog('Scheduler', `[${acc.name}] 移动公众保活看护检查异常: ${err.message}`, 'error', acc.name, 'ecloud');
        }

        // 账号间防风控随机退避
        if (didAction && i < accounts.length - 1) {
          const jitterMs = Math.floor(Math.random() * 8000) + 3000;
          await new Promise(r => setTimeout(r, jitterMs));
        }
        continue;
      }

      // TeleAgent：与移动公众同构 —— 只做幂等收敛，绝不在调度器里发 connect/start。
      // worker 自己维护 manager 心跳与会话；调度器重复下发会变成第二套真相。
      if (acc.platform === 'teleagent') {
        try {
          const on = this.taskGate(acc, 'keepAlive', client);
          if (on && !client.workerRunning) {
            this.appendLog('Scheduler', `[${acc.name}] TeleAgent 保活未在运行，正在拉起...`, 'info', acc.name, 'teleagent');
            client.startKeepAliveWorker();
            didAction = true;
          } else if (!on && client.workerRunning) {
            this.appendLog('Scheduler', `[${acc.name}] TeleAgent 账号级保活已关闭，停止保活执行体`, 'info', acc.name, 'teleagent');
            client.stopKeepAliveWorker();
            didAction = true;
          }
        } catch (err) {
          this.appendLog('Scheduler', `[${acc.name}] TeleAgent 保活检查异常: ${err.message}`, 'error', acc.name, 'teleagent');
        }

        if (didAction && i < accounts.length - 1) {
          const jitterMs = Math.floor(Math.random() * 8000) + 3000;
          await new Promise(r => setTimeout(r, jitterMs));
        }
        continue;
      }

      if (acc.platform === 'cloudphone') {
        try {
          const on = this.taskGate(acc, 'keepAlive', client);
          if (!on && client.workerRunning) {
            this.appendLog('Scheduler', `[${acc.name}] 移动云云手机账号级保活已关闭`, 'info', acc.name, 'cloudphone');
            client.stopKeepAliveWorker();
            didAction = true;
          }
        } catch (err) {
          this.appendLog('Scheduler', `[${acc.name}] 移动云云手机保活看护异常: ${err.message}`, 'error', acc.name, 'cloudphone');
        }
        continue;
      }

      // 天翼云电脑 (CTYun) 原生调度分支
      // 若用户当前正在通过网页浏览器操控该云电脑，为避免互踢，自动跳过该账号的本次自动化，保持避让！
      if (client?.isWebUserActive) {
        this.appendLog('Scheduler', `[${acc.name}] 用户当前正在浏览器中远程操控云电脑，为避免会话冲突，本次自动化调度主动避让跳过，等用户关闭页面后再继续。`, 'info');
        continue;
      }

      try {
        // 1. 底层 WSS 长连接保活守护 (避免被踢) —— 仅在保活开关开启时拉起，尊重用户主动关机保护
        // 注意：拉起 worker 是**本地调度**动作，真正的连接由 worker 自己按脉冲周期建立/重连；
        // 且 wsAlive 在脉冲间隙天然为 false（连 60s 主动释放），若把它算作"任务动作"，
        // 每次巡检都会让所有账号各等 5~15s —— 这正是整轮被拖慢的主因之一。
        if (!client.wsAlive && this.taskGate(acc, 'keepAlive')) {
          client.startKeepAliveWorker();
        }

        // 2. 原生登录打卡 (分项 Cron 管辖时主调度跳过)
        if (this.taskGate(acc, 'sign')) {
          if (excludeSet?.sign) {
            this.appendLog('Scheduler', `[${acc.name}] 分项 [每日签到] 由独立 Cron 管辖，本次主调度跳过。`, 'info');
          } else {
            didAction = true;
            try {
              const signRes = await executeNativeSign(client, acc, (src, msg, lvl) => this.appendLog(src, `[${acc.name}] ${msg}`, lvl));
              // 严格以官方任务中心实时判定为准：只有官方确认达成才记录今日打卡标记与时间，绝不虚报
              if (signRes && signRes.isCompleted) {
                acc.stats.lastSignTime = getBeijingTimeString();
                accSummary.sign = true;
              }
            } catch (e) {
              this.appendLog('Sign', `[${acc.name}] 打卡未达标: ${e.message}`, 'error');
            }
            await sleepStepJitter(acc.name, '打卡 -> AI 对话');
          }
        }

        // 3. 原生毫秒级 AI 智能对话 (彻底剔除 Chromium) (分项 Cron 管辖时主调度跳过)
        if (this.taskGate(acc, 'aiChat')) {
          if (excludeSet?.aiChat) {
            this.appendLog('Scheduler', `[${acc.name}] 分项 [AI 对话] 由独立 Cron 管辖，本次主调度跳过。`, 'info');
          } else {
            didAction = true;
            try {
              await executeNativeAiChat(client, acc, (src, msg, lvl) => this.appendLog(src, `[${acc.name}] ${msg}`, lvl));
              acc.stats.lastAiChatTime = getBeijingTimeString();
              accSummary.aiChat = true;
            } catch (e) {
              this.appendLog('AIChat', `[${acc.name}] AI 对话未达标: ${e.message}`, 'error');
            }
            await sleepStepJitter(acc.name, 'AI 对话 -> 挂机检测');
          }
        }

        // 4. 原生云电脑挂机守护检测 (分项 Cron 管辖时主调度跳过)
        if (this.taskGate(acc, 'cloudHang')) {
          if (excludeSet?.cloudHang) {
            this.appendLog('Scheduler', `[${acc.name}] 分项 [云电脑挂机] 由独立 Cron 管辖，本次主调度跳过。`, 'info');
          } else {
            didAction = true;
            try {
              const hangRes = await executeNativeHang(client, acc, (src, msg, lvl) => this.appendLog(src, `[${acc.name}] ${msg}`, lvl));
              accSummary.hang = (hangRes && hangRes.isCompleted === true);
            } catch (e) {
              this.appendLog('Hang', `[${acc.name}] 挂机状态检测异常: ${e.message}`, 'error');
            }
            if (acc.features?.autoRedeem) {
              await sleepStepJitter(acc.name, '挂机检测 -> 自动兑换');
            }
          }
        }

        // 5. 自动兑换：策略命中 → 绑定机器下单 → 单笔最多3次重试(间隔3秒) (分项 Cron 管辖时主调度跳过)
        if (this.taskGate(acc, 'redeem', client)) {
          if (excludeSet?.redeem) {
            this.appendLog('Scheduler', `[${acc.name}] 分项 [自动兑换] 由独立 Cron 管辖，本次主调度跳过。`, 'info');
          } else if (await this.runAutoRedeem(acc, client)) {
            didAction = true;
          }
        }

        await client.refreshOfficialTasks();
        summaryResults.push(accSummary);

      } catch (err) {
        this.appendLog('Scheduler', `[${acc.name}] 任务执行链路异常: ${err.message}`, 'error');
      }

      // 账号间防风控离散随机退避 (仅在还有下一个账号、且本账号真的发过动作时等待 5~15 秒)
      // 纯只读巡检账号跳过等待：空等不产生任何防风控价值，却会把整轮时间拖长数倍。
      if (!didAction) noActionAccounts++;
      if (didAction && i < accounts.length - 1) {
        const accountJitterMs = Math.floor(Math.random() * 10000) + 5000; // 5000ms ~ 15000ms
        this.appendLog('Scheduler', `🛡️ [防风控] 账号间执行退避：随机等待 ${(accountJitterMs / 1000).toFixed(1)} 秒后执行下一个账号...`, 'info');
        await new Promise(r => setTimeout(r, accountJitterMs));
      }
    }

    if (noActionAccounts > 0) {
      this.appendLog('Scheduler', `⏱️ 本轮有 ${noActionAccounts} 个账号仅做只读巡检（分项由独立 Cron 管辖），已跳过账号间防抖等待。`, 'info');
    }

    // 严格判定：只有当所有账号已开启的全部任务（包括挂机满 1 小时）都真正达成时，才标记今日流程圆满完成
    // 同时按账号归属记录完成度：个人推送只允许描述该用户名下账号，绝不把其他用户的明细发给他。
    let allAccountsFullyDone = true;
    const ownerCompletion = new Map();
    for (const acc of accounts) {
      // TeleAgent 没有官方任务中心，不参与“今日任务是否达成”的判定；
      // 否则默认开启的任务开关会让整轮永远判为未完成。
      if (acc.platform === 'teleagent') continue;
      const client = this.getClient(acc);
      const tasks = client?.metrics?.officialTasks || [];
      const loginTask = tasks.find(t => t.name.includes('登录AI云电脑'));
      const aiTask = tasks.find(t => t.name.includes('AI对话'));
      const hangTask = tasks.find(t => t.name.includes('使用1小时'));

      let accountDone = true;
      if (this.taskGate(acc, 'sign') && !(loginTask && (loginTask.status === 2 || loginTask.current >= loginTask.total))) {
        accountDone = false;
      }
      if (this.taskGate(acc, 'aiChat') && !(aiTask && (aiTask.status === 2 || aiTask.current >= aiTask.total))) {
        accountDone = false;
      }
      if (this.taskGate(acc, 'cloudHang') && !(hangTask && (hangTask.status === 2 || hangTask.current >= hangTask.total))) {
        accountDone = false;
      }
      if (!accountDone) allAccountsFullyDone = false;

      const ownerId = acc.ownerId || 'u_admin';
      if (!ownerCompletion.has(ownerId)) ownerCompletion.set(ownerId, true);
      if (!accountDone) ownerCompletion.set(ownerId, false);
    }

    if (allAccountsFullyDone) {
      this.lastCompletedDate = todayStr;
      this.appendLog('Scheduler', `🎉 今日云电脑全部自动化任务已圆满达成！做完即标记今日达成，当天绝不再空转。`, 'success');
    } else {
      const anySignPending = summaryResults.some(r => !r.sign);
      const signStatusNote = anySignPending ? '打卡已认领、等待官方确认 (系统会自动复检)' : '打卡已完成';
      this.appendLog('Scheduler', `⚡ 定时任务已执行 (${signStatusNote})。注意：打卡与挂机的最终成败一律以官方任务中心为准。`, 'info');
    }

    // 个人消息推送：按账号归属分组逐用户发送。
    // 每个用户只会收到自己名下账号的明细；没有任何汇总行的用户不会收到通知。
    // 严禁再用 getSettings() 走"全局群发"分支——那会把所有用户的账号明细推给每个用户。
    for (const [ownerId, rows] of groupSummaryByOwner(summaryResults).entries()) {
      const ownerFullyDone = ownerCompletion.get(ownerId) === true;
      // 此处已通过逐账号核对官方任务中心，故可如实写"已达成"。
      // 原实现是 `r.sign ? '已达成' : '已达成'` 这类两个分支完全相同的死代码，属虚报隐患 (新发现 #34)。
      if (ownerFullyDone) {
        const detailText = rows.map(r =>
          `• ${r.name}: 打卡[已达成], AI对话[已达成], 挂机1小时[已满1小时]`
        ).join('\n');
        this.sendNotification(
          { ownerId, name: '每日任务汇总' },
          `🎉 天翼云电脑今日任务圆满达成 (${todayStr})`,
          `今日自动化任务已全部达成：\n${detailText}\n所有任务均为原生协议极速直连，零 Chromium 内存占用！`,
          { account: '每日任务汇总' }
        );
      } else {
        // 措辞一律不得暗示"已成功"：认领下发 ≠ 达成，挂机启动 ≠ 达成
        const detailText = rows.map(r => {
          const signTxt = r.sign ? '官方已确认达成' : '认领已下发，待官方确认 (自动复检中)';
          const aiTxt = r.aiChat ? '官方已确认达成' : '未确认，请刷新查看';
          const hangTxt = r.hang ? '官方已确认达成' : '尚未达成，后台续跑中';
          return `• ${r.name}: 打卡[${signTxt}], AI对话[${aiTxt}], 挂机1小时[${hangTxt}]`;
        }).join('\n');
        this.sendNotification(
          { ownerId, name: '每日任务汇总' },
          `⚡ 天翼云电脑定时任务已触发 (${todayStr})`,
          `定时任务已触发执行，长连接正在后台持续挂机中：\n${detailText}`,
          { account: '每日任务汇总' }
        );
      }
    }

    } finally {
      this.isRunning = false;
    }
  }

  /**
   * 新账号任务补跑检测。
   *
   * 场景：分项任务由 Cron 在固定时间点（签到 02:00、AI 03:20/20:00、挂机 04:00/06:00、
   * 兑换 07:00）统一触发。若账号在这些时间点**之后**才添加，就要等到第二天才会被执行。
   * 本检测在每个心跳周期（30s）检查一次：凡是"今日新增且创建时间晚于该分项今日已触发的
   * 时间点、且该分项今日尚未补跑过"的账号，立即按分项补跑一次，不必等到明天。
   *
   * 约束：
   *  - 只在账号创建当天生效（老账号不参与，避免对所有账号反复重跑）；
   *  - 每账号每分项每天最多补跑一次（记录在 acc.stats.catchup，落盘，重启不重复）；
   *  - 是否执行仍统一走 taskGate（resolveTaskEnabled 同一套开关语义）。
   */
  async scanNewAccountCatchup() {
    if (this.catchupScanRunning) return;
    // 主调度正在整轮执行时不做补跑：整轮会覆盖已存在的账号；
    // 本轮之后新增的账号，等主流程结束后下一分钟的心跳再补。
    if (this.isRunning) return;
    const nowBj = this.nowProvider();
    if (!(nowBj instanceof Date) || Number.isNaN(nowBj.getTime())) return;
    const pad = (n) => String(n).padStart(2, '0');
    const todayStr = `${nowBj.getFullYear()}-${pad(nowBj.getMonth() + 1)}-${pad(nowBj.getDate())}`;
    const minuteKey = `${todayStr} ${pad(nowBj.getHours())}:${pad(nowBj.getMinutes())}`;
    if (this.lastCatchupScanMinute === minuteKey) return;
    this.lastCatchupScanMinute = minuteKey;

    this.catchupScanRunning = true;
    try {
      const settings = this.getSettings() || {};
      const cron = settings.cron || {};
      const subCronEnabled = cron.enableSubCron !== false;
      const executeTimes = cron.executeTime || cron.taskTime || '01:20';
      const exprOf = (key) => (subCronEnabled && cron[key] && String(cron[key]).trim() ? String(cron[key]).trim() : '');
      const fireMinutes = {
        sign: exprOf('signCron') ? lastCronMinuteToday(exprOf('signCron'), nowBj) : lastExecuteMinuteToday(executeTimes, nowBj),
        aiChat: exprOf('aiChatCron') ? lastCronMinuteToday(exprOf('aiChatCron'), nowBj) : lastExecuteMinuteToday(executeTimes, nowBj),
        cloudHang: exprOf('cloudHangCron') ? lastCronMinuteToday(exprOf('cloudHangCron'), nowBj) : lastExecuteMinuteToday(executeTimes, nowBj),
        redeem: exprOf('redeemCron') ? lastCronMinuteToday(exprOf('redeemCron'), nowBj) : lastExecuteMinuteToday(executeTimes, nowBj)
      };

      const accounts = (this.getAccounts() || []).filter((a) => a.enabled && a.platform === 'ctyun' && this.memberGate(a));
      for (const acc of accounts) {
        const createdBj = toBeijingWall(acc.createdAt);
        if (!createdBj) continue; // 没有创建时间的老账号不参与补跑
        const sameDay = createdBj.getFullYear() === nowBj.getFullYear() &&
          createdBj.getMonth() === nowBj.getMonth() &&
          createdBj.getDate() === nowBj.getDate();
        if (!sameDay) continue;

        const createdMinute = toMinuteOfDay(createdBj);
        // 至少等 1 分钟：给新增流程留出完成登录初始化/绑定客户端的时间，避免抢跑。
        if (toMinuteOfDay(nowBj) - createdMinute < 1) continue;
        acc.stats = acc.stats || {};
        const prev = acc.stats.catchup && acc.stats.catchup.date === todayStr
          ? acc.stats.catchup
          : { date: todayStr, tasks: {} };

        const missed = [];
        const consider = (task, enabled) => {
          const fire = fireMinutes[task];
          if (!enabled || fire === null || fire === undefined) return;
          // 账号在今日该分项触发之后才创建 ⇒ 本轮 Cron 不可能覆盖到它
          if (createdMinute < fire) return;
          if (prev.tasks[task]) return;
          missed.push(task);
        };

        consider('sign', this.taskGate(acc, 'sign'));
        consider('aiChat', this.taskGate(acc, 'aiChat'));
        consider('cloudHang', this.taskGate(acc, 'cloudHang'));
        consider('redeem', this.taskGate(acc, 'redeem'));

        if (missed.length === 0) continue;
        acc.stats.catchup = prev;
        await this.catchUpNewAccount(acc, missed, todayStr);
      }
    } catch (e) {
      this.appendLog('Scheduler', `新账号任务补跑检测异常: ${e.message}`, 'error');
    } finally {
      this.catchupScanRunning = false;
    }
  }

  /** 对单个新账号按分项补跑（顺序执行，逐项落盘标记，失败不阻塞后续分项）。 */
  async catchUpNewAccount(acc, tasks, todayStr) {
    if (this.catchupAccounts.has(acc.id)) return;
    this.catchupAccounts.add(acc.id);
    try {
      const client = this.getClient(acc);
      const labels = { sign: '每日签到', aiChat: 'AI 对话', cloudHang: '云电脑挂机', redeem: '自动兑换' };
      acc.stats = acc.stats || {};
      if (!acc.stats.catchup || acc.stats.catchup.date !== todayStr) {
        acc.stats.catchup = { date: todayStr, tasks: {} };
      }
      const state = acc.stats.catchup;
      const pending = tasks.filter((t) => !state.tasks[t]);
      if (pending.length === 0) return;

      this.appendLog(
        'Scheduler',
        `[${acc.name}] 🆕 账号在今日任务时间之后添加，自动补跑: ${pending.map((t) => labels[t]).join('、')}`,
        'info',
        acc.name,
        'ctyun'
      );

      for (const task of pending) {
        // 先落标记再执行：与"分项 Cron 每天只触发一次"的语义一致，避免失败后每分钟反复重试。
        state.tasks[task] = true;
        try {
          await this.runCatchupTask(acc, client, task, (src, msg, lvl) => this.appendLog(src, `[${acc.name}] ${msg}`, lvl));
        } catch (e) {
          this.appendLog('Scheduler', `[${acc.name}] 新账号补跑 ${labels[task]} 失败: ${e.message}`, 'error', acc.name, 'ctyun');
        }
        try { this.saveConfig(); } catch (e) { /* 落盘失败不影响其它分项 */ }
        await new Promise((r) => setTimeout(r, 1500 + Math.floor(Math.random() * 2500)));
      }
    } finally {
      this.catchupAccounts.delete(acc.id);
    }
  }

  /** 按分项执行补跑（独立方法便于回归测试替换，不发起真实网络请求）。 */
  async runCatchupTask(acc, client, task, onLog) {
    if (task === 'sign') return executeNativeSign(client, acc, onLog);
    if (task === 'aiChat') return executeNativeAiChat(client, acc, onLog);
    if (task === 'cloudHang') return executeNativeHang(client, acc, onLog);
    if (task === 'redeem') return this.runAutoRedeem(acc, client);
    return undefined;
  }

  /**
   * 自动兑换执行体（主调度与新账号补跑共用）。
   * @returns {Promise<boolean>} 本轮是否真的发起过下单请求（用于防风控退避判定）
   */
  async runAutoRedeem(acc, client) {
    let attempted = false;

    const recordResult = (result, error) => {
      acc.stats = acc.stats || {};
      const now = getBeijingTimeString();
      acc.stats.lastRedeemAttemptAt = now;
      acc.stats.lastRedeemResult = result;
      acc.stats.lastRedeemError = error || '';
      acc.stats.lastRedeemErrorAt = error ? now : (acc.stats.lastRedeemErrorAt || '');
      acc.stats.lastRedeemProdName = (acc.redeemConfig?.prodName) || String(acc.redeemConfig?.prodId || '');
      try { this.saveConfig(); } catch (e) { /* 落盘失败不阻塞 */ }
    };

    try {
      const rConf = acc.redeemConfig || {};
      if (!this.taskGate(acc, 'redeem', client)) {
        this.appendLog('Redeem', `[${acc.name}] 自动兑换任务开关关闭或会员不可用，跳过。`, 'info');
        return false;
      }
      if (rConf.enabled === false) {
        this.appendLog('Redeem', `[${acc.name}] 自动兑换配置未启用，跳过。`, 'info');
        return false;
      }

      const todayStr = getBeijingDateStr();
      const lastRedeemDate = String(rConf.lastRedeemDate || acc.stats?.lastRedeemDate || '').slice(0, 10);

      if (!rConf.prodId) {
        recordResult('skipped', '未配置兑换商品');
        return false;
      }
      if (lastRedeemDate === todayStr) {
        this.appendLog('Redeem', `[${acc.name}] 今日自动兑换已完成，跳过重复执行。`, 'info');
        return false;
      }

      // 策略判定 (每月指定日含月末-1 / 每日 / 间隔天数)
      const cstDay = parseInt(todayStr.split('-')[2], 10);
      const ym = todayStr.split('-');
      const lastDayOfMonth = new Date(Number(ym[0]), Number(ym[1]), 0).getDate();
      let shouldRedeem = false;
      let reason = '';

      if (rConf.scheduleType === 'daily') {
        shouldRedeem = true;
        reason = '命中每日兑换策略';
      } else if (rConf.scheduleType === 'interval_days') {
        if (!lastRedeemDate) {
          shouldRedeem = true;
          reason = '首次执行间隔兑换';
        } else {
          const diffDays = Math.floor((new Date(todayStr).getTime() - new Date(lastRedeemDate).getTime()) / (1000 * 3600 * 24));
          if (diffDays >= (parseInt(rConf.intervalDays) || 30)) {
            shouldRedeem = true;
            reason = `已间隔 ${diffDays} 天，达到设定的 ${rConf.intervalDays} 天`;
          }
        }
      } else {
        // monthly_days (默认)：monthlyDays 数组，-1 代表月末最后一天
        const days = Array.isArray(rConf.monthlyDays) ? rConf.monthlyDays : [-1];
        if (days.includes(cstDay) || (days.includes(-1) && cstDay === lastDayOfMonth)) {
          shouldRedeem = true;
          reason = (days.includes(-1) && cstDay === lastDayOfMonth) ? `命中月末最后一天 (${cstDay}号) 兑换策略` : `命中每月 ${cstDay} 号兑换策略`;
        }
      }

      if (!shouldRedeem) return false;

      const prodType = rConf.prodType || 'pointstplupgrade';
      const pId = Number(rConf.prodId);
      // 判断商品是否需要绑定云电脑
      const needsDesktop = [17023101, 17023111, 17024101, 17026101, 17026111].includes(pId) ||
        ['pointstplupgrade', 'pointsdiskupgrade'].includes(String(prodType).toLowerCase().trim());

      const targetDesktopId = parseInt(rConf.desktopId, 10) || parseInt(client.metrics?.desktopId, 10) || parseInt(acc.stats?.desktopId, 10) || 0;
      if (needsDesktop && !targetDesktopId) {
        const msg = '该商品必须绑定云电脑，但名下未找到有效设备';
        this.appendLog('Redeem', `[${acc.name}] 自动兑换跳过: ${msg}`, 'warning');
        recordResult('skipped', msg);
        return false;
      }

      const costPoints = Number(rConf.costPoints) || 0;
      if (!(costPoints > 0)) {
        const msg = '商品积分配置无效（costPoints<=0）';
        this.appendLog('Redeem', `[${acc.name}] 自动兑换跳过: ${msg}`, 'warning');
        recordResult('skipped', msg);
        return false;
      }

      // 关键：下单前刷新官方积分，按真实余额计算次数。
      // 原实现直接使用旧缓存，maxRedeemTimes=0（UI 定义为“尽量兑换到底”）也只会兑换 1 次；
      // 而余额不足时又会发起无意义下单并连续重试。这里统一改为按余额裁剪。
      let pointsKnown = false;
      let availablePoints = 0;
      if (typeof client.refreshOfficialTasks === 'function') {
        try {
          const refreshRes = await client.refreshOfficialTasks();
          const candidate = Number(client.metrics?.userPoints);
          // pointsOk=false 表示这次积分接口没取到可信值，不能拿旧缓存去裁剪/跳过；
          // 兼容单测/旧客户端未返回 pointsOk 的情况。
          const trusted = !refreshRes || refreshRes.pointsOk === true || refreshRes.pointsOk === undefined;
          if (trusted && Number.isFinite(candidate) && candidate > 0) {
            pointsKnown = true;
            availablePoints = candidate;
          }
        } catch (e) {
          this.appendLog('Redeem', `[${acc.name}] 兑换前刷新积分失败，将按原配置尝试: ${e.message}`, 'warning');
        }
      }

      const configuredMax = Math.max(0, parseInt(rConf.maxRedeemTimes, 10) || 0);
      let buyTimes;
      if (pointsKnown) {
        const affordable = Math.floor(availablePoints / costPoints);
        if (affordable < 1) {
          const msg = `积分不足：当前 ${availablePoints} 分，单次兑换需要 ${costPoints} 分`;
          this.appendLog('Redeem', `[${acc.name}] ${msg}，今日跳过下单。`, 'warning');
          recordResult('skipped', msg);
          return false;
        }
        buyTimes = configuredMax > 0 ? Math.min(configuredMax, affordable) : affordable;
        if (configuredMax > 0 && buyTimes < configuredMax) {
          this.appendLog('Redeem', `[${acc.name}] 当前积分仅够 ${buyTimes} 次（配置最多 ${configuredMax} 次），已自动调整下单次数。`, 'info');
        } else if (configuredMax === 0 && buyTimes > 1) {
          this.appendLog('Redeem', `[${acc.name}] 按「0=尽量兑换到底」策略，本次将兑换 ${buyTimes} 次。`, 'info');
        }
      } else {
        // 余额不可读时保留配置次数；0 仍按 1 次保守尝试，绝不无限下单。
        buyTimes = configuredMax > 0 ? configuredMax : 1;
        if (configuredMax === 0) {
          this.appendLog('Redeem', `[${acc.name}] 积分余额暂不可读，按 1 次保守尝试。`, 'info');
        }
      }

      const totalCost = costPoints * buyTimes;
      this.appendLog('Redeem', `[${acc.name}] ${reason}，准备自动下单兑换【${rConf.prodName || rConf.prodId}】x${buyTimes}，总计 ${totalCost} 积分...`, 'info');

      let success = false;
      let lastMsg = '';
      let isRisk = false;
      let isUnsupported = false;
      let attemptsMade = 0;

      // 报文属性构建
      const orderAttrs = [];
      if (needsDesktop) {
        orderAttrs.push({ attrKey: 'bindDesktopId', attrVal: Number(targetDesktopId) });
      } else {
        orderAttrs.push({ attrKey: 'mobilephone' });
      }

      // 原子总积分下单：单笔请求直传总积分 points = costPoints * times
      // 天翼云 PaaS 将在云端一次性合并处理，直接生成 xN 扩容工单，彻底规避连续发单导致的扩容中锁定冲突！
      const payload = {
        busiChannel: '010',
        orderType: 1,
        pointType: Number(rConf.pointType) || 1,
        points: totalCost,
        sku: [{
          execSort: 1,
          prodId: Number(rConf.prodId),
          prodType,
          attrs: orderAttrs
        }]
      };

      attempted = true;
      for (let attempt = 1; attempt <= 3; attempt++) {
        attemptsMade = attempt;
        try {
          if (attempt > 1) {
            this.appendLog('Redeem', `[${acc.name}] 正在进行第 ${attempt}/3 次自动重试...`, 'info');
            await new Promise(r => setTimeout(r, 3000));
          }
          const res = await fetch('https://desk.ctyun.cn/selforder/api/selforder/paas/placeOrder', {
            method: 'POST',
            headers: client.getSignedHeaders({ 'Content-Type': 'application/json;charset=UTF-8' }),
            body: JSON.stringify(payload)
          });
          const data = await res.json();
          if (data.code === 0) {
            success = true;
            this.appendLog('Redeem', `[${acc.name}] ✅ 成功一次性完成【${rConf.prodName || rConf.prodId}】x${buyTimes} 自动兑换，共消耗 ${totalCost} 积分！`, 'success');
            break;
          }
          lastMsg = data.msg || `错误码 ${data.code}`;

          isUnsupported = /不支持类型|无法兑换|不支持该权益/.test(lastMsg);
          const isFatal =
            lastMsg.includes('积分不足') ||
            lastMsg.includes('点数不足') ||
            lastMsg.includes('余额不足') ||
            lastMsg.includes('风控') ||
            lastMsg.includes('频繁') ||
            lastMsg.includes('异常操作') ||
            lastMsg.includes('超过最大') ||
            lastMsg.includes('上限') ||
            isUnsupported;

          if (isFatal) {
            if (lastMsg.includes('风控') || lastMsg.includes('频繁') || lastMsg.includes('异常操作')) {
              isRisk = true;
            }
            this.appendLog('Redeem', `[${acc.name}] 自动下单触发限制 (${lastMsg})，终止重试。`, 'warning');
            break;
          }

          this.appendLog('Redeem', `[${acc.name}] 第 ${attempt} 次自动兑换未成功: ${lastMsg}`, 'warning');
        } catch (e) {
          lastMsg = e.message;
          this.appendLog('Redeem', `[${acc.name}] 第 ${attempt} 次网络异常: ${lastMsg}`, 'warning');
        }
      }

      if (success) {
        const now = getBeijingTimeString();
        rConf.lastRedeemDate = todayStr;
        rConf.lastRedeemAt = now;
        rConf.lastRedeemTimes = buyTimes;
        rConf.lastRedeemCost = totalCost;
        acc.redeemConfig = rConf;
        acc.stats = acc.stats || {};
        acc.stats.lastRedeemDate = todayStr;
        acc.stats.lastRedeemAt = now;
        acc.stats.lastRedeemTimes = buyTimes;
        acc.stats.lastRedeemCost = totalCost;
        acc.stats.lastRedeemErrorAt = '';
        recordResult('success', '');
        this.sendNotification(
          acc,
          `🎉 天翼云自动兑换成功 - ${acc.name}`,
          `策略: ${reason}\n账号【${acc.name}】成功兑换【${rConf.prodName || rConf.prodId}】x${buyTimes}，共消耗 ${totalCost} 积分。`
        );
      } else {
        const msg = lastMsg || '未知错误';
        recordResult('failed', msg);
        if (isRisk) {
          this.appendLog('Redeem', `[${acc.name}] 自动兑换触发风控已自动中止: ${lastMsg}`, 'error');
        } else if (isUnsupported) {
          this.appendLog('Redeem', `[${acc.name}] 绑定机器不支持该权益，请到「奖品设置」更换绑定云电脑后重试: ${lastMsg}`, 'error');
        } else if (/积分不足|点数不足|余额不足/.test(msg)) {
          this.appendLog('Redeem', `[${acc.name}] 自动兑换失败（积分不足，未重试）: ${lastMsg}`, 'error');
        } else {
          this.appendLog('Redeem', `[${acc.name}] 自动兑换失败（已尝试 ${attemptsMade} 次）: ${lastMsg}`, 'error');
        }
      }
    } catch (e) {
      this.appendLog('Redeem', `[${acc.name}] 自动兑换执行异常: ${e.message}`, 'error');
      recordResult('failed', e.message);
    }
    return attempted;
  }
}

module.exports = { TaskScheduler, groupSummaryByOwner, lastCronMinuteToday, lastExecuteMinuteToday, toBeijingWall };
