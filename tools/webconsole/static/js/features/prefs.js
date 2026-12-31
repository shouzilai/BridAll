/* 本机偏好：`localStorage` 的读写与别名、以及“开箱那一份”（`loadPrefs()`）。
 *
 * ⚠️ 键是 `ba.*`（产品名 BridAll / BA），`pw.*` 保留为**兼容别名**：读取时 ba 优先、读不到
 *    退回 pw；写入时两份都写（旧页面与旧书签仍读 pw）。
 * ⚠️ 常量行本身仍是 `pw.*` 字面量：`PW.prefs.key` / `PW.modes.key` / `console.historyKey`
 *    是已发布的调试契约，改名要按 hook 契约的升级约定单独处理。
 * ⚠️ 读偏好**必须**吞掉异常：`loadPrefs()` 在 `app` 求值期间就跑了（`BOOT_PREFS`），
 *    那时抛错会变成“一整类偏好永远回默认值，而且完全不报错”的那种错。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createPrefsFeature()` 显式接收。
 * ⚠️ 本域要在 `app` 之前装配（`BOOT_PREFS = loadPrefs()` 在 `app` 之前）。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createPrefsFeature(deps) {
    const { models } = deps;
    const {
      FONT_MAX, FONT_MIN, SOURCE_IDS, clampCmdHeight, loadMetricPanes, loadMetricScales,
      loadMetricWindows, normalizeCollapsed, normalizeSplit, normalizeWidths,
    } = models;
    const PREFS_KEY = "pw.logPrefs";

/* 阅读偏好存在浏览器本地。
 * ⚠️ 这几个常量必须定义在 `app` 之前：`app.prefs = loadPrefs()` 在模块求值时就跑，
 * 那时在 TDZ 里的 `const` 会直接抛 ReferenceError —— 而 loadPrefs 里的 try/catch
 * 会把它当成“读不到偏好”，于是一整类偏好（字号/字体/哪些窗口收起了筛选行）
 * 刷新后永远回到默认值，而且完全不报错（）。 */
/* 本机偏好键是 `ba.*`（产品名 BridAll / BA），`pw.*` 保留为**兼容别名**：
 * 读取时 ba 优先、读不到退回 pw；写入时两份都写（旧页面与旧书签仍读 pw）。
 * ⚠️ 常量行本身仍是 `pw.*` 字面量：`PW.prefs.key` / `PW.modes.key` / `console.historyKey`
 *    是已发布的调试契约，改名要按 hook 契约的升级约定单独处理。 */
function prefAliasKey(key) {
  return String(key || "").replace(/^pw\./, "ba.");
}

function readPref(key, strict = false) {
  try {
    const next = localStorage.getItem(prefAliasKey(key));
    if (strict || next !== null) return next;
  } catch (error) {
    if (strict) throw error;
    /* 读不到新键就退旧键 */
  }
  try {
    return localStorage.getItem(key);
  } catch (error) {
    return null;
  }
}

function writePref(key, value, strict = false) {
  try {
    localStorage.setItem(prefAliasKey(key), value);
    if (strict) return;
  } catch (error) {
    if (strict) throw error;
    /* 存不下不影响使用 */
  }
  try {
    localStorage.setItem(key, value);
  } catch (error) {
    /* 同上 */
  }
}

/* 字号与字体是**阅读偏好**（存在浏览器本地），改的是 CSS 变量：
 * 既不重建视图，也不碰证据。常量定义在文件靠前的位置（见 PREFS_KEY 那里的说明）。 */
function loadPrefs() {
  let saved = {};
  try {
    const raw = globalThis.localStorage ? readPref(PREFS_KEY) : null;
    saved = JSON.parse(raw || "{}") || {};
  } catch (error) { saved = {}; }
  const size = Number(saved.fontSize);
  /* 哪些窗口收起了搜索/筛选行也是**阅读偏好**（刷新后应该还是自己收好的样子）。
   * ⚠️ 用户口径 2026-10-12：**开箱默认收起**（工作台一启动就是收好的样子：条件仍然生效，
   *    但那一行控件不占高度，日志区更高）。
   *    判定“用户自己表过态”的是 `foldedSet`：老偏好里那个 `folded`（那时默认是展开）不再生效 ——
   *    否则新默认永远只在没存过偏好的浏览器上看得见（实测开发机那份就是五个 false）。 */
  const foldedTouched = saved.foldedSet === true;
  const folded = {};
  for (const id of SOURCE_IDS) {
    folded[id] = foldedTouched ? Boolean(saved.folded && saved.folded[id] === true) : true;
  }
  // 分栏偏好：只存“几栏 + 展开哪几个”，不存“是否正在分栏”（那是临时形态）。
  const savedSplit = saved.split || {};
  // 一行布局的偏好：每个窗口的宽度与是否收成标签（旧版只存过 a/b/ratio，读不出来就当默认）。
  const savedWork = saved.workspace || {};
  const savedObserve = saved.observe || {};
  return {
    fontSize: Number.isFinite(size) ? Math.min(FONT_MAX, Math.max(FONT_MIN, Math.round(size))) : 12,
    fontFamily: typeof saved.fontFamily === "string" ? saved.fontFamily : "",
    folded,
    split: normalizeSplit({
      n: savedSplit.n,
      ids: Array.isArray(savedSplit.ids) ? savedSplit.ids : [savedSplit.a, savedSplit.b, savedSplit.c],
    }),
    workspace: {
      collapsed: normalizeCollapsed(savedWork.collapsed),
      widths: normalizeWidths(savedWork.widths),
      // 用户动过哪几个窗格（“阶段窗默认收起”唯一的例外依据）。
      // ⚠️ 这个函数是**重建式**的：没在这里显式读出来的键就等于被丢掉（ 同一类坑）——
      //    实测踩过：不读它，刷新后那一窗又被当成“我们默认收的”拨开了。
      touched: Array.isArray(savedWork.touched) ? savedWork.touched.map(String) : [],
    },
    // 命令输入行的高度/折叠也是阅读偏好：刷新后还是自己拉好的样子。
    observe: {
      cmdHeight: clampCmdHeight(savedObserve.cmdHeight),
      cmdCollapsed: savedObserve.cmdCollapsed === true,
    },
    // 退格键发 DEL(0x7F) 还是 BS(0x08)：刷新后保持用户选的那一个。
    backspace: saved.backspace === "bs" ? "bs" : "del",
    // 用户是否**亲手**换过退格键（没换过时要让设备声明有机会生效）。
    backspaceSet: saved.backspaceSet === true,
    // 原始窗口要不要显示**终端视图**：`""` = 没手选过（跟设备声明走）。
    terminalChoice: saved.terminalChoice === "on" || saved.terminalChoice === "off"
      ? saved.terminalChoice : "",
    // 两个指标窗格各选了哪个指标：刷新后还是自己选的那两个。
    metrics: loadMetricPanes(saved.metrics),
    // 时间窗与纵轴刻度也是阅读偏好（同一份数据，看整体还是看抖动）。
    metricWindows: loadMetricWindows(saved.metricWindows),
    metricScales: loadMetricScales(saved.metricScales),
  };
}

    return Object.freeze({ PREFS_KEY, loadPrefs, prefAliasKey, readPref, writePref });
  }

  global.PWFeaturePrefs = Object.freeze({ createPrefsFeature });
})(globalThis);
