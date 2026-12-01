'use strict';

/**
 * 咪咕原生控制通道（保活用）。
 *
 * 背景（2026-10-31/11-01 实测）：
 *   - union-access 长链的心跳 + command 37 续期正常，并不等于会话保留；
 *     平台在"没有真实输入"的情况下约 1.5~2.3 小时就会下发 `code=4000 flow inactive timeout`。
 *   - 只要客户端持续产生**真实输入事件**（鼠标/键盘），平台就不会回收。
 *     UU 远程/真人操作、以及 viewer 里每 5 分钟模拟一次操作都能续命，纯心跳不行。
 *   - 本模块在不打开浏览器（viewer）的前提下自己起一条游戏侧控制通道：
 *     /launch -> 信令 join(H264) -> `control` DataChannel -> 每秒 QoS 帧 + 每 60 秒一对真实按键帧。
 *     资源占用约 30MB 内存，实测可让会话稳定存活 5 小时以上。
 *
 * 关键点（踩过的坑）：
 *   1. offer 里必须带 H264（profile-level-id=42e01f / packetization-mode=1）。
 *      只给 VP8 时服务端能应答但 `createAnswer` 失败，表现为"join 无响应"。
 *   2. /launch 的 `forwardIp` 必须是**本机当前的公网出口 IP**。填了旧值会拿到错误的
 *      服务端候选，ICE 永远停在 checking（表现为"能 join、拿得到 answer，但打不通"）。
 *   3. 端口由会话推送里的 forwardPort 段推出：launch = seg*100+4，信令 = seg*100+15。
 *   4. 同一 flow 只允许一个 peer：viewer 打开时必须让出通道，否则两边互相顶掉。
 */

const https = require('https');
const { WebSocket } = require('ws');

// 实测：当前机房只认这几个 STUN（stun.qq.com / stun.miwifi.com 在这里不通）。
const DEFAULT_STUN = [
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun3.l.google.com:19302' },
  { urls: 'stun:stun4.l.google.com:19302' }
];

const LAUNCH_PORT_OFFSET = 4;
const SIGNALING_PORT_OFFSET = 15;
const SDK_VERSION = '3.56.27';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 Edg/156.0.0.0';
const ORIGIN = 'https://www.migufun.com';

/** 每秒一帧的 LsQualityStat（抓包原样，服务端只做统计，不含敏感信息）。 */
const QOS_FRAME = Buffer.from(
  '10021e001a0000000000003501000400000000000000000000000000000000000000',
  'hex'
);

/** 建链后需要补发的握手帧（抓包原样）。 */
const HANDSHAKE_FRAMES = [
  '0503040000000000',
  '0703040000000000',
  '01060c00000000040002bc92000f62a1',
  '04030e000600000000000011000100000000'
].map((hex) => Buffer.from(hex, 'hex'));

const VK_SHIFT = 0xa0;
const KEY_ACTION_DOWN = 3;
const KEY_ACTION_UP = 4;

/**
 * 由会话推送里的 forwardPort 段推出 launch / 信令端口。
 * 推送里给的是"端口段"（如 238），实际端口是 23800 起。
 */
function derivePorts(forwardPort) {
  const raw = Number(forwardPort) || 0;
  if (raw <= 0) return null;
  const base = raw < 1000 ? raw * 100 : raw;
  return {
    base,
    launch: base + LAUNCH_PORT_OFFSET,
    signaling: base + SIGNALING_PORT_OFFSET
  };
}

/**
 * 构造一条 KeyClick 输入帧（结构由抓包逐字节验证）：
 *   [06 02] 类型 InputData / [len u16] / [innerLen u32] / 00 00 00 / 0a(KeyClick)
 *   <action 3=按下 4=抬起> / 00 00 / <seq u16 LE> / <虚拟键码> / 00 * 7
 *   <seq2 u8> / 00 / 02 bc 92 / <时间戳 u32 BE 毫秒>
 */
function buildKeyFrame({ action, keyCode, seq, seq2, timestampMs }) {
  const buf = Buffer.alloc(34);
  buf[0] = 0x06;
  buf[1] = 0x02;
  buf[2] = 0x1e;
  buf[3] = 0x00;
  buf[4] = 0x1a;
  buf[11] = 0x0a;
  buf[12] = action;
  buf.writeUInt16LE(seq & 0xffff, 15);
  buf[17] = keyCode & 0xff;
  buf[25] = seq2 & 0xff;
  buf[27] = 0x02;
  buf[28] = 0xbc;
  buf[29] = 0x92;
  buf.writeUInt32BE(timestampMs >>> 0, 30);
  return buf;
}

