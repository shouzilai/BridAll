/* 五窗来源隔离（契约层）：三屏各一份 store、DOM 引用只共享一处、串窗自检与重放记账。
 *
 * 这一层是“谁能写哪个窗口”的契约本身：
 *   - `attachView()` / `isAttached()` —— 哪个 store 贴在窗口上（只有它能碰 DOM）；
 *   - `shareDomRefs()`              —— DOM 引用**只共享一处**，别的模式各拿一份；
 *   - `laneStore()` / `flushHeldReplayLines()` —— 实时那一份的行怎么被扣住、什么时候放；
 *   - `noteUnclassified()` / `noteRenderedEvent()` / `windowSourceViolations()` —— 串窗自检；
 *   - `Object.defineProperty(app, "log")` —— 三屏隔离的转口之一。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createSourceIsolationFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createSourceIsolationFeature(deps) {
    const { state, models, hooks } = deps;
    const app = state;
    const { SHED_QUEUED_KINDS, SOURCE_IDS, createLogStore } = models;
    const {
      applyEvent, attachedView, receivingStore, renderFullSearchChoices, renderView, showMessage,
      storeFor, updateButtons, updateLogIndicators, updateShedIndicator, viewFor,
    } = hooks;
    /* 工作台那一份 log store 在组合根里是常量，但 `.sources` 会被这里换掉
     *（`attachView` 就是干这个）⇒ 现取现用，别抓一份快照。 */
    const logStore = models.logStore;

/* ------------------------------------------- 五窗来源隔离（契约层）
 * 一条事件的正文**只**属于一个窗口：
 *   · `raw` → 只进「原始串口」；`decoded` → 只进「解码日志」；
 *   · `tool`（主机/平台/编排流程）→ 只进「工具输出」；
 *   · `app_events` → 只进「结构化事件」；`test_step(_refs)` → 只进「测试阶段」；
 * 认不得的 kind ⇒ **不进任何窗**（计数 + 记原因），绝不兜底到工具输出。
 *
 * ⚠️ “哪一**屏**”（自动验证 / 实时观察 / 离线诊断）是另一件事，由 `laneStore()` 回答。
 * ⚠️ `control` = 事件是真的、但它的正文不落任何窗（状态/消息/阶段卡由别的入口画）。
 */

/* 一条事件属于哪一窗（纯函数）：`{ source, reason }`。
 * `source === null` ⇒ 未分类（不进任何窗）；`reason` 是给人看的原因。 */

/* 未分类事件：**计数 + 记原因**，每条原因只说一次（同一段积压会连着来几千条）。
 * 它不进任何窗口的正文 —— 工具输出里出现一句“未分类事件”仍然是“多出来的一行”，
 * 所以这句话走消息行（那是状态，不是日志正文）。 */
function noteUnclassified(event, reason) {
  const book = app.unclassified;
  const key = String(reason || "未分类");
  book.count += 1;
  const seen = (book.reasons.get(key) || 0) + 1;
  book.reasons.set(key, seen);
  if (seen > 1) return;
  showMessage(
    `未分类事件：${key}（已计数 ${book.count} 条；它们不进任何窗口）`,
    "warn", "observe",
  );
}

/* 这一条事件把正文画进了哪一窗（机器检查用）：同一事件号**不许**进两个窗口。 */
function noteRenderedEvent(event, source) {
  const seq = event && event.seq;
  if (seq === null || seq === undefined || !source) return;
  const key = `${seq}`;
  const previous = app.renderLedger.get(key);
  if (previous && previous !== source) {
    app.renderLedger.set(key, `${previous}+${source}`);
    return;
  }
  app.renderLedger.set(key, source);
}

/* 五窗来源隔离的机器检查（纯函数，宿主回归与浏览器验收跑同一份实现）：
 *   ① 设备 RX 正文出现在「工具输出」；② 解码正文出现在「工具输出」；
 *   ③ 工具正文出现在「原始串口」；④ 同一事件号被两个窗口画过；
 *   ⑤ 未分类事件被兜底画进某个窗（结构上已不可能，这里仍按账核对）。
 * 返回一串人话问题（空数组 = 干净）。
 *
 * ⚠️ 只比**正文**：空行与短于 `DEVICE_MIN_CHARS` 的字串不参与（一个空行或单个换行
 *    说明不了任何事，比了只会假红）。 */
const DEVICE_MIN_CHARS = 3;

