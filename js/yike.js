/*
 * 弈客直播 —— 围棋助手
 * 接口依据 wimi321/lizzieyzy-next OnlineDialog：
 *   GET https://api.yikeweiqi.com/golive/dtl?id=<房间ID>[&flag=1]
 *   JSON 的 Result.live.Content / Result.game.Content 为 SGF
 * 对外 window.Yike = { parseRoom, fetchSgf, start, stop, status }
 */
(function () {
  'use strict';
  var API = 'https://api.yikeweiqi.com/golive/dtl?id=';
  var state = { timer: null, running: false, roomId: '', lastSgf: '', polls: 0, lastError: '', lastOk: 0 };

  function httpGet(url) {
    if (window.WzHttp && typeof window.WzHttp.get === 'function') {
      return new Promise(function (resolve, reject) {
        var cb = '__yike_cb' + Date.now() + Math.floor(Math.random() * 1000000);
        var to = setTimeout(function () {
          try { delete window[cb]; } catch (e) {}
          reject(new Error('请求超时'));
        }, 15000);
        window[cb] = function (txt) {
          clearTimeout(to);
          try { delete window[cb]; } catch (e) {}
          resolve(String(txt || ''));
        };
        try { window.WzHttp.get(url, cb); }
        catch (e) { clearTimeout(to); reject(e); }
      });
    }
    return fetch(url).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.text();
    });
  }

  // 支持：直播房间 URL（#/live/new-room/...、#/live/room/...、#/live/board/...）、
  // 对局页 #/unite/<id>、直接 api 地址、纯房间号
  function parseRoom(input) {
    var s = String(input || '').trim();
    if (!s) return null;
    // 从混杂文本（如「【弈客直播】链接…」）中提取第一个 URL
    var urlM = s.match(/https?:\/\/[^\s"'<>，。]+/i);
    var src = urlM ? urlM[0] : s;
    // 纯房间号
    if (/^\d{3,12}$/.test(src)) return { id: src, flag: true, api: API + src + '&flag=1' };
    // 直接接口地址
    if (/api\.yikeweiqi\.com\/golive\/dtl/i.test(src)) {
      var dm = src.match(/[?&]id=(\d{3,12})/);
      if (dm) return { id: dm[1], flag: /[?&]flag=1/.test(src), api: src };
    }
    var hashIdx = src.indexOf('#');
    var path = hashIdx >= 0 ? src.slice(hashIdx + 1) : src;
    var hostM = src.match(/https?:\/\/([^/]+)/i);
    var host = hostM ? hostM[1].toLowerCase() : 'home.yikeweiqi.com';
    var base = host.replace(/^(home|www|m)\./i, '').replace(/^api\./i, '') || 'yikeweiqi.com';
    var apiHost = 'api.' + base;
    var m = path.match(/\/live\/(?:new-room|room|board)\/(\d{3,12})/i);
    if (m) return { id: m[1], flag: true, api: 'https://' + apiHost + '/golive/dtl?id=' + m[1] + '&flag=1' };
    m = path.match(/\/unite\/(\d{3,12})/i);
    if (m) return { id: m[1], flag: false, api: 'https://' + apiHost + '/golive/dtl?id=' + m[1] };
    m = path.match(/(?:room|id)=(\d{3,12})/i);
    if (m) return { id: m[1], flag: true, api: 'https://' + apiHost + '/golive/dtl?id=' + m[1] + '&flag=1' };
    // 兜底：文本中任意 4~12 位数字（如「房间 186592」）
    var fb = s.match(/(?:^|\D)(\d{4,12})(?:\D|$)/);
    if (fb) return { id: fb[1], flag: true, api: API + fb[1] + '&flag=1' };
    return null;
  }

  function extractSgf(txt) {
    var t = String(txt || '').trim();
    if (!t) throw new Error('接口无返回（网络异常或接口暂不可用）');
    if (t.charAt(0) === '(') return t;
    var d;
    try { d = JSON.parse(t); }
    catch (e) { throw new Error('接口返回非 JSON/SGF：' + t.slice(0, 60)); }
    if (d && d.__error) throw new Error('网络请求失败：' + d.__error);
    if (d && d.Status && d.Status !== 1200) throw new Error('弈客接口状态 ' + d.Status);
    var r = d && d.Result;
    if (!r) throw new Error('返回中无 Result（房间可能未开赛或已结束）');
    if (typeof r === 'string' && r.indexOf('(') >= 0) return r;
    var cand = r.live || r.game || r;
    if (cand && typeof cand.Content === 'string' && cand.Content.indexOf('(') >= 0) return cand.Content;
    var vals = Object.keys(r).map(function (k) { return r[k] && r[k].Content; });
    for (var i = 0; i < vals.length; i++) {
      if (typeof vals[i] === 'string' && vals[i].indexOf('(') >= 0) return vals[i];
    }
    throw new Error('未找到直播 SGF（房间可能未开赛或已结束）');
  }

  function fetchSgf(input) {
    var info = (input && typeof input === 'object' && input.api) ? input : parseRoom(input);
    if (!info) return Promise.reject(new Error('无法识别弈客链接，请贴直播房间 URL 或房间号'));
    return httpGet(info.api).then(function (txt) {
      return { id: info.id, sgf: extractSgf(txt), api: info.api };
    });
  }

  function stop() {
    if (state.timer) { clearTimeout(state.timer); state.timer = null; }
    state.running = false;
  }

  // 轮询：仅在 SGF 内容变化时回调 onUpdate(r)，避免无谓重绘打断复盘
  function start(input, intervalSec, onUpdate, onStatus) {
    stop();
    var info = parseRoom(input);
    if (!info) return Promise.reject(new Error('无法识别弈客链接，请贴直播房间 URL 或房间号'));
    var sec = Math.max(2, Math.min(60, parseInt(intervalSec, 10) || 5));
    state.running = true; state.roomId = info.id; state.lastSgf = '';
    state.polls = 0; state.lastError = ''; state.lastOk = 0;
    function notify(msg, isErr) {
      if (onStatus) { try { onStatus(msg, isErr); } catch (e) {} }
    }
    function tick() {
      if (!state.running) return;
      fetchSgf(info).then(function (r) {
        if (!state.running) return;
        state.polls++; state.lastError = ''; state.lastOk = Date.now();
        var changed = r.sgf !== state.lastSgf;
        state.lastSgf = r.sgf;
        if (changed) {
          if (onUpdate) { try { onUpdate(r); } catch (e) { notify('盘面更新失败：' + e.message, true); } }
        } else {
          notify('直播同步中 · 房间 ' + r.id + ' · 第 ' + state.polls + ' 次轮询，暂无新手');
        }
      }).catch(function (e) {
        if (!state.running) return;
        state.lastError = (e && e.message) || String(e);
        notify('同步失败：' + state.lastError + '（将继续重试）', true);
      }).then(function () {
        if (state.running) state.timer = setTimeout(tick, sec * 1000);
      });
    }
    notify('正在连接弈客直播房间 ' + info.id + '…');
    tick();
    return Promise.resolve(info);
  }

  function status() {
    return { running: state.running, roomId: state.roomId, polls: state.polls,
      lastError: state.lastError, lastOk: state.lastOk, hasSgf: !!state.lastSgf };
  }

  window.Yike = { parseRoom: parseRoom, fetchSgf: fetchSgf, start: start, stop: stop, status: status };
})();
