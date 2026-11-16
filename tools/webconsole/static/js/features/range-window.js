/* 区间窗口（运行时）：按字节段取证据、往前往后补窗口、装载历史证据。
 *
 * 只有一条路：`rangeGet` 带 `Range: bytes=…` 去要一段，`Content-Range` 说清总量与已取范围；
 * 合并/前后关系全部交给 `js/model/*` 的纯函数，这里只管“要不要发请求、发哪一段”。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createRangeWindowFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createRangeWindowFeature(deps) {
    const { dom, state, api, models, hooks } = deps;
    const $ = dom;
    const app = state;
    const { rangeGet } = api;
    const {
      SOURCES, appendMany, lineBaseIndex, mergeByteRanges, olderMergePlan, parseContentRangeTotal,
      previousByteRange, setSourceLines, tailByteRange, toLines, windowContract,
    } = models;
    const {
      applySources, rebuildSource, showMessage, updateLogIndicators,
    } = hooks;
    /* 工作台那一份 log store 是组合根里的常量（回看/导入会换 `app.log`）⇒ 现取现用。 */
    const logStore = models.logStore;

/* ---------------------------------------------------- 区间窗口（运行时） */
/* 与上面那组纯函数分开：这一段的职责是"发请求 / 收字节 / 写模型"，
 * 而它要经得起两件事：用户中途换了来源，用户中途要取消。 */

/* 每一路的证据文件名：run 与实时会话**不一样**（会话的"工具输出"窗口讲的是
 * `io_events.jsonl`，而且会话没有 tool.log）。所以两份表分开列，
 * 不拿一个"大概差不多"的映射硬套。 */
const RUN_EVIDENCE_FOR_PANE = {
  tool: "tool.log", raw: "raw.bin", decoded: "decoded.log", events: "app_events.jsonl",
};
const SESSION_EVIDENCE_FOR_PANE = {
  tool: "io_events.jsonl", raw: "raw.bin", decoded: "decoded.log", events: "app_events.jsonl",
};

/* 详情里"因为超阈值而没内联"的那些产物 → 每个窗口一份窗口描述（纯函数）。 */

function cancelWindow(store, id) {
  const source = (store || logStore()).sources[id];
  const win = source && source.window;
  if (win && win.abort) win.abort.abort();
}

/* 装了一段之后，"已装载的区间"该怎么算。
 *
 * ⚠️ **换一段（跳到某个字节）与往前补一段是两件事**：跳到某处会把模型换成
 * 那一段（前面的内容已经不在了），所以区间要**重置**再合；合并的话状态行会把
 * 早就不在页面上的那几十兆说成"已装载"—— 那是拿一个假数字骗人。
 */
function windowRangesAfter(current, range, { replace = false } = {}) {
  return mergeByteRanges(replace ? [range] : [...current, range]);
}

/* 行号/时刻是按下标存的；往前插 k 行之后要给已有的键一起后移，
 * 否则"第 3 行的时刻"会跑到别的行上（这种错看不出来）。 */
function shiftTimes(source, offset) {
  if (!offset || !source.times.size) return;
  const moved = new Map();
  for (const [key, value] of source.times) moved.set(key + offset, value);
  source.times = moved;
}

/* 尾部窗口的边界：起点不在 0 字节 ⇒ 这一路的第 1 行是半行。 */
function planHeadPartial(range, win) {
  return Number(range && range[0]) > 0 && Number(win && win.totalBytes) > 0;
}

/* 窗口装载的**行号基准**（）：请求头 `X-Line-Base: 1` 问服务端，响应头里带回来。
 * 值 = 这一段的第一行在**文件**里是第几行（1 基）；没给 / 不可信就是 `null`。
 *
 * 以前没人告诉模型这件事，于是 `baseIndex` 只剩“被裁掉的行数”这一个含义 ——
 * 面板左边那列跟着「向前加载」一路涨（每窗 +约 3 万），
 * 跟搜索结果里那个**文件真行号**对不上（实测：字节 321683181 是第 4515116 行，
 * 面板却显示 32792）。小文件看不见这个洞：整份装载时 `baseIndex` 恒为 0，恰好就是真行号。 */

