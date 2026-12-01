'use strict';

/**
 * mg-union-access 帧编解码。
 *
 * 实测格式（2026-10-26）：
 *   [0x0D][uint32 LE 命令码][protobuf payload]
 *
 * 心跳请求（命令 5）的 protobuf：
 *   field 2 fixed32 = 6
 *   field 3 {
 *     field 1 {
 *       field 2 = token
 *       field 3 = nonce
 *     }
 *   }
 *
 * 心跳响应（命令 6）：
 *   field 3 {
 *     field 1 { field 1 = 时间戳, field 2 = token, field 3 = nonce }
 *     field 2 { field 2 = "ok" }
 *     field 3 = 下一次间隔（毫秒，实测 5000）
 *   }
 *
 * join（命令 7）：
 *   field 2 fixed32 = 6
 *   field 3 {
 *     field 1 { field 2 = token, field 3 = nonce }
 *     field 2 = gId（实测 3783）
 *     field 3 / field 4 = flags
 *     field 5 = base64(JSON 指纹)
 *     field 7 = userAgent
 *     field 8 = JSON 启动参数
 *     field 10 / 11 / 13 = flags
 *   }
 */

const crypto = require('crypto');
const { FRAME_MAGIC, CMD } = require('./migu_constants');

function encodeVarint(value) {
  let v = Number(value);
  if (!Number.isFinite(v) || v < 0) throw new Error(`无法编码 varint：${value}`);
  const out = [];
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return Buffer.from(out);
}

function decodeVarint(buf, offset) {
  let value = 0;
  let shift = 0;
  let i = offset;
  while (i < buf.length) {
    const byte = buf[i];
    i += 1;
    value += (byte & 0x7f) * (2 ** shift);
    if (!(byte & 0x80)) return [value, i];
    shift += 7;
    if (shift > 49) break;
  }
  return [null, i];
}

function fieldKey(field, wire) {
  return encodeVarint((field << 3) | wire);
}

function encodeVarintField(field, value) {
  return Buffer.concat([fieldKey(field, 0), encodeVarint(value)]);
}

function encodeBytesField(field, bytes) {
  const body = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return Buffer.concat([fieldKey(field, 2), encodeVarint(body.length), body]);
}

function encodeFixed32Field(field, value) {
  const body = Buffer.alloc(4);
  body.writeUInt32LE(Number(value) >>> 0, 0);
  return Buffer.concat([fieldKey(field, 5), body]);
}

function decodeFields(buf) {
  const out = [];
  if (!Buffer.isBuffer(buf)) return out;
  let offset = 0;
  while (offset < buf.length) {
    let key;
    [key, offset] = decodeVarint(buf, offset);
    if (key == null) break;
    const field = key >> 3;
    const wire = key & 7;
    if (wire === 0) {
      let value;
      [value, offset] = decodeVarint(buf, offset);
      if (value == null) break;
      out.push({ field, wire, value });
    } else if (wire === 2) {
      let len;
      [len, offset] = decodeVarint(buf, offset);
      if (len == null || offset + len > buf.length) break;
      out.push({ field, wire, bytes: buf.slice(offset, offset + len) });
      offset += len;
    } else if (wire === 5) {
      if (offset + 4 > buf.length) break;
      out.push({ field, wire, value: buf.readUInt32LE(offset) });
      offset += 4;
    } else {
      // 未使用的固定 64 位等类型：不猜，停止解析，避免把后续字段读错位。
      break;
    }
  }
  return out;
}

function findField(fields, field) {
  return fields.find((item) => item.field === field) || null;
}

function findFieldValue(fields, field) {
  const item = findField(fields, field);
  return item && item.value !== undefined ? item.value : null;
}

function findFieldBytes(fields, field) {
  const item = findField(fields, field);
  return item && item.bytes ? item.bytes : null;
}

function buildFrame(command, payload) {
  const head = Buffer.alloc(5);
  head[0] = FRAME_MAGIC;
  head.writeUInt32LE(Number(command) >>> 0, 1);
  return Buffer.concat([head, Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '')]);
}

function frameCommand(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 5 || buf[0] !== FRAME_MAGIC) return -1;
  return buf.readUInt32LE(1);
}

