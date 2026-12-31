/* 阶段卡与阶段窗（第 5 格）：事件流 → 卡片，卡片 → 跳转/筛选/暂停。
 *
 * 回放与实时**共用** `applyTestStep` 这一条路径：离线诊断按事件流喂它、实时按 SSE 喂它，
 * 卡片渲染只有 `renderStepCards()` 一份。每屏各存一份（`stageBag()`），换屏只重画自己那一份。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createStagePaneFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createStagePaneFeature(deps) {
    const { dom, state, models, hooks } = deps;
    const $ = dom;
    const app = state;
    const {
      STEP_ORDER, STEP_STATUS_TEXT, describeRawRef, formatDuration, frozenLiveTestSteps,
      layoutTouched, liveDurationMs, liveTestStatusText, mergeEvidenceRefs, setPaused,
    } = models;
    const {
      attachedView, expandPane, locateStage, paneCollapsed, paneNotice, resumeSource, setLastPane,
      stageBag, storeFor, updateLogIndicators,
    } = hooks;
    /* 工作台那一份 log store 在组合根里是常量（回看/导入会换 `app.log`）⇒ 现取现用。 */
    const logStore = models.logStore;

/* -------------------------------------------------------------------- steps */
function renderSteps(steps) {
  const list = $("steps");
  const byName = new Map((steps || []).map((step) => [step.name, step]));
  for (const [index, name] of STEP_ORDER.entries()) {
    const step = byName.get(name) || { name, status: steps ? "pending" : "unknown" };
    let item = list.children[index];
    if (!item) {
      item = document.createElement("li");
      for (const field of ["name", "value", "detail"]) {
        const part = document.createElement("div");
        part.className = "step-" + field;
        item.appendChild(part);
      }
      item.firstElementChild.textContent = name;
      list.appendChild(item);
    }
    item.dataset.status = step.status || "pending";
    const value =
      step.status === "unknown" ? "—"
      : step.status === "running" ? "进行中"
      : step.status === "pass" ? "通过"
      : step.status === "fail" ? "失败"
      : "等待";
    const result = step.duration_ms == null ? value : value + " · " + formatDuration(step.duration_ms);
    const [, status, detail] = item.children;
    if (status.textContent !== result) status.textContent = result;
    // 轮询更新状态时，保留未变说明的阅读位置。
    const text = String(step.detail || "");
    if (detail.textContent !== text) {
      detail.textContent = text;
      detail.title = text;
      detail.scrollTop = 0;
    }
  }
}

/* ------------------------------------------------------------- 阶段卡片（T3） */
/* 与上面 `renderSteps` 的区别：那是**平台六步**（precheck…assert），这一层是**里面的测试**
 * （要么是用例，要么是受控序列的每一步）。两者共用同一条事件通道，**不是第二套流水线**。 */

/** 终态集合 —— 与后台 `step_lifecycle.TERMINAL_STATUSES` 一致（**不新增口径**）。 */
const STEP_TERMINAL = new Set(["PASS", "FAIL", "ERROR", "SKIPPED", "CANCELLED"]);


function resetTestSteps(view = attachedView()) {
  stageBag(view).rows = new Map();
  stageBag(view).seen = false;
  stageBag(view).note = "";
  stageBag(view).conclusion = "";
  // ⚠️ 批号不在这里清：它说的是“现在说的是哪一批”，与“这一批画了什么”不是一回事
  //    （清了会把“第一次知道批号”误判成“换了一批”）。
  if (app.testStepTimer) {
    clearInterval(app.testStepTimer);
    app.testStepTimer = null;
  }
  renderStepCards();
}

/** 收一条 `test_step` 事件（实时与回放**共用这一条路径**）。
 *
 * ⚠️ “终态不可回退”在前端也要成立：迟到的 `running` 不能把已经 FAIL 的卡片改回“进行中”。
 * 后台会拒绝这种写，页面同样不该画出来 —— 两端同一条规矩。
 */