/* 上面那个数是**1 基行号**，而面板用的是 0 基的 `baseIndex`（行号 = baseIndex + 下标 + 1）。
 * ⚠️ 差一就是“面板第一行总比文件行号大 1”：我第一版就是这样漏了一步，
 *    真浏览器上量一下就看出来了（面板首行 4514679、真值 4514678）。
 */

async function loadWindowRange(id, range, { prepend = false, replace = false, lines = null } = {}) {
  const source = app.log.sources[id];
  const win = source && source.window;
  // ⚠️ 按**行**装载（T6 定位）：阶段坐标给的是行号，字节区间由服务端换算（`X-Line-Range`）。
  //    这条路上 `range` 允许为空 —— 真正的字节区间从响应的 `Content-Range` 里读回来。
  if (!win || (!range && !lines) || win.loading) return false;
  const generation = ++win.generation;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  win.abort = controller;
  win.loading = true;
  updateLogIndicators(app.log);
  try {
    const response = await rangeGet(
      win.url,
      lines
        ? { "X-Line-Range": `${lines[0]}-${lines[1]}`, "X-Line-Base": "1" }
        : { Range: `bytes=${range[0]}-${range[1]}`, "X-Line-Base": "1" },
      controller ? controller.signal : null
    );
    // ⚠️ 两道闸门：来源换了（`source.window !== win`）或又发了一轮（generation 变了）
    //  ⇒ 这份响应是**旧对象**的，绝不能写进去。
    if (source.window !== win || win.generation !== generation) return false;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const buffer = response.buffer;
    if (source.window !== win || win.generation !== generation) return false;
    const total = parseContentRangeTotal(response.header("Content-Range"));
    if (Number.isFinite(total) && total > 0) win.totalBytes = total;
    // 设备字节可能不是合法 UTF-8：TextDecoder 默认把坏字节换成 U+FFFD，
    // 不抛异常（"看着像乱码"比"整窗报错"诚实）。
    const text = new TextDecoder("utf-8").decode(buffer);
    // 服务端把“这一段的第一行是文件第几行”带在响应头里（没给就是 `null`）。
    const base = lineBaseIndex(response.header("X-Line-Base"));
    // 按行装载时，真正的字节区间在 `Content-Range` 里（那时 `range` 是空的）。
    const covered = /bytes (\d+)-(\d+)\//.exec(response.header("Content-Range") || "");
    const loaded = covered ? [Number(covered[1]), Number(covered[2])] : range;
    win.ranges = windowRangesAfter(win.ranges, loaded, { replace });
    if (prepend) {
      const plan = olderMergePlan(source.lines, source.baseIndex, text, range[0]);
      if (plan.stitch) source.lines[0] = plan.stitch + source.lines[0];
      if (plan.head.length) {
        const added = plan.head.length;
        source.lines = plan.head.concat(source.lines);
        // 事件号列与 `lines` 逐行对齐 ⇒ 往前插 k 行就在前面补 k 个"没有事件号"。
        // （区间窗口这一路只服务真文件来源，工具窗不走这里；补 null 只是把不变式钉住。）
        if (source.seqs) source.seqs = new Array(added).fill(null).concat(source.seqs);
        // 时刻表的键是“文件行号”（= baseIndex + 下标），插进 k 行之后要把已有的键一起挪。
        // 服务端给了真基准就以它为准（那时编号本来就是连着的，不用挪）；
        // 没给才退回老办法（按插入的行数往后挪）。
        shiftTimes(source, base === null ? added : base + added - source.baseIndex);
        // ⚠️ 这里**不把插进来的行算成 `dropped`**：行数上限的记账由 `trimSource()` 一处做，
        //    两边都记就是把同一批行数数两遍（真机上 dropped 直接多出整整一倍）。
        //    `baseIndex` 稍后由服务端给的**真行号**覆盖 —— 那是行号基准，不是裁剪记账。
      }
      source.partialHead = plan.headPartial;
    } else {
      appendMany(app.log, id, toLines(text), null);
      // 按行装载时服务端从**行首**给，所以这一路没有“半行”。
      source.partialHead = lines ? false : planHeadPartial(range, win);
    }
    if (base !== null) {
      source.baseIndex = base;
      // 服务端给的**真行号**（这一段的第一行是文件第几行）：这一窗的行号可信。
      source.baseTrust = "exact";
      source.baseIssue = "";
    } else if (loaded && Number(loaded[0]) === 0) {
      // 从**文件开头**装载的那一段：第 1 行就是第 1 行，不需要服务端换算。
      source.baseIndex = 0;
      source.baseTrust = "exact";
      source.baseIssue = "";
    } else {
      // 服务端说不清“这一段的第一行是文件第几行” ⇒ 这一窗的行号只是**假定值**
      // （加载得成，但不拿它去定位 —— 见 `paneFrameIssue`）。
      source.baseTrust = "assumed";
      source.baseIssue = "";
    }
    source.rendered = 0;              // 结构变了：整体重画（历史装载本来就是整体替换）
    source.pending = 0;
    rebuildSource(app.log, id);
    updateLogIndicators(app.log);
    return true;
  } catch (error) {
    if (error && (error.name === "AbortError" || error.name === "TypeError")) return false;
    if (source.window === win) {
      showMessage(`装载 ${win.evidence} 的区间失败：${error.message}`, "warn", app.mode);
    }
    return false;
  } finally {
    if (source.window === win) {
      win.loading = false;
      source.window.abort = null;
      updateLogIndicators(app.log);
    }
  }
}

