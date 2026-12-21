/*
 * 智子云接入 —— 围棋助手
 * 只依赖 socket.io-client v4（全局 io）。协议依据 kinfkong/zhizi-open-api。
 * 对外 window.Zhizi：
 *   isLoggedIn(), isMock(), setMock(bool), setArgs(str), getArgs()
 *   loginPassword(id,pwd), sendCode(id), loginCode(id,code), logout()
 *   analyze(ctx) -> Promise<{ok, candidates:[{x,y,move,winrate,scoreLead,visits,pv}], error}>
 *       ctx = { size, komi, rules:'Chinese'|'Japanese', moves:[{x,y,color}], color:1|2, level:1-10, maxVisits }
 *       坐标：内部 x,y 均 0-based，y=0 在顶部。返回候选的 x,y 也是内部坐标。
 */
(function () {
  'use strict';

  var API_BASE = 'https://www.zhizigo.com';
  // 权威参数：对齐 wimi321/lizzieyzy-next 的 RemoteComputeConfig / ZhiziEngineCatalog（生产实测）
  var GPU_TYPES = ['vip-share', '1x', '3x', '6x', '12x', '24x'];
  var GPU_LABELS = {
    'vip-share': 'VIP 共享（需 VIP 权益）', '1x': '独享 1x（约 0.8 元/小时）',
    '3x': '独享 3x', '6x': '独享 6x', '12x': '独享 12x', '24x': '独享 24x'
  };
  // 权威参数格式：逐字对齐 wimi321/lizzieyzy-next 的 RemoteComputeConfig / ZhiziEngineCatalog。
  // 当前默认（用户指定）：模型 11B 768t（11b768t） + 引擎后端 CUDA（katago-CUDA） + 档位 1x。
  //   args = --platform all --engine-type go --gpu-type 1x --kata-name katago-CUDA --kata-weight 11b768t
  var WEIGHTS = {
    '11b768t': '11B 768t · v1.17（默认 · 旗舰）',
    '10b512t': '10B 512t · v1.17（均衡）',
    '10b384t': '10B 384t · v1.17（轻量）',
    '20b': '20B（让子常用）',
    '28bnbt': '28B NBT（旧权重）', '18bnbt': '18B NBT（旧权重）', 'fdx': 'FDX · 40B NBT（旧权重）'
  };
  var BACKENDS = { 'katago-CUDA': 'CUDA（默认 · 快速启动）', 'katago-TENSORRT': 'TensorRT（官方兼容）' };
  function buildArgs(gpu, model, backend) {
    return '--platform all --engine-type go --gpu-type ' + (gpu || '1x') +
      ' --kata-name ' + (backend || 'katago-CUDA') + ' --kata-weight ' + (model || '11b768t');
  }
  var DEFAULT_ARGS = buildArgs('1x', '11b768t', 'katago-CUDA');
  var LETTERS = 'ABCDEFGHJKLMNOPQRSTUVWXYZ'; // 跳过 I
  var LS = {
    token: 'wz_zz_token', args: 'wz_zz_args', mock: 'wz_zz_mock', level: 'wz_zz_level',
    gpu: 'wz_zz_gpu', model: 'wz_zz_model', backend: 'wz_zz_backend',
    provider: 'wz_zz_provider', customWs: 'wz_zz_custom_ws', remember: 'wz_zz_remember',
    accountId: 'wz_zz_account_id', accountPwd: 'wz_zz_account_pwd', autoLogin: 'wz_zz_auto_login'
  };

  var S = {
    token: localStorage.getItem(LS.token) || '',
    gpu: localStorage.getItem(LS.gpu) || '1x',
    model: localStorage.getItem(LS.model) || '11b768t',
    backend: localStorage.getItem(LS.backend) || 'katago-CUDA',
    provider: localStorage.getItem(LS.provider) || 'zhizi', // zhizi | custom
    customWs: localStorage.getItem(LS.customWs) || '',
    remember: localStorage.getItem(LS.remember) !== '0', // 默认记住登录（token 存本机），与自动登录配套
    accountId: localStorage.getItem(LS.accountId) || '',
    accountPwd: localStorage.getItem(LS.accountPwd) || '',
    autoLogin: localStorage.getItem(LS.autoLogin) !== '0', // 默认开启：账号密码常驻并在启动时自动登录
    args: localStorage.getItem(LS.args) || DEFAULT_ARGS,
    mock: localStorage.getItem(LS.mock) === '1',
    level: parseInt(localStorage.getItem(LS.level) || '6', 10),
    socket: null, ready: false, generation: 0,
    lines: [], stderr: '', rawLog: [], lastError: '', queue: Promise.resolve(),
    sentGtp: 0, recvGtp: 0, gtpErr: '', gtpErrCount: 0, // GTP 命令/响应计数：批量命令按序对账
    board: null // 引擎当前盘面 {key,moves}：翻手只补/撤差异手，不再重摆整盘
  };

  // 默认值迁移（各只执行一次，之后完全尊重用户自选）：
  //  - v1.4：v1.3 曾把默认误设为 28bnbt + CUDA，迁回当时的默认 10b512t + TensorRT。
  //  - 本版：默认改为 11B 768t + CUDA；仍停留在旧默认组合（且未手改高级参数）的用户一次性迁到新默认。
  (function migrateDefaults() {
    try {
      var K14 = 'wz_migrated_v14';
      if (localStorage.getItem(K14) !== '1') {
        if (S.model === '28bnbt') {
          S.model = '10b512t'; S.backend = 'katago-TENSORRT';
          localStorage.setItem(LS.model, S.model);
          localStorage.setItem(LS.backend, S.backend);
          localStorage.setItem(LS.args, buildArgs(S.gpu, S.model, S.backend));
          S.args = localStorage.getItem(LS.args);
        }
        localStorage.setItem(K14, '1');
      }
      var K19 = 'wz_migrated_v19';
      if (localStorage.getItem(K19) !== '1') {
        var oldDefaultArgs = buildArgs(S.gpu, '10b512t', 'katago-TENSORRT');
        if (S.model === '10b512t' && S.backend === 'katago-TENSORRT' && S.args === oldDefaultArgs) {
          S.model = '11b768t'; S.backend = 'katago-CUDA';
          localStorage.setItem(LS.model, S.model);
          localStorage.setItem(LS.backend, S.backend);
          localStorage.setItem(LS.args, buildArgs(S.gpu, S.model, S.backend));
          S.args = localStorage.getItem(LS.args);
        }
        localStorage.setItem(K19, '1');
      }
    } catch (e) {}
  })();

  // ---------- 工具 ----------
  // 关键：智子 socket.io 的 stdout/stderr 发的是二进制 buffer（ArrayBuffer / Uint8Array），
  // 必须按 UTF-8 解码，否则 String(ArrayBuffer) = "[object ArrayBuffer]"，
  // stdout 永远匹配不到 GTP 的 '='/'?' 应答 → "GTP 响应超时"，stderr 的真实错误也被吞掉。
  // 权威依据：wimi321/lizzieyzy-next ZhiziGtpTransport.decodePayload / 官方 web 示例 decodePayload。
  function toStr(d) {
    if (typeof d === 'string') return d;
    if (d == null) return '';
    try {
      if (d instanceof ArrayBuffer) return new TextDecoder('utf-8').decode(d);
      if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(d)) {
        return new TextDecoder('utf-8').decode(new Uint8Array(d.buffer, d.byteOffset, d.byteLength));
      }
      // 部分封装把二进制放在 .data 字段（递归解一层）
      if (d.data && d.data !== d) return toStr(d.data);
    } catch (e) { /* 落到下面按普通字符串处理 */ }
    return String(d);
  }
  function gtpOf(x, y, size) {
    if (x < 0 || y < 0) return 'pass';
    return LETTERS[x] + (size - y);
  }
  function parseGtp(s, size) {
    s = String(s || '').toUpperCase();
    if (s === 'PASS' || s === 'TT' || !s) return { x: -1, y: -1 };
    var x = LETTERS.indexOf(s.charAt(0));
    var row = parseInt(s.slice(1), 10);
    if (x < 0 || !isFinite(row)) return { x: -1, y: -1 };
    return { x: x, y: size - row };
  }
  function levelToVisits(level) {
    var L = Number(level);
    if (!isFinite(L)) L = 6;
    return Math.max(30, Math.min(1200, Math.round(L * 90)));
  }

  // ---------- REST ----------
  function api(path, body, auth) {
    var headers = { 'Content-Type': 'application/json' };
    if (auth && S.token) headers['Authorization'] = 'Bearer ' + S.token;
    return fetch(API_BASE + path, {
      method: body ? 'POST' : 'GET',
      headers: headers,
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'omit'
    }).then(function (r) {
      if (r.status === 401) throw new Error('登录已失效，请重新登录');
      if (!r.ok) return r.text().then(function (t) {
        var msg = t.slice(0, 200);
        try { var j = JSON.parse(t); msg = j.message || j.error || msg; } catch (e) {}
        throw new Error('HTTP ' + r.status + '：' + msg);
      });
      var ct = r.headers.get('content-type') || '';
      return ct.indexOf('json') >= 0 ? r.json() : r.text();
    });
  }
  function identify(id) {
    var trimmed = String(id || '').trim();
    var body = {};
    if (trimmed.indexOf('@') >= 0) body.email = trimmed; else body.phone = trimmed;
    return body;
  }
  function applyLogin(a) {
    if (a && a.token) {
      S.token = a.token;
      if (S.remember) localStorage.setItem(LS.token, S.token);
      else localStorage.removeItem(LS.token);
    }
    return a;
  }
  function saveAccount(id, pwd) {
    S.accountId = (id || '').trim();
    if (pwd != null && pwd !== '') S.accountPwd = pwd; // 密码留空时不覆盖已存密码
    localStorage.setItem(LS.accountId, S.accountId);
    localStorage.setItem(LS.accountPwd, S.accountPwd);
  }
  function loginPassword(id, pwd) {
    saveAccount(id, pwd);
    var b = identify(id); b.password = pwd;
    return api('/api/cluster/account/login', b, false).then(applyLogin);
  }
  function sendCode(id) {
    saveAccount(id, null);
    var b = identify(id); b.type = 'fast_login';
    return api('/api/cluster/account/send-code', b, false);
  }
  function loginCode(id, code) {
    saveAccount(id, null);
    var b = identify(id); b.verificationCode = code;
    return api('/api/cluster/account/fast-login', b, false).then(applyLogin);
  }
  function logout() { S.token = ''; localStorage.removeItem(LS.token); disconnect(); }
  function fetchSocketToken() {
    return api('/api/cluster/account/fetch-socketio-token', { args: S.args }, true).then(function (info) {
      if (!info || !info.token || !info.socketIOURL) throw new Error('获取算力会话失败（缺少 token/URL）');
      return info;
    });
  }

  // ---------- Socket.IO 会话 ----------
  var stdoutBuf = '';
  function onStdout(d) {
    // 不能假设一个 stdout 事件就是一整行：先缓冲，只处理完整行（官方协议要求）
    stdoutBuf += toStr(d);
    var nl, guard = 0;
    while ((nl = stdoutBuf.indexOf('\n')) >= 0 && guard++ < 5000) {
      var line = stdoutBuf.slice(0, nl).replace(/\r$/, '');
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (line !== '') {
        S.lines.push(line); S.rawLog.push(line);
        var h = line.charAt(0);
        if (h === '=' || h === '?') {
          S.recvGtp++;
          if (h === '?') { S.gtpErr = line.slice(1).trim(); S.gtpErrCount++; }
        }
      }
    }
    if (S.lines.length > 4000) S.lines.splice(0, S.lines.length - 2000);
    if (S.rawLog.length > 120) S.rawLog.splice(0, S.rawLog.length - 80);
  }
  function disconnect() {
    S.ready = false; S.generation++;
    try { if (S.socket) S.socket.disconnect(); } catch (e) {}
    S.socket = null; S.lines = [];
    S.sentGtp = 0; S.recvGtp = 0; S.gtpErr = ''; S.gtpErrCount = 0; S.board = null;
  }
  function connect() {
    if (S.socket && S.ready) return Promise.resolve();
    disconnect();
    var gen = S.generation;
    return fetchSocketToken().then(function (info) {
      return new Promise(function (resolve, reject) {
        if (typeof io === 'undefined') return reject(new Error('socket.io 客户端未加载'));
        var sock = io(info.socketIOURL, {
          path: '/socket.io.v4',
          query: 'zz-socketio-token=' + encodeURIComponent(info.token),
          transports: ['websocket'], reconnection: false, timeout: 30000
        });
        S.socket = sock;
        var settled = false;
        sock.on('stdout', onStdout);
        sock.on('stderr', function (d) { S.stderr = (S.stderr + toStr(d)).slice(-4000); });
        sock.on('ready', function () {
          if (settled) return; settled = true; S.ready = true; S.generation = gen;
          S.sentGtp = 0; S.recvGtp = 0; S.gtpErr = ''; S.gtpErrCount = 0; S.board = null;
          resolve();
        });
        sock.on('connect_error', function (e) { if (settled) return; settled = true; reject(new Error('连接智子云失败：' + ((e && e.message) || e))); });
        sock.on('disconnect', function () { S.ready = false; });
      });
    });
  }
  // 批量发 GTP 命令：整盘摆子合并成一次 stdin，只等一次网络往返。
  // 以前逐条 play 串行等待，每条都要一个云端 RTT（实测约 300ms），几十手就要十几秒，
  // 这是"翻一手候选点很慢"的主因。现在按命令/响应计数对账：普通命令 1 条回 1 个 '='/'?'，
  // kata-analyze 连续分析在 stop 后回 1 个结束 '='。
  function emitBatch(cmds, timeout) {
    if (!cmds || !cmds.length) return Promise.resolve(false);
    if (!S.socket) return Promise.reject(new Error('智子连接已断开'));
    var errBefore = S.gtpErrCount;
    S.sentGtp += cmds.length;
    S.socket.emit('stdin', cmds.join('\n') + '\n');
    var deadline = Date.now() + (timeout || 15000);
    return new Promise(function (resolve, reject) {
      (function tick() {
        if (S.recvGtp >= S.sentGtp) {
          var hadErr = S.gtpErrCount > errBefore;
          if (hadErr) S.lastError = 'GTP 错误：' + S.gtpErr;
          return resolve(hadErr);
        }
        if (Date.now() > deadline) {
          S.lastError = 'GTP 响应超时';
          return reject(new Error('GTP 响应超时'));
        }
        setTimeout(tick, 15);
      })();
    });
  }
  // 连续分析：发出后持续吐 info，收到 stop 才回一个结束 '='
  function emitAnalysis(cmd) {
    S.sentGtp += 1;
    S.socket.emit('stdin', cmd + '\n');
  }
  function emitStop() {
    try { S.socket.emit('stdin', 'stop\n'); } catch (e) {}
  }
  function syncBoard(ctx) {
    var size = ctx.size || 19, komi = ctx.komi != null ? ctx.komi : 7.5;
    var rules = /japanese/i.test(ctx.rules || 'Chinese') ? 'japanese' : 'chinese';
    var key = size + '|' + komi + '|' + rules;
    var target = [];
    (ctx.moves || []).forEach(function (m) {
      if (m.x < 0 || m.y < 0) return;
      target.push({ x: m.x, y: m.y, color: m.color === 2 ? 2 : 1 });
    });
    var cur = (S.board && S.board.key === key) ? S.board.moves : null;
    var cmds = [];
    if (!cur) {
      // 新会话/换盘：清盘一次，整盘手序合成一条 stdin 批量发送
      cmds.push('boardsize ' + size);
      cmds.push('kata-set-rules ' + rules);
      cmds.push('komi ' + komi);
      cmds.push('clear_board');
      target.forEach(function (m) { cmds.push('play ' + (m.color === 2 ? 'W' : 'B') + ' ' + gtpOf(m.x, m.y, size)); });
    } else {
      // 同一盘翻手：只补/撤差异手数（下一手=1 条 play，上一手=1 条 undo）
      var common = 0;
      while (common < cur.length && common < target.length &&
        cur[common].x === target[common].x && cur[common].y === target[common].y && cur[common].color === target[common].color) common++;
      for (var u = cur.length - common; u > 0; u--) cmds.push('undo');
      for (var k = common; k < target.length; k++) {
        cmds.push('play ' + (target[k].color === 2 ? 'W' : 'B') + ' ' + gtpOf(target[k].x, target[k].y, size));
      }
    }
    S.board = { key: key, moves: target };
    if (!cmds.length) return Promise.resolve();
    return emitBatch(cmds, 15000).then(function (hadErr) {
      // 增量同步被引擎拒绝（如 undo 越界）就标记下次整盘重摆，避免盘面错位
      if (hadErr && cur) S.board = null;
    }, function (err) {
      S.board = null;
      throw err;
    });
  }
  var SCALAR_KEYS = { move: 1, visits: 1, edgeVisits: 1, utility: 1, winrate: 1,
    scoreMean: 1, scoreStdev: 1, scoreLead: 1, scoreSelfplay: 1, prior: 1, lcb: 1,
    utilityLcb: 1, weight: 1, order: 1, noResultValue: 1, isSymmetryOf: 1 };
  // 解析单个 info 块（官方 parseInfoBlock）
  function parseInfoBlock(block) {
    var toks = block.trim().split(/\s+/), out = { pv: [], order: 999 }, i = 0;
    while (i < toks.length) {
      var k = toks[i];
      if (k === 'pv') { out.pv = toks.slice(i + 1); break; }
      if (!SCALAR_KEYS[k]) break;
      var v = toks[++i]; if (v === undefined) break;
      if (k === 'visits' || k === 'edgeVisits' || k === 'order') out[k] = parseInt(v, 10) || 0;
      else if (k === 'move' || k === 'isSymmetryOf') out[k] = v;
      else out[k] = parseFloat(v);
      i++;
    }
    return out;
  }
  // 一行 stdout 可能把多个 info 块拼在一起——必须在每个 "info " 处切开（官方 parseInfoLine）
  function parseInfoLine(line, size) {
    var segs = String(line || '').split(/(?=\binfo\s)/), out = [];
    for (var s = 0; s < segs.length; s++) {
      var t = segs[s].trim();
      if (t.indexOf('info ') !== 0) continue;
      var info = parseInfoBlock(t.slice(5));
      if (!info.move) continue;
      var p = parseGtp(String(info.move).toUpperCase(), size);
      info.x = p.x; info.y = p.y;
      out.push(info);
    }
    return out;
  }
  function analyze(ctx) {
    var size = ctx.size || 19;
    var color = ctx.color === 2 ? 'W' : 'B';
    var target = ctx.maxVisits || levelToVisits(ctx.level || S.level);
    var waitMs = ctx.waitMs || 12000;
    S.lastError = '';
    if (!S.socket) return Promise.resolve({ ok: false, candidates: [], error: '未连接智子云' });
    var scanIdx = S.lines.length;
    var best = {}, maxV = 0, deadline = Date.now() + waitMs;
    emitAnalysis('kata-analyze ' + color + ' 10'); // 10cs=100ms 报告一次（原来 50=500ms，太钝）
    return new Promise(function (resolve) {
      (function tick() {
        // 只扫新增行：收集 info 候选，同时捕捉 GTP '?' 错误
        for (var i = scanIdx; i < S.lines.length; i++) {
          var line = S.lines[i], h = line.charAt(0);
          if (h === '?') { S.lastError = 'GTP 错误：' + line.slice(1).trim(); continue; }
          if (line.indexOf('info ') < 0) continue;
          var infs = parseInfoLine(line, size);
          for (var q = 0; q < infs.length; q++) {
            var inf = infs[q];
            if (inf.x >= 0) {
              best[inf.move] = inf;
              if ((inf.visits || 0) > maxV) maxV = inf.visits || 0;
            }
          }
        }
        scanIdx = S.lines.length;
        var done = (maxV >= target || Date.now() > deadline);
        if (!done) { setTimeout(tick, 50); return; }
        emitStop();
        var arr = Object.keys(best).map(function (k) { return best[k]; });
        arr.sort(function (a, b) { return (a.order - b.order) || (b.visits - a.visits); });
        if (!arr.length) {
          var detail = S.lastError || (S.stderr ? ('引擎输出：' + S.stderr.slice(-160)) : '');
          S.lastError = '';
          return resolve({ ok: false, candidates: [], error: '智子引擎未返回分析（请检查算力档位/余额/权重）。' + detail });
        }
        return resolve({ ok: true, candidates: arr });
      })();
    });
  }

  // ---------- 持续研究（不限时间、不限访问数，直到 cancel） ----------
  // 与普通 analyze 的区别：不设 maxVisits / 截止时间，持续收 info 并定期回调 onUpdate，
  // 直到外部 cancel()（翻页或点停止）才发 stop 收尾。返回控制器 { promise, cancel }。
  function runZhiziStream(ctx, onUpdate, ctl) {
    var size = ctx.size || 19;
    var color = ctx.color === 2 ? 'W' : 'B';
    S.lastError = '';
    var scanIdx = S.lines.length;
    var best = {}, stopSent = false, lastEmit = 0, ackBefore = 0;
    var startedAt = Date.now(), gotInfo = false;
    function current() {
      var arr = Object.keys(best).map(function (k) { return best[k]; });
      arr.sort(function (a, b) { return (a.order - b.order) || (b.visits - a.visits); });
      var maxVisits = arr.reduce(function (m, x) { return Math.max(m, x.visits || 0); }, 0);
      return { ok: true, candidates: arr, live: true, totalVisits: maxVisits };
    }
    function emitNow() {
      var res = current();
      if (onUpdate) { try { onUpdate(res); } catch (e) {} }
      return res;
    }
    return new Promise(function (resolve) {
      function sendStop() {
        if (!stopSent) { stopSent = true; ackBefore = S.recvGtp; emitStop(); }
      }
      function stopAndWait() {
        sendStop();
        var t0 = Date.now();
        (function waitAck() {
          if (S.recvGtp > ackBefore || Date.now() - t0 > 2500 || !S.socket) {
            return resolve(current());
          }
          setTimeout(waitAck, 30);
        })();
      }
      ctl._stop = sendStop;
      emitAnalysis('kata-analyze ' + color + ' 10'); // 每 100ms 报告一次
      (function tick() {
        if (ctl.cancelled) return stopAndWait();
        if (!S.socket || !S.ready) {
          return resolve({ ok: false, candidates: [], error: '智子连接已断开' });
        }
        if (scanIdx > S.lines.length) scanIdx = 0; // 行缓冲被截断后重扫，避免索引错位
        for (var i = scanIdx; i < S.lines.length; i++) {
          var line = S.lines[i], h = line.charAt(0);
          if (h === '?') { S.lastError = 'GTP 错误：' + line.slice(1).trim(); continue; }
          if (line.indexOf('info ') < 0) continue;
          var infs = parseInfoLine(line, size);
          for (var q = 0; q < infs.length; q++) {
            var inf = infs[q];
            if (inf.x >= 0) { best[inf.move] = inf; gotInfo = true; }
          }
        }
        scanIdx = S.lines.length;
        // 保护：长时间一条分析都没有（未加载好/余额不足/权重异常），别无限干等
        if (!gotInfo && Date.now() - startedAt > 15000) {
          sendStop();
          return resolve({ ok: false, candidates: [],
            error: '智子长时间未返回分析' + (S.lastError ? '（' + S.lastError + '）' : '（请检查算力档位/余额/权重）') });
        }
        var now = Date.now();
        if (now - lastEmit >= 250) { lastEmit = now; emitNow(); }
        setTimeout(tick, 60);
      })();
    });
  }

  function streamAnalyze(ctx, onUpdate) {
    var ctl = { cancelled: false };
    ctl.promise = new Promise(function (resolve) { ctl._resolve = resolve; });
    ctl.cancel = function () {
      if (ctl.cancelled) return;
      ctl.cancelled = true;
      try { if (ctl._stop) ctl._stop(); } catch (e) {}
    };

    // 模拟模式：访问数持续增长，直到 cancel
    if (S.mock) {
      var base = mockAnalyze(ctx);
      var total = 0;
      var timer = setInterval(function () {
        if (ctl.cancelled) return;
        total += 240;
        var cands = base.candidates.map(function (c, i) {
          var cc = {};
          for (var k in c) cc[k] = c[k];
          cc.visits = Math.max(20, Math.round(total / (i + 1)));
          return cc;
        });
        if (onUpdate) { try { onUpdate({ ok: true, candidates: cands, mock: true, live: true }); } catch (e) {} }
      }, 300);
      ctl._stop = function () {
        clearInterval(timer);
        ctl._resolve({ ok: true, candidates: base.candidates, mock: true });
      };
      if (onUpdate) { try { onUpdate({ ok: true, candidates: base.candidates, mock: true, live: true }); } catch (e) {} }
      return ctl;
    }

    // 自建 WSS：一次发送超大 maxVisits 的 kata-analyze，持续消费推送；cancel 时终止
    if (S.provider === 'custom') {
      if (!S.customWs) { ctl._resolve({ ok: false, candidates: [], error: '请先填写自建算力 WSS 地址' }); return ctl; }
      if (!/^wss?:\/\/\S+$/i.test(S.customWs)) { ctl._resolve({ ok: false, candidates: [], error: 'WSS 地址格式不对（应为 ws:// 或 wss:// 开头）' }); return ctl; }
      var csize = ctx.size || 19;
      var cmoves = [];
      (ctx.moves || []).forEach(function (m) {
        if (m.x < 0) return;
        cmoves.push((m.color === 2 ? 'W' : 'B') + ':' + gtpOf(m.x, m.y, csize));
      });
      customConnect(S.customWs).then(function () {
        if (ctl.cancelled) return ctl._resolve({ ok: false, cancelled: true, candidates: [] });
        var qid = ++CS.id;
        var from = CS.lastMsgs.length, best = {}, lastEmit = 0;
        CS.ws.send(JSON.stringify({ id: qid, command: 'kata-analyze', interval: 200, maxVisits: 100000000,
          moves: cmoves, rules: /japanese/i.test(ctx.rules || 'Chinese') ? 'japanese' : 'chinese',
          komi: ctx.komi != null ? ctx.komi : 7.5, boardSize: csize }));
        function snap() {
          for (var i = from; i < CS.lastMsgs.length; i++) {
            var msg = CS.lastMsgs[i];
            if (!msg || msg.type !== 'analysis' || !msg.move) continue;
            if (msg.id != null && msg.id !== qid) continue;
            var p = parseGtp(String(msg.move).toUpperCase(), csize);
            if (p.x < 0) continue;
            var w = msg.winrate;
            if (w != null && w > 1 && w <= 100) w = w / 100;
            best[msg.move] = { x: p.x, y: p.y, move: String(msg.move).toUpperCase(),
              winrate: w, scoreLead: msg.scoreLead, visits: msg.visits,
              order: msg.order != null ? msg.order : 999, pv: msg.pv || [] };
          }
          from = CS.lastMsgs.length;
          var arr = Object.keys(best).map(function (k) { return best[k]; });
          arr.sort(function (a, b) { return (a.order - b.order) || (b.visits - a.visits); });
          return arr;
        }
        var timer = setInterval(function () {
          if (ctl.cancelled) return;
          var arr = snap();
          var now = Date.now();
          if (arr.length && now - lastEmit >= 400) {
            lastEmit = now;
            if (onUpdate) { try { onUpdate({ ok: true, candidates: arr, live: true }); } catch (e) {} }
          }
        }, 150);
        ctl._stop = function () {
          clearInterval(timer);
          try { if (CS.ws && CS.ws.readyState === 1) CS.ws.send(JSON.stringify({ command: 'terminate_all' })); } catch (e) {}
          ctl._resolve({ ok: true, candidates: snap() });
        };
      }).catch(function (err) {
        ctl._resolve({ ok: false, candidates: [], error: (err && err.message) || String(err) });
      });
      return ctl;
    }

    // 智子云
    if (!S.token) { ctl._resolve({ ok: false, candidates: [], error: '尚未登录智子云' }); return ctl; }
    var run = function () {
      if (ctl.cancelled) return Promise.resolve({ ok: false, cancelled: true, candidates: [] });
      return connect()
        .then(function () {
          if (ctl.cancelled) return { ok: false, cancelled: true, candidates: [] };
          return syncBoard(ctx);
        })
        .then(function () {
          if (ctl.cancelled) return { ok: false, cancelled: true, candidates: [] };
          return runZhiziStream(ctx, onUpdate, ctl);
        });
    };
    var result = S.queue.then(run, run);
    S.queue = result.catch(function () {});
    result.then(function (res) { ctl._resolve(res); }, function (err) {
      ctl._resolve({ ok: false, candidates: [], error: (err && err.message) || String(err) });
    });
    return ctl;
  }

  // ---------- 自建 WSS（KataGo analysis JSON 协议）----------
  // 与智子云的 socket.io+GTP 不同：自建走原生 WebSocket，发 {"command":"kata-analyze",...}
  // 收 {"type":"analysis",...}。无鉴权，URL 由用户填写（对齐 Next 的 custom-websocket）。
  var CS = { ws: null, ready: false, id: 0, waiters: {}, lastMsgs: [] };
  function customConnect(url) {
    if (CS.ws && CS.ready) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      var ws;
      try { ws = new WebSocket(url); } catch (e) { return reject(new Error('WSS 地址非法：' + e.message)); }
      CS.ws = ws; CS.ready = false; CS.lastMsgs = [];
      var settled = false;
      var timer = setTimeout(function () { if (!settled) { settled = true; reject(new Error('自建算力连接超时')); } }, 20000);
      ws.onopen = function () {
        // KataGo analysis 协议在 onopen 即可视为就绪（握手由首条 analysis 消息确认）
        if (settled) return; settled = true; clearTimeout(timer); CS.ready = true; resolve();
      };
      ws.onerror = function (e) { if (settled) return; settled = true; clearTimeout(timer); reject(new Error('自建算力连接失败（地址/网络错误）')); };
      ws.onmessage = function (ev) {
        var msg; try { msg = JSON.parse(ev.data); } catch (e) { return; }
        CS.lastMsgs.push(msg);
        if (CS.lastMsgs.length > 400) CS.lastMsgs.splice(0, CS.lastMsgs.length - 200);
        if (msg.id != null && CS.waiters[msg.id]) { CS.waiters[msg.id](msg); delete CS.waiters[msg.id]; }
      };
      ws.onclose = function () { CS.ready = false; };
    });
  }
  function customCommand(obj, timeout) {
    return new Promise(function (resolve) {
      var id = ++CS.id;
      obj.id = id;
      CS.ws.send(JSON.stringify(obj));
      var done = false;
      var t = setTimeout(function () { if (!done) { done = true; delete CS.waiters[id]; resolve(null); } }, timeout || 15000);
      CS.waiters[id] = function (msg) { if (done) return; done = true; clearTimeout(t); resolve(msg); };
    });
  }
  function customAnalyze(ctx) {
    if (!S.customWs) return Promise.reject(new Error('请先填写自建算力 WSS 地址'));
    if (!/^wss?:\/\/\S+$/i.test(S.customWs)) return Promise.reject(new Error('WSS 地址格式不对（应为 ws:// 或 wss:// 开头）'));
    var size = ctx.size || 19;
    var moves = [];
    (ctx.moves || []).forEach(function (m) {
      if (m.x < 0) return;
      moves.push((m.color === 2 ? 'W' : 'B') + ':' + gtpOf(m.x, m.y, size));
    });
    var target = ctx.maxVisits || levelToVisits(ctx.level || S.level);
    var waitMs = ctx.waitMs || 9000;
    return customConnect(S.customWs).then(function () {
      return customCommand({ command: 'kata-analyze', interval: 200, maxVisits: target,
        moves: moves, rules: /japanese/i.test(ctx.rules || 'Chinese') ? 'japanese' : 'chinese',
        komi: ctx.komi != null ? ctx.komi : 7.5, boardSize: size }, 15000);
    }).then(function () {
      return new Promise(function (resolve) {
        var deadline = Date.now() + waitMs;
        (function tick() {
          var best = {};
          CS.lastMsgs.forEach(function (msg) {
            if (msg.type !== 'analysis' || !msg.move) return;
            var p = parseGtp(String(msg.move).toUpperCase(), size);
            if (p.x < 0) return;
            var w = msg.winrate;
            if (w != null && w <= 1) w = w; // 兼容 0-1 与百分比见下方
            best[msg.move] = {
              x: p.x, y: p.y, move: String(msg.move).toUpperCase(),
              winrate: w, scoreLead: msg.scoreLead, visits: msg.visits,
              order: msg.order != null ? msg.order : 999, pv: msg.pv || []
            };
          });
          var arr = Object.keys(best).map(function (k) { return best[k]; });
          var maxV = arr.reduce(function (m, x) { return Math.max(m, x.visits || 0); }, 0);
          // winrate 归一化：analysis 常返回 0-1；若是 >1 则按百分比除 100
          arr.forEach(function (a) { if (a.winrate > 1 && a.winrate <= 100) a.winrate = a.winrate / 100; });
          if ((maxV >= target || Date.now() > deadline) && arr.length) {
            arr.sort(function (a, b) { return (a.order - b.order) || (b.visits - a.visits); });
            return resolve({ ok: true, candidates: arr });
          }
          if (Date.now() > deadline + 3000) return resolve({ ok: true, candidates: arr });
          setTimeout(tick, 120);
        })();
      });
    });
  }

  // 主分析入口：连接→摆盘→分析→返回候选（内部坐标）
  // 真正串行排队：任务在轮到它时才启动（以前 connect/syncBoard 会提前执行，与在途流式分析交错）
  function analyzeMove(ctx) {
    if (S.mock) return Promise.resolve(mockAnalyze(ctx));
    if (S.provider === 'custom') {
      var runC = function () { return customAnalyze(ctx); };
      var r = S.queue.then(runC, runC);
      S.queue = r.catch(function () {});
      return r;
    }
    if (!S.token) return Promise.reject(new Error('尚未登录智子云'));
    var run = function () {
      return connect()
        .then(function () { return syncBoard(ctx); })
        .then(function () { return analyze(ctx); });
    };
    var result = S.queue.then(run, run);
    S.queue = result.catch(function () {});
    return result;
  }

  // ---------- mock ----------
  function mockAnalyze(ctx) {
    var size = ctx.size || 19, moves = ctx.moves || [];
    var used = {};
    moves.forEach(function (m) { if (m.x >= 0) used[m.x + ',' + m.y] = 1; });
    var seeds = [[3, 3], [15, 15], [3, 15], [15, 3], [9, 9], [5, 15], [15, 5]];
    var cands = [];
    for (var i = 0; i < seeds.length && cands.length < 5; i++) {
      var s = seeds[i];
      var x = Math.min(s[0], size - 1), y = Math.min(s[1], size - 1);
      if (!used[x + ',' + y]) cands.push({
        x: x, y: y, move: gtpOf(x, y, size), winrate: 0.5 + (5 - i) * 0.006,
        scoreLead: 1.2 - i * 0.4, visits: 200 - i * 20, order: i, pv: [gtpOf(x, y, size)]
      });
    }
    if (!cands.length) cands.push({ x: 9, y: 9, move: gtpOf(9, 9, size), winrate: 0.5, scoreLead: 0, visits: 100, order: 0, pv: [] });
    return { ok: true, candidates: cands, mock: true };
  }

  function rebuildArgs() {
    S.args = buildArgs(S.gpu, S.model, S.backend);
    localStorage.setItem(LS.args, S.args);
  }

  window.Zhizi = {
    isLoggedIn: function () { return !!S.token; },
    isMock: function () { return S.mock; },
    setMock: function (v) { S.mock = !!v; localStorage.setItem(LS.mock, v ? '1' : '0'); if (!v) disconnect(); },
    getLevel: function () { return S.level; },
    setLevel: function (v) { S.level = Math.max(1, Math.min(10, parseInt(v, 10) || 6)); localStorage.setItem(LS.level, String(S.level)); },
    getArgs: function () { return S.args; },
    setArgs: function (v) { S.args = v || DEFAULT_ARGS; localStorage.setItem(LS.args, S.args); disconnect(); },

    // 算力档位 / 模型 / 后端（三维组合，对齐 Next）
    getGpu: function () { return S.gpu; },
    setGpu: function (v) { if (GPU_TYPES.indexOf(v) < 0) return false; S.gpu = v; rebuildArgs(); disconnect(); return true; },
    getModel: function () { return S.model; },
    setModel: function (v) { if (!WEIGHTS[v]) return false; S.model = v; rebuildArgs(); disconnect(); return true; },
    getBackend: function () { return S.backend; },
    setBackend: function (v) { if (!BACKENDS[v]) return false; S.backend = v; rebuildArgs(); disconnect(); return true; },
    meta: function () { return { gpuTypes: GPU_TYPES, gpuLabels: GPU_LABELS, weights: WEIGHTS, backends: BACKENDS }; },

    // 算力来源：zhizi（智子云）| custom（自建 WSS）
    getProvider: function () { return S.provider; },
    setProvider: function (v) { S.provider = (v === 'custom') ? 'custom' : 'zhizi'; localStorage.setItem(LS.provider, S.provider); disconnect(); },
    getCustomWs: function () { return S.customWs; },
    setCustomWs: function (v) { S.customWs = (v || '').trim(); localStorage.setItem(LS.customWs, S.customWs); disconnect(); },
    isCustomWsValid: function () { return /^wss?:\/\/\S+$/i.test(S.customWs); },

    // 记住登录
    getRemember: function () { return S.remember; },
    setRemember: function (v) { S.remember = !!v; localStorage.setItem(LS.remember, S.remember ? '1' : '0'); },

    // 账号密码常驻 + 启动自动登录
    getAccountId: function () { return S.accountId; },
    getAccountPwd: function () { return S.accountPwd; },
    getAutoLogin: function () { return S.autoLogin; },
    setAutoLogin: function (v) { S.autoLogin = !!v; localStorage.setItem(LS.autoLogin, S.autoLogin ? '1' : '0'); },
    saveAccount: saveAccount,
    // 启动自动登录：有账号密码且开启自动登录且未登录时，静默密码登录
    autoLogin: function () {
      if (!S.autoLogin || S.token || !S.accountId || !S.accountPwd) return Promise.resolve(false);
      return loginPassword(S.accountId, S.accountPwd).then(function (a) {
        return !!(a && a.token);
      }).catch(function () { return false; });
    },

    loginPassword: loginPassword, sendCode: sendCode, loginCode: loginCode, logout: logout,
    analyze: analyzeMove,
    stream: streamAnalyze,
    disconnect: disconnect,
    // 诊断：连接状态与最近原始 stdout/stderr，供设置页排查"连上但不下子"
    diagnose: function () {
      return {
        ready: !!S.ready, token: !!S.token, provider: S.provider,
        args: S.args, lastError: S.lastError, stderr: S.stderr,
        raw: S.rawLog.slice(-30),
        lines: S.lines.slice(-30)
      };
    }
  };
})();
