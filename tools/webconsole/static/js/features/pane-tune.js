/* 高亮调试接口：把“当前窗口”的观感参数做成控制台接口（只改 CSS 变量）。
 *
 *   PWLogWorkspace.tune.set({ brightness: 1.15, dim: 0.85, titleWeight: 800 })
 *   PWLogWorkspace.tune.show()     // 打印当前数值 + 一段可以直接贴回来的 CSS
 *   PWLogWorkspace.tune.reset()    // 回到 style.css 里的默认值
 *
 * 它**只改观感**：不碰行为、不碰证据，也不写偏好。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createPaneTuneFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createPaneTuneFeature() {

/* ------------------------------------------------------------ 高亮调试接口 */
/* “当前窗口”的观感全是 CSS 变量，这里给一个控制台接口实时调（只改观感，不改行为、不碰证据）。
 *
 *   PWLogWorkspace.tune.set({ brightness: 1.15, dim: 0.85, titleWeight: 800 })
 *   PWLogWorkspace.tune.show()     // 打印当前数值 + 一段可以直接贴回来的 CSS
 *   PWLogWorkspace.tune.reset()    // 回到 style.css 里的默认值
 *
 * 调到你满意之后把那行 CSS 发给我，我把它固化成默认值。 */
const TUNE_VARS = Object.freeze({
  brightness: "--pane-active-brightness",   // 当前窗口的日志亮度（1 = 不变）
  dim: "--pane-dim",                        // 其它窗口的暗度（1 = 不暗）
  outlineW: "--pane-active-outline-w",      // 当前窗口的描边粗细（不占布局）
  border: "--pane-active-border",           // 当前窗口的边框/描边颜色
  head: "--pane-active-head",               // 当前窗口工具条底色
  title: "--pane-active-title",             // 当前窗口标题颜色
  titleWeight: "--pane-active-title-weight",// 当前窗口标题字重（加粗）
  glow: "--pane-active-glow",               // 当前窗口外发光（box-shadow）
});
const TUNE_DEFAULTS = Object.freeze({
  brightness: "1.12",
  dim: "0.9",
  outlineW: "2px",
  border: "#3d6fa8",
  head: "#1b2735",
  title: "#f2f7ff",
  titleWeight: "700",
  glow: "0 0 18px -6px rgba(61, 111, 168, .85)",
});

/* 纯函数：把一批观感参数变成 CSS（宿主回归直接测它，不用真浏览器）。 */
function tuneCss(values) {
  const parts = [];
  for (const [key, value] of Object.entries(values || {})) {
    const name = TUNE_VARS[key];
    if (!name || value === undefined || value === null || value === "") continue;
    parts.push(`${name}: ${value};`);
  }
  return parts.length ? `:root { ${parts.join(" ")} }` : "";
}

function tuneApplied() {
  const root = getComputedStyle(document.documentElement);
  const applied = {};
  for (const [key, name] of Object.entries(TUNE_VARS)) {
    applied[key] = root.getPropertyValue(name).trim();
  }
  return applied;
}

function tuneSet(values) {
  const root = document.documentElement;
  for (const [key, value] of Object.entries(values || {})) {
    const name = TUNE_VARS[key];
    if (!name || value === undefined || value === null || value === "") continue;
    root.style.setProperty(name, String(value));
  }
  return tuneShow();
}

function tuneReset() {
  for (const name of Object.values(TUNE_VARS)) {
    document.documentElement.style.removeProperty(name);
  }
  return tuneShow();
}

/* 打印当前生效值 + 一段可以直接发回来固化的 CSS。 */
function tuneShow() {
  const applied = tuneApplied();
  const css = tuneCss(applied);
  if (typeof console !== "undefined" && console.log) {
    console.log("%c当前窗口高亮参数（发给我就能固化成默认值）", "font-weight:700");
    console.log(css);
    console.log("用法：PWLogWorkspace.tune.set({...}) 实时改；PWLogWorkspace.tune.reset() 回到默认");
  }
  return css;
}


    return Object.freeze({ TUNE_DEFAULTS, TUNE_VARS, tuneApplied, tuneCss, tuneReset, tuneSet, tuneShow });
  }

  global.PWFeaturePaneTune = Object.freeze({ createPaneTuneFeature });
})(globalThis);
