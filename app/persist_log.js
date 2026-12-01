'use strict';

/**
 * ============================================================================
 * 日志落盘器（按日期滚动 + 启动回灌）
 * ============================================================================
 *
 * 【为什么需要它】
 * 本项目的运行日志原本**只存在内存数组**里（server.js 的 `const logs = []`），服务一重启
 * 历史即丢。后果在 2026-09-23 的"ZTE样本主号永久版云电脑自行关机"事件中完全暴露：
 * 事后要复盘"关机发生在几点、当时保活在不在跑"，**数据已经不存在**，只能靠推断。
 *
 * 【设计要点】
 *   1. 按北京日期分文件：`<dir>/dashboard-YYYY-MM-DD.jsonl`（JSONL，一行一条 JSON）。
 *   2. **落盘先于折叠**：写盘的是**原始条目**（含每一条 progress 心跳流水），
 *      内存里的"折叠成一条 + xN"只是 UI 展示优化，不应损失取证信息。
 *   3. **同步追加**（appendFileSync）而非异步流：本项目日志量很低（每秒不到 1 条，
 *      仅数据面 progress 与心跳日志），同步写代价可忽略；换来的是
 *      ① 顺序确定 ② **进程崩溃/被 kill 时最后几行不丢** —— 而"最后几行"恰恰是
 *      故障取证最需要的（异步流缓冲区一旦没 flush，丢的就是它们）。
 *   4. 保留策略：默认保留 7 天，超期文件在初始化与跨天滚动时清理。
 *      可用环境变量 CTYUN_LOG_RETENTION_DAYS 覆盖（解析在 server.js 侧完成）。
 *      另外每天北京时间 01:00 删除“前天及更早”的日志（保留昨天与今天），
 *      避免 data/logs 长期堆积；服务若错过该时刻，启动时会补跑一次。
 *   5. 启动回灌：从各文件**尾部**按需读取最近 N 行（不会把整文件载入内存），
 *      交回内存日志流，使重启后控制台不至于空白。
 *   6. 健壮性：任何磁盘异常（只读挂载、配额、权限）都**不得影响主流程** ——
 *      全部 try/catch 包裹，失败即降级为"仅内存日志"，只通过 onError 告警。
 *
 * 零依赖（只用 node 内建 fs/path），可直接被回归测试真实调用。
 */

const fs = require('fs');
const path = require('path');

const FILE_PREFIX = 'dashboard-';
const FILE_SUFFIX = '.jsonl';
const DEFAULT_RETENTION_DAYS = 7;
const DEFAULT_BOOT_LINES = 400;
/** 每日清理时刻（北京时间整点）：删除“当天之前”的日志文件。 */
const DAILY_CLEANUP_HOUR = 1;
/** 中国无夏令时，固定 UTC+8 足够且不受宿主机时区设置影响。 */
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
/** 回灌时单个文件最多从尾部读取的字节数，防止超大文件拖慢启动 */
const TAIL_READ_MAX_BYTES = 2 * 1024 * 1024;
/** 历史查询单次从文件尾部向前读取的块大小 */
const HISTORY_CHUNK_BYTES = 256 * 1024;
/** 历史查询单次最多扫描的字节数，防止一次请求把超大日志文件整份读入 */
const HISTORY_MAX_SCAN_BYTES = 16 * 1024 * 1024;

/** 北京时区的 YYYY-MM-DD（sv-SE 的日期格式恰好就是 ISO 形式） */
function beijingDateString(d = new Date()) {
  return d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
}

/** 北京时区的小时（0-23），用于判断每日清理时刻是否已过。 */
function beijingHour(d = new Date()) {
  return new Date(d.getTime() + BEIJING_OFFSET_MS).getUTCHours();
}