/**
 * 构造 /launch 请求体。
 * 字段取自实测抓包；aSessionId/vSessionId/cSessionId 必须传当前会话推送里的值，
 * 传空服务端也会回空，导致 uid 无效。
 */
function buildLaunchBody(input) {
  const {
    userId, flowId, gid, devId, forwardIp,
    aSessionId, vSessionId, cSessionId, desiredWidth = 1280, desiredHeight = 720, maxFps = 30
  } = input;
  // forwardPort 是"客户端自己的回连端口"，我们并不监听固定端口，必须填 0。
  // 填成服务端端口段（如 23800）会让服务端把候选指向一个没人监听的端口，ICE 直接卡死。
  const forwardPort = 0;
  return {
    imeType: 0,
    keyboardType: 0,
    aspectRatioMode: -1,
    setOptions: '{"debugControlInput":0}',
    flowId,
    gId: gid,
    gid,
    startFlag: 0,
    userId,
    connectionType: 'webrtcVideo',
    forceAudioDataChannel: 0,
    lpMultichannel: 0,
    videoDataType: 'mp4.h264',
    supportVideoCodecProfiles: [1],
    avgBitrateratio: 100,
    restartGame: 0,
    deviceWidth: 0,
    deviceHeight: 0,
    desiredWidth,
    desiredHeight,
    maxFps,
    packetSize: 768,
    clientType: 'web-pc',
    fecRepairPercent: 5,
    clientSupportHevc: 0,
    withHWCursor: false,
    requestUseServerCursorData: true,
    idrPeriod: 60,
    videoLevel: 3,
    vibration: true,
    clientId: devId,
    forwardIp,
    forwardIpV6: '',
    forwardPort,
    forwardPortV6: forwardPort,
    sdkVersion: SDK_VERSION,
    joinMethod: 0,
    targetUuid: 0,
    aSessionId,
    vSessionId,
    cSessionId,
    gamescreen: 'landscape',
    deviceId: devId,
    supportWebtransport: 0,
    clientNetworkType: 40,
    gamePlayType: 0,
    hostMethod: 0,
    customerType: 0,
    supportHashCursorIco: 1,
    supportCodecs: [0],
    decoderHeightLimited: 1440,
    userAgent: USER_AGENT,
    recvDownloadDirChange: 1
  };
}

/** 从 union-access 的 wsUrl 里取出 userId / flowId / dev_id（都不含凭据本身）。 */
function parseAccessUrl(wsUrl) {
  const text = String(wsUrl || '');
  const token = /token=2-(\d+)-([A-Za-z0-9_]+)/.exec(text);
  const dev = /dev_id=([A-Za-z0-9]+)/.exec(text);
  return {
    userId: token ? token[1] : '',
    flowId: token ? token[2] : '',
    devId: dev ? dev[1] : ''
  };
}

function loadWerift() {
  try {
    // 依赖较重，按需加载，缺失时不影响其它平台。
    return require('werift');
  } catch { return null; }
}

class MiguNativeControl {
  constructor(options = {}) {
    this.accountId = options.accountId || '';
    this.appendLog = options.appendLog || (() => {});
    this.iceServers = Array.isArray(options.iceServers) && options.iceServers.length
      ? options.iceServers
      : DEFAULT_STUN;
    this.inputIntervalMs = Math.max(30 * 1000, Number(options.inputIntervalMs) || 60 * 1000);
    this.qosIntervalMs = 1000;
    this.retryDelayBaseMs = Math.max(10 * 1000, Number(options.retryDelayMs) || 30 * 1000);
    // 连续失败必须退避：/launch 打得太密会被服务端限流（表现为 launch 超时 / read ECONNRESET）。
    this.retryDelayMaxMs = Math.max(this.retryDelayBaseMs, Number(options.retryDelayMaxMs) || 8 * 60 * 1000);
    this.retryDelayMs = this.retryDelayBaseMs;
    this.launchTimeoutMs = Math.max(5000, Number(options.launchTimeoutMs) || 20000);
    this.openTimeoutMs = Math.max(30000, Number(options.openTimeoutMs) || 120000);
    // 连续失败计数与回调：冷会话里 /launch 会成功但 ICE 永远连不上，
    // 上层需要据此决定是否用一次查看器把游戏"烧热"。
    this.failures = 0;
    this.onFailure = typeof options.onFailure === 'function' ? options.onFailure : null;

    this.session = null;      // { signalingHost, forwardPort, aSessionId, vSessionId, cSessionId, gid }
    this.access = null;       // { userId, flowId, devId }

    this.pc = null;
    this.ws = null;
    this.dc = null;
    this.qosTimer = null;
    this.inputTimer = null;
    this.retryTimer = null;
    this.starting = false;
    this.running = false;
    this.wantRunning = false;

    this.seq = 256;
    this.seq2 = 2;
    this.ts = 3_400_000;

    this.metrics = {
      running: false,
      state: 'idle',
      dcOpen: false,
      sent: 0,
      recv: 0,
      inputs: 0,
      launches: 0,
      lastError: '',
      lastOpenAt: 0
    };
  }

