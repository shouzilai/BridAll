/* 指标趋势：**一个有边界的功能域**（两个窗格、时间窗、纵轴刻度、曲线与读数）。
 *
 * 这一域只做**显示**：吃服务端推来的指标序列、按本机偏好选择画哪个，不自己算业务结论
 * （刻度、窗口、合并规则都在纯模型里）。本域状态写口只有这里：
 * `metricPanes` / `metricWindows` / `metricScales` / `metrics` / `metricsViews` / `metricsSession`。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createMetricsFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createMetricsFeature(deps) {
    const { dom, state, models, hooks } = deps;
    const $ = dom;
    const app = state;
    const {
      DIRECTION_TEXT, METRIC_PANE_COUNT, METRIC_SCALE_CHOICES, METRIC_SCALE_DEFAULT,
      METRIC_WINDOW_CHOICES, METRIC_WINDOW_DEFAULT, PANE_CHART_SIZE, UNIT_TEXT, axisRange,
      chartAxis, drawChart, drawMultiChart, escapeHtml, heapTotalOf, heapUsageReading,
      heapUsageText, loadMetricScales, loadMetricWindows, mergeMetrics, metricKeys,
      metricSeriesColor, nowText, paneMetricChoices, windowSeconds,
    } = models;
    const { currentLiveSessionId, savePrefs } = hooks;

/* ----------------------------------------------------------------- metrics */
/* 指标趋势：横轴是**设备 uptime**，不是主机时间。
 *
 * 三件必须画对的事（错了比不画更糟）：
 *  1. 方向。`tx_stack` 是**剩余**字节，越大越安全 —— 方向来自后台的语义表
 *     （metrics.jsonl 表头行），不在这里再猜一遍。
 *  2. 重启。uptime 会归零，跨重启直接连线会画出一条**不存在的数据下降**，
 *     所以 t_s 回退处必须断开并标出来。
 *  3. 空数据。"没有点"和"点都是 0"长得不一样：没有点就不画线，只说明原因。 */
/* 曲线的画布尺寸。窗格高 = 单个图表卡片的两倍（style.css 的
 * `--metric-pane-h`），所以这里的 viewBox 高度也跟着从 120 变成 240 —— 只把框放大
 * 而 viewBox 不动的话，`preserveAspectRatio="none"` 会把曲线拉平在更大的框里，
 * 纵向分辨率一点也没多出来。 */


/** 一次捕获里出现过的指标 key（顺序 = 后台 `by_key` 的插入顺序 = 项目包的指标表顺序）。 */

/* 某个指标**最近**的一个点。堆占用读数要用"最近一次的空闲量与总量"：两者都是
 * 固件报的测量，同一次采样里读出来的，不在页面里另算一个基准。 */

/** 一个窗格该画哪个指标：**用户选过的**这次还在就继续用它；否则按该窗格的首选梯子退；
 *  都没有就退到第一项；一个指标都没有 ⇒ null（空窗格是事实，不是错误，不编一个 key 出来）。 */

/** 两个窗格各自解析出来的 key（把 `app.metricPanes` 里用户选过的值当"当前值"）。 */

/* 堆占用读数：由固件报的**两个测量**现算（空闲堆 / 堆总量）。
 * ⚠️ 没有 `heap_total`（旧固件、或这一轮没打）就返回 null —— **不拿一个猜出来的分母**
 * 算出一个看起来像证据的百分比。它是**读数**：曲线画的仍然是固件报的字节。 */


/** 用户在某个窗格的下拉框里换了一个指标：只改**那一个**窗格，落盘并重画。 */
function setPaneMetric(index, key) {
  if (!(index >= 0 && index < METRIC_PANE_COUNT)) return;
  app.metricPanes = Array.from({ length: METRIC_PANE_COUNT }, (_, slot) =>
    slot === index ? key : app.metricPanes[slot] || null
  );
  app.prefs.metrics = app.metricPanes.slice();
  savePrefs();
  renderMetrics(app.metrics);
}

