/*
 * チャート形状スクリーナーの計算部分（画面とは独立）。
 * ブラウザでは window.Screener、Node.js では require() で使えます。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.Screener = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // ------------------------------------------------------------ データ準備

  /** prices.json を計算しやすい形にする。欠けている日は前日の終値で埋める。 */
  function prepare(data) {
    const D = data.dates.length;
    const stocks = [];
    for (const s of data.stocks) {
      const close = new Float64Array(D);
      const vol = new Float64Array(D);
      let last = NaN, first = -1, valid = 0;
      for (let i = 0; i < D; i++) {
        const p = s.p[i];
        if (p != null && p > 0) { last = p; valid++; if (first < 0) first = i; }
        close[i] = last;
        const v = s.v ? s.v[i] : null;
        vol[i] = v == null ? 0 : v;
      }
      if (first < 0) continue;
      stocks.push({
        code: s.c, name: s.n, sector: s.s || "",
        close, vol, first, valid,
        last: close[D - 1],
        prev: D >= 2 ? close[D - 2] : NaN,
        tradedToday: s.p[D - 1] != null,
      });
    }
    return { dates: data.dates, stocks, updated: data.updated, lastDate: data.lastDate };
  }

  /** 末尾 n 日分。上場前の日を含む場合は null。 */
  function tail(stock, n) {
    const D = stock.close.length;
    if (n > D || D - n < stock.first) return null;
    return stock.close.subarray(D - n);
  }

  // ------------------------------------------------------------ 指標

  function sma(arr, n) {
    const out = new Float64Array(arr.length).fill(NaN);
    let sum = 0, cnt = 0;
    for (let i = 0; i < arr.length; i++) {
      const x = arr[i];
      if (Number.isNaN(x)) { sum = 0; cnt = 0; continue; }
      sum += x; cnt++;
      if (cnt > n) { sum -= arr[i - n]; cnt = n; }
      if (cnt === n) out[i] = sum / n;
    }
    return out;
  }

  /** RSI（ワイルダー方式）。 */
  function rsi(arr, n = 14) {
    const out = new Float64Array(arr.length).fill(NaN);
    let gain = 0, loss = 0, seen = 0;
    for (let i = 1; i < arr.length; i++) {
      if (Number.isNaN(arr[i - 1]) || Number.isNaN(arr[i])) continue;
      const d = arr[i] - arr[i - 1];
      const g = d > 0 ? d : 0, l = d < 0 ? -d : 0;
      seen++;
      if (seen <= n) {
        gain += g; loss += l;
        if (seen === n) { gain /= n; loss /= n; }
        else continue;
      } else {
        gain = (gain * (n - 1) + g) / n;
        loss = (loss * (n - 1) + l) / n;
      }
      out[i] = loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss);
    }
    return out;
  }

  // ------------------------------------------------------------ 形で探す

  function zscore(arr) {
    const n = arr.length;
    let m = 0;
    for (let i = 0; i < n; i++) m += arr[i];
    m /= n;
    let v = 0;
    for (let i = 0; i < n; i++) v += (arr[i] - m) ** 2;
    const sd = Math.sqrt(v / n);
    const out = new Float64Array(n);
    if (sd === 0) return null;
    for (let i = 0; i < n; i++) out[i] = (arr[i] - m) / sd;
    return out;
  }

  /** 描いた線（画面座標の点列）を n 個の等間隔の値に直す。上が大きい値。 */
  function resampleStroke(points, width, height, n) {
    if (!points || points.length < 2) return null;
    const sum = new Float64Array(n), cnt = new Uint16Array(n);
    for (const p of points) {
      const x = Math.min(Math.max(p.x, 0), width);
      const b = Math.round((x / width) * (n - 1));
      sum[b] += height - p.y;
      cnt[b]++;
    }
    const filled = [];
    for (let i = 0; i < n; i++) if (cnt[i]) filled.push(i);
    if (filled.length < 2) return null;
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) out[i] = cnt[i] ? sum[i] / cnt[i] : NaN;
    // 間を直線でつなぎ、両端は一番近い値で延ばす
    for (let k = 0; k < filled.length - 1; k++) {
      const a = filled[k], b = filled[k + 1];
      for (let i = a + 1; i < b; i++) out[i] = out[a] + ((out[b] - out[a]) * (i - a)) / (b - a);
    }
    for (let i = 0; i < filled[0]; i++) out[i] = out[filled[0]];
    const lastF = filled[filled.length - 1];
    for (let i = lastF + 1; i < n; i++) out[i] = out[lastF];
    return out;
  }

  /** 描いた線が横幅のどれくらいを覆っているか（0〜1）。 */
  function strokeCoverage(points, width) {
    if (!points || points.length < 2) return 0;
    let lo = Infinity, hi = -Infinity;
    for (const p of points) { lo = Math.min(lo, p.x); hi = Math.max(hi, p.x); }
    return Math.max(0, Math.min(width, hi) - Math.max(0, lo)) / width;
  }

  function pearsonZ(za, zb) {
    let s = 0;
    for (let i = 0; i < za.length; i++) s += za[i] * zb[i];
    return s / za.length;
  }

  /**
   * 直近 n 日の値動きが pattern（長さ n）に似ている銘柄を探す。
   * 一致度 = 形の相関（0〜100%）。値動きの大きさ（最安値→最高値の幅）で足切りもできる。
   */
  function matchShape(prepared, pattern, n, opts = {}) {
    const minScore = opts.minScore ?? 0;
    const minRange = opts.minRangePct ?? 0;
    const zp = zscore(pattern);
    if (!zp) return [];
    const results = [];
    for (const st of prepared.stocks) {
      const seg = tail(st, n);
      if (!seg) continue;
      let lo = Infinity, hi = -Infinity;
      for (let i = 0; i < n; i++) { if (seg[i] < lo) lo = seg[i]; if (seg[i] > hi) hi = seg[i]; }
      const rangePct = ((hi - lo) / lo) * 100;
      if (rangePct < minRange) continue;
      const zs = zscore(seg);
      if (!zs) continue;
      const score = Math.max(0, pearsonZ(zp, zs)) * 100;
      if (score < minScore) continue;
      results.push({ stock: st, score, rangePct, changePct: ((seg[n - 1] - seg[0]) / seg[0]) * 100 });
    }
    results.sort((a, b) => b.score - a.score);
    return results;
  }

  /** よく使う形のひな形。t は 0〜1、戻り値は高さ（大きいほど高い）。 */
  const PRESETS = {
    rise:      { label: "右肩上がり",       f: (t) => t },
    fall:      { label: "右肩下がり",       f: (t) => 1 - t },
    vshape:    { label: "V字回復",          f: (t) => Math.abs(t - 0.5) * 2 },
    peak:      { label: "上昇から反落",     f: (t) => 1 - Math.abs(t - 0.5) * 2 },
    wbottom:   { label: "ダブルボトム",     f: (t) => 0.5 + 0.5 * Math.cos(t * 4 * Math.PI) },
    cup:       { label: "カップ（お椀型）", f: (t) => {
      if (t < 0.8) return 1 - Math.sin((t / 0.8) * Math.PI);
      const u = (t - 0.8) / 0.2;           // 取っ手：小さく下げてから上へ抜ける
      return 1 - 0.12 * Math.sin(u * Math.PI) * (1 - u) + 0.1 * u;
    } },
    pullback:  { label: "上昇後の押し目",   f: (t) => (t < 0.7 ? t / 0.7 : 1 - (t - 0.7) * 1.0) },
    breakout:  { label: "横ばい後に急騰",   f: (t) => (t < 0.75 ? 0.15 + 0.05 * Math.sin(t * 40) : 0.15 + (t - 0.75) * 3.4) },
    reversal:  { label: "下落後に底打ち反発", f: (t) => (t < 0.6 ? 1 - t / 0.6 : t < 0.8 ? 0.02 * Math.sin((t - 0.6) * 60) : (t - 0.8) * 2.5) },
  };

  function presetSeries(key, n) {
    const p = PRESETS[key];
    if (!p) return null;
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) out[i] = p.f(n === 1 ? 0 : i / (n - 1));
    return out;
  }

  // ------------------------------------------------------------ 条件で探す

  /*
   * 条件の種類と、その条件を満たすかの判定。
   * すべて「直近（最新の営業日）」を基準に判定します。
   */
  const CONDITIONS = {
    maCross: {
      label: "株価が移動平均線を抜けた",
      defaults: { ma: 25, within: 3, dir: "up" },
      test(st, c, ctx) {
        const ma = ctx.sma(st, c.ma);
        return crossedWithin(st.close, ma, c.within, c.dir, st.first + c.ma);
      },
    },
    goldenCross: {
      label: "短期線と長期線のクロス",
      defaults: { short: 5, long: 25, within: 5, dir: "up" },
      test(st, c, ctx) {
        const a = ctx.sma(st, c.short), b = ctx.sma(st, c.long);
        return crossedWithin(a, b, c.within, c.dir, st.first + Math.max(c.short, c.long));
      },
    },
    streak: {
      label: "連続して上がった／下がった",
      defaults: { days: 3, dir: "down" },
      test(st, c) {
        const D = st.close.length;
        if (D - c.days - 1 < st.first) return false;
        for (let i = D - c.days; i < D; i++) {
          const d = st.close[i] - st.close[i - 1];
          if (c.dir === "up" ? !(d > 0) : !(d < 0)) return false;
        }
        return true;
      },
    },
    change: {
      label: "一定期間の値上がり率・値下がり率",
      defaults: { days: 20, op: "gte", pct: 10 },
      test(st, c) {
        const D = st.close.length;
        const i0 = D - 1 - c.days;
        if (i0 < st.first) return false;
        const pct = ((st.close[D - 1] - st.close[i0]) / st.close[i0]) * 100;
        return c.op === "gte" ? pct >= c.pct : pct <= c.pct;
      },
    },
    newHighLow: {
      label: "高値・安値を更新",
      defaults: { days: 250, kind: "high" },
      test(st, c) {
        const D = st.close.length;
        const from = Math.max(st.first, D - c.days);
        if (D - from < Math.min(c.days, 20)) return false;
        const lastV = st.close[D - 1];
        for (let i = from; i < D - 1; i++) {
          if (c.kind === "high" ? st.close[i] >= lastV : st.close[i] <= lastV) return false;
        }
        return true;
      },
    },
    volumeSpike: {
      label: "出来高が急に増えた",
      defaults: { days: 20, times: 2 },
      test(st, c) {
        const D = st.vol.length;
        if (!st.tradedToday || D - 1 - c.days < st.first) return false;
        let s = 0;
        for (let i = D - 1 - c.days; i < D - 1; i++) s += st.vol[i];
        const avg = s / c.days;
        return avg > 0 && st.vol[D - 1] >= avg * c.times;
      },
    },
    rsi: {
      label: "RSI（売られすぎ・買われすぎ）",
      defaults: { period: 14, op: "lte", value: 30 },
      test(st, c, ctx) {
        const r = ctx.rsi(st, c.period);
        const v = r[r.length - 1];
        if (Number.isNaN(v)) return false;
        return c.op === "gte" ? v >= c.value : v <= c.value;
      },
    },
    deviation: {
      label: "移動平均線からの離れ具合（乖離率）",
      defaults: { ma: 25, op: "lte", pct: -10 },
      test(st, c, ctx) {
        const ma = ctx.sma(st, c.ma);
        const m = ma[ma.length - 1];
        if (Number.isNaN(m)) return false;
        const pct = ((st.last - m) / m) * 100;
        return c.op === "gte" ? pct >= c.pct : pct <= c.pct;
      },
    },
    price: {
      label: "株価の範囲",
      defaults: { min: 0, max: 0 },
      test(st, c) {
        if (c.min > 0 && st.last < c.min) return false;
        if (c.max > 0 && st.last > c.max) return false;
        return true;
      },
    },
  };

  /** a が b を直近 within 日以内に（dir 方向へ）抜けたか。 */
  function crossedWithin(a, b, within, dir, minIndex) {
    const D = a.length;
    for (let i = D - 1; i >= Math.max(1, D - within, minIndex); i--) {
      const p0 = a[i - 1] - b[i - 1], p1 = a[i] - b[i];
      if (Number.isNaN(p0) || Number.isNaN(p1)) continue;
      if (dir === "up" ? p0 <= 0 && p1 > 0 : p0 >= 0 && p1 < 0) {
        // 抜けた後に戻っていないこと（最新日も抜けた側にいる）
        const lastDiff = a[D - 1] - b[D - 1];
        return dir === "up" ? lastDiff > 0 : lastDiff < 0;
      }
    }
    return false;
  }

  function makeContext() {
    const smaCache = new Map(), rsiCache = new Map();
    return {
      sma(st, n) {
        const k = st.code + ":" + n;
        if (!smaCache.has(k)) smaCache.set(k, sma(st.close, n));
        return smaCache.get(k);
      },
      rsi(st, n) {
        const k = st.code + ":" + n;
        if (!rsiCache.has(k)) rsiCache.set(k, rsi(st.close, n));
        return rsiCache.get(k);
      },
    };
  }

  /** conds = [{type, ...params}]。すべて満たす銘柄を返す。 */
  function screen(prepared, conds) {
    const active = conds.filter((c) => CONDITIONS[c.type]);
    if (!active.length) return [];
    const ctx = makeContext();
    const out = [];
    const D = prepared.dates.length;
    for (const st of prepared.stocks) {
      if (Number.isNaN(st.last)) continue;
      let ok = true;
      for (const c of active) {
        if (!CONDITIONS[c.type].test(st, c, ctx)) { ok = false; break; }
      }
      if (!ok) continue;
      const i20 = Math.max(st.first, D - 21);
      out.push({ stock: st, changePct: ((st.last - st.close[i20]) / st.close[i20]) * 100 });
    }
    return out;
  }

  function dayChangePct(st) {
    return Number.isNaN(st.prev) ? NaN : ((st.last - st.prev) / st.prev) * 100;
  }

  return {
    prepare, tail, sma, rsi, zscore, resampleStroke, strokeCoverage, matchShape,
    PRESETS, presetSeries, CONDITIONS, screen, crossedWithin, dayChangePct,
  };
});