  /**
   * 用会话推送 + union-access 地址刷新参数。
   * 参数不全（缺主机/端口/会话 id）时不启动，避免拿旧值去打请求。
   */
  configure(wsUrl, sessionInfo) {
    const access = parseAccessUrl(wsUrl);
    const info = sessionInfo || {};
    const ports = derivePorts(info.forwardPort);
    const complete = !!(access.userId && access.flowId && access.devId
      && info.signalingHost && ports && info.aSessionId && info.vSessionId && info.cSessionId);
    if (!complete) return false;
    this.access = access;
    this.session = {
      signalingHost: info.signalingHost,
      forwardPort: Number(info.forwardPort),
      launchPort: ports.launch,
      signalingPort: ports.signaling,
      aSessionId: info.aSessionId,
      vSessionId: info.vSessionId,
      cSessionId: info.cSessionId,
      gid: info.gid || 0
    };
    return true;
  }

  getStatus() {
    return { ...this.metrics, running: this.running, wantRunning: this.wantRunning };
  }

  async start() {
    this.wantRunning = true;
    if (this.running || this.starting) return;
    if (!this.session || !this.access) {
      this.metrics.state = 'no-session';
      return;
    }
    const werift = loadWerift();
    if (!werift) {
      this.metrics.state = 'no-werift';
      this.metrics.lastError = '缺少 werift 依赖，原生控制通道不可用';
      this.appendLog('MIGU', `[${this.accountId}] 原生控制通道不可用：缺少 werift 依赖`, 'warning', this.accountId, 'migu');
      return;
    }
    this.starting = true;
    try {
      await this._cycle(werift);
    } catch (error) {
      this.metrics.lastError = error.message;
      this._scheduleRetry('启动失败：' + error.message);
    } finally {
      this.starting = false;
    }
  }

  stop(reason = '') {
    this.wantRunning = false;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this._cleanup();
    if (reason) this.metrics.state = reason;
    else this.metrics.state = 'stopped';
  }

