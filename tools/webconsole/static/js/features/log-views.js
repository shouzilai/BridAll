/* 三个模式各一份四窗内容：自动验证 / 实时观察 / 离线诊断 **各自**持有一份 sources 表。
 *
 * ⚠️ 关键做法：三个模式各有一份 `sources` 表，但四窗只有**一个** store 对象（`attachedLog`，
 * 它仍在组合根里 —— 四窗接线在启动时就把它捕获了），切模式只换它挂的 `sources`。为什么不是
 * 三个 store 对象：四窗的拖拽/折叠/搜索/下载那一大堆接线在启动时就把 store **捕获**了（一次），
 * 而那些处理函数里每次都是 `store.sources[id]` 取值 —— 换表之后它们自动跟着当前模式走，
 * 一行都不用改；换对象的话每一处闭包都得改成「调用时再取」。
 *
 * ⇒ 因此只一条规矩：**不要在一开始把 `source` 对象单独存起来**（存 id，用时再取）。
 *
 * ⚠️ DOM 只有一份（四个窗口的节点、按钮、输入框），三个模式**共用**这些引用（`shareDomRefs()`
 * 把它们分给每一份）；所以只有「贴在窗口上的那一份」允许碰 DOM，而正在收数据的那一份如果不在
 * 眼前，就只进模型（切回去再画）—— 「一边把实时观察存下来、一边分析离线包」靠的就是这一条。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createLogViewsFeature()` 显式接收。
 * ⚠️ `app` 的字面量里就要 `createLogViews()` ⇒ 本域在 `app` 之前装配，对 `app` 的读一律
 *    走 `state()`（延迟取，撞不到 TDZ）。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createLogViewsFeature(deps) {
    const { state, models, hooks } = deps;
    const { MODE_IDS, createLogStore } = models;
    const { logStore } = hooks;

function createLogView(mode) {
  const sources = createLogStore().sources;
  return {
    mode,
    sources,
    /* 后台写入用的外壳：模型函数只认 `store.sources[id]`，给它套一层就能用同一批函数，
     * 而它与 `attachedLog` **不同一个对象** ⇒ 自动不落 DOM。 */
    shell: { sources },
    viewing: null,       // 这一屏在看的 run（只有自动验证会用到）
    review: null,        // 这一屏在回看的会话（只有离线诊断会用到）
    artifactsMeta: [],   // 这一屏可搜的产物（全文件搜索的下拉框）
    windowContract: null,
    /* ：这一次 run **自己**声明的能力表（`manifest.capabilities`，九项）。
     * 需求 §2 要“历史 run 按其 manifest 中的能力回放” ⇒ 这一屏的能力只能来自**这一次 run**，
     * 不能借用实时观察那次会话的（拿别的对象的能力判这一屏，就会把 A 的原因贴在 B 的脸上）。 */
    capabilities: null,
  };
}

function createLogViews() {
  const out = {};
  for (const id of MODE_IDS) out[id] = createLogView(id);
  return out;
}

function viewFor(mode) {
  return state().views[mode] || state().views.auto;
}

/** 某一屏的阶段卡（按需创建）。传 `view` 而不是模式名：写法与 `attachedViewOf()` 一致
 *（用**那一份 view 对象**认人，不看 `app.mode` —— 换屏那一瞬间两者会不一致）。
 * 返回 `{ rows: Map, seen: bool, note: string }`。 */
function stageBag(view = attachedView()) {
  const key = view && MODE_IDS.includes(view.mode) ? view.mode : "auto";
  if (!state().stages[key]) {
    state().stages[key] = { rows: new Map(), seen: false, note: "", conclusion: "", batchId: "" };
  }
  return state().stages[key];
}

/* 贴在四个窗口上的那一份。
 * ⚠️ 按 `attachedLog.sources` 的**身份**判断，**不看 `app.mode`** —— `setMode()` 会先把
 * `app.mode` 改掉、再重画四个窗口，那一瞬间两者不一致（踩过一次：换模式时
 * “刚离开的那一份”算成了新那一份，滚动位置存到了错的地方）。 */
function attachedViewOf(store) {
  const sources = store && store.sources;
  for (const id of MODE_IDS) {
    if (state().views[id].sources === sources) return state().views[id];
  }
  return state().views.auto;
}

function attachedView() {
  return attachedViewOf(logStore());
}


/* 往某一份**模型**写：它正好贴在窗口上就给那个 store（于是同时落 DOM），
 * 否则给它的外壳（只进模型，切回去才画）。 */
function storeFor(view) {
  return view === attachedView() ? logStore() : view.shell;
}

/* 正在收数据的那一份（SSE 的行事件按它路由）。 */
function receivingView() {
  return viewFor(state().receivingMode || "auto");
}

function receivingStore() {
  return storeFor(receivingView());
}

    return Object.freeze({
      attachedView, attachedViewOf, createLogView, createLogViews, receivingStore, receivingView,
      stageBag, storeFor, viewFor,
    });
  }

  global.PWFeatureLogViews = Object.freeze({ createLogViewsFeature });
})(globalThis);
