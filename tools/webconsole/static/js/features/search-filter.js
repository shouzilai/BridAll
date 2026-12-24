/* 搜索 / 过滤 / 复制：窗口头的搜索框、筛选菜单、命中跳转与“复制本窗口”。
 *
 * 条件的三条去处各不相同（与 `js/model/*` 里的纯函数一一对应）：
 *   搜索   = 在哪里（正文高亮 + 命中计数 + 上下跳）
 *   筛选   = 留下哪几行（级别 / 模块 / 只看错误 / 折叠重复 / 文本排除）
 *   复制/全选 = 只对**当前可见**的那些行生效，不碰证据
 *
 * 实现与原组合根**逐字相同**，依赖由 `createSearchFilterFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createSearchFilterFeature(deps) {
    const { dom, state, models, hooks } = deps;
    const $ = dom;
    const app = state;
    const {
      SOURCE_BY_ID, SOURCE_IDS, compileQuery, excludedCount, locateHit, parseLine, terminalCopyText,
      totalHits, viewItems, viewText,
    } = models;
    const {
      applyStageFilter, renderTerminalNow, renderView, savePrefs, stageVisibleItems, terminalOn,
      updateLogIndicators,
    } = hooks;

/* ------------------------------------------------------- 搜索 / 过滤 / 复制 */
/* 模块候选项：把本窗口里真实出现过的模块名列出来（不猜、不预设）。 */
function moduleOptions(source) {
  const names = new Set();
  for (const line of source.lines) {
    const parsed = parseLine(line);
    if (parsed.module) names.add(parsed.module);
  }
  return Array.from(names).sort();
}

function refreshModuleOptions(source) {
  if (!source.moduleSelect) return;
  const options = moduleOptions(source);
  // 换了 run 或这个模块在新证据里不存在了，就回到“全部”：
  // 继续用一个不存在的条件把窗口清空，看起来和“日志丢了”一样。
  if (source.view.module !== "all" && !options.includes(source.view.module)) {
    source.view.module = "all";
  }
  source.moduleSelect.textContent = "";
  const add = (value, label, disabled) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    if (disabled) option.disabled = true;
    source.moduleSelect.appendChild(option);
  };
  add("all", "全部");
  for (const name of options) add(name, name);
  if (!options.length) add("", "（本窗口没有模块标记）", true);
  source.moduleSelect.value = source.view.module;
}

function hasSelectionIn(host) {
  if (!host) return false;
  const selection = window.getSelection();
  if (!selection || !selection.rangeCount || selection.isCollapsed) return false;
  return host.contains(selection.anchorNode);
}

/* 「排除」按钮（搜索行上那一颗）：填过条件就是**一键停用/恢复**（条件留着，方便反复对照）；
 * 还没填过条件时先打开「选项」并把光标放进去 —— 一个没法填条件的按钮什么也做不了。 */
function toggleExclude(id) {
  const source = app.log.sources[id];
  if (!source) return;
  const view = source.view;
  if (!view.exclude) {
    closeMenus(app.log, id);
    source.menuOpen = true;
    updateLogIndicators(app.log);
    if (source.excludeInput) source.excludeInput.focus();
    paneNotice(source, "在「排除」里填要隐藏的文本（或用 .* 当正则）");
    return;
  }
  view.excludeOff = !view.excludeOff;
  refreshView(app.log, id);
  paneNotice(source, view.excludeOff
    ? "排除已停用：隐藏的行都回来了（条件留着，再点一下「排除」就重新生效）"
    : `排除已生效：窗口里隐藏了 ${excludedCount(source)} 行`);
}

/* 临时提示写在窗口左下角的浮动气泡里（几秒后自动消失），不弹窗、不挡日志。
 * 不写进统计行：统计行会把窗口头顶高，四个窗口的底边会跟着跳。 */
function paneNotice(source, text) {
  source.view.notice = text;
  updateLogIndicators(app.log);
  if (source.view.noticeTimer) clearTimeout(source.view.noticeTimer);
  source.view.noticeTimer = setTimeout(() => {
    source.view.notice = "";
    updateLogIndicators(app.log);
  }, 6000);
}

