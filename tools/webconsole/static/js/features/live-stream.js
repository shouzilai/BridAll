/* 实时流（SSE）：建连、断线重连、事件游标、以及“一批一批地写 DOM”的降载。
 *
 * 采集与落盘**不经过这里**：服务端把事件推进来，这里只决定“先记账还是先画、攒多少再画”。
 * 四条规矩（宿主回归直接驱动 `js/model/*` 的纯函数 `shedPush` / `shedAfterFlush` /
 * `shedDrain` / `shedText` / `shedVisible`）：
 *   1. **只合并、不丢内容**：攒到一次 flush 时把队列**全部**交给模型（`renderPending` 一次就写完
 *      `rendered..lines.length`，所以“多攒一会儿”不改变内容）。被攒下来的是**时间**，不是内容。
 *   2. **慢就加大间隔、快就收回来**：一批超过预算就把 flush 间隔翻倍（有上限），连续变快再折半收回
 *      —— 这就是“超过预算时扩大 UI 延迟，不阻塞采集”。
 *   3. **降载必须记账**：合并了多少条、慢批几次、当前间隔、队列还压着多少、有没有因为队列满而丢过
 *      —— 全部写进状态行。“没说明的丢弃”是不允许的。
 *   4. **广播也要记账**：服务端在订阅者跟不上时会挤掉事件（`EventBus.stats()`），页面拿服务端的
 *      水位与自己的游标比，落后多少、有没有根本没见过的东西都说出来。
 *
 * 阈值（`SHED_*`）在 `js/model/` 里定义 —— `createShedState()` 在 `app` 字面量里就被调用了。
 * 只有“高频行”事件才排队：控制类事件（开始/结束/步骤/断言/崩溃）必须**立刻**生效。
 *
 * 依赖由 `createLiveStreamFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createLiveStreamFeature(deps) {
    const { dom, state, api, models, hooks } = deps;
    const $ = dom;
    const app = state;
    const { createStream } = api;
    const {
      SHED_BATCH_BUDGET_MS, SHED_FLUSH_MIN_MS, SHED_QUEUED_KINDS, SHED_QUEUE_MAX, createShedState,
      eventToSource, shedAfterFlush, shedDrain, shedPush, shedText, shedVisible, stageEventMode,
    } = models;
    const {
      appendEvents, applyMetrics, applyTestRefs, applyTestStep, attachedView, continueLine, feed,
      laneStore, loadRunOrReport, noteRenderedEvent, noteRunInAddress, noteUnclassified,
      receivingStore, refreshRuns, refreshState, renderAssertions, renderMetrics, renderObserve,
      renderPanic, renderRunMeta, renderStepCards, renderSteps, renderTestResults, resetSources,
      settle, showMessage, stageBag, storeFor, termFeedEvent, updateButtons, useLiveStageBatch, viewFor,
      pushInstanceLine,
    } = hooks;

/* --------------------------------------------------------------------- SSE */
/* 事件入口（L5）。高频行事件**先排队**、控制事件**立刻**执行：
 * 批处理是为了让界面跟得上，不是为了让"点一下"等半秒。
 * ⚠️ 续行事件（一条长行被拆成几次读）仍然走立即路径：它改的是**最后一行**、不是追加，
 * 跟批处理不是一件事，而且频率低得多。 */

/*: 每一路在页面上留多少行（只为显示与计数；证据在 `raw.bin` 里，不靠它）。 */
const INSTANCE_KEEP = 400;
// 一条原始行和少量终端字节。超过这个量的批次不走提前刷新。
const EARLY_BATCH_LIMIT = 4;
let earlyTimer = null;
let nextEarlyAt = 0;

/* 每实例一份“这一路看到了什么”的有界缓冲（MULTIOBS-001 / M3b）。
 *
 * 设备标签上的行数就从这里来，而它按 SSE 带的 `instance_id` 分路 —— 这是“每设备一份窗口”
 * 的地基：先把“哪一行属于哪一路”在页面里立起来，再把窗口挂上去。
 * ⚠️ 没有实例号的事件（旧的单设备服务）一个字也不记：不编一个“默认实例”出来。 */
function noteInstanceLine(event) {
  const id = String((event && event.instance_id) || "");
  if (!id) return;
  const buckets = app.instanceLines || (app.instanceLines = {});
  const rows = buckets[id] || (buckets[id] = []);
  if (event.continuation && rows.length) {
    const last = rows[rows.length - 1];
    last.text += String(event.line || "");
    if (!last.ts) last.ts = event.ts || "";
    return;
  }
  rows.push({ text: String(event.line || ""), ts: event.ts || "", lineNo: event.line_no });
  if (rows.length > INSTANCE_KEEP) rows.splice(0, rows.length - INSTANCE_KEEP);
}

