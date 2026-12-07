"use strict";

/* ============================================================
   种植环境监测 - 前端逻辑
   - 每 10 秒拉取一次 /api/data 并重绘（刷新时保持上一帧）
   - 三个小倍数折线图（每个指标一张单轴图，无第二轴）
   - 十字线 + 悬浮提示，支持键盘左右方向键
   ============================================================ */

/* ---------- 配置 ---------- */
const POLL_MS = 10 * 1000;        // 数据刷新间隔
const OFFLINE_MS = 5 * 60 * 1000; // 超过该时长无新数据视为设备离线
const SPARK_POINTS = 12;          // 卡片迷你趋势图取样点数
const CHART_HEIGHT = 170;   // 图表高度兜底值（实际取容器 CSS 高度，移动端更矮）
const MARGIN = { top: 14, right: 64, bottom: 26, left: 46 };          // 桌面/平板
const MARGIN_COMPACT = { top: 10, right: 56, bottom: 22, left: 40 };  // 窄屏（手机）

const METRICS = [
  { key: "temperature",   name: "空气温度", unit: "°C", color: "var(--series-1)" },
  { key: "humidity",      name: "空气湿度", unit: "%",  color: "var(--series-2)" },
  { key: "soil_moisture", name: "土壤湿度", unit: "%",  color: "var(--series-3)" },
];

const RANGES = [
  { hours: 1,   label: "1小时" },
  { hours: 6,   label: "6小时" },
  { hours: 24,  label: "24小时" },
  { hours: 168, label: "7天" },
];

/* ---------- 状态 ---------- */
let currentHours = 24;
let data = null;      // 最近一次 API 返回
let chartSel = {};    // metric.key -> 十字线选中点下标

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const errorEl = $("#error");
const kpiRow = $("#kpi-row");
const rangeSeg = $("#range-seg");
const chartsEl = $("#charts");
const tableBody = $("#table-body");
const tableNote = $("#table-note");
const statusWrap = $("#status-wrap");
const statusText = $("#status-text");
const statusTime = $("#status-time");
const themeBtn = $("#theme-btn");

/* ---------- 工具函数 ---------- */
function niceStep(range, target) {
  const raw = range / target;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = norm < 1.5 ? 1 : norm < 3.5 ? 2 : norm < 7.5 ? 5 : 10;
  return step * mag;
}

function fmt1(v) {
  return (Math.round(v * 10) / 10).toFixed(1);
}

function fmtTickNum(v, step) {
  const dec = step >= 1 ? 0 : step >= 0.1 ? 1 : 2;
  return v.toFixed(dec);
}

const p2 = (n) => String(n).padStart(2, "0");

function fmtClock(ts) {
  const d = new Date(ts);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
}

function fmtTickTime(ts, sameDay) {
  const d = new Date(ts);
  const hm = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  return sameDay ? hm : `${d.getMonth() + 1}-${p2(d.getDate())} ${hm}`;
}

/* ---------- 构建界面 ---------- */
function buildUI() {
  // KPI 卡片
  for (const m of METRICS) {
    const tile = document.createElement("article");
    tile.className = "tile";
    tile.dataset.metric = m.key;
    tile.innerHTML = `
      <div class="tile-head">
        <span class="dot" style="background:${m.color}"></span>
        <span class="tile-label">${m.name}</span>
      </div>
      <div class="tile-value">
        <span data-role="value">—</span><span class="unit">${m.unit}</span>
      </div>
      <div class="tile-delta" data-role="delta"></div>
      <svg class="sparkline" aria-hidden="true"></svg>`;
    kpiRow.appendChild(tile);
  }

  // 时间范围按钮
  for (const r of RANGES) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = r.label;
    b.dataset.hours = r.hours;
    b.setAttribute("aria-pressed", r.hours === currentHours);
    b.addEventListener("click", () => selectRange(r.hours));
    rangeSeg.appendChild(b);
  }

  // 图表卡片
  for (const m of METRICS) {
    const card = document.createElement("article");
    card.className = "chart-card";
    card.dataset.metric = m.key;
    card.innerHTML = `
      <header class="card-head">
        <h2>${m.name}<span class="unit">${m.unit}</span></h2>
      </header>
      <div class="chart" tabindex="0" role="img">
        <svg aria-hidden="true"></svg>
        <div class="tooltip" hidden></div>
        <div class="empty-msg">暂无数据，等待设备上传…</div>
      </div>
      <span class="sr-only">使用左右方向键查看各时间点的数值</span>`;
    chartsEl.appendChild(card);
    attachChartInteraction(m, card.querySelector(".chart"));
  }
}