/* 条件变了：重建这个窗口的派生视图。重建会清掉选区（这是允许的），但要**说出来**。 */
function refreshView(store, id) {
  const source = store.sources[id];
  if (!source) return;
  const hadSelection = hasSelectionIn(source.el);
  source.view.error = compileQuery(source.view).error;
  renderView(store, id);
  if (hadSelection) paneNotice(source, "条件已变：视图已重建，选区已清除");
  else updateLogIndicators(store);
}

/* 把“当前命中”标出来并滚到视野中间（只在这个窗口内）。 */
function paintCurrentHit(source) {
  const view = source.view;
  if (!source.el) return;
  const staleLine = source.el.querySelector(".log-line[data-current='1']");
  if (staleLine) staleLine.removeAttribute("data-current");
  const staleMark = source.el.querySelector("mark.hit.current");
  if (staleMark) staleMark.classList.remove("current");
  const located = locateHit(view.hits, view.hitCursor);
  if (!located) return;
  const node = source.el.querySelector(`.log-line[data-src="${located.index}"]`);
  if (!node) return;                        // 命中的行已经被裁剪掉了
  node.dataset.current = "1";
  const marks = node.querySelectorAll("mark.hit");
  if (marks[located.slot]) marks[located.slot].classList.add("current");
  // 手算滚动位置，不用 scrollIntoView —— 后者会把整个页面也一起拖走。
  const target = node.offsetTop - source.el.clientHeight / 2 + node.offsetHeight / 2;
  source.el.scrollTop = Math.max(0, target);
  // 终端视图开着时它就是这一窗的正文：当前命中同样要滚过去、同样要标 current。
  if (source.el.id === "lines-raw" && terminalOn()) renderTerminalNow();
  source.followTail = false;                // 用户在看某一处命中，不是尾巴
}

/* 上一个 / 下一个命中（循环）。 */
function gotoHit(id, step) {
  const store = app.log;
  const source = store.sources[id];
  if (!source) return;
  const view = source.view;
  const total = totalHits(source);
  if (!total) {
    paneNotice(source, "这个窗口里没有命中");
    return;
  }
  view.hitCursor = ((view.hitCursor + step) % total + total) % total;
  paintCurrentHit(source);
  updateLogIndicators(store);
}

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (error) { /* 权限被拒时落到下面的兜底 */ }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.left = "-9999px";
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch (error) { ok = false; }
  area.remove();
  return ok;
}

/* 复制的是**看得见的那些行**：过滤后的可见行，不含行号/时间戳/×N 这些界面标记，
 * 也不含被过滤掉或折叠掉的行（它们确实没显示出来）。
 *
 * ⚠️ 终端投影：那一窗此刻显示的是终端（行视图被它遮住），所以「复制」复制的是**终端里
 * 看得见的那些行**（行尾空白去掉、末尾空行不带走）—— 与行流窗同一个口径：看得见什么就
 * 复制什么，绝不悄悄复制被遮住的那一份。行号/时间戳是 CSS `::before`，不在 `textContent` 里。 */
function terminalVisibleText() {
  const host = $("termLines");
  if (!host) return "";
  return terminalCopyText(
    [...host.querySelectorAll(".term-row")].map((row) => row.textContent || "")
  );
}

async function copyView(id) {
  const source = app.log.sources[id];
  if (id === "raw" && terminalOn()) {
    const text = terminalVisibleText();
    if (!text) {
      paneNotice(source, "终端里还没有内容可复制");
      return;
    }
    const ok = await copyText(text);
    paneNotice(source, ok
      ? `已复制终端 ${text.split("\n").length} 行（屏幕上那一份）`
      : "复制失败：浏览器拒绝了剪贴板访问");
    return;
  }
  // 卡片窗：复制的是**当前筛出来的**那几张阶段卡的文字（与行流窗口同一个口径：
  // 可见的才复制，被收起来的不算）。
  if (SOURCE_BY_ID[id].cards) {
    const items = stageVisibleItems();
    if (!items.length) {
      paneNotice(source, "没有可复制的内容（当前筛选下没有阶段卡）");
      return;
    }
    const text = items
      .map((item) => (item.innerText || item.textContent || "").trim())
      .filter(Boolean)
      .join("\n\n");
    const ok = await copyText(text);
    paneNotice(source, ok ? `已复制 ${items.length} 个阶段（当前筛选）` : "复制失败：浏览器拒绝了剪贴板访问");
    return;
  }
  const lines = viewItems(source);
  if (!lines.length) {
    paneNotice(source, "没有可复制的内容（当前条件下没有可见行）");
    return;
  }
  const ok = await copyText(viewText(source));
  paneNotice(source, ok ? `已复制 ${lines.length} 行（当前视图）` : "复制失败：浏览器拒绝了剪贴板访问");
}

