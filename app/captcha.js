// 注册图形验证码（SVG 自绘，零第三方依赖）
// ─────────────────────────────────────────────────────────────────────────────
// 【2026-11-14】恶意批量注册防护：注册接口强制校验图形验证码。
// 设计要点：
//   ① 字形用 3×5 位图方块渲染（rect 色块 + 旋转/抖动/噪线），SVG 中**不存在任何
//      明文字符节点**，脚本无法用正则从 SVG 里直接提取答案，必须真实识图；
//   ② 一次性使用：校验通过（或错误次数超限 / 过期）即从内存作废，防重放；
//   ③ 5 分钟 TTL，错误 ≤5 次，内存驻留上限 1000 条（超出淘汰最旧），惰性 GC；
//   ④ 字母表剔除易混淆字符（I/L/M/N/O/U/V/W/0/1），不区分大小写比对。

const crypto = require('crypto');

// 3×5 位图字形（'1' = 实心方块）。只收录无歧义字符。
const GLYPHS = {
  'A': ['010', '101', '111', '101', '101'],
  'B': ['110', '101', '110', '101', '110'],
  'C': ['011', '100', '100', '100', '011'],
  'D': ['110', '101', '101', '101', '110'],
  'E': ['111', '100', '111', '100', '111'],
  'F': ['111', '100', '110', '100', '100'],
  'G': ['011', '100', '101', '101', '011'],
  'H': ['101', '101', '111', '101', '101'],
  'J': ['011', '001', '001', '101', '010'],
  'K': ['101', '110', '100', '110', '101'],
  'P': ['110', '101', '110', '100', '100'],
  'Q': ['010', '101', '101', '110', '011'],
  'R': ['110', '101', '110', '101', '101'],
  'S': ['011', '100', '010', '001', '110'],
  'T': ['111', '010', '010', '010', '010'],
  'X': ['101', '101', '010', '101', '101'],
  'Y': ['101', '101', '010', '010', '010'],
  'Z': ['111', '001', '010', '100', '111'],
  '2': ['011', '001', '111', '100', '111'],
  '3': ['111', '001', '011', '001', '111'],
  '4': ['101', '101', '111', '001', '001'],
  '5': ['111', '100', '111', '001', '111'],
  '6': ['011', '100', '111', '101', '111'],
  '7': ['111', '001', '010', '010', '010'],
  '8': ['111', '101', '111', '101', '111'],
  '9': ['111', '101', '111', '001', '110'],
};
const ALPHABET = Object.keys(GLYPHS);

const CODE_LENGTH = 4;          // 验证码位数
const TTL_MS = 5 * 60 * 1000;   // 5 分钟有效期
const MAX_ATTEMPTS = 5;         // 单个验证码最多容错次数
const MAX_STORE = 1000;         // 内存驻留上限（防刷内存）

// captchaId → { code, expiresAt, attempts }
const _store = new Map();

function _randInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function _randPick(arr) {
  return arr[_randInt(0, arr.length - 1)];
}

// 惰性 GC：先清过期；仍超上限则按插入序淘汰最旧（Map 保序）。
function _gc() {
  const now = Date.now();
  for (const [id, entry] of _store) {
    if (now > entry.expiresAt) _store.delete(id);
  }
  while (_store.size >= MAX_STORE) {
    const oldest = _store.keys().next().value;
    _store.delete(oldest);
  }
}

// 生成单个字形的方块色块组（含随机旋转/位置抖动/颜色）。
const GLYPH_COLORS = ['#334155', '#0f766e', '#7c2d12', '#4338ca', '#86198f', '#155e75'];

