/* 布局形态：grid / focus / split 三种形态与五窗的宽度、折叠、吸顶。
 *
 * 三种形态共用**同一个 source model**（只换 CSS 与显示/隐藏）：
 *   grid  五个窗口（默认，宽屏一行 / 2×2 + 1 / 单列；每窗宽度可拖、可折叠成标签）
 *   focus 单窗全屏（临时阅读形态，刷新后回到 grid）
 *   split 只展开选中的 1～4 个窗口，其余收成标签（临时阅读形态）
 * 隐藏某个窗口会丢掉它的滚动位置，所以切换前先记下来、回来时放回原处；
 * 折叠成标签只是把它变窄（内容仍在模型里），所以不会丢任何东西。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createLayoutFormsFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  /* 需求 §4：每设备三子窗的默认是 阶段折叠 / 原始展开 / 解码折叠（用户动过就不插手）。 */
  const DEFAULT_COLLAPSED = ["stage", "decoded"];

  function createLayoutFormsFeature(deps) {
    const { dom, state, models, hooks } = deps;
    const $ = dom;
    const app = state;
    const {
      RAIL_CLICK_MS, SOURCE_IDS, SOURCE_LABEL, SPLIT_MIN_N, SPLIT_STEP, dragPaneWidths,
      equalWidths, equalizedWidths, isRowLayout, layoutIsSane, layoutTouched,
      nextExpandedForRail, nextFocus, normalizeCollapsed, normalizeSplit, normalizeWidths,
      paneDragPlan, paneView, sanitizeHeadHeight, setFollowState,
    } = models;
    const {
      clearReadingHeight, edgeWheelTarget, reapplyReadingPosition, savePrefs, stageBag, storeFor,
      syncPaneFootHeight, syncPaneViewportBudget, updateLogIndicators,
    } = hooks;
    /* 「布局改了，把结果落进 DOM」这一步：页面工作区走完整的 `applyLayout`（几何变量、阅读位、
       吸顶…），额外工作区只需要重排**这一份**的行内布局 ⇒ 用 hook 注入。
       ⚠️ 用 hook 而不是另写一份折叠/展开：规则只有一套，两份实现迟早走作。 */
    const commitLayout = (store) => (typeof hooks.commitLayout === "function"
      ? hooks.commitLayout(store)
      : applyLayout(store));
    /* 夹在中间那几行的 DOM 清单住在“滚轮边界与选区”那一段（**后面**才声明的 const）
     * ⇒ 组合根把它包成取值函数递进来，这里现取现用。 */
    const paneGapNodes = models.paneGapNodes;

/* ---------------------------------------------------------------- 布局形态 */
/* 工作区有三种形态，共用**同一个 source model**（只是换 CSS 与显示/隐藏）：
 *   grid  五个窗口（默认，宽屏一行 / 2×2 + 1 / 单列；每窗宽度可拖、可折叠成标签）
 *   focus 单窗全屏（临时阅读形态，刷新后回到 grid）
 *   split 只展开选中的 1～4 个窗口，其余收成标签（临时阅读形态）
 * 隐藏某个窗口会丢掉它的滚动位置，所以切换前先记下来、回来时放回原处；
 * 折叠成标签只是把它变窄（内容仍在模型里），所以不会丢任何东西。 */

/* 分栏状态规范化：栏数 1～4、来源去重并补齐（脏数据也不能把工作区弄空）。 */

/* 窗口宽度权重：正数，脏数据当 1（等宽）。 */


/* 拖动分隔条的第一步：先看指针到底动没动。
 * ⚠️ 分两件事很重要：
 *   1) **单击不许移动窗口** —— 指针位置本身就在条上（≈ 左窗口右边缘），没有阈值的话
 *      单击一下就会把分栏挪半个条的宽度；
 *   2) 不动就不算拖动 → 双击的第一下不会先挪一下（不然第二下可能已经落到别的元素上）；
 *      双击才能靠得住地触发。
 * 纯函数：宿主回归直接喂几个位移。 */

/* 把指定窗口的宽度权重恢复成 1（= 均分剩余横向空间），其余窗口一点不动。
 * 双击分隔条用这个：**只均分当前展开的窗口**，收起来的标签不参与。 */

/* 折叠状态：布尔映射（脏数据当未折叠）。 */

/* 一行布局：每个窗口是“展开”还是“收成标签”。纯函数，宿主回归直接测。
 * rowMode = 宽到自己能排下四列（窄屏回到 2×2 / 单列，那时折叠与拖宽都不生效）。 */

/* 点一个标签（把它展开）：
 * - grid：直接展开（其他窗口不动）；
 * - split：还有空位就补上；否则替换“来源顺序上最近”的那一栏（栏数不变）。 */

/* 拖某一根分隔条：在**相邻两个窗口**之间重新分配宽度（别的窗口一点不动）。
 * 某一侧窄过 --pane-min-w（PANE_MIN_W）时不再挤它，而是判定“收成标签”。
 * 纯函数：宿主回归直接喂指针位置。 */

/* 这个窗口里当前的选区（不在窗口里/没有选区就返回 null）。 */
function rangeIn(host) {
  const selection = window.getSelection();
  if (!host || !selection || !selection.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!host.contains(range.startContainer) || !host.contains(range.endContainer)) return null;
  return range.cloneRange();
}

/* 把记住的选区放回去 —— 只在用户当前没有别的选区时（不然会抢走人家刚选的）。 */
function restoreRange(source) {
  const range = source.viewRange;
  source.viewRange = undefined;
  if (!range || !range.startContainer || !range.startContainer.isConnected) return;
  const selection = window.getSelection();
  if (!selection || (selection.rangeCount && !selection.isCollapsed)) return;
  try {
    selection.removeAllRanges();
    selection.addRange(range);
  } catch (error) {
    // 节点可能已经被缓冲裁剪掉了：那就当没记过，不要报错也不要乱选。
  }
}

/* 工作台那一栏是吸顶的，窗口头要排到它下面 —— 高度写进 CSS 变量（--ws-head-h）。
 * 它会随窗口宽度换行而变化，所以量一次不够：有 ResizeObserver 就一直跟着。 */
const WS_HEAD_MIN_SCROLL = 240;

/* 吸顶控件高度的**限幅**：工作台那栏不可能占掉大半屏。
 * ⚠️ 实测撞到过一次 **460px**（视口还没成形时量到的），而它一旦写进 CSS 变量就**不会自己变回来**：
 *    窗口头于是吸在屏幕中间、`阅读位` 把正文顶到 561px（上面空一大片）——
 *    用户报的“阅读位异常”就是这一路。所以两层保护：① 量出来的值先夹住；② 滚动时也重量一次
 *    （这个值的唯一用途就是滚动时的吸顶），错的值自己会好。 */

/* 视口还没成形时（典型：在**后台标签页**里打开页面，`innerWidth`/`innerHeight` 是 0）
 * 量出来的几何值全是垃圾：那时窗口头会被折成 400 多 px（真值 101）。
 * ⚠️ 这种值一旦写进 CSS 变量就没人再重算 —— 用户看到的是一排矮得只剩 240 px 的窗口。
 * 所以：布局不像话时**不写**，等它成形（尺寸变化/滚动）再重量。 */

/* 方便调用处：读的是当下的视口。 */
function viewportIsLaidOut() {
  return layoutIsSane(window.innerWidth, window.innerHeight);
}

/* 视口还没成形时，三个几何变量的量测全都作不得数（见 `layoutIsSane`）—— 但也不能就这么算了：
 * 安排几次重试，等布局真的成形再量（真的成了就停）。
 * ⚠️ 不能在 `app` 字面量里加字段（同名键会静默胜出），所以用模块级变量。 */
const GEOMETRY_RETRY_MS = 150;
const GEOMETRY_RETRY_MAX = 40;          // 约 6 秒：标签页一被显示出来，布局就成形了
let geometryRetryTimer = 0;
let geometryRetryTries = 0;

function scheduleGeometryRetry() {
  if (geometryRetryTimer) return;
  geometryRetryTries += 1;
  if (geometryRetryTries > GEOMETRY_RETRY_MAX) return;   // 放弃：CSS 里的兜底值还在，不会更糟
  geometryRetryTimer = setTimeout(() => {
    geometryRetryTimer = 0;
    if (syncGeometryVariables()) geometryRetryTries = 0;
  }, GEOMETRY_RETRY_MS);
}

/* 四个“吸顶 / 占掉视口高度”的量测只有这一个驱动处：
 * 工作台那一栏的高度（--ws-head-h）、窗口头的高度（--pane-head-h）、
 * 夹在它们与四窗之间那几行的高度（--pane-chrome-gap）、解码窗底栏的高度（--pane-foot-h）——
 * 它们共同决定正文能有多高。 */
function syncGeometryVariables() {
  if (!viewportIsLaidOut()) {
    scheduleGeometryRetry();
    return false;
  }
  syncWorkspaceHeadHeight();
  syncPaneHeadHeight();
  syncPaneViewportBudget();
  syncPaneFootHeight();
  return true;
}

function syncWorkspaceHeadHeight() {
  const head = document.querySelector("#logWorkspace .ws-head");
  if (!head || !viewportIsLaidOut()) return 0;
  const height = sanitizeHeadHeight(head.getBoundingClientRect().height, window.innerHeight);
  const root = document.documentElement;
  const current = parseFloat(root.style.getPropertyValue("--ws-head-h"));
  if (!Number.isFinite(current) || Math.abs(current - height) >= 1) {
    root.style.setProperty("--ws-head-h", `${height}px`);
  }
  return height;
}

/* 窗口头的高度也要量（--pane-head-h）：它是“吸顶控件之下看得见多少正文”的一部分。
 * CSS 里写的 100px 是保守估计（宁可少显示一行，也不能让正文被吸顶的窗口头盖住），
 * 实测值通常更矮 —— 用实测值能把多出来的高度还给日志区。
 * 只量**没被收成标签**的窗口：标签是竖排的，高度和横向窗口头不是一回事。 */
function syncPaneHeadHeight() {
  const root = document.documentElement;
  if (!viewportIsLaidOut()) return 0;      // 视口还没成形：这个数会是 400 多 px 的垃圾（见 layoutIsSane）
  let height = 0;
  for (const id of SOURCE_IDS) {
    const pane = $(`pane-${id}`);
    if (!pane || pane.dataset.shown === "0" || pane.dataset.collapsed === "1") continue;
    const head = pane.querySelector(".pane-head");
    if (!head) continue;
    const h = Math.round(head.getBoundingClientRect().height);
    if (h > height) height = h;
  }
  if (!height) return 0;     // 四个都收成标签了：保持原值，别瞎猜
  const current = parseFloat(root.style.getPropertyValue("--pane-head-h"));
  if (!Number.isFinite(current) || Math.abs(current - height) >= 1) {
    root.style.setProperty("--pane-head-h", `${height}px`);
  }
  return height;
}

/* “回到页面顶部”：滚过一屏才出现（浮在右下角，不挡日志）。 */
function updateToTop() {
  const button = $("toTop");
  if (!button) return;
  button.hidden = window.scrollY <= WS_HEAD_MIN_SCROLL;
}

function scrollToPageTop() {
  window.scrollTo({ top: 0, behavior: "smooth" });
  // 与“阅读位”同样的保险：有些环境会忽略 smooth，那就直接定位。
  setTimeout(() => {
    if (window.scrollY > 1) window.scrollTo(0, 0);
  }, 180);
}

function wireFloatingControls(store) {
  const button = $("toTop");
  if (button) button.addEventListener("click", () => scrollToPageTop());
  let scheduled = false;
  window.addEventListener("scroll", () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      // 吸顶高度的唯一用途就是滚动时的吸顶：滚动时重量一次，陈旧/离谱的值自己会好
      // （PW-UX-002：460px 那次就是它一直没人重算）。
      // ⚠️ 窗口头与“中间那几行”也一起重量：它们在**视口成形前**量到的是垃圾值
      //    （后台标签页打开 ⇒ innerWidth=0 ⇒ 窗口头 428px），而它们决定正文能有多高。
      syncGeometryVariables();
      updateToTop();
    });
  }, { passive: true });
  window.addEventListener("resize", () => {
    // 宽度变了，搜索栏那一行可能换行 ⇒ “夹在中间那几行”的高度也得重量（它决定四窗多高）。
    // 阅读位写下的那个高度是**当时那一屏**的量测结果 ⇒ 视口一变就作废（回到预算公式）。
    clearReadingHeight();
    syncGeometryVariables();
  });
  if (typeof ResizeObserver === "function") {
    const observer = new ResizeObserver(() => {
      // 搜索栏/结果列表（与“页面是旧的”提示条）自己变高变矮也在这里跟上：
      // 它们的高度直接决定四窗的正文上限（见 `--pane-chrome-gap`）。
      // ⚠️ 解码窗底栏（常驻说明 + 命令输入行）也归这里管：它一变高，正文就得把那几十像素
      //    还回来，否则整个网格行被撑高、四窗底边掉到屏幕外面（`--pane-foot-h` 的保鲜处）。
      syncGeometryVariables();
      syncPaneFootHeight();
    });
    const head = document.querySelector("#logWorkspace .ws-head");
    if (head) observer.observe(head);
    for (const id of ["workbar", "deviceStages", "logGrid"]) {
      const node = $(id);
      if (node) observer.observe(node);
    }
    // 窗口头也会因为字号、折叠、标题换行而变高变矮：同样是量一次不够。
    for (const id of SOURCE_IDS) {
      const paneHead = document.querySelector(`#pane-${id} .pane-head`);
      if (paneHead) observer.observe(paneHead);
    }
    // “夹在工作台栏与四窗之间”的那几行同理：搜索栏会换行、结果列表会忽长忽短，
    // 它们直接决定四窗的正文上限（`--pane-chrome-gap`）。
    for (const id of paneGapNodes()) {
      const gapNode = $(id);
      if (gapNode) observer.observe(gapNode);
    }
    // 解码窗的底栏（常驻说明 + 命令输入行）同属这一类：说明行是按状态出现的、命令行还能被拖高，
    // 量一次就不管 ⇒ 正文多吃几十像素 ⇒ 四窗底边掉到屏幕外面（`--pane-foot-h` 的唯一保鲜处）。
    for (const id of ["paneFootRaw", "paneFootDecoded"]) {
      const foot = $(id);
      if (foot) observer.observe(foot);
    }
  }
  syncGeometryVariables();
  // 全文搜索的结果列表与历史运行那一窗，用**同一套**滚轮边界处理（PW-UX-001 第 1/3 条）。
  edgeWheelTarget($("fullSearchResults"));
  edgeWheelTarget($("runsScroll"));
  updateToTop();
}