/* ---------- 数据加载 ---------- */
async function fetchData() {
  document.body.classList.add("loading");
  try {
    const res = await fetch(`/api/data?hours=${currentHours}`);
    if (!res.ok) throw new Error("HTTP " + res.status);
    data = await res.json();
    errorEl.hidden = true;
  } catch (err) {
    errorEl.textContent = `数据加载失败：${err.message}（将自动重试）`;
    errorEl.hidden = false;
  } finally {
    document.body.classList.remove("loading");
    render();
  }
}

function selectRange(hours) {
  if (hours === currentHours) return;
  currentHours = hours;
  for (const b of $$(".seg button")) {
    b.setAttribute("aria-pressed", Number(b.dataset.hours) === hours);
  }
  chartSel = {};
  fetchData();
}

/* ---------- 渲染 ---------- */
function render() {
  renderStatus();
  renderTiles();
  renderCharts();
  renderTable();
}

function renderStatus() {
  const now = data && data.now;
  const age = now ? Date.now() - now.ts : Infinity;
  const online = !!now && age < OFFLINE_MS;
  statusWrap.classList.toggle("online", online);
  statusWrap.classList.toggle("offline", !!now && !online);
  statusWrap.classList.toggle("waiting", !now);
  statusText.textContent = !now ? "等待数据" : online ? "设备在线" : "设备离线";
  statusTime.textContent = now ? "最后更新 " + fmtClock(now.ts) : "";
}

function renderTiles() {
  const now = data && data.now;
  const hist = data ? data.history : [];
  for (const m of METRICS) {
    const tile = $(`.tile[data-metric="${m.key}"]`);
    const valueEl = tile.querySelector('[data-role="value"]');
    const deltaEl = tile.querySelector('[data-role="delta"]');
    const spark = tile.querySelector(".sparkline");
    if (!now) {
      valueEl.textContent = "—";
      deltaEl.textContent = "";
      spark.innerHTML = "";
      continue;
    }
    valueEl.textContent = fmt1(now[m.key]);
    const delta = computeDelta(m.key, hist, now);
    deltaEl.textContent = delta ? `${delta.sign} ${fmt1(delta.value)} · 较1小时前` : "";
    renderSparkline(spark, hist, m);
  }
}

function computeDelta(key, hist, now) {
  if (hist.length < 2) return null;
  const target = now.ts - 3600 * 1000; // 1 小时前的读数
  let ref = hist[0];
  let best = Math.abs(hist[0].ts - target);
  for (const p of hist) {
    const d = Math.abs(p.ts - target);
    if (d < best) {
      best = d;
      ref = p;
    }
  }
  // 参考点离当前太近说明数据跨度不足，不显示变化
  if (Math.abs(now.ts - ref.ts) < 5 * 60 * 1000) return null;
  const d = now[key] - ref[key];
  return { value: d, sign: d > 0 ? "↑" : d < 0 ? "↓" : "→" };
}

function renderSparkline(svg, hist, m) {
  const n = Math.min(SPARK_POINTS, hist.length);
  if (n < 2) {
    svg.innerHTML = "";
    return;
  }
  const idx = (i) => Math.round((i * (hist.length - 1)) / (n - 1));
  const vs = [];
  for (let i = 0; i < n; i++) vs.push(hist[idx(i)][m.key]);

  let lo = Math.min(...vs);
  let hi = Math.max(...vs);
  if (lo === hi) {
    lo -= 1;
    hi += 1;
  }
  const W = svg.clientWidth || 120;
  const H = 36;
  const P = 4;
  const x = (i) => P + (i * (W - 2 * P)) / (n - 1);
  const y = (v) => H - P - ((v - lo) * (H - 2 * P)) / (hi - lo);

  let d = "";
  for (let i = 0; i < n; i++) {
    d += (i ? "L" : "M") + x(i).toFixed(1) + " " + y(vs[i]).toFixed(1);
  }
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.innerHTML =
    `<path d="${d}" fill="none" stroke="${m.color}" stroke-width="2" ` +
    `stroke-linecap="round" stroke-linejoin="round"/>` +
    `<circle cx="${x(n - 1).toFixed(1)}" cy="${y(vs[n - 1]).toFixed(1)}" r="3" ` +
    `fill="${m.color}" stroke="var(--surface-1)" stroke-width="1.5"/>`;
}

