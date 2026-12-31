/* 原始串口的终端视图（O14B）：按字节重放光标、回车、退格与 CSI 子集。
 *
 * 它只是**显示层**：终端状态机在 `js/model/terminal.js`，行模型/筛选/搜索/下载都不受影响；
 * 原始字节始终完整留在 `raw.bin` 与行视图里。
 *
 * 本域状态写口只有这里：`cmdTerminalDevice`（本机记住的“这个口用不用终端视图”）；
 * 偏好仍只经 `savePrefs` → `writePref`。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createTerminalViewFeature(deps) {
    const { dom, state, models, hooks } = deps;
    const $ = dom;
    const app = state;
    const {
      beijingClock, compileQuery, createTermState, hiddenReason, matchRanges,
      termHexBytes, termSnapshotRows, terminalRowPlan,
    } = models;
    /* 模型导出的是 `termApplyBytes`，组合根一直把它叫 `termApplyBytesInto`（与本域的转口同名
     * 就不行了）—— 保留原名靠这个别名。 */
    const termApplyBytesInto = models.termApplyBytes;
    const { renderRawResults, savePrefs } = hooks;
    /* 哪一份 raw 来源（行模型 + 阅读条件）：主工作区用“当前挂上的那一份”，
       额外工作区由调用方指定自己那份 store —— 终端只画同一份条件，不另立一套。 */
    const rawSource = (hooks && hooks.rawSource) || (() => {
      const sources = (typeof attachedLog !== "undefined" && attachedLog && attachedLog.sources) || null;
      return sources ? sources.raw : null;
    });

/* ---------------------------------------------- 原始串口的终端视图（O14B）
 * `raw` 事件带着**这一行的原始字节**（服务端 `bytes_hex`）；这里按字节重放：
 *   `\r` 回行首覆盖、`\n` 换行、`\b` 退一格、`\t` 跳到下一个 8 的倍数；
 *   已支持的 CSI：`K`（清到行尾）、`2J`/`3J`（清屏）、`H`/`f`（定位）、`A/B/C/D`（移光标）；
 *   `m`（颜色）、`?25h/l`（光标可见性）等**吞掉不渲染** —— 不宣称完整 ANSI 兼容。
 * 未知序列不崩：吞掉它，原始字节始终完整地留在 `raw.bin` 与行视图里。
 * 终端只是**显示层**：行模型、筛选、搜索、下载都不受影响。
 */
/* 状态对象由模型创建（`js/model/terminal.js`）：页面只持有自己那一份实例。 */

// 终端游标和已投影的字符也属于这份原始串口来源。
const termStates = new WeakMap();

function termState(source = rawSource()) {
  const key = source || app;
  if (!termStates.has(key)) termStates.set(key, createTermState());
  return termStates.get(key);
}

function termReset() {
  termStates.delete(rawSource() || app);
  renderTerminalNow();
}

function terminalOn() {
  const pane = $("pane-raw");
  return Boolean(pane && pane.dataset.terminal === "1");
}

function setTerminalView(on, { remember = false } = {}) {
  const pane = $("pane-raw");
  if (!pane) return;
  if (on) pane.dataset.terminal = "1";
  else delete pane.dataset.terminal;
  const button = $("terminal-raw");
  if (button) button.setAttribute("aria-pressed", on ? "true" : "false");
  if (remember && app.prefs) {
    // 用户亲手切过：以后换设备也按他的选择来（与退格键同一口径）。
    app.prefs.terminalChoice = on ? "on" : "off";
    savePrefs();
  }
  if (on) {
    backfillTerminalRows();
    renderTerminalNow();
  }
  renderRawResults();
}

/* 刚切到终端视图时，把**这一窗已经收到的行**补进终端模型。
 *
 * ⚠️ 不补就是一片空白：终端只吃实时字节块（`term/rx`），切过来之前那一段它没见过 ——
 *    用户刚敲完命令再点「终端」，屏上却什么都没有，那比行视图还难用。
 *    补的素材就是行视图里那几行（与 raw.bin 同一份字节），按终端语义重放一遍。
 * ⚠️ 只在终端还空着时补（已经跟着实时字节跑过的不动，否则同一段会被画两遍）。
 */
function backfillTerminalRows() {
  const state = termState();
  if (!state) return 0;
  if (state.row > 0 || state.rows.some((chars) => chars.length)) return 0;
  const source = app.log && app.log.sources ? app.log.sources.raw : null;
  const lines = source ? source.lines : [];
  if (!lines.length) return 0;
  // 按行交给同一个终端解释器。先拼成一块会丢掉每一行在证据里的到达时间。
  const encoder = new TextEncoder();
  for (const [index, text] of lines.entries()) {
    const absolute = source.baseIndex + index;
    state.nextTs = source.times.get(absolute) || "";
    state.nextLn = source.baseTrust === "exact" ? absolute + 1 : null;
    termApplyBytesInto(state, encoder.encode(`${text}\n`));
  }
  renderTerminalNow();
  return lines.length;
}

/* 原始窗口默认显示哪种视图（需求 §4.2）：
 * 顺序 = **用户手选过的** > 设备/项目声明 `terminal.projection` > 关。
 * 只影响一开始显示哪一种，手动开关一个字没删 —— 声明只提供默认值。
 * ⚠️ 与退格键同一条口径：只在**换设备**时套用，否则每次 2 s 轮询都会把用户刚切的视图拨回去。 */
function applyTerminalProjection(observe) {
  const pane = $("pane-raw");
  if (!pane || !observe || !observe.terminal) return;
  const target = observe.device || observe.target;
  const key = target ? target.key : "";
  if (!key || app.cmdTerminalDevice === key) return;
  app.cmdTerminalDevice = key;
  const picked = app.prefs && app.prefs.terminalChoice;
  setTerminalView(picked ? picked === "on" : observe.terminal.projection === true);
}

