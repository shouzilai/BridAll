/* 阅读偏好与“阅读位”。
 *
 * 字号/字体/命令行高度/按行折叠这些**阅读偏好**存在浏览器本地，改的是 CSS 变量：
 * 既不重建视图，也不碰证据。另一半是「阅读位」——把四窗撑到网格底边、把跟在尾部的窗格
 * 重新贴到底、把夹在中间的行算进预算；它们的几何量法都在这里。
 *
 * ⚠️ `loadPrefs()` **不在这里**：它在 `app` 还没建出来的时候就要跑（`app.prefs` 的形状由它定），
 *    搬进功能域会撞上“装配点晚于使用点”的 TDZ。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createReadingPrefsFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createReadingPrefsFeature(deps) {
    const { dom, state, models, hooks } = deps;
    const $ = dom;
    const app = state;
    const {
      FONT_MAX, FONT_MIN, PREFS_KEY, READING_BOTTOM_GAP, READING_MIN_BODY, SOURCE_BY_ID, SOURCE_IDS,
      paneChromeGap, readingPlan, setPaused,
    } = models;
    const {
      renderPending, resumeSource, setFindFolded, stageJumpToLatest, syncGeometryVariables,
      toggleStagePause, updateLogIndicators, viewportIsLaidOut, writePref,
    } = hooks;

function savePrefs() {
  try {
    if (globalThis.localStorage) {
      writePref(PREFS_KEY, JSON.stringify(app.prefs));
    }
  } catch (error) { /* 存不了就算了，不影响使用 */ }
}

function applyPrefs() {
  const root = document.documentElement;
  root.style.setProperty("--log-font-size", `${app.prefs.fontSize}px`);
  // 行高跟着字号走，否则字号一大行与行就叠在一起。
  root.style.setProperty("--log-line-h", `${Math.round(app.prefs.fontSize * 1.42)}px`);
  root.style.setProperty(
    "--log-font-family",
    app.prefs.fontFamily ? `"${app.prefs.fontFamily}", var(--mono)` : "var(--mono)"
  );
  // 收起一行筛选行能省多少高度由 CSS 说（--pane-fold-step），JS 只负责按收起的窗口数相乘。
  const step = parseFloat(getComputedStyle(root).getPropertyValue("--pane-fold-step"));
  app.foldStep = Number.isFinite(step) && step > 0 ? step : 48;
  const label = $("fontSize");
  if (label) label.textContent = `${app.prefs.fontSize} px`;
  const select = $("fontFamily");
  if (select && select.value !== app.prefs.fontFamily) select.value = app.prefs.fontFamily;
}

function bumpFont(delta) {
  app.prefs.fontSize = Math.min(FONT_MAX, Math.max(FONT_MIN, app.prefs.fontSize + delta));
  applyPrefs();
  savePrefs();
}

/* “补齐并跳到最新”，只作用于这一个窗口：暂停时也照做 —— 视图与模型对齐，
 * 但暂停状态不变，之后到达的行继续累计。 */
function jumpToLatest(id) {
  const store = app.log;
  const source = store.sources[id];
  if (!source) return;
  // 卡片窗的“跳尾”= 补齐暂停期间的阶段并滚到最新一张卡（行机制不碰这一窗）。
  if (SOURCE_BY_ID[id].cards) {
    stageJumpToLatest(store);
    return;
  }
  renderPending(store, id);
  source.followTail = true;
  source.pending = 0;
  if (source.el) source.el.scrollTop = source.el.scrollHeight;
  updateLogIndicators(store);
}

function togglePause(id) {
  const store = app.log;
  const source = store.sources[id];
  if (!source) return;
  if (SOURCE_BY_ID[id].cards) {
    toggleStagePause(store);
    return;
  }
  if (source.paused) {
    resumeSource(store, id);     // 只清这一个窗口的未读
    renderPending(store, id);    // 把冻结期间到达的行按原顺序补齐
    if (source.el && source.followTail) source.el.scrollTop = source.el.scrollHeight;
  } else {
    setPaused(store, id, true);
  }
  updateLogIndicators(store);
}

