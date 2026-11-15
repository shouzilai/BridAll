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
    const { models } = deps;
    const { WORKSPACE_ATTR, ID_REF_ATTRS, scopedId } = models.workspace;
    const { SOURCE_IDS, SOURCE_BY_ID } = models.sources;
    const {
      acceptItem, beijingClock, isWatched, lineTime, markRendered, resetView, trimSource,
      visibleItem, visibleLineText,
    } = models.log;
    const { createLogStore, setPaused } = models.store;
    const { createStoreDomFeature } = models.dom;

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
      /* ⚠️ 没接的功能域**连节点都不要克隆**：菜单/筛选行/结果层里全是表单控件，
         克隆一份就等于第二套同名的输入框与菜单，事件与状态会互相干扰
         （实测：主工作区的「文本排除」输入框就此失灵）。 */
      for (const part of root.querySelectorAll(
        ".pane-menu, .pane-find, .pane-notice, .result-layer, .pane-capture, .pane-foot",
      )) {
        part.remove();
      }
      /* 工具栏里只留**已接的域**：暂停/跳尾（由 `wireControls()` 一个窗一个窗接）。
         终端视图、向前加载、下载、统计还没接 —— 不摆点了没反应的控件。 */
      for (const part of Array.from(root.querySelectorAll(
        '.pane-tools > :not([id^="pause-"]):not([id^="tail-"])',
      ))) {
        part.remove();
      }
      /* 测试阶段那一窗是**卡片**（没有“行”），它的暂停/药丸/跳尾属于卡片域，本轮不接。 */
      for (const part of Array.from(root.querySelectorAll(
        '[id^="pause-stage"], [id^="tail-stage"], [id^="pending-stage"]',
      ))) {
        part.remove();
      }
      /* 已接的域：**全屏**（只作用于这一份工作区自己）。其余 `.fold-ico`（收起筛选行）
         等未接的一律不克隆 —— 没接的控件不摆。 */
      for (const button of Array.from(root.querySelectorAll(".fold-ico"))) {
        if (!String(button.id || "").startsWith("full-")) button.remove();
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
      if (container) container.appendChild(root);
      const store = createLogStore();
      const dom = domFor(name);
      for (const id of SOURCE_IDS) {
        const source = store.sources[id];
        if (!source) continue;
        source.el = dom(`lines-${id}`);
        source.pane = dom(`pane-${id}`);
        /* 已接的域：暂停 / 跳尾 / 未读药丸（都是**行流**窗口才有的控件）。 */
        source.pauseBtn = dom(`pause-${id}`);
        source.tailBtn = dom(`tail-${id}`);
        source.pill = dom(`pending-${id}`);
        source.pillCount = dom(`pendingCount-${id}`);
      }
      const domFeature = createStoreDomFeature({
        dom,
        models: {
          SOURCE_BY_ID, acceptItem, beijingClock, isWatched, lineTime, markRendered, resetView,
          trimSource, visibleItem, visibleLineText,
        },
        hooks: {
          /* 这一份工作区只画行：终端视图、阶段卡片与指示器属于各自的功能域（另行接入）。 */
          applyStageFilter: () => {},
          isAttached: () => true,
          renderTerminalNow: () => {},
          terminalOn: () => false,
          updateLogIndicators: () => {},
        },
      });
      const entry = { key: name, root, store, dom, domFeature, pushed: {} };
      wireControls(root, entry);
      mounted.set(name, entry);
      refreshControls(entry);
      return entry;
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
      }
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

    /** 把“冻结了多少行”“暂停还是继续”这类状态写回这一份工作区自己的按钮与药丸。 */
    function refreshControls(entry) {
      for (const id of SOURCE_IDS) {
        const source = entry.store.sources[id];
        if (!source) continue;
        if (source.pauseBtn) {
          source.pauseBtn.setAttribute("aria-pressed", source.paused ? "true" : "false");
          source.pauseBtn.textContent = source.paused ? "继续" : "暂停";
          source.pauseBtn.title = source.paused
            ? "这一路已冻结：采集与证据落盘仍在继续。点“继续”按原顺序补齐冻结期间到达的行"
            : "只冻结这一路的画面：采集与证据落盘继续。暂停期间到达的行一行都不会丢";
        }
        /* 落后多少行是**算出来的**（模型行数 − 已画行数），不另立一份计数。 */
        const behind = Math.max(0, source.lines.length - source.rendered);
        if (source.pillCount) source.pillCount.textContent = String(behind);
        if (source.pill) {
          source.pill.hidden = behind === 0;
          const label = SOURCE_BY_ID[id] ? SOURCE_BY_ID[id].label : id;
          source.pill.title = `${label}：${behind} 行还没显示（点一下补齐并跳到最新）`;
        }
      }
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
      refreshControls(entry);
      return added;
    }

    /**
     * 把“这一路最新的行”同步进它的工作区：**按条数增量**（每 2 s 重画一次，整批重推会让
     * 同一行出现 N 次）。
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
      domFor, lineCount, keys, mount, pushLines, refreshControls, scopedClone, syncLines, unmount,
    });
  }

  /* ⚠️ 组合根是**按裸名**调用工厂的（与其它功能域一致），所以除了命名空间之外
     还要挂一个同名全局 —— 否则 `createDeviceWorkspaceFeature(...)` 是 ReferenceError，
     而它会发生在装配阶段、把整页的后半段一起干掉。 */
  global.createDeviceWorkspaceFeature = createDeviceWorkspaceFeature;
  global.PWFeatureDeviceWorkspace = Object.freeze({ createDeviceWorkspaceFeature });
})(globalThis);
