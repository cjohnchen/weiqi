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
  // 约束：用户点的是最外交叉点，19 条线应基本覆盖整幅（第一条在 10% 内，最后一条在 90%~101%）
  function fitAxis(prof, len, size, defP0, defCell, fixedCell) {
    function scoreOf(pr, p0, cell) {
      var s = 0;
      for (var k = 0; k < size; k++) {
        var idx = Math.round(p0 + k * cell);
        if (idx <= 0 || idx >= len - 1) continue;
        var m = pr[idx];
        if (pr[idx - 1] > m) m = pr[idx - 1];
        if (pr[idx + 1] > m) m = pr[idx + 1];
        s += m;
      }
      return s;
    }
    // 轻度平滑，压掉像素级噪声
    var sp = new Float32Array(len);
    for (var si = 0; si < len; si++) {
      sp[si] = (prof[si] + (si > 0 ? prof[si - 1] : 0) + (si + 1 < len ? prof[si + 1] : 0)) / 3;
    }
    function scoreS(p0, cell) { return scoreOf(sp, p0, cell); }
    var best = { p0: defP0, cell: fixedCell || defCell, score: scoreS(defP0, fixedCell || defCell) };
    var p0Hi = len * 0.12;
    if (fixedCell) p0Hi = Math.min(p0Hi, Math.max(0, len - (size - 1) * fixedCell));
    if (fixedCell) {
      for (var p0a = 0; p0a <= p0Hi; p0a += 1) {
        var sca = scoreS(p0a, fixedCell);
        if (sca > best.score) best = { p0: p0a, cell: fixedCell, score: sca };
      }
    } else {
      var endLo = len * 0.86, endHi = Math.min(len * 1.005, len - 1);
      function scan(maxP0, cur) {
        var b = cur;
        for (var p0 = 0; p0 <= maxP0; p0 += 1) {
          for (var end = endLo; end <= endHi; end += 1) {
            var cell = (end - p0) / (size - 1);
            if (cell < 8) continue;
            var sc = scoreS(p0, cell);
            if (sc > b.score) b = { p0: p0, cell: cell, score: sc };
          }
        }
        return b;
      }
      var wide = scan(p0Hi, best);
      // 用户点的是最外侧交叉点：优先“网格贴近画幅边缘”的解（p0 ≤ 8%），除非远处的解明显更优
      var narrow = scan(Math.min(p0Hi, len * 0.08), { p0: defP0, cell: defCell, score: scoreS(defP0, defCell) });
      best = (narrow.score >= wide.score * 0.9) ? narrow : wide;
    }
    // 局部峰 refine：每条预测线在 ±4px 找响应最大处，再最小二乘重估 (p0, cell)，做两轮
    function refine(p0, cell) {
      for (var it = 0; it < 3; it++) {
        var win = Math.max(4, Math.round(cell * 0.36));
        var ks = [], xs = [];
        for (var k = 0; k < size; k++) {
          var exp = p0 + k * cell;
          var lo = Math.max(1, Math.round(exp) - win), hi = Math.min(len - 2, Math.round(exp) + win);
          var bi = -1, bv = 0;
          for (var i = lo; i <= hi; i++) {
            if (sp[i] > bv) { bv = sp[i]; bi = i; }
          }
          if (bi > 0) { ks.push(k); xs.push(bi); }
        }
        if (ks.length < size * 0.6) break;
        var nn = ks.length, sk = 0, sx = 0, skk = 0, skx = 0;
        for (var j = 0; j < nn; j++) {
          sk += ks[j]; sx += xs[j]; skk += ks[j] * ks[j]; skx += ks[j] * xs[j];
        }
        var den = nn * skk - sk * sk;
        if (Math.abs(den) < 1e-9) break;
        var bb = (nn * skx - sk * sx) / den, aa = (sx - bb * sk) / nn;
        if (bb < 8) break;
        p0 = aa; cell = bb;
      }
      return { p0: p0, cell: cell };
    }
    var rf = refine(best.p0, best.cell);
    var rfScore = scoreS(rf.p0, rf.cell);
    // 只接受“同相位”的细化（偏移 < 0.45 格、间距变化 < 6%），防止被周期别名带偏一格
    var samePhase = Math.abs(rf.p0 - best.p0) < 0.45 * best.cell &&
      Math.abs(rf.cell - best.cell) < 0.06 * best.cell;
    if (samePhase && rfScore >= best.score * 0.96) best = { p0: rf.p0, cell: rf.cell, score: rfScore };
    var defScore = scoreS(defP0, fixedCell || defCell);
    if (best.score < defScore * 1.03) return { p0: defP0, cell: fixedCell || defCell, score: defScore, ok: false };
    return { p0: best.p0, cell: best.cell, score: best.score, ok: true };
  }

  function median(arr) {
    if (!arr.length) return 0;
    var a = arr.slice().sort(function (x, y) { return x - y; });
    return a[Math.floor(a.length / 2)];
  }

  // 在校正后的正视图上按 size×size 自动对齐网格并采样交叉点
  // gridIn 可选：{mx,my,cx,cy} 给定时不再自动对齐，直接按给定网格采样（手动微调用）
  function sample(rect, size, gridIn) {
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
    var mx, my, cx, cy;
    if (gridIn && gridIn.cx) {
      mx = gridIn.mx; my = gridIn.my; cx = gridIn.cx; cy = gridIn.cy;
    } else {
      var profX = lineProfile(gray, W, HH, true);
      var profY = lineProfile(gray, W, HH, false);
      var fitX = fitAxis(profX, W, size, defMargin, defCell, 0);
      var fitY = fitAxis(profY, HH, size, defMargin, defCell, 0);
      // 棋盘是方的，两个方向间距必须接近；若不一致，用分数高的一轴作为共同间距重搜另一轴
      if (fitX.cell / fitY.cell > 1.12 || fitY.cell / fitX.cell > 1.12) {
        if (fitX.score >= fitY.score) {
          fitY = fitAxis(profY, HH, size, defMargin, defCell, fitX.cell);
          fitX = fitAxis(profX, W, size, defMargin, defCell, fitY.cell);
        } else {
          fitX = fitAxis(profX, W, size, defMargin, defCell, fitY.cell);
          fitY = fitAxis(profY, HH, size, defMargin, defCell, fitX.cell);
        }
      }
      mx = fitX.p0; my = fitY.p0; cx = fitX.cell; cy = fitY.cell;
    }

    var r = Math.max(4, Math.round(Math.min(cx, cy) * 0.46));
    var rIn = r * 0.68, rRingIn = r * 0.80;
    var nodes = [];
    for (var gy = 0; gy < size; gy++) {
      for (var gx = 0; gx < size; gx++) {
        var px0 = mx + gx * cx, py0 = my + gy * cy;
        var n = 0, sr = 0, sg = 0, sb = 0, sL = 0;
        var nRing = 0, nIn = 0;
        var lums = [];
        for (var dy = -r; dy <= r; dy += 1) {
          for (var dx = -r; dx <= r; dx += 1) {
            var d2 = dx * dx + dy * dy;
            if (d2 > r * r) continue;
            var x = Math.round(px0 + dx), y = Math.round(py0 + dy);
            if (x < 0 || y < 0 || x >= W || y >= HH) continue;
            var pp = (y * W + x) * 4;
            var R = d[pp], G = d[pp + 1], B = d[pp + 2];
            var L = 0.299 * R + 0.587 * G + 0.114 * B;
            sr += R; sg += G; sb += B; sL += L; lums.push(L); n++;
            if (d2 >= rRingIn * rRingIn) nRing++;
            else if (d2 <= rIn * rIn) nIn++;
          }
        }
        if (!n) { nodes.push(null); continue; }
        var mr = sr / n, mg = sg / n, mb = sb / n;
        var maxc = Math.max(mr, mg, mb), minc = Math.min(mr, mg, mb);
        nodes.push({
          r: mr, g: mg, b: mb, L: sL / n, lums: lums, nRing: nRing, nIn: nIn,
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

    // 印刷棋谱的白子是「白底+黑圈+黑字」，和纸色几乎一样亮，必须靠圆环/数字的暗像素识别
    function classify(nd, ref) {
      var L = nd.L, sat = nd.sat;
      var darkFrac = nd.darkFrac != null ? nd.darkFrac : 0;
      // 黑子：整体很暗，或暗像素占多数
      if (L < ref.L * 0.66 || L < ref.L - 46 || darkFrac > 0.52) return 1;
      // 线稿/印刷白子：整圈都有暗边（ringCov 高），内部仍亮
      if (nd.ringCov != null && nd.ringCov > 0.58) return 2;
      // 木色/实体白子：亮圆盘、偏中性
      if ((L > ref.L + 12 && sat < ref.sat * 0.66) || L > ref.L + 58) return 2;
      return 0;
    }

    // 第一遍：全局背景分类，用来找"空点"（先算暗像素比例指标）
    nodes.forEach(function (nd) {
      if (!nd) return;
      // 计算该点的暗像素比例 / 环带暗比例
      var px0 = mx + nd.x * cx, py0 = my + nd.y * cy;
      var dth = bg.L * 0.72;
      var nDark = 0, nRing = 0, nRingDark = 0;
      for (var dy = -r; dy <= r; dy++) {
        for (var dx = -r; dx <= r; dx++) {
          var d2 = dx * dx + dy * dy;
          if (d2 > r * r) continue;
          var xx = Math.round(px0 + dx), yy = Math.round(py0 + dy);
          if (xx < 0 || yy < 0 || xx >= W || yy >= HH) continue;
          var Lv = lumAt(d, W, xx, yy);
          if (Lv < dth) nDark++;
          if (d2 >= rRingIn * rRingIn) { nRing++; if (Lv < dth) nRingDark++; }
        }
      }
      nd.darkFrac = nd.n ? nDark / nd.n : 0;
      nd.ringDark = nRing ? nRingDark / nRing : 0;
      // 环向覆盖率：在几个半径上取 24 个角度，看有多少角度是暗的（白子圆环整圈都暗，空点只有十字线）
      // 环向覆盖率（严）：24 个方向，每个方向在 0.30~0.52 格半径里找最暗点；
      // 只有最暗点“半径一致（同一圈）”的方向才计入——这样空点/摩尔纹的零星暗点不会拼成假圆环
      var minCell = Math.min(cx, cy);
      var hitR = [];
      for (var ai = 0; ai < 24; ai++) {
        var ang = ai * Math.PI * 2 / 24, ca = Math.cos(ang), sa = Math.sin(ang);
        var bestL = 1e9, bestR = 0;
        for (var rf = 0.30; rf <= 0.52; rf += 0.02) {
          var ax = Math.round(px0 + ca * minCell * rf), ay = Math.round(py0 + sa * minCell * rf);
          if (ax < 0 || ay < 0 || ax >= W || ay >= HH) continue;
          var Lq = lumAt(d, W, ax, ay);
          if (Lq < bestL) { bestL = Lq; bestR = rf; }
        }
        if (bestL < dth) hitR.push(bestR);
      }
      var cov = 0;
      if (hitR.length >= 12) {
        var sr = hitR.slice().sort(function (a, b) { return a - b; });
        var mdR = sr[Math.floor(sr.length / 2)], good = 0;
        for (var hi = 0; hi < hitR.length; hi++) {
          if (Math.abs(hitR[hi] - mdR) <= 0.07) good++;
        }
        cov = good / 24;
      }
      nd.ringCov = cov;
      nd.c1 = classify(nd, bg);
    });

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
      else {
        var byRing = nd.ringCov != null ? (nd.ringCov - 0.5) / 0.4 : 0; // 印刷白子看圆环覆盖率
        var byLum = (nd.L - ref.L) / 55;                              // 木色白子看亮度差
        conf = Math.max(byRing, byLum);
      }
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
    var N = 720, PAD = 30;
    // 四角映射到离边 30px 的方块，边线交叉点（第一/最后一行列）的棋子不被裁掉
    var dst = [{ x: PAD, y: PAD }, { x: N - PAD, y: PAD }, { x: N - PAD, y: N - PAD }, { x: PAD, y: N - PAD }];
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