function applyTestStep(row, view = attachedView()) {
  if (!row || !row.case_id) return;
  const bag = stageBag(view);
  const id = String(row.case_id);
  const previous = bag.rows.get(id);
  if (previous && STEP_TERMINAL.has(previous.status)) return;
  bag.rows.set(id, {
    stage_id: id,
    label: row.label || (previous && previous.label) || id,
    expected: row.expected || (previous && previous.expected) || "",
    version: row.version ?? (previous ? previous.version : 1),
    status: row.status || "pending",
    detail: row.detail || ((previous && previous.detail) || ""),
    started_utc: row.started_utc || ((previous && previous.started_utc) || null),
    ended_utc: row.ended_utc || ((previous && previous.ended_utc) || null),
    duration_ms: row.duration_ms ?? ((previous && previous.duration_ms) ?? 0),
    evidence: (row.evidence && row.evidence.length) ? row.evidence : ((previous && previous.evidence) || []),
    // T5/T6：阶段**当时可得**的证据坐标（tool/raw）；decoded/app_events 由 decode 之后的
    // `test_step_refs` 补进来（见 applyTestRefs）。
    evidence_refs: (row.evidence_refs && row.evidence_refs.length)
      ? row.evidence_refs
      : ((previous && previous.evidence_refs) || []),
  });
  bag.seen = true;
}

/*: 四类证据的固定顺序（与 core 的 `EVIDENCE_SOURCES` 一致）。
 * 第四类叫 `app_events`（对应 `app_events.jsonl`）—— 与平台事件流 `events.jsonl` 不是一回事。 */

/** 合并两份坐标：同来源以 `patch`（补写）为准，补写没给的保留实时那一份。
 * 与 core 的 `step_lifecycle.merge_refs()` 同一套规矩 —— 顺序也固定。 */

/** 收一条 `test_step_refs` 事件（T5 补写）：**只补坐标**。
 *
 * ⚠️ 用户 2026-10-09 口径：它不得修改阶段状态、耗时和判定。这里同样是结构性的 ——
 * 这个函数除了 `evidence_refs` 之外**不写任何字段**（连 `status` 都不读）。
 * 版本对不上就不合：声明改了语义（version +1）之后，旧补写不能再贴到新语义上。
 */
function applyTestRefs(row, view = attachedView()) {
  if (!row || !row.case_id) return;
  const previous = stageBag(view).rows.get(String(row.case_id));
  if (!previous) return; // 没见过这个阶段：等它自己的 test_step 先把卡片立起来
  if (Number(row.version) !== Number(previous.version)) return;
  previous.evidence_refs = mergeEvidenceRefs(previous.evidence_refs, row.evidence_refs);
}

/** 会话冻结块里的阶段行（ / L3，）。
 *
 * 素材就在会话自己的 `manifest.live_tests` 里：收口时冻结的 `executions[].steps[]`
 * **本来就是当时广播出去的那几行 `test_step`**（含版本、状态、耗时、证据坐标）——
 * 阶段变化刻意不逐步落盘（见 `ObserveCenter._record_live_tests`），所以回放素材只有这一份，
 * 也**只需要**这一份：不接第二套回放器、不给会话包加成员。
 * 只有定义、还没收口（批次中途结束）的会话退回**定义**：卡片立起来、状态如实是“等待”。
 */

/** 把一份**冻结的阶段块**还原进某一屏的阶段窗。两个调用方共用它：
 *
 * - **离线诊断**：会话收口时冻进 `manifest.live_tests` 的那一份
 *   （需求 §10.5：会话结束后恢复相同用例版本、状态、耗时；§8.4：有引用就完整恢复、
 *    没有就说清“没有定位信息”）；
 * - **实时观察**：`/api/state` 里的 `live_tests.batch` —— 形状与冻结块**同源**
 *   （`TestStepRecorder.snapshots()` 的 docstring 写的就是“刷新页面时用它重建”）。
 *
 * 与回放一次 run（`loadRun`）只差“素材从哪来”——判断与画法**完全共用** `applyTestStep`。
 *
 * `expand`（默认 true）：这一窗本来是空的（收成竖排标签）时，装进阶段就展开它。
 *   - 离线回看：**展开**——使用者刚点了“回看这次会话”，要看的就是它；
 *   - 刷新/轮询重建（`restoreLiveStagesFromState`）：**不展开**——那是个自动动作，
 *     不能把使用者刚收起来的那一窗又拨开（窗格是**阅读偏好**，落盘在本机）。
 */