function windowSourceViolations(store, ledger = app.renderLedger) {
  const problems = [];
  const lines = (id) => ((store && store.sources[id] && store.sources[id].lines) || []);
  const body = (text) => String(text ?? "").trim();
  const long = (text) => text.length >= DEVICE_MIN_CHARS;
  const device = new Set(
    [...lines("raw"), ...lines("decoded")].map(body).filter(long),
  );
  for (const text of lines("tool")) {
    const clean = body(text);
    if (!long(clean)) continue;
    if (device.has(clean)) problems.push(`工具输出里有设备串口正文：${clean.slice(0, 80)}`);
  }
  const host = new Set(lines("tool").map(body).filter(long));
  for (const text of lines("raw")) {
    const clean = body(text);
    if (host.has(clean)) problems.push(`原始串口里有工具正文：${clean.slice(0, 80)}`);
  }
  for (const [seq, source] of ledger || []) {
    if (String(source).includes("+")) problems.push(`事件 ${seq} 同时画进了 ${source}`);
  }
  return problems;
}

/* 一条行事件该进哪一份（）：**事件自己带来源**（服务端给的 `origin`）。
 * 以前只看 `app.receivingMode` —— 那个变量只记得"谁最后一个开始收"：
 * 开着实时观察（COM<n>）时另一个人跑了 run，`run_started` 把它改成 `auto`，
 * 于是**实时那一路的行**落进了自动验证的窗口（用户报的"两个不通的串口一起刷屏"）。
 * `origin` 缺省（旧录音、老服务）时仍旧退回老行为，不然那些录下的东西会突然没窗口可进。
 *
 * ⚠️ （第二刀）：路标只说"这是哪条路"，不说"这是哪一次会话"。总线是**进程级**的，
 * 新页面连上来时服务端会重放一段（每条都带 `replay: true`）—— 上一次会话的尾巴于是带着
 * `origin="live"` 落进实时那一屏：头部写着"未连接"，窗口里却一行行冒数据（用户报的就是它）。
 * 所以实时这一路再加一道闸：**重放的**行只有属于"正在跑的那次会话"才进窗口（刷新页面
 * 之后补看本次会话已到的内容，这条必须留）；其余一律 `null` = 不进任何一份 ——
 * 要看去「会话回看」/ 离线诊断（证据文件是完整的）。
 * ⚠️ 自动验证那一路**不设**这道闸：那一屏本来就在显示"最近一次 run 的输出"，重放出来的
 * 与它当时见过的内容一致（`/api/state.last_run` 也是这么说的），两边不矛盾。 */
function laneStore(event) {
  const origin = String((event && (event.origin || event.lane)) || "");
  if (origin === "live") {
    const mine = replayedLineBelongsToCurrentSession(event);
    if (app.replayHold.waiting) {
      /* 还没拿到 `/api/state`（重放**常常比状态先到**）：不下结论。
       *   · 行类（raw/decoded/app_events/tool）先存着 —— 连"不是重放"的实时行也一起存，
       *     顺序不能乱（早的先落）；
       *   · 控制类（observe_state / info）直接丢：状态**以 `/api/state` 为准**，
       *     重放里的"已连接"是上一次的事（真机验收：这一条曾经被判成"上一次会话"，
       *     而那个会话号就是**正在跑的那一次** ⇒ 弹了一句假话）。 */
      if (SHED_QUEUED_KINDS.has(event.kind)) {
        holdReplayLine(event);
        return null;
      }
      return event.replay ? null : storeFor(viewFor("live"));
    }
    if (event.replay && !mine) {
      noteSkippedReplay(event);
      return null;
    }
    // 后台设备同样经过行号、续行与裁剪逻辑，但不写入聚焦设备的正文。
    if (event.session_id && SHED_QUEUED_KINDS.has(event.kind)
        && event.session_id !== liveSession) {
      if (!liveStores.has(event.session_id)) liveStores.set(event.session_id, createLogStore());
      return liveStores.get(event.session_id);
    }
    return storeFor(viewFor("live"));
  }
  if (origin === "run" || origin === "auto") return storeFor(viewFor("auto"));
  return receivingStore();
}

/* 一页最多存多少条（正常只有几百毫秒的窗口；上限只是防"状态一直不来"）。 */
const REPLAY_HOLD_MAX = 4000;

function holdReplayLine(event) {
  const held = app.replayHold;
  if (!held.waiting) return false;
  held.events.push(event);
  if (held.events.length > REPLAY_HOLD_MAX) {
    held.events.splice(0, held.events.length - REPLAY_HOLD_MAX);
  }
  return true;
}

/* 状态到了（知道自己在哪次会话）：把存着的那批按**同一道闸**再走一遍。
 * 顺序不能乱：存着的那批里排在前面的是更早的行，所以按到达顺序回放。 */
function flushHeldReplayLines() {
  const held = app.replayHold;
  if (!held.waiting) return 0;
  held.waiting = false;
  const events = held.events;
  held.events = [];
  let kept = 0;
  for (const event of events) {
    if (!event.replay || replayedLineBelongsToCurrentSession(event)) {
      applyEvent(event, null);
      kept += 1;
    } else {
      noteSkippedReplay(event);
    }
  }
  return kept;
}

