/* 每设备一份工作区（MULTIOBS-001 / 并排）：把**同一套窗口**再实例化一份。
 *
 * 需求 §4 要求“复用现有窗口实现，不另写简化版”⇒ 第二份工作区必须是
 * **同一份代码 + 另一份 DOM + 另一份 store**：
 *
 * - DOM：`js/model/workspace-dom.js` 负责命名空间（默认工作区 id 不变，额外工作区加 `--<key>`）；
 * - store：`PWModelLogStore.createLogStore()`（每个窗口一份 view 状态，这里再要一份）；
 * - 渲染：`PWFeatureStoreDom.createStoreDomFeature()`（行节点、追加、裁剪、贴尾，全是现成的）。
 *
 * ⚠️ 这一层**只负责“把一份工作区立起来并把行画进去”**。工具栏上的搜索/筛选/暂停/全屏
 * 等控件按域逐个接（每个域都要自己的 store + 自己的 dom）—— 在那之前调用方**不要**把
 * 这一份挂到可见位置，否则用户会看到一排点了没反应的按钮。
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
    const { createLogStore } = models.store;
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
      /* ⚠️ 还没接的功能域**不显示按钮**：一排点了没反应的控件比没有更糟。
         按域接入一个就把它放出来（`data-stage` 由调用方决定是 preview 还是 live）。 */
      root.dataset.stage = "preview";
      for (const part of root.querySelectorAll(".pane-tools, .pane-find")) {
        part.setAttribute("hidden", "");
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
      if (existing) return existing;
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
      const entry = { key: name, root, store, dom, domFeature };
      mounted.set(name, entry);
      return entry;
    }

    /** 往某一窗推一批行（与主工作区同一条路径：`renderPending`）。 */
    function pushLines(key, sourceId, lines) {
      const entry = mounted.get(String(key || "").trim());
      if (!entry) return 0;
      const source = entry.store.sources[sourceId];
      if (!source) return 0;
      for (const text of lines) {
        source.lines.push(String(text));
        if (Array.isArray(source.seqs)) source.seqs.push(null);
      }
      return entry.domFeature.renderPending(entry.store, sourceId);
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

    return Object.freeze({ domFor, lineCount, keys, mount, pushLines, scopedClone, unmount });
  }

  global.PWFeatureDeviceWorkspace = Object.freeze({ createDeviceWorkspaceFeature });
})(globalThis);
