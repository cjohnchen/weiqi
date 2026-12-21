/*
 * 野狐抓谱 —— 围棋助手
 * 三个公开接口：昵称→uid、对局列表、单局 SGF。
 * 昵称接口无 CORS，优先走原生桥 window.WzHttp.get(url)（MainActivity @JavascriptInterface），
 * 无桥时回退 fetch（列表/SGF 有 CORS，能用；昵称可能失败）。
 * 对外 window.Fox：
 *   fetchGames(nick, limit) -> Promise<{uid, username, games:[{chessid,black,white,result,moves,...}]}>
 *   fetchSgf(chessid) -> Promise<sgfString>（已做野狐方言归一化）
 */
(function () {
  'use strict';
  var API_USER = 'https://newframe.foxwq.com/cgi/QueryUserInfoPanel?srcuid=0&username=';
  var API_LIST = 'https://h5.foxwq.com/yehuDiamond/chessbook_local/YHWQFetchChessList?dstuid=';
  var API_CHESS = 'https://h5.foxwq.com/yehuDiamond/chessbook_local/YHWQFetchChess?chessid=';

  function httpGet(url) {
    if (window.WzHttp && typeof window.WzHttp.get === 'function') {
      return new Promise(function (resolve, reject) {
        var cb = '__wzcb' + Date.now() + Math.floor(Math.random() * 100000);
        window[cb] = function (txt) { try { delete window[cb]; } catch (e) {} resolve(txt); };
        try { window.WzHttp.get(url, cb); }
        catch (e) { reject(new Error('原生请求失败：' + e.message)); }
      });
    }
    return fetch(url).then(function (r) { return r.text(); });
  }
  function getJson(url) {
    return httpGet(url).then(function (t) {
      try { return JSON.parse(t); }
      catch (e) { throw new Error('接口返回非 JSON：' + String(t).slice(0, 80)); }
    });
  }

  function findUser(nick) {
    return getJson(API_USER + encodeURIComponent(nick)).then(function (d) {
      if (!d || (d.result !== 0 && !d.uid)) throw new Error(d && d.resultstr ? d.resultstr : '未找到该昵称的账号');
      if (String(d.hide_game_record) === '1') throw new Error('该账号设置了不公开棋谱');
      return { uid: String(d.uid), username: d.username || nick };
    });
  }

  function fetchGames(nick, limit) {
    var lim = Math.max(1, Math.min(200, limit || 20));
    return findUser(nick).then(function (u) {
      return getJson(API_LIST + encodeURIComponent(u.uid) + '&type=1&fetchnum=' + lim).then(function (d) {
        if (!d || d.result !== 0) throw new Error((d && d.resultstr) || '获取对局列表失败');
        var games = (d.chesslist || []).map(function (r) {
          var winner = r.winner === 1 ? '黑胜' : (r.winner === 2 ? '白胜' : '和/未终局');
          return {
            chessid: String(r.chessid), black: r.blacknick || '', white: r.whitenick || '',
            result: winner, moves: r.movenum || 0, size: r.boardsize || 19,
            date: r.starttime || '', title: r.title || ''
          };
        });
        return { uid: u.uid, username: u.username, games: games };
      });
    });
  }

  // 野狐方言归一化：字面 \r\n\t → 真字符；KM 子→目；座子并入根节点 AB
  function normalize(sgf) {
    var s = sgf || '';
    if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
    // 值外的 \r \n \t 字面转义转真字符（简化：全局替换，SGF 解析 tolerates）
    s = s.replace(/\\r/g, '\r').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
    // KM 归一化：野狐 KM[375]=3.75 子 → 7.5 目（仅当绝对值≥200 先除 100，再 .25/.75 子换目）
    s = s.replace(/KM\[(-?\d+(?:\.\d+)?)\]/, function (m0, num) {
      var v = parseFloat(num);
      if (!isFinite(v)) return m0;
      if (Math.abs(v) >= 200) v = v / 100;
      if (Math.abs(v) <= 4 && /\.25$|\.75$/.test(String(v))) v = v * 2;
      return 'KM[' + v + ']';
    });
    // 开局连续单值 ;AB[x];AB[y] 合并进根 AB[x][y]
    var m = s.match(/^(\(;[^;]*?)((?:;AB\[[a-z]{2}\])+)(;.*)$/);
    if (m) {
      var pts = [], re = /AB\[([a-z]{2})\]/g, mm;
      while ((mm = re.exec(m[2])) !== null) pts.push(mm[1]);
      if (pts.length >= 2) s = m[1] + 'AB[' + pts.join('][') + ']' + m[3];
    }
    return s;
  }

  function fetchSgf(chessid) {
    return getJson(API_CHESS + encodeURIComponent(chessid)).then(function (d) {
      if (!d || d.result !== 0 || !d.chess) throw new Error((d && d.resultstr) || '该局 SGF 不可用');
      return normalize(d.chess);
    });
  }

  window.Fox = { fetchGames: fetchGames, fetchSgf: fetchSgf, normalize: normalize };
})();