function handleEvent(event) {
  if (event.seq) {
    if (event.seq <= app.lastSeq) return;
    app.lastSeq = event.seq;
  }
  if (SHED_QUEUED_KINDS.has(event.kind) && !event.continuation) {
    const pushed = shedPush(app.queue, app.shed, [event]);
    app.queue = pushed.queue;
    app.shed = pushed.shed;
    updateShedIndicator();
    scheduleFlush(event);
    return;
  }
  // 顺序要紧：先把攒着的高频事件写完再处理这一条 ——
  // 否则"run 结束了"会插到它前面那批还没落 DOM 的行之前。
  flushRealtime();
  applyEvent(event, null);
}

function scheduleFlush(event) {
  // 始终保留原批次的截止时间。突发时取消提前刷新，不延后原有批次。
  if (!app.flushTimer) {
    app.flushTimer = setTimeout(flushRealtime,
      Math.max(SHED_FLUSH_MIN_MS, Math.round(app.shed.delayMs)));
  }
  if (app.queue.length > EARLY_BATCH_LIMIT || event?.kind !== "raw") return;
  const now = nowMs();
  const sparse = now >= nextEarlyAt;
  nextEarlyAt = Math.max(nextEarlyAt, now + SHED_FLUSH_MIN_MS);
  if (!sparse || app.shed.delayMs > SHED_FLUSH_MIN_MS || event.replay ||
      event.origin !== "live" || earlyTimer !== null) return;
  // 下一轮事件循环再看队列，允许同一回显带上少量先到的终端字节。
  earlyTimer = setTimeout(() => {
    earlyTimer = null;
    if (app.queue.length <= EARLY_BATCH_LIMIT && app.queue.every(item =>
      item === event || (item.kind === "term" && item.origin === "live" && !item.replay))) {
      flushRealtime();
    }
  }, 0);
}

function cancelFlushTimers() {
  if (earlyTimer !== null) clearTimeout(earlyTimer);
  earlyTimer = null;
  if (app.flushTimer) clearTimeout(app.flushTimer);
  app.flushTimer = null;
}

/* 把队列里的事件一次性交给模型，再**一次**落 DOM。返回写了多少条。 */
function flushRealtime() {
  cancelFlushTimers();
  const drained = shedDrain(app.queue, app.shed);
  app.queue = drained.queue;
  let shed = drained.shed;
  const items = drained.items;
  if (!items.length) {
    app.shed = shed;
    updateShedIndicator();
    return 0;
  }
  const startedAt = nowMs();
  /* ⚠️ ：一批里**可能混着两条路的行**（实时观察在收 + run 刚开始）。
   * 所以落 DOM 的账要**按份记**，不能拿一个全局的"此刻是谁"去 settle。 */
  const touchedByStore = new Map();
  const touchedFor = (store) => {
    let counts = touchedByStore.get(store);
    if (!counts) {
      counts = new Map();
      touchedByStore.set(store, counts);
    }
    return counts;
  };
  const metrics = new Map();
  let metricsSkipped = 0;
  for (const event of items) {
    if (event.kind === "app_events" && event.metrics) {
      const mode = String(event.origin || event.lane || "") === "live" ? "live" : "auto";
      if (metrics.has(mode)) metricsSkipped += 1;
      metrics.set(mode, event.metrics);
    }
    applyEvent(event, touchedFor);
  }
  for (const [store, counts] of touchedByStore) {
    for (const [id, added] of counts) settle(store, id, added);
  }
  if (touchedByStore.size) updateButtons();
  // 指标按**批**节流：一批最多画一次（数据本身仍然完整地留在证据文件里）。
  for (const [mode, payload] of metrics) applyMetrics(payload, mode);
  const finishedAt = nowMs();
  // 连续大块之间也可能短暂停顿，避免下一块的首行单独触发一次渲染。
  if (items.length > EARLY_BATCH_LIMIT) nextEarlyAt = finishedAt + 4 * SHED_FLUSH_MIN_MS;
  shed = shedAfterFlush(shed, items.length, finishedAt - startedAt);
  shed.metricsSkipped = shed.metricsSkipped + metricsSkipped;
  app.shed = shed;
  updateShedIndicator();
  return items.length;
}

function nowMs() {
  return typeof performance !== "undefined" && performance.now
    ? performance.now()
    : Date.now();
}

