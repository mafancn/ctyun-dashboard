// TeleAgent 云电脑的 CLINK 会话编排：MAIN → DISPLAY / INPUTS 三通道。
//
// 服务端判定"有没有人在用这台云电脑"看的是这条会话：
//   - MAIN 完成 112 登录（带 desktopInfo.token）
//   - DISPLAY 完成 101 初始化
//   - INPUTS 完成 103 初始化并持续上报输入
// 三通道都 READY 才算真正在线。任何一条 MAIN 被干净关闭/认证被拒/收到 119，
// 都视为"官方客户端接管"，必须让位，不能立刻抢回。
'use strict';

const { EventEmitter } = require('events');
const { ClinkChannel, u8, u16, u32 } = require('./clink_channel');

const CLEAN_CLOSE_CODES = new Set([1000, 1001, 1005, undefined, null]);

function isCleanClose(code) {
  return CLEAN_CLOSE_CODES.has(code);
}

/** 112 CLINK_MSGC_MAIN_CLIENT_LOGIN_INFO：36 字节头 + 4 个 NUL 结尾串 */
function buildLoginInfo(desktopId, token, deviceType, deviceCode, userAccount = '') {
  const parts = [String(token || ''), String(deviceType || ''), String(deviceCode || ''), String(userAccount || '')];
  const head = Buffer.alloc(36);
  head.writeUInt32LE(Number(desktopId) >>> 0, 0);
  let stringOffset = 36;
  let cursor = 4;
  for (const part of parts) {
    const len = Buffer.byteLength(part, 'utf8') + 1;
    head.writeUInt32LE(len, cursor); cursor += 4;
    head.writeUInt32LE(stringOffset, cursor); cursor += 4;
    stringOffset += len;
  }
  const strings = parts.map((p) => Buffer.concat([Buffer.from(p, 'utf8'), Buffer.from([0])]));
  return Buffer.concat([head, ...strings]);
}

