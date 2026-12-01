// TeleAgent 网页端账号密码登录 → operationToken（JWT）。
//
// 流程（与官方 master-auth 页面一致）：
//   1) GET  /upms/public/auth/getRsaPublicKey       取 RSA 公钥 + keyId
//   2) POST /upms/public/captcha/get|check          滑块验证（本地识别缺口，自动通过）
//   3) POST /upms/public/auth/accountNameLogin      密码用 AES-128-GCM 加密，密钥用 RSA-OAEP(SHA256) 封装
//   4) GET  登录返回的 redirectUri（带一次性 code）  跟随回跳，捕获 Set-Cookie: operationToken
//
// 该 Token 约 29 天有效；客户端会在剩余 7 天或收到 401 时用保存的密码自动重登。
'use strict';

const crypto = require('crypto');
const zlib = require('zlib');

const API = 'https://www.teleai.com.cn/teleai-api';
const CLIENT_ID = 'Z2veLLEHhZfq3hb5hWIwqJuPajIuasYi';
const SUPER_REDIRECT = 'https://agent.teleai.com.cn/superCowork/sapi/cowork/auth?source=4&state=https://agent.teleai.com.cn/teleagent';
const REFERER = 'https://www.teleai.com.cn/master-auth';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/137.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (b) => Buffer.from(b).toString('base64');

function buildAad({ loginName, keyId, timestamp, requestId, clientId = CLIENT_ID }) {
  return `loginName=${loginName}&keyId=${keyId}&timestamp=${timestamp}&requestId=${requestId}&clientId=${clientId}`;
}

/** AES-128-ECB + base64：滑块接口的 pointJson / captchaVerification 都用它。 */
function aesEcbBase64(key, plain) {
  const cipher = crypto.createCipheriv('aes-128-ecb', Buffer.from(key, 'utf8'), null);
  return b64(Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]));
}

class TeleAgentLogin {
  /**
   * @param {object} opts
   * @param {Function} [opts.log] (message, level) => void
   * @param {Function} [opts.fetchImpl] 单测注入
   * @param {number} [opts.timeoutMs]
   */
  constructor(opts = {}) {
    this.log = typeof opts.log === 'function' ? opts.log : () => {};
    this.fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : fetch;
    this.timeoutMs = Math.max(5000, parseInt(opts.timeoutMs, 10) || 20000);
  }