/* 降载的记账**只在实时观察那一屏**有意义（那是唯一“一边收一边显示”的场合）。
 * 用户报的：读证据（离线诊断 / 自动验证）时旁边一直挂着一串“批 718 · 合并 5841 条 · 间隔 16 ms…”，
 * 那不是他现在要看的东西。
 * ⚠️ 唯一的例外必须留着：**真丢过东西**（队列满丢弃 / 服务端广播挤掉）时，哪一屏都说 ——
 * 那是“你看到的不是全部”的事实，不能因为切了屏就不提。 */

/* 降载的记账写在状态行旁边：**没有降载时不写空话**，一旦有合并/丢弃/落后就必须写。 */
function updateShedIndicator() {
  const row = $("shedStat");
  if (!row) return;
  const text = shedVisible(app.shed, attachedView().mode) ? shedText(app.shed, app.running) : "";
  row.textContent = text;
  row.hidden = !text;
  const state = !text
    ? ""
    : (app.shed.overflow || app.shed.broadcastDropped)
      ? "warn"
      : app.shed.slowBatches
        ? "busy"
        : "ok";
  if (state) row.dataset.state = state;
  else delete row.dataset.state;
  row.title = [
    "实时降载只影响这里的显示；采集与证据落盘不经过它。",
    `批 ${app.shed.batches} 次 · 合并 ${app.shed.coalesced} 条 · 慢批 ${app.shed.slowBatches} 次`,
    `间隔 ${Math.round(app.shed.delayMs)} ms（预算 ${SHED_BATCH_BUDGET_MS} ms/批）· 最近一批 ${Math.round(app.shed.lastMs)} ms · 峰值 ${Math.round(app.shed.maxMs)} ms`,
    `队列上限 ${SHED_QUEUE_MAX} 条：满时丢**最旧**的（本轮已丢 ${app.shed.overflow}）`,
    `指标图按批节流：本批跳过 ${app.shed.metricsSkipped} 次（数据仍在证据文件里）`,
  ].join("\n");
}

/* 一条事件真正生效的地方。`touched` 非空 = 批量路径：**只进模型**，
 * 由 `flushRealtime()` 结束时统一落 DOM（大流量下卡住的正是"一行一次 DOM 写"）。
 * `touched` 是一个**按份取账本**的函数（）：一批里可能混着两条路的行。 */
