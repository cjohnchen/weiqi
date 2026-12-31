/*
 * 可视化 —— 围棋助手
 * 依赖：无（纯 DOM/Canvas）。对外 window.Viz：
 *   candidates(el, res, size, onPick, selectedIdx)  候选着法列表（可点选看变化）
 *   curve(canvas, blackWr[])     胜率曲线（黑方视角 0-1）
 *   heat(canvas, engine, losses) 问题手热力（losses: [{x,y,loss}]）
 *   lossChart(canvas, data, mode, currentMoveNo, onPick) 超级鹰眼损失柱状图（逐手，点柱跳该手）
 *   clearHeat(canvas)            清除热力
 */
(function () {
  'use strict';
  var LETTERS = 'ABCDEFGHJKLMNOPQRSTUVWXYZ';
  // 失误手定义（用户标准）：胜率损失 ≥ 10 个百分点，或 目数损失 ≥ 3 目（任一满足）
  var BLUNDER_WIN = 0.10, BLUNDER_SCORE = 3;
  function isBlunder(d) {
    return (d.winLoss != null && d.winLoss >= BLUNDER_WIN) || (d.scoreLoss != null && d.scoreLoss >= BLUNDER_SCORE);
  }

  function candidates(el, res, size, onPick, selectedIdx) {
    if (!el) return;
    el.innerHTML = '';
    if (!res || !res.candidates || !res.candidates.length) return;
    var top = res.candidates.slice(0, 5); // 只显示前五位，与棋盘中文序号一一对应（列表用阿拉伯数字）
    top.forEach(function (c, i) {
      var row = document.createElement('div');
      row.className = 'cand-row' + (i === 0 ? ' top' : '') + (i === selectedIdx ? ' sel' : '');
      var coord = c.x >= 0 ? (LETTERS[c.x] + (size - c.y)) : '停一手';
      var wr = c.winrate != null ? (c.winrate * 100).toFixed(1) + '%' : '—';
      var lead = c.scoreLead != null ? (c.scoreLead >= 0 ? '+' : '') + c.scoreLead.toFixed(1) : '—';
      row.innerHTML = '<span class="cand-i">' + (i + 1) + '</span>' +
        '<span class="cand-coord">' + coord + '</span>' +
        '<span class="cand-wr">胜 ' + wr + '</span>' +
        '<span class="cand-lead">' + lead + '</span>' +
        '<span class="cand-vis">' + (c.visits || 0) + ' vis</span>';
      if (typeof onPick === 'function') {
        row.setAttribute('role', 'button');
        row.title = '点此看该点的后续下法';
        (function (idx, cand) {
          row.addEventListener('click', function () { onPick(cand, idx); });
        })(i, c);
      }
      el.appendChild(row);
    });
  }

  // 黑方胜率折线：blackWr 为每手结束后黑方胜率（0-1）
  function curve(canvas, blackWr) {
    if (!canvas || !blackWr || !blackWr.length) return;
    var dpr = window.devicePixelRatio || 1;
    var w = canvas.clientWidth || 300, h = canvas.clientHeight || 120;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    var c = canvas.getContext('2d'); c.scale(dpr, dpr);
    c.clearRect(0, 0, w, h);
    // 网格与 50% 基线
    c.strokeStyle = 'rgba(128,128,128,.25)'; c.lineWidth = 1;
    [0.25, 0.5, 0.75].forEach(function (p) {
      var y = h - p * h; c.beginPath(); c.moveTo(0, y); c.lineTo(w, y); c.stroke();
    });
    c.strokeStyle = 'rgba(128,128,128,.45)';
    c.beginPath(); c.moveTo(0, h / 2); c.lineTo(w, h / 2); c.stroke();
    var n = blackWr.length;
    var px = function (i) { return n === 1 ? w / 2 : (i / (n - 1)) * (w - 8) + 4; };
    var py = function (v) { return h - Math.max(0, Math.min(1, v)) * (h - 8) - 4; };
    // 面积填充（黑优偏红、白优偏蓝）用渐变近似：整体淡红
    var grad = c.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, 'rgba(192,57,43,.18)'); grad.addColorStop(1, 'rgba(43,108,255,.12)');
    c.beginPath(); c.moveTo(px(0), h);
    for (var i = 0; i < n; i++) c.lineTo(px(i), py(blackWr[i]));
    c.lineTo(px(n - 1), h); c.closePath(); c.fillStyle = grad; c.fill();
    // 折线
    c.beginPath();
    for (var j = 0; j < n; j++) { j === 0 ? c.moveTo(px(j), py(blackWr[j])) : c.lineTo(px(j), py(blackWr[j])); }
    c.strokeStyle = '#c0392b'; c.lineWidth = 2; c.stroke();
    // 端点
    c.fillStyle = '#c0392b';
    c.beginPath(); c.arc(px(n - 1), py(blackWr[n - 1]), 3, 0, 7); c.fill();
  }

  // 问题手热力：在棋盘上按 loss 值给交叉点着色（半透明），不覆盖棋子
  function heat(canvas, engine, losses) {
    if (!canvas || !engine) return;
    var dpr = window.devicePixelRatio || 1;
    var board = canvas.parentElement.querySelector('#board');
    var W = board ? board.width : canvas.clientWidth;
    var n = engine.size;
    canvas.width = W; canvas.height = W;
    canvas.style.width = board ? board.style.width : '';
    canvas.style.height = board ? board.style.height : '';
    var c = canvas.getContext('2d'); c.clearRect(0, 0, W, W);
    var pad = W * 0.055, step = (W - pad * 2) / (n - 1), R = Math.max(4, step * 0.46);
    (losses || []).forEach(function (p) {
      if (!p || p.x < 0) return;
      // 只画失误手（sev≥1：胜率损失≥10点 或 目数损失≥3目）
      var sev = p.sev != null ? p.sev : Math.max((p.loss || 0) / BLUNDER_WIN, (p.scoreLoss || 0) / BLUNDER_SCORE);
      if (sev < 0.999) return;
      var cx = pad + p.x * step, cy = pad + p.y * step;
      var alpha = Math.min(0.78, 0.30 + Math.min(1, sev - 1) * 0.30);
      var col = sev >= 2.5 ? '192,57,43' : (sev >= 1.5 ? '230,126,34' : '241,196,15');
      c.fillStyle = 'rgba(' + col + ',' + alpha.toFixed(2) + ')';
      c.beginPath(); c.arc(cx, cy, R * 1.05, 0, 7); c.fill();
      c.strokeStyle = 'rgba(' + col + ',.9)'; c.lineWidth = Math.max(1, W / 400);
      c.stroke();
    });
  }
  function clearHeat(canvas) { if (canvas) { var c = canvas.getContext('2d'); c.clearRect(0, 0, canvas.width, canvas.height); } }

  // 超级鹰眼失误柱状图：只画「失误」的手（win=胜率损失>0.8%，score=目数损失>0.5 目），点柱回调 onPick(moveNo)
  // data: [{moveNo, winLoss, scoreLoss, coord, color}]
  function lossChart(canvas, data, mode, currentMoveNo, onPick) {
    if (!canvas) return;
    var dpr = window.devicePixelRatio || 1;
    var w = canvas.clientWidth || 320, h = canvas.clientHeight || 112;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    var c = canvas.getContext('2d'); c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);
    var all = (data || []).slice().sort(function (a, b) { return a.moveNo - b.moveNo; });
    // 只保留失误手：胜率损失 ≥10 个百分点，或 目数损失 ≥3 目（任一满足）
    var arr = all.filter(isBlunder);
    var n = arr.length;
    var padL = 24, padR = 6, padT = 12, padB = 18;
    var cw = Math.max(20, w - padL - padR), ch = Math.max(20, h - padT - padB);
    if (!n) {
      c.textAlign = 'center'; c.textBaseline = 'middle';
      c.fillStyle = '#888'; c.font = '12px sans-serif';
      c.fillText('本局暂无失误（没有明显损失的手）', w / 2, h / 2);
      canvas.onclick = null; canvas.onmousemove = null; canvas.title = '';
      return;
    }
    var bw = Math.min(cw / n, 64);            // 柱宽上限，少柱时居中不拉满
    var x0 = padL + (cw - bw * n) / 2;
    function valOf(d) {
      var v = mode === 'score' ? d.scoreLoss : (d.winLoss != null ? d.winLoss * 100 : null);
      return (v == null || !isFinite(v) || v <= 0) ? 0 : v;
    }
    var vals = arr.map(valOf);
    var maxV = Math.max.apply(null, [mode === 'score' ? 3 : 10].concat(vals));
    maxV *= 1.12;
    var yOf = function (v) { return padT + ch - Math.max(0, Math.min(1, v / maxV)) * ch; };
    // 网格与阈值参考线
    c.font = '10px sans-serif'; c.textAlign = 'right'; c.textBaseline = 'middle';
    [0, maxV / 2, maxV].forEach(function (v) {
      var y = yOf(v);
      c.strokeStyle = 'rgba(128,128,128,.22)'; c.lineWidth = 1;
      c.beginPath(); c.moveTo(padL, y); c.lineTo(w - padR, y); c.stroke();
      c.fillStyle = '#888'; c.fillText(v.toFixed(mode === 'score' ? 1 : 0), padL - 3, y);
    });
    // 失误门槛参考线（胜率 10 点 / 目数 3 目）
    c.save(); c.setLineDash([3, 3]);
    var thV = mode === 'score' ? BLUNDER_SCORE : BLUNDER_WIN * 100;
    if (thV < maxV) {
      var ty = yOf(thV);
      c.strokeStyle = 'rgba(192,57,43,.45)';
      c.beginPath(); c.moveTo(padL, ty); c.lineTo(w - padR, ty); c.stroke();
    }
    c.restore();
    // 逐手柱
    for (var i = 0; i < n; i++) {
      var v = vals[i], x = x0 + i * bw, gap = Math.min(2, bw * 0.18);
      var top = yOf(v), bh = padT + ch - top;
      var isCur = currentMoveNo > 0 && arr[i].moveNo === currentMoveNo;
      var sevB = arr[i].sev != null ? arr[i].sev
        : Math.max((arr[i].winLoss || 0) / BLUNDER_WIN, (arr[i].scoreLoss || 0) / BLUNDER_SCORE);
      var col = sevB >= 2.5 ? '#c0392b' : (sevB >= 1.5 ? '#e67e22' : '#f1c40f');
      c.fillStyle = col;
      c.fillRect(x + gap / 2, v > 0 ? top : (padT + ch - 2), Math.max(1.5, bw - gap), v > 0 ? Math.max(2, bh) : 2);
      // 当前定位手：柱顶小标记 + 底部高亮条
      if (isCur) {
        c.fillStyle = '#2b6cff';
        c.fillRect(x + gap / 2, padT + ch, Math.max(1.5, bw - gap), 3);
        c.beginPath(); c.arc(x + bw / 2, Math.max(padT + 3, top - 5), 2.5, 0, 7); c.fill();
      }
    }
    // X 轴：每根柱下面直接标手数（柱多时按间隔标）
    c.fillStyle = '#888'; c.textAlign = 'center'; c.textBaseline = 'top';
    var mkFont = bw >= 16 ? 9 : 8;
    c.font = mkFont + 'px sans-serif';
    var stepN = bw >= 15 ? 1 : (bw >= 9 ? 2 : 4);
    for (var k = 0; k < n; k++) {
      if (k % stepN === 0 || k === n - 1) {
        c.fillText(String(arr[k].moveNo), x0 + (k + 0.5) * bw, padT + ch + 4);
      }
    }
    // 点击柱子 → 跳到该手（只绑一次，避免逐手刷新累积监听器）
    canvas.onclick = function (e) {
      if (!n || typeof onPick !== 'function') return;
      var rect = canvas.getBoundingClientRect();
      var x = e.clientX - rect.left;
      var idx = Math.floor((x - x0) / bw);
      if (idx < 0 || idx >= n) return;
      onPick(arr[idx].moveNo, arr[idx], valOf(arr[idx]));
    };
    canvas.onmousemove = function (e) {
      if (!n) return;
      var rect = canvas.getBoundingClientRect();
      var idx = Math.floor((e.clientX - rect.left - x0) / bw);
      if (idx < 0 || idx >= n) { canvas.title = ''; return; }
      var d = arr[idx];
      canvas.title = '第 ' + d.moveNo + ' 手' + (d.coord ? ' (' + d.coord + ')' : '') +
        ' · ' + (mode === 'score' ? '目数损失 ' + (d.scoreLoss != null ? d.scoreLoss.toFixed(1) : '—')
          : '胜率损失 ' + (d.winLoss != null ? (d.winLoss * 100).toFixed(1) + '%' : '—')) +
        ' · 点击回到该手之前（看 AI 正确着法）';
    };
  }

  window.Viz = { candidates: candidates, curve: curve, heat: heat, lossChart: lossChart, clearHeat: clearHeat };
})();