/* ---------- 折线图渲染 ---------- */
function renderChart(m, hist) {
  const card = $(`.chart-card[data-metric="${m.key}"]`);
  const box = card.querySelector(".chart");
  const svg = box.querySelector("svg");
  const pts = hist.map((p) => ({ t: p.ts, v: p[m.key] }));
  const empty = pts.length === 0;

  box.classList.toggle("empty", empty);
  box.querySelector(".tooltip").hidden = true;
  box._geo = null;
  box._pts = null;

  if (empty) {
    svg.innerHTML = "";
    box.setAttribute("aria-label", `${m.name}趋势：暂无数据`);
    return;
  }

  const W = Math.max(300, box.clientWidth);
  const H = box.clientHeight || CHART_HEIGHT;
  const compact = W < 480;                       // 窄屏：缩小边距、减少刻度
  const mg = compact ? MARGIN_COMPACT : MARGIN;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);

  const iw = W - mg.left - mg.right;
  const ih = H - mg.top - mg.bottom;

  let t0 = pts[0].t;
  let t1 = pts[pts.length - 1].t;
  if (t0 === t1) {
    t0 -= 60000;
    t1 += 60000;
  }

  const vs = pts.map((p) => p.v);
  let lo = Math.min(...vs);
  let hi = Math.max(...vs);
  if (lo === hi) {
    const pad = Math.max(1, Math.abs(lo) * 0.05);
    lo -= pad;
    hi += pad;
  } else {
    const pad = (hi - lo) * 0.12;
    lo -= pad;
    hi += pad;
  }

  const x = (t) => mg.left + ((t - t0) * iw) / (t1 - t0);
  const y = (v) => mg.top + ih - ((v - lo) * ih) / (hi - lo);

  /* 刻度（取整到干净的数字） */
  const yStep = niceStep(hi - lo, 4);
  const yTicks = [];
  for (let v = Math.ceil(lo / yStep - 1e-9) * yStep; v <= hi + 1e-9; v += yStep) {
    yTicks.push(v);
  }

  const xStep = niceStep(t1 - t0, compact ? 3 : 5);
  const sameDay = new Date(t0).toDateString() === new Date(t1).toDateString();
  const xTicks = [];
  for (let t = Math.ceil(t0 / xStep - 1e-9) * xStep; t <= t1 + 1e-9; t += xStep) {
    xTicks.push(t);
  }

  const parts = [];

  /* 网格线 + y 轴刻度文字 */
  for (const v of yTicks) {
    const yy = y(v).toFixed(1);
    parts.push(
      `<line x1="${mg.left}" y1="${yy}" x2="${W - mg.right}" y2="${yy}" ` +
        `stroke="var(--gridline)" stroke-width="1"/>`
    );
    parts.push(
      `<text x="${mg.left - 8}" y="${yy}" dy="0.32em" text-anchor="end" class="tick">` +
        `${fmtTickNum(v, yStep)}</text>`
    );
  }

  /* 基线 + x 轴刻度文字 */
  parts.push(
    `<line x1="${mg.left}" y1="${H - mg.bottom}" x2="${W - mg.right}" ` +
      `y2="${H - mg.bottom}" stroke="var(--baseline)" stroke-width="1"/>`
  );
  for (const t of xTicks) {
    parts.push(
      `<text x="${x(t).toFixed(1)}" y="${H - mg.bottom + 15}" text-anchor="middle" ` +
        `class="tick">${fmtTickTime(t, sameDay)}</text>`
    );
  }

  /* 折线（2px、圆角端点） */
  let d = "";
  for (let i = 0; i < pts.length; i++) {
    d += (i ? "L" : "M") + x(pts[i].t).toFixed(1) + " " + y(pts[i].v).toFixed(1);
  }
  parts.push(
    `<path d="${d}" fill="none" stroke="${m.color}" stroke-width="2" ` +
      `stroke-linecap="round" stroke-linejoin="round"/>`
  );

  /* 末端点（带 2px 表面色环）+ 末端数值标签 */
  const lx = x(pts[pts.length - 1].t);
  const ly = y(pts[pts.length - 1].v);
  parts.push(
    `<circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="4.5" fill="${m.color}" ` +
      `stroke="var(--surface-1)" stroke-width="2"/>`
  );
  const endLabel = `${fmt1(pts[pts.length - 1].v)}${m.unit}`;
  if (lx + 8 + endLabel.length * 7 > W - 4) {
    parts.push(
      `<text x="${(lx - 8).toFixed(1)}" y="${ly.toFixed(1)}" dy="0.32em" ` +
        `text-anchor="end" class="end-label">${endLabel}</text>`
    );
  } else {
    parts.push(
      `<text x="${(lx + 8).toFixed(1)}" y="${ly.toFixed(1)}" dy="0.32em" ` +
        `class="end-label">${endLabel}</text>`
    );
  }

  /* 十字线组（初始隐藏）+ 事件捕获层 */
  parts.push(
    `<g class="crosshair" visibility="hidden">` +
      `<line class="cross-line" x1="0" y1="${mg.top}" x2="0" y2="${H - mg.bottom}" ` +
      `stroke="var(--text-secondary)" stroke-opacity="0.55" stroke-width="1"/>` +
      `<circle class="cross-dot" cx="0" cy="0" r="5" fill="${m.color}" ` +
      `stroke="var(--surface-1)" stroke-width="2"/>` +
      `</g>` +
      `<rect x="${mg.left}" y="${mg.top}" width="${iw}" height="${ih}" fill="transparent"/>`
  );

  svg.innerHTML = parts.join("");

  box._geo = { x, y, iw, sameDay, W, margin: mg };
  box._pts = pts;
  box.setAttribute(
    "aria-label",
    `${m.name}趋势，共 ${pts.length} 个数据点，最新 ${fmt1(pts[pts.length - 1].v)}${m.unit}`
  );

  /* 恢复键盘选中的十字线（数据刷新后） */
  const sel = chartSel[m.key];
  if (sel !== undefined && sel !== null) {
    showCrosshair(m, box, Math.min(sel, pts.length - 1));
  }
}

