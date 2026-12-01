// TeleAgent 平台驱动的最小 HTTPS JSON 传输层。
// 独立实现而不是直接 fetch：需要精确拿到 statusCode / 响应头（ctg-rspdata-etype），
// 同时允许单测注入 transport，避免测试发真实请求。
'use strict';

const https = require('https');

/**
 * @param {object} opts
 * @param {string} opts.hostname
 * @param {number} [opts.port=443]
 * @param {string} opts.path
 * @param {string} [opts.method='GET']
 * @param {object} [opts.headers]
 * @param {string|Buffer|null} [opts.body]
 * @param {number} [opts.timeoutMs=20000]
 * @returns {Promise<{statusCode:number, headers:object, text:string, json:any}>}
 */
function httpsJson({ hostname, port = 443, path, method = 'GET', headers = {}, body = null, timeoutMs = 20000 }) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
    const finalHeaders = Object.assign({}, headers);
    if (payload) finalHeaders['Content-Length'] = payload.length;

    const req = https.request({ hostname, port, path, method, headers: finalHeaders, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (e) { /* 由调用方判定非 JSON */ }
        resolve({ statusCode: res.statusCode, headers: res.headers || {}, text, json });
      });
    });
    req.on('timeout', () => {
      const err = new Error('请求超时');
      err.code = 'ETIMEDOUT';
      req.destroy(err);
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

module.exports = { httpsJson };