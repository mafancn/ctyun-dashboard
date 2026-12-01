// 天翼云 CLINK（SPICE over WebSocket）单通道状态机。
//
// 一条通道的生命周期：
//   WS open → 发代理握手 JSON → 服务端回 0x01 → 发 REDQ 链路请求
//   → 服务端回链路应答（含 RSA 公钥）→ 发 SPICE ticket → code=0 即 READY
//   → 6 字节头(type u16 + size u32)的帧循环 + 定时 type=7 心跳
'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');

const MAGIC = Buffer.from('REDQ', 'ascii');
const LINK_PROTOCOL_VERSION = 2;
const LINK_HEADER_SIZE = 18;
const SMALL_HEADER = 6;

const STATE = {
  CONNECTING: 'connecting',
  OPEN: 'open',
  LINK: 'link',
  TICKET: 'ticket',
  READY: 'ready',
  CLOSED: 'closed'
};

function u8(n) { return Buffer.from([n & 0xff]); }
function u16(n) { const b = Buffer.alloc(2); b.writeUInt16LE(n & 0xffff); return b; }
function u32(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; }

/** 6 字节 SPICE 小头 + 载荷 */
function encodeMessage(type, data = Buffer.alloc(0)) {
  const head = Buffer.alloc(SMALL_HEADER);
  head.writeUInt16LE(type & 0xffff, 0);
  head.writeUInt32LE(data.length >>> 0, 2);
  return Buffer.concat([head, data]);
}

function buildLinkMessage({ sessionId = 0, type, channelId, commonCaps = [], channelCaps = [] }) {
  const head = Buffer.alloc(LINK_HEADER_SIZE);
  head.writeUInt32LE(sessionId >>> 0, 0);
  head.writeUInt8(type & 0xff, 4);
  head.writeUInt8(channelId & 0xff, 5);
  head.writeUInt32LE(commonCaps.length, 6);
  head.writeUInt32LE(channelCaps.length, 10);
  head.writeUInt32LE(LINK_HEADER_SIZE, 14); // caps 起点（相对消息头）
  const caps = [];
  for (const c of commonCaps.concat(channelCaps)) caps.push(u32(c));
  return Buffer.concat([head, ...caps]);
}

function buildFrame(payload) {
  const head = Buffer.alloc(16);
  MAGIC.copy(head, 0);
  head.writeUInt32LE(LINK_PROTOCOL_VERSION, 4);
  head.writeUInt32LE(LINK_PROTOCOL_VERSION, 8);
  head.writeUInt32LE(payload.length >>> 0, 12);
  return Buffer.concat([head, payload]);
}

// ---------- SPICE ticket：SHA1-OAEP(空口令) + 裸 RSA ----------
function mgf1(seed, len) {
  const out = Buffer.alloc(len);
  let off = 0;
  let counter = 0;
  while (off < len) {
    const ctr = Buffer.alloc(4);
    ctr.writeUInt32BE(counter++);
    const h = crypto.createHash('sha1').update(Buffer.concat([seed, ctr])).digest();
    const n = Math.min(h.length, len - off);
    h.copy(out, off, 0, n);
    off += n;
  }
  return out;
}

/** @param {Buffer} der SPKI DER 公钥 @param {Buffer} [password] */
function spiceTicket(der, password = Buffer.alloc(0)) {
  const pub = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  const jwk = pub.export({ format: 'jwk' });
  const n = BigInt('0x' + Buffer.from(jwk.n, 'base64url').toString('hex'));
  const e = BigInt('0x' + Buffer.from(jwk.e, 'base64url').toString('hex'));
  const k = Math.ceil(n.toString(16).length / 2);
  const hLen = 20;

  if (k < 2 * hLen + 2 + password.length) throw new Error('RSA key too small for ticket');
  const dbLen = k - hLen - 1;
  const lHash = crypto.createHash('sha1').update(Buffer.alloc(0)).digest();
  const db = Buffer.alloc(dbLen);
  lHash.copy(db, 0);
  const psLen = dbLen - hLen - password.length - 1;
  if (psLen < 0) throw new Error('password too long');
  db[hLen + psLen] = 1;
  password.copy(db, hLen + psLen + 1);

  const seed = crypto.randomBytes(hLen);
  const dbMask = mgf1(seed, dbLen);
  for (let i = 0; i < dbLen; i++) db[i] ^= dbMask[i];
  const seedMask = mgf1(db, hLen);
  for (let i = 0; i < hLen; i++) seed[i] ^= seedMask[i];

  const em = Buffer.concat([Buffer.from([0]), seed, db]);
  const m = BigInt('0x' + em.toString('hex'));
  let result = 1n;
  let base = m % n;
  let exp = e;
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % n;
    base = (base * base) % n;
    exp >>= 1n;
  }
  return Buffer.from(result.toString(16).padStart(k * 2, '0'), 'hex');
}

