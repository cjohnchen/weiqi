/*
 * 围棋规则引擎 —— 围棋助手
 * 纯逻辑，无渲染：落子合法性、气、提子、自杀、简单劫、悔棋、终局数子
 * 对外：window.GoBoard = { Engine, scoreSimple }
 *   Engine(size) 方法：
 *     reset(), get(x,y), setStone(x,y,color), play(x,y,color) -> {ok,error,captured}
 *     undo(), pass(), legal(x,y,color), liberties(x,y), snapshot(), loadMoves(moves,setup)
 *     currentColor, moves, captures{1,2}, ko
 *   scoreSimple(engine, komi) -> {black, white, result}  中国数子近似
 */
(function () {
  'use strict';

  var SIZE = 19;
  function Engine(size) {
    this.size = size || SIZE;
    this.reset();
  }

  Engine.prototype.reset = function () {
    var n = this.size;
    this.board = new Int8Array(n * n); // 0空 1黑 2白
    this.moves = [];        // {x,y,color,captured:[{x,y,color}],pass}
    this.captures = { 1: 0, 2: 0 }; // 各方被提子数
    this.ko = null;          // {x,y} 劫争禁点
    this.currentColor = 1;
  };

  Engine.prototype.idx = function (x, y) { return y * this.size + x; };
  Engine.prototype.inBoard = function (x, y) { return x >= 0 && y >= 0 && x < this.size && y < this.size; };
  Engine.prototype.get = function (x, y) { return this.inBoard(x, y) ? this.board[this.idx(x, y)] : -1; };
  Engine.prototype.setStone = function (x, y, c) { if (this.inBoard(x, y)) this.board[this.idx(x, y)] = c; };

  Engine.prototype.neighbors = function (x, y) {
    var r = [];
    if (y > 0) r.push([x, y - 1]);
    if (y < this.size - 1) r.push([x, y + 1]);
    if (x > 0) r.push([x - 1, y]);
    if (x < this.size - 1) r.push([x + 1, y]);
    return r;
  };

  // 找到 (x,y) 所在同色块与其气集合
  Engine.prototype.group = function (x, y) {
    var color = this.get(x, y);
    if (color === 0 || color === -1) return { stones: [], libs: 0 };
    var seen = {}, stack = [[x, y]], stones = [], libs = {};
    while (stack.length) {
      var p = stack.pop(), key = p[0] + ',' + p[1];
      if (seen[key]) continue;
      seen[key] = 1;
      if (this.get(p[0], p[1]) !== color) continue;
      stones.push({ x: p[0], y: p[1] });
      var nb = this.neighbors(p[0], p[1]);
      for (var i = 0; i < nb.length; i++) {
        var q = nb[i], v = this.get(q[0], q[1]);
        if (v === 0) libs[q[0] + ',' + q[1]] = { x: q[0], y: q[1] };
        else if (v === color && !seen[q[0] + ',' + q[1]]) stack.push(q);
      }
    }
    return { stones: stones, libs: Object.keys(libs).length, libSet: libs };
  };

  Engine.prototype.liberties = function (x, y) { return this.group(x, y).libs; };

  // 判断落子是否合法并模拟结果（不改棋盘）
  Engine.prototype.legal = function (x, y, color) {
    if (!this.inBoard(x, y)) return { ok: false, error: '越界' };
    if (this.get(x, y) !== 0) return { ok: false, error: '此处已有棋子' };
    if (this.ko && this.ko.x === x && this.ko.y === y) return { ok: false, error: '劫争，不能立即回提' };

    // 模拟落子
    this.setStone(x, y, color);
    var captured = [];
    var nb = this.neighbors(x, y);
    for (var i = 0; i < nb.length; i++) {
      var q = nb[i];
      if (this.get(q[0], q[1]) === (color === 1 ? 2 : 1)) {
        var g = this.group(q[0], q[1]);
        if (g.libs === 0) {
          var opp = color === 1 ? 2 : 1;
          for (var j = 0; j < g.stones.length; j++) {
            captured.push({ x: g.stones[j].x, y: g.stones[j].y, color: opp });
          }
        }
      }
    }
    // 提掉对方
    for (var k = 0; k < captured.length; k++) this.setStone(captured[k].x, captured[k].y, 0);
    // 自身气
    var mine = this.group(x, y);
    var suicide = (mine.libs === 0 && captured.length === 0);

    // 劫：只提一子，且落子后对方在被提点落子会立即提回本方一子 -> 简化为记录单点回提禁止
    this.setStone(x, y, 0);
    for (var m = 0; m < captured.length; m++) this.setStone(captured[m].x, captured[m].y, color === 1 ? 2 : 1);

    if (suicide) return { ok: false, error: '自杀手，不能落子' };
    var ko = null;
    if (captured.length === 1) ko = { x: captured[0].x, y: captured[0].y };
    return { ok: true, captured: captured, ko: ko };
  };

  // 实际落子
  Engine.prototype.play = function (x, y, color) {
    color = color || this.currentColor;
    var res = this.legal(x, y, color);
    if (!res.ok) return res;
    this.setStone(x, y, color);
    for (var i = 0; i < res.captured.length; i++) {
      var c = res.captured[i];
      this.setStone(c.x, c.y, 0);
      this.captures[color]++;
    }
    this.moves.push({ x: x, y: y, color: color, captured: res.captured, pass: false });
    this.ko = res.ko;
    this.currentColor = color === 1 ? 2 : 1;
    return { ok: true, captured: res.captured };
  };

  Engine.prototype.pass = function () {
    this.moves.push({ x: -1, y: -1, color: this.currentColor, captured: [], pass: true });
    this.ko = null;
    this.currentColor = this.currentColor === 1 ? 2 : 1;
    return { ok: true, pass: true };
  };

  Engine.prototype.undo = function () {
    var last = this.moves.pop();
    if (!last) return false;
    if (last.pass) { this.currentColor = last.color; this.ko = null; return true; }
    // 恢复被提子
    for (var i = 0; i < last.captured.length; i++) {
      var c = last.captured[i];
      this.setStone(c.x, c.y, c.color);
      this.captures[last.color]--;
    }
    this.setStone(last.x, last.y, 0);
    this.currentColor = last.color;
    // 重建 ko：上一步的 ko 等于本步落子点（因为本步提子形成劫）
    var prev = this.moves[this.moves.length - 1];
    this.ko = prev && !prev.pass && prev.captured.length === 1
      ? { x: prev.x, y: prev.y } : null;
    return true;
  };

  Engine.prototype.snapshot = function () {
    return {
      board: Array.prototype.slice.call(this.board),
      moves: this.moves.slice(),
      captures: { 1: this.captures[1], 2: this.captures[2] },
      ko: this.ko,
      currentColor: this.currentColor
    };
  };

  // 从棋谱加载（setup + moves），跳过非法着法
  Engine.prototype.loadMoves = function (moves, setup) {
    this.reset();
    (setup || []).forEach(function (s) { if (s.x >= 0) this.setStone(s.x, s.y, s.color); }, this);
    (moves || []).forEach(function (m) {
      if (m.x < 0 || m.y < 0) this.pass();
      else {
        var r = this.play(m.x, m.y, m.color);
        if (!r.ok) this.play(m.x, m.y, m.color === 1 ? 2 : 1); // 颜色异常时兜底
      }
    }, this);
  };

  // 简易中国数子：近似，返还需额外贴目配对，实际由用户目数微调。此处给"子+空"近似。
  function scoreSimple(engine, komi) {
    var n = engine.size, black = 0, white = 0;
    var owner = new Int8Array(n * n); // 1黑 2白 0未定
    // 用边界泛洪：从Empty区域出发，看邻接地色；含双方则中立
    var vis = new Uint8Array(n * n);
    function flood(sx, sy) {
      var stack = [[sx, sy]], region = [], touch = {};
      vis[sy * n + sx] = 1;
      while (stack.length) {
        var p = stack.pop(); region.push(p);
        var nb = engine.neighbors(p[0], p[1]);
        for (var i = 0; i < nb.length; i++) {
          var q = nb[i], v = engine.get(q[0], q[1]), k = q[1] * n + q[0];
          if (v === 0 && !vis[k]) { vis[k] = 1; stack.push(q); }
          else if (v === 1 || v === 2) touch[v] = 1;
        }
      }
      var own = touch[1] && !touch[2] ? 1 : (touch[2] && !touch[1] ? 2 : 0);
      return { region: region, owner: own };
    }
    for (var y = 0; y < n; y++) for (var x = 0; x < n; x++) {
      if (engine.get(x, y) === 1) black++;
      else if (engine.get(x, y) === 2) white++;
      else if (!vis[y * n + x]) {
        var f = flood(x, y);
        if (f.owner === 1) black += f.region.length;
        else if (f.owner === 2) white += f.region.length;
      }
    }
    var diff = black - white - (komi || 7.5);
    return {
      black: black, white: white, komi: komi || 7.5,
      result: Math.abs(diff) < 0.01 ? '和棋' : (diff > 0 ? '黑胜 ' + diff.toFixed(1) + ' 子' : '白胜 ' + (-diff).toFixed(1) + ' 子')
    };
  }

  window.GoBoard = { Engine: Engine, scoreSimple: scoreSimple };
})();
