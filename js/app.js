/*
 * 围棋助手 —— 主逻辑
 * 依赖：SGF, GoBoard, Zhizi, Ku, socket.io
 */
(function () {
  'use strict';

  var engine = new GoBoard.Engine(19);
  var currentKifuId = null;
  var komi = 7.5;
  var size = 19;
  var showHints = [];       // 当前局面的候选点（完整数据）；棋盘只画前 6 个
  var selectedCand = -1;    // 当前选中看后续的候选下标
  var pvMoves = [];         // 选中候选的后续变化（半透明棋子）
  var pickSeq = 0;          // 用户点选候选的代号：在途分析返回时据此判断是否清掉用户刚选的变化
  var lastAnalysis = null;
  var busy = false;
  var CN_NUM = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十']; // 棋盘候选点中文序号
  var reviewTimer = null;   // 复盘翻手自动提示的防抖定时器
  var reviewSeq = 0;        // 翻手代号：每次导航+1，作废更早排队的自动分析
  var analysisSeq = 0;      // 分析请求序号，丢弃过期结果，避免快速翻手时旧结果覆盖新局面
  var deepOn = false;       // 智子持续研究进行中（不限时间/访问，换手不停，直到按停止）
  var deepCtl = null;       // 当前持续研究的控制器 { cancel, promise }
  var deepSeq = 0;          // 研究会话代号：停止或切换局面后作废旧回调
  var pendingDeep = false;  // 忙时点了启动：等当前分析结束后自动启动
  var deepPaintAt = 0;      // UI 刷新节流时间戳
  var deepSig = '';         // 候选顺序签名：没变就原地更新数字，不重建列表（避免打断点击）
  // 棋谱浏览：allMoves 保存完整手序，viewIdx = 当前显示到第几手（0..allMoves.length）
  // viewIdx === -1 表示"实时对弈模式"（跟随 engine.moves）
  var allMoves = [];
  var viewIdx = -1;
  var gameSetup = [];
  var badMoves = [];   // 复盘问题手 [{x,y,loss,moveNo,color}]
  var showTrueNext = false; // 是否显示「真正的下一手」金色三角（与 AI 候选对比）
  var playerNames = { black: '', white: '' }; // 当前棋谱的黑白棋手名（有则显示在棋盘上方黑白处）
  var lossData = [];        // 超级鹰眼逐手损失 [{moveNo,winLoss,scoreLoss,coord,color}]
  var heatHidden = false;   // 用户点了棋盘下方「清除」：只隐藏棋盘上的问题手标记，鹰眼数据/柱状图继续保留
  var pendingTap = null;    // 对弈双击落子：第一次点击的交叉点（棋盘上画虚线圈预览）
  var pendingTapTimer = null;
  var lossMode = 'win';     // 柱状图模式：win=胜率损失 / score=目数损失
  var liveSyncedOnce = false; // 弈客直播首次同步后才切到棋盘页，后续新手不打断当前页
  var canvas = document.getElementById('board');
  var ctx = canvas.getContext('2d');

  function $(id) { return document.getElementById(id); }
  var LETTERS = 'ABCDEFGHJKLMNOPQRSTUVWXYZ'; // 跳过 I，与 SGF/GTP 一致
  // GTP 坐标（如 D4 / Q16 / pass）→ 内部 {x,y}；pv 用得上
  function gtpToXY(s, n) {
    s = String(s || '').trim().toUpperCase();
    if (!s || s === 'PASS' || s === 'TT') return { x: -1, y: -1 };
    var x = LETTERS.indexOf(s.charAt(0));
    var y = n - (parseInt(s.slice(1), 10) || 0);
    if (x < 0 || y < 0 || y >= n) return { x: -1, y: -1 };
    return { x: x, y: y };
  }
  function toast(msg, ms) {
    var t = $('toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(t._timer); t._timer = setTimeout(function () { t.classList.remove('show'); }, ms || 2200);
  }

  // ---------- 棋盘渲染 ----------
  function resizeCanvas() {
    var wrap = canvas.parentElement;
    var w = Math.max(280, Math.min(wrap.clientWidth, 560));
    var dpr = window.devicePixelRatio || 1;
    canvas.style.width = w + 'px';
    canvas.style.height = w + 'px';
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(w * dpr);
    // 热力层与主棋盘必须同尺寸且绝对定位叠放，否则问题手圈错位 / 木色空白顶歪棋盘
    var heat = document.getElementById('heat-layer');
    if (heat) {
      heat.style.width = w + 'px'; heat.style.height = w + 'px';
      heat.width = Math.round(w * dpr); heat.height = Math.round(w * dpr);
      if (window.Viz && badMoves && badMoves.length && !heatHidden) Viz.heat(heat, engine, badMoves);
    }
    var hint = document.getElementById('hint-layer');
    if (hint) { hint.style.width = w + 'px'; hint.style.height = w + 'px'; }
    draw();
  }

  // 按浏览游标生成"显示用棋盘"：实时模式直接用 engine，浏览模式重放前 viewIdx 手
  function viewBoard() {
    if (viewIdx < 0) return engine;
    var b = new GoBoard.Engine(size);
    (gameSetup || []).forEach(function (s) { if (s.x >= 0) b.setStone(s.x, s.y, s.color); });
    var seq = allMoves.slice(0, viewIdx);
    seq.forEach(function (m) {
      if (m.x < 0 || m.y < 0) { b.pass(); return; }
      var r = b.play(m.x, m.y, m.color);
      if (!r.ok) b.play(m.x, m.y, m.color === 1 ? 2 : 1);
    });
    return b;
  }

  // 木纹棋盘背景（榧木渐变 + 波浪木纹 + 网格 + 星位 + 暗角），离屏缓存，仅在尺寸/路数变化时重建
  var _bgCache = null;
  function boardBackground(W, n, pad, step) {
    if (_bgCache && _bgCache.w === W && _bgCache.n === n) return _bgCache.c;
    var c = document.createElement('canvas'); c.width = W; c.height = W;
    var g = c.getContext('2d');
    var base = g.createLinearGradient(0, 0, W * .35, W);
    base.addColorStop(0, '#eac791'); base.addColorStop(.48, '#d9a963'); base.addColorStop(1, '#c5914c');
    g.fillStyle = base; g.fillRect(0, 0, W, W);
    // 深浅横向木纹，带轻微正弦弯曲，避免机械直线
    g.lineWidth = Math.max(1, W / 900);
    for (var k = 0; k < 48; k++) {
      var yy = (k + .5) * W / 48;
      var amp = (W / 560) * (1.5 + (k % 5));
      g.strokeStyle = 'rgba(118,70,24,' + (k % 3 === 0 ? .11 : .055) + ')';
      g.beginPath();
      for (var xx = 0; xx <= W + 1; xx += W / 26) {
        var wy = yy + Math.sin(xx / W * Math.PI * (2 + k % 3) + k) * amp;
        if (xx === 0) g.moveTo(xx, wy); else g.lineTo(xx, wy);
      }
      g.stroke();
    }
    // 亮纹
    g.strokeStyle = 'rgba(255,242,214,.10)'; g.lineWidth = Math.max(1, W / 1100);
    for (var k2 = 0; k2 < 20; k2++) {
      var y2 = (k2 + .3) * W / 20;
      g.beginPath(); g.moveTo(0, y2); g.lineTo(W, y2 + (k2 % 2 ? 2 : -2)); g.stroke();
    }
    // 网格
    g.strokeStyle = '#4a3418'; g.lineWidth = Math.max(1, W / 560);
    for (var i = 0; i < n; i++) {
      g.beginPath(); g.moveTo(pad, pad + i * step); g.lineTo(pad + (n - 1) * step, pad + i * step); g.stroke();
      g.beginPath(); g.moveTo(pad + i * step, pad); g.lineTo(pad + i * step, pad + (n - 1) * step); g.stroke();
    }
    // 星位
    var stars = n === 19 ? [[3,3],[9,3],[15,3],[3,9],[9,9],[15,9],[3,15],[9,15],[15,15]]
      : n === 13 ? [[3,3],[6,3],[9,3],[3,6],[6,6],[9,6],[3,9],[6,9],[9,9]]
      : [[2,2],[4,2],[6,2],[2,4],[4,4],[6,4],[2,6],[4,6],[6,6]];
    g.fillStyle = '#3a2c18';
    stars.forEach(function (st) { g.beginPath(); g.arc(pad + st[0] * step, pad + st[1] * step, Math.max(2, step * 0.1), 0, 7); g.fill(); });
    // 四角暗角，木板的厚重感
    var vig = g.createRadialGradient(W / 2, W / 2, W * .32, W / 2, W / 2, W * .74);
    vig.addColorStop(0, 'rgba(0,0,0,0)'); vig.addColorStop(1, 'rgba(70,38,4,.16)');
    g.fillStyle = vig; g.fillRect(0, 0, W, W);
    _bgCache = { w: W, n: n, c: c };
    return c;
  }

  function draw() {
    var W = canvas.width, n = size;
    var pad = W * 0.055;
    var step = (W - pad * 2) / (n - 1);
    var R = Math.max(4, step * 0.46);
    var vb = viewBoard();
    ctx.clearRect(0, 0, W, W);
    // 木纹棋盘底（含网格、星位、暗角）离屏缓存：尺寸不变时复用，持续研究高频重绘不掉帧
    ctx.drawImage(boardBackground(W, n, pad, step), 0, 0);

    // 棋子：立体云子质感（投影 + 釉面主体 + 底部反光 + 左上高光 + 边缘暗环）
    for (var y = 0; y < n; y++) for (var x = 0; x < n; x++) {
      var v = vb.get(x, y);
      if (!v) continue;
      var cx = pad + x * step, cy = pad + y * step;
      var sh = R * 0.11;
      // 落在木纹上的柔和投影
      ctx.fillStyle = 'rgba(45,24,4,.30)';
      ctx.beginPath(); ctx.arc(cx + sh, cy + sh, R * 0.98, 0, 7); ctx.fill();
      // 主体：偏左上的高光 → 边缘渐暗，黑子带冷灰泽、白子带象牙暖色
      var grad = ctx.createRadialGradient(cx - R * .32, cy - R * .36, R * .06, cx + R * .07, cy + R * .09, R * 1.08);
      if (v === 1) {
        grad.addColorStop(0, '#73777b'); grad.addColorStop(.26, '#32363a');
        grad.addColorStop(.70, '#121517'); grad.addColorStop(1, '#050607');
      } else {
        grad.addColorStop(0, '#ffffff'); grad.addColorStop(.34, '#f7f4ec');
        grad.addColorStop(.74, '#dfd9ca'); grad.addColorStop(1, '#b6ae9c');
      }
      ctx.fillStyle = grad;
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, 7); ctx.fill();
      // 底部环境反光（云子釉面的通透感）
      ctx.save();
      ctx.beginPath(); ctx.arc(cx, cy, R * .95, 0, 7); ctx.clip();
      var under = ctx.createLinearGradient(cx, cy + R * .15, cx, cy + R);
      under.addColorStop(0, 'rgba(0,0,0,0)');
      under.addColorStop(1, v === 1 ? 'rgba(150,165,190,.30)' : 'rgba(150,135,105,.28)');
      ctx.fillStyle = under; ctx.fillRect(cx - R, cy, R * 2, R);
      ctx.restore();
      // 边缘暗环
      ctx.strokeStyle = v === 1 ? 'rgba(0,0,0,.55)' : 'rgba(96,84,62,.42)';
      ctx.lineWidth = Math.max(1, R * .06);
      ctx.beginPath(); ctx.arc(cx, cy, R * .97, 0, 7); ctx.stroke();
      // 左上高光点
      ctx.save();
      ctx.translate(cx - R * .33, cy - R * .40); ctx.rotate(-Math.PI / 6);
      var hg = ctx.createRadialGradient(0, 0, 0, 0, 0, R * .44);
      hg.addColorStop(0, v === 1 ? 'rgba(255,255,255,.45)' : 'rgba(255,255,255,.95)');
      hg.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = hg;
      ctx.beginPath(); ctx.ellipse(0, 0, R * .44, R * .26, 0, 0, 7); ctx.fill();
      ctx.restore();
    }
    // 最后一手标记：画在棋子之上，白衬 + 红环，黑白子上都清晰
    var last = vb.moves[vb.moves.length - 1];
    if (last && !last.pass) {
      var lx = pad + last.x * step, ly = pad + last.y * step;
      ctx.strokeStyle = 'rgba(255,255,255,.80)'; ctx.lineWidth = Math.max(2.5, W / 210);
      ctx.beginPath(); ctx.arc(lx, ly, R * .58, 0, 7); ctx.stroke();
      ctx.strokeStyle = '#d8302e'; ctx.lineWidth = Math.max(1.6, W / 300);
      ctx.beginPath(); ctx.arc(lx, ly, R * .58, 0, 7); ctx.stroke();
    }
    // 候选点标记：与好学堂一致，棋盘上带中文序号的可选候选点（只要前五位）
    var drawN = Math.min(showHints.length, 5);
    for (var hi = 0; hi < drawN; hi++) {
      var h = showHints[hi];
      if (!h || h.x < 0) continue;
      var hx = pad + h.x * step, hy = pad + h.y * step;
      var selected = hi === selectedCand;
      var best = hi === 0;
      ctx.lineWidth = Math.max(2, W / 250);
      if (best) ctx.strokeStyle = '#e83030';
      else if (selected) ctx.strokeStyle = '#0b9e78';
      else ctx.strokeStyle = '#2b6cff';
      ctx.beginPath(); ctx.arc(hx, hy, R * 0.92, 0, 7); ctx.stroke();
      // 序号标签：最佳红实底，其余白底描边，选中绿底
      var labR = Math.max(8, R * 0.62);
      ctx.beginPath(); ctx.arc(hx, hy, labR, 0, 7);
      ctx.fillStyle = best ? '#e83030' : (selected ? '#0b9e78' : '#ffffff');
      ctx.fill();
      if (!best && !selected) { ctx.lineWidth = 1.5; ctx.strokeStyle = '#2b6cff'; ctx.stroke(); }
      ctx.fillStyle = (best || selected) ? '#fff' : '#2b6cff';
      // 好学堂风格：棋盘上用中文「一二三四五」；候选分析列表里仍用阿拉伯数字
      ctx.font = 'bold ' + Math.round(labR * 1.1) + 'px "PingFang SC","Microsoft YaHei",sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(CN_NUM[hi] || String(hi + 1), hx, hy + 0.5);
    }
    // 选中候选的后续变化：半透明棋子 + 手数，直观"看怎么下"
    if (pvMoves.length) {
      pvMoves.forEach(function (m, pi) {
        if (m.x < 0 || m.x >= n || m.y < 0 || m.y >= n) return;
        var vx = pad + m.x * step, vy = pad + m.y * step;
        ctx.save(); ctx.globalAlpha = 0.5;
        var gr = ctx.createRadialGradient(vx - R * .3, vy - R * .3, R * .1, vx, vy, R * .9);
        if (m.color === 1) { gr.addColorStop(0, '#5a5a5a'); gr.addColorStop(1, '#0d0d0d'); }
        else { gr.addColorStop(0, '#fff'); gr.addColorStop(1, '#d8d8d8'); }
        ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(vx, vy, R * .9, 0, 7); ctx.fill();
        ctx.restore();
        ctx.fillStyle = m.color === 1 ? '#fff' : '#111';
        ctx.font = 'bold ' + Math.round(R * 0.95) + 'px sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(String(pi + 1), vx, vy + 0.5);
      });
    }
    // 对弈双击落子：第一次点击的落点预览（虚线圈），再点同一处即落子
    if (pendingTap && viewIdx < 0) {
      var qx = pad + pendingTap.x * step, qy = pad + pendingTap.y * step;
      ctx.save();
      ctx.beginPath(); ctx.arc(qx, qy, R * 0.95, 0, 7);
      ctx.fillStyle = 'rgba(43,108,255,.16)'; ctx.fill();
      ctx.setLineDash([Math.max(2, R * 0.28), Math.max(2, R * 0.2)]);
      ctx.lineWidth = Math.max(1.6, W / 300);
      ctx.strokeStyle = '#2b6cff'; ctx.stroke();
      ctx.restore();
    }
    // 真正的下一手：金色三角，尖端指向棋谱里实际要下的交叉点，与 AI 候选（中文序号圈）现场对比。
    // 仅在复盘中间手（0 <= viewIdx < total）显示；实时模式与终局没有「下一手」，不画。
    if (showTrueNext && viewIdx >= 0 && viewIdx < allMoves.length) {
      var nm = allMoves[viewIdx];
      if (nm && nm.x >= 0 && nm.y >= 0 && nm.x < n && nm.y < n) {
        var gx = pad + nm.x * step, gy = pad + nm.y * step;
        // 是否与 AI 前二选（候选一、候选二）重合；与三~五选重合不算
        var inCand = false;
        var cn = Math.min(showHints.length, 2);
        for (var ci = 0; ci < cn; ci++) {
          var h0 = showHints[ci];
          if (h0 && h0.x === nm.x && h0.y === nm.y) { inCand = true; break; }
        }
        if (inCand) {
          // 与前二选重合：保持原来的金色三角（落点上方，尖端朝下指向落点）
          var tw = R * 0.62, top = gy - R * 1.65, tip = gy - R * 0.78;
          ctx.save();
          ctx.lineJoin = 'round';
          ctx.beginPath();
          ctx.moveTo(gx - tw, top); ctx.lineTo(gx + tw, top); ctx.lineTo(gx, tip);
          ctx.closePath();
          ctx.fillStyle = '#f5a623'; ctx.fill();
          ctx.lineWidth = Math.max(1.6, W / 280); ctx.strokeStyle = 'rgba(255,255,255,.95)'; ctx.stroke();
          ctx.restore();
        } else {
          // 不在前二选内（含三~五选或完全不在候选）：直接在该处画棋子（实战下一手，黑/白按该手颜色），内部加一个金色三角
          var sgrad = ctx.createRadialGradient(gx - R * .32, gy - R * .36, R * .06, gx + R * .07, gy + R * .09, R * 1.06);
          if (nm.color === 1) {
            sgrad.addColorStop(0, '#73777b'); sgrad.addColorStop(.26, '#32363a');
            sgrad.addColorStop(.70, '#121517'); sgrad.addColorStop(1, '#050607');
          } else {
            sgrad.addColorStop(0, '#ffffff'); sgrad.addColorStop(.34, '#f7f4ec');
            sgrad.addColorStop(.74, '#dfd9ca'); sgrad.addColorStop(1, '#b6ae9c');
          }
          ctx.save();
          ctx.beginPath(); ctx.arc(gx, gy, R * 0.96, 0, 7);
          ctx.fillStyle = sgrad; ctx.fill();
          ctx.lineWidth = Math.max(1, R * 0.055);
          ctx.strokeStyle = nm.color === 1 ? 'rgba(0,0,0,.5)' : 'rgba(96,84,62,.45)';
          ctx.stroke();
          // 内部三角（尖端朝上）
          var tt = R * 0.40;
          ctx.lineJoin = 'round';
          ctx.beginPath();
          ctx.moveTo(gx, gy - tt);
          ctx.lineTo(gx + tt * 0.95, gy + tt * 0.72);
          ctx.lineTo(gx - tt * 0.95, gy + tt * 0.72);
          ctx.closePath();
          ctx.fillStyle = '#f5a623'; ctx.fill();
          ctx.lineWidth = Math.max(1.2, W / 320); ctx.strokeStyle = 'rgba(255,255,255,.95)'; ctx.stroke();
          ctx.restore();
        }
      }
    }
  }

  function eventPos(e) {
    var rect = canvas.getBoundingClientRect();
    var t = (e.touches && e.touches[0]) || (e.changedTouches && e.changedTouches[0]) || e;
    var px = (t.clientX - rect.left) / rect.width;
    var py = (t.clientY - rect.top) / rect.height;
    var pad = 0.055;
    var x = Math.round((px - pad) / (1 - 2 * pad) * (size - 1));
    var y = Math.round((py - pad) / (1 - 2 * pad) * (size - 1));
    return { x: x, y: y, px: px, py: py };
  }

  function onBoardTap(e) {
    var p = eventPos(e);
    var inBoard = !(p.x < 0 || p.y < 0 || p.x >= size || p.y >= size);
    // 复盘浏览时：点候选点看变化；点左下角=后退一手、右下角=前进一手；其它位置不落子
    if (viewIdx >= 0) {
      if (inBoard) {
        var tapN = Math.min(showHints.length, 5);
        for (var ci = 0; ci < tapN; ci++) {
          var ch = showHints[ci];
          if (ch && ch.x >= 0 && ch.x === p.x && ch.y === p.y) {
            selectCandidate(ch, ci);
            toast('第 ' + (ci + 1) + ' 选点：' + (LETTERS[ch.x] + (size - ch.y)) + '，已显示后续变化', 1600);
            return;
          }
        }
      }
      // 问题手热力点可直接点击：跳到该手之前，看看当时更好的下法
      // 热力层 pointer-events:none，点击穿透到棋盘，因此在这里按坐标命中
      // 仅在热力图可见时命中，避免影响正常对弈落子；智子研究中也能点（会跳到该手前继续研究）
      var heatVisible = $('heat-legend') && $('heat-legend').style.display !== 'none';
      if (inBoard && badMoves.length && heatVisible && (deepOn || !busy)) {
        for (var bi = 0; bi < badMoves.length; bi++) {
          var bm = badMoves[bi];
          if (bm.x === p.x && bm.y === p.y) {
            var target = Math.max(0, bm.moveNo - 1);
            gotoMove(target);
            if (!$('chk-autoreview') || !$('chk-autoreview').checked) {
              clearTimeout(reviewTimer); analyzeHere();
            }
            toast('第 ' + bm.moveNo + ' 手失误，已回到该手前，正在分析正确着法', 2400);
            return;
          }
        }
      }
      // 棋盘左下角 = 后退一手；右下角 = 前进一手（用棋盘内相对坐标判断，底部 1/3 区域左右分半）
      if (p.py >= 0.68) {
        if (p.px <= 0.5) {
          var tp = Math.max(0, viewIdx - 1);
          if (tp === viewIdx) { toast('已经是第一手了', 900); return; }
          gotoMove(tp);
          toast('◀ 后退一手（第 ' + tp + ' 手）', 900);
          return;
        }
        var tn = Math.min(allMoves.length, viewIdx + 1);
        if (tn === viewIdx) { toast('已经是最后一手了', 900); return; }
        gotoMove(tn);
        toast('前进一手（第 ' + tn + ' 手）▶', 900);
        return;
      }
      return;
    }
    if (!inBoard) return;
    // 问题手热力点可直接点击（实时局面下同样生效）
    var heatVisible2 = $('heat-legend') && $('heat-legend').style.display !== 'none';
    if (badMoves.length && heatVisible2 && (deepOn || !busy)) {
      for (var bj = 0; bj < badMoves.length; bj++) {
        var bm2 = badMoves[bj];
        if (bm2.x === p.x && bm2.y === p.y) {
          gotoMove(Math.max(0, bm2.moveNo - 1));
          if (!$('chk-autoreview') || !$('chk-autoreview').checked) {
            clearTimeout(reviewTimer); analyzeHere();
          }
          toast('第 ' + bm2.moveNo + ' 手失误，已回到该手前，正在分析正确着法', 2400);
          return;
        }
      }
    }
    if (busy) { toast(deepOn ? '智子研究中，点「停止智子」结束' : 'AI 正在思考…'); return; }
    // 对弈：同一交叉点连按两下才落子（先点一下出虚线圈预览，再点同一处落子）
    var now = Date.now();
    if (pendingTap && pendingTap.x === p.x && pendingTap.y === p.y && now - pendingTap.t <= 600) {
      clearTimeout(pendingTapTimer); pendingTap = null;
      var color = engine.currentColor;
      if ($('chk-playwhite').checked) color = engine.moves.length % 2 === 0 ? 2 : 1;
      var res = engine.play(p.x, p.y, color);
      if (!res.ok) { toast(res.error); draw(); return; }
      showHints = [];
      refreshUI();
      saveCurrent();
      if ($('chk-auto').checked && !engine.moves[engine.moves.length - 1].pass && engine.currentColor === humanColor()) {
        // 轮到 AI（当前行棋方不是人类）
        aiMove();
      }
      return;
    }
    pendingTap = { x: p.x, y: p.y, t: now };
    draw();
    toast('再按一下同一位置落子（' + LETTERS[p.x] + (size - p.y) + '）', 1100);
    clearTimeout(pendingTapTimer);
    pendingTapTimer = setTimeout(function () {
      if (pendingTap && pendingTap.x === p.x && pendingTap.y === p.y && Date.now() - pendingTap.t >= 600) {
        pendingTap = null; draw();
      }
    }, 1500);
  }
  function humanColor() { return $('chk-playwhite').checked ? 2 : 1; }
  canvas.addEventListener('click', onBoardTap);

  // ---------- UI ----------
  function refreshUI() {
    pendingTap = null;
    var vb = viewBoard();
    draw();
    var turn = vb.currentColor;
    var shown = viewIdx < 0 ? engine.moves.length : viewIdx;
    $('turn-info').textContent = (turn === 1 ? '黑方' : '白方') + '行棋';
    $('move-info').textContent = '第 ' + shown + ' 手' + (viewIdx >= 0 ? ' / ' + allMoves.length : '');
    $('cap-black').textContent = '提 ' + vb.captures[1];
    $('cap-white').textContent = '提 ' + vb.captures[2];
    var nb = $('name-black'), nw = $('name-white');
    if (nb) { nb.textContent = playerNames.black || ''; nb.style.display = playerNames.black ? '' : 'none'; }
    if (nw) { nw.textContent = playerNames.white || ''; nw.style.display = playerNames.white ? '' : 'none'; }
    $('p-black').classList.toggle('active', turn === 1);
    $('p-white').classList.toggle('active', turn === 2);
    $('chk-playwhite').disabled = engine.moves.length > 0;
    updateNav();
  }

  // 同步棋谱导航条的进度与按钮
  function updateNav() {
    var total = allMoves.length;
    var cur = viewIdx < 0 ? total : viewIdx;
    var range = $('nav-range');
    if (!range) return;
    range.max = String(total);
    range.value = String(cur);
    $('nav-pos').textContent = cur + ' / ' + total;
    $('nav-first').disabled = $('nav-prev').disabled = (cur <= 0);
    $('nav-next').disabled = $('nav-last').disabled = (cur >= total);
  }

  // 跳到指定手；-1 回到实时对弈
  function gotoMove(idx) {
    var total = allMoves.length;
    if (idx < 0) { viewIdx = -1; }
    else { viewIdx = Math.max(0, Math.min(total, idx)); }
    showHints = []; clearVariation();
    analysisSeq++; // 作废任何在途分析，避免旧结果落到新局面
    // 旧局面的候选列表立即作废，避免新分析还没返回时误点旧候选（变化随后被新结果清掉）
    if ($('cand-list')) {
      var ar = $('chk-autoreview');
      if (viewIdx >= 0 && ar && ar.checked) $('cand-list').innerHTML = '<div class="tip" style="padding:4px 0">正在分析当前局面…</div>';
      else Viz.candidates($('cand-list'), null, size);
    }
    refreshUI();
    renderLossChart();   // 柱状图上的当前手标记跟随跳转
    if (deepOn) followDeep(); // 智子研究中：换手不停止，在新局面继续研究
    else scheduleAutoReview(); // 复盘浏览且开关开启时，自动分析当前局面（防抖）
  }

  // 复盘翻手自动提示：开启后每停在一手就分析当前局面；拖动进度条时用防抖只分析最后一次
  function scheduleAutoReview() {
    var sw = $('chk-autoreview');
    clearTimeout(reviewTimer);
    var gen = ++reviewSeq;
    if (!sw || !sw.checked || viewIdx < 0 || deepOn) return;
    reviewTimer = setTimeout(function () {
      if (gen !== reviewSeq || viewIdx < 0 || !$('chk-autoreview').checked) return;
      if (busy) { scheduleAutoReview(); return; } // 上一手还在分析，稍后重试（不在分析中打断）
      analyzeHere();
    }, 320);
  }

  function newGame(sz, km) {
    if (deepOn) stopDeep(false);
    size = sz || parseInt($('sel-size').value, 10) || 19;
    komi = km != null ? km : parseFloat($('inp-komi').value) || 7.5;
    engine = new GoBoard.Engine(size);
    allMoves = []; viewIdx = -1; gameSetup = []; badMoves = []; lossData = []; lastCurveVals = null; heatHidden = false; playerNames = { black: '', white: '' };
    if ($('chk-playwhite').checked) {
      // AI 执黑，先落一子
      aiMove(true);
    }
    showHints = []; lastAnalysis = null; clearVariation();
    refreshUI();
    $('analysis-text').textContent = '新局已开始。点「AI 应手」或「提示」开始分析。';
    $('chart').innerHTML = ''; $('cand-list').innerHTML = '';
    $('curve-wrap').style.display = 'none'; $('heat-legend').style.display = 'none';
    if (window.Viz) Viz.clearHeat($('heat-layer'));
    toast('新局已开始（' + size + ' 路）');
  }

  function saveCurrent() {
    if (!currentKifuId) currentKifuId = Ku.nextId();
    var game = {
      size: size, komi: komi, rules: 'Chinese', result: '',
      black: playerNames.black || '我', white: playerNames.white || 'AI',
      moves: engine.moves.map(function (m) { return { x: m.x, y: m.y, color: m.color }; }),
      setup: [], comments: {}
    };
    var existing = Ku.get(currentKifuId);
    var kifu = {
      id: currentKifuId, name: existing ? existing.name : ('对局 ' + new Date().toLocaleString('zh-CN', { hour12: false })),
      size: size, komi: komi, rules: 'Chinese', result: '', black: playerNames.black || '我', white: playerNames.white || 'AI',
      moves: game.moves, setup: [], comments: {}, sgf: SGF.stringify(game)
    };
    Ku.save(kifu);
    renderKifuList();
  }

  function loadKifu(id) {
    var k = Ku.get(id);
    if (!k) return;
    if (deepOn) stopDeep(false);
    currentKifuId = k.id;
    size = k.size || 19; komi = k.komi != null ? k.komi : 7.5;
    $('sel-size').value = String(size); $('inp-komi').value = String(komi);
    engine = new GoBoard.Engine(size);
    engine.loadMoves(k.moves, k.setup);
    allMoves = (k.moves || []).map(function (m) { return { x: m.x, y: m.y, color: m.color, pass: m.x < 0 || m.y < 0 }; });
    gameSetup = (k.setup || []).slice();
    viewIdx = allMoves.length; // 浏览模式，先看终局，可往前拖
    playerNames = { black: k.black || '', white: k.white || '' }; // 有棋手名就显示在棋盘上方黑白处
    badMoves = []; lossData = []; lastCurveVals = null; heatHidden = false;
    showHints = []; lastAnalysis = null; clearVariation();
    $('chart').innerHTML = ''; $('cand-list').innerHTML = ''; $('badmove-list').innerHTML = '';
    renderLossChart(); // 无数据时显示超级鹰眼空态与「开始鹰眼分析」按钮
    $('curve-wrap').style.display = 'none'; $('heat-legend').style.display = 'none';
    if (window.Viz) Viz.clearHeat($('heat-layer'));
    refreshUI();
    switchTab('play');
    toast('已载入：' + k.name + '（拖动进度条复盘，共 ' + allMoves.length + ' 手）');
    scheduleAutoReview();
  }

  function renderKifuList() {
    var list = Ku.list(), box = $('kifu-list');
    if (!list.length) { box.innerHTML = '<div class="kifu-sub" style="padding:12px">暂无棋谱，点「载入示例」或「保存棋谱」。</div>'; return; }
    box.innerHTML = '';
    list.forEach(function (k) {
      var item = document.createElement('div'); item.className = 'kifu-item';
      var meta = document.createElement('div'); meta.className = 'kifu-meta';
      meta.innerHTML = '<div class="kifu-name"></div><div class="kifu-sub">' + k.size + '路 · ' + k.moves + '手 · ' + (k.result || '对局') + '</div>';
      meta.querySelector('.kifu-name').textContent = k.name;
      meta.onclick = function () { loadKifu(k.id); };
      var del = document.createElement('button'); del.className = 'kifu-del'; del.textContent = '×';
      del.onclick = function () { if (confirm('删除棋谱「' + k.name + '」？')) { Ku.remove(k.id); renderKifuList(); } };
      item.appendChild(meta); item.appendChild(del);
      box.appendChild(item);
    });
  }

  function switchTab(name) {
    var tabs = document.querySelectorAll('.tab'), pages = document.querySelectorAll('.tab-page');
    tabs.forEach(function (t) { t.classList.toggle('active', t.getAttribute('data-tab') === name); });
    pages.forEach(function (p) { p.classList.toggle('active', p.id === 'tab-' + name); });
    // 切回棋谱页时重画鹰眼柱状图/曲线：页面隐藏期间 WebView 可能把 canvas 像素丢掉
    if (name === 'kifu') repaintEagleCharts();
  }

  function setBusy(v, label, quiet) {
    busy = v;
    ['btn-ai', 'btn-hint', 'btn-review', 'btn-deep'].forEach(function (id) { if ($(id)) $(id).disabled = v; });
    if (v && !quiet) toast(label || '分析中…', 60000);
    else if (pendingDeep) {
      pendingDeep = false;
      setTimeout(function () { if (!busy && !deepOn) startDeepNow(); }, 0);
    }
  }

  // ---------- 智子云 ----------
  function getVisits() {
    var v = parseInt($('inp-visits') ? $('inp-visits').value : 0, 10);
    if (!isFinite(v) || v < 50) v = 500;
    if (v > 5000) v = 5000;
    return v;
  }
  function ctxForAnalysis(color) {
    return {
      size: size, komi: komi, rules: 'Chinese',
      moves: engine.moves.filter(function (m) { return !m.pass; }).map(function (m) { return { x: m.x, y: m.y, color: m.color }; }),
      color: color || engine.currentColor,
      level: parseInt($('rng-level').value, 10),
      maxVisits: getVisits(),
      waitMs: 45000   // 兜底；正常算力下达到 maxVisits 即落子，不会等满
    };
  }
  // 当前"显示局面"的分析上下文：复盘浏览时用 viewBoard 的手序，实时时等同 engine
  function ctxForPosition(color) {
    var vb = viewBoard();
    var moves = [];
    (gameSetup || []).forEach(function (s) { if (s.x >= 0) moves.push({ x: s.x, y: s.y, color: s.color }); });
    (vb.moves || []).forEach(function (m) {
      if (m.pass || m.x < 0 || m.y < 0) return;
      moves.push({ x: m.x, y: m.y, color: m.color });
    });
    return {
      size: size, komi: komi, rules: 'Chinese', moves: moves,
      color: color || vb.currentColor,
      level: parseInt($('rng-level').value, 10),
      maxVisits: getVisits(), waitMs: 45000
    };
  }

  function describeCandidates(res) {
    if (!res || !res.candidates || !res.candidates.length) return '未返回候选着法。';
    var c = res.candidates[0];
    var coord = c.x >= 0 ? (SGF.LETTERS[c.x] + (size - c.y)) : '停一手';
    var wr = c.winrate != null ? (c.winrate * 100).toFixed(1) + '%' : '—';
    var txt = '最佳着法：' + coord + '\n行棋方胜率：' + wr +
      (c.scoreLead != null ? '\n领先：' + c.scoreLead.toFixed(1) + ' 目' : '') +
      (res.mock ? '\n（模拟数据）' : '');
    return txt;
  }

  function aiMove(isFirst) {
    if (busy) return;
    var color = engine.currentColor;
    setBusy(true, '智子云思考中…');
    Zhizi.analyze(ctxForAnalysis(color))
      .then(function (res) {
        lastAnalysis = res;
        var c = res.candidates && res.candidates[0];
        if (!res.ok || !c) {
          // 不再静默停一手——明确告诉用户为什么没落子
          var msg = (res && res.error) || '智子未返回候选着法（请检查算力档位/余额/权重，或看设置页「连接诊断」）';
          $('analysis-text').textContent = 'AI 应手失败：' + msg;
          toast('AI 未落子：' + msg, 5000);
          Viz.candidates($('cand-list'), null, size);
          return;
        }
        if (c.x < 0) { engine.pass(); }
        else {
          var r = engine.play(c.x, c.y, color);
          if (!r.ok) { toast('AI 着法不合法：' + r.error); return; }
        }
        showHints = []; clearVariation(); refreshUI(); saveCurrent();
        $('analysis-text').textContent = describeCandidates(res);
        Viz.candidates($('cand-list'), res, size);
      })
      .catch(function (e) { toast('AI 应手失败：' + e.message, 4000); $('analysis-text').textContent = '失败：' + e.message; })
      .then(function () { setBusy(false); });
  }

  // 分析当前显示局面：复盘浏览时看的是当前手，实时时看的是实时局面
  function analyzePosition(label) {
    if (busy) return;
    var seq = ++analysisSeq;
    var pickAtStart = pickSeq;
    setBusy(true, label || '智子云分析中…');
    Zhizi.analyze(ctxForPosition())
      .then(function (res) {
        if (seq !== analysisSeq) return; // 过期结果（用户已翻到别的手），丢弃，避免覆盖新局面
        lastAnalysis = res;
        // 分析在途期间用户已点选候选看变化时，保留其变化；否则清掉旧变化
        if (pickSeq === pickAtStart) clearVariation();
        if (!res.ok || !res.candidates || !res.candidates.length) {
          showHints = []; draw();
          Viz.candidates($('cand-list'), null, size);
          $('analysis-text').textContent = '分析失败：' + ((res && res.error) || '智子未返回候选（检查档位/余额/权重）');
          toast('未返回候选着法', 4000);
          return;
        }
        showHints = res.candidates;
        draw();
        var vb = viewBoard();
        var who = vb.currentColor === 1 ? '黑' : '白';
        var where = viewIdx >= 0 ? ('复盘第 ' + viewIdx + ' 手后的局面') : '实时局面';
        $('analysis-text').textContent = where + ' · ' + who + '方行棋 · ' + describeCandidates(res) +
          '\n棋盘上带序号的圆点是可选候选点（1 最强）；点圆点或下方候选行，看该点的后续下法。';
        Viz.candidates($('cand-list'), res, size, pickCandidate, selectedCand);
      })
      .catch(function (e) { toast('分析失败：' + e.message, 4000); })
      .then(function () { setBusy(false); });
  }
  function hint() { analyzePosition('智子云分析中…'); }
  function analyzeHere() { analyzePosition('智子云分析当前局面…'); }

  // ---------- 智子持续研究（当前局面）：不限时间、不限访问，换手不停，直到点「停止智子」 ----------
  function setZhiziBtn() {
    var b = $('btn-zhizi'); if (!b) return;
    b.textContent = deepOn ? '停止智子' : '启动智子';
    b.classList.toggle('on', deepOn);
  }
  function stopDeep(manual) {
    if (!deepOn && !deepCtl) return;
    deepOn = false;
    deepSeq++; // 作废旧流回调
    var ctl = deepCtl; deepCtl = null;
    if (ctl) { try { ctl.cancel(); } catch (e) {} }
    setZhiziBtn();
    if (busy) setBusy(false);
    if (manual) {
      var t = $('analysis-text').textContent || '';
      t = t.replace(/\n不限时间\/访问，持续研究中；换手不停，点「停止智子」才结束。?\s*$/, '');
      $('analysis-text').textContent = t + '\n已停止智子研究，以上为最后结果（可再点「启动智子」继续）。';
      toast('已停止智子研究');
    }
  }
  // 在当前局面开始/切换持续研究（deepOn 必须已为 true）
  function beginDeepStream(msg, toastMsg) {
    if (deepCtl) { try { deepCtl.cancel(); } catch (e) {} deepCtl = null; }
    clearTimeout(reviewTimer); reviewSeq++; // 取消排队中的自动提示
    analysisSeq++; // 作废在途普通分析
    deepSeq++;
    var mySeq = deepSeq;
    deepSig = ''; deepPaintAt = 0;
    setZhiziBtn();
    setBusy(true, '智子持续研究中…', true); // 不弹 60 秒长 toast
    if (toastMsg) toast(toastMsg, 1800);
    $('analysis-text').textContent = msg || '智子研究启动中…（不限时间、不限访问数；换手不停，点「停止智子」才结束）';
    renderLossChart(); // 已有鹰眼结果时保持/重绘，不要让鹰眼图消失
    var ctl = Zhizi.stream(ctxForPosition(), function (res) {
      if (!deepOn || mySeq !== deepSeq) return;
      if (!res || !res.ok) return;
      if (Date.now() - deepPaintAt < 350) return; // 节流刷新
      deepPaintAt = Date.now();
      paintDeep(res);
    });
    deepCtl = ctl;
    ctl.promise.then(function (res) {
      if (mySeq !== deepSeq) return; // 已停止/已切换局面，忽略
      deepOn = false; deepCtl = null;
      setZhiziBtn();
      setBusy(false);
      if (res && !res.ok && !res.cancelled) {
        $('analysis-text').textContent = '智子研究中断：' + (res.error || '连接已断开');
        toast('智子研究中断：' + (res.error || '连接已断开'), 4500);
      } else if (!res || !res.cancelled) {
        toast('智子研究已结束');
      }
    });
  }
  function startDeepNow() {
    if (deepOn) return;
    if (busy) { pendingDeep = true; return; }
    if (viewIdx < 0) {
      toast('请先在「棋谱」里翻到要研究的一手，再点「启动智子」', 3200);
      return;
    }
    deepOn = true;
    beginDeepStream(null, '智子持续研究已启动（换手自动继续，点「停止智子」结束）');
  }
  // 换手：不停止研究，改为在新生效的局面继续算
  function followDeep() {
    if (!deepOn) return;
    beginDeepStream('智子研究：已切到第 ' + viewIdx + ' 手后，重新计算中…（换手不停，点「停止智子」结束）',
      '已切到第 ' + viewIdx + ' 手，智子继续研究');
  }
  function toggleDeep() {
    if (deepOn) { stopDeep(true); return; }
    if (busy) {
      pendingDeep = true;
      toast('当前分析结束后自动启动智子…', 2200);
      return;
    }
    startDeepNow();
  }
  function paintDeep(res) {
    var top = (res.candidates || []).slice(0, 5);
    if (!top.length) return;
    lastAnalysis = res;
    showHints = res.candidates;
    draw();
    var vb = viewBoard();
    var who = vb.currentColor === 1 ? '黑' : '白';
    var c = top[0];
    var coord = c.x >= 0 ? (LETTERS[c.x] + (size - c.y)) : '停一手';
    var wr = c.winrate != null ? (c.winrate * 100).toFixed(1) + '%' : '—';
    var lead = c.scoreLead != null ? ('，领先 ' + (c.scoreLead >= 0 ? '+' : '') + c.scoreLead.toFixed(1) + ' 目') : '';
    var eagleNote = lossData.length ? ('\n鹰眼结果保留：共 ' + badMoves.length + ' 处失误，失误柱状图与排行在下方。') : '';
    $('analysis-text').textContent = '智子研究中（' + (viewIdx >= 0 ? '第 ' + viewIdx + ' 手后' : '实时') +
      ' · ' + who + '方行棋）· 已计算 ' + (c.visits || 0) + ' 次访问 · 最佳 ' + coord + '，胜率 ' + wr + lead +
      '\n不限时间/访问，持续研究中；换手不停，点「停止智子」才结束。' + eagleNote;
    // 候选列表：顺序未变时原地更新数字（不重建 DOM，避免流更新打断点击）
    var sig = top.map(function (x) { return x.x + ',' + x.y + ',' + (x.order != null ? x.order : 999); }).join('|') + '#' + selectedCand;
    if (sig === deepSig) {
      var rows = $('cand-list').querySelectorAll('.cand-row');
      for (var i = 0; i < rows.length && i < top.length; i++) {
        var cc = top[i];
        var wrEl = rows[i].querySelector('.cand-wr');
        var leadEl = rows[i].querySelector('.cand-lead');
        var visEl = rows[i].querySelector('.cand-vis');
        if (wrEl) wrEl.textContent = '胜 ' + (cc.winrate != null ? (cc.winrate * 100).toFixed(1) + '%' : '—');
        if (leadEl) leadEl.textContent = cc.scoreLead != null ? ((cc.scoreLead >= 0 ? '+' : '') + cc.scoreLead.toFixed(1)) : '—';
        if (visEl) visEl.textContent = (cc.visits || 0) + ' vis';
      }
      return;
    }
    deepSig = sig;
    Viz.candidates($('cand-list'), res, size, pickCandidate, selectedCand);
  }

  // 选中某个候选点 → 用它的 PV 在棋盘上摆出后续变化
  function selectCandidate(c, i) {
    if (!c) return;
    pickSeq++;
    selectedCand = i;
    pvMoves = [];
    var pv = (c.pv || []).slice(0, 12);
    // pv 首手通常与候选点自身一致；确保从该点开始
    var p0 = pv.length ? gtpToXY(pv[0], size) : { x: -1, y: -1 };
    if (p0.x !== c.x || p0.y !== c.y) pv.unshift(c.move || (LETTERS[c.x] + (size - c.y)));
    var color = viewBoard().currentColor; // 当前候选由行棋方落
    pv.forEach(function (g, k) {
      var p = gtpToXY(g, size);
      var col = (k % 2 === 0) ? color : (color === 1 ? 2 : 1);
      pvMoves.push({ x: p.x, y: p.y, color: col });
    });
    draw();
    renderVariation(c, i);
    Viz.candidates($('cand-list'), lastAnalysis, size, pickCandidate, selectedCand);
    // 看变化图时把下面鹰眼柱状图同步重画一次：防止 WebView 滚动/切页后画布变空白（图“不见了”）
    if (lossData.length) renderLossChart();
  }
  // 从候选列表点选：候选列表在「棋谱」页、棋盘在页面顶部，棋盘若滚出视野就滚回去，
  // 保证点完候选能直接看到棋盘上的变化图
  function pickCandidate(c, i) {
    // 持续研究流会不断更新候选：尽量用当前最新结果，后续变化线不会停留在旧 PV
    if (lastAnalysis && lastAnalysis.candidates && lastAnalysis.candidates[i]) c = lastAnalysis.candidates[i];
    selectCandidate(c, i);
    var r = canvas.getBoundingClientRect();
    var vh = window.innerHeight || document.documentElement.clientHeight;
    if (r.top < 0 || r.bottom > vh) {
      try { canvas.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
      catch (e) { canvas.scrollIntoView(false); }
    }
  }
  function renderVariation(c, i) {
    var box = $('var-box'); if (!box) return;
    if (!pvMoves.length) { box.style.display = 'none'; return; }
    box.style.display = '';
    var coord = c.x >= 0 ? (LETTERS[c.x] + (size - c.y)) : '停一手';
    $('var-title').textContent = '第 ' + (i + 1) + ' 选点 ' + coord + ' 的后续变化';
    var html = '';
    pvMoves.forEach(function (m, k) {
      if (k) html += '<span class="pv-sep">→</span>';
      if (m.x < 0) { html += '<span class="' + (m.color === 1 ? 'pv-b' : 'pv-w') + '">停</span>'; return; }
      html += '<span class="' + (m.color === 1 ? 'pv-b' : 'pv-w') + '">' +
        (m.color === 1 ? '黑' : '白') + LETTERS[m.x] + (size - m.y) + '</span>';
    });
    $('var-line').innerHTML = html;
  }
  function clearVariation() {
    pvMoves = []; selectedCand = -1;
    if ($('var-box')) $('var-box').style.display = 'none';
  }

  // deep=false：鹰眼复盘，整局逐手 100v 出圈；deep=true：全局研究，每手 1000v 深度分析（仅手动按钮触发）
  function review(deep) {
    if (busy) return;
    if (!engine.moves.length) { toast('还没有可复盘的棋谱'); return; }
    var seq = engine.moves.filter(function (m) { return !m.pass; });
    if (!seq.length) { toast('还没有可复盘的着法'); return; }
    var deepStudy = !!deep;
    var perVisits = deepStudy ? 1000 : 100;
    var perWait = deepStudy ? 60000 : 8000;
    var modeLabel = deepStudy ? '全局研究' : '鹰眼复盘';
    // 复盘必须在实时模式（完整 engine）上逐手推进，先归位
    if (viewIdx >= 0) gotoMove(-1);
    switchTab('kifu'); // 分析结果 / 问题手列表都在棋谱页顶部，切过去才看得到
    var n = seq.length; // 复盘整局全部手数，不再限 60 手
    setBusy(true, modeLabel + '进行中（每手 ' + perVisits + ' 次访问），共 ' + n + ' 手…');
    var wrs = [], lossList = [], newLoss = [], chain = Promise.resolve(), prevBlack = 0.5, failed = 0, done = 0;
    // 关键：不要一开始就清空旧的鹰眼结果。若已有上次的结果（重跑），
    // 先把旧图留在界面上，等新一轮全部算完再整体替换，避免“一分析柱状图就没了”。
    var keepOld = lossData.length > 0;
    var prevBlackLead = -komi; // 初始黑方视角目数领先 = -贴目
    // 边算边画：每分析完一手就把当前热力/曲线/列表刷出来，不用等整局跑完
    function paintLive(finished) {
      var vals = wrs.map(function (o) { return o.v; });
      lastCurveVals = vals.slice();
      renderChart(vals, seq.length);
      if (vals.length) { $('curve-wrap').style.display = ''; Viz.curve($('curve'), vals); }
      // 首次分析：边算边出；重跑且有旧结果：算完（finished）才替换旧鹰眼图
      var showNow = finished || !keepOld;
      if (showNow) {
        heatHidden = false; // 新一轮鹰眼结果：棋盘问题手标记重新显示
        lossData = newLoss.slice();
        badMoves = lossList.slice().sort(function (a, b) { return b.loss - a.loss; });
        renderLossChart();
        renderBadMoves();
        Viz.heat($('heat-layer'), engine, badMoves); // 独立层已同步尺寸，不遮棋子
        $('heat-legend').style.display = badMoves.length ? '' : 'none';
      }
      var head = finished
        ? modeLabel + '完成（每手 ' + perVisits + ' 次访问）：成功分析 ' + vals.length + ' 手' + (failed ? '，' + failed + ' 手无数据' : '') + '。'
        : modeLabel + '进行中 ' + done + '/' + n + ' 手' +
          (keepOld ? '（上次鹰眼结果暂时保留，算完自动替换）…' : '（热力图与列表实时更新中）…');
      $('analysis-text').textContent = head + '\n' +
        '超级鹰眼：失误手＝胜率掉 ≥10 点 或 目数掉 ≥3 目；点任一柱回到该手之前，用 AI 分析正确着法对比研究（可切「胜率损失 / 目数损失」）；棋盘圈与下方排行同理。\n' +
        '共标记 ' + badMoves.length + ' 处待改进。';
    }
    for (var t = 1; t <= n; t++) {
      (function (turn) {
        chain = chain.then(function () {
          var sub = seq.slice(0, turn);
          var mover = sub[sub.length - 1];           // 刚下完的这一手
          var color = mover.color === 1 ? 2 : 1;      // 下一手行棋方
          return Zhizi.analyze({
            size: size, komi: komi, rules: 'Chinese', moves: sub, color: color,
            level: 3, maxVisits: perVisits, waitMs: perWait
          }).then(function (res) {
            done++;
            if (!res.ok || !res.candidates || !res.candidates.length) { failed++; paintLive(false); return; }
            var c = res.candidates[0];
            var w = c.winrate != null ? c.winrate : 0.5;
            var black = color === 2 ? 1 - w : w; // 黑方视角
            wrs.push({ v: black, moveNo: turn });
            // 问题手：下棋方视角胜率相对上一手的下降（>0 为不利）
            var delta = black - prevBlack;
            var loss = mover.color === 1 ? -delta : delta; // 黑下降/白上升 = 下棋方变差
            var coord = mover.x >= 0 ? (SGF.LETTERS[mover.x] + (size - mover.y)) : '';
            // 目数损失：scoreLead 为行棋方视角，先统一成黑方领先再算下棋方损失
            var blackLead = c.scoreLead != null ? (color === 2 ? -c.scoreLead : c.scoreLead) : null;
            var scoreLoss = (blackLead != null)
              ? (mover.color === 1 ? prevBlackLead - blackLead : blackLead - prevBlackLead)
              : null;
            if (blackLead != null) prevBlackLead = blackLead;
            var wl = Math.max(0, loss);
            // 失误手（用户标准）：胜率损失 ≥10 个百分点，或 目数损失 ≥3 目（任一满足）
            var isBlunder = (wl >= 0.10) || (scoreLoss != null && scoreLoss >= 3);
            var sev = Math.max(wl / 0.10, scoreLoss != null ? scoreLoss / 3 : 0);
            if (isBlunder && mover.x >= 0) lossList.push({ x: mover.x, y: mover.y, loss: wl, scoreLoss: scoreLoss,
              sev: sev, moveNo: turn, color: mover.color, coord: coord });
            newLoss.push({ moveNo: turn, winLoss: wl, scoreLoss: scoreLoss, sev: sev,
              coord: coord, color: mover.color, x: mover.x, y: mover.y });
            prevBlack = black;
            paintLive(false); // 立刻把新出现的圈与柱子画出来
          });
        });
      })(t);
    }
    chain.then(function () {
      paintLive(true);
      Viz.candidates($('cand-list'), null, size);
      toast(modeLabel + '完成：标记 ' + badMoves.length + ' 处问题手');
    }).catch(function (e) {
      $('analysis-text').textContent = '复盘失败：' + e.message + (keepOld ? '（上次鹰眼结果已保留）' : '');
      toast('复盘失败：' + e.message, 4000);
    }).then(function () { setBusy(false); });
  }

  function renderChart(wrs, total) {
    var box = $('chart'); box.innerHTML = '';
    var show = wrs.slice(-40);
    show.forEach(function (w) {
      var bar = document.createElement('div'); bar.className = 'bar';
      bar.style.height = Math.max(4, Math.round(w * 56)) + 'px';
      bar.style.background = w >= 0.5 ? '#c0392b' : '#2b6cff';
      box.appendChild(bar);
    });
  }

  // 超级鹰眼损失柱状图：只显示失误手；每 10 根柱一张图（柱子更宽好点按），点柱回到该手之前
  var lastCurveVals = null; // 最近一次胜率曲线数据（画布被 WebView 丢弃后重画用）
  var chartPaintTimer = 0;  // 回到可见时重画柱状图/曲线的节流定时器
  function renderLossChart() {
    var wrap = $('loss-charts'), empty = $('eagle-empty'), body = $('eagle-body');
    if (!$('badmove-wrap') || !wrap || !window.Viz) return;
    var has = lossData.length > 0;
    if (empty) empty.style.display = has ? 'none' : '';
    if (body) body.style.display = has ? '' : 'none';
    if (!has) { wrap.innerHTML = ''; return; }
    // 棋谱页被隐藏（画布宽度为 0）时先不画：等切回棋谱页/滚回可见由 repaintEagleCharts 重画，
    // 避免在隐藏状态下建出尺寸不对或画不出来的空画布
    var tab = $('tab-kifu');
    if (tab && !tab.classList.contains('active')) return;
    // 当前定位手：viewIdx 是“已显示的手数”，下一手（viewIdx+1）才是正要研究的目标
    var cur = viewIdx >= 0 ? viewIdx + 1 : 0;
    var onPick = function (moveNo, item, val) {
      gotoMove(Math.max(0, moveNo - 1)); // 回到失误手之前，让 AI 给出正确着法
      if (!$('chk-autoreview') || !$('chk-autoreview').checked) {
        clearTimeout(reviewTimer); analyzeHere();
      }
      var txt = lossMode === 'score'
        ? (item.scoreLoss != null ? item.scoreLoss.toFixed(1) + ' 目' : '—')
        : (item.winLoss != null ? (item.winLoss * 100).toFixed(1) + ' 点' : '—');
      toast('已回到第 ' + moveNo + ' 手之前（该手' + (item.coord ? ' ' + item.coord + ' ' : '') + '损失 ' + txt + '），AI 正分析正确着法', 2800);
    };
    // 只取失误手（按手数排序），每 10 根柱一张图（柱宽 ≈ 30px 好点按）
    var blunders = lossData.filter(function (d) {
      return (d.winLoss != null && d.winLoss >= 0.10) || (d.scoreLoss != null && d.scoreLoss >= 3);
    }).sort(function (a, b) { return a.moveNo - b.moveNo; });
    // 分组：每 10 根柱一张图（标题标「失误 X–Y（第 a–b 手）」）
    var groups = [];
    if (!blunders.length) {
      groups.push({ title: '', data: [] });
    } else {
      var PER = 10, totalB = blunders.length, multi = totalB > PER;
      for (var i0 = 0; i0 < totalB; i0 += PER) {
        var chunk = blunders.slice(i0, i0 + PER);
        groups.push({
          title: multi ? ('失误 ' + (i0 + 1) + '–' + (i0 + chunk.length) +
            '（第 ' + chunk[0].moveNo + '–' + chunk[chunk.length - 1].moveNo + ' 手）') : '',
          data: chunk
        });
      }
    }
    // 每张图一个标题 div + 一个 canvas。张数/结构变了才重建；否则原地重画：
    // 不销毁 canvas（画布始终挂在 DOM 上，宽度按实际量，画图与点击命中一致；点击也不会因 DOM 被换掉而丢失）
    var needRebuild = wrap.children.length !== groups.length * 2;
    if (!needRebuild) {
      for (var gi = 0; gi < groups.length; gi++) {
        var tEl = wrap.children[gi * 2], cEl = wrap.children[gi * 2 + 1];
        if (!tEl || tEl.className !== 'loss-seg-title' || !cEl || cEl.tagName !== 'CANVAS') { needRebuild = true; break; }
      }
    }
    if (needRebuild) {
      wrap.innerHTML = '';
      for (gi = 0; gi < groups.length; gi++) {
        var td = document.createElement('div'); td.className = 'loss-seg-title';
        wrap.appendChild(td);
        var cd = document.createElement('canvas'); cd.className = 'loss-chart';
        cd.title = '点柱回到该手之前（看 AI 正确着法）';
        wrap.appendChild(cd);
      }
    }
    // 画布已在 DOM 中，Viz.lossChart 里的 canvas.clientWidth 就是实际显示宽度
    for (gi = 0; gi < groups.length; gi++) {
      var g = groups[gi], tNode = wrap.children[gi * 2], cv = wrap.children[gi * 2 + 1];
      tNode.textContent = g.title || '';
      tNode.style.display = g.title ? '' : 'none';
      try { Viz.lossChart(cv, g.data, lossMode, cur, onPick); } catch (e) { /* 画失败保留旧像素，不清空 */ }
    }
  }
  // 柱状图 / 胜率曲线画在 canvas 上；手机 WebView 把滚出视野或隐藏页面的画布丢了像素后，元素还在但会是空白。
  // 回到可见（滚动停下 / 切回棋谱页 / 回到前台）时强制重画一次，保证图一直在。
  function repaintEagleCharts() {
    if (chartPaintTimer) return;
    chartPaintTimer = setTimeout(function () {
      chartPaintTimer = 0;
      var tab = $('tab-kifu');
      if (!tab || !tab.classList.contains('active')) return;
      if (lossData.length) renderLossChart();
      if (lastCurveVals && $('curve-wrap') && $('curve-wrap').style.display !== 'none' && window.Viz) {
        try { Viz.curve($('curve'), lastCurveVals); } catch (e) {}
      }
      if (badMoves.length && !heatHidden && window.Viz) { try { Viz.heat($('heat-layer'), viewBoard(), badMoves); } catch (e) {} }
    }, 150);
  }
  function setLossMode(m) {
    lossMode = m;
    var wb = $('btn-loss-win'), sb = $('btn-loss-score');
    if (wb) wb.classList.toggle('on', m === 'win');
    if (sb) sb.classList.toggle('on', m === 'score');
    renderLossChart();
  }

  // 弈客直播：把实时 SGF 铺到棋盘（不入本地棋谱库，避免轮询污染列表）
  function applyLiveGame(game, title) {
    if (deepOn) stopDeep(false);
    currentKifuId = null;
    size = game.size || 19; komi = game.komi != null ? game.komi : 7.5;
    $('sel-size').value = String(size); $('inp-komi').value = String(komi);
    engine = new GoBoard.Engine(size);
    engine.loadMoves(game.moves, game.setup);
    allMoves = (game.moves || []).map(function (m) { return { x: m.x, y: m.y, color: m.color, pass: m.x < 0 || m.y < 0 }; });
    gameSetup = (game.setup || []).slice();
    viewIdx = allMoves.length;
    playerNames = { black: game.black || '', white: game.white || '' };
    badMoves = []; lossData = []; lastCurveVals = null; heatHidden = false; showHints = []; lastAnalysis = null; clearVariation();
    $('chart').innerHTML = ''; $('cand-list').innerHTML = ''; $('badmove-list').innerHTML = '';
    renderLossChart(); $('curve-wrap').style.display = 'none';
    $('heat-legend').style.display = 'none';
    if (window.Viz) Viz.clearHeat($('heat-layer'));
    refreshUI();
    if (!liveSyncedOnce) { liveSyncedOnce = true; switchTab('play'); }
    toast('弈客直播：' + title + '（已同步 ' + allMoves.length + ' 手）');
    scheduleAutoReview();
  }
  function yikeStatus(msg) {
    var box = $('yike-status');
    if (!box) return;
    box.style.display = msg ? '' : 'none';
    box.textContent = msg || '';
  }

  // 问题手列表：按损失从大到小，点任一项跳到该手
  function renderBadMoves() {
    var box = $('badmove-list'); if (!box) return;
    box.innerHTML = '';
    badMoves.slice(0, 20).forEach(function (b) {
      var row = document.createElement('div'); row.className = 'badmove-item';
      var bs = b.sev != null ? b.sev : Math.max((b.loss || 0) / 0.10, (b.scoreLoss || 0) / 3);
      var sev = bs >= 2.5 ? '重' : (bs >= 1.5 ? '中' : '轻');
      var cls = bs >= 2.5 ? 'sev3' : (bs >= 1.5 ? 'sev2' : 'sev1');
      var extra = '';
      if (b.scoreLoss != null && b.scoreLoss >= 3) extra = ' <small>/' + b.scoreLoss.toFixed(1) + '目</small>';
      row.innerHTML = '<span class="bm-no">第' + b.moveNo + '手</span>' +
        '<span class="bm-coord">' + b.coord + '</span>' +
        '<span class="bm-color">' + (b.color === 1 ? '黑' : '白') + '</span>' +
        '<span class="bm-sev ' + cls + '">' + sev + '</span>' +
        '<span class="bm-loss">-' + (b.loss * 100).toFixed(1) + '%' + extra + '</span>';
      row.title = '点击回到第 ' + b.moveNo + ' 手之前，看 AI 正确着法';
      row.onclick = function () {
        gotoMove(Math.max(0, b.moveNo - 1));
        if (!$('chk-autoreview') || !$('chk-autoreview').checked) {
          clearTimeout(reviewTimer); analyzeHere();
        }
      };
      box.appendChild(row);
    });
  }

  // ---------- 事件绑定 ----------
  function bind(id, fn) {
    var el = $(id);
    if (!el) return;
    var last = 0;
    function go(e) {
      var now = Date.now();
      if (el.type === 'button' && now - (el._last || 0) < 250) return;
      el._last = now;
      fn(e);
    }
    el.addEventListener('click', go);
  }

  bind('btn-new', function () { newGame(); });
  bind('btn-undo', function () {
    if (viewIdx >= 0) gotoMove(-1);
    engine.undo(); showHints = []; refreshUI(); saveCurrent();
  });
  bind('btn-pass', function () {
    if (viewIdx >= 0) gotoMove(-1);
    engine.pass(); showHints = []; refreshUI(); saveCurrent();
  });
  bind('btn-ai', function () { aiMove(); });
  bind('btn-hint', function () { hint(); });
  bind('btn-review', function () { review(false); });
  bind('btn-deep', function () { review(true); });
  bind('btn-zhizi', function () { toggleDeep(); });
  // 棋谱导航
  bind('nav-first', function () { gotoMove(0); });
  bind('nav-prev', function () { gotoMove((viewIdx < 0 ? allMoves.length : viewIdx) - 1); });
  bind('nav-next', function () { gotoMove((viewIdx < 0 ? allMoves.length : viewIdx) + 1); });
  bind('nav-last', function () { gotoMove(allMoves.length); });
  bind('nav-live', function () { gotoMove(-1); });
  bind('nav-here', function () { analyzeHere(); });
  bind('btn-truenext', function () {
    showTrueNext = !showTrueNext;
    var b = $('btn-truenext');
    b.classList.toggle('on', showTrueNext);
    b.setAttribute('aria-pressed', showTrueNext ? 'true' : 'false');
    draw();
    if (showTrueNext) {
      toast(viewIdx < 0 || viewIdx >= allMoves.length
        ? '已开启：翻到棋谱中间手即显示金色三角（实战下一手）'
        : '金色三角＝棋谱里真正的下一手，正在与 AI 候选现场对比', 2600);
    }
  });
  bind('var-clear', function () { clearVariation(); draw(); Viz.candidates($('cand-list'), lastAnalysis, size, pickCandidate, selectedCand); });
  $('nav-range').addEventListener('input', function () { gotoMove(parseInt(this.value, 10)); });
  $('rng-level').addEventListener('input', function () { $('lbl-level').textContent = this.value; });
  $('sel-size').addEventListener('change', function () { newGame(parseInt(this.value, 10)); });

  // tabs
  document.querySelectorAll('.tab').forEach(function (t) {
    t.addEventListener('click', function () { switchTab(t.getAttribute('data-tab')); });
  });

  // kifu
  bind('btn-save', function () { saveCurrent(); toast('棋谱已保存'); });
  bind('btn-import', function () { $('file-sgf').click(); });
  $('file-sgf').addEventListener('change', function () {
    var f = this.files && this.files[0]; if (!f) return;
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var k = Ku.importSgf(String(reader.result), f.name.replace(/\.(sgf|txt)$/i, ''));
        renderKifuList(); loadKifu(k.id); toast('导入成功');
      } catch (e) { toast('导入失败：' + e.message); }
    };
    reader.readAsText(f);
  });
  bind('btn-export', function () {
    if (!currentKifuId) { toast('先保存或载入一份棋谱'); return; }
    var sgf = Ku.exportSgf(currentKifuId);
    var blob = new Blob([sgf], { type: 'application/x-go-sgf' });
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob);
    a.download = (Ku.get(currentKifuId) || {}).name + '.sgf'; a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
    toast('SGF 已导出');
  });
  bind('btn-import-text', function () { $('modal').style.display = 'flex'; });
  bind('modal-close', function () { $('modal').style.display = 'none'; });
  bind('modal-import', function () {
    var text = $('sgf-text').value;
    if (!text.trim()) { toast('请先粘贴 SGF'); return; }
    try {
      var k = Ku.importSgf(text, '导入棋谱 ' + new Date().toLocaleDateString('zh-CN'));
      renderKifuList(); loadKifu(k.id); $('modal').style.display = 'none'; $('sgf-text').value = '';
      toast('导入成功');
    } catch (e) { toast('导入失败：' + e.message); }
  });
  bind('btn-seed', function () {
    var n = Ku.seedExamples(); renderKifuList();
    toast(n ? ('已载入 ' + n + ' 个示例棋谱') : '示例棋谱已在列表中');
  });
  bind('btn-loss-win', function () { setLossMode('win'); });
  bind('btn-loss-score', function () {
    var hasScore = lossData.some(function (d) { return d.scoreLoss != null; });
    if (!hasScore) toast('当前引擎未返回目数（scoreLead），暂按胜率损失显示', 2600);
    setLossMode('score');
  });

  // ---------- 弈客直播 ----------
  function startYike(input) {
    var sec = parseInt($('yike-sec').value, 10) || 5;
    liveSyncedOnce = false;
    Yike.start(input, sec, function (r) {
      var game = SGF.parse(r.sgf);
      if (!game.moves || !game.moves.length) { yikeStatus('房间 ' + r.id + ' 尚无着法'); return; }
      var names = [game.black, game.white].filter(Boolean).join(' vs ');
      applyLiveGame(game, '房间 ' + r.id + (names ? ' · ' + names : ''));
      yikeStatus('已同步房间 ' + r.id + ' · ' + game.moves.length + ' 手 · ' + new Date().toLocaleTimeString('zh-CN'));
    }, function (msg, isErr) {
      yikeStatus(msg);
      if (isErr) toast(msg, 2500);
    }).then(function (info) {
      $('btn-yike').disabled = true;
      $('btn-yike-stop').style.display = '';
      toast('已开始同步弈客房间 ' + info.id);
    }).catch(function (e) {
      yikeStatus('启动失败：' + e.message);
      toast('启动失败：' + e.message, 4500);
    });
  }
  function renderYikeItems(items, autoHint) {
    var box = $('yike-list');
    if (!box) return;
    box.style.display = '';
    if (!items || !items.length) {
      box.innerHTML = '<div class="tip" style="padding:8px">暂无直播对局，可直接输入房间号用上方「开始同步」</div>';
      return;
    }
    items.sort(function (a, b) { return (b.status === 2 ? 1 : 0) - (a.status === 2 ? 1 : 0); });
    box.innerHTML = '';
    items.slice(0, 20).forEach(function (it) {
      var row = document.createElement('div');
      row.className = 'yike-item';
      var main = document.createElement('div'); main.className = 'yk-main';
      var nm = document.createElement('div'); nm.className = 'yk-name'; nm.textContent = it.name || ('房间 ' + it.id);
      var sub = document.createElement('div'); sub.className = 'yk-sub';
      sub.textContent = (it.black || '?') + ' vs ' + (it.white || '?') + ' · ' + (it.hands || 0) + ' 手 · 房间 ' + it.id;
      main.appendChild(nm); main.appendChild(sub);
      var tag = document.createElement('span');
      tag.className = 'yk-tag' + (it.status === 2 ? ' on' : '');
      tag.textContent = it.status === 2 ? '直播中' : '已结束';
      row.appendChild(main); row.appendChild(tag);
      row.onclick = function () { $('yike-url').value = it.id; startYike(it.id); };
      box.appendChild(row);
    });
    if (autoHint) toast('点下面「直播中」的一项即可开始同步', 2800);
  }
  function loadYikeList(autoHint) {
    var box = $('yike-list');
    if (!box) return;
    box.style.display = '';
    box.innerHTML = '<div class="tip" style="padding:8px">正在获取弈客直播列表…</div>';
    if (!window.Yike || !Yike.fetchList) { box.innerHTML = '<div class="tip" style="padding:8px">当前版本不支持直播列表</div>'; return; }
    Yike.fetchList().then(function (items) {
      renderYikeItems(items, autoHint);
    }).catch(function (e) {
      box.innerHTML = '<div class="tip" style="padding:8px">获取直播列表失败：' + ((e && e.message) || e) + '。可改用房间号（示例 186592）直接同步。</div>';
    });
  }
  bind('btn-yike-list', function () { loadYikeList(false); });
  bind('btn-yike', function () {
    var input = $('yike-url').value.trim();
    if (!input) {
      toast('没填房间号：已帮你列出正在直播的对局，点一项即可', 3200);
      loadYikeList(true);
      var box = $('yike-list');
      if (box && box.scrollIntoView) { try { box.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {} }
      return;
    }
    startYike(input);
  });
  bind('yike-demo', function () {
    $('yike-url').value = '186592';
    startYike('186592');
  });
  bind('btn-yike-stop', function () {
    Yike.stop();
    $('btn-yike').disabled = false;
    $('btn-yike-stop').style.display = 'none';
    yikeStatus('已停止弈客直播同步');
    toast('已停止弈客直播同步');
  });

  bind('btn-clearheat', function () {
    // 只清除棋盘上的问题手标记（热力圈）：鹰眼逐手数据、柱状图、胜率曲线、失误排行全部保留，方便继续点柱研究。
    // 之后再跑一遍鹰眼（或载入新棋谱）会重新把标记显示出来。
    heatHidden = true;
    Viz.clearHeat($('heat-layer')); $('heat-legend').style.display = 'none';
    toast('已清除棋盘上的问题手标记（鹰眼柱状图保留）', 2000);
  });
  bind('btn-eagle-run', function () { review(false); });

  // ---------- 野狐抓谱 ----------
  bind('btn-fox', function () {
    var nick = $('fox-nick').value.trim();
    if (!nick) { toast('请填写野狐昵称'); return; }
    var box = $('fox-result');
    box.innerHTML = '<div class="kifu-sub">正在查询「' + nick + '」…</div>';
    Fox.fetchGames(nick, 20).then(function (data) {
      if (!data.games.length) { box.innerHTML = '<div class="kifu-sub">「' + data.username + '」最近没有公开对局</div>'; return; }
      box.innerHTML = '<div class="kifu-sub">找到 ' + data.games.length + ' 局（' + data.username + '），点导入：</div>';
      data.games.forEach(function (g) {
        var row = document.createElement('div'); row.className = 'fox-item';
        row.innerHTML = '<span class="fox-meta">' + escapeHtml(g.date.slice(5)) + ' · ' + escapeHtml(g.black) +
          ' vs ' + escapeHtml(g.white) + ' · ' + escapeHtml(g.result) + ' · ' + g.moves + '手</span>';
        var btn = document.createElement('button'); btn.className = 'btn'; btn.textContent = '导入';
        btn.onclick = function () {
          btn.disabled = true; btn.textContent = '…';
          Fox.fetchSgf(g.chessid).then(function (sgf) {
            var name = '野狐·' + g.black + 'vs' + g.white + '·' + g.date.slice(5);
            var k = Ku.importSgf(sgf, name);
            renderKifuList(); loadKifu(k.id);
            toast('已导入：' + name); switchTab('play');
          }).catch(function (e) { btn.disabled = false; btn.textContent = '导入'; toast('取棋谱失败：' + e.message, 4000); });
        };
        row.appendChild(btn); box.appendChild(row);
      });
    }).catch(function (e) {
      box.innerHTML = ''; toast('抓谱失败：' + e.message, 5000);
    });
  });

  // ---------- 棋盘同步（拍照识别）----------
  function applyScanResult(res) {
    if (!res || !res.points || !res.points.length) { toast('未识别到棋子，请重拍或手动落子'); return; }
    var nb = 0, nw = 0;
    res.points.forEach(function (p) { if (p.color === 1) nb++; else if (p.color === 2) nw++; });
    var diff = Math.abs(nb - nw);
    var handicap = diff > 1 && nb > nw && isHandicapLayout(res.points, res.size || size);
    var msg = '识别到 ' + res.points.length + ' 枚棋子（黑 ' + nb + ' / 白 ' + nw + '）。';
    if (diff > 1 && handicap) msg += '\n\n让子棋布局：黑比白多 ' + diff + ' 枚（在星位上），正常。';
    else if (diff > 1) msg += '\n\n⚠ 黑白数量差 ' + diff + ' 枚——正常对局最多差 1 枚，这个结果一定有误！建议取消、核对修正或重拍。';
    msg += '\n\n确认将按此结果开新局并落子。';
    if (!confirm(msg)) return;
    var sz = res.size || size;
    newGame(sz, sz === 19 ? 7.5 : 6.5);
    var failed = 0;
    res.points.forEach(function (p) {
      if (p.x < 0 || p.y < 0 || p.x >= sz || p.y >= sz) { failed++; return; }
      var r = engine.play(p.x, p.y, p.color);
      if (!r.ok) failed++;
    });
    refreshUI(); saveCurrent();
    toast('已落子 ' + (res.points.length - failed) + ' 枚' + (failed ? '，跳过 ' + failed + ' 处冲突' : '') +
      (res.mock ? '（示例数据）' : '，请逐子核对'));
    switchTab('play');
  }
  // ---------- 棋盘同步（斜拍透视校正）----------
  var scanCorners = [], scanResult = null, scanBaseImg = null;
  var CORNER_LABELS = ['左上角', '右上角', '右下角', '左下角'];
  function updateScanGuide() {
    var s1 = $('scan-step1'); if (s1) s1.style.display = '';
    var n = scanCorners.length;
    $('scan-title').textContent = n < 4
      ? '棋盘四角标定 · 第 ' + (n + 1) + '/4 步：点' + CORNER_LABELS[n]
      : '四角已就绪 · 点「校正并识别」';
    $('scan-rectify').disabled = n < 4;
    var box = $('scan-marks'); box.innerHTML = '';
    scanCorners.forEach(function (p, i) {
      var dot = document.createElement('div');
      dot.className = 'scan-dot';
      dot.style.left = p.dx + 'px'; dot.style.top = p.dy + 'px';
      dot.textContent = String(i + 1);
      box.appendChild(dot);
    });
  }

  // ---------- 裁剪棋盘 + 上传识谱服务（同智子 Kifu Snap 做法） ----------
  var crop = { x0: 0.06, y0: 0.06, x1: 0.94, y1: 0.94 };
  var cropPtrs = {}, cropMode = null, cropPinch = null, cropPending = null, cropTimer = null;
  var CROP_API = 'https://www.crazy-sensei.com/?location=upload_image_ajax';
  function cropLayout() {
    var r = $('crop-rect'); if (!r) return;
    r.style.left = (crop.x0 * 100) + '%';
    r.style.top = (crop.y0 * 100) + '%';
    r.style.width = ((crop.x1 - crop.x0) * 100) + '%';
    r.style.height = ((crop.y1 - crop.y0) * 100) + '%';
  }
  function cropFrac(e) {
    var rb = $('crop-canvas').getBoundingClientRect();
    if (!rb.width || !rb.height) return { x: 0.5, y: 0.5 };
    return { x: (e.clientX - rb.left) / rb.width, y: (e.clientY - rb.top) / rb.height };
  }
  function cropOnDown(e) {
    cropPtrs[e.pointerId] = { x: e.clientX, y: e.clientY };
    var ids = Object.keys(cropPtrs);
    if (ids.length === 2) {
      var a = cropPtrs[ids[0]], b = cropPtrs[ids[1]];
      cropPinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1,
        rect: { x0: crop.x0, y0: crop.y0, x1: crop.x1, y1: crop.y1 } };
      cropMode = 'pinch';
      return;
    }
    var tg = e.target;
    if (tg && tg.classList && tg.classList.contains('crop-handle')) cropMode = tg.getAttribute('data-h');
    else if (tg && tg.id === 'crop-rect') cropMode = 'move';
    else { cropMode = null; return; }
    cropPinch = { start: cropFrac(e),
      rect: { x0: crop.x0, y0: crop.y0, x1: crop.x1, y1: crop.y1 } };
    try { tg.setPointerCapture(e.pointerId); } catch (err) {}
    e.preventDefault();
  }
  function cropOnMove(e) {
    if (!cropPtrs[e.pointerId] || !cropMode || !cropPinch) return;
    cropPtrs[e.pointerId] = { x: e.clientX, y: e.clientY };
    if (cropMode === 'pinch') {
      var ids = Object.keys(cropPtrs); if (ids.length < 2) return;
      var a = cropPtrs[ids[0]], b = cropPtrs[ids[1]];
      var d = Math.hypot(a.x - b.x, a.y - b.y); if (!d || !cropPinch.d) return;
      var s = d / cropPinch.d, r0 = cropPinch.rect;
      var cx = (r0.x0 + r0.x1) / 2, cy = (r0.y0 + r0.y1) / 2;
      var hw = Math.min(0.5, (r0.x1 - r0.x0) / 2 * s), hh = Math.min(0.5, (r0.y1 - r0.y0) / 2 * s);
      var nx0 = Math.max(0, cx - hw), nx1 = Math.min(1, cx + hw);
      var ny0 = Math.max(0, cy - hh), ny1 = Math.min(1, cy + hh);
      if (nx1 - nx0 >= 0.12 && ny1 - ny0 >= 0.12) {
        crop = { x0: nx0, y0: ny0, x1: nx1, y1: ny1 };
        cropLayout();
      }
      return;
    }
    var f = cropFrac(e), st = cropPinch.start, r = cropPinch.rect, MS = 0.12;
    var fx = Math.min(1, Math.max(0, f.x)), fy = Math.min(1, Math.max(0, f.y));
    if (cropMode === 'move') {
      var dx = fx - st.x, dy = fy - st.y, w = r.x1 - r.x0, h = r.y1 - r.y0;
      var mx0 = Math.min(1 - w, Math.max(0, r.x0 + dx)), my0 = Math.min(1 - h, Math.max(0, r.y0 + dy));
      crop = { x0: mx0, y0: my0, x1: mx0 + w, y1: my0 + h };
    } else if (cropMode === 'tl') {
      crop = { x0: Math.min(fx, r.x1 - MS), y0: Math.min(fy, r.y1 - MS), x1: r.x1, y1: r.y1 };
    } else if (cropMode === 'tr') {
      crop = { x0: r.x0, y0: Math.min(fy, r.y1 - MS), x1: Math.max(fx, r.x0 + MS), y1: r.y1 };
    } else if (cropMode === 'bl') {
      crop = { x0: Math.min(fx, r.x1 - MS), y0: r.y0, x1: r.x1, y1: Math.max(fy, r.y0 + MS) };
    } else if (cropMode === 'br') {
      crop = { x0: r.x0, y0: r.y0, x1: Math.max(fx, r.x0 + MS), y1: Math.max(fy, r.y0 + MS) };
    }
    cropLayout();
  }
  function cropOnUp(e) {
    delete cropPtrs[e.pointerId];
    if (!Object.keys(cropPtrs).length) { cropMode = null; cropPinch = null; }
  }
  (function bindCropStage() {
    var st = $('crop-stage'); if (!st) return;
    st.addEventListener('pointerdown', cropOnDown);
    st.addEventListener('pointermove', cropOnMove);
    st.addEventListener('pointerup', cropOnUp);
    st.addEventListener('pointercancel', cropOnUp);
  })();

  function cropData() {
    var cv = $('crop-canvas');
    var sx = Math.round(crop.x0 * cv.width), sy = Math.round(crop.y0 * cv.height);
    var sw = Math.max(1, Math.round((crop.x1 - crop.x0) * cv.width));
    var sh = Math.max(1, Math.round((crop.y1 - crop.y0) * cv.height));
    var MAX = 512, sc = Math.min(1, MAX / Math.max(sw, sh));
    var w = Math.max(1, Math.round(sw * sc)), h = Math.max(1, Math.round(sh * sc));
    var out = document.createElement('canvas'); out.width = w; out.height = h;
    out.getContext('2d').drawImage(cv, sx, sy, sw, sh, 0, 0, w, h);
    return { canvas: out, b64: out.toDataURL('image/jpeg', 0.8).split(',')[1] || '' };
  }
  // 服务端棋盘串：'#'=黑，'O'=白，'.'=空（共 size*size 个字符）
  function parseCsPosition(pos, n) {
    var str = String(pos || '').replace(/\s+/g, '');
    if (str.length !== n * n) return null;
    var pts = [];
    for (var i = 0; i < str.length; i++) {
      var ch = str.charAt(i), color = 0;
      if (ch === '#' || ch === 'X' || ch === 'B') color = 1;
      else if (ch === 'O' || ch === 'W' || ch === 'o') color = 2;
      if (!color) continue;
      pts.push({ x: i % n, y: Math.floor(i / n), color: color, conf: 1 });
    }
    return pts;
  }
  function cropFail(msg) {
    var btn = $('crop-upload'); if (btn) btn.disabled = false;
    $('crop-status').textContent = '识别失败：' + msg + '。可重试，或点「手动四角识别」用本地算法。';
  }
  function finishCropRecognize(d) {
    var n = parseInt(d.size, 10) || 19;
    var pts = parseCsPosition(d.position, n);
    if (!pts) { cropFail('服务端返回的棋盘数据无法解析'); return; }
    var out = cropPending;
    // 把裁剪图同步到 scan-canvas，便于「重选四角」走本地四角流程
    var scv = $('scan-canvas'); scv.width = out.width; scv.height = out.height;
    scv.getContext('2d').drawImage(out, 0, 0);
    var pad = Math.min(out.width, out.height) * 0.04;
    var grid = { mx: pad, my: pad, cx: (out.width - pad * 2) / (n - 1), cy: (out.height - pad * 2) / (n - 1) };
    var rc = $('rect-canvas');
    rc.width = out.width; rc.height = out.height;
    scanResult = { size: n, points: pts, bg: '-', source: 'server', grid: grid,
      rect: { w: out.width, h: out.height } };
    scanBaseImg = null;
    drawRectOverlay(); updateScanCount();
    // 优先用服务端返回的重建棋盘图做底图（网格精确、便于逐点核对）
    var src = d.image ? ('data:image/png;base64,' + d.image) : out.toDataURL('image/jpeg', 0.85);
    var base = new Image();
    base.onload = function () {
      try {
        var w = base.naturalWidth, h = base.naturalHeight;
        if (w && h) {
          rc.width = w; rc.height = h;
          var tc = document.createElement('canvas'); tc.width = w; tc.height = h;
          tc.getContext('2d').drawImage(base, 0, 0);
          var r = BoardScan.sample(tc, n);
          if (r && r.grid && r.grid.cx > 0) {
            // 服务端图是规整 19 路棋盘，自动对齐的网格可直接用来叠圈
            grid = { mx: r.grid.mx, my: r.grid.my, cx: r.grid.cx, cy: r.grid.cy };
            scanResult.grid = grid; scanResult.rect = { w: w, h: h };
          }
        }
      } catch (e) {}
      scanBaseImg = base; drawRectOverlay(); updateScanCount();
    };
    base.src = src;
    var gn = document.querySelector('.grid-nudge'); if (gn) gn.style.display = 'none';
    var s1 = $('scan-step1'); if (s1) s1.style.display = 'none';
    $('scan-title').textContent = '识谱结果 · 核对后落子';
    $('scan-result').style.display = '';
    $('crop-modal').style.display = 'none';
    $('scan-modal').style.display = 'flex';
    updateScanCount();
    toast('识谱服务：识别到 ' + pts.length + ' 枚棋子，请核对', 2200);
  }
  function onCropUploaded(txt) {
    if (cropTimer) { clearTimeout(cropTimer); cropTimer = null; }
    var btn = $('crop-upload'); if (btn) btn.disabled = false;
    var d = null;
    try { d = JSON.parse(txt); } catch (e) {
      cropFail('返回内容无法解析（' + String(txt || '').slice(0, 80) + '）'); return;
    }
    if (d && d.__error) { cropFail('上传失败（' + d.__error + '）'); return; }
    if (d && d.ERROR) { cropFail(String(d.ERROR)); return; }
    if (!d || !d.position) { cropFail('服务端未返回棋盘'); return; }
    try { finishCropRecognize(d); } catch (e) { cropFail('处理结果出错：' + e.message); }
  }

  bind('btn-scan', function () { $('file-scan').click(); });        // 调相机拍照
  bind('btn-scan-album', function () { $('file-album').click(); }); // 从相册/文件选图
  function onScanFileChange() {
    var f = this.files && this.files[0]; if (!f) return;
    var input = this, url = URL.createObjectURL(f), img = new Image();
    img.onload = function () {
      try {
        var p = BoardScan.prepare(img);
        var cv = $('crop-canvas');
        cv.width = p.w; cv.height = p.h;
        cv.getContext('2d').drawImage(img, 0, 0, p.w, p.h);
        crop = { x0: 0.06, y0: 0.06, x1: 0.94, y1: 0.94 };
        cropLayout();
        $('crop-status').textContent = '';
        $('crop-upload').disabled = false;
        $('crop-modal').style.display = 'flex';
      } catch (e) { toast('图片处理失败：' + e.message, 4000); }
      finally { URL.revokeObjectURL(url); input.value = ''; }
    };
    img.onerror = function () { toast('图片读取失败'); URL.revokeObjectURL(url); input.value = ''; };
    img.src = url;
  }
  $('file-scan').addEventListener('change', onScanFileChange);
  $('file-album').addEventListener('change', onScanFileChange);

  $('scan-canvas').addEventListener('click', function (e) {
    if (scanCorners.length >= 4 || $('scan-result').style.display !== 'none') return;
    var rb = this.getBoundingClientRect(); if (!rb.width || !rb.height) return;
    var dx = e.clientX - rb.left, dy = e.clientY - rb.top;
    scanCorners.push({
      x: Math.round(dx * this.width / rb.width),
      y: Math.round(dy * this.height / rb.height),
      dx: dx, dy: dy
    });
    updateScanGuide();
  });

  bind('scan-reset', function () {
    scanCorners = []; $('scan-result').style.display = 'none'; updateScanGuide();
  });
  bind('crop-close', function () { $('crop-modal').style.display = 'none'; });
  bind('crop-cancel', function () { $('crop-modal').style.display = 'none'; });
  bind('crop-reselect', function () { $('crop-modal').style.display = 'none'; $('file-album').click(); });
  bind('crop-manual', function () {
    var cv = $('scan-canvas'), src = $('crop-canvas');
    cv.width = src.width; cv.height = src.height;
    cv.getContext('2d').drawImage(src, 0, 0);
    scanCorners = []; scanResult = null; scanBaseImg = null;
    $('scan-result').style.display = 'none';
    var gn = document.querySelector('.grid-nudge'); if (gn) gn.style.display = '';
    updateScanGuide();
    $('crop-modal').style.display = 'none';
    $('scan-modal').style.display = 'flex';
  });
  bind('crop-upload', function () {
    $('crop-upload').disabled = true;
    $('crop-status').textContent = '正在上传识别…（请保持网络畅通）';
    var cd = cropData();
    cropPending = cd.canvas;
    var body = 'resized_image=' + encodeURIComponent(cd.b64);
    window.__wzCropCb = onCropUploaded;
    if (cropTimer) clearTimeout(cropTimer);
    cropTimer = setTimeout(function () {
      cropTimer = null;
      var btn = $('crop-upload'); if (btn) btn.disabled = false;
      $('crop-status').textContent = '识别超时（45 秒），请重试或点「手动四角识别」。';
    }, 45000);
    try {
      if (window.WzHttp && typeof window.WzHttp.post === 'function') {
        window.WzHttp.post(CROP_API, body, '__wzCropCb');
      } else {
        fetch(CROP_API, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body })
          .then(function (r) { return r.text(); })
          .then(function (t) { window.__wzCropCb(t); })
          .catch(function (e) { if (cropTimer) { clearTimeout(cropTimer); cropTimer = null; } cropFail((e && e.message) || String(e)); });
      }
    } catch (e) {
      if (cropTimer) { clearTimeout(cropTimer); cropTimer = null; }
      cropFail((e && e.message) || String(e));
    }
  });
  bind('scan-close', function () { $('scan-modal').style.display = 'none'; });
  bind('scan-back', function () { $('scan-result').style.display = 'none'; updateScanGuide(); });

  bind('scan-rectify', function () {
    try {
      scanResult = BoardScan.rectify(scanCorners, size);
      var rc = $('rect-canvas');
      rc.width = scanResult.rect.w; rc.height = scanResult.rect.h;
      var base = new Image();
      base.onload = function () { scanBaseImg = base; drawRectOverlay(); };
      base.src = scanResult.rect.dataUrl;
      updateScanCount();
      var gn2 = document.querySelector('.grid-nudge'); if (gn2) gn2.style.display = '';
      $('scan-result').style.display = '';
    } catch (e) { toast('校正失败：' + e.message, 4000); }
  });

  function handicapStars(n) {
    if (n === 19) return [[3,3],[15,3],[3,15],[15,15],[3,9],[15,9],[9,3],[9,15],[9,9]];
    if (n === 13) return [[3,3],[9,3],[3,9],[9,9],[6,6],[3,6],[6,3],[9,6],[6,9]];
    return [[2,2],[6,2],[2,6],[6,6],[4,4],[2,4],[4,2],[6,4],[4,6]];
  }
  // 让子棋：黑比白多 2~9 枚，且黑子落在常见让子点（星位）上的数量足以覆盖多出的枚数
  function isHandicapLayout(pts, nSize) {
    var nb = 0, nw = 0;
    (pts || []).forEach(function (p) { if (p.color === 1) nb++; else if (p.color === 2) nw++; });
    var diff = nb - nw;
    if (diff < 2 || diff > 9) return false;
    var stars = handicapStars(nSize || 19), inStar = 0;
    (pts || []).forEach(function (p) {
      if (p.color !== 1) return;
      for (var i = 0; i < stars.length; i++) if (stars[i][0] === p.x && stars[i][1] === p.y) { inStar++; break; }
    });
    return inStar >= diff;
  }
  function scanCounts() {
    var nb = 0, nw = 0;
    (scanResult.points || []).forEach(function (p) { if (p.color === 1) nb++; else if (p.color === 2) nw++; });
    return { nb: nb, nw: nw };
  }
  function updateScanCount() {
    if (!scanResult) return;
    var c = scanCounts(), diff = Math.abs(c.nb - c.nw);
    var handicap = diff > 1 && c.nb > c.nw && isHandicapLayout(scanResult.points, scanResult.size);
    var el = $('scan-count');
    var txt;
    if (scanResult.source === 'server') {
      txt = '识谱服务识别到 ' + scanResult.points.length + ' 枚棋子：黑 ' + c.nb + ' / 白 ' + c.nw +
        '。点预览图交叉点可修正（空→黑→白→空）。';
    } else {
      var lowN = scanResult.points.filter(function (p) { return p.conf != null && p.conf < 0.45; }).length;
      txt = '识别到 ' + scanResult.points.length + ' 枚棋子：黑 ' + c.nb + ' / 白 ' + c.nw +
        '（背景亮度 ' + scanResult.bg + '）。红/蓝圈＝黑/白子，黄圈＝把握不大请重点核对' +
        (lowN ? '（黄圈 ' + lowN + ' 处）' : '') + '；点预览图交叉点可修正，网格没对齐可用下面按钮微调。';
    }
    if (diff > 1) {
      if (handicap) txt += ' （黑比白多 ' + diff + ' 枚，位于星位，按让子棋布局，正常）';
      else txt += ' ⚠ 黑白数量差 ' + diff + ' 枚（正常对局最多差 1 枚），识别一定有误，请逐子核对或重拍！';
    }
    el.textContent = txt;
    el.className = 'tip' + (diff > 1 && !handicap ? ' scan-bad' : '');
  }
  // 用当前网格重新采样（网格微调后调用）
  function resampleScan() {
    if (!scanResult || !scanBaseImg || !scanResult.grid) return;
    var cv = document.createElement('canvas');
    cv.width = scanResult.rect.w; cv.height = scanResult.rect.h;
    cv.getContext('2d').drawImage(scanBaseImg, 0, 0);
    var g = scanResult.grid;
    var r = BoardScan.sample(cv, size, { mx: g.mx, my: g.my, cx: g.cx, cy: g.cy });
    scanResult.points = r.points; scanResult.grid = r.grid; scanResult.bg = r.bg;
    drawRectOverlay();
    updateScanCount();
  }
  function nudgeGrid(dx, dy, scale) {
    if (!scanResult || !scanResult.grid) return;
    var g = scanResult.grid;
    if (scale && scale !== 1) {
      var cx0 = g.mx + 9 * g.cx, cy0 = g.my + 9 * g.cy;
      g.cx *= scale; g.cy *= scale;
      g.mx = cx0 - 9 * g.cx; g.my = cy0 - 9 * g.cy;
    }
    g.mx += (dx || 0) * g.cx * 0.25;
    g.my += (dy || 0) * g.cy * 0.25;
    resampleScan();
  }
  bind('grid-left', function () { nudgeGrid(-1, 0, 1); });
  bind('grid-right', function () { nudgeGrid(1, 0, 1); });
  bind('grid-up', function () { nudgeGrid(0, -1, 1); });
  bind('grid-down', function () { nudgeGrid(0, 1, 1); });
  bind('grid-bigger', function () { nudgeGrid(0, 0, 1.02); });
  bind('grid-smaller', function () { nudgeGrid(0, 0, 1 / 1.02); });

  function drawRectOverlay() {
    if (!scanResult || !scanBaseImg) return;
    var rc = $('rect-canvas'), ctx = rc.getContext('2d');
    ctx.clearRect(0, 0, rc.width, rc.height);
    ctx.drawImage(scanBaseImg, 0, 0, rc.width, rc.height);
    var g = scanResult.grid;
    var gx0 = g.mx != null ? g.mx : g.margin, gy0 = g.my != null ? g.my : g.margin;
    var gcx = g.cx != null ? g.cx : g.cell, gcy = g.cy != null ? g.cy : g.cell;
    var rr = Math.min(gcx, gcy) * 0.42;
    scanResult.points.forEach(function (p) {
      ctx.beginPath();
      ctx.arc(gx0 + p.x * gcx, gy0 + p.y * gcy, rr, 0, Math.PI * 2);
      ctx.lineWidth = 2;
      var lowConf = p.conf != null && p.conf < 0.45;
      ctx.strokeStyle = lowConf ? '#f5a623' : (p.color === 1 ? '#e53935' : '#00acc1');
      ctx.stroke();
    });
  }

  $('rect-canvas').addEventListener('click', function (e) {
    if (!scanResult || !scanResult.grid) return;
    var rb = this.getBoundingClientRect(); if (!rb.width || !rb.height) return;
    var u = (e.clientX - rb.left) * this.width / rb.width;
    var v = (e.clientY - rb.top) * this.height / rb.height;
    var g = scanResult.grid;
    var gx0 = g.mx != null ? g.mx : g.margin, gy0 = g.my != null ? g.my : g.margin;
    var gcx = g.cx != null ? g.cx : g.cell, gcy = g.cy != null ? g.cy : g.cell;
    var i = Math.round((u - gx0) / gcx), j = Math.round((v - gy0) / gcy);
    var nSize = scanResult.size || size;
    if (i < 0 || j < 0 || i >= nSize || j >= nSize) return;
    var idx = -1;
    for (var k = 0; k < scanResult.points.length; k++) {
      if (scanResult.points[k].x === i && scanResult.points[k].y === j) { idx = k; break; }
    }
    if (idx < 0) scanResult.points.push({ x: i, y: j, color: 1, conf: 1 });
    else if (scanResult.points[idx].color === 1) scanResult.points[idx].color = 2;
    else scanResult.points.splice(idx, 1);
    drawRectOverlay();
    updateScanCount();
  });

  bind('scan-apply', function () {
    $('scan-modal').style.display = 'none';
    applyScanResult(scanResult);
  });

  bind('btn-scan-demo', function () {
    applyScanResult(BoardScan.demo(Math.min(size, 9)));
  });

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c];
    });
  }

  // 云设置
  function refreshCloud() {
    var btn = $('btn-cloud'), st = $('cloud-status');
    if (Zhizi.isMock()) { btn.textContent = '模拟模式'; btn.className = 'cloud-btn mock'; st.textContent = '模拟模式（无需账号）'; }
    else if (Zhizi.getProvider() === 'custom') {
      var ok = Zhizi.isCustomWsValid();
      btn.textContent = ok ? '自建算力' : 'WSS 未设'; btn.className = ok ? 'cloud-btn on' : 'cloud-btn';
      st.textContent = ok ? ('自建算力：' + Zhizi.getCustomWs()) : '请填写有效的 wss:// 地址';
    }
    else if (Zhizi.isLoggedIn()) { btn.textContent = '已连接智子'; btn.className = 'cloud-btn on'; st.textContent = '智子云已登录' + (Zhizi.getRemember() ? '（记住）' : '（本次会话）'); }
    else { btn.textContent = '未连接'; btn.className = 'cloud-btn'; st.textContent = '未登录（点下方登录；或开模拟模式）'; }
  }
  bind('btn-cloud', function () { switchTab('settings'); });
  bind('btn-login', function () {
    var id = $('cloud-id').value.trim(), pwd = $('cloud-pwd').value;
    if (!id || !pwd) { toast('请填写账号和密码'); return; }
    toast('登录中…');
    Zhizi.loginPassword(id, pwd).then(function () { refreshCloud(); toast('登录成功'); })
      .catch(function (e) { toast('登录失败：' + e.message, 4000); });
  });
  bind('btn-sendcode', function () {
    var id = $('cloud-id').value.trim(); if (!id) { toast('请填写手机号/邮箱'); return; }
    Zhizi.sendCode(id).then(function () { toast('验证码已发送'); }).catch(function (e) { toast('发送失败：' + e.message); });
  });
  bind('btn-fastlogin', function () {
    var id = $('cloud-id').value.trim(), code = $('cloud-code').value.trim();
    if (!id || !code) { toast('请填写账号和验证码'); return; }
    Zhizi.loginCode(id, code).then(function () { refreshCloud(); toast('登录成功'); })
      .catch(function (e) { toast('登录失败：' + e.message, 4000); });
  });
  bind('btn-mock', function () {
    Zhizi.setMock(!Zhizi.isMock());
    $('btn-mock').textContent = Zhizi.isMock() ? '关闭模拟' : '模拟模式';
    refreshCloud(); toast(Zhizi.isMock() ? '模拟模式已开启' : '模拟模式已关闭');
  });
  bind('btn-logout', function () {
    Zhizi.logout();
    // 退出登录保留账号密码（下次可一键重登），仅清 token；想彻底清除需关掉自动登录并清字段
    refreshCloud(); toast('已退出（账号密码仍保留）');
  });
  if ($('chk-autologin')) {
    $('chk-autologin').addEventListener('change', function () {
      Zhizi.setAutoLogin(this.checked);
      toast(this.checked ? '账号密码将常驻并启动自动登录' : '已关闭自动登录');
    });
  }
  // 账号/密码输入框改动即保存到本机（即便不点登录，下次打开也在）
  ['cloud-id', 'cloud-pwd'].forEach(function (id) {
    var el = $(id); if (!el) return;
    el.addEventListener('change', function () {
      Zhizi.saveAccount($('cloud-id').value.trim(), $('cloud-pwd').value);
    });
  });
  bind('btn-saveargs', function () { Zhizi.setArgs($('inp-args').value.trim()); toast('参数已保存（手动覆盖组合）'); });
  bind('btn-diag', function () {
    var d = Zhizi.diagnose();
    var lines = [
      '连接就绪：' + (d.ready ? '是' : '否'),
      '已登录：' + (d.token ? '是' : '否'),
      '算力来源：' + (d.provider === 'custom' ? '自建 WSS' : '智子云'),
      '当前参数：' + d.args,
      '最近错误：' + (d.lastError || '无')
    ];
    if (d.stderr) lines.push('引擎 stderr：' + d.stderr.slice(-300));
    if (d.lines && d.lines.length) lines.push('GTP 输出（末 ' + d.lines.length + ' 行）：\n' + d.lines.join('\n'));
    else lines.push('GTP 输出：空（若如此仍超时，多为引擎未启动/余额不足）');
    $('diag-out').textContent = lines.join('\n');
    $('diag-box').style.display = 'block';
  });
  bind('diag-close', function () { $('diag-box').style.display = 'none'; });
  function syncArgs() { $('inp-args').value = Zhizi.getArgs(); }
  $('sel-gpu').addEventListener('change', function () {
    Zhizi.setGpu(this.value); syncArgs();
    toast('算力档位已切换为 ' + this.value + '，下次分析生效');
  });
  $('sel-model').addEventListener('change', function () {
    Zhizi.setModel(this.value); syncArgs();
    toast('模型已切换为 ' + this.value + '，下次分析生效');
  });
  $('sel-backend').addEventListener('change', function () {
    Zhizi.setBackend(this.value); syncArgs();
    toast('引擎后端已切换为 ' + this.value + '，下次分析生效');
  });
  $('chk-remember').addEventListener('change', function () {
    Zhizi.setRemember(this.checked);
    toast(this.checked ? '已开启记住登录' : '已关闭记住登录（下次需重新登录）');
  });
  $('sel-provider').addEventListener('change', function () {
    var custom = this.value === 'custom';
    Zhizi.setProvider(this.value);
    $('custom-ws-box').style.display = custom ? '' : 'none';
    $('zhizi-login-box').style.display = custom ? 'none' : '';
    $('zhizi-plan-box').style.display = custom ? 'none' : '';
    refreshCloud();
    toast(custom ? '已切到自建算力（KataGo WSS）' : '已切到智子云');
  });
  $('inp-customws').addEventListener('change', function () {
    Zhizi.setCustomWs(this.value);
    toast(Zhizi.isCustomWsValid() ? 'WSS 地址已保存' : 'WSS 地址格式可能不对');
  });

  // ---------- 启动 ----------
  function init() {
    $('inp-args').value = Zhizi.getArgs();
    $('sel-gpu').value = Zhizi.getGpu();
    $('sel-model').value = Zhizi.getModel();
    $('sel-backend').value = Zhizi.getBackend();
    $('chk-remember').checked = Zhizi.getRemember();
    if ($('chk-autologin')) $('chk-autologin').checked = Zhizi.getAutoLogin();
    if ($('cloud-id')) $('cloud-id').value = Zhizi.getAccountId();
    if ($('cloud-pwd')) $('cloud-pwd').value = Zhizi.getAccountPwd();
    $('sel-provider').value = Zhizi.getProvider();
    $('inp-customws').value = Zhizi.getCustomWs();
    var custom = Zhizi.getProvider() === 'custom';
    $('custom-ws-box').style.display = custom ? '' : 'none';
    $('zhizi-login-box').style.display = custom ? 'none' : '';
    $('zhizi-plan-box').style.display = custom ? 'none' : '';
    $('btn-mock').textContent = Zhizi.isMock() ? '关闭模拟' : '模拟模式';
    refreshCloud();
    // 启动自动登录：账号密码常驻且未登录时，静默重新登录
    if (Zhizi.getAutoLogin() && !Zhizi.isLoggedIn() && Zhizi.getAccountId() && Zhizi.getAccountPwd()) {
      toast('正在自动登录…', 4000);
      Zhizi.autoLogin().then(function (ok) {
        refreshCloud();
        toast(ok ? '已自动登录智子云' : '自动登录失败，请到设置页检查账号密码');
      });
    }
    renderKifuList();
    resizeCanvas();
    window.addEventListener('resize', resizeCanvas);
    // 滚动停下 / 回到前台时重画鹰眼柱状图与曲线（WebView 滚出视野后画布可能变空白）
    var mainEl = document.querySelector('.main');
    if (mainEl) mainEl.addEventListener('scroll', repaintEagleCharts, { passive: true });
    window.addEventListener('scroll', repaintEagleCharts, { passive: true });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) repaintEagleCharts(); });
    newGame(19, 7.5);
    updateNav();
  }
  init();

  // 供自动化测试
  window.__App = {
    engine: function () { return engine; },
    newGame: newGame, aiMove: aiMove, hint: hint, review: review,
    loadKifu: loadKifu, saveCurrent: saveCurrent
  };
})();
