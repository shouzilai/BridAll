/* 原始串口：搜索命中的结果层。
 *
 * 它**不是第二份正文**：每一行都是行模型里的第 N 行（同一份 `source.lines`）。
 * 级别/模块/排除/只看错误/折叠重复 = 改行集合（直接在终端正文里隐藏）；
 * 搜索 = 「在哪里」（正文高亮 + 这一层给一份可跳回的命中清单）。
 * 条件判定与文案在 `js/model/raw-results.js`。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createRawResultsFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createRawResultsFeature(deps) {
    const { dom, state, models, hooks } = deps;
    const $ = dom;
    const app = state;
    const {
      rawResultNote, rawResultRows, rawResultSignature, rawResultTitle, rawResultWhere,
      resultCriteria, termSnapshotRows,
    } = models;
    const {
      appendLineBody, lineTimeLabel, logStore, paneNotice, refreshView, termState, terminalOn,
    } = hooks;

/* -------------------------------------------------- 原始串口：搜索命中的结果层
 * 两类条件的去处不同：级别/模块/排除/只看错误/折叠重复 = **改行集合** ⇒ 直接在终端
 * 正文里隐藏（`terminalRowPlan`）；搜索 = “在哪里” ⇒ 正文高亮 + 这一层给一份可跳回的
 * 命中清单。结果层不是第二份正文：每一行都是行模型里的第 N 行（同一份 `source.lines`）。
 * 条件判定与文案在 `js/model/raw-results.js`。 */

function rawResultSource() {
  /* 工作台那一份 log store 是组合根里的 `let`（回看/导入会把它换成另一个会话）
   * ⇒ 每次都现取，**不能**在装配时抓一份。 */
  const store = logStore();
  const sources = (store && store.sources) || null;
  return sources ? sources.raw : null;
}

function renderRawResults() {
  const host = $("result-raw");
  const list = $("resultRows-raw");
  const title = $("resultTitle-raw");
  const note = $("resultNote-raw");
  if (!host || !list) return;
  const source = rawResultSource();
  // 只有**终端排版**时才需要这一层：按行显示时，搜索本来就直接画在行视图里。
  if (!source || !terminalOn()) {
    host.hidden = true;
    list.textContent = "";
    if (title) title.textContent = "";
    delete host.dataset.signature;
    return;
  }
  const view = source.view;
  const criteria = resultCriteria(view);
  if (!criteria.length) {
    host.hidden = true;
    list.textContent = "";
    // 隐藏时把旧标题也抹掉：不清的话下一次「清除」之后标题还写着上一轮的关键词。
    if (title) title.textContent = "";
    delete host.dataset.signature;
    return;
  }
  host.hidden = false;
  if (title) title.textContent = rawResultTitle(criteria);
  const signature = rawResultSignature(source, view);
  if (host.dataset.signature === signature) return;
  host.dataset.signature = signature;
  const result = rawResultRows(source, view);
  list.textContent = "";
  if (note) {
    note.textContent = rawResultNote(result);
    note.dataset.state = result.total ? "" : "none";
  }
  const fragment = document.createDocumentFragment();
  for (const row of result.rows) {
    const item = document.createElement("li");
    item.className = "result-row";
    item.dataset.line = String(row.line);
    if (row.seq !== null) item.dataset.seq = String(row.seq);
    const time = lineTimeLabel(source, source.baseIndex + row.index, row.text);
    if (time) {
      const stamp = document.createElement("span");
      stamp.className = "result-time";
      stamp.textContent = time;
      item.appendChild(stamp);
    }
    const body = document.createElement("span");
    body.className = "result-text";
    appendLineBody(body, row.text, row.ranges);
    item.appendChild(body);
    const where = document.createElement("span");
    where.className = "result-where";
    where.textContent = rawResultWhere(row);
    item.appendChild(where);
    item.title = "点一下跳到终端里的这一行并高亮";
    item.addEventListener("click", () => jumpToRawResult(row.line, row.text));
    fragment.appendChild(item);
  }
  list.appendChild(fragment);
  host.dataset.rows = String(result.rows.length);
}

/* 证据行号 → 终端里的行下标（终端只记着**本次连接**收到的行）。找不到就返回 null —— 不估算。
 *
 * 优先按**命中那段文字**找（与全文件搜索的 `findLineIndex` 同一思路），因为终端是字节重放：
 * `\r\n` 让内容落在上一行、新空行继承同一条行号，纯按行号找会差一行。行号映射留作兜底。 */
function termRowForLine(lineNo, text) {
  const state = termState();
  const snapshot = termSnapshotRows(state);
  const rowsText = snapshot.map((row) => (row.at ? `${row.before}${row.at}${row.after}` : row.before));
  const target = String(text || "").trim();
  if (target) {
    const trimmed = rowsText.map((row) => row.replace(/\s+$/, ""));
    const exact = trimmed.indexOf(target);
    if (exact >= 0) return exact;
    const hits = [];
    trimmed.forEach((row, index) => { if (row.includes(target)) hits.push(index); });
    if (hits.length) return hits[0];
  }
  const want = Number(lineNo);
  if (!Number.isFinite(want)) return null;
  for (let index = 0; index < state.lns.length; index += 1) {
    if (Number(state.lns[index]) === want) return index;
  }
  return null;
}

/* 指一下那一行：滚到可见处并高亮（只改样式与本窗滚动，不改内容）。
 * 标记**留着**（与按行显示那边的 `data-hit` 同一种寿命）：换一处定位时才把旧的摘掉。 */
function highlightTerminalRow(row) {
  const host = $("termLines");
  if (!host) return;
  const node = host.childNodes[row];
  if (!node) return;
  for (const other of host.querySelectorAll('.term-row[data-located="1"]')) {
    delete other.dataset.located;
  }
  node.dataset.located = "1";
  const target = node.offsetTop - host.clientHeight / 2 + node.offsetHeight / 2;
  host.scrollTop = Math.max(0, target);
}

function jumpToRawResult(lineNo, text) {
  const row = termRowForLine(lineNo, text);
  if (row === null) {
    // 映射缺失就如实说 —— 不跳到“差不多”的行。
    const source = rawResultSource();
    if (source) {
      paneNotice(source, `第 ${lineNo} 行没有对应的终端位置：终端只记着本次连接，原文见 raw.bin`);
    }
    return false;
  }
  highlightTerminalRow(row);
  return true;
}

/* 结果层的「清除」：只清搜索（不动级别/模块这类筛选），终端里被隐掉的行随之回来。 */
function wireResultLayer() {
  const button = $("resultClear-raw");
  if (!button) return;
  button.addEventListener("click", () => {
    const source = rawResultSource();
    if (!source) return;
    source.view.query = "";
    if (source.searchInput) source.searchInput.value = "";
    refreshView(app.log, "raw");
  });
}


    return Object.freeze({
      rawResultSource, renderRawResults, termRowForLine, highlightTerminalRow, jumpToRawResult,
      wireResultLayer,
    });
  }

  global.PWFeatureRawResults = Object.freeze({ createRawResultsFeature });
})(globalThis);