/* 测试钩子与内部调用都保持"给字节、改页面自己的状态"这个语义；状态机在模型里。 */
function termApplyBytes(bytes) {
  termApplyBytesInto(termState(), bytes);
  return termState();
}


function termFeedEvent(event, store) {
  if (!terminalOn()) return;
  const source = store?.sources.raw || rawSource();
  const state = termState(source);
  // 只认实时字节块（`term/rx`）：按行重放要等换行，交互输入永远慢一拍。
  if (!event || event.dir !== "rx") return;
  // 行号/时间戳跟着块走：终端每一行要能对回证据（`data-ln`），丢了这个就只有文本。
  state.nextLn = Number(event.line_no) || null;
  state.nextTs = event.ts || "";
  if (event.bytes_hex) termApplyBytesInto(state, termHexBytes(event.bytes_hex));
  if (source === rawSource()) renderTerminalNow();
}

/* 旧路径（按行重放）保留在这里仅供回归对照，页面不再调用。 */
function termFeedLineLegacy(event) {
  if (!terminalOn()) return;
  const state = termState();
  state.nextLn = Number((event && event.line_no) || 0) || null;
  state.nextTs = String((event && event.ts) || "");
  if (event && event.bytes_hex) {
    termApplyBytesInto(state, termHexBytes(event.bytes_hex));
  } else {
    // 旧服务 / 旧录音没有字节：按解码后的这一行 + 换行显示（行号/时间戳仍然可用）。
    termApplyBytesInto(state, new TextEncoder().encode(`${String((event && event.line) || "")}\n`));
  }
  renderTerminalNow();
}


/* 这一窗当前挂着的视图（行视图与终端视图**共用同一份条件**：排除、只看错误、级别/模块、
 * 折叠重复、搜索、行号/时间戳）。取不到就返回 null，终端就只画正文，不自己编一套条件。 */
function termRawView() {
  const source = rawSource();
  return (source && source.view) || null;
}

function updateTerminalHits(total, cursor, hasQuery) {
  const label = $("hits-raw");
  if (!label) return;
  label.textContent = hasQuery ? `${total ? Math.min(Math.max(1, cursor + 1), total) : 0}/${total}` : "0/0";
  label.dataset.state = hasQuery && !total ? "none" : "";
}

function renderTerminalNow() {
  const host = $("termLines");
  if (!host) return;
  const state = termState();
  const view = termRawView();
  host.dataset.wrap = view && view.wrap === false ? "0" : "1";
  host.dataset.prefix = view && view.lineNumbers && view.timestamps ? "both"
    : view && view.lineNumbers ? "ln"
      : view && view.timestamps ? "time" : "none";
  const re = view && view.query ? (compileQuery(view).re || null) : null;
  // 哪些行看得见、命中在哪、滚到哪一行：全由模型算（`js/model/terminal.js`）。
  const plan = terminalRowPlan({
    snapshot: termSnapshotRows(state),
    row: state.row,
    lns: state.lns,
    times: state.times,
    view,
    hidden: (text) => hiddenReason(view, text),
    ranges: (text) => (re ? matchRanges(re, text) : []),
  });
  const fragment = document.createDocumentFragment();
  const nodes = [];
  for (const row of plan.rows) {
    const line = document.createElement("div");
    line.className = "term-row";
    if (row.ln) line.dataset.ln = `${row.ln} `;
    if (row.ts) line.dataset.time = `${beijingClock(row.ts)} `;
    if (row.repeat > 1) line.dataset.repeat = String(row.repeat);
    if (row.isCursorRow) {
      // 光标行：正文、光标块、后文三段拼起来（命中高亮不嵌在光标块里）。
      line.append(document.createTextNode(row.before));
      const cursor = document.createElement("span");
      cursor.className = "term-cursor";
      cursor.textContent = row.at || " ";
      line.append(cursor);
      line.append(document.createTextNode(row.after));
    } else if (row.ranges.length) {
      let cursorAt = 0;
      let slot = row.slotStart;
      for (const [start, end] of row.ranges) {
        if (start > cursorAt) line.append(document.createTextNode(row.text.slice(cursorAt, start)));
        const mark = document.createElement("mark");
        mark.className = "hit";
        if (slot === plan.currentSlot) mark.classList.add("current");
        mark.textContent = row.text.slice(start, end);
        line.append(mark);
        cursorAt = end;
        slot += 1;
      }
      if (cursorAt < row.text.length) line.append(document.createTextNode(row.text.slice(cursorAt)));
    } else {
      line.textContent = row.text;
    }
    nodes.push(line);
    fragment.append(line);
  }
  host.replaceChildren(fragment);
  const scrollTarget = plan.scrollIndex >= 0 ? nodes[plan.scrollIndex] : null;
  if (scrollTarget) {
    const target = scrollTarget.offsetTop - host.clientHeight / 2 + scrollTarget.offsetHeight / 2;
    host.scrollTop = Math.max(0, target);
    state.follow = false;
  } else if (state.follow) {
    host.scrollTop = host.scrollHeight;
  }
  updateTerminalHits(plan.hits, plan.currentSlot, Boolean(view && view.query));
  renderRawResults();
}

    return Object.freeze({
      termState, termReset, terminalOn, setTerminalView, backfillTerminalRows,
      applyTerminalProjection, termApplyBytes, termFeedEvent, termFeedLineLegacy,
      termRawView, updateTerminalHits, renderTerminalNow,
    });
  }

  global.PWFeatureTerminalView = Object.freeze({ createTerminalViewFeature });
})(globalThis);