function _renderGlyph(ch, x, y, cell) {
  const rows = GLYPHS[ch];
  const w = rows[0].length, h = rows.length;
  const color = _randPick(GLYPH_COLORS);
  const rot = _randInt(-24, 24);
  const jitter = () => (Math.random() * 1.2 - 0.6).toFixed(2);
  let out = `<g transform="translate(${x} ${y}) rotate(${rot} ${(w * cell) / 2} ${(h * cell) / 2})" fill="${color}">`;
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      if (rows[r][c] !== '1') continue;
      out += `<rect x="${(c * cell + Number(jitter())).toFixed(2)}" `
           + `y="${(r * cell + Number(jitter())).toFixed(2)}" `
           + `width="${cell - 1.4}" height="${cell - 1.4}" rx="1"/>`;
    }
  }
  out += '</g>';
  return out;
}

function newCaptcha() {
  _gc();
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += _randPick(ALPHABET);

  const captchaId = crypto.randomBytes(16).toString('hex');
  _store.set(captchaId, { code, expiresAt: Date.now() + TTL_MS, attempts: 0 });

  // ── SVG 组装 ────────────────────────────────────────────────────────────
  // 注意：绝不包含 <text>/<title>/注释里的明文答案，防脚本正则提取。
  // 字符间距：字形宽 24px（3×cell），字形之间留 18px 空隙（用户要求拉大间距）。
  const GAP = 18;
  const width = 190, height = 48, cell = 8;
  const glyphW = CODE_LENGTH * 3 * cell;                       // 96
  const startX = (width - (glyphW + (CODE_LENGTH - 1) * GAP)) / 2; // 居中
  let body = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" `
    + `viewBox="0 0 ${width} ${height}" role="img" aria-label="captcha">`;
  body += `<rect width="${width}" height="${height}" fill="#f8fafc"/>`;
  // 噪声线与噪点
  for (let i = 0; i < 4; i++) {
    const x1 = _randInt(0, width), y1 = _randInt(0, height);
    body += `<line x1="${x1}" y1="${y1}" x2="${_randInt(0, width)}" y2="${_randInt(0, height)}" `
          + `stroke="${_randPick(['#cbd5e1', '#94a3b8', '#a5b4fc'])}" stroke-width="${_randPick([1, 1.4])}" opacity="0.8"/>`;
  }
  for (let i = 0; i < 14; i++) {
    body += `<circle cx="${_randInt(2, width - 2)}" cy="${_randInt(2, height - 2)}" r="1.2" `
          + `fill="${_randPick(['#94a3b8', '#c7d2fe', '#fecaca', '#a7f3d0'])}"/>`;
  }
  // 字形（居中排布，纵向随机抖动，字符间留 GAP 空隙）
  for (let i = 0; i < CODE_LENGTH; i++) {
    const gx = startX + i * (3 * cell + GAP);
    const gy = (height - 5 * cell) / 2 + _randInt(-3, 3);
    body += _renderGlyph(code[i], gx.toFixed(1), gy.toFixed(1), cell);
  }
  body += '</svg>';

  return { captchaId, svg: body, ttlSeconds: Math.floor(TTL_MS / 1000) };
}

/**
 * 校验并消费验证码。
 * @returns {{ok: boolean, reason?: string}} reason: missing | not_found | expired | attempts_exceeded | mismatch
 */
function verifyCaptcha(captchaId, input) {
  const id = typeof captchaId === 'string' ? captchaId : '';
  const text = typeof input === 'string' ? input.trim().toUpperCase() : '';
  if (!id || !text) return { ok: false, reason: 'missing' };

  const entry = _store.get(id);
  if (!entry) return { ok: false, reason: 'not_found' };
  if (Date.now() > entry.expiresAt) {
    _store.delete(id);
    return { ok: false, reason: 'expired' };
  }
  if (entry.attempts >= MAX_ATTEMPTS) {
    _store.delete(id);
    return { ok: false, reason: 'attempts_exceeded' };
  }
  if (text !== entry.code) {
    entry.attempts++;
    if (entry.attempts >= MAX_ATTEMPTS) {
      _store.delete(id);
      return { ok: false, reason: 'attempts_exceeded' };
    }
    return { ok: false, reason: 'mismatch' };
  }
  // 一次性消费
  _store.delete(id);
  return { ok: true };
}

