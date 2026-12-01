// 天翼云桌面（desk.ctyun.cn:8810）Web 客户端传输层。
//
// TeleAgent 的云电脑底层是一台天翼云桌面：instance/connect 拿到 connectURL 后，
// 用其中的一次性 token 匿名调用 getConnectDataByToken 换取 CLINK 连接信息。
// 该接口的报文是 RSA + AES 双层加封的：
//   1) 本地生成 RSA2048，公钥 SPKI DER(base64) 提交给 negotiationEncKey
//   2) 服务端回 encKey（RSA PKCS#1 v1.5 加密的 32 字节 AES key）与 encData（含 eid）
//   3) 后续请求体 {data: base64(AES-256-CBC(JSON, key, IV=0))}，响应 edata 同 key 解密
'use strict';

const crypto = require('crypto');
const { httpsJson } = require('./http_json');

const DESK_HOST = 'desk.ctyun.cn';
const DESK_PORT = 8810;
const ORIGIN = 'https://pc.ctyun.cn';

const ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function randomDeviceCode() {
  let s = '';
  for (let i = 0; i < 32; i++) s += ALNUM[crypto.randomInt(ALNUM.length)];
  return 'web_' + s;
}

function aesEncrypt(plain, key, iv = Buffer.alloc(16)) {
  const cipher = crypto.createCipheriv('aes-256-cbc', Buffer.from(key, 'utf8'), iv);
  return Buffer.concat([cipher.update(Buffer.from(plain, 'utf8')), cipher.final()]).toString('base64');
}

function aesDecrypt(b64, key, iv = Buffer.alloc(16)) {
  const decipher = crypto.createDecipheriv('aes-256-cbc', Buffer.from(key, 'utf8'), iv);
  return Buffer.concat([decipher.update(Buffer.from(b64, 'base64')), decipher.final()]).toString('utf8');
}

function signMd5({ deviceType, requestId, tenantId = 0, timestamp, userId = 0, version, secretKey = '' }) {
  return crypto.createHash('md5')
    .update(`${deviceType}${requestId}${tenantId}${timestamp}${userId}${version}${secretKey}`, 'utf8')
    .digest('hex')
    .toUpperCase();
}

class CtyunTransport {
  constructor(opts = {}) {
    this.transport = typeof opts.transport === 'function' ? opts.transport : httpsJson;
    this.timeoutMs = Math.max(5000, parseInt(opts.timeoutMs, 10) || 20000);
    this.deviceCode = opts.deviceCode || randomDeviceCode();
    this.deviceType = String(opts.deviceType || '60');
    this.appModel = String(opts.appModel || '2');
    this.version = String(opts.version || '204000200');
    this.softwareCode = opts.softwareCode || 'web_client';
    this.eid = '';
    this.evalue = '';
    this._seq = 0;
    this._lastReq = 0;
  }

  _nextRequestId() {
    let v = Date.now() + this._seq++;
    if (v <= this._lastReq) v = this._lastReq + 1;
    this._lastReq = v;
    return String(v);
  }

  _headers({ requestId, timestamp, encrypt }) {
    const h = {
      'CTG-APPMODEL': this.appModel,
      'CTG-DEVICECODE': this.deviceCode,
      'CTG-DEVICETYPE': this.deviceType,
      'CTG-REQUESTID': requestId,
      'CTG-SOFTWARECODE': this.softwareCode,
      'CTG-TIMESTAMP': String(timestamp),
      'CTG-VERSION': this.version,
      Origin: ORIGIN,
      Referer: ORIGIN + '/'
    };
    if (encrypt && this.eid) {
      h['CTG-REQDATA-ETYPE'] = '2';
      h['CTG-NEGO-EKEYID'] = this.eid;
    }
    return h;
  }

  async _post(pathname, payload, { encrypt = true } = {}) {
    const requestId = this._nextRequestId();
    const timestamp = Date.now();
    const headers = this._headers({ requestId, timestamp, encrypt: encrypt && !!this.evalue });
    headers['Content-Type'] = 'application/json';
    const body = encrypt && this.evalue
      ? JSON.stringify({ data: aesEncrypt(JSON.stringify(payload), this.evalue) })
      : JSON.stringify(payload);

    const r = await this.transport({
      hostname: DESK_HOST,
      port: DESK_PORT,
      path: '/api/' + pathname.replace(/^\/+/, '').replace(/^api\//, ''),
      method: 'POST',
      headers,
      body,
      timeoutMs: this.timeoutMs
    });

    if (r.statusCode === 401) throw new Error('天翼云接口鉴权失败(401)');
    if (r.statusCode !== 200) throw new Error(`天翼云接口 HTTP ${r.statusCode}`);

    let json = r.json;
    if (!json) throw new Error('天翼云接口响应非 JSON');
    const etype = r.headers && (r.headers['ctg-rspdata-etype'] || r.headers['CTG-RSPDATA-ETYPE']);
    if (etype === '2' && this.evalue && typeof json.edata === 'string') {
      json = JSON.parse(aesDecrypt(json.edata, this.evalue));
    }
    return json;
  }

  /** RSA 协商，成功后 this.eid / this.evalue 可用于后续所有请求。 */
  async negotiate() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicExponent: 0x10001
    });
    const certData = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const j = await this._post('/auth/client/negotiationEncKey', {
      etype: '2',
      certType: '2',
      certData
    }, { encrypt: false });

    if (!j || j.code !== 0 || !j.data) throw new Error('negotiationEncKey 失败：' + JSON.stringify(j).slice(0, 160));

    const rawKey = crypto.privateDecrypt(
      { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(j.data.encKey, 'base64')
    );
    const aesKey = rawKey.toString('utf8');
    if (Buffer.byteLength(aesKey) !== 32) throw new Error('协商返回的 AES key 长度异常');

    const info = JSON.parse(aesDecrypt(j.data.encData, aesKey));
    if (!info.eid || !info.evalue) throw new Error('协商响应缺少 eid/evalue');
    this.eid = info.eid;
    this.evalue = info.evalue;
    return { eid: this.eid, evalue: this.evalue };
  }

  /** 用 connectURL 里的一次性 token 换取 CLINK 连接信息（匿名）。 */
  async getConnectDataByToken(connectToken, opts = {}) {
    if (!connectToken) throw new Error('缺少 connectToken');
    const payload = {
      connectToken,
      osType: opts.osType || 'windows',
      deviceType: String(opts.deviceType || this.deviceType)
    };
    if (opts.from !== null) payload.from = opts.from || '_ai_target_';
    const j = await this._post('/desktop/client/getConnectDataByToken', payload);
    if (!j || j.code !== 0 || !j.data) {
      throw new Error('getConnectDataByToken 失败：' + JSON.stringify(j || {}).slice(0, 200));
    }
    const data = j.data;
    if (!data.desktopId || !data.desktopInfo || !data.desktopInfo.clinkLvsOutHost) {
      throw new Error('连接信息不完整（缺少 desktopId/clinkLvsOutHost）');
    }
    return data;
  }
}

module.exports = {
  CtyunTransport,
  randomDeviceCode,
  aesEncrypt,
  aesDecrypt,
  signMd5,
  DESK_HOST,
  DESK_PORT,
  ORIGIN
};