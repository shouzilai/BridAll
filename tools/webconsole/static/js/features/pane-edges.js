/* 窗格的滚轮边界与选区范围：到边界不把滚动链给主页面、拖选只选本窗口的文本。
 *
 * 滚轮到顶/到底时轻轻晃一下说明“已经到头了”（触控板惯性连发事件，所以要限频）。
 * 拖选不在 `mousedown` 里切 `user-select`（部分 Chromium 会因此取消原生选区），
 * 而是在选区变化时把越界端点夹回当前窗口。
 *
 * ⚠️ `edgeWheelTarget()` **四处共用**：四个日志窗口、全文搜索的结果列表、历史运行那一窗。
 *    各写一遍一定会漂（“窗口里的滚轮到顶会晃、结果列表里却把整页带跑”）。
 *    `el.dataset.edgeWheel` 是幂等标记：接两次也只挂一个监听。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createPaneEdgesFeature()` 显式接收。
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
let lastEdgeNudge = 0;
function edgeNudge(el, up) {
  const now = Date.now();
  if (now - lastEdgeNudge < 220) return;   // 触控板惯性会连发上百个事件
  lastEdgeNudge = now;
  const cls = up ? "edge-nudge-up" : "edge-nudge-down";
  el.classList.remove("edge-nudge-up", "edge-nudge-down");
  void el.offsetWidth;                     // 强制一次重排，让动画能重播
  el.classList.add(cls);
  setTimeout(() => el.classList.remove(cls), 200);
}

/* 滚轮在当前滚动位置上该不该被拦下？
 * 返回 1 = 已经到底（还在往下滚）、-1 = 已经到顶（还在往上滚）、null = 里面还能滚。
 * 故意做成纯函数：宿主回归能直接喂几个滚动位置把边界判定钉住。 */

/* 让一个滚动容器“到边界就别把滚动链给主页面”（反倒轻轻晃一下说明到头了）。
 *
 * ⚠️ **四处共用这一处**：四个日志窗口、全文搜索的结果列表、历史运行那一窗。
 *    各写一遍一定会漂（“窗口里的滚轮到顶会晃、结果列表里却把整页带跑”）。
 *    `el.dataset.edgeWheel` 是幂等标记：接两次也只挂一个监听。
 */
function edgeWheelTarget(el) {
  if (!el || el.dataset.edgeWheel === "1") return el;
  el.dataset.edgeWheel = "1";
  el.addEventListener("wheel", (event) => {
    if (event.ctrlKey) return;               // Ctrl+滚轮是浏览器缩放，不抢
    const edge = wheelEdge(el, event.deltaY);
    if (edge === null) return;                // 还能滚：交给浏览器原生滚动
    event.preventDefault();                   // 到头了：滚轮不再链给主页面
    edgeNudge(el, edge < 0);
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