// ── 滑动拼图验证码 ─────────────────────────────────────────────────────────
// 背景与拼图块均现场用 SVG 生成，不依赖外部图片；目标横坐标只保存在服务端，
// 前端只能通过拖动对齐，提交时由服务端按容差校验并一次性消费。
const SLIDER_WIDTH = 320;
const SLIDER_HEIGHT = 160;
const SLIDER_PIECE = 46;
const SLIDER_TOLERANCE = 7;

function _sliderPiecePath(x, y, size) {
  const p = size * 0.12;
  const w = size - p * 2;
  const h = size - p * 2;
  return `M ${(x + p).toFixed(2)} ${(y + p).toFixed(2)} `
    + `H ${(x + p + w * 0.62).toFixed(2)} `
    + `C ${(x + p + w * 0.62).toFixed(2)} ${(y + p - h * 0.12).toFixed(2)}, ${(x + p + w * 0.86).toFixed(2)} ${(y + p - h * 0.12).toFixed(2)}, ${(x + p + w * 0.86).toFixed(2)} ${(y + p).toFixed(2)} `
    + `C ${(x + p + w * 0.86).toFixed(2)} ${(y + p + h * 0.16).toFixed(2)}, ${(x + p + w * 0.62).toFixed(2)} ${(y + p + h * 0.16).toFixed(2)}, ${(x + p + w * 0.62).toFixed(2)} ${(y + p + h * 0.30).toFixed(2)} `
    + `H ${(x + p + w).toFixed(2)} V ${(y + p + h).toFixed(2)} H ${(x + p).toFixed(2)} Z`;
}

function _sliderScene(width, height) {
  const palettes = [
    ['#0284c7', '#4f46e5'],
    ['#0891b2', '#2563eb'],
    ['#7c3aed', '#db2777'],
    ['#0d9488', '#3b82f6']
  ];
  const [c1, c2] = _randPick(palettes);
  const gid = `sg${crypto.randomBytes(4).toString('hex')}`;
  let out = `<defs><linearGradient id="${gid}" x1="0" y1="0" x2="1" y2="1">`
    + `<stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/>`
    + `</linearGradient></defs>`;
  out += `<rect width="${width}" height="${height}" fill="url(#${gid})"/>`;
  for (let i = 0; i < 7; i++) {
    out += `<circle cx="${_randInt(10, width - 10)}" cy="${_randInt(8, height - 8)}" `
      + `r="${_randInt(12, 38)}" fill="#ffffff" opacity="${(Math.random() * 0.13 + 0.04).toFixed(2)}"/>`;
  }
  for (let i = 0; i < 4; i++) {
    const y = _randInt(22, height - 22);
    out += `<path d="M -20 ${y} Q ${_randInt(60, 130)} ${_randInt(0, height)} ${_randInt(180, 260)} ${y} T ${width + 20} ${_randInt(20, height - 20)}" `
      + `fill="none" stroke="#ffffff" stroke-width="${_randInt(1, 3)}" opacity="0.16"/>`;
  }
  for (let i = 0; i < 16; i++) {
    out += `<rect x="${_randInt(4, width - 8)}" y="${_randInt(4, height - 8)}" width="2" height="2" fill="#ffffff" opacity="0.35"/>`;
  }
  return out;
}

