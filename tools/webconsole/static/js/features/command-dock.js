/* 命令输入行的 dock（W6-1）：长在解码窗最底端，上沿可拖、拖到最小收成 ▲。
 *
 * 这一域只管**一块面板的高度与折叠**：高度存本机偏好、让出正文高度，不碰串口、不发请求。
 * 实现与原组合根**逐字相同**，依赖由 `createCommandDockFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createCommandDockFeature(deps) {
    const { dom, state, models, hooks } = deps;
    const $ = dom;
    const app = state;
    const { CMD_H_DEFAULT, CMD_H_MIN, clampCmdHeight } = models;
    const { savePrefs, syncPaneFootHeight } = hooks;

/* ------------------------------------------------------- 命令输入行（W6-1） */
/* 输入与输出必须在同一屏里：命令输入行就长在**解码窗口的最底端**，
 * 上沿可上下拖动改高度（↑/↓ 微调，双击回默认），拖到最上收成一个 ▲ 按钮，
 * 点 ▲ 展开回记住的高度。高度与折叠状态是阅读偏好（存本机浏览器）。
 *
 * ⚠️ 它跟着「解码日志」窗口走：那一个窗口收成侧边标签（或全屏到别的窗口）时，
 * 输入行跟着一起收起来 —— 它本来就是那个窗口的一部分，不是全局悬浮面板。 */

function dockHeight() {
  return clampCmdHeight(app.prefs && app.prefs.observe ? app.prefs.observe.cmdHeight : undefined);
}

function dockCollapsed() {
  return Boolean(app.prefs && app.prefs.observe && app.prefs.observe.cmdCollapsed);
}

function applyDock() {
  const dock = $("cmdDock");
  if (!dock) return;
  const height = dockHeight();
  const collapsed = dockCollapsed();
  dock.dataset.collapsed = collapsed ? "1" : "0";
  dock.style.setProperty("--cmd-input-h", `${height}px`);
  if ($("cmdOpen")) $("cmdOpen").hidden = !collapsed;
  const handle = $("cmdResize");
  if (handle) {
    handle.setAttribute("aria-valuenow", String(height));
    handle.title = `上下拖动改高度（当前 ${height} px；↑/↓ 微调，双击回到默认 ${CMD_H_DEFAULT} px）；`
      + "拖到最上收成一个 ▲ 按钮";
  }
  // 窗口里的临时提示与正文高度都要知道"底下的东西占了多高"：这一窗底部是 `#paneFootDecoded`
  // （常驻说明 + 命令 dock）。--pane-foot-h 就写它**实测**的高度：
  // `.pane-notice` 靠它避让，`.log-lines` 靠它把高度让出来（不减的话整个网格行会被撑高，
  // 同行那个窗口底下留一块空白 —— 看起来像日志丢了）。
  // ⚠️ 量那个元素本身，别用 `pane.clientHeight - 正文`：窗口被网格拉伸之后，
  //   差里会混进"被拉出来的空余"，那个数只能越量越偏。
  // 只有这一个写入口（`syncPaneFootHeight`）：说明行出现/消失、命令行被拖动都会改变底栏高度，
  // 那边由看着底栏的 ResizeObserver 跟着重量，两边不能各写一份。
  syncPaneFootHeight();
}

/* 拖到最上就收起：这是“收到最小”的那一句要求，不是两个状态。
 *
 * ⚠️ 收起时**不把最小高度记成“记住的高度”**（否则点 ▲ 展开回来只有 26 px，
 * 而要求是“点击展开输入框默认大小”）：所以只记 > 最小值的那些高度。 */
function setDockHeight(value, options = {}) {
  const height = clampCmdHeight(value);
  ensureObservePrefs();
  const collapsed = height <= CMD_H_MIN;
  app.prefs.observe.cmdCollapsed = collapsed;
  if (!collapsed) app.prefs.observe.cmdHeight = height;
  if (options.persist !== false) savePrefs();
  applyDock();
  return height;
}

/* 展开时用哪个高度：**默认大小**。
 * 需求原话是“点击展开输入框默认大小” —— 所以不去猜“要不要恢复你上次拉到的高度”：
 * 猜错时人会以为面板坏了。拉过的高度仍然记在偏好里，刷新页面后还在。 */
function ensureObservePrefs() {
  if (!app.prefs.observe) {
    app.prefs.observe = { cmdHeight: CMD_H_DEFAULT, cmdCollapsed: false };
  }
  return app.prefs.observe;
}

function wireCommandDock() {
  const handle = $("cmdResize");
  const open = $("cmdOpen");
  if (open) open.addEventListener("click", () => setDockHeight(CMD_H_DEFAULT));
  if (!handle) return;
  let drag = null;
  handle.addEventListener("pointerdown", (event) => {
    drag = { pointerId: event.pointerId, y: event.clientY, height: dockHeight() };
    try { handle.setPointerCapture(event.pointerId); } catch (error) { /* 没有指针捕获也能用 */ }
    document.body.classList.add("dock-resizing");
  });
  handle.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    // 往上拖 = 变高：看得见的那块跟着鼠标上沿走。
    setDockHeight(drag.height + (drag.y - event.clientY), { persist: false });
  });
  const stop = (event) => {
    if (!drag || (event && event.pointerId !== drag.pointerId)) return;
    drag = null;
    try { handle.releasePointerCapture(event.pointerId); } catch (error) { /* 已经释放了 */ }
    document.body.classList.remove("dock-resizing");
    savePrefs();
  };
  handle.addEventListener("pointerup", stop);
  handle.addEventListener("pointercancel", stop);
  handle.addEventListener("keydown", (event) => {
    const step = event.key === "ArrowUp" ? 6 : (event.key === "ArrowDown" ? -6 : 0);
    if (!step) return;
    event.preventDefault();
    setDockHeight(dockHeight() + step);
  });
  handle.addEventListener("dblclick", () => setDockHeight(CMD_H_DEFAULT));
}

    return Object.freeze({
      apply: applyDock,
      height: dockHeight,
      collapsed: dockCollapsed,
      setHeight: setDockHeight,
      wire: wireCommandDock,
    });
  }

  global.PWFeatureCommandDock = Object.freeze({ createCommandDockFeature });
})(globalThis);