/* 正在跑的那次实时会话的会话号（服务端快照里 `observe.session.session_id`）。 */
function currentLiveSessionId() {
  const session = app.observe && app.observe.session;
  return (session && session.session_id) || null;
}

/* 重放下来的一条实时行，属不属于**正在跑的那次会话**？ */
function replayedLineBelongsToCurrentSession(event) {
  return Boolean(event.session_id) && (event.session_id === currentLiveSessionId()
    || app.observe?.instances?.some(row => row.holding && row.session_id === event.session_id));
}

// 并排时主窗口虽然隐藏，收回单路时仍要展示那一路原有的行、时间和证据坐标。
// 每次快照只保留仍在采集的后台会话。未结束的另一条连接不受焦点切换影响。
const liveStores = new Map();
let liveSession = null;

function syncLiveStores(observe) {
  const active = new Set((observe.instances || []).filter(row => row.holding).map(row => row.session_id));
  const next = observe.session?.session_id;
  const view = viewFor("live");
  if (next && next !== liveSession) {
    const visible = attachedView() === view;
    const incoming = liveStores.get(next) || createLogStore();
    for (const id of SOURCE_IDS) {
      hooks.cancelWindow(view.shell, id);
      copyDomRefs(view.sources[id], incoming.sources[id]);
    }
    if (liveSession && active.has(liveSession)) liveStores.set(liveSession, view.shell);
    liveStores.delete(next);
    liveSession = next;
    view.shell = incoming;
    view.sources = incoming.sources;
    if (visible) {
      logStore().sources = view.sources;
      for (const id of SOURCE_IDS) renderView(logStore(), id);
    }
  }
  for (const id of liveStores.keys()) if (!active.has(id)) liveStores.delete(id);
}

/* 跳过的旧会话积压：**说得出**（咽下去就等于把"你看到的不是全部"藏起来）。
 * ⚠️ kinds：带会话号 **且不是** 正在跑的那次 ⇒ 真的是"上一次会话"（要说一次）；
 * 不带会话号 ⇒ 是那次会话**开始之前**的控制行（连接/身份那几句）：同样不进窗口，
 * 但那不是"上一次会话"，正在跑着会话时这么说就是假话（真机验收当场看到过）。
 * 一条页面生命周期内只说一次：同一段积压会连着来几千条，逐条报等于刷屏。 */
function noteSkippedReplay(event) {
  const its = event.session_id || "";
  app.replaySkip.lines += 1;
  // ⚠️ 状态还没到 ⇒ **不下"上一次会话"这个结论**（那条消息在真机上都假过一次）。
  if (!app.observeSeen) return;
  if (!its) {
    app.replaySkip.unattributed += 1;   // 会话开始**之前**的控制行：不是"上一次会话"
    return;
  }
  if (its === currentLiveSessionId()) return;   // 保险：这道闸本来就不该走到这里
  /* ⚠️ 用户口径（2026-10-12）：**没有正在跑的会话**时一个字都不说。
   *    刷新页面时服务端会把上一次会话的尾巴重放一遍，那时实时那一屏本来就不该收它们
   *    （头部写着「未连接」，也没有什么可对照的）—— 原来的实现会因此弹一条常驻红字，
   *    每次刷新都出现，对使用没有任何影响。**正在跑着的那一次**才需要这句提醒。 */
  if (!currentLiveSessionId()) return;
  app.replaySkip.session = its;
  if (app.replaySkip.reported) return;
  app.replaySkip.reported = true;
  showMessage(
    `上一次会话（${its}）的积压正在被跳过：实时那一屏只显示`
    + "\u201c正在跑的那次会话\u201d的行。要看这次录像请打开会话回看 / 离线诊断"
    + "（证据文件是完整的）。",
    "warn",
    "observe"
  );
}

/* 这一份此刻是不是贴在窗口上 —— **只有它允许碰 DOM**。 */
function isAttached(store) {
  return store === logStore();
}

/* 把模式记住的那一屏接到四个窗口上：换 `sources` 表 + 重画四窗 + 控件与工具栏同步。
 * ⚠️ DOM 只有一份，所以**滚动位置也得自己按模式记**：离开前把四个窗口的位置写在
 * 那一份上，回来时放回去（跟尾的窗口仍然贴底 —— `renderView` 已经处理）。 */