function applyLayout(store) {
  const grid = $("logGrid");
  if (!grid) return;
  const layout = app.layout;
  const view = paneView(layout, isRowLayout());
  // 收/展窗格、全屏都改变“当前窗格是谁、它顶边在哪” ⇒ 阅读位那次的高度作废。
  // ⚠️ 但**阅读位还开着**时不要在这里清：`alignReadingPosition()` 本来就会先清再重算，
  //    而它是在下一帧跑的 —— 中间这一帧把高度清掉，屏幕上就是“先缩回去、再伸回来”的抽动
  //    （实测：轮询每轮都会走一次 applyLayout，那一帧能看见底边从 716 掉到 700）。
  if (!(app && app.readingEngaged)) clearReadingHeight();

  /* ⚠️ 顺序很重要：**先把所有滚动位置读出来**，再改布局。
   * 改 `data-mode` / `data-shown` 会让浏览器重排，隐藏的窗口 scrollTop 会被归零
   * （先改后读就会把“读到一半的位置”记成 0 或某个被锚定过的值 —— 踩过：4000 → 1568）。 */
  const willHide = [];
  const willShow = [];
  for (const id of SOURCE_IDS) {
    const source = store.sources[id];
    if (!source.pane) continue;
    const shown = view.shown[id];
    const wasShown = source.pane.dataset.shown !== "0";
    if (!shown && source.el && wasShown) willHide.push(id);
    if (shown && !wasShown) willShow.push(id);
  }
  for (const id of willHide) {
    const source = store.sources[id];
    source.viewScroll = source.el.scrollTop;      // 读，不写
    source.viewFollowTail = source.followTail;
    source.viewRange = rangeIn(source.el);        // 隐藏也会清掉选区：一并记住
  }
  grid.dataset.mode = layout.mode;
  applyRowLayout(store);                          // 显示/折叠/宽度/分隔条都跟着状态走
  for (const id of willShow) {
    const source = store.sources[id];
    if (typeof source.viewScroll === "number") source.el.scrollTop = source.viewScroll;
    source.viewScroll = undefined;
    setFollowState(store, id,
      source.el.scrollTop + source.el.clientHeight >= source.el.scrollHeight - 8);
    restoreRange(source);
  }
  /* ⚠️ 用户实测（2026-10-17）：点了阅读位、窗口都对上了；接着把一个窗口收成标签，
   * 工作区立刻矮回去（旧高度按新布局作废是对的），但**那之后就没人再对了** ——
   * 看上去就是“一折叠，阅读位就失效”。所以布局一变就按新布局重新对一次。 */
  reapplyReadingPosition();
}