/** 距离下一个北京时间 hour:00 的毫秒数（已过则顺延到明天）。 */
function msUntilNextBeijingHour(hour, now = new Date()) {
  const shifted = new Date(now.getTime() + BEIJING_OFFSET_MS);
  const targetUtc = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate(),
    hour,
    0,
    0,
    0
  ) - BEIJING_OFFSET_MS;
  let delay = targetUtc - now.getTime();
  if (delay < 0) delay += 86400000;
  return delay;
}

class LogPersister {
  constructor(opts = {}) {
    this.dir = opts.dir || path.join(process.cwd(), 'logs');
    this.retentionDays = Math.max(1, parseInt(opts.retentionDays, 10) || DEFAULT_RETENTION_DAYS);
    this.onError = typeof opts.onError === 'function' ? opts.onError : () => {};
    this.enabled = false;
    this.currentDate = null;
    this.written = 0;
    this.cleanupTimer = null;
  }

  /** 初始化：建目录、确定当日文件、清理超期文件。失败则降级为仅内存。 */
  init() {
    try {
      if (!fs.existsSync(this.dir)) fs.mkdirSync(this.dir, { recursive: true });
      this.enabled = true;
      this.currentDate = beijingDateString();
      this.prune();
    } catch (e) {
      this.enabled = false;
      this.onError(`日志落盘初始化失败（已降级为仅内存日志）: ${e.message}`);
    }
    return this.enabled;
  }

  /** 当日日志文件绝对路径 */
  currentFile(dateStr = beijingDateString()) {
    return path.join(this.dir, `${FILE_PREFIX}${dateStr}${FILE_SUFFIX}`);
  }

  /** 追加一条原始日志条目。跨天自动滚动文件并触发清理。 */
  append(entry) {
    if (!this.enabled || !entry) return false;
    try {
      const dateStr = beijingDateString();
      if (dateStr !== this.currentDate) {
        this.currentDate = dateStr;
        this.prune();
      }
      fs.appendFileSync(this.currentFile(dateStr), JSON.stringify(entry) + '\n', 'utf8');
      this.written++;
      return true;
    } catch (e) {
      this.enabled = false;
      this.onError(`日志落盘失败（已降级为仅内存日志）: ${e.message}`);
      return false;
    }
  }

  /** 清理超过保留天数的历史文件（按文件名中的日期判断） */
  prune() {
    if (!this.enabled) return 0;
    let removed = 0;
    try {
      const cutoff = Date.now() - this.retentionDays * 86400000;
      for (const name of fs.readdirSync(this.dir)) {
        if (!name.startsWith(FILE_PREFIX) || !name.endsWith(FILE_SUFFIX)) continue;
        const dateStr = name.slice(FILE_PREFIX.length, name.length - FILE_SUFFIX.length);
        const t = Date.parse(`${dateStr}T00:00:00+08:00`);
        if (!Number.isFinite(t)) continue;
        if (t < cutoff) {
          try { fs.unlinkSync(path.join(this.dir, name)); removed++; } catch (e) { /* 占用/权限，忽略 */ }
        }
      }
    } catch (e) {
      this.onError(`日志清理失败: ${e.message}`);
    }
    return removed;
  }

