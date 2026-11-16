/* 主题（深色调试 / 暖色工作台）：纯显示偏好，读写只经 `readPref` / `writePref`。
 *
 * 两条入口按钮的按下态也在这里（内联 SVG 图标，含义在 `aria-label` / `title` 上）。
 * 实现与原组合根**逐字相同**，依赖由 `createThemeFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createThemeFeature(deps) {
    const { readPref, writePref } = deps;

const THEME_KEY = "pw.theme";
const THEME_ORDER = ["dark", "warm"];
/* 档位只管**「详情」里铺开多少**（用户口径 2026-10-11 验收 P1）：屏幕上的结论 chip 与这一档无关 ——
 * 验收提的“主界面仅保留身份结论”必须是**结构上**成立的，不能靠用户自己选到简洁档。
 *
 * ⚠️ 2026-10-12（用户口径）：页面上那个「详情」下拉框**已删**（默认简洁）—— 所以三条定义
 * 与下面那套句子机器仍**只留一处**，但它们不再由页头控件驱动：模型回归直接喂三档。 */
/** 页面上**没有**档位控件（2026-10-12 起）：屏幕上固定用这一档。 */
/* 一个片段要求的最低档位：结论 / 关键项 / 原始字段。 */

function loadTheme() {
  try {
    const stored = readPref(THEME_KEY);
    if (THEME_ORDER.includes(stored)) return stored;
  } catch (error) {
    /* 本机读不到就用默认主题 */
  }
  return "dark";
}

function setTheme(themeId) {
  const next = THEME_ORDER.includes(themeId) ? themeId : "dark";
  document.documentElement.dataset.theme = next;
  document.documentElement.style.colorScheme = next === "warm" ? "light" : "dark";
  try {
    writePref(THEME_KEY, next);
  } catch (error) {
    /* 保存失败时仍按当前选择渲染 */
  }
  paintThemeButtons(next);
  return next;
}

/* 两个主题入口的按下态（用户口径 2026-10-12）：月亮 = 深色调试、太阳 = 暖色工作台。
 * ⚠️ 图标是**内联 SVG**，含义在 `aria-label`/`title` 上 —— 不下任何字符画
 * （字符会跑进 `textContent`， 为此改过一轮）。 */
function paintThemeButtons(themeId) {
  const current = THEME_ORDER.includes(themeId) ? themeId : "dark";
  for (const button of document.querySelectorAll(".theme-btn")) {
    button.setAttribute("aria-pressed", String(button.dataset.themeId === current));
  }
  return current;
}

    return Object.freeze({ loadTheme, setTheme, paintThemeButtons, THEME_KEY, THEME_ORDER });
  }

  global.PWFeatureTheme = Object.freeze({ createThemeFeature });
})(globalThis);