function setFocus(store, id) {
  app.layout.focus = nextFocus(app.layout.focus, id);
  app.layout.mode = app.layout.focus ? "focus" : "grid";
  applyLayout(store);
  updateLogIndicators(store);
}

/* 分栏（Slice C）：模式与栏数记在 app.layout.split；宽度/折叠是**阅读偏好**，落盘。 */
function setSplit(store, patch) {
  markLayoutTouched();                   // 改分栏 = 用户在调整套布局
  Object.assign(app.layout.split, patch || {});
  app.layout.split = normalizeSplit(app.layout.split);
  app.layout.mode = app.layout.split.on ? "split" : "grid";
  applyLayout(store);
  updateLogIndicators(store);
}

/* 一行的排布：展开的窗口按 flex-grow 分宽度（顺序 = 来源顺序），
 * 收成标签的排到右端（order=100+i）并固定 --rail-w；分隔条只夹在两个展开窗口之间。
 * 窄屏（≤1044 px）回到 2×2 / 单列，这时把 order / flex-grow 清掉，交给 CSS。 */
function applyRowLayout(store) {
  const grid = $("logGrid");
  if (!grid) return;
  const rowMode = isRowLayout();
  const widths = normalizeWidths(app.layout.widths);
  app.layout.widths = widths;
  app.layout.collapsed = normalizeCollapsed(app.layout.collapsed);
  /* 需求 §4（MULTIOBS-001，2026-11-15 冻结）：三子窗的**默认**是 阶段折叠 / 原始展开 / 解码折叠。
   * ⚠️ 放在这里（真正写 DOM 的那一处）而不是各屏的“默认值钩子”里：那些钩子只在某一条渲染
   *    路径上跑（实测：窗口切过模式/窄屏布局里就不落地），而这里**任何**一次布局都会经过。
   * ⚠️ 只对**用户没亲手动过**的那一窗生效（`layoutTouched`）；动过就完全交给偏好。
   * ⚠️ 必须在 `paneView()` 之前改：它拿着这一份折叠表算布局（晚一步就是“改了没生效”）。 */
  for (const id of DEFAULT_COLLAPSED) {
    if (!layoutTouched.has(id)) app.layout.collapsed[id] = true;
  }
  const view = paneView(app.layout, rowMode);  /* 轴：主工作区是一行（折叠窗排到最右），设备容器里三窗**从上到下** ⇒
     竖向时按**自然顺序**摆（阶段→原始→解码），不把折叠的标题带排到最后。 */
  const columnAxis = getComputedStyle(grid).flexDirection === "column";
  const orderOf = (sourceId) => 2 * Math.max(0, SOURCE_IDS.indexOf(sourceId));  for (const id of SOURCE_IDS) {
    const source = store.sources[id];
    if (!source || !source.pane) continue;
    const pane = source.pane;
    const shown = view.shown[id];
    const rail = shown && view.collapsed[id];
    pane.dataset.shown = shown ? "1" : "0";
    pane.dataset.collapsed = rail ? "1" : "0";
    if (rowMode && shown) {
      if (columnAxis) {
        /* 竖向：所有窗（含折叠成标题带的）都按自然顺序，展开的按权重分高度。 */
        pane.style.order = String(orderOf(id));
        pane.style.flexGrow = rail ? "0" : String(widths[id]);
      } else if (rail) {
        pane.style.order = String(100 + SOURCE_IDS.indexOf(id));
        pane.style.flexGrow = "0";
      } else {
        pane.style.order = String(2 * Math.max(0, view.expanded.indexOf(id)));
        pane.style.flexGrow = String(widths[id]);
      }
    } else {
      pane.style.order = "";
      pane.style.flexGrow = "";
    }
  }
  /* ⚠️ 分隔条按**这一份工作区的根**查，不按 `document` 查：页面工作区里 grid 就是 `#logGrid`，
     查出来的与 `document` 逐项相同；额外工作区里就只拿自己那 4 根，不碰别人的。 */
  const bars = Array.from(grid.querySelectorAll(".split-bar"));
  for (const bar of bars) {
    const index = Number(bar.dataset.pair) || 0;
    const usable = rowMode && app.layout.mode !== "focus" && view.expanded.length > index + 1;
    bar.hidden = !usable;
    /* 竖向：分隔条插在**右边那一窗之前**（自然顺序里紧靠它）；否则按行内序号。 */
    bar.style.order = columnAxis
      ? String(Math.max(1, orderOf(view.expanded[index + 1]) - 1))
      : String(2 * index + 1);
    if (usable) {
      const left = view.expanded[index];
      const right = view.expanded[index + 1];
      const total = widths[left] + widths[right] || 1;
      bar.setAttribute("aria-valuenow", String(Math.round((widths[left] / total) * 100)));
      bar.setAttribute("aria-valuetext", `${SOURCE_LABEL[left]} ${Math.round((widths[left] / total) * 100)}%`
        + ` / ${SOURCE_LABEL[right]} ${100 - Math.round((widths[left] / total) * 100)}%`);
    }
  }
}