function randomNonce() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i += 1) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

/**
 * 构造命令 5 心跳帧。字段顺序与实测帧一致：
 * 0D 05 00 00 00 15 06 00 00 00 1A <len> 0A <len> 12 <len> <token> 1A 06 <nonce>
 */
function buildHeartbeat(token, nonce = randomNonce(), protocolVersion = 6) {
  if (typeof token !== 'string' || !token) throw new Error('心跳缺少 token');
  const inner = Buffer.concat([
    encodeBytesField(2, Buffer.from(token, 'utf8')),
    encodeBytesField(3, Buffer.from(nonce, 'utf8'))
  ]);
  const f1 = encodeBytesField(1, inner);
  const f3 = encodeBytesField(3, f1);
  const payload = Buffer.concat([encodeFixed32Field(2, protocolVersion), f3]);
  return buildFrame(CMD.HEARTBEAT_REQ, payload);
}

function parseHeartbeatResponse(buf) {
  if (frameCommand(buf) !== CMD.HEARTBEAT_RESP) return null;
  const top = decodeFields(buf.slice(5));
  const body = findFieldBytes(top, 3);
  if (!body) return null;
  const fields = decodeFields(body);
  const f1 = findFieldBytes(fields, 1);
  const inner = f1 ? decodeFields(f1) : [];
  const f2 = findFieldBytes(fields, 2);
  const statusFields = f2 ? decodeFields(f2) : [];
  return {
    command: CMD.HEARTBEAT_RESP,
    timestamp: findFieldValue(inner, 1),
    token: findFieldBytes(inner, 2) ? findFieldBytes(inner, 2).toString('utf8') : '',
    nonce: findFieldBytes(inner, 3) ? findFieldBytes(inner, 3).toString('utf8') : '',
    ok: findFieldBytes(statusFields, 2) ? findFieldBytes(statusFields, 2).toString('utf8') : '',
    intervalMs: findFieldValue(fields, 3)
  };
}