/* “阅读位”要滚到哪、窗口正文该多高（纯函数，宿主回归直接驱动）。
 *
 * 用户口径（2026-10-12）：
 *   ① **工作台顶部对齐浏览器可视区顶部**（顶部对不齐就如实说：页面已经到底了）；
 *   ② 动态改**当前窗格**的高度，让它的**底边落在可视区底部**；
 *   ③ 屏幕不够高（算出来的正文低于可读下限）时**诚实降级**：只做①，窗格高度不动。
 *
 * 入参全是量出来的数（文档坐标 / px），这里一个 DOM 也不碰：
 *   `wsTop`      工作台顶（文档坐标）
 *   `paneOffset` 当前窗格顶 − 工作台顶（文档坐标）
 *   `paneChrome` 窗口头 + 底栏 + 边框（占屏幕但不属于“正文”的那一截）
 *   `minBody`    正文的可读下限（再压下去就不是“读”了——退回降级模式）
 */

/* 正文的可读下限（与 CSS 那条 `max(240px, …)` 同一个数）与窗格底边留的那一点。 */
const READING_HEIGHT_VAR = "--pane-reading-h";

/* 把上次“阅读位”写下的高度撤掉（回到 CSS 的预算公式）。
 * 什么时候必须撤：视口变了、布局变了（收/展窗格、改分栏）、换屏了 —— 那几种情况下
 * 上一次那个 px 数已经不是“这一屏该有多高”，留着就是错误答案。 */
function clearReadingHeight() {
  document.documentElement.style.removeProperty(READING_HEIGHT_VAR);
}

/* `--pane-reading-h` 的**唯一**写入口（阅读位算出来的 px 只能从这里进去）。
 * ⚠️ 校正循环会写不止一次 ⇒ 必须只有一个 `setProperty` 处，不然“高度只有一个写入口”
 *    这条规矩就静默失效了。 */
function applyReadingHeight(px) {
  document.documentElement.style.setProperty(READING_HEIGHT_VAR, `${Math.round(px)}px`);
}

/* “当前监视窗格”：最近动过的那个（`app.lastPane`）优先，否则第一个看得见的窗口。
 * 收成标签的、这一屏不显示的都不算 —— 它们连正文都没有。 */
function readingPane() {
  const order = [app.lastPane, ...SOURCE_IDS];
  for (const id of order) {
    if (!id || !SOURCE_IDS.includes(id)) continue;
    const pane = $(`pane-${id}`);
    if (!pane || pane.dataset.shown === "0" || pane.dataset.collapsed === "1") continue;
    return pane;
  }
  return null;
}

/* 一个窗口除了正文之外占掉的屏幕高度：窗口头 + 底栏 + 2px 边框。
 * ⚠️ 逐窗量而不是拿全局的 `--pane-head-h`：那个是**最大**值（预算公式用），
 *    而这里要的是“这一个窗格”的实数 —— 差几像素，底边就贴不齐。 */
function paneChromeHeight(pane) {
  const head = pane.querySelector(".pane-head");
  const foot = pane.querySelector(".pane-foot");
  const headH = head ? Math.round(head.getBoundingClientRect().height) : 0;
  const footH = foot ? Math.round(foot.getBoundingClientRect().height) : 0;
  return headH + footH + 2;
}

/* 工作台那一栏与五窗之间**会占掉同一块屏幕**的那几行：设备嗅探的卡片（ / D5：
 * 一轮嗅探看几个口就有几张卡，高度是变的）、全文件搜索栏（含最多五行的结果列表）
 * 与“页面是旧的”提示条。它们不吸顶，但和五窗抢高度：
 * 不把它们算进去，五窗就永远比一屏高一点 —— 用户报的正是“用了搜索整个文件、底下出了
 * 五条结果之后点阅读位，五窗下面还是被切掉”；D5 加卡片时同一个坑又踩了一次
 *（浏览器实测：卡片 141 px ⇒ 五窗底边 866 / 视口 860，掉出去 6 px）。
 * ⚠️ 2026-10-10：阶段卡不再夹在中间了 —— 它成了工作台里的第 5 格（自己就是一个窗口、
 *    自己吸顶、自己在网格里），所以从这张表里**去掉**了 `stageCards`（它已不存在）。
 * 新增这类夹在中间的行要一起登记进来。 */