/* 全选本窗口：选的是 DOM 里真实存在的可见文本，隐藏/过滤的行本来就选不到。 */
function selectAllInPane(id) {
  const source = app.log.sources[id];
  if (!source || !source.el) return;
  hooks.prepareSelection?.(id);
  const selection = window.getSelection();
  const range = document.createRange();
  range.selectNodeContents(source.el);
  selection.removeAllRanges();
  selection.addRange(range);
  paneNotice(source, SOURCE_BY_ID[id].cards
    ? `已选中本窗口 ${stageVisibleItems().length} 个阶段`
    : `已选中本窗口 ${source.view.visible} 行`);
}

function clearCriteria(id) {
  const source = app.log.sources[id];
  const view = source.view;
  // 卡片窗只有“筛选关键字”这一个条件（级别/模块/排除在它身上不存在）。
  if (SOURCE_BY_ID[id].cards) {
    view.query = "";
    view.hitCursor = 0;
    if (source.searchInput) source.searchInput.value = "";
    applyStageFilter(app.log);
    paneNotice(source, "筛选已清除：所有阶段卡都回来了");
    return;
  }
  view.query = "";
  view.regex = false;
  view.level = "all";
  view.module = "all";
  view.errorsOnly = false;
  view.exclude = "";
  view.excludeRegex = false;
  view.excludeOff = false;
  view.expanded.clear();
  if (source.moduleSelect) source.moduleSelect.value = "all";
  refreshView(app.log, id);
}

/* Alt+点某一行：只展开/收起那一组折叠（组首行号就写在节点的 data-src 上）。 */
function altClickExpand(store, id, event) {
  const source = store.sources[id];
  const view = source.view;
  if (!view.dedupe) return;
  const target = event.target instanceof Element ? event.target.closest(".log-line") : null;
  if (!target) return;
  const index = Number(target.dataset.src);
  if (!Number.isFinite(index)) return;
  if (view.expanded.has(index)) view.expanded.delete(index);
  else view.expanded.add(index);
  refreshView(store, id);
}

function focusPaneSearch(store, id) {
  const source = store.sources[id];
  if (!source || !source.searchInput) return false;
  if (source.view.folded) setFindFolded(store, id, false);   // 藏起来的搜索框没法打字
  source.searchInput.focus();
  source.searchInput.select();
  setLastPane(id);
  return true;
}

/* 收起/展开这一窗的搜索与筛选行。只改显示：**不重建视图**、不动滚动位置、不动选区，
 * 所以日志内容不会因为折叠而跳一下。收起的只是控件，搜索条件照旧生效。 */
function setFindFolded(store, id, folded, { persist = true } = {}) {
  const source = store.sources[id];
  if (!source) return;
  source.view.folded = !!folded;
  if (source.view.folded) source.menuOpen = false;
  if (persist) {
    app.prefs.folded = { ...app.prefs.folded, [id]: source.view.folded };
    // 用户自己按过 ⇒ 从此“默认收起”那条不再插手（同 `layoutTouched` 的形状）。
    app.prefs.foldedSet = true;
    savePrefs();
  }
  updateLogIndicators(store);
}

function closeMenus(store, exceptId) {
  for (const id of SOURCE_IDS) {
    if (id === exceptId) continue;
    store.sources[id].menuOpen = false;
  }
}

/* “当前窗口”：记住最近碰过的那个（Alt+L / Ctrl+F 也用它），并刷新高亮。 */
function setLastPane(id) {
  if (app.lastPane === id) return;
  app.lastPane = id;
  if (app.log) updateLogIndicators(app.log);
}

const LEVEL_CHOICES = [
  ["all", "全部", "不做级别过滤"],
  ["E", "E", "只看 [E]（错误）"],
  ["W", "W", "只看 [W]（警告）"],
  ["I", "I", "只看 [I]（信息）"],
  ["D", "D", "只看 [D]（调试）"],
];