/* 宽度与折叠是阅读偏好（存在本机），存的时候 split 也一起存（栏数与哪几个展开）。
 * ⚠️ `touched`（用户动过哪几个窗格）也要存：它是“阶段窗默认收起”那条规则唯一的例外依据。
 *    不存的话刷新之后一份新内存里就分不出“我们默认收的”与“用户自己收的”——
 *    而这两件事的处置相反（前者可以拨开，后者不该动）。 */
function saveWorkspacePrefs() {
  const split = normalizeSplit(app.layout.split);
  app.prefs.split = { n: split.n, ids: split.ids.slice() };
  app.prefs.workspace = {
    collapsed: normalizeCollapsed(app.layout.collapsed),
    widths: normalizeWidths(app.layout.widths),
    touched: [...layoutTouched],
  };
  savePrefs();
}

/* 分隔条：拖动只在**相邻两个展开窗口**之间重新分配宽度，别的窗口一点不动；
 * 某一侧拖到窄于 PANE_MIN_W 就把它**收成标签**（而不是挤成一条缝）；←/→ 微调走同一条规则。
 * ⚠️ 必须先超过 DRAG_SLOP 才算拖动：否则单击一下就会把窗口挪半个条的宽度
 * （而且双击的第一下先挪动，第二下就可能落到别的元素上，双击很难触发）。 */