const PANE_GAP_NODES = ["sniffCards", "fullSearch", "staleBanner"];

/* 这份清单的取值口：吸顶高度（布局形态域）也要按它减。 */
function paneGapNodes() {
  return PANE_GAP_NODES;
}

/* 夹在中间那几行一共多高（纯函数：给一组 `{hidden, height}`）。 */

function paneGapParts() {
  return PANE_GAP_NODES.map((id) => {
    const el = $(id);
    if (!el) return null;
    const style = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    const height = box.height + (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0);
    return {
      hidden: Boolean(el.hidden) || style.display === "none"
        || style.visibility === "hidden" || height < 1,
      height,
    };
  });
}

/* 把量出来的高度写进 CSS 变量（`--pane-chrome-gap`）：四个窗口的正文上限（`--pane-visible-h`）
 * 会跟着降 —— 于是“搜索栏 + 结果列表 + 四窗”仍然装得进一屏（这就是阅读位要的那件事）。
 * ⚠️ 不能只写进 JS：上限是 CSS 算的，两个地方各算一份就会出现两套真相。 */
function syncPaneViewportBudget() {
  const root = document.documentElement;
  if (!viewportIsLaidOut()) return 0;      // 同一个道理：视口没成形时量到的“中间那几行”也不算数
  // 取文档位置，不随页面滚动改动日志高度。并排时量第一台设备的窗格起点。
  if (app.mode === "live") {
    const grid = $("logGrid").hidden ? $("deviceStages").querySelector(".log-grid") : $("logGrid");
    if (grid && grid.getClientRects().length) {
      const top = Math.ceil(grid.getBoundingClientRect().top + window.scrollY);
      const workspace = $("logWorkspace");
      if (workspace.style.getPropertyValue("--live-grid-top") !== `${top}px`) {
        workspace.style.setProperty("--live-grid-top", `${top}px`);
      }
    }
  }
  const gap = paneChromeGap(paneGapParts());
  const current = parseFloat(root.style.getPropertyValue("--pane-chrome-gap"));
  if (!Number.isFinite(current) || Math.abs(current - gap) >= 1) {
    root.style.setProperty("--pane-chrome-gap", `${gap}px`);
  }
  return gap;
}

/* 解码窗底栏（常驻说明 + 命令输入行）占掉的高度，写进这一窗的 `--pane-foot-h`：
 * 正文的上下限都从 `--pane-body-*` 里减掉这个数（CSS），不减的话整个网格行会被撑高。
 * ⚠️ 它**一变就要重量**，而且只能有这一个写入口：说明行是按状态出现的
 *   （“解码窗口现在没有内容：…”那一条，实测 43 px），量一次就不管了的话，
 *   正文会把这几十像素当成自己的额度 —— 四窗底边就掉到屏幕外面
 *   （2026-10-06 实测：底栏 182 px、变量还写着 139 px，四窗底边 891 / 视口 860）。
 * 所以 `applyDock()`（命令行高度/折叠变了）与看着底栏的 ResizeObserver 都走这一个函数。 */
function syncPaneFootHeight() {
  syncFoot("pane-raw", "paneFootRaw");
  return syncFoot("pane-decoded", "paneFootDecoded");
}

function syncFoot(paneId, footId) {
  const pane = $(paneId);
  const foot = $(footId);
  if (!pane || !foot) return 0;
  const height = Math.round(foot.offsetHeight);
  const current = parseFloat(pane.style.getPropertyValue("--pane-foot-h"));
  if (!Number.isFinite(current) || Math.abs(current - height) >= 1) {
    pane.style.setProperty("--pane-foot-h", `${height}px`);
  }
  return height;
}

