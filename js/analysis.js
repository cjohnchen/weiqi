/*
 * 可视化 —— 围棋助手
 * 依赖：无（纯 DOM/Canvas）。对外 window.Viz：
 *   candidates(el, res, size, onPick, selectedIdx)  候选着法列表（可点选看变化）
 *   curve(canvas, blackWr[])     胜率曲线（黑方视角 0-1）
 *   heat(canvas, engine, losses) 问题手热力（losses: [{x,y,loss}]）
 *   clearHeat(canvas)            清除热力
 */
(function () {
  'use strict';
  var LETTERS = 'ABCDEFGHJKLMNOPQRSTUVWXYZ';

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
      if (p.x < 0 || p.loss == null || p.loss <= 0.01) return;
      var l = Math.min(0.2, p.loss); // loss 上限 20%（黑方胜率）
      var cx = pad + p.x * step, cy = pad + p.y * step;
      var alpha = Math.min(0.75, 0.18 + l * 3);
      var col = l > 0.1 ? '192,57,43' : (l > 0.05 ? '230,126,34' : '241,196,15');
      c.fillStyle = 'rgba(' + col + ',' + alpha.toFixed(2) + ')';
      c.beginPath(); c.arc(cx, cy, R * 1.05, 0, 7); c.fill();
      c.strokeStyle = 'rgba(' + col + ',.9)'; c.lineWidth = Math.max(1, W / 400);
      c.stroke();
    });
  }
  function clearHeat(canvas) { if (canvas) { var c = canvas.getContext('2d'); c.clearRect(0, 0, canvas.width, canvas.height); } }

  window.Viz = { candidates: candidates, curve: curve, heat: heat, clearHeat: clearHeat };
})();