function wireSplitBar(store) {
  /* 同上：只绑**这一份**的分隔条（页面的 grid 就是 `#logGrid`）。 */
  const grid = $("logGrid");
  if (!grid) return;
  for (const bar of Array.from(grid.querySelectorAll(".split-bar"))) {
    const pair = Number(bar.dataset.pair) || 0;
    /* 轴：主工作区是一行（读 clientX / 宽度），设备容器里三窗**从上到下**（读 clientY / 高度）。
       两边共用同一套“相邻两窗重新分配 + 窄到最小就收成标签”的规则，只换读数轴。 */
    const vertical = () => getComputedStyle(grid).flexDirection === "column";
    const axisOf = (rect) => (vertical() ? rect.height : rect.width);
    const pointerOf = (event) => (vertical() ? event.clientY : event.clientX);
    const pairIds = () => {
      const view = paneView(app.layout, isRowLayout());
      return [view.expanded[pair], view.expanded[pair + 1]];
    };
    let drag = null;
    const stop = (event) => {
      const moved = Boolean(drag && drag.moved);
      drag = null;
      app.draggingSplit = false;
      try { bar.releasePointerCapture(event.pointerId); } catch (error) { /* 已经释放了 */ }
      return moved;
    };
    const apply = (outcome) => {
      if (outcome.collapse) {
        collapsePane(store, outcome.collapse);
        return true;
      }
      app.layout.widths = outcome.widths;
      applyRowLayout(store);
      updateLogIndicators(store);          // 分隔条的无障碍值跟着走
      return false;
    };
    // 双击分隔条：当前展开的窗口均分横向空间（收起的标签不动）。
    bar.addEventListener("dblclick", (event) => {
      event.preventDefault();
      equalizePanes(store);
    });
    bar.addEventListener("pointerdown", (event) => {
      const [leftId, rightId] = pairIds();
      if (!leftId || !rightId) return;
      const left = store.sources[leftId].pane.getBoundingClientRect();
      drag = {
        pointerId: event.pointerId,
        startX: pointerOf(event),
        leftWidth: axisOf(left),
        moved: false,
      };
      app.draggingSplit = true;
      try { bar.setPointerCapture(event.pointerId); } catch (error) { /* 捕获不到也能拖 */ }
      event.preventDefault();
    });
    bar.addEventListener("pointermove", (event) => {
      if (!app.draggingSplit || !drag) return;
      const [leftId, rightId] = pairIds();
      if (!leftId || !rightId) return;
      const plan = paneDragPlan({
        startX: drag.startX, clientX: pointerOf(event), startLeftWidth: drag.leftWidth,
      });
      if (!plan.moved) return;             // 还没动够：当它只是想点一下
      drag.moved = true;
      const right = store.sources[rightId].pane.getBoundingClientRect();
      const outcome = dragPaneWidths({
        widths: app.layout.widths,
        leftId,
        rightId,
        leftPx: plan.leftPx,
        pairPx: drag.leftWidth + axisOf(right) + axisOf(bar.getBoundingClientRect()),
      });
      if (apply(outcome)) stop(event);     // 收起来了：本次拖动到此为止
    });
    for (const type of ["pointerup", "pointercancel"]) {
      bar.addEventListener(type, (event) => {
        if (!app.draggingSplit) return;
        if (stop(event)) saveWorkspacePrefs();   // 只是点了一下就不存偏好
      });
    }
    bar.addEventListener("keydown", (event) => {
      const [leftId, rightId] = pairIds();
      /* 横向用←/→，竖向用↑/↓：两边都是“前一窗变大/变小”。 */
      const keys = vertical()
        ? { ArrowUp: -1, ArrowDown: 1 }
        : { ArrowLeft: -1, ArrowRight: 1 };
      const delta = keys[event.key] || 0;
      if (!delta || !leftId || !rightId) return;
      event.preventDefault();
      const widths = normalizeWidths(app.layout.widths);
      const total = widths[leftId] + widths[rightId];
      const step = event.shiftKey ? SPLIT_STEP * 2.5 : SPLIT_STEP;
      // 用 1000 px 当作“两个窗口总宽”的替身：和拖动共用同一条判定（含“窄到最小就收起”）。
      const outcome = dragPaneWidths({
        widths,
        leftId,
        rightId,
        leftPx: ((widths[leftId] + delta * step * total) / total) * 1000,
        pairPx: 1000,
      });
      apply(outcome);
      saveWorkspacePrefs();
    });
  }
}