const VIEW_TOGGLES = [
  ["dedupe", "折叠重复", "连续重复的行折叠成一行并标 ×N；只影响显示，按住 Alt 点某行可展开那一组"],
  ["lineNumbers", "行号", "显示源行号（过滤后不重新编号，永远是证据里的行号）"],
  ["timestamps", "时间戳", "每行前面加一列时间（北京时间，毫秒）。证据里没有主机时刻的行不显示时间，"
    + "写成 `+12.345s` 那种样子的是设备自报的 uptime，两者一眼能分开"],
  ["wrap", "自动换行", "长行折行显示；关掉则改为横向滚动"],
];

function menuLabel(text) {
  const label = document.createElement("span");
  label.className = "menu-label";
  label.textContent = text;
  return label;
}

function menuButton(label, hint, ariaLabel) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "tool-ico";
  button.textContent = label;
  button.title = hint;
  button.setAttribute("aria-label", ariaLabel || hint);
  return button;
}

/* 阅读选项面板：低频开关不占常驻位置，但每一项都有名字、提示与选中态。 */
function buildMenu(store, meta) {
  const source = store.sources[meta.id];
  const panel = source.menu;
  /* 面板里那些按钮也要按**当前那一份表**写状态（理由同 `buildWorkspace()` 里那段注释）。 */
  const src = () => store.sources[meta.id];
  if (!panel) return;
  panel.textContent = "";

  /* 【卡片窗】（测试阶段）：行级开关（级别 / 模块 / 行号 / 时间戳 / 折叠重复 / 换行 /
   * 排除 / 只看错误）在这一窗没有意义 —— 它没有“行”。这里只给它真有的那几件：
   * 复制这一窗、全选、清除筛选。摆一排点了没反应的开关比没有这些开关更糟。 */
  if (meta.cards) {
    source.levelButtons = [];
    source.toggles = {};
    const hintRow = document.createElement("div");
    hintRow.className = "menu-row menu-hint";
    hintRow.textContent = "这一窗是阶段卡，没有行：级别、模块、行号、时间戳、折叠重复、换行、排除"
      + "这些行级开关在这里用不上。";
    panel.appendChild(hintRow);
    const actionRow = document.createElement("div");
    actionRow.className = "menu-row";
    for (const [action, label, tip] of [
      ["copy", "复制本窗口", "复制当前筛出来的阶段卡文字（卡片上的按钮字不会进去）"],
      ["selectall", "全选本窗口", "选中这一窗里看得见的文字，然后可以 Ctrl+C"],
      ["clear", "清除筛选", "清空筛选关键字：所有阶段卡都回来"],
    ]) {
      const button = menuButton(label, tip, `${meta.label}：${tip}`);
      button.id = `${action}-${meta.id}`;
      button.addEventListener("click", () => {
        if (action === "copy") void copyView(meta.id);
        else if (action === "selectall") selectAllInPane(meta.id);
        else clearCriteria(meta.id);
      });
      actionRow.appendChild(button);
    }
    panel.appendChild(actionRow);
    return;
  }

  const levelRow = document.createElement("div");
  levelRow.className = "menu-row";
  levelRow.appendChild(menuLabel("级别"));
  source.levelButtons = [];
  for (const [value, label, hint] of LEVEL_CHOICES) {
    const button = menuButton(label, hint, `${meta.label}：${hint}`);
    button.setAttribute("aria-pressed", "false");
    button.addEventListener("click", () => { src().view.level = value; refreshView(store, meta.id); });
    levelRow.appendChild(button);
    source.levelButtons.push([value, button]);
  }
  panel.appendChild(levelRow);

  const moduleRow = document.createElement("div");
  moduleRow.className = "menu-row";
  moduleRow.appendChild(menuLabel("模块"));
  const select = document.createElement("select");
  select.id = `module-${meta.id}`;
  select.setAttribute("aria-label", `${meta.label}：只看某个模块`);
  select.addEventListener("change", () => { src().view.module = select.value; refreshView(store, meta.id); });
  source.moduleSelect = select;
  moduleRow.appendChild(select);
  panel.appendChild(moduleRow);

  /* 文本排除（需求 §7）：只改变这一窗的派生视图。条件放在面板里（低频），
   * 而“隐藏了多少行 + 一键停用”放在搜索行那颗按钮上（高频、随时要看）。 */
  const excludeRow = document.createElement("div");
  excludeRow.className = "menu-row";
  excludeRow.appendChild(menuLabel("排除"));
  const excludeInput = document.createElement("input");
  excludeInput.type = "search";
  excludeInput.id = `excludeInput-${meta.id}`;
  excludeInput.className = "find-input excl-input";
  excludeInput.placeholder = "排除匹配的行…";
  excludeInput.autocomplete = "off";
  excludeInput.spellcheck = false;
  excludeInput.setAttribute("aria-label", `${meta.label}：排除匹配的行（只影响显示）`);
  let excludeTimer = 0;
  const applyExclude = () => {
    const raw = excludeInput.value.trim();
    if (raw === src().view.exclude) return;
    src().view.exclude = raw;
    // 填了新条件就是“要用它”：停用状态只在用户明确点过按钮之后才保留。
    src().view.excludeOff = false;
    refreshView(store, meta.id);
  };
  excludeInput.addEventListener("input", () => {
    clearTimeout(excludeTimer);
    excludeTimer = setTimeout(applyExclude, 120);   // 边打边排，但不是每键重建一次
  });
  excludeInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      clearTimeout(excludeTimer);
      applyExclude();
    } else if (event.key === "Escape") {
      excludeInput.value = "";
      clearTimeout(excludeTimer);
      applyExclude();
    }
  });
  source.excludeInput = excludeInput;
  excludeRow.appendChild(excludeInput);
  const excludeRegex = menuButton(
    ".*",
    "把排除条件当正则表达式（无效正则立刻提示，并且**不生效**）",
    `${meta.label}：排除条件按正则匹配`,
  );
  excludeRegex.id = `excludeRegex-${meta.id}`;
  excludeRegex.addEventListener("click", () => {
    src().view.excludeRegex = !src().view.excludeRegex;
    refreshView(store, meta.id);
  });
  source.excludeRegexBtn = excludeRegex;
  excludeRow.appendChild(excludeRegex);
  const excludeHint = document.createElement("span");
  excludeHint.className = "menu-hint";
  excludeHint.id = `excludeHint-${meta.id}`;
  source.excludeHint = excludeHint;
  excludeRow.appendChild(excludeHint);
  panel.appendChild(excludeRow);

  const toggleRow = document.createElement("div");
  toggleRow.className = "menu-row";
  source.toggles = {};
  for (const [key, label, hint] of VIEW_TOGGLES) {
    const button = menuButton(label, hint, `${meta.label}：${hint}`);
    button.setAttribute("aria-pressed", "false");
    button.addEventListener("click", () => { src().view[key] = !src().view[key]; refreshView(store, meta.id); });
    toggleRow.appendChild(button);
    source.toggles[key] = button;
  }
  panel.appendChild(toggleRow);

  const actionRow = document.createElement("div");
  actionRow.className = "menu-row";
  for (const [action, label, hint, handler] of [
    ["copy", "复制本窗口", "复制当前视图：过滤后的可见行，不含行号/时间戳/×N 等界面标记", () => copyView(meta.id)],
    ["selectall", "全选本窗口", "选中当前窗口里可见的文本，然后可以 Ctrl+C", () => selectAllInPane(meta.id)],
    ["clear", "清除条件", "清空搜索、取消级别/模块/只看错误过滤，并去掉文本排除", () => clearCriteria(meta.id)],
  ]) {
    const button = menuButton(label, hint, `${meta.label}：${hint}`);
    button.id = `${action}-${meta.id}`;
    button.addEventListener("click", handler);
    actionRow.appendChild(button);
  }
  panel.appendChild(actionRow);
}


    return Object.freeze({
      altClickExpand, buildMenu, clearCriteria, closeMenus, copyText, copyView, focusPaneSearch,
      gotoHit, hasSelectionIn, menuButton, menuLabel, moduleOptions, paintCurrentHit, paneNotice,
      refreshModuleOptions, refreshView, selectAllInPane, setFindFolded, setLastPane, toggleExclude,
      terminalVisibleText,
    });
  }

  global.PWFeatureSearchFilter = Object.freeze({ createSearchFilterFeature });
})(globalThis);
