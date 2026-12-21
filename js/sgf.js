/*
 * SGF 解析与生成 —— 围棋助手
 * 支持 FF[4] 基础属性：SZ KM RE RU PB PW BR WR C AB AW AE B W LB TR CR SQ MA
 * 对外：window.SGF = { parse, stringify, examples }
 * move 结构：{ x, y, color }  color: 1=黑 2=白；x,y 为 0-based 内部坐标
 */
(function () {
  'use strict';

  var LETTERS = 'ABCDEFGHJKLMNOPQRSTUVWXYZ'; // GTP 列字母，跳过 I
  function sgfCoord(x) { return String.fromCharCode(97 + x); } // SGF: a=0

  // ---------- 词法：把 SGF 文本切成 token ----------
  function tokenize(text) {
    var tokens = [], i = 0, n = text.length;
    while (i < n) {
      var c = text.charAt(i);
      if (c === '(' || c === ')' || c === ';' || c === '[') { tokens.push(c); i++; continue; }
      if (/\s/.test(c)) { i++; continue; }
      if (c === '\\') { i += 2; continue; } // 转义（在属性值外罕见）
      // 属性名：连续大写字母
      var name = '';
      while (i < n && /[A-Za-z]/.test(text.charAt(i))) { name += text.charAt(i); i++; }
      if (name) { tokens.push(name); continue; }
      i++;
    }
    return tokens;
  }

  function readValue(text, pos) {
    // pos.i 指向 '['，返回 {value, next}，处理转义 \] 和 \\ 和换行续行
    var i = pos.i + 1, out = '', n = text.length;
    while (i < n) {
      var c = text.charAt(i);
      if (c === '\\') {
        var d = text.charAt(i + 1);
        if (d === '\n') { i += 2; continue; }       // 续行，丢弃
        if (d === ']' || d === '\\') { out += d; i += 2; continue; }
        out += d; i += 2; continue;
      }
      if (c === ']') { pos.i = i + 1; return out; }
      out += c; i++;
    }
    pos.i = n;
    return out;
  }

  function coordPair(s) {
    if (!s || s.length < 2) return null;
    var x = s.charCodeAt(0) - 97, y = s.charCodeAt(1) - 97;
    if (x < 0 || y < 0) return null;
    return { x: x, y: y };
  }

  // 解析为对局对象（只取主线，忽略变式分支）
  // 返回 { size, komi, rules, result, black, white, moves:[{x,y,color}], setup:[{x,y,color}], comments:{} }
  //
  // SGF 是树：(;root;B[a](;W[b](;B[c])(;B[x])))。野狐棋谱每一步都嵌在下一步的
  // 括号里，主线 = 根 node 依次取第一个 child 的 node 串起来；其余 child 是变式。
  // 之前线性扫描把所有分支的 B/W 都算进主线，导致手数从真实两三百手膨胀到几千手。
  // 这里先真正建树，再沿第一个分支递归下主线。
  function parse(text) {
    var game = { size: 19, komi: 7.5, rules: 'Chinese', result: '', black: '', white: '', moves: [], setup: [], comments: {} };
    if (!text || typeof text !== 'string') return game;

    var pos = { i: 0 }, n = text.length;
    function skipWs() { while (pos.i < n && /\s/.test(text.charAt(pos.i))) pos.i++; }

    // 读一个 node：';' 后的所有 属性名[值...]，返回 {name,vals} 数组
    function readNode() {
      var props = [];
      skipWs();
      if (text.charAt(pos.i) !== ';') return props;
      pos.i++; // 吃掉 ';'
      while (pos.i < n) {
        skipWs();
        var c = text.charAt(pos.i);
        if (c === ';' || c === '(' || c === ')' || c === '[') break;
        var name = '';
        while (pos.i < n && /[A-Za-z]/.test(text.charAt(pos.i))) { name += text.charAt(pos.i); pos.i++; }
        if (!name) { pos.i++; continue; }
        skipWs();
        var vals = [];
        while (pos.i < n && text.charAt(pos.i) === '[') vals.push(readValue(text, pos));
        props.push({ name: name, vals: vals });
      }
      return props;
    }
    // 读一棵游戏树：'(' node+ tree* ')'，返回 {nodes:[props...], children:[tree...]}
    function readTree() {
      skipWs();
      if (text.charAt(pos.i) !== '(') return null;
      pos.i++; // 吃掉 '('
      var nodes = [], children = [], guard = 0;
      while (pos.i < n && guard++ < 200000) {
        skipWs();
        var c = text.charAt(pos.i);
        if (c === ')') { pos.i++; break; }
        if (c === ';') { nodes.push(readNode()); continue; }
        if (c === '(') { var ch = readTree(); if (ch) children.push(ch); continue; }
        pos.i++;
      }
      return { nodes: nodes, children: children };
    }

    var root = readTree();
    if (!root) return game;

    function consumeProps(props) {
      props.forEach(function (p) {
        applyProp(p.name, p.vals, game);
        if (p.name === 'AB' || p.name === 'AW' || p.name === 'AE') {
          p.vals.forEach(function (v) {
            var q = coordPair(v);
            if (q) game.setup.push({ x: q.x, y: q.y, color: p.name === 'AB' ? 1 : (p.name === 'AW' ? 2 : 0) });
          });
        } else if (p.name === 'B' || p.name === 'W') {
          p.vals.forEach(function (v) {
            var q = coordPair(v);
            game.moves.push(q ? { x: q.x, y: q.y, color: p.name === 'B' ? 1 : 2 }
                              : { x: -1, y: -1, color: p.name === 'B' ? 1 : 2 });
          });
        } else if (p.name === 'C') {
          p.vals.forEach(function (v) { game.comments[String(game.moves.length)] = v; });
        }
      });
    }
    // 主线：根树的 node 序列，然后不断进入第一个 child 的 node 序列
    var t = root, guard2 = 0;
    while (t && guard2++ < 200000) {
      (t.nodes || []).forEach(consumeProps);
      t = (t.children && t.children.length) ? t.children[0] : null;
    }
    return game;
  }

  function applyProp(name, vals, game) {
    var v = vals[0];
    if (name === 'SZ') { var s = parseInt(v, 10); if (s >= 5 && s <= 19) game.size = s; }
    else if (name === 'KM') {
      var k = parseFloat(v);
      if (isFinite(k)) {
        // 野狐方言：KM[375] 表示 3.75 子 = 7.5 目。绝对值>=200 先除 100，
        // 再对 .25/.75 子翻倍成目（与 fox.js normalize 一致）。
        if (Math.abs(k) >= 200) k = k / 100;
        if (Math.abs(k) <= 4 && /\.25$|\.75$/.test(String(k))) k = k * 2;
        game.komi = k;
      }
    }
    else if (name === 'RU') { game.rules = v || 'Chinese'; }
    else if (name === 'RE') { game.result = v || ''; }
    else if (name === 'PB') { game.black = v || ''; }
    else if (name === 'PW') { game.white = v || ''; }
  }

  // 生成 SGF
  // opts: { size, komi, rules, result, black, white, moves:[{x,y,color}], setup:[...] }
  function stringify(game) {
    var size = game.size || 19;
    var head = ['FF[4]', 'GM[1]', 'CA[UTF-8]', 'AP[WeiqiAssistant:1.0]'];
    head.push('SZ[' + size + ']');
    if (game.komi != null) head.push('KM[' + game.komi + ']');
    if (game.rules) head.push('RU[' + game.rules + ']');
    if (game.black) head.push('PB[' + esc(game.black) + ']');
    if (game.white) head.push('PW[' + esc(game.white) + ']');
    if (game.result) head.push('RE[' + esc(game.result) + ']');
    var s = '(' + ';' + head.join('');
    (game.setup || []).forEach(function (st) {
      if (st.x < 0) return;
      var tag = st.color === 1 ? 'AB' : (st.color === 2 ? 'AW' : 'AE');
      s += ';' + tag + '[' + sgfCoord(st.x) + sgfCoord(st.y) + ']';
    });
    (game.moves || []).forEach(function (m, idx) {
      var tag = m.color === 1 ? 'B' : 'W';
      var coord = (m.x < 0 || m.y < 0) ? 'tt' : (sgfCoord(m.x) + sgfCoord(m.y));
      s += ';' + tag + '[' + coord + ']';
      if (game.comments && game.comments[String(idx + 1)]) {
        s += 'C[' + esc(game.comments[String(idx + 1)]) + ']';
      }
    });
    return s + ')';
  }

  function esc(s) { return String(s).replace(/\\/g, '\\\\').replace(/\]/g, '\\]'); }

  // ---------- 内置示例棋谱 ----------
  function buildExamples() {
    var ex = [];
    // 示例1：19 路小目布局（带贴目）
    ex.push({
      name: '示例·星小目布局(19路)',
      size: 19, komi: 7.5,
      sgf: '(;FF[4]GM[1]SZ[19]KM[7.5]PB[示例黑]PW[示例白]RE[B+R];B[pd];W[dp];B[qp];W[dq];B[dd];W[qq];B[pq];W[oc];B[nc];W[qb];B[pc];W[qd];B[od];W[nc];B[kd];W[mk];B[ke];W[nd])'
    });
    // 示例2：13 路快速布局
    ex.push({
      name: '示例·13路快棋',
      size: 13, komi: 6.5,
      sgf: '(;FF[4]GM[1]SZ[13]KM[6.5]PB[示例黑]PW[示例白]RE[W+2.5];B[gc];W[mg];B[gm];W[cm];B[cg];W[ef];B[ge];W[kf];B[dk];W[gk];B[mi];W[fm])'
    });
    // 示例3：9 路入门对局
    ex.push({
      name: '示例·9路入门',
      size: 9, komi: 6.5,
      sgf: '(;FF[4]GM[1]SZ[9]KM[6.5]PB[示例黑]PW[示例白]RE[B+3.5];B[cc];W[gg];B[gc];W[cg];B[ce];W[ge];B[ec];W[dg];B[ee];W[fg];B[ef];W[df];B[ed])'
    });
    return ex;
  }

  window.SGF = {
    parse: parse,
    stringify: stringify,
    examples: buildExamples(),
    LETTERS: LETTERS
  };
})();
