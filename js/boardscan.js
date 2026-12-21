/*
 * 棋盘同步（透视校正版）—— 围棋助手
 * 斜拍照片 → 用户点选棋盘四角 → 单应性变换(homography)拉正 → 正视图等距网格采样
 *        → 人工逐点微调 → 落到棋盘。
 * 纯 Canvas JS，无外部依赖。核心是四点单应性，真正支持斜拍/透视变形。
 *
 * 对外 window.BoardScan：
 *   prepare(img)            -> {w,h,dataUrl}  载入并缩放原图（内部缓存）
 *   rectify(corners, size)  -> {rect,points,bg,grid,size}  校正+识别
 *   solveH / warp / sample  供测试与调试
 *   demo(size)             示例结果
 * 说明：光照/反光仍可能影响采样，结果必须人工核对后再落盘。
 */
(function () {
  'use strict';

  var _src = null;

  // 载入图片并等比缩放到最长边 <=1280，缓存为离屏 canvas
  function prepare(img) {
    var W = img.naturalWidth || img.width, H = img.naturalHeight || img.height;
    if (!W || !H) throw new Error('图片尺寸无效');
    var maxSide = 1280, sc = Math.min(1, maxSide / Math.max(W, H));
    var c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(W * sc));
    c.height = Math.max(1, Math.round(H * sc));
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    _src = c;
    return { w: c.width, h: c.height, dataUrl: c.toDataURL('image/jpeg', 0.88) };
  }

  // 高斯消元求单应性 H（from → to），行优先 3x3，H[8]=1
  // 对应 4 对点：from[i]=(x,y), to[i]=(u,v)
  function solveH(from, to) {
    if (!from || !to || from.length !== 4 || to.length !== 4) throw new Error('需要四对对应点');
    var A = [], b = [];
    for (var i = 0; i < 4; i++) {
      var x = from[i].x, y = from[i].y, u = to[i].x, v = to[i].y;
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    for (var col = 0; col < 8; col++) {
      var piv = col;
      for (var r = col + 1; r < 8; r++) {
        if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
      }
      if (Math.abs(A[piv][col]) < 1e-10) throw new Error('四点退化（共线或重合），请重新点选');
      if (piv !== col) {
        var t = A[piv]; A[piv] = A[col]; A[col] = t;
        var tb = b[piv]; b[piv] = b[col]; b[col] = tb;
      }
      var d = A[col][col];
      for (var c2 = col; c2 < 8; c2++) A[col][c2] /= d;
      b[col] /= d;
      for (var r2 = 0; r2 < 8; r2++) {
        if (r2 === col) continue;
        var f = A[r2][col]; if (!f) continue;
        for (var c3 = col; c3 < 8; c3++) A[r2][c3] -= f * A[col][c3];
        b[r2] -= f * b[col];
      }
    }
    return [b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], 1];
  }

  // 逆映射 + 双线性插值：按 H（目标→源）把 src 重采样为 W×OH
  function warp(src, H, W, OH) {
    var out = document.createElement('canvas'); out.width = W; out.height = OH;
    var octx = out.getContext('2d');
    var od = octx.createImageData(W, OH);
    var sd = src.getContext('2d').getImageData(0, 0, src.width, src.height).data;
    var sw = src.width, sh = src.height, dd = od.data;
    for (var v = 0; v < OH; v++) {
      for (var u = 0; u < W; u++) {
        var den = H[6] * u + H[7] * v + H[8];
        var o = (v * W + u) * 4;
        if (Math.abs(den) < 1e-9) { dd[o] = dd[o + 1] = dd[o + 2] = 0; dd[o + 3] = 255; continue; }
        var sx = (H[0] * u + H[1] * v + H[2]) / den;
        var sy = (H[3] * u + H[4] * v + H[5]) / den;
        if (sx < 0 || sy < 0 || sx >= sw - 1 || sy >= sh - 1) {
          dd[o] = dd[o + 1] = dd[o + 2] = 0; dd[o + 3] = 255; continue;
        }
        var x0 = sx | 0, y0 = sy | 0, fx = sx - x0, fy = sy - y0;
        var p00 = (y0 * sw + x0) * 4, p10 = p00 + 4, p01 = p00 + sw * 4, p11 = p01 + 4;
        for (var k = 0; k < 3; k++) {
          var a = sd[p00 + k] * (1 - fx) + sd[p10 + k] * fx;
          var bb = sd[p01 + k] * (1 - fx) + sd[p11 + k] * fx;
          dd[o + k] = a * (1 - fy) + bb * fy;
        }
        dd[o + 3] = 255;
      }
    }
    octx.putImageData(od, 0, 0);
    return out;
  }

  function lumAt(d, W, x, y) {
    var p = ((y | 0) * W + (x | 0)) * 4;
    return 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
  }

  // 在校正后的正视图上按 size×size 等距网格采样交叉点
  function sample(rect, size) {
    var W = rect.width, HH = rect.height;
    var d = rect.getContext('2d').getImageData(0, 0, W, HH).data;
    var margin = 30, N = Math.min(W, HH);
    var cell = (N - 2 * margin) / (size - 1);
    var r = Math.max(4, Math.round(cell * 0.34));
    var avgs = [], ratios = [];
    for (var gy = 0; gy < size; gy++) {
      for (var gx = 0; gx < size; gx++) {
        var cx = margin + gx * cell, cy = margin + gy * cell;
        var sum = 0, cnt = 0, bright = 0;
        for (var dy = -r; dy <= r; dy += 2) {
          for (var dx = -r; dx <= r; dx += 2) {
            if (dx * dx + dy * dy > r * r) continue;
            var px = cx + dx, py = cy + dy;
            if (px < 0 || py < 0 || px >= W || py >= HH) continue;
            var L = lumAt(d, W, px, py);
            sum += L; cnt++;
            if (L > 205) bright++;
          }
        }
        avgs.push(cnt ? sum / cnt : 128);
        ratios.push(cnt ? bright / cnt : 0);
      }
    }
    // 多数交叉点为空 → 中位数即棋盘背景亮度（自适应光照）
    var sorted = avgs.slice().sort(function (a, b) { return a - b; });
    var bg = sorted[Math.floor(sorted.length / 2)];
    var pts = [];
    for (var i = 0; i < avgs.length; i++) {
      var a = avgs[i], ratio = ratios[i], color = 0, conf = 0;
      if (a < bg - 38) { color = 1; conf = Math.min(1, (bg - a) / 55); }       // 黑子
      else if (a > bg + 10 && ratio > 0.45) { color = 2; conf = Math.min(1, (a - bg) / 45); } // 白子
      if (color) pts.push({ x: i % size, y: (i / size) | 0, color: color, conf: Number(conf.toFixed(2)) });
    }
    return { points: pts, bg: Math.round(bg), grid: { margin: margin, cell: cell, N: N } };
  }

  // corners 顺序：左上、右上、右下、左下（源图坐标）
  function rectify(corners, size) {
    size = size || 19;
    if (!_src) throw new Error('请先拍照或选图');
    if (!corners || corners.length !== 4) throw new Error('请先点选四个角');
    var N = 720;
    var dst = [{ x: 0, y: 0 }, { x: N, y: 0 }, { x: N, y: N }, { x: 0, y: N }];
    var H = solveH(dst, corners); // 目标→源，供逆映射采样
    var rect = warp(_src, H, N, N);
    var s = sample(rect, size);
    return {
      rect: { w: N, h: N, dataUrl: rect.toDataURL('image/png') },
      points: s.points, bg: s.bg, grid: s.grid, size: size
    };
  }

  function demo(size) {
    size = size || 9;
    var seeds = [[2, 2, 1], [6, 6, 1], [2, 6, 2], [6, 2, 2], [4, 4, 1], [3, 4, 2], [4, 5, 1], [5, 4, 2]];
    var pts = seeds.filter(function (p) { return p[0] < size && p[1] < size; })
      .map(function (p) { return { x: p[0], y: p[1], color: p[2], conf: 0.95 }; });
    return { size: size, points: pts, grid: null, mock: true };
  }

  window.BoardScan = {
    prepare: prepare, rectify: rectify, solveH: solveH, warp: warp, sample: sample, demo: demo
  };
})();