function restoreSessionStages(block, view, { expand = true } = {}) {
  const firstOfThisPane = !stageBag(view).seen;
  resetTestSteps(view);
  const rows = frozenLiveTestSteps(block);
  for (const row of rows) applyTestStep(row, view);
  const bag = stageBag(view);
  if (!rows.length) {
    // 需求 §8.4 的第二句：没有素材时说清“没有”，不留一个空位让人猜。
    bag.note = block
      ? "这次会话的冻结块里没有阶段（受控测试没有跑到任何一步）"
      : "这次会话没有受控测试记录：阶段窗只在会话真的跑过受控测试时有内容";
  } else {
    // 结论只在**收口了**的时候当结论说；中途结束的会话如实说“没收口”。
    bag.conclusion = STEP_TERMINAL.has(String(block.status))
      ? liveTestStatusText({ batch: block })
      : `会话结束时这一批还没收口（当时状态 ${block.status || "未记录"}）`;
    const definitions = Array.isArray(block.definitions) ? block.definitions : [];
    bag.note = `离线回放（这次会话冻结的那一份）：用例定义 ${definitions.length} 条`
      + ` · 阶段 ${rows.length} 步 · 按当时那一版定义，不查当前目录`;
  }
  // 与实时那一屏同一条手势：这一窗本来是空的（收成竖排标签）时，装进阶段就展开它。
  if (expand && rows.length && firstOfThisPane) expandPane(storeFor(view), "stage");
  if (attachedView() === view) renderStepCards();
  return rows.length;
}

/** 现在说的是**哪一批**：批号变了就把上一批的卡清掉。
 *
 * ⚠️ 为什么必须清（实测踩到）：`applyTestStep` 拒绝回退终态，而两次批次用的是**同一组**
 *    `case_id`（`write`/`read`/`restore`/`verify`）⇒ 不清的话，第二批的步骤会被上一批的
 *    PASS 挡住（不提不报），屏幕上看到的还是上一批的结果，而面板上写着的是新批次。
 * ⚠️ “第一次知道批号”不算换批：刷新后先知道批号、再去重建内容。
 *
 * 两个调用口：SSE 的 `live_test event=started`（**批次一开始**就清 —— 这样第一批
 * `test_step` 到时这一窗是空的，自动展开照旧生效）与状态轮询（兼底：页面在两次事件
 * 之间才被打开的场合）。
 */
function useLiveStageBatch(batchId) {
  const bag = stageBag(app.views.live);
  const id = String(batchId || "");
  if (!id || bag.batchId === id) return false;
  const first = !bag.batchId && !bag.rows.size;
  bag.batchId = id;
  if (first) return false;
  resetTestSteps(app.views.live);
  return true;
}

/** 这一批收口了没有 —— 把结论写到阶段窗那一行上（活着的批次也要说）。
 *
 * 不这么写的话，只有“刷新之后重建”那条路会写上结论；而边跑边看的场合，那几行
 * 会一直是光秃秃的“N 个阶段”，与同一屏的受控用例面板（写着“已收口：PASS（PASS 2）”）
 * 说法不一致。只改这一行文字，不动任何卡。
 */
function syncLiveStageConclusion(batch) {
  const bag = stageBag(app.views.live);
  if (!bag.rows.size) return false;                       // 没卡就别说话
  const next = batch && STEP_TERMINAL.has(String(batch.status))
    ? liveTestStatusText({ batch }) : "";
  if (bag.conclusion === next) return false;
  bag.conclusion = next;
  return true;
}

