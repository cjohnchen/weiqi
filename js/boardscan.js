/*
 * 棋盘同步（透视校正版）—— 围棋助手
 * 斜拍照片 → 用户点选棋盘四角 → 单应性变换(homography)拉正 → 正视图自动对齐网格
 *        → 逐点 RGB/亮度/饱和度 + 局部背景自适应分类 → 人工逐点微调 → 落到棋盘。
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

  // 暗线响应投影：vertical=true 累计每条 x 列的"比左右更暗"的像素，找竖向网格线
  function lineProfile(gray, W, H, vertical) {
    var prof = new Float32Array(vertical ? W : H);
    for (var y = 2; y < H - 2; y++) {
      var base = y * W;
      for (var x = 2; x < W - 2; x++) {
        var i = base + x, L = gray[i];
        if (vertical) {
          var v = Math.min(gray[i - 2], gray[i + 2]) - L;
          if (v > 0) prof[x] += v;
        } else {
          var h = Math.min(gray[i - 2 * W], gray[i + 2 * W]) - L;
          if (h > 0) prof[y] += h;
        }
      }
    }
    return prof;
  }

  // 在投影上搜索网格 (p0, cell)：让 size 条线位置上的暗线响应和最大；检测不到则回退默认
  function fitAxis(prof, len, size, defP0, defCell) {
    function scoreOf(p0, cell) {
      var s = 0;
      for (var k = 0; k < size; k++) {
        var idx = Math.round(p0 + k * cell);
        if (idx <= 0 || idx >= len - 1) continue;
        var m = prof[idx];
        if (prof[idx - 1] > m) m = prof[idx - 1];
        if (prof[idx + 1] > m) m = prof[idx + 1];
        s += m;
      }
      return s;
    }
    var best = { p0: defP0, cell: defCell, score: scoreOf(defP0, defCell) };
    var cellLo = Math.max(8, (len * 0.70) / (size - 1));
    var cellHi = Math.min(len * 0.98, (len * 1.02) / (size - 1));
    var p0Hi = Math.min(len * 0.16, len - (size - 1) * cellLo);
    for (var cell = cellLo; cell <= cellHi + 1e-6; cell += 0.5) {
      var maxP0 = Math.min(p0Hi, len - 1 - (size - 1) * cell);
      for (var p0 = 0; p0 <= maxP0; p0 += 1) {
        var sc = scoreOf(p0, cell);
        if (sc > best.score) best = { p0: p0, cell: cell, score: sc };
      }
    }
    var defScore = scoreOf(defP0, defCell);
    if (best.score < defScore * 1.03) return { p0: defP0, cell: defCell, ok: false };
    return { p0: best.p0, cell: best.cell, ok: true };
  }

  function median(arr) {
    if (!arr.length) return 0;
    var a = arr.slice().sort(function (x, y) { return x - y; });
    return a[Math.floor(a.length / 2)];
  }

  // 在校正后的正视图上按 size×size 自动对齐网格并采样交叉点
  function sample(rect, size) {
    var W = rect.width, HH = rect.height;
    var d = rect.getContext('2d').getImageData(0, 0, W, HH).data;
    var N = Math.min(W, HH);
    var defMargin = Math.round(N * 30 / 720);
    var defCell = (N - 2 * defMargin) / (size - 1);

    // 灰度图 + 网格线自动对齐（用户点的四角有偏差也能找回网格）
    var gray = new Float32Array(W * HH);
    for (var i = 0, p = 0; i < W * HH; i++, p += 4) {
      gray[i] = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
    }
    var fitX = fitAxis(lineProfile(gray, W, HH, true), W, size, defMargin, defCell);
    var fitY = fitAxis(lineProfile(gray, W, HH, false), HH, size, defMargin, defCell);
    var mx = fitX.p0, my = fitY.p0, cx = fitX.cell, cy = fitY.cell;

    var r = Math.max(4, Math.round(Math.min(cx, cy) * 0.40));
    var nodes = [];
    for (var gy = 0; gy < size; gy++) {
      for (var gx = 0; gx < size; gx++) {
        var px0 = mx + gx * cx, py0 = my + gy * cy;
        var n = 0, sr = 0, sg = 0, sb = 0, sL = 0;
        for (var dy = -r; dy <= r; dy += 1) {
          for (var dx = -r; dx <= r; dx += 1) {
            if (dx * dx + dy * dy > r * r) continue;
            var x = Math.round(px0 + dx), y = Math.round(py0 + dy);
            if (x < 0 || y < 0 || x >= W || y >= HH) continue;
            var pp = (y * W + x) * 4;
            var R = d[pp], G = d[pp + 1], B = d[pp + 2];
            var L = 0.299 * R + 0.587 * G + 0.114 * B;
            sr += R; sg += G; sb += B; sL += L; n++;
          }
        }
        if (!n) { nodes.push(null); continue; }
        var mr = sr / n, mg = sg / n, mb = sb / n;
        var maxc = Math.max(mr, mg, mb), minc = Math.min(mr, mg, mb);
        nodes.push({
          r: mr, g: mg, b: mb, L: sL / n,
          sat: maxc > 0 ? (maxc - minc) / maxc : 0,
          warm: mr - mb,
          x: gx, y: gy
        });
      }
    }

    // 背景（木色）基准：暖色度最高的前六成（空点主导）取中位色
    var valid = nodes.filter(function (nd) { return !!nd; });
    var byWarm = valid.slice().sort(function (a, b) { return b.warm - a.warm; });
    var bgSet = byWarm.slice(0, Math.max(1, Math.round(byWarm.length * 0.62)));
    var bg = {
      L: median(bgSet.map(function (q) { return q.L; })),
      sat: median(bgSet.map(function (q) { return q.sat; }))
    };

    function classify(nd, ref) {
      var L = nd.L, sat = nd.sat;
      if (L < ref.L * 0.66 || L < ref.L - 46) return 1;   // 黑子：比木色暗很多
      if ((L > ref.L + 12 && sat < ref.sat * 0.66) || L > ref.L + 58) return 2; // 白子：亮且偏中性
      return 0;
    }

    // 第一遍：全局背景分类，用来找"空点"
    nodes.forEach(function (nd) { if (nd) nd.c1 = classify(nd, bg); });

    // 局部背景：用周围空点的平均色，缓解光照一边亮一边暗
    var RAD = 2;
    function localRef(gx, gy) {
      var sumL = 0, sumS = 0, cnt = 0;
      for (var dy = -RAD; dy <= RAD; dy++) {
        for (var dx = -RAD; dx <= RAD; dx++) {
          var xx = gx + dx, yy = gy + dy;
          if (xx < 0 || yy < 0 || xx >= size || yy >= size) continue;
          var nd = nodes[yy * size + xx];
          if (!nd || nd.c1 !== 0) continue;
          sumL += nd.L; sumS += nd.sat; cnt++;
        }
      }
      if (cnt < 2) return bg;
      return { L: sumL / cnt, sat: sumS / cnt };
    }

    var pts = [];
    nodes.forEach(function (nd) {
      if (!nd) return;
      var ref = localRef(nd.x, nd.y);
      var color = classify(nd, ref);
      if (!color) return;
      var conf;
      if (color === 1) conf = (ref.L - nd.L) / Math.max(20, ref.L * 0.35);
      else conf = (nd.L - ref.L) / 55;
      conf = Math.max(0.15, Math.min(1, Number(conf.toFixed(2))));
      pts.push({ x: nd.x, y: nd.y, color: color, conf: conf });
    });

    return {
      points: pts, bg: Math.round(bg.L),
      grid: { margin: (mx + my) / 2, cell: (cx + cy) / 2, N: N, mx: mx, my: my, cx: cx, cy: cy }
    };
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