/** 同一个窗格的**时间窗** / **纵轴刻度**：同样只改那一窗、落盘、重画。
 *  ⚠️ 这两个不改变任何数据，只改变"怎么看" —— 所以连刻度也存成偏好，刷新后还是自己看惯的那档。 */
function setPaneView(key, choice, index, value, fallback) {
  if (!(index >= 0 && index < METRIC_PANE_COUNT)) return;
  if (!choice.some((row) => row.key === value)) return;
  app[key] = Array.from({ length: METRIC_PANE_COUNT }, (_, slot) =>
    slot === index ? value : app[key][slot] || fallback
  );
  return app[key].slice();
}

function setPaneWindow(index, key) {
  const next = setPaneView("metricWindows", METRIC_WINDOW_CHOICES, index, key, METRIC_WINDOW_DEFAULT);
  if (!next) return;
  app.prefs.metricWindows = next;
  savePrefs();
  renderMetrics(app.metrics);
}

function setPaneScale(index, key) {
  const next = setPaneView("metricScales", METRIC_SCALE_CHOICES, index, key, METRIC_SCALE_DEFAULT);
  if (!next) return;
  app.prefs.metricScales = next;
  savePrefs();
  renderMetrics(app.metrics);
}

/** 给"选项是死的那几档"的下拉接线（选项灌一次、onchange 直接覆盖 —— 与指标下拉同理）。 */
function wirePaneSelect(select, choices, current, onPick) {
  if (!select) return;
  if (!select.options.length) {
    for (const choice of choices) {
      const option = document.createElement("option");
      option.value = choice.key;
      option.textContent = choice.label;
      select.appendChild(option);
    }
  }
  select.disabled = false;
  select.value = current;
  select.onchange = () => onPick(select.value);
}

/* 指标载荷的两种形状（）：
 *   - **整份**（run 的 decode 步、离线包里的 metrics.jsonl、旧录音）：直接替换；
 *   - **增量**（实时观察每一帧只带新增的点）：并进**本会话**已有的那一份。
 * 为什么要有增量：整份推送时一帧的字节数随会话线性增长（单帧曾到 6.8 MB）⇒ 整场会话
 * O(n²)，页面被拖成逐行慢放，看起来像"未连接却一直在输出"。
 * 除 `by_key[*].points` 之外的字段都是服务端"到此刻为止"算出来的（比上一份新），
 * 所以直接采用 incoming 的；只把点接在底子上。 */


/* 把一帧指标载荷落到图上：增量就并、整份就换。
 * ⚠️ 会话一换就不并 —— `app.metricsSession` 记的是这份图的会话号。 */
function applyMetrics(payload, mode = app.mode) {
  if (!payload) return;
  if (!payload.incremental) {
    app.metricsSession[mode] = null;
    renderMetrics(payload, mode);
    return;
  }
  const session = currentLiveSessionId();
  const base = app.metricsSession[mode] === session ? app.metricsViews[mode] : null;
  app.metricsSession[mode] = session;
  renderMetrics(mergeMetrics(base, payload), mode);
}

/* 把一次捕获的指标画进**两个窗格**：每窗一个指标、各自一个下拉框。
 * 窗格数量固定在 HTML 里（`metricPane-0/1`）——页面结构是死的，数据是活的。 */
