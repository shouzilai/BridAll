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

  /* 两个窗的“空态说明”（用户 2026-11-22：三窗统一，空的窗只占“标题 + 一行说明”）。
     ⚠️ **「原始串口」不在此列**（用户 2026-11-22 补充口径）：shell 类设备**不会主动发数据**，
        “没有字节”是正常状态，不是“空”。那一窗必须照旧是**完整窗口**（工具栏 + 正文 + 输入行），
        否则用户连命令都没地方敲。空态说明只给两个“确实不该有东西”的窗（阶段卡 / 解码结果）。 */
  const EMPTY_HINTS = {
    stage: "这一台还没有阶段卡：跑一轮受控用例（或在历史里打开一次 run）就会出现",
    decoded: "这里还没有解码结果：走一遍解码步骤之后才会出现",
  };

  /* 会被“空就只占一行”管到的窗。原始串口**永远不缩**（同上：沉默是 shell 设备的正常状态）。 */
  const PINNED_WHEN_EMPTY = ["stage", "decoded"];

  function createDeviceWorkspaceFeature(deps) {
    const { models, state } = deps;
    const { WORKSPACE_ATTR, ID_REF_ATTRS, baseIdOf, scopedId } = models.workspace;
    const { SOURCE_IDS, SOURCE_BY_ID } = models.sources;
    const {
      acceptItem, appendMany, beijingClock, isWatched, lineTime, markRendered, resetView, trimSource,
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
      /* ⚠️ 模板是 `#logGrid` 那个**活的**工作区：它里面已经有行（聚焦那一路的日志）。
         克隆必须把行**清空**再交出去 —— 否则这一台设备的窗口里会静态地长着
         **另一台设备的 2618 行**（真机实测：COM13 / COM10 的容器显示的是 ESP32 的
         `[DHT] Temp…`），而且那些节点不受模型管：不清空就永远停在那儿，
         看着就是“一直在看最陈旧的数据”。行只能由模型（`lines-*` 数组 → renderPending）画。 */
      for (const host of root.querySelectorAll(".log-lines, .term-lines")) host.textContent = "";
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
         搜索和排除由折叠按钮展开，阅读选项常驻窗头。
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
    function mount(template, key, container, { readOnly = false } = {}) {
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
      if (readOnly) {
        for (const node of root.querySelectorAll(".pane-foot, .pane-capture, [id^='pause-'], [id^='terminal-']")) node.remove();
      }
      if (container) container.appendChild(root);
      // 也兼容从其他模式取得的模板。只移动这一路自己的命令框。
      const rawFoot = root.querySelector('[id^="paneFootRaw"]');
      const dock = root.querySelector(".cmd-dock");
      if (rawFoot && dock && dock.parentElement !== rawFoot) rawFoot.appendChild(dock);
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
      /* 合并刷新：`settle` 每来一行就会回调 `updateLogIndicators`，而那个函数要**整份重排**
         （每窗读 computedStyle、底栏高度、控件文案）。每条行都算一次是实打实的卡顿：
         实测 F5 之后要 **6.2 s** 才出画面（回放 2600+ 行，每行一份重排）。
         这里只标个脏，一次跳内最多重算一次。 */
      entry.refreshQueued = false;
      const scheduleRefresh = () => {
        if (entry.refreshQueued) return;
        entry.refreshQueued = true;
        setTimeout(() => { entry.refreshQueued = false; refreshControls(entry); }, 120);
      };
      // 正文不等控件重排。每个实例每帧最多补画一次，后台标签页停帧时由控件刷新兜底。
      entry.lineFrame = null;
      entry.schedule = () => {
        scheduleRefresh();
        if (entry.lineFrame !== null) return;
        entry.lineFrame = requestAnimationFrame(() => {
          entry.lineFrame = null;
          settlePendingLines(entry);
        });
      };
      entry.domFeature = createStoreDomFeature({
        dom,
        groupRaw: () => name.startsWith("inst-"),
        models: {
          SOURCE_BY_ID, acceptItem, beijingClock, isWatched, lineTime, markRendered, resetView,
          trimSource, visibleItem, visibleLineText,
        },
        hooks: {
          applyStageFilter: () => {},
          isAttached: () => true,
          renderTerminalNow: () => entry.terminal.renderTerminalNow(),
          terminalOn: () => entry.terminal.terminalOn(),
          updateLogIndicators: () => scheduleRefresh(),
        },
      });
      /* 这一份的“状态片”：日志 store 与最近操作的窗口是自己的，其余照旧读主状态。 */
      entry.state = childState(store);
      if (readOnly) {
        Object.defineProperties(entry.state, {
          review: { value: null }, viewing: { value: null }, observe: { value: {} },
        });
        entry.state.prefs.folded = { raw: true, decoded: true };
      }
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
          /* 这一份没有页面的几何变量 / 阅读位 / 吸顶：改完只重排这一份的行内布局。
             ⚠️ 三步必须连着做、而且都在**同一帧**里：快照旧高 → 重排 → 钉空态 → 补一个短缩放。
                只挂在那 120 ms 的合并刷新上时，空的窗会先被撑成份额、下一拍再缩回一行，
                用户看到的就是“点开时闪一下”（2026-11-22 实测：点标签后这一窗先到份额高、
                再回 78 px）。 */
          commitLayout: (target) => {
            const before = measurePanes(entry);
            entry.layoutApi.applyRowLayout(target);
            applyEmptyPinning(entry);
            playResize(entry, before);
          },
          edgeWheelTarget: deps.hooks.edgeWheelTarget,
          clearReadingHeight: () => {},
          reapplyReadingPosition: () => {},
          savePrefs: () => {},
          stageBag: () => null,
          storeFor: () => entry.store,
          syncPaneFootHeight: () => {},
          syncPaneViewportBudget: () => {},
          updateLogIndicators: () => scheduleRefresh(),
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
          prepareSelection: entry.domFeature.prepareSelection,
          applyStageFilter: () => {},
          renderTerminalNow: () => entry.terminal.renderTerminalNow(),
          renderView: (target, id) => entry.domFeature.renderView(target, id),
          /* 额外工作区的折叠/条件**不写回主偏好**：两份工作区互不污染。 */
          savePrefs: () => {},
          stageVisibleItems: () => [],
          terminalOn: () => entry.terminal.terminalOn(),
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
      entry.disposeBytes = models.dom.bindRawBytes?.(dom("pane-raw"), () => ({
        source: entry.store.sources.raw, session: entry.evidence?.session_id,
      }));
      if (!readOnly) wireInput(entry, dom);
      wireControls(root, entry);
      /* 两个窗（测试阶段 / 解码日志）有“还没东西”的时候。空着可以，但不许：
         （1）白占一块高度（用户 2026-11-22：“这部分空间为什么要留下来？”）；
         （2）看不出是“没东西”还是“坏了” —— 每扇窗各有一句说明。
         ⚠️ 「原始串口」不参与：shell 设备不主动发数据时窗口看着空，这是**正常**的，
            那一窗保持原来的完整窗口（工具栏 + 正文 + 输入行），既不缩也不加说明。
         ⚠️ 节点由 DOM 域造（`showEmptyHint`）：这一层不许自己 `createElement`，
            否则“第二份工作区复用同一套行渲染”这条边界就破了（卫生判据就盯这句）。
         ⚠️ 空/不空由 `refreshControls()` 每拍按**模型行数**重算：一有数据就恢复按份额分配。 */
      entry.hints = {};
      for (const id of PINNED_WHEN_EMPTY) {
        entry.hints[id] = entry.domFeature.showEmptyHint(entry.dom(`pane-${id}`), EMPTY_HINTS[id]);
      }
      // 新设备沿用筛选偏好，之后逐窗调整只影响这一路。离线并排保留原来的展开行为。
      for (const id of ["raw", "decoded"]) {
        if (entry.store.sources[id]) {
          const folded = (readOnly || name.startsWith("inst-")) && entry.state.prefs.folded[id] !== false;
          entry.search.setFindFolded(entry.store, id, folded, { persist: false });
        }
      }
      mounted.set(name, entry);
      refreshControls(entry);
      return entry;
    }

    function mountReview(template, key, container, sessionId, raw, decoded) {
      const entry = mount(template, key, container, { readOnly: true });
      setEvidence(key, { session_id: sessionId, decoded_lines: decoded.length });
      syncLines(key, "raw", raw);
      syncLines(key, "decoded", decoded);
      const source = entry.store.sources.raw;
      source.el.scrollTop = source.el.scrollHeight;
      return source;
    }

    function wireInput(entry, dom) {
      // 键盘捕获和命令队列只属于这一份实时窗口。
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
      /* 刚立起来这一刻就按这一路的状态定一次可用性：否则要等下一拍 `setRoute()`（≤2 s），
         期间命令框还带着克隆来的旧 `disabled`。 */
      applySendState(entry);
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
      // 直输队列和捕获焦点属于这一台设备。继承主队列会让在途请求代发另一路按键。
      own("terminal", null);
      own("capture", "");
      /* `observe` 给一份**自己的副本**：这一路的“连没连上 / 哪个口”与主工作区可能不同，
         而命令输入域靠它判断能不能敲键、发到哪个实例；其余字段从主快照拷一份。
         ⚠️ 拷出来的对象由调用方通过 `setRoute()` 就地改（不要换引用）。 */
      own("observe", { ...((state && state.observe) || {}) });
      const prefs = (state && state.prefs) || {};
      /* 折叠筛选行是阅读偏好：额外工作区改它不写回主偏好（两份互不污染）。 */
      /* ⚠️ `observe` 那一段也必须拿**自己的副本**：命令底栏的高度/折叠状态存在
         `prefs.observe.cmdCollapsed / cmdHeight` 里。浅拷时它是**同一个对象**，
         于是页面那份把命令行收起来（▲）后，所有容器的命令框一起看不见 —— 看起来就像
         “这一路没有可操作的地方”。容器默认**展开**，尺寸跟页面同一套默认值。 */
      own("prefs", {
        ...prefs,
        folded: { ...(prefs.folded || {}) },
        observe: { ...(prefs.observe || {}), cmdCollapsed: false },
      });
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
            // 继续时由 refreshControls 一次补画并裁剪，停流后也不依赖下一批行。
            refreshControls(entry);
          });
        }
        if (source.tailBtn) source.tailBtn.addEventListener("click", () => jumpLatest(entry, id));
        if (source.pill) source.pill.addEventListener("click", () => jumpLatest(entry, id));
        /* —— 贴尾 / 不贴尾：**只认用户的滚轮**。
           ⚠️ 不能用 scroll 事件反推：我们自己重画/裁剪也会发 scroll，且那一刻 `scrollTop` 是 0
              ⇒ 监听会把 `followTail` 判成 false，之后再也不跟尾、屏幕永远停在最上面
              （用户 2026-11-18 实测的真因）。往上一滚 = 在读旧行 ⇒ 不跟；
              再滚回底部 = 重新开始跟（判定仍是 `setFollowState` 那一份实现）。 */
        if (source.el) {
          let wheelFrame = 0;
          source.el.addEventListener("wheel", (event) => {
            if (event.ctrlKey || !event.deltaY) return;
            const el = source.el;
            const up = event.deltaY < 0;
            if (up && el.scrollHeight > el.clientHeight) setFollowState(store, id, false);
            source.topAnchor = 0;
            // 首帧可能仍是滚动前的位置。上翻不能被这次旧读数判回跟尾。
            cancelAnimationFrame(wheelFrame);
            wheelFrame = requestAnimationFrame(() => {
              wheelFrame = requestAnimationFrame(() => {
                if (!up) setFollowState(store, id, el.scrollTop + el.clientHeight >= el.scrollHeight - 8);
                source.topAnchor = source.followTail ? 0 : el.scrollTop;
              });
            });
          }, { passive: true });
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
            deps.hooks?.refreshFoldButton?.();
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
          const apply = (typed) => {
            /* ⚠️ 用**按键那一刻**读到的值，不在防抖回调里再读一次输入框：
               这 120 ms 里指示器刷新（`updateLogIndicators`，每 120 ms 一次）可能已经把
               输入框按模型回写成旧值，那时再读就等于把用户刚打的字丢掉
               （真浏览器实测：打了 `keep-me`，模型里留下的是更早那条条件）。 */
            source.view.query = String(typed == null ? source.searchInput.value : typed).trim();
            entry.search.refreshView(store, id);
          };
          /* 边打边搜，但不是每个键都重建一次（重建会清掉选区）—— 与主工作区同一条规矩。 */
          source.searchInput.addEventListener("input", () => {
            const typed = source.searchInput.value;
            clearTimeout(timer);
            timer = setTimeout(() => apply(typed), 120);
          });
          source.searchInput.addEventListener("keydown", (event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            clearTimeout(timer);
            apply(source.searchInput.value);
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
      if (entry.evidence?.session_id !== session?.session_id) entry.disposeBytes?.();
      entry.evidence = session && typeof session === "object" ? session : null;
      refreshControls(entry);
      return true;
    }

    /** 底栏占多高：只量、只写**承载它的那一窗**的 `--pane-foot-h`（与阅读偏好域同一口径）。 */
    function syncFootHeight(lookup) {
      const foot = lookup("paneFootRaw");
      /* ⚠️ 按**实际承载底栏的窗格**写变量：容器里底栏挪到了「原始串口」（需求 §4），
         还往「解码日志」上写的话，真正需要避让它高度的 `.log-lines` 一点也拿不到这个数。 */
      const pane = lookup("pane-raw");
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
      applySendState(entry);
      if (entry.command) {
        entry.command.renderCapture();
        entry.command.refreshQuick();
      }
      return true;
    }

    /** 这一份自己的“能不能发字节”。
     *  ⚠️ 以前容器里这几个控件的 `disabled` **是克隆那一刻从模板摸拷过来的**，然后再没人改：
     *     模板当时是“未连接” ⇒ 容器里的命令框永远敲不动（2026-11-22 用户：“无法敲回车回显”）。
     *     页面的启用逻辑在 `server-state.updateButtons()`，它按**页面级 id** 找控件，管不到容器。 */
    function applySendState(entry) {
      if (!entry || !entry.dom) return;
      const connected = String((entry.state.observe && entry.state.observe.state) || "") === "connected";
      const input = entry.dom("observeCmdInput");
      const send = entry.dom("observeCmdSend");
      const mode = entry.dom("observeCmdMode");
      const ending = entry.dom("observeLineEnding");
      if (input) input.disabled = !connected;
      if (send) {
        send.disabled = !connected;
        send.title = connected ? "把输入变成字节发出去（回车也可以）" : "只有「已连接」时才能发送字节";
      }
      /* 容器的这一份只存在「实时观察」这一屏：没有 live/auto 的区分，能发就是能改。 */
      if (mode) mode.disabled = !connected;
      if (ending) ending.disabled = !connected || String(mode && mode.value) === "hex";
    }

    /**
     * “补齐并跳到最新”，只作用于这一路的那一窗：暂停时也照做（视图与模型对齐，暂停状态不变）——
     * 与主工作区的 `jumpToLatest()` 口径相同。
     */
    function jumpLatest(entry, id) {
      const source = entry.store.sources[id];
      if (!source) return;
      // 暂停时 settle 不主动补画，显式跳尾仍需补齐并执行同一套上限裁剪。
      if (source.paused && source.lines.length > source.rendered) {
        const added = entry.domFeature.renderPending(entry.store, id);
        entry.domFeature.settle(entry.store, id, added);
      }
      source.followTail = true;
      source.pending = 0;
      source.topAnchor = 0;
      if (source.el) source.el.scrollTop = source.el.scrollHeight;
      refreshControls(entry);
    }

    /** 把这一份工作区的状态写回它自己的 DOM：**投影用工作台控件域的真身**，不另写一份。 */
    /* 空态钉住：空的窗“不占份额、按内容高”（标题行 + 一行说明）。
       ⚠️ 只作用于 `PINNED_WHEN_EMPTY`（阶段卡 / 解码结果）：**原始串口永远是个完整窗口** ——
          shell 类设备不主动发数据，“没有字节”是正常状态，缩成一行等于把能敲命令的窗口删了。
       ⚠️ 必须能**随时重入**：布局提交、每拍刷新都会调它，状态是幂等的。
       ⚠️ 写三个**长写属性**而不是 `flex` 简写：布局引擎每一拍都会重写 `flexGrow`，
          简写会被长写盖回去（实测计算值从 `0 0 auto` 被改回 `1 0 auto`，钉住时有时无）。 */
    function applyEmptyPinning(entry) {
      /* 先把不该钉的窗恢复原样：万一以前钉过（旧版本/旧状态），这里一次清干净。 */
      for (const id of ["stage", "raw", "decoded"]) {
        if (PINNED_WHEN_EMPTY.includes(id)) continue;
        const source = entry.store.sources[id];
        if (!source || !source.pane || !source.emptyPinned) continue;
        source.pane.style.flexGrow = "";
        source.pane.style.flexShrink = "";
        source.pane.style.flexBasis = "";
        source.emptyPinned = false;
      }
      for (const id of PINNED_WHEN_EMPTY) {
        const source = entry.store.sources[id];
        if (!source || !source.pane) continue;
        const empty = !(source.lines ? source.lines.length : 0);
        const hint = entry.hints && entry.hints[id];
        if (hint) hint.hidden = !empty;
        const expanded = source.pane.dataset.collapsed !== "1";
        if (empty && expanded) {
          /* `0 0 auto` = 不占份额、不压缩、按内容高。只写 flexGrow/flexBasis 时仍会被
             flex-shrink 压到装不下那句说明。 */
          source.pane.style.flexGrow = "0";
          source.pane.style.flexShrink = "0";
          source.pane.style.flexBasis = "auto";
          source.emptyPinned = true;
        } else if (source.emptyPinned) {
          source.pane.style.flexGrow = "";
          source.pane.style.flexShrink = "";
          source.pane.style.flexBasis = "";
          source.emptyPinned = false;
        }
      }
    }

    /* 折叠 / 展开时给一次**短促的缩放**（FLIP：先按“旧高/新高”缩起，再放回 1）。
       目的：把一个“突然弹开又缩回”的突变变成看得懂的动作，而不是闪一下。
       ⚠️ 纯视觉：布局早就是终态，动画期间不写任何布局属性 ⇒ 不和 2 s 刷新抢写。
       ⚠️ 尊重 `prefers-reduced-motion`；页面不可见（隐藏标签）时不播，也不放大失真。 */
    function measurePanes(entry) {
      const out = {};
      for (const id of ["stage", "raw", "decoded"]) {
        const source = entry.store.sources[id];
        out[id] = source && source.pane
          ? { h: source.pane.getBoundingClientRect().height }
          : null;
      }
      return out;
    }

    function playResize(entry, before) {
      if (!before || document.hidden) return;
      if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      for (const id of ["stage", "raw", "decoded"]) {
        const source = entry.store.sources[id];
        const old = before[id];
        if (!source || !source.pane || !old || old.h < 8) continue;
        const pane = source.pane;
        const now = pane.getBoundingClientRect().height;
        if (!(now > 0.5)) continue;                 /* 收成了标签 / 被隐藏：没有可缩的对象 */
        const ratio = old.h / now;
        if (Math.abs(ratio - 1) < 0.06) continue;    /* 高度没实质变化：不值得动 */
        if (ratio > 3.2 || ratio < 0.32) continue;   /* 首帧 / 尺寸未知：不放大成离谱的比 */
        if (typeof pane.animate !== "function") continue;
        pane.style.transformOrigin = "top";
        pane.animate(
          [{ transform: "scaleY(" + ratio.toFixed(4) + ")" }, { transform: "scaleY(1)" }],
          { duration: 160, easing: "cubic-bezier(0.22, 0.8, 0.28, 1)" },
        );
      }
    }

    function settlePendingLines(entry) {
      for (const id of SOURCE_IDS) {
        const source = entry.store.sources[id];
        // 与暂停恢复共用 settle，确保追加、裁剪和跟尾一起完成。
        if (source && !source.paused && source.lines.length > source.rendered) {
          entry.domFeature.settle(entry.store, id, source.lines.length - source.rendered);
        }
      }
    }

    function refreshControls(entry) {
      if (!entry || !entry.controls) return;
      settlePendingLines(entry);
      for (const id of SOURCE_IDS) {
        const source = entry.store.sources[id];
        if (!source) continue;
        /* 跟尾的窗**每一拍都重新贴一次底**：三屏共用一份 DOM，切屏/重画期间这一份会被
           `display: none` 一段时间，而浏览器会把隐藏元素的 `scrollTop` 归零 ——
           回到可见之后没人再写过滚动位置，看起来就是“一直停在第 0 行 / 被顶到最上面”。
           只动**自己声明在跟尾**的那几窗，用户滚上去读旧行的一行都不碰。 */
        if (source.followTail && !source.paused && source.el) {
          const el = source.el;
          if (el.scrollHeight - el.scrollTop - el.clientHeight > 8) el.scrollTop = el.scrollHeight;
        } else if (source.topAnchor > 8 && source.el
          && source.el.scrollTop <= 8 && source.el.scrollHeight > source.el.clientHeight + 8) {
          /* 读旧行的窗：位置被归一后**放回去**。
             ⚠️ 实测（2026-11-18）：这一份会被**短暂隐藏/重排**（三屏共用 DOM + 每 2 s 重排），
                浏览器自己会把 `scrollTop` 归零，而且**不经任何 JS 赋值**（写钩子抓不到）。
                不自己记一个锚点，用户就只能看着“每 2 s 被顶回最上面”。 */
          source.el.scrollTop = Math.min(source.topAnchor, source.el.scrollHeight);
        }
        /* 落后多少行 = 模型行数 − 已画行数（暂停 / 没看过的那部分）。不另立一份计数。 */
        source.pending = Math.max(0, source.lines.length - source.rendered);
      }
      /* 底栏（常驻说明 + 命令输入行）的高低会随内容变：每一轮重量一次，写自己这一窗的变量。 */
      if (entry.dock) entry.dock.apply();
      /* 行内排布（宽度权重 / 标签顺序 / 分隔条显隐）也由这一份的布局引擎算：
         容器重画、窄屏切换、折叠变化都靠这一拍跟上去。
         ⚠️ 空态钉住必须在 `applyRowLayout` **之后**（引擎每一拍都会重写 `flexGrow`），
            两者之间不能隔着 await / 定时器 —— 隔开就是“先撑开、再缩回”的一次闪烁。 */
      const before = measurePanes(entry);
      if (entry.layoutApi) entry.layoutApi.applyRowLayout(entry.store);
      applyEmptyPinning(entry);
      playResize(entry, before);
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
      appendMany(entry.store, sourceId, lines);
      const added = source.paused ? 0 : entry.domFeature.renderPending(entry.store, sourceId);
      /* 回填（或用户点了跳尾）之后要**真的停在尾巴上**：`renderPending` 只追加节点、
         不动滚动位置，回填完 `scrollTop` 还是 0 —— 接着来的第一行就“不在底部”，
         于是从此再也不跟尾（F5 之后一直停在最旧那一行，用户 2026-11-18 实测）。 */
      if (source.el && source.followTail) source.el.scrollTop = source.el.scrollHeight;
      /* 终端开着时，新到的行也要按终端语义接着回放（它只吃字节流，不吃行节点）。 */
      if (sourceId === "raw" && entry.terminal && entry.terminal.terminalOn()) {
        entry.terminal.backfillTerminalRows();
      }
      refreshControls(entry);
      return added;
    }

    /**
     * 一条行事件直接落到**它那一台**的窗口里（与主工作区同一条路径：先改模型、再 `settle`）。
     * @param {string} instanceId SSE 上的 `instance_id`（不带 `inst-` 前缀）
     * ⚠️ `defer` 保留在签名里（调用方会传）但**不再参与判断**：新行一律只进模型、标脏，
     *    按帧合并渲染，避免逐行裁剪让回放变成 O(n²)。
     */
    function pushInstanceLine(instanceId, sourceId, text, { continuation = false, ts, lineNo } = {}) {
      const id = String(instanceId || "").trim();
      if (!id) return 0;                       // 没有实例号：不编一个“默认设备”出来
      const entry = mounted.get(`inst-${id}`);
      if (!entry) return 0;                    // 这一台没有容器（单设备 / 没在画）
      const source = entry.store.sources[sourceId];
      if (!source) return 0;
      const line = String(text == null ? "" : text);
      /* 跟不跟尾**只认用户自己表达过的意思**（`source.followTail`）：
         · 滚轮往上 ⇒ 用户在读旧行，不跟（见 `wireControls` 里那个 wheel 监听）；
         · 滚到底 / 点「跳尾」 ⇒ 重新跟；
         · 什么都不说 ⇒ 继续跟。
         ⚠️ 绝不能在追加前用“现在在不在底部”另算一次：重画/裁剪本身会把 `scrollTop`
            打回 0，于是每一次都判成“用户滚上去了” ⇒ 一路停在最上面（用户 2026-11-18 实测）。 */
      const follow = source.followTail !== false;
      /* 续行（一条长行被拆成两次读）：接在**最后一行**上，不另起一行。
         ⚠️ 这里**只改那一行**，不再 `renderView()` 整体重画。以前每来一条续行就把整窗
            清空重画（5000 行级别），屏幕上就是“一有数据就顶一下”，而且清空那一刻
            `scrollTop` 归零、`followTail` 跟着被判成 false ⇒ 从此再也不跟尾
            （用户 2026-11-18 实测：滚到底也被顶回最上面）。
         重画用的还是同一个行渲染原语（`appendLineBody`，与 `buildLineNode` 同一份）。
         有筛选条件时那一行可能根本不在 DOM 里，这时退回整体重画（条件变了本来就该重算）。 */
      if (continuation && source.lines.length) {
        const index = source.lines.length - 1;
        source.lines[index] += line;
        const absolute = source.baseIndex + index;
        if (ts && !source.times.has(absolute)) source.times.set(absolute, ts);
        if (!source.paused) {
          setFollowState(entry.store, sourceId, follow);
          const el = source.el;
          const last = el?.lastElementChild;
          const lastNode = last?.classList.contains("log-block") ? last.lastElementChild : last;
          const plainView = !source.view.query && !source.view.exclude && !source.view.errorsOnly
            && source.view.level === "all" && source.view.module === "all";
          const nodeIsThisLine = Boolean(lastNode)
            && String(lastNode.dataset.src) === String(source.baseIndex + index);
          if (plainView && nodeIsThisLine) {
            entry.domFeature.appendLineBody(lastNode, source.lines[index], null);
            const time = entry.domFeature.lineTimeLabel(source, absolute, source.lines[index]);
            if (time) lastNode.dataset.time = `${time} `;
          } else if (!plainView) {
            const keep = el ? el.scrollTop : 0;
            entry.domFeature.renderView(entry.store, sourceId);
            if (el) el.scrollTop = follow ? el.scrollHeight : keep;
          }
          if (el && follow) el.scrollTop = el.scrollHeight;
        }
        refreshControls(entry);
        return 0;
      }
      appendMany(entry.store, sourceId, [{ text: line, ts, lineNo }]);
      /* ⚠️ 新行**不在这里逐行 settle**。
         `settle` 里带裁剪：每来一行就把 5000 元素的 `lines` 数组 `splice` 一下、
         再扫一遍 DOM 删最旧的节点 —— 回放 N 行就是 O(N²)（实测：接上页面时回放 2600 行
         要把主线程堵 6.4 s，而 `domInteractive` 只有 161 ms，服务端 `/api/state` 才 48 ms）。
         同一帧到达的新行合在一起裁剪、渲染和贴尾。 */
      entry.schedule();
      return 0;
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
      return source?.el?.querySelectorAll(".log-line").length || 0;
    }

    /** 拆掉一份工作区（切走设备时用；不碰主工作区）。 */
    function unmount(key) {
      const name = String(key || "").trim();
      const entry = mounted.get(name);
      if (!entry) return false;
      if (entry.lineFrame !== null) cancelAnimationFrame(entry.lineFrame);
      entry.disposeBytes?.();
      entry.command?.disposeQuick();
      entry.domFeature.disposeRawWindow();
      if (entry.root && entry.root.parentNode) entry.root.parentNode.removeChild(entry.root);
      mounted.delete(name);
      return true;
    }

    function liveFinds() {
      const finds = [];
      if (state.mode !== "live") return finds;
      for (const entry of mounted.values()) {
        if (!entry.root.closest("#deviceStages:not([hidden])")) continue;
        for (const id of ["raw", "decoded"]) {
          if (entry.store.sources[id]?.findRow) finds.push({ entry, id });
        }
      }
      return finds;
    }

    function allLiveFindsFolded() {
      const finds = liveFinds();
      return finds.length ? finds.every(({ entry, id }) => entry.store.sources[id].view.folded) : null;
    }

    function setLiveFindsFolded(folded) {
      for (const { entry, id } of liveFinds()) {
        entry.search.setFindFolded(entry.store, id, folded, { persist: false });
      }
    }

    function feedTerminal(event) {
      const entry = mounted.get(`inst-${event.instance_id}`);
      if (entry) entry.terminal.termFeedEvent(event, entry.store);
    }

    function keys() {
      return Array.from(mounted.keys());
    }

    return Object.freeze({
      domFor, lineCount, keys, mount, pushInstanceLine, pushLines, refreshControls, scopedClone,
      allLiveFindsFolded, feedTerminal, setEvidence, setLiveFindsFolded, setRoute,
      mountReview, syncLines, unmount,
    });
  }

  /* ⚠️ 组合根是**按裸名**调用工厂的（与其它功能域一致），所以除了命名空间之外
     还要挂一个同名全局 —— 否则 `createDeviceWorkspaceFeature(...)` 是 ReferenceError，
     而它会发生在装配阶段、把整页的后半段一起干掉。 */
  global.createDeviceWorkspaceFeature = createDeviceWorkspaceFeature;
  global.PWFeatureDeviceWorkspace = Object.freeze({ createDeviceWorkspaceFeature });
})(globalThis);