/* 布局是不是**用户自己调过**的（用户口径 2026-10-12）。
 *
 * 为什么需要它：实时观察那一屏有一条默认值 —— 阶段窗没有阶段时收成竖排标签
 *（平时它就是一个空窗格，白占一栏的宽）。这条默认值**不得覆盖用户的手动选择**：
 * 用户刚把它展开看，换个屏再回来又被收起来，那是软件在跟人抢控制权。
 * ⚠️ 集合本体声明在 `app` 旁边（模块求值时就按本机偏好装好了，见那里的说明）。
 */

function markLayoutTouched(id) {
  if (id) layoutTouched.add(id);
  else for (const name of SOURCE_IDS) layoutTouched.add(name);
  // 存起来：刷新之后还要靠它区分“我们默认收的”与“用户自己收的”。
  saveWorkspacePrefs();
}

function paneCollapsed(id) {
  const pane = $(`pane-${id}`);
  return !pane || pane.dataset.collapsed === "1";
}

/* 实时观察那一屏的阶段窗默认值（用户口径 2026-10-12）：**没有阶段就收成竖排标签**。
 * 收到首条 `test_step` 会自动展开（见 SSE 那条）；跑完之后只要还有阶段就不再收回
 *（这条只看“有没有阶段”）；用户自己动过这一窗就不再插手。
 * ⚠️ “有没有阶段”按这一屏**自己那一份**判（`stageBag`）：别的屏有卡不算。
 * ⚠️ 调用点只有一处（`renderObserve`）——它保证“状态已经拿到了”。抢在状态前面判，
 *    会把“刚刷新、这一批已经跑完”的那一窗收起来（卡还在里面）。 */