function renderMetrics(metrics, mode = app.mode) {
  app.metricsViews[mode] = metrics;
  if (mode !== app.mode) return;
  app.metrics = metrics;
  const note = $("metricsNote");
  const links = $("metricsLinks");
  const panes = Array.from({ length: METRIC_PANE_COUNT }, (_, index) => ({
    index,
    body: $(`metricBody-${index}`),
    pick: $(`metricPick-${index}`),
    window: $(`metricWindow-${index}`),
    scale: $(`metricScale-${index}`),
  }));
  if (links) links.textContent = "";
  // ⚠️ 下拉框的 <option> **不在这里清**：实时观察每 1～2 秒就重画一次这张图，
  // 每次都重建选项会把用户正打开的下拉框关掉/重置（下面按“指标集合的签名”重建）。
  for (const pane of panes) {
    if (pane.body) pane.body.textContent = "";
  }

  const keys = metricKeys(metrics);
  if (!metrics || !metrics.point_count || !keys.length) {
    // "没有指标记录"与"有记录但一个点都画不出来"是两件事，但都**说清原因**，不画空图。
    const unavailable = metrics?.unavailable;
    if (note) note.textContent = unavailable || "本次捕获没有指标记录";
    for (const pane of panes) {
      for (const select of [pane.pick, pane.window, pane.scale]) {
        if (select) select.disabled = true;
      }
      if (pane.pick) {
        pane.pick.textContent = "";
        delete pane.pick.dataset.signature;
      }
      if (pane.body) {
        const empty = document.createElement("p");
        empty.className = "empty";
        empty.textContent = unavailable ? "指标不可用" : "没有可画的数据（事件流里没有 metric/dht/fs 记录）";
        pane.body.appendChild(empty);
      }
    }
    return;
  }

  // 复核入口：导出物本身就在证据目录里，任何人（或 agent）都能拿去重算。
  if (app.viewing && links) {
    for (const name of ["metrics.jsonl", "app_events.jsonl"]) {
      const a = document.createElement("a");
      a.href = `/api/runs/${encodeURIComponent(app.viewing)}/evidence/${name}?download=1`;
      a.textContent = name;
      links.appendChild(a);
    }
  }

  // 顺序用后台给的（``by_key`` 的插入顺序 = 项目包指标表的顺序：先整机状态、再采样、
  // 最后存储）。这里**不排序**：按字母排序会把"空闲堆"和"平均湿度"排在一起。
  const chosen = paneMetricChoices(keys, app.metricPanes);
  app.metricPanes = chosen.slice();
  app.metricWindows = loadMetricWindows(app.metricWindows);
  app.metricScales = loadMetricScales(app.metricScales);

  for (const pane of panes) {
    if (!pane.pick) continue;
    // 选项只在**指标集合变了**（换了一次运行 / 实时观察里出现了新的 key）时才重建。
    const signature = keys
      .map((key) => `${key}|${metrics.by_key[key].label}|${metrics.by_key[key].unit}`)
      .join(",");
    if (pane.pick.dataset.signature !== signature) {
      pane.pick.textContent = "";
      for (const key of keys) {
        const entry = metrics.by_key[key];
        const option = document.createElement("option");
        option.value = key;
        option.textContent = `${entry.label} · ${UNIT_TEXT[entry.unit] || entry.unit}`;
        option.title = `${key} · ${DIRECTION_TEXT[entry.better] || entry.better}`;
        pane.pick.appendChild(option);
      }
      pane.pick.dataset.signature = signature;
    }
    pane.pick.disabled = false;
    pane.pick.value = chosen[pane.index] || "";
    // ⚠️ 用 `onchange` 而不是 addEventListener：`renderMetrics` 会被反复调用
    // （每次 app_events / 换运行 / 换模式），监听器会一次一次叠上去。
    pane.pick.onchange = () => setPaneMetric(pane.index, pane.pick.value);
    // 时间窗 / 纵轴刻度：选项只有几档、且是**定死的**，装配时灌一次就够（不跟着每次重画重建）。
    wirePaneSelect(pane.window, METRIC_WINDOW_CHOICES, app.metricWindows[pane.index],
      (key) => setPaneWindow(pane.index, key));
    wirePaneSelect(pane.scale, METRIC_SCALE_CHOICES, app.metricScales[pane.index],
      (key) => setPaneScale(pane.index, key));
  }

  const parts = [`${metrics.point_count} 个点`];
  if (metrics.span_s) parts.push(`t=${metrics.span_s[0]}–${metrics.span_s[1]} s`);
  if (metrics.restarts && metrics.restarts.length) {
    parts.push(`⚠ uptime 回退 ${metrics.restarts.length} 次`);
  }
  if (metrics.untimed && metrics.untimed.length) {
    parts.push(`另有 ${metrics.untimed.length} 条记录没有时间轴（不画）`);
  }
  const missing = Object.keys(metrics.missing || {});
  if (missing.length) parts.push(`缺字段：${missing.join("、")}`);
  // 实时增量（）：这一帧只带新增的点 —— 说清楚，免得有人拿“这幅图多少个点”
  // 与证据里的总数对不上时，以为是丢了（完整序列在 metrics.jsonl 里）。
  if (metrics.incremental) parts.push("实时增量（每帧只带新增点；完整序列在 metrics.jsonl）");
  if (metrics.dropped_points) parts.push(`⚠ 增量丢点 ${metrics.dropped_points} 个（已报数）`);
  if (note) {
    note.textContent = parts.join(" · ");
    note.dataset.kind = missing.length || (metrics.restarts || []).length ? "warn" : "";
  }

  for (const pane of panes) {
    const key = chosen[pane.index];
    if (!key || !pane.body || !metrics.by_key[key]) continue;
    pane.body.appendChild(chartCard(metrics, metrics.by_key[key], metrics.restarts || [], {
      windowKey: app.metricWindows[pane.index],
      scaleKey: app.metricScales[pane.index],
    }));
  }
}