function applyEvent(event, touched) {
  const defer = Boolean(touched);
  const store = laneStore(event);
  if (store === null) {
    /* 上一次会话的积压：不进任何窗口（`laneStore` 已经说过一次为什么）。
     * 控制类事件（状态/消息）也走同一道闸 —— **状态不许来自历史**。 */
    if (!defer) updateButtons();
    return;
  }
  // 契约闸：未分类的事件**不进任何窗口**，也不允许被任何一个 `case` 兜底捡走。
  const routed = eventToSource(event);
  if (routed.source === null) {
    noteUnclassified(event, routed.reason);
    if (!defer) updateButtons();
    return;
  }
  const add = (id, added) => {
    if (!touched || !added) return;
    const counts = touched(store);
    counts.set(id, (counts.get(id) || 0) + added);
  };
  switch (event.kind) {
    case "run_started":
      app.running = true;
      app.runId = event.run_id;
      /* 这一次 run 的行归**自动验证**那一份（）：
       * 用户此刻可能正在看离线包或实时观察 —— 那些窗口一动不动。 */
      app.receivingMode = "auto";
      app.views.auto.viewing = event.run_id;
      app.views.auto.review = null;
      resetSources(receivingStore());
      renderAssertions([]);
      renderTestResults(undefined, undefined);
      renderMetrics(null, "auto");
      renderPanic(null);
      renderSteps([]);
      showMessage(event.message, "");
      renderRunMeta({ run_id: event.run_id, result: "running", observe_seconds: $("observeSeconds").value });
      break;
    case "step":
      updateStepFromEvent(event);
      break;
    case "test_step":
      // 被测阶段（）：一条事件一次更新，卡片按 id 折叠。
      // ⚠️ T7：阶段卡只属于产生它的那一路 ⇒ 按**事件自己的来源**落进那一屏（run ⇒ auto、
      //    会话 ⇒ live）。以前是按“当前在看哪一屏”判的，于是人只要看着实时屏，
      //    一次 run 的阶段事件就被**丢掉**了（切回去是空的）。
      {
        const view = viewFor(stageEventMode(event));
        const firstOfThisPane = !stageBag(view).seen;
        applyTestStep(event, view);
        /* 需求 §4（MULTIOBS-001，2026-11-15 冻结）：每设备三子窗 **阶段默认折叠**。
         * 所以首条 `test_step` **不再自动展开**（旧口径 2026-10-12 的做法）：
         * 那一窗里卡都在，标签上会显示条数；要看得自己点开，点开之后就不受默认值插手。 */
        void firstOfThisPane;
        if (app.mode === stageEventMode(event)) renderStepCards();
      }
      break;
    case "test_step_refs":
      // T5 补写（decode 之后）：**只补坐标**，状态/耗时/判定一概不动。
      applyTestRefs(event, viewFor(stageEventMode(event)));
      if (app.mode === stageEventMode(event)) renderStepCards();
      break;
    case "live_test":
      // 受控批次的生命周期（`event=started|execution|finished`）：页面只用它回答
      // “屏幕上是哪一批”。阶段卡本身仍只由 `test_step` 喂 —— 不另建通道。
      // ⚠️ 一定要在**批次开始**那一刻清：等到收口再清就晚了 —— 第二批的 `test_step`
      //    会被上一批的终态挡掉（同一组 case_id），屏幕上还停在上一批的结果。
      if (String(event.event) === "started" && useLiveStageBatch(event.batch_id)
          && app.mode === "live") {
        renderStepCards();
      }
      break;
    case "tool":
      // ⚠️ 会话的「工具输出」窗口是 `io_events.jsonl` 的**派生视图**（跳过分块、离线还多一行
      //    标题）⇒ 它没有与文件对齐的行号，服务端也不给它 `line_no`（）。
      //    ⇒ 它按**行号**定位永远不成立（契约：拒绝，不拿一个差不多的行号跳过去）。
      //    但这一行的**身份**是服务端那条 io 事件 ⇒ 带上它的事件号（）：
      //    阶段卡上的 `{ source: "tool", event_seq: N }` 就是按它落到这一行的。
      // ⚠️ 终端直输是**一次一个键**，这里**不合并**：一条 TX 一行（行身份就是那条 io 事件）。
      add("tool", feed(store, "tool", event.line, event.ts, { defer, event_seq: event.event_seq }));
      break;
    case "raw":
      if (event.continuation) {
        continueLine(store, "raw", event.line, event.ts, { lineNo: event.line_no });
      } else {
        add("raw", feed(store, "raw", event.line, event.ts, { defer, lineNo: event.line_no }));
      }
      noteInstanceLine(event);
      /* 这一行也是**那一台设备容器**里的行（需求 §4）：按事件到达就把行推过去，
         容器里走的是同一套 `settle`（贴尾/裁旧/未读药丸）。
         ⚠️ 以前容器只靠每 2 s 从**有界缓冲**重推一遍（只留 400 行、推进用“看过多少条”记账）
            —— 到 400 行之后再也不推，屏幕上永远是最陈旧的那 400 行（用户 2026-11-18）。 */
      if (typeof pushInstanceLine === "function") {
        pushInstanceLine(event.instance_id, "raw", event.line, {
          continuation: Boolean(event.continuation), ts: event.ts, lineNo: event.line_no, defer,
        });
      }
      // 终端视图只吃下一行的 `term`（实时字节块）：行事件再喂一次就会双喂（实测字符被打散）。
      break;
    case "term":
      // 终端视图的**实时字节块**（与 raw.bin 同源）：敲字符、退格、回车到了就画。
      termFeedEvent(event, store);
      break;
    case "decoded":
      add("decoded", feed(store, "decoded", event.line, event.ts, { defer, lineNo: event.line_no }));
      if (typeof pushInstanceLine === "function") {
        pushInstanceLine(event.instance_id, "decoded", event.line, { ts: event.ts, lineNo: event.line_no, defer });
      }
      break;
    case "app_events":
      // 事件只追加未见过的行；视图是否跟着走由暂停/离底状态决定。
      // 指标序列与事件同源（后台一次解析），所以“图上的数”与“事件里的数”不会是两次解析；
      // 批量路径下由 `flushRealtime()` 一批画一次（节流）。
      add("events", appendEvents(store, event.events, event.ts, { defer, lineNo: event.line_no }));
      if (event.metrics && !defer) {
        const mode = String(event.origin || event.lane || "") === "live" ? "live" : "auto";
        applyMetrics(event.metrics, mode);
      }
      break;
    case "replay":
      /* 服务端的积压自述（）：**跳过了才说**，没跳过就安静 ——
       * 每次开页面都报一句"重放了 N 条"只会变成噪音。 */
      if (event.skipped) {
        // ⚠️ 截断这件事**要记下来**（）：从 SSE 接上来的窗从此不能假定"窗口第一行
        //    就是文件第 1 行"。**带行号的窗不受影响**（基准由第一行的 `line_no` 落），
        //    没带行号的窗（老服务 / run 那一路）才按 `paneFrameIssue` 逐窗降级。
        app.replayTruncated = true;
        showMessage(event.message, "warn", "observe");
      }
      break;
    case "panic":
      renderPanic(event.summary, (event.finding || {}).backtrace);
      break;
    case "assert": {
      // 与回放**同一条路径**：先把行收进模型，再整屏重画（域小结跟着对）。
      // 以前是直接往 DOM 追加一张卡 —— 那样“两个结论分开念”就只在回放里成立。
      app.assertionRows.push(event.assertion);
      renderAssertions(app.assertionRows);
      break;
    }
    case "info":
    case "error":
      showMessage(event.message, event.kind === "error" ? "fail" : "");
      break;
    case "observe_state":
      // 实时观察的状态迁移：连接/断开/重连，以及“被其他模式占用/串口消失”。
      // 状态与计数器都由服务端给，页面不自己推算（“大约连上了”不是一种状态）。
      if (event.observe && (!app.observe?.instance_id ||
          (app.connectingPort && app.connectingPort === event.observe.port) ||
          app.observe.instance_id === (event.instance_id || event.observe.instance_id))) {
        renderObserve({ ...event.observe, instance_id: event.instance_id || event.observe.instance_id,
          instances: app.observe?.instances || [] });
      }
      break;
    case "request_rejected":
      // Another tab (or an agent) tried to take the board and was refused. Say so
      // here too, otherwise their rejected click is invisible in this tab.
      showMessage(event.message, "warn");
      break;
    case "run_finished":
      app.running = false;
      showMessage(event.message, event.result === "PASS" ? "pass" : "fail");
      noteRunInAddress(event.run_id);
      refreshState();
      refreshRuns();
      // ⚠️ 自动装载：**不要**切走用户的屏（他可能正在看离线包或实时观察）。
      loadRunOrReport(event.run_id, { focus: false });
      break;
    default:
      break;
  }
  // 落窗的账：正文类事件记下它进了哪一窗（同一事件号进两窗 = 串窗，能被当场抓出来）。
  if (routed.source !== "control") noteRenderedEvent(event, routed.source);
  // 批量路径下由 `flushRealtime()` 一批调一次（按钮状态不需要每行都重算）。
  if (!defer) updateButtons();
}

