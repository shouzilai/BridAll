/* 装配与快捷键：把 DOM 绑到 store 上（**只跑一次**），再把这一份分给三个模式。
 *
 * 这是四窗共享的接线台：每个窗口按 id 约定绑定自己的控件，彼此不共享状态
 *（一份 DOM、三份模型；DOM 引用由 `shareDomRefs()` 统一分下去）。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createWorkspaceWiringFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createWorkspaceWiringFeature(deps) {
    const { dom, models, hooks } = deps;
    const $ = dom;
    const { SOURCE_IDS, SOURCES, setFollowState } = models;
    const {
      altClickExpand, applyLayout, beginPaneSelection, buildMenu, clampSelection, closeMenus,
      edgeWheelTarget, endPaneSelection, gotoHit, jumpToLatest, loadOlderWindow,
      refreshModuleOptions, refreshView, setFindFolded, setFocus, setLastPane, shareDomRefs,
      toggleExclude, togglePause, updateLogIndicators, wireStagePane,
    } = hooks;

/* ---------------------------------------------------------- 装配与快捷键 */

/* 装配四个同时可见的窗口：每个窗口按 id 约定绑定自己的控件，彼此不共享状态。 */
/* 四窗的接线：把 DOM 引用绑到 store 上（**只跑一次**），并把这一份分给三个模式。 */
function buildWorkspace(store) {
  if (!$("logGrid")) return;
  for (const meta of SOURCES) {
    const source = store.sources[meta.id];
    /* ⚠️ 一份 DOM、三份表：绑 DOM 引用用启动时那一份 `source` 没问题（DOM 是同一份），
     * 但处理函数里读/写**状态**（查询串 / 正则 / 只看错误 / 折叠 / 菜单开合）必须重新按
     * `store.sources[meta.id]` 取 —— `attachedLog` 换模式时只换 `sources` 表，而 `source`
     * 这个引用还停在启动时那一份 ⇒ 会写进**别的模式**的模型里，界面看着就是"点了没反应"
     * （用户实测 2026-10-06：实时观察 / 离线诊断里窗口的「选项」等按钮点不动）。 */
    const src = () => store.sources[meta.id];
    source.el = $(`lines-${meta.id}`);
    source.pane = $(`pane-${meta.id}`);
    source.pauseBtn = $(`pause-${meta.id}`);
    source.tailBtn = $(`tail-${meta.id}`);
    source.olderBtn = $(`older-${meta.id}`);   // L3：向前加载更早的一段（只有窗口模式才出现）
    source.pill = $(`pending-${meta.id}`);
    source.pillCount = $(`pendingCount-${meta.id}`);
    source.stat = $(`stat-${meta.id}`);
    source.notice = $(`notice-${meta.id}`);
    source.link = $(`download-${meta.id}`);
    source.searchInput = $(`search-${meta.id}`);
    source.regexBtn = $(`regex-${meta.id}`);
    source.prevBtn = $(`prev-${meta.id}`);
    source.nextBtn = $(`next-${meta.id}`);
    source.hitsLabel = $(`hits-${meta.id}`);
    source.errorsBtn = $(`errorsonly-${meta.id}`);
    source.excludeBtn = $(`exclude-${meta.id}`);
    source.excludeCount = $(`excludeCount-${meta.id}`);
    source.menuBtn = $(`menu-${meta.id}`);
    source.menu = $(`panel-${meta.id}`);
    source.foldBtn = $(`fold-${meta.id}`);
    source.fullBtn = $(`full-${meta.id}`);
    source.findRow = $(`find-${meta.id}`);
    /* ⚠️ 筛选行的开合**不在这里装**：它已经在 `createLogStore()` 里按阅读偏好装好了 ——
     * 三个模式各有一份 store，只装在启动那一屏就会“同一个页面里两屏不一样”（）。 */

    /* ⚠️ 窗口操作分两类：
     *  ① 【共有的】折叠筛选行 / 全屏 / 收起成标签 / 拖宽 / 分栏 / 独立滚动 / 复制全选
     *     —— 每个窗口都有，接线也在下面共用同一个分支；
     *  ② 【行流专用的】暂停=冻结行渲染、跳尾=滚到最新一行、向前加载、正则/排除/
     *     只看错误/在行里搜索 —— 测试阶段那一窗是**卡片**，没有“行”，所以既不接
     *     这些处理函数，HTML 里也不摆这些按钮（见 index.html 那段注释）。
     *     它自己那套（冻结重画/跳到最新一张/筛选阶段卡）在 `wireStagePane` 里。 */
    const cards = Boolean(meta.cards);
    if (cards) {
      wireStagePane(store, meta);
    } else {
      if (source.pauseBtn) source.pauseBtn.addEventListener("click", () => togglePause(meta.id));
      if (source.tailBtn) source.tailBtn.addEventListener("click", () => jumpToLatest(meta.id));
      if (source.olderBtn) source.olderBtn.addEventListener("click", () => void loadOlderWindow(meta.id));
    }
    // ↑ 共有的两个：全屏与折叠筛选行（折叠只是收起控件，卡片窗一样适用）。
    if (source.fullBtn) {
      source.fullBtn.addEventListener("click", () => setFocus(store, meta.id));
    }
    if (source.foldBtn) {
      source.foldBtn.addEventListener("click", () => setFindFolded(store, meta.id, !src().view.folded));
    }
    if (!cards) {
      if (source.pill) source.pill.addEventListener("click", () => jumpToLatest(meta.id));
      if (source.regexBtn) {
        source.regexBtn.addEventListener("click", () => {
          src().view.regex = !src().view.regex;
          refreshView(store, meta.id);
        });
      }
      if (source.prevBtn) source.prevBtn.addEventListener("click", () => gotoHit(meta.id, -1));
      if (source.nextBtn) source.nextBtn.addEventListener("click", () => gotoHit(meta.id, 1));
      if (source.errorsBtn) {
        source.errorsBtn.addEventListener("click", () => {
          src().view.errorsOnly = !src().view.errorsOnly;
          refreshView(store, meta.id);
        });
      }
      if (source.excludeBtn) {
        source.excludeBtn.addEventListener("click", () => toggleExclude(meta.id));
      }
      if (source.searchInput) {
        let timer = 0;
        const apply = () => {
          src().view.query = source.searchInput.value.trim();
          refreshView(store, meta.id);
        };
        // 边打边搜，但不是每个键都重建一次（重建会清掉选区）。
        source.searchInput.addEventListener("input", () => {
          clearTimeout(timer);
          timer = setTimeout(apply, 120);
        });
        source.searchInput.addEventListener("keydown", (event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            clearTimeout(timer);
            apply();
            gotoHit(meta.id, event.shiftKey ? -1 : 1);
          } else if (event.key === "Escape") {
            source.searchInput.value = "";
            clearTimeout(timer);
            apply();
          }
        });
        source.searchInput.addEventListener("focus", () => setLastPane(meta.id));
      }
    }
    if (source.menuBtn && source.menu) {
      source.menuBtn.addEventListener("click", () => {
        const open = !src().menuOpen;
        closeMenus(store, meta.id);
        src().menuOpen = open;
        updateLogIndicators(store);
      });
    }
    buildMenu(store, meta);
    refreshModuleOptions(source);

    if (source.el) {
      source.el.addEventListener("scroll", () => {
        const el = source.el;
        setFollowState(store, meta.id, el.scrollTop + el.clientHeight >= el.scrollHeight - 8);
        updateLogIndicators(store);
      });
      // Alt+点一行：展开/收起那一组重复（折叠只是显示，所以这里也不需要动证据）。
      source.el.addEventListener("click", (event) => {
        if (event.altKey) altClickExpand(store, meta.id, event);
      });
      // 滚轮到此为止：到边界就拦下来并晃一下，不把滚动链给主页面。
      // （同一个接线也用在结果列表与历史运行那一窗上，见 `edgeWheelTarget`。）
      edgeWheelTarget(source.el);
      // 鼠标拖动选择时，只在正在拖的这个窗口里能选到文本。
      source.el.addEventListener("mousedown", (event) => {
        if (event.button === 0) beginPaneSelection(meta.id);
      });
      // 记住最近操作过的窗口，给 Alt+L 与 Ctrl+F 用；同时也是“当前窗口”高亮的依据。
      source.el.addEventListener("mouseenter", () => setLastPane(meta.id));
      source.el.addEventListener("focusin", () => setLastPane(meta.id));
    }
    // 鼠标停到窗口的任何地方（包括工具条）都算“在看这一窗”。
    if (source.pane) {
      source.pane.addEventListener("mouseenter", () => setLastPane(meta.id));
      source.pane.addEventListener("focusin", () => setLastPane(meta.id));
    }
  }

  // 松开鼠标就恢复可选：不管指针最后飞到哪里（拖到窗口外、拖到浏览器外面）。
  document.addEventListener("mouseup", endPaneSelection);
  window.addEventListener("blur", endPaneSelection);
  // 在窗口**外面**按下鼠标（或者上一次拖拽没收到 mouseup）：立刻取消“只在某个窗口里选”的约束，
  // 否则页头/其它区域会一直选不动。捕获阶段先跑，窗口自己的 mousedown 随后再重新设置。
  document.addEventListener("mousedown", (event) => {
    const dragging = paneEdges.selectingPaneId();
    if (!dragging) return;
    const host = store.sources[dragging] && store.sources[dragging].el;
    const target = event.target instanceof Element ? event.target : null;
    if (!host || !target || !host.contains(target)) endPaneSelection();
  }, true);
  // 拖动中把选区夹住：浏览器会把选区一路扩到别的窗口甚至整页。
  // ⚠️ 不要改用 `selectstart` + preventDefault 去拦：Chrome 的 selectstart 目标是
  // 选择根（常常是 body）而不是被拖的那一行，一拦就变成“窗口里根本选不中”。
  document.addEventListener("selectionchange", () => {
    const dragging = paneEdges.selectingPaneId();
    if (!dragging) return;
    const source = store.sources[dragging];
    if (source) clampSelection(source.el);
  });

  // 点面板外面就收起来：菜单开着的时候看不到日志是很烦的。
  // ⚠️「排除」按钮也是这个面板的**入口**（没填过条件时点它就是要打开面板），
  //   所以它必须与「选项」按钮一样算“里面” —— 否则那一下点击会先开、再被这条规则
  //   当场关掉（真机验收里就是“点了排除，光标却没进去、面板也没打开”）。
  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    for (const id of SOURCE_IDS) {
      const source = store.sources[id];
      if (!source.menuOpen) continue;
      const inside = target
        && (target.closest(`#panel-${id}`) || target.closest(`#menu-${id}`)
          || target.closest(`#exclude-${id}`));
      if (inside) continue;
      source.menuOpen = false;
    }
    updateLogIndicators(store);
  });

  updateLogIndicators(store);
  applyLayout(store);
  // DOM 只有这一份：把它分给另外两个模式，换模式时才画得出来。
  shareDomRefs(store);
}


    return Object.freeze({ buildWorkspace });
  }

  global.PWFeatureWorkspaceWiring = Object.freeze({ createWorkspaceWiringFeature });
})(globalThis);