  async _fetch(url, opts = {}) {
    const headers = Object.assign({
      'User-Agent': UA,
      Origin: 'https://www.teleai.com.cn',
      Referer: REFERER
    }, opts.headers || {});
    const init = Object.assign({}, opts, {
      headers,
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    delete init.json;
    return this.fetchImpl(url, init);
  }

  async _json(url, { method = 'POST', body, headers } = {}) {
    const init = { method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}) };
    if (body !== undefined) init.body = JSON.stringify(body);
    const res = await this._fetch(url, init);
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) {
      throw new Error(`${new URL(url).pathname} 响应非 JSON（HTTP ${res.status}）`);
    }
    return { res, json, text };
  }

  async getRsaKey() {
    const { json } = await this._json(`${API}/upms/public/auth/getRsaPublicKey`, { method: 'GET' });
    if (!json || json.code !== '10980001' || !json.data || !json.data.publicKey) {
      throw new Error(`获取 RSA 公钥失败: ${(json && json.message) || '响应异常'}`);
    }
    return { publicKey: json.data.publicKey, keyId: json.data.keyId };
  }

  // ---------- 滑块验证 ----------
  // 服务端下发原图 + 拼图小片；本地在 [0, width-jw] 的整数列上做模板匹配，
  // 只统计小片不透明像素的 RGB 平均绝对差，最小者即缺口偏移。
  async solveCaptcha() {
    for (let attempt = 0; attempt < 6; attempt++) {
      if (attempt > 0) await sleep(2000);
      const { json: got } = await this._json(`${API}/upms/public/captcha/get`, {
        body: { captchaType: 'blockPuzzle' }
      });
      const d = got && got.repData;
      if (!d || !d.originalImageBase64) throw new Error('验证码图获取失败');

      let x;
      let how = '模板匹配';
      try {
        const orig = Buffer.from(d.originalImageBase64, 'base64');
        if (d.jigsawImageBase64) {
          const r = solveOffsetByTemplate(orig, Buffer.from(d.jigsawImageBase64, 'base64'));
          x = r.x;
          this.log(`滑块第 ${attempt + 1} 轮：模板匹配 x=${x}（差异 ${r.score.toFixed(1)}）`, 'info');
        } else {
          x = solveOffsetByWhite(orig);
          how = '白色描边';
        }
      } catch (e) {
        this.log(`滑块图识别失败（第 ${attempt + 1} 次）：${e.message}，换一张`, 'warning');
        continue;
      }

      const pointJson = JSON.stringify({ x, y: 5 });
      const { json: check } = await this._json(`${API}/upms/public/captcha/check`, {
        body: {
          captchaType: 'blockPuzzle',
          pointJson: aesEcbBase64(d.secretKey, pointJson),
          token: d.token
        }
      });
      if (check && check.repCode === '0000') {
        this.log(`滑块已通过（x=${x}，第 ${attempt + 1} 次，${how}）`, 'success');
        return {
          captchaVerification: aesEcbBase64(d.secretKey, `${d.token}---${pointJson}`)
        };
      }
      this.log(`滑块校验未通过（x=${x}），换图重试（第 ${attempt + 1} 次）`, 'warning');
    }
    throw new Error('滑块连续 6 次未通过');
  }

  // ---------- 账号密码登录 ----------
  async loginByPassword(account, password) {
    if (!account || !password) throw new Error('账号或密码为空');
    const loginName = String(account).trim().toLowerCase();

    const { publicKey, keyId } = await this.getRsaKey();
    const captchaCheckResult = await this.solveCaptcha();

    const aesKey = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const timestamp = Date.now();
    const requestId = crypto.randomUUID();
    const aad = buildAad({ loginName, keyId, timestamp, requestId });

    const gcm = crypto.createCipheriv('aes-128-gcm', aesKey, iv);
    gcm.setAAD(Buffer.from(aad, 'utf8'));
    const ciphertext = Buffer.concat([gcm.update(password, 'utf8'), gcm.final()]);
    const tag = gcm.getAuthTag();

    const pub = crypto.createPublicKey({
      key: Buffer.from(publicKey, 'base64'),
      format: 'der',
      type: 'spki'
    });
    const encryptedKeyIv = crypto.publicEncrypt(
      { key: pub, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      Buffer.concat([aesKey, iv])
    );

    const body = {
      loginName,
      keyId,
      timestamp,
      requestId,
      redirectUri: SUPER_REDIRECT,
      clientId: CLIENT_ID,
      encryptedKeyIv: b64(encryptedKeyIv),
      ciphertext: b64(ciphertext),
      tag: b64(tag),
      invitationCode: '',
      captchaCheckResult,
      publicKey
    };

    const res = await this._fetch(`${API}/upms/public/auth/accountNameLogin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const text = await res.text();
    let login = null;
    try { login = text ? JSON.parse(text) : null; } catch (e) { /* 下面统一报错 */ }
    if (!login || login.code !== '10980001') {
      const message = (login && login.message) || `登录失败（HTTP ${res.status}）`;
      throw new Error(login && login.code ? `${message}（code=${login.code}）` : message);
    }
    this.log('密码校验通过', 'info');

    const redirect = (login.data && login.data.redirectUri) || SUPER_REDIRECT;
    if (!/agent\.teleai\.com\.cn/.test(redirect)) {
      throw new Error('登录回跳地址不是 agent 域，superCowork 通道可能已变更');
    }

    const jar = collectCookies(res.headers);
    const operationToken = await this.followChain(redirect, jar);
    return {
      operationToken,
      expiresAt: (login.data && login.data.expiresAt) || 0,
      refreshToken: (login.data && login.data.refreshToken) || ''
    };
  }

  /** 跟随回跳链换 operationToken：累积 cookie，兼容 3xx / JS / meta refresh / 响应体 token。 */
  async followChain(startUrl, initialJar) {
    const jar = Object.assign({}, initialJar || {});
    const seen = new Set();
    let current = startUrl;

    for (let hop = 0; hop < 15 && current; hop++) {
      if (seen.has(current)) {
        this.log('回跳成环，停止', 'warning');
        break;
      }
      seen.add(current);

      let res;
      try {
        res = await this._fetch(current, {
          method: 'GET',
          headers: {
            Accept: 'text/html,application/json,*/*',
            Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ')
          },
          redirect: 'manual'
        });
      } catch (e) {
        throw new Error(`回跳链请求失败（${new URL(current).host}）: ${e.message}`);
      }

      const cookieNames = collectCookies(res.headers);
      Object.assign(jar, cookieNames);
      this.log(`回跳 ${hop + 1}: HTTP ${res.status} | cookie: ${Object.keys(cookieNames).join(',') || '-'}`, 'info');

      if (jar.operationToken) {
        this.log(`已换取 operationToken（第 ${hop + 1} 跳）`, 'success');
        return jar.operationToken;
      }

      const body = await res.text().catch(() => '');
      const bodyToken = body.match(/operationToken["'\s:=]+([A-Za-z0-9._~-]{20,})/);
      if (bodyToken) {
        this.log('从回跳响应体提取到 operationToken', 'success');
        return bodyToken[1];
      }

      const location = res.headers.get('location') || '';
      if (res.status >= 300 && res.status < 400 && location) {
        current = new URL(location, current).toString();
        continue;
      }

      const scripted = body.match(/window\.location(?:\.href)?\s*=\s*['"]([^'"]+)['"]/)
        || body.match(/location\.(?:href\s*=\s*|replace\(\s*)['"]([^'"]+)['"]/)
        || body.match(/<meta[^>]+http-equiv=["']?refresh["']?[^>]*url=([^"'>\s]+)/i);
      if (scripted) {
        current = new URL(scripted[1], current).toString();
        continue;
      }

      this.log(`第 ${hop + 1} 跳无 Location 也无跳转脚本（HTTP ${res.status}），停止`, 'warning');
      break;
    }
    throw new Error(`回跳链未拿到 operationToken（走了 ${seen.size} 跳）`);
  }
}

/** 从 Set-Cookie 列表收集 cookie；跳过空值与 1970 删除指令。 */
function collectCookies(headers) {
  const jar = {};
  const list = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  for (const raw of list) {
    const nv = String(raw).split(';')[0];
    const i = nv.indexOf('=');
    if (i <= 0) continue;
    const name = nv.slice(0, i).trim();
    const value = nv.slice(i + 1).trim();
    if (!value) continue;
    if (/expires=thu,\s*01 jan 1970/i.test(raw)) continue;
    jar[name] = value;
  }
  return jar;
}

// ---------- PNG 解码 + 缺口识别 ----------
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG');
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];

  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + len;
  }

  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) throw new Error('不支持的 PNG 格式');
  if (interlace !== 0) throw new Error('不支持隔行 PNG');

  const ch = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * ch;
  const out = Buffer.alloc(height * stride);
  let pos = 0;

  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const line = raw.subarray(pos, pos + stride);
    pos += stride;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : Buffer.alloc(stride);

    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0;
      const b = prev[x];
      const c = x >= ch ? prev[x - ch] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
      }
      cur[x] = v & 0xff;
    }
  }
  return { width, height, ch, data: out };
}

function solveOffsetByTemplate(origPng, jigsawPng) {
  const orig = decodePng(origPng);
  const piece = decodePng(jigsawPng);
  const { width: jw, height: jh, ch: jch, data: jdata } = piece;
  if (!jw || !jh) throw new Error('拼图尺寸为 0');
  if (jw >= orig.width || jh > orig.height) throw new Error(`拼图尺寸异常 ${jw}x${jh}`);

  const mask = [];
  if (jch === 4) {
    for (let y = 0; y < jh; y++) {
      for (let x = 0; x < jw; x++) {
        if (jdata[(y * jw + x) * 4 + 3] > 200) mask.push(y * jw + x);
      }
    }
  } else {
    for (let i = 0; i < jw * jh; i++) mask.push(i);
  }
  if (mask.length < 80) throw new Error(`拼图小片不透明区域过小（${mask.length}px）`);

  let bestScore = Infinity;
  let bestX = 0;
  const maxX = orig.width - jw;
  for (let ox = 0; ox <= maxX; ox++) {
    let sum = 0;
    for (const mi of mask) {
      const y = (mi / jw) | 0;
      const x = mi - y * jw;
      const oi = (y * orig.width + ox + x) * orig.ch;
      const ji = mi * jch;
      sum += Math.abs(orig.data[oi] - jdata[ji])
        + Math.abs(orig.data[oi + 1] - jdata[ji + 1])
        + Math.abs(orig.data[oi + 2] - jdata[ji + 2]);
    }
    const score = sum / (mask.length * 3);
    if (score < bestScore) {
      bestScore = score;
      bestX = ox;
    }
  }
  if (!Number.isFinite(bestScore)) throw new Error('模板匹配未得到有效结果');
  return { x: bestX, score: bestScore };
}

/** 没有拼图小片时：找原图里白色描边缺口的左上角。 */
function solveOffsetByWhite(origPng) {
  const img = decodePng(origPng);
  const { width, height, ch, data } = img;
  const isWhite = (x, y) => {
    const i = (y * width + x) * ch;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    return Math.min(r, g, b) > 225 && Math.max(r, g, b) - Math.min(r, g, b) < 18;
  };

  const seen = new Uint8Array(width * height);
  let best = null;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (seen[y * width + x] || !isWhite(x, y)) continue;
      const stack = [[x, y]];
      seen[y * width + x] = 1;
      let count = 0;
      let minX = x;
      let minY = y;
      while (stack.length) {
        const [cx, cy] = stack.pop();
        count++;
        if (cx < minX) minX = cx;
        if (cy < minY) minY = cy;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
            if (seen[ny * width + nx] || !isWhite(nx, ny)) continue;
            seen[ny * width + nx] = 1;
            stack.push([nx, ny]);
          }
        }
      }
      if (count > 60 && (!best || count > best.count)) best = { count, x: minX };
    }
  }
  if (!best) throw new Error('滑块图未识别到缺口');
  return Math.max(0, best.x - 2);
}

module.exports = {
  TeleAgentLogin,
  buildAad,
  aesEcbBase64,
  collectCookies,
  decodePng,
  solveOffsetByTemplate,
  solveOffsetByWhite,
  API,
  CLIENT_ID,
  SUPER_REDIRECT
};