  /**
   * 删除“前天及更早”的日志文件（保留昨天与今天），返回删除数量。
   * 由每日 01:00 的定时器调用；若服务错过清理时刻，启动时会补跑一次。
   *
   * 【2026-10-31 用户要求】保留昨天日志，方便第二天继续浏览；
   * 每天 01:00 只清理前天及更早的文件。
   */
  pruneBeforeYesterday() {
    if (!this.enabled) return 0;
    const yesterday = beijingDateString(new Date(Date.now() - 86400000));
    let removed = 0;
    try {
      for (const name of fs.readdirSync(this.dir)) {
        if (!name.startsWith(FILE_PREFIX) || !name.endsWith(FILE_SUFFIX)) continue;
        const dateStr = name.slice(FILE_PREFIX.length, name.length - FILE_SUFFIX.length);
        // 只处理标准 ISO 日期文件名；字典序即时间序。
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) continue;
        if (dateStr >= yesterday) continue;
        try { fs.unlinkSync(path.join(this.dir, name)); removed++; } catch (e) { /* 占用/权限，忽略 */ }
      }
    } catch (e) {
      this.onError(`删除前天日志失败: ${e.message}`);
    }
    return removed;
  }

  /**
   * 安排每日北京时间 hour:00 自动删除“前天及更早”的日志。
   * 若启动时已过当日清理时刻，会先补跑一次，避免服务在凌晨重启后旧日志滞留。
   */
  startDailyCleanup(hour = DAILY_CLEANUP_HOUR) {
    if (!this.enabled) return false;
    if (this.cleanupTimer) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    const cleanupHour = Math.max(0, Math.min(23, parseInt(hour, 10) || 0));
    const scheduleNext = () => {
      this.cleanupTimer = setTimeout(() => {
        this.pruneBeforeYesterday();
        scheduleNext();
      }, msUntilNextBeijingHour(cleanupHour));
      // 定时器不单独阻止进程退出；close() 也会显式清理。
      if (typeof this.cleanupTimer.unref === 'function') this.cleanupTimer.unref();
    };
    if (beijingHour() >= cleanupHour) this.pruneBeforeYesterday();
    scheduleNext();
    return true;
  }

  /** 文件名按日期降序（新文件在前）。日期为 ISO 形式，字典序即时间序。 */
  _listFilesNewestFirst() {
    try {
      return fs.readdirSync(this.dir)
        .filter((n) => n.startsWith(FILE_PREFIX) && n.endsWith(FILE_SUFFIX))
        .sort()
        .reverse()
        .map((n) => path.join(this.dir, n));
    } catch (e) {
      return [];
    }
  }

  /** 从文件尾部读取最多 n 行（只读尾部若干字节，不整文件载入） */
  _tailLines(file, n) {
    if (n <= 0) return [];
    let fd = null;
    try {
      fd = fs.openSync(file, 'r');
      const size = fs.fstatSync(fd).size;
      if (size <= 0) return [];
      const limit = Math.min(size, TAIL_READ_MAX_BYTES);
      const start = Math.max(0, size - limit);
      const buf = Buffer.alloc(limit);
      fs.readSync(fd, buf, 0, limit, start);
      let text = buf.toString('utf8');
      if (start > 0) {
        // 从中间截断，首行可能是半行 —— 丢弃
        const nl = text.indexOf('\n');
        text = nl >= 0 ? text.slice(nl + 1) : '';
      }
      const all = text.split('\n').filter((l) => l.trim());
      return all.slice(-n);
    } catch (e) {
      this.onError(`日志回灌读取失败(${path.basename(file)}): ${e.message}`);
      return [];
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* 已关闭 */ } }
    }
  }

  /**
   * 从最近的文件向前收集，返回按时间升序的最近 maxLines 条**已解析**条目。
   * 损坏行直接跳过，不影响整体。
   */
  loadRecent(maxLines = DEFAULT_BOOT_LINES) {
    const need = Math.max(1, parseInt(maxLines, 10) || DEFAULT_BOOT_LINES);
    const chunks = [];
    let got = 0;
    for (const file of this._listFilesNewestFirst()) {
      if (got >= need) break;
      const lines = this._tailLines(file, need - got);
      if (lines.length > 0) {
        chunks.unshift(lines); // 新文件在前 → unshift 后恢复为时间升序
        got += lines.length;
      }
    }
    const flat = [];
    for (const c of chunks) flat.push(...c);
    const out = [];
    for (const line of flat.slice(-need)) {
      try {
        const o = JSON.parse(line);
        if (o && typeof o.message === 'string') out.push(o);
      } catch (e) { /* 跳过损坏行 */ }
    }
    return out;
  }

  /**
   * 按平台读取历史日志（从最新文件、文件尾部向前扫描）。
   *
   * 背景：内存日志只保留最近若干条，高频的天翼云/移动爱家日志会把低频的
   * 移动公众 / 移动云手机 / 咪咕日志挤出窗口。本方法直接读磁盘，
   * 供前端「按平台加载历史」使用。
   *
   * @param {object} opts
   * @param {string} opts.platform 平台名；'all'/空 表示不过滤
   * @param {number} opts.limit    最多返回条数（1..2000）
   * @param {string} opts.before   只返回 timestamp 早于该值的条目（YYYY-MM-DD HH:mm:ss）
   * @param {number} opts.maxScanBytes 单次最多扫描字节数
   * @returns {{entries: object[], hasMore: boolean, oldest: string|null}}
   */
  readHistory({ platform = 'all', limit = 200, before = '', maxScanBytes = HISTORY_MAX_SCAN_BYTES } = {}) {
    const need = Math.max(1, Math.min(2000, parseInt(limit, 10) || 200));
    const target = platform && platform !== 'all' ? String(platform) : '';
    const beforeTs = before ? String(before) : '';
    const scanCap = Math.max(1, parseInt(maxScanBytes, 10) || HISTORY_MAX_SCAN_BYTES);
    const collected = [];
    let scanned = 0;
    let hasMore = false;
    let oldestScanned = null;

    for (const file of this._listFilesNewestFirst()) {
      let fd = null;
      try {
        fd = fs.openSync(file, 'r');
        let end = fs.fstatSync(fd).size;
        while (end > 0) {
          if (scanned >= scanCap) { hasMore = true; break; }
          let start = Math.max(0, end - HISTORY_CHUNK_BYTES);
          // 从 start 向前找换行，保证每块都从完整行开始，避免把一行 JSON 截断。
          if (start > 0) {
            const probeStart = Math.max(0, start - 4096);
            const probeLen = start - probeStart;
            if (probeLen > 0) {
              const probe = Buffer.alloc(probeLen);
              fs.readSync(fd, probe, 0, probeLen, probeStart);
              const nl = probe.lastIndexOf(0x0a);
              if (nl >= 0) start = probeStart + nl + 1;
            }
          }
          const len = end - start;
          if (len <= 0) break;
          const buf = Buffer.alloc(len);
          fs.readSync(fd, buf, 0, len, start);
          const lines = buf.toString('utf8').split('\n');
          for (let i = lines.length - 1; i >= 0; i--) {
            const line = lines[i].trim();
            if (!line) continue;
            let row;
            try { row = JSON.parse(line); } catch (e) { continue; }
            if (!row || typeof row.message !== 'string') continue;
            const ts = String(row.timestamp || '');
            if (beforeTs && ts >= beforeTs) continue;
            if (ts && (!oldestScanned || ts < oldestScanned)) oldestScanned = ts;
            if (target && (row.platform || '') !== target) continue;
            collected.push(row);
            if (collected.length >= need) { hasMore = true; break; }
          }
          scanned += len;
          end = start;
          if (collected.length >= need || scanned >= scanCap) {
            if (collected.length >= need || end > 0) hasMore = true;
            break;
          }
        }
      } catch (e) {
        this.onError(`日志历史读取失败(${path.basename(file)}): ${e.message}`);
      } finally {
        if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* 已关闭 */ } }
      }
      if (collected.length >= need || scanned >= scanCap) break;
    }

    collected.reverse();
    return {
      entries: collected,
      hasMore,
      oldest: collected.length ? (collected[0].timestamp || null) : null,
      // 下一次「加载更早」的游标：有结果时取最旧一条；没有结果时取本次扫到的最旧时间，
      // 保证低频平台（如咪咕）也能继续向更早翻页，而不是原地重复请求。
      nextBefore: (collected.length ? collected[0].timestamp : oldestScanned) || null
    };
  }

  /** 关闭（同步实现下仅置位，保留 API 以便调用方与未来切换实现兼容） */
  close() {
    this.enabled = false;
    if (this.cleanupTimer) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }
}

module.exports = { LogPersister, beijingDateString, beijingHour, msUntilNextBeijingHour };
