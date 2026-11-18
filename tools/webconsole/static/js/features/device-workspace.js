/* 每设备一份工作区（MULTIOBS-001 / 并排）：把**同一套窗口**再实例化一份。
 *
 * 需求 §4 要求“复用现有窗口实现，不另写简化版”⇒ 第二份工作区必须是
 * **同一份代码 + 另一份 DOM + 另一份 store**：
 *
 * - DOM：`js/model/workspace-dom.js` 负责命名空间（默认工作区 id 不变，额外工作区加 `--<key>`）；
 * - store：`PWModelLogStore.createLogStore()`（每个窗口一份 view 状态，这里再要一份）；
 * - 渲染：`PWFeatureStoreDom.createStoreDomFeature()`（行节点、追加、裁剪、贴尾，全是现成的）。
 *
 * ⚠️ 这一层负责“把一份工作区立起来、把行画进去”，并按**域**接控件（每个域都要自己的
 * store + 自己的 dom）。已接：全屏、暂停/跳尾/未读药丸。**没接的域连节点都不克隆** ——
 * 摆一排点了没反应的按钮比没有更糟；接一个域才放一个。
 */
(function (global) {
  "use strict";

  function createDeviceWorkspaceFeature(deps) {
    const { models, state } = deps;
    const { WORKSPACE_ATTR, ID_REF_ATTRS, baseIdOf, scopedId } = models.workspace;
    const { SOURCE_IDS, SOURCE_BY_ID } = models.sources;
    const {
      acceptItem, beijingClock, isWatched, lineTime, markRendered, resetView, trimSource,
      visibleItem, visibleLineText,
    } = models.log;
    const { createLogStore, setPaused, setFollowState } = models.store;
    const { createStoreDomFeature } = models.dom;
    /* 已接的功能域：**用真身**（同一个工厂），不另写一份投影/搜索实现。 */
    const {
      createLayoutFormsFeature, createPaneControlsFeature, createSearchFilterFeature,
      createTerminalViewFeature,
    } = models.features;
    const { createCommandInputFeature } = models.features;
    const { createCommandDockFeature } = models.features;
    const statParts = (deps.hooks && deps.hooks.statParts) || (() => ({ short: "", long: "" }));

    /** key → { root, store, dom, domFeature } */
    const mounted = new Map();

    /** 只在这一份工作区的根里按 id 找元素（默认工作区与以前逐字相同）。 */
    function domFor(key) {
      return (id) => document.getElementById(scopedId(id, key));
    }

    /** 克隆模板并把 id / `aria-*` 引用改成这一份的命名空间。 */
    function scopedClone(template, key) {
      const root = template.cloneNode(true);
      const fix = (node) => {
        if (!node || node.nodeType !== 1) return;
        const id = node.getAttribute("id");
        if (id) node.setAttribute("id", scopedId(id, key));
        for (const name of ID_REF_ATTRS) {
          if (!node.hasAttribute(name)) continue;
          const parts = String(node.getAttribute(name)).split(/\s+/).filter(Boolean);
          node.setAttribute(name, parts.map((one) => scopedId(one, key)).join(" "));
        }
        for (const child of node.children) fix(child);
      };
      fix(root);
      root.setAttribute(WORKSPACE_ATTR, key);
      /* ⚠️ 还没接的功能域**连节点都不要克隆**：结果层点一次就会改状态，克隆一份等于
         第二套没人接的节点。搜索/筛选行、「选项」面板、键盘接管圆点（`pane-capture`）
         与窗口底部命令输入行（`.pane-foot`）**已经接了**。 */
      for (const part of root.querySelectorAll(".result-layer")) {
        part.remove();
      }
      /* 工具栏里只留**已接的域**：终端视图、暂停/跳尾、下载、统计。
         向前加载还没接 —— 不摆点了没反应的控件。 */
      for (const part of Array.from(root.querySelectorAll(
        '.pane-tools > :not([id^="terminal-"]):not([id^="pause-"]):not([id^="tail-"])'
        + ':not([id^="download-"]):not([id^="stat-"])',
      ))) {
        part.remove();
      }
      /* 测试阶段那一窗是**卡片**（没有“行”），它的暂停/药丸/跳尾/筛选/菜单属于卡片域，本轮不接。 */
      for (const part of Array.from(root.querySelectorAll(
        '[id^="pause-stage"], [id^="tail-stage"], [id^="pending-stage"]',
      ))) {
        part.remove();
      }
      for (const part of Array.from(root.querySelectorAll(
        '.log-pane[data-source="stage"] .pane-find, .log-pane[data-source="stage"] .pane-menu',
      ))) {
        part.remove();
      }
      /* 已接的域：**全屏**（只作用于这一份工作区自己）与**收起/展开筛选行**。
         ⚠️ `fold-*` 必须留：搜索框、「选项」面板、排除、只看错误全都在那一行里，
            而这一行的默认状态是**收起**（`prefs.folded` 默认 true）——
            按钮一旦被剥掉，那一排阅读能力就彻底没入口（用户 2026-11-18：
            “这些窗口怎么全部看不见之前『选项』功能了”）。
         其余 `.fold-ico` 仍未接 ⇒ 不克隆（没接的控件不摆）。 */
      for (const button of Array.from(root.querySelectorAll(".fold-ico"))) {
        const id = String(button.id || "");
        if (!id.startsWith("full-") && !id.startsWith("fold-")) button.remove();
      }
      root.dataset.stage = "preview";
      /* 需求 §4 的三子窗默认：阶段折叠 / 原始展开 / 解码折叠。折叠走的是既有的
         `data-collapsed="1"` 约定（与主工作区同一套 CSS），不是另写一套。 */
      for (const id of ["stage", "decoded"]) {
        const pane = root.querySelector(`.log-pane[data-source="${id}"]`);
        if (pane) pane.dataset.collapsed = "1";
      }
      return root;
    }

    /**
     * 立起一份工作区：克隆模板 → 造 store → 把**行容器**绑到这一份的 DOM 上 → 建渲染器。
     * 不挂样式类、不动 `#logGrid`，位置由调用方决定（`container.appendChild`）。
     */
    function mount(template, key, container) {
      const name = String(key || "").trim();
      if (!name) throw new Error("额外工作区必须有 key（默认工作区就是页面上那一份）");
      const existing = mounted.get(name);
      if (existing) {
        /* ⚠️ 容器每轮重画会 `replaceChildren()`：同一份工作区的根必须**放回去**。 */
        if (container && existing.root.parentNode !== container) container.appendChild(existing.root);
        /* 每 2 s 重画都会走到这里：药丸/暂停文案趁这一拍对齐模型（暂停中没有新行时也一样）。 */
        refreshControls(existing);
        return existing;
      }
      if (!template) throw new Error("没有可克隆的工作区模板");
      const root = scopedClone(template, name);
      /* ⚠️ 模板可能就是**收起状态**的主工作区（多设备时 `#logGrid.hidden === true`），
         `hidden` 会被一起克隆过来 ⇒ 容器里那份工作区永远不显示（看起来就是空容器：
         节点、行、控件全在，但尺寸是 0）。这一份必须自己露出来。 */
      root.hidden = false;
      if (container) container.appendChild(root);
      const store = createLogStore();
      const dom = domFor(name);
      for (const id of SOURCE_IDS) {
        const source = store.sources[id];
        if (!source) continue;
        source.el = dom(`lines-${id}`);
        source.pane = dom(`pane-${id}`);
        /* 已接的域（行流窗口）：暂停 / 跳尾 / 未读药丸 / 搜索 / 筛选 / 折叠筛选行。
           ⚠️ `full-*` 不绑给控件域：这一份的全屏由 `wireFullScreen()` 独占（根属性），
              否则两边每 2 s 互相改写按钮文字。 */
        source.pauseBtn = dom(`pause-${id}`);
        source.tailBtn = dom(`tail-${id}`);
        source.pill = dom(`pending-${id}`);
        source.pillCount = dom(`pendingCount-${id}`);
        source.searchInput = dom(`search-${id}`);
        source.regexBtn = dom(`regex-${id}`);
        source.prevBtn = dom(`prev-${id}`);
        source.nextBtn = dom(`next-${id}`);
        source.hitsLabel = dom(`hits-${id}`);
        source.errorsBtn = dom(`errorsonly-${id}`);
        source.excludeBtn = dom(`exclude-${id}`);
        source.excludeCount = dom(`excludeCount-${id}`);
        source.menuBtn = dom(`menu-${id}`);
        source.menu = dom(`panel-${id}`);
        source.foldBtn = dom(`fold-${id}`);
        source.findRow = dom(`find-${id}`);
        source.notice = dom(`notice-${id}`);
        /* 下载与统计（需求 §4：下载指向**所属设备**的证据，统计是这一路自己的行数）。 */
        source.link = dom(`download-${id}`);
        source.stat = dom(`stat-${id}`);
        /* 终端视图（需求 §4：每个设备容器功能完整——终端也是这一路自己的）。 */
        source.terminalBtn = dom(`terminal-${id}`);
      }
      const entry = { key: name, root, store, dom, pushed: {}, evidence: null };
      entry.domFeature = createStoreDomFeature({
        dom,
        models: {
          SOURCE_BY_ID, acceptItem, beijingClock, isWatched, lineTime, markRendered, resetView,
          trimSource, visibleItem, visibleLineText,
        },
        hooks: {
          /* 终端视图、阶段卡片与指示器属于各自的功能域（这一份暂不接）。 */
          applyStageFilter: () => {},
          isAttached: () => true,
          renderTerminalNow: () => {},
          terminalOn: () => false,
          updateLogIndicators: () => refreshControls(entry),
        },
      });
      /* 这一份的“状态片”：日志 store 与最近操作的窗口是自己的，其余照旧读主状态。 */
      entry.state = childState(store);
      /* 布局（形态 / 宽度 / 折叠）：**同一个引擎的又一份实例** —— 这一份工作区只认自己的
         `layout` 与自己的“用户动过哪几窗”，分隔条也只绑自己的那几根。
         ⚠️ `layout` 必须是自己的对象：主状态上那个是页面工作区的。 */
      entry.layoutState = { mode: "grid", focus: null, split: {}, widths: {}, collapsed: {} };
      entry.layoutTouched = new Set();
      Object.defineProperty(entry.state, "layout", {
        value: entry.layoutState, writable: true, configurable: true, enumerable: true,
      });
      entry.layoutApi = createLayoutFormsFeature({
        dom,
        state: entry.state,
        models: {
          ...(models.layout || {}),
          /* 容器里三窗是**竖排**、折叠的收成一条横向标题带（需求 §4 / 原型）⇒
             永远按“能摆得下标签”的那套算：否则窄屏时折叠窗会被判成“不显示”，
             容器里就没有展开入口了。 */
          isRowLayout: () => true,
          /* 这两个必须按实例：一个是“用户动过哪几窗”，一个是中间那几行的 DOM 清单。 */
          layoutTouched: entry.layoutTouched,
          paneGapNodes: () => [],
        },
        hooks: {
          /* 这一份没有页面的几何变量 / 阅读位 / 吸顶：改完只重排这一份的行内布局。 */
          commitLayout: (target) => entry.layoutApi.applyRowLayout(target),
          edgeWheelTarget: () => ({}),
          clearReadingHeight: () => {},
          reapplyReadingPosition: () => {},
          savePrefs: () => {},
          stageBag: () => null,
          storeFor: () => entry.store,
          syncPaneFootHeight: () => {},
          syncPaneViewportBudget: () => {},
          updateLogIndicators: () => refreshControls(entry),
        },
      });
      entry.layoutApi.wireSplitBar(store);
      /* 标签（收起的子窗）单击展开、双击全部展开、双击工具条那一行收起 —— 与主工作区
         **同一套手势**（以前这里自己写过一份，现在改走引擎）。 */
      entry.layoutApi.wirePaneRails(store);
      entry.controls = createPaneControlsFeature({
        dom,
        state: entry.state,
        models: models.paneControls,
        hooks: {
          /* 证据会话按**实例**给：调用方每轮 `setEvidence()` 告诉这一路是哪一次会话。 */
          evidenceSession: () => entry.evidence,
          isAttached: () => true,
          renderBundleEntry: () => {},
          stageIndicators: () => {},
          statParts,
          terminalOn: () => Boolean(entry.terminal && entry.terminal.terminalOn()),
          /* 页面根上那个“收起多少筛选行就还多少高度”的变量属于主工作区：这里不写。 */
          foldGain: () => {},
        },
      });
      entry.search = createSearchFilterFeature({
        dom,
        state: entry.state,
        models: models.searchFilter,
        hooks: {
          applyStageFilter: () => {},
          renderTerminalNow: () => {},
          renderView: (target, id) => entry.domFeature.renderView(target, id),
          /* 额外工作区的折叠/条件**不写回主偏好**：两份工作区互不污染。 */
          savePrefs: () => {},
          stageVisibleItems: () => [],
          terminalOn: () => false,
          updateLogIndicators: () => refreshControls(entry),
        },
      });
      /* 终端视图：同一个域工厂，这一份用自己的 store 作为行来源（`rawSource`）。 */
      entry.terminal = createTerminalViewFeature({
        dom,
        state: entry.state,
        models: models.terminal,
        hooks: {
          rawSource: () => entry.store.sources.raw,
          /* 结果层与偏好不在这一份里：没克隆结果层，也不写主偏好。 */
          renderRawResults: () => {},
          savePrefs: () => {},
        },
      });
      /* 命令输入（窗口内直接敲键）：发送落到**这一路自己的实例**，不是页面当前看的那一路。
         ⚠️ `capturingId()` 在模型里闭包的是**页面全局 app**，所以这里换成读这一份自己的状态，
         否则克隆里“谁拿着键盘”永远为空、按键一个也发不出去。 */
      const commandModels = {
        ...models.command,
        capturingId: () => {
          const capture = entry.state.capture;
          return models.command.CAPTURE_PANES.includes(capture) ? capture : "";
        },
      };
      entry.command = createCommandInputFeature({
        dom,
        state: entry.state,
        api: models.api,
        models: commandModels,
        hooks: {
          renderObserve: () => {},
          showMessage: models.showMessage || (() => {}),
          updateButtons: () => {},
          /* 命令历史不落盘（只属于主工作区那一份）。 */
          writePref: () => {},
        },
      });
      entry.command.wirePaneCapture();
      /* 命令输入行也在每一份里（需求 §4：不能用删输入控件实现并排）——
         高度/折叠是**这一份自己的阅读偏好**，不写回主偏好。 */
      entry.dock = createCommandDockFeature({
        dom,
        state: entry.state,
        models: models.dock,
        hooks: {
          savePrefs: () => {},
          /* 底栏实测高度只写**自己这一窗**的 CSS 变量（主工作区那份写它自己的）。 */
          syncPaneFootHeight: () => syncFootHeight(dom),
        },
      });
      entry.dock.wire();
      entry.dock.apply();
      entry.command.wireConsoleInput();
      wireControls(root, entry);
      /* 容器里的筛选行**默认展开**：「选项」面板、搜索框、排除、只看错误都在那一行里，
         主工作区收起它是因为用户自己表过态（`prefs.folded`），而容器里从没有过默认值 ——
         跟着主工作区抄一份“收起”，结果就是整排阅读能力默认不可见。
         ⚠️ 只是这一份自己的 `view.folded`，不写回主偏好。 */
      for (const id of ["raw", "decoded"]) {
        if (entry.store.sources[id]) {
          entry.search.setFindFolded(entry.store, id, false, { persist: false });
        }
      }
      mounted.set(name, entry);
      refreshControls(entry);
      return entry;
    }

    /** 这一份工作区的状态片：`log`/`lastPane`/`observe`/`prefs.folded` 按实例，其余沿原型读主状态。 */
    function childState(store) {
      const child = Object.create(state || null);
      /* ⚠️ `app.log` 在主状态上是**只读访问器**（`get log()` 指向当前那一屏的 store），
         直接 `child.log = store` 会抛 “only a getter” —— 必须用自己的属性盖掉它。 */
      const own = (key, value) => Object.defineProperty(child, key, {
        value, writable: true, configurable: true, enumerable: true,
      });
      own("log", store);
      own("lastPane", "");
      /* `observe` 给一份**自己的副本**：这一路的“连没连上 / 哪个口”与主工作区可能不同，
         而命令输入域靠它判断能不能敲键、发到哪个实例；其余字段从主快照拷一份。
         ⚠️ 拷出来的对象由调用方通过 `setRoute()` 就地改（不要换引用）。 */
      own("observe", { ...((state && state.observe) || {}) });
      const prefs = (state && state.prefs) || {};
      /* 折叠筛选行是阅读偏好：额外工作区改它不写回主偏好（两份互不污染）。 */
      own("prefs", { ...prefs, folded: { ...(prefs.folded || {}) } });
      return child;
    }

    /**
     * 行流窗口的控件（暂停 / 跳尾 / 未读药丸）：与主工作区**同一套语义** ——
     * 暂停只冻结这一路**画面**，采集与证据落盘照旧；跳尾把冻结期间的行按原顺序补齐。
     * ⚠️ 每个窗只碰自己那一份 store 与那一份 DOM，不读 `app`（两份工作区各看各的）。
     */
    function wireControls(root, entry) {
      wireFullScreen(root);
      const store = entry.store;
      for (const pane of Array.from(root.querySelectorAll(".log-pane"))) {
        const id = String(pane.dataset.source || "");
        const source = store.sources[id];
        if (!source) continue;
        if (source.pauseBtn) {
          source.pauseBtn.addEventListener("click", () => {
            const paused = !source.paused;
            setPaused(store, id, paused);
            if (!paused) {
              /* 继续 = 补齐冻结期间到达的行（一行都不丢），再看要不要贴尾。 */
              entry.domFeature.renderPending(store, id);
              if (source.el && source.followTail) source.el.scrollTop = source.el.scrollHeight;
            }
            refreshControls(entry);
          });
        }
        if (source.tailBtn) source.tailBtn.addEventListener("click", () => jumpLatest(entry, id));
        if (source.pill) source.pill.addEventListener("click", () => jumpLatest(entry, id));
        /* —— 贴尾 / 不贴尾：与主工作区**同一条规则**（离底 8 px 之内算“在看尾巴”）。
           ⚠️ 容器以前没接这个监听：`followTail` 永远是建 store 时的 `true`，
              于是“用户滚上去读旧行”这件事窗口根本不知道（2026-11-18 用户实测：
              手动滚到下面，下一批数据一到又回最上面）。 */
        if (source.el) {
          source.el.addEventListener("scroll", () => {
            const el = source.el;
            setFollowState(store, id, el.scrollTop + el.clientHeight >= el.scrollHeight - 8);
            refreshControls(entry);
          });
        }
        /* —— 子窗折叠（需求 §4：折叠后保留可操作标题，展开恢复这一窗）：
           走**布局引擎的手势**（`wirePaneRails`：双击工具条行收起、点标签展开、双击标签全展开），
           不再在这里另写一份 `data-collapsed` 的直接读写 —— 那会和引擎每轮的排布抢写。 */
        /* —— 终端视图：只换这一路 raw 窗的画法（行模型、筛选、下载都不受影响）。 */
        if (source.terminalBtn) {
          source.terminalBtn.addEventListener("click", () => {
            entry.terminal.setTerminalView(!entry.terminal.terminalOn(), { remember: false });
          });
        }
        /* —— 搜索 / 筛选 / 折叠筛选行：处理函数来自搜索域的真身，只认这一份 store 与 DOM。 */
        if (source.foldBtn) {
          source.foldBtn.addEventListener("click", () => {
            /* 收起/展开筛选行：与主工作区同一个动作，但**不写主偏好**（这一份的折叠只属于它）。 */
            entry.search.setFindFolded(store, id, !source.view.folded, { persist: false });
            refreshControls(entry);
          });
        }
        if (source.regexBtn) {
          source.regexBtn.addEventListener("click", () => {
            source.view.regex = !source.view.regex;
            entry.search.refreshView(store, id);
          });
        }
        if (source.prevBtn) source.prevBtn.addEventListener("click", () => entry.search.gotoHit(id, -1));
        if (source.nextBtn) source.nextBtn.addEventListener("click", () => entry.search.gotoHit(id, 1));
        if (source.errorsBtn) {
          source.errorsBtn.addEventListener("click", () => {
            source.view.errorsOnly = !source.view.errorsOnly;
            entry.search.refreshView(store, id);
          });
        }
        if (source.excludeBtn) {
          source.excludeBtn.addEventListener("click", () => entry.search.toggleExclude(id));
        }
        if (source.searchInput) {
          let timer = 0;
          const apply = () => {
            source.view.query = String(source.searchInput.value || "").trim();
            entry.search.refreshView(store, id);
          };
          /* 边打边搜，但不是每个键都重建一次（重建会清掉选区）—— 与主工作区同一条规矩。 */
          source.searchInput.addEventListener("input", () => {
            clearTimeout(timer);
            timer = setTimeout(apply, 120);
          });
          source.searchInput.addEventListener("keydown", (event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            clearTimeout(timer);
            apply();
          });
        }
        if (source.menuBtn) {
          source.menuBtn.addEventListener("click", () => {
            source.menuOpen = !source.menuOpen;
            if (source.menuOpen) {
              entry.search.closeMenus(store, id);
              entry.search.buildMenu(store, SOURCE_BY_ID[id]);
              scopeMenuIds(source.menu, entry.key);
            }
            refreshControls(entry);
          });
        }
        /* “选项”面板里那些控件的 id 是 `buildMenu()` 按**来源名**现生成的
           （`excludeInput-raw` 这类）—— 不跟着命名空间走就会与主工作区重名。
           面板一建就补上后缀（行流窗口才有面板）。 */
        if (source.menu) {
          entry.search.buildMenu(store, SOURCE_BY_ID[id]);
          scopeMenuIds(source.menu, entry.key);
          entry.search.refreshModuleOptions(source);
        }
        /* 复选框/下拉框不会自动跟着“菜单是否收起”：面板的显示由控件域投影（`menuOpen`）。 */
      }
    }

    /** 菜单/选项面板里现生成的 id 也要带命名空间（否则与主工作区重名）。 */
    function scopeMenuIds(menu, key) {
      if (!menu) return;
      for (const node of Array.from(menu.querySelectorAll("[id]"))) {
        const id = String(node.getAttribute("id") || "");
        if (!id || id.endsWith(`--${key}`)) continue;
        node.setAttribute("id", scopedId(baseIdOf(id), key));
      }
    }

    /** 告诉这一份工作区“它的证据是哪一次会话”（下载链接与统计都按这一路自己算）。 */
    function setEvidence(key, session) {
      const entry = mounted.get(String(key || "").trim());
      if (!entry) return false;
      entry.evidence = session && typeof session === "object" ? session : null;
      refreshControls(entry);
      return true;
    }

    /** 底栏占多高：只量、只写**这一窗**的 `--pane-foot-h`（与阅读偏好域同一口径）。 */
    function syncFootHeight(lookup) {
      const pane = lookup("pane-decoded");
      const foot = lookup("paneFootDecoded");
      if (!pane || !foot) return 0;
      const height = Math.round(foot.offsetHeight);
      const current = parseFloat(pane.style.getPropertyValue("--pane-foot-h"));
      if (!Number.isFinite(current) || Math.abs(current - height) >= 1) {
        pane.style.setProperty("--pane-foot-h", `${height}px`);
      }
      return height;
    }

    /**
     * 告诉这一份工作区“它这一路现在是什么状态、哪个口”（键盘接管与发送都靠它）：
     * 就地改进 `entry.state.observe`（不换引用），然后重画接管标记。
     */
    function setRoute(key, route) {
      const entry = mounted.get(String(key || "").trim());
      if (!entry || !entry.state || !entry.state.observe) return false;
      const target = entry.state.observe;
      if (route && typeof route === "object") Object.assign(target, route);
      if (entry.command) entry.command.renderCapture();
      return true;
    }

    /**
     * “补齐并跳到最新”，只作用于这一路的那一窗：暂停时也照做（视图与模型对齐，暂停状态不变）——
     * 与主工作区的 `jumpToLatest()` 口径相同。
     */
    function jumpLatest(entry, id) {
      const source = entry.store.sources[id];
      if (!source) return;
      entry.domFeature.renderPending(entry.store, id);
      source.followTail = true;
      source.pending = 0;
      if (source.el) source.el.scrollTop = source.el.scrollHeight;
      refreshControls(entry);
    }

    /** 把这一份工作区的状态写回它自己的 DOM：**投影用工作台控件域的真身**，不另写一份。 */
    function refreshControls(entry) {
      if (!entry || !entry.controls) return;
      for (const id of SOURCE_IDS) {
        const source = entry.store.sources[id];
        if (!source) continue;
        /* 还没画出来的行（批处理路径 / 暂停之后）：这一拍补画。
           ⚠️ 必须在这里补：事件路径在 `defer` 时只进模型不碰 DOM（与主工作区一致）。 */
        if (!source.paused && source.lines.length > source.rendered) {
          entry.domFeature.renderPending(entry.store, id);
          if (source.el && source.followTail) source.el.scrollTop = source.el.scrollHeight;
        }
        /* 落后多少行 = 模型行数 − 已画行数（暂停 / 没看过的那部分）。不另立一份计数。 */
        source.pending = Math.max(0, source.lines.length - source.rendered);
      }
      /* 底栏（常驻说明 + 命令输入行）的高低会随内容变：每一轮重量一次，写自己这一窗的变量。 */
      if (entry.dock) entry.dock.apply();
      /* 行内排布（宽度权重 / 标签顺序 / 分隔条显隐）也由这一份的布局引擎算：
         容器重画、窄屏切换、折叠变化都靠这一拍跟上去。 */
      if (entry.layoutApi) entry.layoutApi.applyRowLayout(entry.store);
      entry.controls.updateLogIndicators(entry.store);
    }

    /**
     * 全屏域（已接）：只作用于**这一份**工作区（`root[data-fullscreen]` + CSS）。
     * ⚠️ 没有全局快捷键、不碰主工作区的全屏状态：两份工作区各看各的。
     */
    function wireFullScreen(root) {
      for (const button of Array.from(root.querySelectorAll('[id^="full-"]'))) {
        const pane = button.closest(".log-pane");
        const id = pane ? String(pane.dataset.source || "") : "";
        if (!id) continue;
        button.addEventListener("click", () => {
          const leaving = root.dataset.fullscreen === id;
          if (leaving) delete root.dataset.fullscreen;
          else root.dataset.fullscreen = id;
          button.setAttribute("aria-pressed", leaving ? "false" : "true");
          button.textContent = leaving ? "全屏" : "退出";
        });
      }
    }

    /** 往某一窗推一批行（与主工作区同一条路径：`renderPending`）。
     * ⚠️ 暂停中的那一窗**只进模型不画** —— 冻结的是画面，采集与证据不归这里管。 */
    function pushLines(key, sourceId, lines) {
      const entry = mounted.get(String(key || "").trim());
      if (!entry) return 0;
      const source = entry.store.sources[sourceId];
      if (!source) return 0;
      for (const text of lines) {
        source.lines.push(String(text));
        if (Array.isArray(source.seqs)) source.seqs.push(null);
      }
      const added = source.paused ? 0 : entry.domFeature.renderPending(entry.store, sourceId);
      /* 终端开着时，新到的行也要按终端语义接着回放（它只吃字节流，不吃行节点）。 */
      if (sourceId === "raw" && entry.terminal && entry.terminal.terminalOn()) {
        entry.terminal.termApplyBytes(new TextEncoder().encode(`${lines.join("\n")}\n`));
        entry.terminal.renderTerminalNow();
      }
      refreshControls(entry);
      return added;
    }

    /**
     * 一条行事件直接落到**它那一台**的窗口里（与主工作区同一条路径：先改模型、再 `settle`）。
     * @param {string} instanceId SSE 上的 `instance_id`（不带 `inst-` 前缀）
     */
    function pushInstanceLine(instanceId, sourceId, text, { continuation = false, defer = false } = {}) {
      const id = String(instanceId || "").trim();
      if (!id) return 0;                       // 没有实例号：不编一个“默认设备”出来
      const entry = mounted.get(`inst-${id}`);
      if (!entry) return 0;                    // 这一台没有容器（单设备 / 没在画）
      const source = entry.store.sources[sourceId];
      if (!source) return 0;
      const line = String(text == null ? "" : text);
      /* 续行（一条长行被拆成两次读）：接在**最后一行**上，不另起一行。
         重画走 `renderView`（与主工作区 `continueLine` 同一套：先存滚动位置，不贴尾就还回去）。 */
      if (continuation && source.lines.length) {
        source.lines[source.lines.length - 1] += line;
        if (!source.paused) {
          const keep = source.el ? source.el.scrollTop : 0;
          entry.domFeature.renderView(entry.store, sourceId);
          if (source.el && !source.followTail) source.el.scrollTop = keep;
        }
        refreshControls(entry);
        return 0;
      }
      source.lines.push(line);
      if (Array.isArray(source.seqs)) source.seqs.push(null);
      /* `defer` = 这一批里还有别的行，等下再画（与主工作区分批路径同一口径）。 */
      if (defer) return 0;
      return entry.domFeature.settle(entry.store, sourceId, 1);
    }

    /**
     * 把“这一路最新的行”同步进它的工作区：**按条数增量**（每 2 s 重画一次，整批重推会让
     * 同一行出现 N 次）。
     * ⚠️ 现在只用在**刚立起一份容器时的一次回填**上：实时行由 `pushInstanceLine()` 按事件推送。
     *    以前它是每 2 s 的主路径，但 `app.instanceLines` 是个 400 行的有界缓冲、
     *    `seen` 是水涨船高的条数 —— 到 400 行之后 `all.length <= seen` 永远成立，
     *    于是屏幕永远停在最陈旧的那 400 行。
     */
    function syncLines(key, sourceId, texts) {
      const name = String(key || "").trim();
      const entry = mounted.get(name);
      if (!entry) return 0;
      const all = Array.isArray(texts) ? texts : [];
      const seen = entry.pushed[sourceId] || 0;
      if (all.length <= seen) return 0;
      const added = pushLines(name, sourceId, all.slice(seen));
      entry.pushed[sourceId] = all.length;
      return added;
    }

    /** 这一份工作区的行容器里现在有几个节点（判据用；不做任何隐式计算）。 */
    function lineCount(key, sourceId) {
      const entry = mounted.get(String(key || "").trim());
      const source = entry ? entry.store.sources[sourceId] : null;
      return source && source.el ? source.el.children.length : 0;
    }

    /** 拆掉一份工作区（切走设备时用；不碰主工作区）。 */
    function unmount(key) {
      const name = String(key || "").trim();
      const entry = mounted.get(name);
      if (!entry) return false;
      if (entry.root && entry.root.parentNode) entry.root.parentNode.removeChild(entry.root);
      mounted.delete(name);
      return true;
    }

    function keys() {
      return Array.from(mounted.keys());
    }

    return Object.freeze({
      domFor, lineCount, keys, mount, pushInstanceLine, pushLines, refreshControls, scopedClone,
      setEvidence, setRoute,
      syncLines, unmount,
    });
  }

  /* ⚠️ 组合根是**按裸名**调用工厂的（与其它功能域一致），所以除了命名空间之外
     还要挂一个同名全局 —— 否则 `createDeviceWorkspaceFeature(...)` 是 ReferenceError，
     而它会发生在装配阶段、把整页的后半段一起干掉。 */
  global.createDeviceWorkspaceFeature = createDeviceWorkspaceFeature;
  global.PWFeatureDeviceWorkspace = Object.freeze({ createDeviceWorkspaceFeature });
})(globalThis);