function decodeBase64Json(bytes) {
  if (!bytes) return null;
  try {
    return JSON.parse(Buffer.from(bytes.toString('utf8'), 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

function parseJoinFrame(buf) {
  if (frameCommand(buf) !== CMD.JOIN_REQ) return null;
  const top = decodeFields(buf.slice(5));
  const body = findFieldBytes(top, 3);
  if (!body) return null;
  const fields = decodeFields(body);
  const f1 = findFieldBytes(fields, 1);
  const inner = f1 ? decodeFields(f1) : [];
  const fingerprintBase64 = findFieldBytes(fields, 5);
  const launchBytes = findFieldBytes(fields, 8);
  let launchParams = null;
  if (launchBytes) {
    try {
      launchParams = JSON.parse(launchBytes.toString('utf8'));
    } catch {
      launchParams = null;
    }
  }
  return {
    command: CMD.JOIN_REQ,
    token: findFieldBytes(inner, 2) ? findFieldBytes(inner, 2).toString('utf8') : '',
    nonce: findFieldBytes(inner, 3) ? findFieldBytes(inner, 3).toString('utf8') : '',
    gid: findFieldValue(fields, 2),
    flags: {
      f3: findFieldValue(fields, 3),
      f4: findFieldValue(fields, 4),
      f10: findFieldValue(fields, 10),
      f11: findFieldValue(fields, 11),
      f13: findFieldValue(fields, 13)
    },
    fingerprint: decodeBase64Json(fingerprintBase64),
    fingerprintBase64: fingerprintBase64 ? fingerprintBase64.toString('utf8') : '',
    userAgent: findFieldBytes(fields, 7) ? findFieldBytes(fields, 7).toString('utf8') : '',
    launchParams
  };
}

function parseSessionPush(buf) {
  if (frameCommand(buf) !== CMD.SESSION_PUSH) return null;
  const top = decodeFields(buf.slice(5));
  const body = findFieldBytes(top, 3);
  if (!body) return null;
  const fields = decodeFields(body);
  const f1 = findFieldBytes(fields, 1);
  const inner = f1 ? decodeFields(f1) : [];
  const f6 = findFieldBytes(fields, 6);
  const info = f6 ? decodeFields(f6) : [];
  return {
    command: CMD.SESSION_PUSH,
    timestamp: findFieldValue(inner, 1),
    token: findFieldBytes(inner, 2) ? findFieldBytes(inner, 2).toString('utf8') : '',
    sessionTag: findFieldBytes(inner, 3) ? findFieldBytes(inner, 3).toString('utf8') : '',
    gid: findFieldValue(fields, 2),
    flag: findFieldValue(fields, 3),
    forwardIp: findFieldBytes(info, 1) ? findFieldBytes(info, 1).toString('utf8') : '',
    forwardPort: findFieldValue(info, 2),
    controlInfoUrl: findFieldBytes(info, 5) ? findFieldBytes(info, 5).toString('utf8') : '',
    signalingHost: findFieldBytes(info, 9) ? findFieldBytes(info, 9).toString('utf8') : '',
    aSessionId: findFieldBytes(info, 10) ? findFieldBytes(info, 10).toString('utf8') : '',
    vSessionId: findFieldBytes(info, 11) ? findFieldBytes(info, 11).toString('utf8') : '',
    cSessionId: findFieldBytes(info, 12) ? findFieldBytes(info, 12).toString('utf8') : '',
    cgSession: findFieldBytes(info, 16) ? findFieldBytes(info, 16).toString('utf8') : ''
  };
}

/**
 * 命令 37 续期帧（实测结构）：
 *   field 2 fixed32 = 6
 *   field 3 {
 *     field 1 { field 3 = nonce }
 *     field 2 = 1
 *   }
 */
function buildRenew(nonce = randomNonce(), protocolVersion = 6) {
  const inner = encodeBytesField(3, Buffer.from(nonce, 'utf8'));
  const f1 = encodeBytesField(1, inner);
  const f2 = encodeVarintField(2, 1);
  const f3 = encodeBytesField(3, Buffer.concat([f1, f2]));
  const payload = Buffer.concat([encodeFixed32Field(2, protocolVersion), f3]);
  return buildFrame(CMD.RENEW_REQ, payload);
}

function parseRenewResponse(buf) {
  if (frameCommand(buf) !== CMD.RENEW_RESP) return null;
  const top = decodeFields(buf.slice(5));
  const body = findFieldBytes(top, 3);
  if (!body) return null;
  const fields = decodeFields(body);
  const f1 = findFieldBytes(fields, 1);
  const inner = f1 ? decodeFields(f1) : [];
  const f2 = findFieldBytes(fields, 2);
  const statusFields = f2 ? decodeFields(f2) : [];
  return {
    command: CMD.RENEW_RESP,
    timestamp: findFieldValue(inner, 1),
    nonce: findFieldBytes(inner, 3) ? findFieldBytes(inner, 3).toString('utf8') : '',
    ok: findFieldBytes(statusFields, 2) ? findFieldBytes(statusFields, 2).toString('utf8') : '',
    ttlHintMs: findFieldValue(statusFields, 3)
  };
}

function parseFrame(buf) {
  const command = frameCommand(buf);
  if (command < 0) return null;
  return {
    command,
    payload: buf.slice(5),
    fields: decodeFields(buf.slice(5))
  };
}

function tokenInfo(token) {
  if (typeof token !== 'string') return { userId: '', flowId: '' };
  const match = token.match(/^2-(\d+)-(.+)$/);
  if (!match) return { userId: '', flowId: '' };
  return { userId: match[1], flowId: match[2] };
}

function redactToken(token) {
  if (typeof token !== 'string' || !token) return '';
  const info = tokenInfo(token);
  if (info.flowId) return `2-${info.userId}-***${info.flowId.slice(-4)}`;
  return `***${token.slice(-4)}`;
}

module.exports = {
  encodeVarint,
  decodeVarint,
  encodeVarintField,
  encodeBytesField,
  encodeFixed32Field,
  decodeFields,
  findField,
  findFieldValue,
  findFieldBytes,
  buildFrame,
  frameCommand,
  randomNonce,
  buildHeartbeat,
  parseHeartbeatResponse,
  buildRenew,
  parseRenewResponse,
  parseJoinFrame,
  parseSessionPush,
  parseFrame,
  tokenInfo,
  redactToken
};