/* A restart is where the device's uptime went backwards. Two things happen there:
   the polyline is split (and the split is labelled — an unlabelled gap looks like
   lost data), and the x axis **accumulates** the previous segment's duration
   instead of jumping back to zero. Without that, one reboot would make the line
   zigzag leftwards, which reads as "the value fell" rather than "the clock reset". */


/** Stable across redraws: ordering comes from the project's first-seen task order. */

function multiSeriesCard(entry, restarts, pane) {
  const card = document.createElement("div");
  card.className = "chart chart-multi";
  const seconds = windowSeconds(pane.windowKey);
  const axes = entry.series.map((series) => chartAxis(series.points, restarts, seconds));
  const rows = axes.flatMap((axis) => axis.rows);
  const range = axisRange(entry, rows, pane.scaleKey, null);
  const hidden = axes.reduce((sum, axis) => sum + axis.hidden, 0);
  const unit = UNIT_TEXT[entry.unit] || entry.unit;
  card.innerHTML = `
    <div class="title">
      <span>${escapeHtml(entry.label)}</span><span class="key">${escapeHtml(entry.key)}</span>
      <span class="dir">${escapeHtml(DIRECTION_TEXT[entry.better] || entry.better)} · 单位 ${escapeHtml(unit)} · 刻度 ${escapeHtml(range.source)}</span>
      <span class="now">${entry.series.length} 个任务</span>
    </div>
    <div class="metric-legend">${entry.series.map((series, index) =>
      `<button type="button" data-series="${index}" title="${escapeHtml(series.id)}"><i style="--series-color:${metricSeriesColor(index)}"></i>${escapeHtml(series.label)} ${escapeHtml(Number(series.points[series.points.length - 1].value).toFixed(1))}${escapeHtml(unit)}</button>`
    ).join("")}</div>
    <div class="stats">${entry.count} 个点 · ${entry.series.length} 个任务 · min ${entry.min} / max ${entry.max}${hidden ? ` · ${hidden} 点在窗外` : ""}</div>
    <svg viewBox="0 0 ${PANE_CHART_SIZE.width} ${PANE_CHART_SIZE.height}" preserveAspectRatio="none" role="img"
         aria-label="${escapeHtml(entry.label)}多任务趋势">${drawMultiChart(entry, axes, PANE_CHART_SIZE, range)}</svg>`;
  const focus = (index) => {
    card.querySelectorAll("[data-series]").forEach((node) => {
      node.classList.toggle("is-focus", index !== null && node.dataset.series === String(index));
      node.classList.toggle("is-dim", index !== null && node.dataset.series !== String(index));
    });
  };
  card.querySelectorAll(".metric-legend button").forEach((button) => {
    button.onmouseenter = () => focus(button.dataset.series);
    button.onmouseleave = () => focus(null);
    button.onfocus = () => focus(button.dataset.series);
    button.onblur = () => focus(null);
  });
  return card;
}