/** 刷新/换屏之后把**实时那一批**的阶段重建出来（用户口径 2026-10-12：测试结束后保持展开）。
 *
 * 三个“只”都是实测踩出来的：
 * * **只补已经收口的那一批** —— 跑着的那一批由 SSE 一条条喂（首条到了会自动展开这一窗）。
 *   实测教训：把“还在跑”的那一批也补进来，会① 抢在 SSE 前面把展开手势顶掉；
 *   ② 把当时的中间状态冻成结论（批次都 PASS 了，那一行还写着“还没收口”）。
 * * **只在这一屏还空着时**补：SSE 到了之后就不再碰它 —— 两处都往同一份里写就会出现
 *   “谁最后说话谁对”。
 * * **不动布局**（`expand: false`）：重建是自动动作，窗格收/展是使用者的阅读偏好。
 *   唯一的例外：这一窗现在是收成标签的，而且**不是用户收的**（`layoutTouched` 没记它）
 *   — 那是我们自己的默认值收的，可以拨开（否则“里面卡都在、屏幕上只有一个标签”）。
 */
function restoreLiveStagesFromState() {
  if (app.mode !== "live") return 0;             // 只有看着这一屏时才动它
  const view = app.views.live;
  const bag = stageBag(view);
  if (bag.seen || bag.rows.size) return 0;        // 已经有阶段（SSE 给的）：不覆盖
  const snapshot = (app.observe && app.observe.live_tests) || null;
  const batch = snapshot && snapshot.batch;
  if (!batch || !STEP_TERMINAL.has(String(batch.status))) return 0;
  if (!frozenLiveTestSteps(batch).length) return 0;
  // 这一窗现在是死的（收成标签）且**不是用户收的** ⇒ 拨开：卡在里面，屏幕上却只有一个标签，
  // 那看起来就是“测试没跑过”。用户自己收的那一窗不动（那是他的阅读偏好，已落盘）。
  const expand = paneCollapsed("stage") && !layoutTouched.has("stage");
  return restoreSessionStages(batch, view, { expand });
}

/** 卡片上只写 **raw** 的行号（需求 §8.2）：其余三类留在数据里，不上卡片（免得过载）。
 * 它们不是被丢掉 —— 定位与四窗同步会用完整的那份。 */

/** 一个阶段已经跑了多久（毫秒）。
 * 跑着的时候用**事件里的起点**与当前时刻现算（后台那条 `duration_ms` 是上次事件那一刻的，
 * 拿它当真会显示一条不动的数字）；定局之后就用后台给的那个定格值。 */

/* ------------------------------------------------- 阶段窗口（第 5 格）的渲染器 */
/* 这一窗的正文不是“行”，是卡片（`<li class="stage">`）。所以行机制（renderPending /
 * renderView / trimSource）在它身上整个跳过（见 `renderView` 的 cards 分支），由这里自己管：
 * 重画 = 按**这一屏那一份**（`stageBag()`）重建 `<ul>`；筛选 = 给卡片打 `hidden`；
 * 命中跳转 = 滚到那一张卡。
 *
 * ⚠️ 为什么不把阶段渲染成文本行：卡片里有按钮（定位）和可展开的细节（预期/现状/证据/坐标），
 *    文本行放不下；而“定位”是需求 §8.1 明确要求的动作。 */

/** 这一窗的卡片列表容器。行机制不碰它；万一有别的路径清过容器，这里把 `<ul>` 装回去
 *  —— 卡片必须永远画得出来，不该因为“谁动了一下 DOM”就整窗空白。 */
function stageListHost() {
  const host = $("lines-stage");
  if (!host) return null;
  let list = $("stageList");
  if (!list || list.parentElement !== host) {
    list = document.createElement("ul");
    list.className = "stage-list";
    list.id = "stageList";
    host.textContent = "";
    host.appendChild(list);
  }
  return list;
}

/** 卡片窗的接线。与行流窗口**共有**的那几件（折叠筛选行 / 全屏 / 收起成标签 / 拖宽 /
 *  分栏 / 独立滚动 / 复制全选）在 `buildWorkspace()` 里走同一个分支，这里只接它自己那套。 */