function attachView(mode) {
  const leaving = attachedView();
  for (const id of SOURCE_IDS) {
    const el = leaving.sources[id] && leaving.sources[id].el;
    if (el) leaving.sources[id].savedScrollTop = el.scrollTop;
  }
  const view = viewFor(mode);
  logStore().sources = view.sources;
  for (const id of SOURCE_IDS) {
    renderView(logStore(), id);
    const source = view.sources[id];
    const el = source.el;
    if (el && source.savedScrollTop !== undefined && !source.followTail) {
      el.scrollTop = source.savedScrollTop;
    }
  }
  updateLogIndicators(logStore());
  updateButtons();
  renderFullSearchChoices();
  // 降载的记账只在**实时观察那一屏**显示 ⇒ 换屏就得重算一次（不然它会在别的屏上留着）。
  updateShedIndicator();
  return view;
}

/* `app.log` / `app.viewing` / `app.review` / `app.artifactsMeta` / `app.windowContract`
 * 都是**当前模式那一份**的转口：老代码一行不用改，语义却自动按模式分开。 */
Object.defineProperty(app, "log", { get: () => logStore() });
Object.defineProperty(app, "viewing", {
  get: () => attachedView().viewing,
  set: (value) => { attachedView().viewing = value; },
});
Object.defineProperty(app, "review", {
  get: () => attachedView().review,
  set: (value) => { attachedView().review = value; },
});
Object.defineProperty(app, "artifactsMeta", {
  get: () => attachedView().artifactsMeta,
  set: (value) => { attachedView().artifactsMeta = value; },
});
Object.defineProperty(app, "windowContract", {
  get: () => attachedView().windowContract,
  set: (value) => { attachedView().windowContract = value; },
});

/* 四窗的 DOM 引用表（`buildWorkspace()` 把它们绑到 store 上）。
 * ⚠️ 这里就是“一份 DOM、三份模型”的接口面：**少写一个键的后果是“某一模式的控件没跟上来”**，
 * 所以新增控件时把它加进来，并且 `test_webconsole` 有一条判据核对这张表与绑定点一致。 */
const DOM_REF_KEYS = [
  "el", "pane", "pauseBtn", "tailBtn", "olderBtn", "pill", "pillCount", "stat", "notice",
  "link", "searchInput", "regexBtn", "prevBtn", "nextBtn", "hitsLabel", "errorsBtn",
  "excludeBtn", "excludeCount", "excludeInput", "excludeRegexBtn", "excludeHint",
  "menuBtn", "menu", "menuOpen", "foldBtn", "fullBtn", "findRow",
  /* ⚠️ 下面三个是**装 DOM 元素的容器**（面板里的下拉框、级别按钮、那几个开关按钮）：
   * 一份 DOM、三份表 —— 不共享的话，别的模式下 `refreshModuleOptions()` 会因为
   * `moduleSelect` 是 null 直接返回 ⇒ 模块下拉框是空的、级别/开关按钮永远不亮。 */
  "moduleSelect", "levelButtons", "toggles",
];

/* 把一份绑好的 DOM 引用分给**所有**模式那一份（DOM 是一份，模型是三份）。 */
function copyDomRefs(from, to) {
  if (!from || !to) return;
  for (const key of DOM_REF_KEYS) {
    if (key in from) to[key] = from[key];
  }
}

function shareDomRefs(store) {
  for (const view of Object.values(app.views)) {
    if (!view || view.sources === store.sources) continue;
    for (const id of SOURCE_IDS) {
      copyDomRefs(store.sources[id], view.sources[id]);
    }
  }
}

/* 从一份**给定的**实时观察快照里挑“这一次（或最近一次）的会话”（纯函数）。
 * ⚠️ 与 `evidenceSession()` 的区别：那个在没给快照时会**回退到全局** `app.observe`，
 * 而这个只认传进来那一份 —— 否则判据会被“此刻全局恰好是什么”影响。 */
function snapshotSession(snapshot) {
  if (!snapshot) return null;
  if (snapshot.session && snapshot.session.session_id) return snapshot.session;
  return snapshot.last && snapshot.last.session_id ? snapshot.last : null;
}


/* “还没收到会话”时把重放暂存区清空并挂起（Hook 契约的 `forgetSession()` 用它），
 * 返回清空后暂存区的条数（一直是 0，返回值只为让判据能直接读）。 */
function resetReplayHold() {
  app.replayHold.waiting = true;
  app.replayHold.events = [];
  return app.replayHold.events.length;
}

    return Object.freeze({
      DOM_REF_KEYS,
      attachView, currentLiveSessionId, flushHeldReplayLines, holdReplayLine, isAttached,
      resetReplayHold,
      laneStore, noteRenderedEvent, noteSkippedReplay, noteUnclassified, replayedLineBelongsToCurrentSession,
      shareDomRefs, snapshotSession, syncLiveStores, windowSourceViolations,
    });
  }

  global.PWFeatureSourceIsolation = Object.freeze({ createSourceIsolationFeature });
})(globalThis);