function updateStepFromEvent(event) {
  const existing = app.steps.find((step) => step.name === event.step);
  if (existing) {
    existing.status = event.status;
    if (event.detail !== undefined) existing.detail = event.detail;
    if (event.duration_ms !== undefined) existing.duration_ms = event.duration_ms;
  } else {
    app.steps.push({ name: event.step, status: event.status, detail: event.detail || "", duration_ms: event.duration_ms });
  }
  renderSteps(app.steps);
}

/* 把事件游标退回“什么都不知道”并重连：
 * 服务重启后新总线的序号是小的，而页面手里的是旧的**大**号 —— 不复位就永远接不上。
 * 从 0 重连就是让服务端给一段**有界积压**（`replay_window`），而不是把整包重发。 */
function rebaseEventCursor() {
  app.lastSeq = 0;
  connectStream();
  return true;
}

function connectStream() {
  if (app.source) app.source.close();
  const source = createStream(`/api/stream?since=${app.lastSeq}`, {
    onMessage: (message) => handleEvent(JSON.parse(message.data)),
    onError: (failed) => {
      failed.close();
      if (app.source === failed) app.source = null;
      setTimeout(connectStream, 2000);
    },
  });
  app.source = source;
}


/* 把这一批记账**清零**（队列、阈值状态、在飞的 flush 定时器），并把状态行重画一次。
 * 这是 Hook 契约里 `shed.reset()` 的唯一实现 —— 组合根不再自己写这几个字段。 */
function resetShed() {
  app.queue = [];
  app.shed = createShedState();
  cancelFlushTimers();
  nextEarlyAt = 0;
  updateShedIndicator();
  return app.shed;
}


    return Object.freeze({
      applyEvent, connectStream, flushRealtime, handleEvent, nowMs, rebaseEventCursor,
      resetShed, scheduleFlush, updateShedIndicator, updateStepFromEvent,
    });
  }

  global.PWFeatureLiveStream = Object.freeze({ createLiveStreamFeature });
})(globalThis);