/* 对齐之后把顶部再确认一次的余量（px）：窗格高度写下去、页面高度跟着变，顶部可能被推走。 */
const READING_TOP_TOLERANCE = 2;

/* 这块工作区现在排成几行？（1 = 一行；≤1044 px 的 2×2+1 与 ≤640 px 的单列都 > 1） */
function paneRowCount() {
  const grid = $("logGrid");
  if (!grid) return 1;
  const tops = new Set();
  for (const pane of grid.querySelectorAll(".log-pane")) {
    if (getComputedStyle(pane).display === "none") continue;
    tops.add(Math.round(pane.getBoundingClientRect().top));
  }
  return Math.max(1, tops.size);
}

/* 布局一改（阅读位写了高度 / 分栏换了 / 视口变了），**本来就在尾部**的窗口要重新贴回尾部。
 * ⚠️ 用户实测（2026-10-17）：五窗 + 阅读位之后，每个窗格最底下那一行被切掉 9 px ——
 *    原因不是高度算错，而是高度一变 `scrollTop` 不会自己跟着贴底（实测 maxScroll 567、
 *    scrollTop 只到 558）：“最新几行在底”变成了“最后一行只剩半行”。
 * ⚠️ 只动 `followTail` 的窗格：用户自己往上滚着看的，不许被拽回底（那是他在读的东西）。 */
function settlePaneTails(store = app.log) {
  const log = store || app.log;
  if (!log) return 0;
  let pinned = 0;
  for (const id of SOURCE_IDS) {
    const source = log.sources[id];
    const el = source && source.el;
    if (!el || !source.followTail) continue;
    if (el.scrollHeight - el.clientHeight <= 0) continue;
    const max = el.scrollHeight - el.clientHeight;
    el.scrollTop = max;
    /* ⚠️ 贴到底还不够：最后一行可能**比剩下的空间还高**（窄窗格里一句日志折成好几行），
     * 那样它就只能露出半行。往回退到“整行可见”为止 —— 底部留几像素，胜过切掉半行。 */
    const kids = el.children;
    if (kids.length) {
      const inner = el.getBoundingClientRect().bottom
        - parseFloat(getComputedStyle(el).paddingBottom || "0");
      const over = Math.round(kids[kids.length - 1].getBoundingClientRect().bottom - inner);
      if (over > 0) el.scrollTop = Math.max(0, el.scrollTop - over);
    }
    pinned += 1;
  }
  return pinned;
}