function renderCharts() {
  const hist = data ? data.history : [];
  for (const m of METRICS) renderChart(m, hist);
}

/* ---------- 十字线交互 ---------- */
function showCrosshair(m, box, idx) {
  const geo = box._geo;
  const pts = box._pts;
  if (!geo || !pts || idx < 0 || idx >= pts.length) return;
  chartSel[m.key] = idx;

  const p = pts[idx];
  const px = geo.x(p.t);
  const py = geo.y(p.v);
  box.querySelector(".cross-line").setAttribute("x1", px.toFixed(1));
  box.querySelector(".cross-line").setAttribute("x2", px.toFixed(1));
  box.querySelector(".cross-dot").setAttribute("cx", px.toFixed(1));
  box.querySelector(".cross-dot").setAttribute("cy", py.toFixed(1));
  box.querySelector(".crosshair").setAttribute("visibility", "visible");

  /* 悬浮提示（textContent 构建，数值在前、名称在后，线键不用色块） */
  const tip = box.querySelector(".tooltip");
  tip.hidden = false;
  tip.replaceChildren();

  const timeRow = document.createElement("div");
  timeRow.className = "tip-time";
  timeRow.textContent = fmtTickTime(p.t, geo.sameDay);

  const row = document.createElement("div");
  row.className = "tip-row";
  const key = document.createElement("span");
  key.className = "tip-key";
  key.style.background = m.color;
  const val = document.createElement("span");
  val.className = "tip-val";
  val.textContent = fmt1(p.v) + m.unit;
  const name = document.createElement("span");
  name.className = "tip-name";
  name.textContent = m.name;
  row.append(key, val, name);

  tip.append(timeRow, row);

  /* 定位：默认在数据点右侧，放不下则移到左侧 */
  let left = px + 14;
  const tipW = tip.offsetWidth;
  if (left + tipW > geo.W - 4) left = px - tipW - 14;
  let top = py - 46;
  if (top < 4) top = py + 10;
  tip.style.left = `${Math.max(4, left)}px`;
  tip.style.top = `${top}px`;
}

function hideCrosshair(m, box) {
  if (box.dataset.kb === "1") return; // 键盘选中时保持显示
  chartSel[m.key] = null;
  box.querySelector(".crosshair").setAttribute("visibility", "hidden");
  box.querySelector(".tooltip").hidden = true;
}