/** 链路应答里的公钥 DER 长度可能随密钥位数变化，按 DER 自身长度字段解析。 */
function readDerLength(buf, offset) {
  if (buf.length <= offset + 2 || buf[offset] !== 0x30) return 162; // 兼容历史固定长度
  const lenByte = buf[offset + 1];
  if (!(lenByte & 0x80)) return 2 + lenByte;
  const n = lenByte & 0x7f;
  if (n < 1 || n > 3 || buf.length < offset + 2 + n) return 162;
  const contentLen = buf.readUIntBE(offset + 2, n);
  return 2 + n + contentLen;
}

class ClinkChannel extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.name MAIN|DISPLAY|INPUTS
   * @param {number} opts.type 1|2|3
   * @param {string} opts.wsBase 例如 wss://gw.example.com/clinkProxy
   * @param {string|number} opts.desktopId
   * @param {number} [opts.connectionId] MAIN_INIT 下发的 session_id
   * @param {number} [opts.channelId]
   * @param {number[]} [opts.channelCaps]
   * @param {number} [opts.heartMs]
   * @param {Function} opts.WebSocketImpl
   * @param {Function} [opts.log]
   */
  constructor(opts) {
    super();
    this.name = opts.name;
    this.type = opts.type;
    this.wsBase = opts.wsBase;
    this.desktopId = opts.desktopId;
    this.connectionId = opts.connectionId || 0;
    this.channelId = opts.channelId || 0;
    this.channelCaps = Array.isArray(opts.channelCaps) ? opts.channelCaps : [];
    this.commonCaps = Array.isArray(opts.commonCaps) ? opts.commonCaps : [9];
    this.heartMs = opts.heartMs || 30000;
    this.host = opts.host;
    this.port = opts.port;
    this.ca = opts.ca;
    this.cert = opts.cert;
    this.key = opts.key;
    this.servername = opts.servername;
    this.WebSocketImpl = opts.WebSocketImpl;
    this.log = typeof opts.log === 'function' ? opts.log : () => {};

    this.state = STATE.CONNECTING;
    this.ready = false;
    this.ws = null;
    this.buf = Buffer.alloc(0);
    this.need = 0;
    this.heartbeats = 0;
    this.heartbeatTimer = null;
    this.closedByUs = false;
    this.closeCode = null;
  }

  connect() {
    const url = `${this.wsBase.replace(/\/+$/, '')}/${this.desktopId}/${this.name}`;
    this.log(`${this.name} ws -> ${url}`);
    const ws = new this.WebSocketImpl(url, ['binary'], {
      origin: 'https://pc.ctyun.cn',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        Referer: 'https://pc.ctyun.cn/'
      },
      handshakeTimeout: 15000
    });
    this.ws = ws;

    ws.on('open', () => {
      this.state = STATE.OPEN;
      this.buf = Buffer.alloc(0);
      this.need = 1;
      ws.send(JSON.stringify({
        type: this.type,
        ssl: 1,
        host: this.host,
        port: this.port,
        ca: this.ca,
        cert: this.cert,
        key: this.key,
        servername: this.servername,
        oqs: 0
      }));
    });

    ws.on('message', (data) => {
      this.buf = Buffer.concat([this.buf, Buffer.isBuffer(data) ? data : Buffer.from(data)]);
      try { this._pump(); } catch (e) { this._fail(e); }
    });

    ws.on('error', (err) => {
      this.log(`${this.name} ws error: ${String(err && err.message || err).slice(0, 160)}`);
      this.emit('error', err);
    });

    ws.on('close', (code) => {
      this.closeCode = code;
      this._clearHeartbeat();
      this.ready = false;
      this.state = STATE.CLOSED;
      this.log(`${this.name} closed (${code})`);
      this.emit('close', code, this.closedByUs);
    });
  }

  _pump() {
    while (this.need && this.buf.length >= this.need) {
      const chunk = this.buf.subarray(0, this.need);
      this.buf = this.buf.subarray(this.need);
      this._step(chunk);
    }
  }

  _step(chunk) {
    if (this.state === STATE.OPEN) {
      if (chunk[0] !== 1) {
        throw new Error(`${this.name} 代理拒绝握手: ${chunk.toString('utf8').slice(0, 120)}`);
      }
      const link = buildLinkMessage({
        sessionId: this.connectionId,
        type: this.type,
        channelId: this.channelId,
        commonCaps: this.commonCaps,
        channelCaps: this.channelCaps
      });
      this.ws.send(buildFrame(link));
      this.state = STATE.LINK;
      this.need = 16;
      return;
    }

    if (this.state === STATE.LINK) {
      if (chunk.toString('ascii', 0, 4) !== 'REDQ') throw new Error(`${this.name} 链路应答魔数错误`);
      const size = chunk.readUInt32LE(12);
      if (size < 8) throw new Error(`${this.name} 链路应答长度异常: ${size}`);
      this.need = size;
      this.state = 'link-payload';
      return;
    }

    if (this.state === 'link-payload') {
      const err = chunk.readUInt32LE(0);
      if (err) throw new Error(`${this.name} link error ${err}`);
      const derLen = readDerLength(chunk, 4);
      const der = chunk.subarray(4, 4 + derLen);
      const auth = Buffer.concat([u32(1), spiceTicket(der)]);
      this.ws.send(auth);
      this.state = STATE.TICKET;
      this.need = 4;
      return;
    }

    if (this.state === STATE.TICKET) {
      const code = chunk.readUInt32LE(0);
      if (code !== 0) {
        this.emit('authfail', code);
        this.log(`${this.name} 认证被拒 code=${code}`);
        return;
      }
      this.state = STATE.READY;
      this.ready = true;
      this.need = SMALL_HEADER;
      this.log(`${this.name} READY (heartbeat ${this.heartMs}ms)`);
      this._startHeartbeat();
      this.emit('ready');
      return;
    }

    if (this.state === STATE.READY) {
      const type = chunk.readUInt16LE(0);
      const size = chunk.readUInt32LE(2);
      if (size === 0) {
        this._handle(type, Buffer.alloc(0));
        this.need = SMALL_HEADER;
        return;
      }
      this._pendingType = type;
      this.need = size;
      this.state = 'body';
      return;
    }

    if (this.state === 'body') {
      this._handle(this._pendingType, chunk);
      this.state = STATE.READY;
      this.need = SMALL_HEADER;
      return;
    }
  }

  _handle(type, data) {
    // SPICE PING/PONG：必须逐字节回传，否则网关会判死连接
    if (type === 4) {
      this.send(3, data.subarray(0, 12));
      return;
    }
    if (type === 3 && data.length >= 4) {
      this.send(1, u32(data.readUInt32LE(0)));
      return;
    }
    if (type === 9) {
      this.heartbeats++;
      this.emit('heartbeat');
      return;
    }
    if (type === 7) {
      this.log(`${this.name} NOTIFY: ${data.subarray(4).toString('utf8').slice(0, 80)}`);
      return;
    }
    this.emit('message', type, data);
  }

  _startHeartbeat() {
    this._clearHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.ready) return;
      try {
        this.ws.send(encodeMessage(7));
        this.heartbeats++;
      } catch (e) {
        this.log(`${this.name} 心跳发送失败: ${e.message}`);
      }
    }, this.heartMs);
  }

  _clearHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  send(type, data = Buffer.alloc(0)) {
    if (!this.ready) return false;
    try {
      this.ws.send(encodeMessage(type, data));
      return true;
    } catch (e) {
      return false;
    }
  }

  close() {
    this.closedByUs = true;
    this._clearHeartbeat();
    this.ready = false;
    const ws = this.ws;
    if (!ws) return;
    // 优雅关闭（1000）让网关立刻回收会话，缩短“桌面已在其他页面连接”的释放窗口；
    // 1.5 秒内未完成则强制 terminate 兜底。
    try {
      ws.close(1000, 'client-yield');
    } catch (e) {
      try { ws.terminate(); } catch (e2) { /* 已关闭 */ }
    }
    const timer = setTimeout(() => {
      try { if (ws.readyState !== 3) ws.terminate(); } catch (e) { /* 已关闭 */ }
    }, 1500);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  _fail(err) {
    this.log(`${this.name} 协议异常: ${err.message}`);
    this.emit('error', err);
    try { if (this.ws) this.ws.terminate(); } catch (e) { /* 已关闭 */ }
  }
}

module.exports = {
  ClinkChannel,
  spiceTicket,
  encodeMessage,
  buildLinkMessage,
  readDerLength,
  u8,
  u16,
  u32,
  STATE
};