function wireStagePane(store, meta) {
  const source = store.sources[meta.id];
  const src = () => store.sources[meta.id];
  if (source.pauseBtn) source.pauseBtn.addEventListener("click", () => toggleStagePause(store));
  if (source.tailBtn) source.tailBtn.addEventListener("click", () => stageJumpToLatest(store));
  if (source.pill) source.pill.addEventListener("click", () => stageJumpToLatest(store));
  if (source.prevBtn) source.prevBtn.addEventListener("click", () => stageGotoHit(store, -1));
  if (source.nextBtn) source.nextBtn.addEventListener("click", () => stageGotoHit(store, 1));
  if (source.searchInput) {
    let timer = 0;
    const apply = () => {
      src().view.query = source.searchInput.value.trim();
      src().view.hitCursor = 0;
      applyStageFilter(store);
    };
    // 与行流窗口同一个口径：边打边筛，但不是每个键都重建一次。
    source.searchInput.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(apply, 120);
    });
    source.searchInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        clearTimeout(timer);
        apply();
        stageGotoHit(store, event.shiftKey ? -1 : 1);
      } else if (event.key === "Escape") {
        source.searchInput.value = "";
        clearTimeout(timer);
        apply();
      }
    });
    source.searchInput.addEventListener("focus", () => setLastPane(meta.id));
  }
}

/* 暂停 = 冻结这一窗的画面（模型照收：那一份（`stageBag()`）一直在长）。冻结期间到达的阶段记在
 * 药丸上（“新阶段 N 个”），点药丸或点“继续”补齐 —— 与行流窗口同一个口径。 */
function toggleStagePause(store) {
  const source = store.sources.stage;
  if (source.paused) {
    resumeSource(store, "stage");
    source.pending = 0;
    renderStepCards({ force: true });
  } else {
    setPaused(store, "stage", true);
  }
  updateLogIndicators(store);
}

/* 跳尾 = 补齐暂停期间的阶段并滚到最新的一张卡（行流窗口的“跳尾”是滚到最新一行）。 */
function stageJumpToLatest(store) {
  const source = store.sources.stage;
  resumeSource(store, "stage");
  source.pending = 0;
  source.followTail = true;
  renderStepCards({ force: true });
  if (source.el) source.el.scrollTop = source.el.scrollHeight;
  updateLogIndicators(store);
}

/** 当前**可见**（通过筛选）的卡片，按屏幕顺序。命中跳转与统计都用它。 */
function stageVisibleItems() {
  const list = $("stageList");
  if (!list) return [];
  return Array.from(list.querySelectorAll(".stage")).filter((item) => !item.hidden);
}

/* 这一窗的“搜索”= 筛选阶段卡：命中的留下、其余收起来（不是删掉 —— 改一下条件就回来）。
 * 只改 `hidden`，不重建 DOM：滚动位置与展开状态都保住（行流窗口的过滤也是这个口径）。 */
function applyStageFilter(store) {
  const source = store.sources.stage;
  const query = (source.view.query || "").toLowerCase();
  const list = $("stageList");
  if (!list) return;
  for (const item of list.querySelectorAll(".stage")) {
    const text = (item.textContent || "").toLowerCase();
    item.hidden = Boolean(query) && !text.includes(query);
    item.dataset.hit = "0";
  }
  const visible = stageVisibleItems();
  if (source.view.hitCursor >= visible.length) source.view.hitCursor = 0;
  if (query && visible.length) stageMarkHit(visible[Math.min(source.view.hitCursor, visible.length - 1)]);
  stageIndicators(source);
}

/** 把“当前命中”标出来并滚到视野中间（只在这一窗内）——与行流窗口的 gotoHit 同一个行为。
 * ⚠️ 只动**这一窗自己的** `scrollTop`：`scrollIntoView` 会把页面一起滚（PW-UX-001 用户
 *    看到的“一跳转整页乱跳”），这个项目里已经明令不许再用（宿主契约盯着这个 API 的调用）。 */
function stageMarkHit(item) {
  const list = $("stageList");
  if (!list) return;
  for (const node of list.querySelectorAll('.stage[data-hit="1"]')) node.dataset.hit = "0";
  if (!item) return;
  item.dataset.hit = "1";
  const host = item.closest(".log-lines");
  if (!host) return;
  const hostRect = host.getBoundingClientRect();
  const itemRect = item.getBoundingClientRect();
  host.scrollTop += (itemRect.top - hostRect.top) - (hostRect.height - itemRect.height) / 2;
}