function attachChartInteraction(m, box) {
  /* 由事件坐标找最近的数据点下标 */
  const nearest = (e) => {
    const g = box._geo;
    const rect = box.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    if (mx < g.margin.left || mx > g.margin.left + g.iw) return -1;
    return Math.round(((mx - g.margin.left) / g.iw) * (box._pts.length - 1));
  };

  box.addEventListener("pointermove", (e) => {
    if (!box._geo) return;
    if (e.pointerType === "mouse") box.dataset.kb = ""; // 鼠标悬停接管键盘选中
    const idx = nearest(e);
    if (idx < 0) return;
    showCrosshair(m, box, idx);
  });

  /* 触屏（也适用于鼠标点击）：点按固定显示数值，点图表外（失焦）才消失 */
  box.addEventListener("click", (e) => {
    if (!box._geo) return;
    box.dataset.kb = "1";
    box.focus({ preventScroll: true });
    const idx = nearest(e);
    if (idx >= 0) showCrosshair(m, box, idx);
  });

  /* 滑动手势被浏览器接管（如竖向滚页）时收起十字线 */
  box.addEventListener("pointercancel", () => hideCrosshair(m, box));

  box.addEventListener("pointerleave", () => hideCrosshair(m, box));

  box.addEventListener("keydown", (e) => {
    if (!box._geo) return;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      const n = box._pts.length;
      let idx = chartSel[m.key];
      if (idx === undefined || idx === null) idx = n - 1;
      idx = e.key === "ArrowRight" ? Math.min(n - 1, idx + 1) : Math.max(0, idx - 1);
      box.dataset.kb = "1";
      showCrosshair(m, box, idx);
    } else if (e.key === "Escape") {
      box.dataset.kb = "";
      chartSel[m.key] = null;
      box.querySelector(".crosshair").setAttribute("visibility", "hidden");
      box.querySelector(".tooltip").hidden = true;
    }
  });

  box.addEventListener("blur", () => {
    box.dataset.kb = "";
    chartSel[m.key] = null;
    box.querySelector(".crosshair").setAttribute("visibility", "hidden");
    box.querySelector(".tooltip").hidden = true;
  });
}

/* ---------- 数据表 ---------- */
function renderTable() {
  const hist = data ? data.history : [];
  const rows = hist.slice(-20).reverse();
  tableBody.replaceChildren();
  for (const r of rows) {
    const tr = document.createElement("tr");
    const cells = [
      ["time", fmtClock(r.ts)],
      ["num", fmt1(r.temperature) + " °C"],
      ["num", fmt1(r.humidity) + " %"],
      ["num", fmt1(r.soil_moisture) + " %"],
    ];
    for (const [cls, text] of cells) {
      const td = document.createElement("td");
      td.className = cls;
      td.textContent = text;
      tr.appendChild(td);
    }
    tableBody.appendChild(tr);
  }
  tableNote.textContent = hist.length
    ? `共 ${hist.length} 条记录（显示最新 20 条）`
    : "暂无记录";
}

/* ---------- 主题切换 ---------- */
const THEME_KEY = "theme";
const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");

function effectiveTheme() {
  return document.documentElement.dataset.theme || (darkQuery.matches ? "dark" : "light");
}

function applyTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  if (saved === "dark" || saved === "light") {
    document.documentElement.dataset.theme = saved;
  } else {
    delete document.documentElement.dataset.theme; // 跟随系统
  }
  updateThemeIcon();
}

function updateThemeIcon() {
  const dark = effectiveTheme() === "dark";
  themeBtn.textContent = dark ? "☀️" : "🌙";
  themeBtn.setAttribute("aria-label", dark ? "切换为浅色主题" : "切换为深色主题");
  // 同步手机浏览器地址栏/状态栏颜色
  const themeColor = document.querySelector('meta[name="theme-color"]');
  if (themeColor) themeColor.setAttribute("content", dark ? "#0b0b0b" : "#f9f9f9");
}

themeBtn.addEventListener("click", () => {
  localStorage.setItem(THEME_KEY, effectiveTheme() === "dark" ? "light" : "dark");
  applyTheme();
});
darkQuery.addEventListener("change", updateThemeIcon);

/* ---------- 启动 ---------- */
buildUI();
applyTheme();
fetchData();
setInterval(fetchData, POLL_MS);

let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(render, 150);
});
