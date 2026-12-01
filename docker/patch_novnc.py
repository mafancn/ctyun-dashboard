#!/usr/bin/env python3
"""为 Debian 版 noVNC 注入 token 转发 shim。

Debian 的 novnc 包（1.3.0）不支持 vnc.html?token=xxx 参数，导致
websockify 的 TokenFile 插件收不到 token。这里在页面 <head> 注入一个
WebSocket 包装器：读取页面 URL 里的 token，并追加到 WebSocket URL。
幂等：已注入则直接跳过。
"""

import os
import sys

NOVNC_HTML = '/usr/share/novnc/vnc.html'
MARK = 'novnc-token-shim'

SHIM = '''<style id="novnc-minimal-shim">
/* 只保留远端画面：隐藏 noVNC 控制栏与状态条 */
#noVNC_control_bar_anchor, #noVNC_control_bar, #noVNC_status { display: none !important; }
</style>
<script id="novnc-token-shim">
(function () {
  try {
    var params = new URLSearchParams(window.location.search);
    var token = params.get('token');
    if (!token) return;
    var NativeWS = window.WebSocket;
    function PatchedWS(url, protocols) {
      var next = url;
      try {
        var abs = new URL(url, window.location.href);
        // 通过 HTTPS 同源路径 /vnc/ 访问时，WebSocket 也必须走 /vnc/websockify
        if (window.location.pathname.indexOf('/vnc/') === 0 && abs.pathname === '/websockify') {
          abs.pathname = '/vnc/websockify';
        }
        if (!abs.searchParams.has('token')) abs.searchParams.set('token', token);
        next = abs.toString();
      } catch (e) {}
      return protocols === undefined ? new NativeWS(next) : new NativeWS(next, protocols);
    }
    PatchedWS.prototype = NativeWS.prototype;
    ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach(function (k) {
      try { PatchedWS[k] = NativeWS[k]; } catch (e) {}
    });
    window.WebSocket = PatchedWS;
  } catch (e) {}
})();
</script>
'''


def main():
    if not os.path.exists(NOVNC_HTML):
        return 0
    with open(NOVNC_HTML, encoding='utf-8') as handle:
        text = handle.read()
    if MARK in text or '<head>' not in text:
        return 0
    text = text.replace('<head>', '<head>\n' + SHIM, 1)
    with open(NOVNC_HTML, 'w', encoding='utf-8') as handle:
        handle.write(text)
    print('[entrypoint] 已为 noVNC 注入 token 转发 shim')
    return 0


if __name__ == '__main__':
    sys.exit(main())