/* 上/下一个命中（Enter / Shift+Enter / ↑ / ↓）。没有命中就什么也不做 —— 并且说出来。 */
function stageGotoHit(store, step) {
  const source = store.sources.stage;
  const visible = stageVisibleItems();
  if (!(source.view.query || "").trim() || !visible.length) {
    paneNotice(source, visible.length ? "先输入要筛选的关键字（回车跳第一个命中）" : "没有命中的阶段");
    return;
  }
  const current = Math.min(Math.max(0, source.view.hitCursor | 0), visible.length - 1);
  const next = (current + step + visible.length) % visible.length;
  source.view.hitCursor = next;
  stageMarkHit(visible[next]);
  stageIndicators(source);
}

/** 这一窗自己的两个数（统计行 + 命中计数）。行流窗口的这两个数由 `updateLogIndicators`
 *  按行模型算；卡片窗没有行模型，所以由这里算 —— 那边对卡片窗**跳过**这两个写入，
 *  否则会拿“0 行”覆盖掉卡片自己数出来的数。 */
function stageIndicators(source) {
  const list = $("stageList");
  const items = list ? Array.from(list.querySelectorAll(".stage")) : [];
  const visible = items.filter((item) => !item.hidden);
  const query = source.view.query || "";
  if (source.hitsLabel) {
    const shown = visible.length
      ? Math.min(Math.max(0, source.view.hitCursor | 0), visible.length - 1) + 1
      : 0;
    source.hitsLabel.textContent = query ? `${shown}/${visible.length}` : "0/0";
    source.hitsLabel.dataset.state = query && !visible.length ? "none" : "";
    source.hitsLabel.title = query
      ? `命中 ${visible.length} 个阶段（回车或 ↓ 跳下一个，Shift+Enter 或 ↑ 跳上一个）`
      : "输入关键字筛选阶段卡；回车跳到第一个命中";
  }
  if (source.stat) {
    const bag = stageBag();
    const parts = [`${items.length} 个阶段`];
    if (query) parts.push(`命中 ${visible.length}`);
    if (source.paused) parts.push(source.pending ? `暂停中·新到 ${source.pending}` : "暂停中");
    if (source.running) parts.push("运行中");
    // 这一批的**冻结结论**（ 加的那一条）现在是**悬停**的内容，不再占屏幕
    // （用户口径 2026-10-12 晚：屏幕上不放「已收口：PASS（PASS 2）」这类总结 ——
    //  结果已经在每张卡上，长说明与结论都在 title 里）。离线回放同样走这一条。
    source.stat.textContent = parts.join(" · ");
    source.stat.title = [parts.join("\n"), bag.conclusion, bag.note].filter(Boolean).join("\n");
  }
}