function alignReadingPosition() {
  const ws = $("logWorkspace");
  const grid = $("logGrid");
  if (!ws || !grid) return;
  // 并排时主网格隐藏。只量当前页可见的设备，不能读到另一模式的旧工作区。
  const stages = Array.from(document.querySelectorAll(".device-stage"))
    .filter((stage) => stage.querySelector(".log-grid")?.getClientRects().length);
  const visible = stages.find((stage) => stage.dataset.focused === "1") || stages[0] || null;
  const containerGrid = visible ? visible.querySelector(".log-grid") : null;
  if (containerGrid && containerGrid.getBoundingClientRect().height > 0) {
    clearReadingHeight();
    const host = $("deviceStages");
    if (app.mode === "live" && host.contains(visible)) {
      // 常规布局已把底边放进首屏。阅读时把连接区占用的空间也还给日志。
      // 用第一排测公共开销，聚焦设备可以在后续任意一排。
      const first = stages[0].querySelector(".log-grid");
      const offset = Math.round(first.getBoundingClientRect().top - ws.getBoundingClientRect().top);
      host.style.setProperty("--stage-reading-offset", `${offset + READING_BOTTOM_GAP}px`);
    }
    const bottom = Math.round(containerGrid.getBoundingClientRect().bottom + window.scrollY);
    const target = Math.max(0, bottom - (window.innerHeight - READING_BOTTOM_GAP));
    window.scrollTo(0, Math.min(target, Math.max(0, document.documentElement.scrollHeight
      - window.innerHeight)));
    alignHint("已对齐当前设备的日志区");
    return;
  }
  // 从零算：上一次的调整会改变页面高度，不清掉量到的就是上一版的产物。
  clearReadingHeight();
  // 先重算“工作台栏与四窗之间那几行占掉多少”——用户点这个按钮时，全文件搜索栏/结果列表
  // 可能刚变过（刚出结果、刚收起）。它决定四窗能有多高：不先算，量到的还是旧高度。
  syncGeometryVariables();
  const scroller = document.documentElement;
  const pageHeight = () => Math.max(scroller.scrollHeight, document.body ? document.body.scrollHeight : 0);
  const pane = readingPane();
  const wsTop = Math.round(ws.getBoundingClientRect().top + window.scrollY);
  const paneTop = pane ? Math.round(pane.getBoundingClientRect().top + window.scrollY) : wsTop;
  // 排成几行很要紧：多行时"把一个窗格拉到一屏高"会把整块工作区变成 2～3 屏（见 readingPlan）。
  const rows = paneRowCount();
  const plan = readingPlan({
    wsTop,
    paneOffset: paneTop - wsTop,
    paneChrome: pane ? paneChromeHeight(pane) : 0,
    innerHeight: window.innerHeight,
    maxScroll: Math.max(0, pageHeight() - window.innerHeight),
    rows,
  });
  /* ⚠️ 这里的滚动**不用 smooth**：紧接着要拿"网格底边此刻在视口哪里"去校正正文高度，
   * 平滑滚动会让校正量到动画途中的位置（写下去的高度就跟着错）。这个按钮要的是"到位"。 */
  if (Math.abs(window.scrollY - plan.target) >= 1) window.scrollTo(0, plan.target);
  // ③ 屏幕不够高 / 排成了多行：**不做高度调整**（正文压到 240 px 以下就不是“读”了），
  //    只对齐顶部，并把这件事写在提示里 —— 降级可以，悄悄降级不行。
  if (!plan.fit) {
    app.readingEngaged = false;     // 降级了：别在下次布局变动时自作主张再伸一次
    alignHint(plan.rows > 1
      ? `窗口排成 ${plan.rows} 行，一屏装不下：只把工作台顶部对到浏览器顶部（正文高度不动，往下滚看其余各行）`
      : "屏幕不够高：只把工作台顶部对到浏览器顶部（窗口高度保持原样，正文往下滚看）");
    return plan;
  }
  // ② 动态高度：写进唯一入口 `--pane-reading-h`（CSS 的 `--pane-body-max` 读它）。
  applyReadingHeight(plan.body);
  /* ⚠️ 写一次不一定正好落在视口底边：行高由**这一行里最高的那个窗格**决定（各窗的窗口头 /
   * 底栏不一样），网格还自带下内边距。量网格底边与目标的差，按差值修正（最多三次）。
   * 用户实测（2026-10-17）：5 栏时底边掉出视口 17 px，提示却写着"已对齐"。 */
  for (let pass = 0; pass < 3; pass += 1) {
    const over = Math.round(grid.getBoundingClientRect().bottom)
      - (window.innerHeight - READING_BOTTOM_GAP);
    if (Math.abs(over) <= 2) break;
    const next = Math.round(plan.body - over);
    if (next < READING_MIN_BODY) { plan.fit = false; break; }
    plan.body = next;
    applyReadingHeight(plan.body);
    const pinned = Math.min(plan.target, Math.max(0, pageHeight() - window.innerHeight));
    if (Math.abs(window.scrollY - pinned) >= 1) window.scrollTo(0, pinned);
  }
  // 高度一变，页面高度也跟着变：把顶部对齐**再压一次**，并如实说有没有压住。
  const settled = Math.min(plan.target, Math.max(0, pageHeight() - window.innerHeight));
  if (Math.abs(window.scrollY - settled) >= 1) window.scrollTo(0, settled);
  if (!plan.fit) {
    clearReadingHeight();     // 框到可读下限以下：老老实实退回"只对齐顶部"
    alignHint("屏幕不够高：只把工作台顶部对到浏览器顶部（窗口高度保持原样，正文往下滚看）");
    return plan;
  }
  /* ③ 布局变了就要把“跟着尾巴”的窗口重新贴回尾部：高度一变 `scrollTop` 不会自己跟上，
   * 差几像素就表现成**最底下那一行被切掉一半**（实测 9 px）。
   * ⚠️ 贴一次不够：改宽度/换分栏之后，换行与滚动条要到下一帧才定下来，所以下一帧**再贴一次**。
   * 只动 `followTail` 的窗格，用户自己往上滚的不许被拽回去。 */
  settlePaneTails();
  requestAnimationFrame(() => settlePaneTails());
  app.readingEngaged = true;      // 这一次真的对上了：以后布局一变就自动再对一次
  const kept = Math.abs(window.scrollY - plan.target) <= READING_TOP_TOLERANCE;
  const gap = Math.round(grid.getBoundingClientRect().bottom) - (window.innerHeight - READING_BOTTOM_GAP);
  alignHint(!kept
    ? "窗格高度已按可视区调好；页面已经到底，工作台顶部只差一点没贴上（再往下没有内容了）"
    : Math.abs(gap) <= 2
      ? `已对齐阅读位：工作台顶部在浏览器顶部，窗格底边在浏览器底部（正文 ${plan.body} px）`
      : `已对齐阅读位：工作台顶部在浏览器顶部（正文 ${plan.body} px；底边差 ${gap} px，来自网格自己的内边距）`);
  return plan;
}