class ClinkSession extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string|number} opts.desktopId
   * @param {object} opts.desktopInfo getConnectDataByToken 返回
   * @param {string} [opts.deviceCode]
   * @param {string} [opts.deviceType='60']
   * @param {number} [opts.moveSec=30]
   * @param {Function} opts.WebSocketImpl
   * @param {Function} [opts.log]
   */
  constructor(opts) {
    super();
    this.desktopId = opts.desktopId;
    this.info = opts.desktopInfo || {};
    this.deviceCode = opts.deviceCode || '';
    this.deviceType = String(opts.deviceType || '60');
    this.moveSec = Math.max(2, parseInt(opts.moveSec, 10) || 30);
    this.WebSocketImpl = opts.WebSocketImpl;
    this.log = typeof opts.log === 'function' ? opts.log : () => {};

    const host = this.info.clinkLvsOutHost || '';
    const hostAndPort = String(host).split(':');
    this.wsBase = 'wss://' + host + '/clinkProxy';
    this.proxy = {
      host: this.info.internalIp,
      port: this.info.internalPort,
      ca: this.info.caCert,
      cert: this.info.clientCert,
      key: this.info.clientKey,
      servername: `${this.info.internalIp}:${this.info.internalPort}`
    };
    this.hostOnly = hostAndPort[0];

    this.main = null;
    this.display = null;
    this.inputs = null;
    this.sessionId = 0;
    this.mouseMode = 1;
    this.mouseTimer = null;
    this.restartTimers = new Map();
    this.stopped = false;
    this.ready = false;
    this.wasKicked = false;
    this.inputsSent = 0;
    this.inputsAck = 0;
    this.lastError = '';
    this._readyAt = 0;
  }

  connect() {
    if (!this.wsBase || this.wsBase === 'wss://undefined/clinkProxy') {
      throw new Error('连接信息缺少 clinkLvsOutHost');
    }
    this.main = this._makeChannel('MAIN', 1, { channelCaps: [4 + 2048], heartMs: 5000 });
    this._wireMain(this.main);
    this.main.connect();
  }

  _makeChannel(name, type, extra = {}) {
    return new ClinkChannel(Object.assign({
      name,
      type,
      wsBase: this.wsBase,
      desktopId: this.desktopId,
      connectionId: this.sessionId,
      host: this.proxy.host,
      port: this.proxy.port,
      ca: this.proxy.ca,
      cert: this.proxy.cert,
      key: this.proxy.key,
      servername: this.proxy.servername,
      WebSocketImpl: this.WebSocketImpl,
      log: this.log
    }, extra));
  }

  _wireMain(ch) {
    ch.on('ready', () => {
      this.wasKicked = false;
      this.log('MAIN READY，上报 112 登录信息');
      ch.send(112, buildLoginInfo(
        this.desktopId,
        this.info.token,
        this.deviceType,
        this.deviceCode,
        ''
      ));
    });

    ch.on('authfail', (code) => {
      this.wasKicked = true;
      this.emit('kicked', `MAIN 认证被拒 code=${code}`);
    });

    ch.on('message', (type, data) => {
      if (type === 103 && data.length >= 16) {
        this.sessionId = data.readUInt32LE(0);
        this.mouseMode = data.readUInt32LE(12) === 2 ? 2 : 1;
        this.log(`MAIN_INIT session=${this.sessionId} 鼠标模式=${this.mouseMode === 2 ? '绝对' : '相对'}`);
        this._openDisplay();
        this._openInputs();
      } else if (type === 119) {
        this.wasKicked = true;
        this.emit('kicked', 'CLIENT_OFFLINE：其他客户端接管会话');
      } else if (type === 107) {
        this.log('AGENT_CONNECTED');
      } else if (type === 108) {
        this.log('AGENT_DISCONNECTED');
      }
    });

    ch.on('close', (code, byUs) => {
      if (this.stopped || byUs) {
        this.emit('closed');
        return;
      }
      this._clearMouse();
      this._closeChildren();
      if (this.wasKicked || isCleanClose(code)) {
        this.wasKicked = true;
        this.emit('kicked', `MAIN 被服务端关闭 code=${code}`);
      } else {
        this.lastError = `MAIN 异常断开 code=${code}`;
        this.emit('network', this.lastError);
      }
    });
  }

  _openDisplay() {
    if (this.stopped) return;
    if (this.display) {
      try { this.display.close(); } catch (e) { /* 忽略 */ }
    }
    const ch = this._makeChannel('DISPLAY', 2, { channelCaps: [1], heartMs: 30000 });
    ch.on('ready', () => {
      // 101 显示初始化：缓存 1、大小 10MB
      ch.send(101, Buffer.concat([u32(1), u32(0), u32(10485760), u32(0)]));
      this._checkAllReady();
    });
    ch.on('close', (code, byUs) => {
      if (!this.stopped && !byUs) this._scheduleChannelRestart('DISPLAY');
    });
    ch.on('error', () => {});
    this.display = ch;
    ch.connect();
  }

  _openInputs() {
    if (this.stopped) return;
    if (this.inputs) {
      try { this.inputs.close(); } catch (e) { /* 忽略 */ }
    }
    const ch = this._makeChannel('INPUTS', 3, { channelCaps: [], heartMs: 30000 });
    ch.on('ready', () => {
      ch.send(103, u16(0));
      this._startMouse(ch);
      this._checkAllReady();
    });
    ch.on('message', (type) => {
      if (type === 111) this.inputsAck++;
    });
    ch.on('close', (code, byUs) => {
      if (!this.stopped && !byUs) {
        this._clearMouse();
        this._scheduleChannelRestart('INPUTS');
      }
    });
    ch.on('error', () => {});
    this.inputs = ch;
    ch.connect();
  }

  _scheduleChannelRestart(name) {
    if (this.stopped || !this.main || !this.main.ready) return;
    if (this.restartTimers.has(name)) return;
    this.log(`${name} 断开，3 秒后单通道重连`);
    const timer = setTimeout(() => {
      this.restartTimers.delete(name);
      if (this.stopped || !this.main || !this.main.ready) return;
      if (name === 'DISPLAY') this._openDisplay();
      if (name === 'INPUTS') this._openInputs();
    }, 3000);
    this.restartTimers.set(name, timer);
  }

  _checkAllReady() {
    const all = !!(this.main && this.main.ready && this.display && this.display.ready && this.inputs && this.inputs.ready);
    if (all && !this.ready) {
      this.ready = true;
      this._readyAt = Date.now();
      this.log('三通道全部 READY');
      this.emit('ready');
    }
  }

  _startMouse(ch) {
    this._clearMouse();
    let step = 0;
    const points = [[0, 0], [20, 0], [20, 20], [0, 20]];
    const send = () => {
      if (this.stopped || !ch.ready) return;
      const p = points[step++ % points.length];
      const x = 1180 + p[0];
      const y = 680 + p[1];
      const type = this.mouseMode === 2 ? 112 : 111;
      const payload = Buffer.concat([u32(x), u32(y), u16(0), u8(0)]);
      if (ch.send(type, payload)) this.inputsSent++;
    };
    this.mouseTimer = setInterval(() => {
      for (let i = 0; i < points.length; i++) setTimeout(send, i * 250);
    }, this.moveSec * 1000);
  }

  _clearMouse() {
    if (this.mouseTimer) {
      clearInterval(this.mouseTimer);
      this.mouseTimer = null;
    }
  }

  _closeChildren() {
    for (const key of ['display', 'inputs']) {
      const ch = this[key];
      if (ch) {
        try { ch.close(); } catch (e) { /* 忽略 */ }
      }
      this[key] = null;
    }
    for (const timer of this.restartTimers.values()) clearTimeout(timer);
    this.restartTimers.clear();
  }

  isReady() {
    return this.ready;
  }

  channelState() {
    const out = {};
    for (const key of ['main', 'display', 'inputs']) {
      const ch = this[key];
      out[key === 'main' ? 'MAIN' : key === 'display' ? 'DISPLAY' : 'INPUTS'] = ch
        ? { ready: !!ch.ready, heartbeats: ch.heartbeats, state: ch.state }
        : { ready: false, heartbeats: 0, state: 'closed' };
    }
    return out;
  }

  stop() {
    this.stopped = true;
    this.ready = false;
    this._clearMouse();
    this._closeChildren();
    if (this.main) {
      try { this.main.close(); } catch (e) { /* 忽略 */ }
      this.main = null;
    }
  }
}

module.exports = { ClinkSession, buildLoginInfo, isCleanClose, CLEAN_CLOSE_CODES };