  _scheduleRetry(reason) {
    if (!this.wantRunning || this.retryTimer) return;
    this.metrics.state = 'retry-wait';
    this.metrics.lastError = reason;
    // 失败必须可见：静默重试会让"通道没起来"变成一个查不出的黑盒。
    this.appendLog(
      'MIGU',
      `[${this.accountId}] 原生控制通道中断/失败：${reason}，${Math.round(this.retryDelayMs / 1000)} 秒后重试`,
      'warning',
      this.accountId,
      'migu'
    );
    this.failures += 1;
    if (this.onFailure) {
      try { this.onFailure(this.failures, reason); } catch { /* ignore */ }
    }
    this._cleanup();
    const delay = this.retryDelayMs;
    this.retryDelayMs = Math.min(this.retryDelayMaxMs, Math.round(delay * 1.8));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.wantRunning) return;
      this.start().catch(() => {});
    }, delay);
  }

  _cleanup() {
    if (this.openTimer) { clearTimeout(this.openTimer); this.openTimer = null; }
    if (this.qosTimer) { clearInterval(this.qosTimer); this.qosTimer = null; }
    if (this.inputTimer) { clearInterval(this.inputTimer); this.inputTimer = null; }
    try { if (this.dc) this.dc.close(); } catch { /* ignore */ }
    try { if (this.pc) this.pc.close(); } catch { /* ignore */ }
    try { if (this.ws) this.ws.close(); } catch { /* ignore */ }
    this.dc = null;
    this.pc = null;
    this.ws = null;
    this.running = false;
    this.metrics.running = false;
    this.metrics.dcOpen = false;
  }

  /** 用一次性的 RTCPeerConnection + STUN 拿到本机公网出口 IP（launch 的 forwardIp 必须是它）。 */
  _launch(body) {
    return new Promise((resolve, reject) => {
      const payload = JSON.stringify(body);
      const req = https.request({
        host: this.session.signalingHost,
        port: this.session.launchPort,
        path: '/launch',
        method: 'POST',
        rejectUnauthorized: false,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Origin: ORIGIN,
          Referer: ORIGIN + '/'
        },
        timeout: this.launchTimeoutMs
      }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            if (json.retCode !== 0) return reject(new Error(`retCode=${json.retCode} ${json.codeDesc || ''}`));
            resolve(json);
          } catch (error) {
            reject(new Error('launch 响应无法解析'));
          }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('launch 超时')));
      req.write(payload);
      req.end();
    });
  }

  _nextKeyFrame(action) {
    this.seq = (this.seq + 1) & 0xffff;
    this.seq2 = (this.seq2 + 1) & 0xff;
    this.ts += 70;
    return buildKeyFrame({ action, keyCode: VK_SHIFT, seq: this.seq, seq2: this.seq2, timestampMs: this.ts });
  }

  async _cycle(werift) {
    this.metrics.state = 'launching';
    // forwardIp 必须留空，由服务端按信令连接的真实源地址回填。
    // 实测三种取值：沿用旧集群 IP -> ICE 永远 checking；填本期探测到的公网 IP -> 同样打不通；
    // 留空 -> 服务端返回 srflx + host 两个候选，ICE 秒通。所以这里不探测、不填值。
    const forwardIp = '';

    const body = buildLaunchBody({
      ...this.access,
      gid: this.session.gid,
      forwardIp,
      launchPort: this.session.launchPort,
      aSessionId: this.session.aSessionId,
      vSessionId: this.session.vSessionId,
      cSessionId: this.session.cSessionId
    });
    const launched = await this._launch(body);
    this.metrics.launches += 1;

    const uid = [this.access.userId, launched.aSessionId, launched.vSessionId, launched.cSessionId].join('_');
    this.metrics.state = 'joining';
    this.appendLog(
      'MIGU',
      `[${this.accountId}] 原生控制通道：launch 成功（forwardIp=${forwardIp || '空'} 服务端=${launched.remoteAddr || '-'}）`,
      'info',
      this.accountId,
      'migu'
    );

    const FB = [
      { type: 'goog-remb' }, { type: 'transport-cc' }, { type: 'ccm', parameter: 'fir' },
      { type: 'nack' }, { type: 'nack', parameter: 'pli' }
    ];
    this.pc = new werift.RTCPeerConnection({
      iceServers: this.iceServers,
      codecs: {
        // 只给 VP8 时服务端 createAnswer 会失败，必须带 H264。
        video: [
          new werift.RTCRtpCodecParameters({
            mimeType: 'video/H264', clockRate: 90000, payloadType: 102,
            parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
            rtcpFeedback: FB
          }),
          new werift.RTCRtpCodecParameters({
            mimeType: 'video/H264', clockRate: 90000, payloadType: 108,
            parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
            rtcpFeedback: FB
          })
        ],
        audio: [
          new werift.RTCRtpCodecParameters({
            mimeType: 'audio/opus', clockRate: 48000, channels: 2, payloadType: 111,
            parameters: 'minptime=10;useinbandfec=1', rtcpFeedback: [{ type: 'transport-cc' }]
          })
        ]
      }
    });
    this.pc.addTransceiver('video', { direction: 'recvonly' });
    this.pc.addTransceiver('audio', { direction: 'recvonly' });
    this.dc = this.pc.createDataChannel('control', { ordered: true });

    this.dc.stateChanged.subscribe((state) => {
      if (state === 'open') {
        if (this.openTimer) { clearTimeout(this.openTimer); this.openTimer = null; }
        this.running = true;
        this.metrics.running = true;
        this.metrics.dcOpen = true;
        this.metrics.state = 'open';
        this.metrics.lastOpenAt = Date.now();
        this.retryDelayMs = this.retryDelayBaseMs;
        this.failures = 0;
        this.appendLog('MIGU', `[${this.accountId}] 原生控制通道已建立，开始每 ${Math.round(this.inputIntervalMs / 1000)} 秒注入真实按键`, 'info', this.accountId, 'migu');
        HANDSHAKE_FRAMES.forEach((frame, index) => {
          setTimeout(() => { this._safeSend(frame); }, 250 * (index + 1));
        });
        this._startTimers();
      }
      if (state === 'closed') {
        this.metrics.dcOpen = false;
        if (this.wantRunning) this._scheduleRetry('DataChannel 已关闭');
      }
    });
    this.dc.onMessage.subscribe((data) => {
      this.metrics.recv += 1;
      void data;
    });

    this.ws = new WebSocket(`wss://${this.session.signalingHost}:${this.session.signalingPort}/`, {
      headers: { Origin: ORIGIN, 'User-Agent': USER_AGENT }
    });
    this.pc.onIceCandidate.subscribe((candidate) => {
      if (!candidate || !this.ws || this.ws.readyState !== 1) return;
      try {
        const payload = {
          candidate: {
            candidate: candidate.candidate,
            sdpMid: candidate.sdpMid,
            sdpMLineIndex: candidate.sdpMLineIndex
          },
          peer: null,
          uid
        };
        if (candidate.usernameFragment) payload.candidate.usernameFragment = candidate.usernameFragment;
        this.ws.send(JSON.stringify(payload));
      } catch { /* ignore */ }
    });

    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (error) => {
        if (settled) return;
        settled = true;
        if (error) reject(error); else resolve();
      };
      this.ws.on('open', async () => {
        try {
          const offer = await this.pc.createOffer();
          await this.pc.setLocalDescription(offer);
          const sdp = (this.pc.localDescription && this.pc.localDescription.sdp) || offer.sdp;
          this.ws.send(JSON.stringify({ uid, join: { offer: { sdp } } }));
          done();
        } catch (error) {
          done(error);
        }
      });
      this.ws.on('message', async (data) => {
        let msg;
        try { msg = JSON.parse(data.toString()); } catch { return; }
        if (msg.answer && msg.answer.sdp) {
          try { await this.pc.setRemoteDescription({ type: 'answer', sdp: msg.answer.sdp }); } catch { /* ignore */ }
        } else if (msg.candidate && msg.candidate.candidate) {
          try {
            await this.pc.addIceCandidate({
              candidate: msg.candidate.candidate,
              sdpMid: msg.candidate.sdpMid,
              sdpMLineIndex: msg.candidate.sdpMLineIndex
            });
          } catch { /* ignore */ }
        } else if (msg.error) {
          this.metrics.lastError = JSON.stringify(msg.error).slice(0, 160);
        }
      });
      this.ws.on('close', () => {
        if (this.wantRunning) this._scheduleRetry('信令连接关闭');
        done(new Error('信令连接关闭'));
      });
      this.ws.on('error', (error) => {
        this.metrics.lastError = 'ws ' + error.message;
        done(error);
      });
      setTimeout(() => done(new Error('信令连接超时')), this.launchTimeoutMs);
    });

    // 看门狗：join 只是"消息发出去了"，DC 打不开时不能静默挂着。
    this._armOpenWatchdog();
  }

  _armOpenWatchdog() {
    if (this.openTimer) clearTimeout(this.openTimer);
    // 冷启动时游戏进程要几十秒才起推流，看门狗太短会被误判成失败并触发限流。
    const timeoutMs = this.openTimeoutMs;
    this.openTimer = setTimeout(() => {
      this.openTimer = null;
      if (this.metrics.dcOpen) return;
      this._scheduleRetry(`DataChannel 未在 ${Math.round(timeoutMs / 1000)} 秒内建立（ICE 未连通或游戏仍在启动）`);
    }, timeoutMs);
    if (this.openTimer.unref) this.openTimer.unref();
  }

  _safeSend(frame) {
    try {
      if (this.dc && this.metrics.dcOpen) {
        this.dc.send(frame);
        this.metrics.sent += 1;
        return true;
      }
    } catch (error) {
      this.metrics.lastError = error.message;
    }
    return false;
  }

  _startTimers() {
    if (this.qosTimer) clearInterval(this.qosTimer);
    if (this.inputTimer) clearInterval(this.inputTimer);
    this.qosTimer = setInterval(() => { this._safeSend(QOS_FRAME); }, this.qosIntervalMs);
    this.inputTimer = setInterval(() => {
      // 一对真实按键：平台据此判定"有人在用"，这是续命的唯一有效手段。
      if (!this._safeSend(this._nextKeyFrame(KEY_ACTION_DOWN))) return;
      setTimeout(() => {
        if (this._safeSend(this._nextKeyFrame(KEY_ACTION_UP))) this.metrics.inputs += 1;
      }, 80);
    }, this.inputIntervalMs);
    if (this.qosTimer.unref) this.qosTimer.unref();
    if (this.inputTimer.unref) this.inputTimer.unref();
  }
}

module.exports = {
  MiguNativeControl,
  buildKeyFrame,
  buildLaunchBody,
  derivePorts,
  parseAccessUrl,
  QOS_FRAME,
  HANDSHAKE_FRAMES,
  DEFAULT_STUN
};