/** 重画这一窗（唯一入口）。`force` = 忽略暂停（恢复 / 跳尾 / 切模式时用）。 */
function renderStepCards({ force = false } = {}) {
  const list = stageListHost();
  if (!list) return;
  const source = logStore().sources.stage;
  const rows = Array.from(stageBag().rows.values());
  if (source.paused && !force) {
    source.pending = Math.max(0, rows.length - (source.drawnStages || 0));
    updateLogIndicators(logStore());
    return;
  }
  // 跑着的时候每秒重画一次：已经展开的卡片重画后仍然展开（否则一秒收一次，没法读）。
  const opened = new Set();
  for (const node of list.querySelectorAll("details[open]")) {
    if (node.dataset.stageId) opened.add(node.dataset.stageId);
  }
  if (!rows.length) {
    // 一条阶段事件都没有：旧 run（T1 之前跑的）、还没跑过、以及**刚切到这一屏**（阶段卡
    // 只属于产生它的那一路，切屏会清空 —— T7）都是这个情况。
    // 如实说“这一屏还没有”，**不摆一排空卡片**（空卡片看起来像“测试没跑”）。
    list.textContent = "";
    const empty = document.createElement("li");
    empty.className = "stage-empty";
    empty.textContent = stageBag().note || "这一屏还没有阶段卡：跑一轮 run（或在历史里打开一次 run）就会出现";
    list.append(empty);
    source.drawnStages = 0;
    source.pending = 0;
    source.running = false;
    stageIndicators(source);
    scheduleStepTicker(false);
    return;
  }
  list.textContent = "";
  const nowMs = Date.now();
  let running = false;
  for (const row of rows) {
    if (row.status === "running") running = true;
    const status = STEP_STATUS_TEXT[row.status] || row.status;
    const item = document.createElement("li");
    item.className = "stage";
    item.dataset.status = row.status;
    // 只有一个“当前定位目标”；换一个阶段时旧卡片的高亮随之取消。
    item.dataset.located = row.stage_id === app.locatedStage ? "1" : "0";
    item.dataset.stageId = row.stage_id;
    // 筛选用：`hidden` 是过滤结果，`data-hit` 是“当前那一个命中”。
    item.dataset.hit = "0";
    const details = document.createElement("details");
    details.dataset.stageId = row.stage_id;
    if (opened.has(String(row.stage_id))) details.open = true;
    const summary = document.createElement("summary");
    const bullet = document.createElement("span");
    bullet.className = "stage-bullet";
    bullet.setAttribute("aria-hidden", "true");
    const title = document.createElement("span");
    title.className = "stage-label";
    title.textContent = row.label || row.stage_id;
    const meta = document.createElement("span");
    meta.className = "stage-meta";
    // 定位按钮放在“结果与耗时”**之前**（需求 §8.1）；没坐标就禁用。
    const locate = document.createElement("button");
    locate.type = "button";
    locate.className = "stage-locate";
    locate.textContent = "定位";
    locate.title = "把四个证据窗滚到这个阶段对应的行并高亮";
    locate.disabled = !(row.evidence_refs || []).length;
    locate.addEventListener("click", (event) => {
      // ⚠️ 别顺手把 `<details>` 开/关：点的是“定位”，不是“展开/收起”。
      event.preventDefault();
      event.stopPropagation();
      void locateStage(row.stage_id);
    });
    const ms = liveDurationMs(row, nowMs);
    meta.textContent = ms > 0 ? `${status} · ${formatDuration(ms)}` : status;
    summary.append(bullet, title, locate, meta);
    const body = document.createElement("div");
    body.className = "stage-body";
    const id = document.createElement("div");
    id.className = "stage-id";
    id.textContent = `${row.stage_id} · v${row.version}`;
    const expected = document.createElement("div");
    expected.className = "stage-kv";
    expected.textContent = `预期：${row.expected || "（声明里没写）"}`;
    const detail = document.createElement("div");
    detail.className = "stage-kv";
    detail.textContent = `现状：${row.detail || "（还没有可说的）"}`;
    const evidence = document.createElement("div");
    evidence.className = "stage-kv";
    evidence.textContent = `证据：${row.evidence.length ? row.evidence.join("、") : "（没引用具体文件）"}`;
    // 行号只给 raw（需求 §8.2）；其余三类留在数据里给定位用。
    const located = document.createElement("div");
    located.className = "stage-kv";
    located.textContent = describeRawRef(row);
    body.append(id, expected, detail, evidence, located);
    details.append(summary, body);
    item.append(details);
    list.append(item);
  }
  source.drawnStages = rows.length;
  source.pending = 0;
  source.running = running;
  // 筛选条件仍然生效（跑着的时候每秒重画一次，过滤不能因为重画而丢掉）。
  applyStageFilter(logStore());
  scheduleStepTicker(running);
}

/** 跑着的时候每秒重画一次（只推“已跑多久”，**不改状态** —— 状态只由事件推进）。 */
function scheduleStepTicker(running) {
  if (app.testStepTimer) {
    clearInterval(app.testStepTimer);
    app.testStepTimer = null;
  }
  if (!running) return;
  app.testStepTimer = setInterval(() => renderStepCards(), 1000);
}


    return Object.freeze({
      applyStageFilter, applyTestRefs, applyTestStep, renderStepCards, renderSteps, resetTestSteps,
      restoreLiveStagesFromState, restoreSessionStages, stageIndicators, stageJumpToLatest,
      stageVisibleItems, syncLiveStageConclusion, toggleStagePause, useLiveStageBatch, wireStagePane,
    });
  }

  global.PWFeatureStagePane = Object.freeze({ createStagePaneFeature });
})(globalThis);