function applyStagePaneDefault(mode) {
  if (mode !== "live") return false;
  if (layoutTouched.has("stage")) return false;
  if (paneCollapsed("stage")) return false;         // 已经收起来了
  /* 需求 §4（MULTIOBS-001，2026-11-15 冻结）：**阶段窗默认折叠**（不再按“有没有阶段”
   * 决定是否展开 —— 旧口径是“没阶段才收、来了就拨开”）。有阶段时标签上带条数，点一下就能看。 */
  collapsePane(storeFor(app.views.live), "stage");
  return true;
}

/* 标签条：单击展开（split 下是“换进这一栏”），双击把四个窗口恢复成等宽；
 * 键盘 Tab 也能聚焦到标签，Enter/Space 同单击。
 * ⚠️ 单击要**等一拍**再执行（见 RAIL_CLICK_MS）：否则第一下就把标签展开掉了，
 * 第二下落在别的地方，`dblclick` 永远不会触发。 */
function wirePaneRails(store) {
  let railTimer = 0;
  for (const id of SOURCE_IDS) {
    const source = store.sources[id];
    if (!source || !source.pane) continue;
    const pane = source.pane;
    edgeWheelTarget(pane);
    const isRail = () => pane.dataset.collapsed === "1";
    pane.addEventListener("click", (event) => {
      if (!isRail()) return;
      event.stopPropagation();
      markLayoutTouched(id);                 // 用户自己展开的：默认值不再插手
      clearTimeout(railTimer);
      railTimer = setTimeout(() => { railTimer = 0; expandPane(store, id); }, RAIL_CLICK_MS);
    });
    pane.addEventListener("dblclick", (event) => {
      if (!isRail()) return;
      event.stopPropagation();
      markLayoutTouched();                   // 双击 = 全部展开（用户动的是整套布局）
      clearTimeout(railTimer);                 // 凑齐了双击：取消那一下“单击展开”
      railTimer = 0;
      expandAllPanes(store);
    });
    pane.addEventListener("keydown", (event) => {
      if (!isRail()) return;
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      markLayoutTouched(id);
      clearTimeout(railTimer);
      railTimer = 0;
      expandPane(store, id);
    });
    // 展开状态下双击**工具条那一行** = 把这一窗收成标签（与双击标签展开对称）。
    // 只剩它一个展开时改成“全部展开”（与双击标签一致），否则工作区就空了。
    // ⚠️ 这条手势挂在栅格上（事件委托），不是挂在 .pane-row 上：宿主里装配时
    //    `pane.querySelector(".pane-row")` 可能拿不到对应元素，手势就静默失效了（踩过）。
  }
  const grid = $("logGrid");
  if (!grid) return;
  grid.addEventListener("dblclick", (event) => {
    const row = event.target.closest ? event.target.closest(".pane-row") : null;
    if (!row) return;
    // 按钮和选项面板（含留白）都不属于标题行的折叠手势。
    if (event.target.closest("button, a, input, select, label, .pane-menu")) return;
    const pane = row.closest(".log-pane");
    if (!pane || pane.dataset.collapsed === "1") return;     // 标签有自己的处理
    /* ⚠️ 窗口名读 `data-source`：额外工作区的 pane id 带命名空间（`pane-raw--inst-2`），
       从 id 反推会得到 `raw--inst-2` —— 那不是 SOURCE_IDS 里的名字，折叠会静默失效。 */
    const id = String(pane.dataset.source || "");
    if (!SOURCE_IDS.includes(id)) return;
    event.preventDefault();
    markLayoutTouched(id);                   // 用户自己收的：默认值不再插手
    if (paneView(app.layout, isRowLayout()).expanded.length <= 1) expandAllPanes(store);
    else collapsePane(store, id);
  });
}