function newSliderCaptcha() {
  _gc();
  const targetX = _randInt(28, SLIDER_WIDTH - SLIDER_PIECE - 24);
  const targetY = _randInt(24, SLIDER_HEIGHT - SLIDER_PIECE - 20);
  const captchaId = crypto.randomBytes(16).toString('hex');
  const scene = _sliderScene(SLIDER_WIDTH, SLIDER_HEIGHT);
  const holePath = _sliderPiecePath(targetX, targetY, SLIDER_PIECE);
  const backgroundSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${SLIDER_WIDTH}" height="${SLIDER_HEIGHT}" viewBox="0 0 ${SLIDER_WIDTH} ${SLIDER_HEIGHT}">`
    + scene
    + `<path d="${holePath}" fill="rgba(2,6,23,0.42)" stroke="rgba(255,255,255,0.92)" stroke-width="1.6"/>`
    + `</svg>`;
  const localPath = _sliderPiecePath(0, 0, SLIDER_PIECE);
  const pieceSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${SLIDER_PIECE}" height="${SLIDER_PIECE}" viewBox="0 0 ${SLIDER_PIECE} ${SLIDER_PIECE}">`
    + `<defs><clipPath id="pc"><path d="${localPath}"/></clipPath></defs>`
    + `<g clip-path="url(#pc)"><g transform="translate(${-targetX} ${-targetY})">${scene}</g></g>`
    + `<path d="${localPath}" fill="none" stroke="rgba(255,255,255,0.95)" stroke-width="1.5"/>`
    + `</svg>`;
  _store.set(captchaId, {
    type: 'slider',
    targetX,
    tolerance: SLIDER_TOLERANCE,
    expiresAt: Date.now() + TTL_MS,
    attempts: 0
  });
  return {
    captchaId,
    type: 'slider',
    background: `data:image/svg+xml;base64,${Buffer.from(backgroundSvg).toString('base64')}`,
    piece: `data:image/svg+xml;base64,${Buffer.from(pieceSvg).toString('base64')}`,
    width: SLIDER_WIDTH,
    height: SLIDER_HEIGHT,
    pieceSize: SLIDER_PIECE,
    pieceY: targetY,
    ttlSeconds: Math.floor(TTL_MS / 1000)
  };
}

// 只校验并标记 verified，不消费：供拖动结束时即时提示“验证成功”。
function checkSliderCaptcha(captchaId, offset) {
  const id = typeof captchaId === 'string' ? captchaId : '';
  const value = Number(offset);
  if (!id || !Number.isFinite(value)) return { ok: false, reason: 'missing' };
  const entry = _store.get(id);
  if (!entry || entry.type !== 'slider') return { ok: false, reason: 'not_found' };
  if (Date.now() > entry.expiresAt) {
    _store.delete(id);
    return { ok: false, reason: 'expired' };
  }
  if (entry.attempts >= MAX_ATTEMPTS) {
    _store.delete(id);
    return { ok: false, reason: 'attempts_exceeded' };
  }
  if (Math.abs(value - entry.targetX) > entry.tolerance) {
    entry.attempts++;
    if (entry.attempts >= MAX_ATTEMPTS) {
      _store.delete(id);
      return { ok: false, reason: 'attempts_exceeded' };
    }
    return { ok: false, reason: 'mismatch' };
  }
  entry.verified = true;
  return { ok: true };
}

// 注册成功后消费已验证的滑动验证码（保证一个拼图只能注册成功一次）。
function consumeSliderCaptcha(captchaId) {
  const id = typeof captchaId === 'string' ? captchaId : '';
  const entry = _store.get(id);
  if (!entry || entry.type !== 'slider') return false;
  if (Date.now() > entry.expiresAt) {
    _store.delete(id);
    return false;
  }
  if (!entry.verified) return false;
  _store.delete(id);
  return true;
}

// 注册提交时校验并一次性消费。
function verifySliderCaptcha(captchaId, offset) {
  const result = checkSliderCaptcha(captchaId, offset);
  if (result.ok) _store.delete(captchaId);
  return result;
}

// 仅测试用：清空内存态，避免用例间串扰。
function _resetForTests() {
  _store.clear();
}

module.exports = {
  newCaptcha,
  verifyCaptcha,
  newSliderCaptcha,
  checkSliderCaptcha,
  consumeSliderCaptcha,
  verifySliderCaptcha,
  // 测试与运维诊断用
  _store,
  _resetForTests,
  CONFIG: { CODE_LENGTH, TTL_MS, MAX_ATTEMPTS, MAX_STORE, ALPHABET, SLIDER_WIDTH, SLIDER_HEIGHT, SLIDER_PIECE, SLIDER_TOLERANCE }
};