async function loadWindowTail(id) {
  const source = app.log.sources[id];
  const win = source && source.window;
  if (!win) return false;
  const range = tailByteRange(win.totalBytes, win.tailBytes);
  if (!range) return false;
  return loadWindowRange(id, range, { prepend: false });
}

/* 【向前加载】取相邻的更早一段。到头了就不再发请求（也不是"点了没反应"）。 */
async function loadOlderWindow(id) {
  const source = app.log.sources[id];
  const win = source && source.window;
  if (!win || win.loading) return false;
  const range = previousByteRange(win.ranges, win.tailBytes);
  if (!range) {
    showMessage(`${win.evidence} 已经加载到开头了`, "warn", app.mode);
    return false;
  }
  return loadWindowRange(id, range, { prepend: true });
}

/* 历史装载的**窗口版**：整份装不下的证据走区间窗口。
 * 没超阈值的那几路完全不变（还是 `applySources()` 的老路）。 */
function applyHistoricalSources(store, view, payload, detail, windows) {
  applySources(store, payload);
  const contract = windowContract(detail);
  view.windowContract = contract;   // 按模式存：这份契约是“这一屏正在看的那份证据”的
  for (const meta of SOURCES) {
    const source = store.sources[meta.id];
    source.window = null;
    source.partialHead = false;
  }
  const ids = Object.keys(windows || {});
  for (const id of ids) {
    const source = store.sources[id];
    const spec = windows[id];
    if (!source || !spec || !Number(spec.bytes)) continue;
    cancelWindow(store, id);
    setSourceLines(store, id, []);   // 这一路改成窗口装载：先把旧内容清掉
    source.window = {
      evidence: spec.evidence,
      url: spec.url,
      downloadUrl: spec.downloadUrl || "",
      totalBytes: Number(spec.bytes) || 0,
      tailBytes: contract.tailBytes,
      ranges: [],
      generation: 0,
      abort: null,
      loading: false,
      from: contract.from,
    };
    rebuildSource(store, id);
  }
  updateLogIndicators(store);
  for (const id of ids) if (store.sources[id].window) void loadWindowTail(id);
}


    return Object.freeze({
      RUN_EVIDENCE_FOR_PANE, SESSION_EVIDENCE_FOR_PANE,
      applyHistoricalSources, cancelWindow, loadOlderWindow, loadWindowRange, loadWindowTail,
      windowRangesAfter,
    });
  }

  global.PWFeatureRangeWindow = Object.freeze({ createRangeWindowFeature });
})(globalThis);