/* 布局变了（收/展窗格、全屏、换屏）之后：如果上一次「阅读位」是**生效的**，就按新布局再对一次。
 * ⚠️ 用户实测（2026-10-17）：点了阅读位四个窗口都对上了；接着把某个窗口收成标签，工作区立刻矮回去 ——
 *    旧高度按新布局作废是对的，但**那之后就没人再对**，看上去就是“一折叠，阅读位就失效”。
 * 用 rAF 推开一帧：调用方（`applyLayout`）正在改 DOM，现在量到的是改到一半的布局。 */
function reapplyReadingPosition() {
  if (!app.readingEngaged) return false;
  requestAnimationFrame(() => {
    if (app.readingEngaged) alignReadingPosition();
  });
  return true;
}

/* 工作区那一栏里的临时提示：只改按钮的 title（不动布局，不会把四份日志顶下去）。 */
function alignHint(text) {
  const button = $("alignWorkspace");
  if (!button) return;
  button.title = text;
  if (app.alignHintTimer) clearTimeout(app.alignHintTimer);
  app.alignHintTimer = setTimeout(() => {
    button.title = "最佳阅读位置：把工作区底部对齐浏览器底部";
  }, 6000);
}

/* 四个窗口的搜索/筛选行一起收起或展开（逐个窗口的那个开关在文件名旁边）。 */
function setAllFindsFolded(store, folded) {
  for (const id of SOURCE_IDS) setFindFolded(store, id, folded, { persist: false });
  app.prefs.folded = Object.fromEntries(SOURCE_IDS.map((id) => [id, Boolean(folded)]));
  // 一起收起/展开是用户按的（`#foldAll`）⇒ 记下“他表过态了”，别再按默认值拨回来。
  app.prefs.foldedSet = true;
  savePrefs();
  updateLogIndicators(store);
}


    return Object.freeze({
      applyPrefs, alignReadingPosition, bumpFont, clearReadingHeight, jumpToLatest, paneGapNodes,
      reapplyReadingPosition, savePrefs, setAllFindsFolded, syncPaneFootHeight,
      syncPaneViewportBudget, togglePause,
    });
  }

  global.PWFeatureReadingPrefs = Object.freeze({ createReadingPrefsFeature });
})(globalThis);