/* 把一个窗口收成标签：grid 下记在 collapsed 里；split 下就是把它从“展开的一组”里拿掉
 * （栏数跟着减，至少留 1 栏）。 */
function collapsePane(store, id) {
  if (!SOURCE_IDS.includes(id)) return;
  if (app.layout.mode === "split") {
    const split = normalizeSplit(app.layout.split);
    const ids = split.ids.filter((value) => value !== id);
    if (!ids.length) return;                     // 最后一栏不允许收
    app.layout.split = normalizeSplit({ ...split, n: ids.length, ids });
  } else {
    const collapsed = normalizeCollapsed(app.layout.collapsed);
    if (SOURCE_IDS.every((other) => other === id || collapsed[other])) return;   // 同上：至少留一个
    collapsed[id] = true;
    app.layout.collapsed = collapsed;
  }
  commitLayout(store);
  saveWorkspacePrefs();
  updateLogIndicators(store);
}

/* 把标签展开：grid 直接展开；split 还有空位就补上，否则替换“来源顺序上最近”的那一栏。 */
function expandPane(store, id) {
  if (!SOURCE_IDS.includes(id)) return;
  if (app.layout.mode === "split") {
    const split = normalizeSplit(app.layout.split);
    const ids = nextExpandedForRail({ mode: "split", ids: split.ids, clicked: id, n: split.n });
    app.layout.split = normalizeSplit({ ...split, n: Math.max(ids.length, SPLIT_MIN_N), ids });
  } else {
    const collapsed = normalizeCollapsed(app.layout.collapsed);
    collapsed[id] = false;
    app.layout.collapsed = collapsed;
  }
  commitLayout(store);
  saveWorkspacePrefs();
  updateLogIndicators(store);
}

/* 双击分隔条：把**已经展开**的窗口宽度恢复成平均（收起来的标签不参与，也不会被展开）。 */
function equalizePanes(store) {
  markLayoutTouched();                   // 双击分隔条 = 用户把宽度恢复成均值
  const view = paneView(app.layout, isRowLayout());
  app.layout.widths = equalizedWidths(app.layout.widths, view.expanded);
  applyRowLayout(store);
  saveWorkspacePrefs();
  updateLogIndicators(store);
}

/* 双击标签：展开所有窗口，并把宽度恢复成**平均**（= 回到默认四窗）。 */
function expandAllPanes(store) {
  app.layout.collapsed = normalizeCollapsed(null);
  app.layout.widths = equalWidths();
  if (typeof hooks.commitLayout === "function") {
    /* 额外工作区没有 split 形态：直接回 grid 再重排这一份（不碰页面的形态与偏好）。 */
    app.layout.split = normalizeSplit({ ...normalizeSplit(app.layout.split), on: false });
    app.layout.mode = "grid";
    commitLayout(store);
  } else {
    setSplit(store, { on: false });
  }
  saveWorkspacePrefs();
}

    return Object.freeze({
      applyLayout, applyRowLayout, applyStagePaneDefault, collapsePane, equalizePanes,
      paneTouched: (id) => layoutTouched.has(String(id || "")),
      expandAllPanes, expandPane, paneCollapsed, setFocus, setSplit, syncGeometryVariables,
      viewportIsLaidOut, wireFloatingControls, wirePaneRails, wireSplitBar,
    });
  }

  global.PWFeatureLayoutForms = Object.freeze({ createLayoutFormsFeature });
})(globalThis);