/** 上界抬到"好看"的数（1/2/5 × 10^n）—— 轴标签才不是 123232 这种读不出量级的值。 */

/** 这一份捕获里固件报的堆总量（占用率的分母）。只会有微小漂移 ⇒ 取最大的那个。 */

/** 纵轴范围。见 `METRIC_SCALE_CHOICES` 的说明：
 *  `full` 的两条口径都**不随窗口滚动而变** —— 轴要是每重画一次就换一次，高低就没参照了。 */

/** 时间窗的秒数（`all` ⇒ null = 全部）。 */

/** 标题旁那个**大号当前值**。堆那一窗给占用率（和任务管理器一样：先给比例），
 *  字节数留在下面那行读数里。它只是"把最后那个点写成一行字"，不是第二条证据。 */


function chartCard(metrics, entry, restarts, pane) {
  if (entry.series && entry.series.length) return multiSeriesCard(entry, restarts, pane);
  const card = document.createElement("div");
  card.className = "chart";
  const axis = chartAxis(entry.points, restarts, windowSeconds(pane.windowKey));
  const range = axisRange(entry, axis.rows, pane.scaleKey, heapTotalOf(metrics));
  const first = entry.points[0];
  const last = entry.points[entry.points.length - 1];
  const unit = UNIT_TEXT[entry.unit] || entry.unit;
  const restarted = (restarts || []).length;
  // 堆占用是**读数**（由固件报的两个测量现算），只有堆那一张卡才挂它。
  const reading = entry.key === "metric.sys.heap" ? heapUsageReading(metrics) : null;
  const usage = reading ? heapUsageText(reading) : "";
  card.innerHTML = `
    <div class="title">
      <span>${escapeHtml(entry.label)}</span>
      <span class="key">${escapeHtml(entry.key)}</span>
      <span class="dir">${escapeHtml(DIRECTION_TEXT[entry.better] || entry.better)} · 单位 ${escapeHtml(unit)} · 刻度 ${escapeHtml(range.source)}</span>
      <span class="now">${escapeHtml(nowText(entry, axis.rows, reading))}</span>
    </div>
    <div class="stats">n=${entry.count} · min ${entry.min} / max ${entry.max} ·
      首 ${first.value} (${first.t_s}s) → 末 ${last.value} (${last.t_s}s)${
        restarted
          ? ` · ⚠ t_s 回退 ${restarted} 次（设备重启过：折线已断开，横轴按段累加）`
          : ""
      }${axis.hidden ? ` · 本窗 ${axis.rows.length}/${entry.points.length} 点（另 ${axis.hidden} 点在窗外）` : ""}</div>
    ${usage ? `<div class="stats heap-use">${escapeHtml(usage)}</div>` : ""}
    <svg viewBox="0 0 ${PANE_CHART_SIZE.width} ${PANE_CHART_SIZE.height}" preserveAspectRatio="none" role="img"
         aria-label="${escapeHtml(entry.label)} 趋势">${drawChart(entry, axis, PANE_CHART_SIZE, range)}</svg>`;
  return card;
}

    /* 启动时把本机偏好里的“看哪个指标 / 时间窗 / 刻度”恢复到状态上（原来在 boot 里三行直写）。 */
    function restoreFromPrefs(prefs) {
      const saved = prefs || {};
      app.metricPanes = loadMetricPanes(saved.metrics);
      app.metricWindows = loadMetricWindows(saved.metricWindows);
      app.metricScales = loadMetricScales(saved.metricScales);
    }

    return Object.freeze({
      apply: applyMetrics,
      render: renderMetrics,
      wirePanes: wirePaneSelect,
      setPane: setPaneMetric,
      setView: setPaneView,
      setWindow: setPaneWindow,
      setScale: setPaneScale,
      restoreFromPrefs,
    });
  }

  global.PWFeatureMetrics = Object.freeze({ createMetricsFeature });
})(globalThis);
