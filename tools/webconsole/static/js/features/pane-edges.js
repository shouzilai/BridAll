/* 窗格的滚轮边界与选区范围：到边界不把滚动链给主页面、拖选只选本窗口的文本。
 *
 * 滚轮到顶/到底时轻轻晃一下说明“已经到头了”（触控板惯性连发事件，所以要限频）。
 * 拖选不在 `mousedown` 里切 `user-select`（部分 Chromium 会因此取消原生选区），
 * 而是在选区变化时把越界端点夹回当前窗口。
 *
 * 日志窗、全文搜索的结果列表和历史运行共用同一个边界判定。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createPaneEdgesFeature(deps) {
    const { dom, models } = deps;
    const $ = dom;
    const { wheelEdge } = models;

/* ------------------------------------------------- 滚轮边界与选区范围 */
/* 滚轮落到窗口边界时不要把滚动交给主页面（否则看着日志页面会突然跑掉），
 * 换成一次轻轻的上下晃动，说明“已经到头了”。 */
const lastEdgeNudge = new WeakMap();
function edgeNudge(el, up) {
  const now = Date.now();
  if (now - (lastEdgeNudge.get(el) || 0) < 220) return;
  lastEdgeNudge.set(el, now);
  const cls = up ? "edge-nudge-up" : "edge-nudge-down";
  el.classList.remove("edge-nudge-up", "edge-nudge-down");
  void el.offsetWidth;                     // 强制一次重排，让动画能重播
  el.classList.add(cls);
  setTimeout(() => el.classList.remove(cls), 200);
}

// cloneNode 会复制 data 属性但不会复制监听器。绑定状态只能跟随实际节点。
const wheelTargets = new WeakSet();
function edgeWheelTarget(el) {
  if (!el || wheelTargets.has(el)) return el;
  wheelTargets.add(el);
  const pane = el.classList.contains("log-pane");
  el.addEventListener("wheel", (event) => {
    if (event.ctrlKey || !event.deltaY || event.defaultPrevented) return;
    // 从窗格委托到指针下的滚动区。正文、终端、菜单和多行输入保留原生滚动。
    // 标题带、空态提示和窗内留白本身没有可滚动内容。
    const scroller = pane
      ? event.target.closest(".log-lines, .term-lines, .result-list, .pane-menu, textarea")
      : el;
    // 指针在窗头或留白处时，只有正文也已到边界才提示。
    const body = scroller || el.querySelector(el.dataset.terminal === "1" ? ".term-lines" : ".log-lines");
    const edge = wheelEdge(body || el, event.deltaY);
    if (scroller && edge === null) return;
    event.preventDefault();
    if (edge === null) return;
    edgeNudge(scroller || event.target.closest(".pane-head, .pane-empty, .pane-foot") || el, edge < 0);
  }, { passive: false });
  return el;
}

/* 鼠标拖动选择时只允许选本窗口里的文本，别把别的窗口和整页一起圈进来。
 * 不在 mousedown 中切 user-select：部分 Chromium 会因此取消原生选区。选区变化时
 * 直接把越界端点夹回当前窗口，既保留原生拖选，也不会圈进相邻窗口。 */
let selectingPane = null;
function beginPaneSelection(id) {
  selectingPane = id;
  document.body.classList.add("pane-selecting");
}
function endPaneSelection() {
  selectingPane = null;
  document.body.classList.remove("pane-selecting");
}

/* 把选区夹在 host 的内容范围内：伸出窗口的那一端收回到窗口边界。 */
function clampSelection(host) {
  const selection = window.getSelection();
  if (!host || !selection || !selection.rangeCount) return;
  const range = selection.getRangeAt(0);
  if (host.contains(range.startContainer) && host.contains(range.endContainer)) return;
  try {
    const bounds = document.createRange();
    bounds.selectNodeContents(host);
    // 每个端点：本来就在窗口里就照原样，否则收到窗口开头（在窗口之前）或末尾。
    const settle = (node, offset) => {
      if (host.contains(node)) return [node, offset];
      const cmp = bounds.comparePoint(node, offset);   // -1 在窗口之前 / 0 在边界上 / 1 之后
      return cmp <= 0
        ? [bounds.startContainer, bounds.startOffset]
        : [bounds.endContainer, bounds.endOffset];
    };
    const start = settle(range.startContainer, range.startOffset);
    const end = settle(range.endContainer, range.endOffset);
    const clamped = document.createRange();
    clamped.setStart(start[0], start[1]);
    clamped.setEnd(end[0], end[1]);
    selection.removeAllRanges();
    selection.addRange(clamped);
  } catch (error) {
    // 拿不到边界就不动它：宁可这一次没夹住，也不能把用户的选区弄坏。
  }
}


    return Object.freeze({
      beginPaneSelection, clampSelection, edgeNudge, edgeWheelTarget, endPaneSelection,
      /* 组合根里那两个 document 级监听要知道“现在正拖选的是哪个窗口” ⇒ 给一个取值口。 */
      selectingPaneId: () => selectingPane,
    });
  }

  global.PWFeaturePaneEdges = Object.freeze({ createPaneEdgesFeature });
})(globalThis);
