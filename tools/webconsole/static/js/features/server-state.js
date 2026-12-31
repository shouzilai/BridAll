/* 服务端状态回读与按钮可用性：`/api/state` / `/api/runs` 轮询、run 进度行、“还差一步”与
 * 每个按钮此刻能不能点（以及为什么不能点）。
 *
 * 这一域的规矩：**只画事实**。所有“能不能点”的判断都来自服务端的就绪结论（`startReadiness`、
 * 端口的 `holding` / `blocked`），页面不自己推断；说得出原因才禁用，否则就让人点下去让服务端拒绝。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createServerStateFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createServerStateFeature(deps) {
    const { dom, state, api, models, hooks } = deps;
    const $ = dom;
    const app = state;
    const { getJson } = api;
    const { startReadiness } = models;
    const {
      applyDecodeRailDefault, applyDevicesSnapshot, captureConnected, currentCmdMode, liveRunConflict,
      noteBuild, rebaseEventCursor, releaseCapture, renderHistory, renderObserve,
      renderPortStatus, renderRunCatalog, renderRunMeta, renderRunPreview, renderSniffProgress,
      renderSteps, runTargetPort, selectedRunFacts, showMessage, stageBag, updateShedIndicator,
    } = hooks;

/* -------------------------------------------------------------------- state */
/* 采集窗口的**进度与最近证据**（）。
 *
 * 为什么必须有：窗口上限现在是 240 s，而受控序列在两次重启之间会有很长时间只是安静地等；
 * 没有这行时，操作者无法把"还在跑"与"卡死了"分开。这里只说三件**有据可查**的事：
 * 实际生效值、当前阶段、最近证据。
 *
 * ⚠️ "最近证据"只认设备发来的**原始字节**（服务端 `last_evidence_utc`）；
 * 主机自己写的 info 事件不算 —— 那会把"设备已经不响了"报成一切正常。 */
function renderRunProgress(run, steps) {
  const host = $("runProgress");
  if (!host) return;
  if (!run || !run.observe_started_utc) {
    host.hidden = true;
    host.textContent = "";
    return;
  }
  const total = Number(run.observe_seconds) || 0;
  const startedAt = Date.parse(run.observe_started_utc);
  const now = Date.now();
  const elapsed = Number.isNaN(startedAt) ? 0 : Math.max(0, (now - startedAt) / 1000);
  const runningStep = (steps || []).find((step) => step.status === "running");
  const runningStage = Array.from(stageBag().rows.values()).find((row) => row.status === "running");
  const lastAt = Date.parse(run.last_evidence_utc || "");
  const since = Number.isNaN(lastAt) ? null : Math.max(0, (now - lastAt) / 1000);
  host.textContent = [
    `进行中 · ${elapsed.toFixed(0)} / ${total ? total.toFixed(0) : "?"} s`,
    `当前：${runningStage ? runningStage.label : (runningStep ? runningStep.name : "（准备中）")}`,
    since === null ? "最近证据：还没收到字节" : `最近证据：${since.toFixed(0)} s 前`,
  ].join("\n");
  host.hidden = false;
}

async function refreshState() {
  // SSE may advance while this HTTP snapshot is in flight. Compare against
  // the cursor at dispatch, never the newer cursor at response time.
  const requestedSeq = app.lastSeq;
  try {
    const viewAtRequest = app.observe?.instance_id;
    const state = await getJson("/api/state");
    if (viewAtRequest !== app.observe?.instance_id) return;
    const buildMovedReason = noteBuild(state.build);
    /* ⚠️ 用户实测（2026-10-17）：服务重启后总线序号**从头开始**，而页面的 `app.lastSeq`
     * 还停着重启前那个大数 ⇒ `handleEvent()` 里 `event.seq <= app.lastSeq` 把之后**每一条**
     * 事件都静默丢掉：六个阶段永远“等待”、run 的结果与结束提示都到不了页面
     * （刷新一下又全对，所以特别难认）。两条判据任一条成立就当换了新总线：
     * ① 构建戳说进程换了；② 广播水位比我的游标还低（序号回退）。 */
    const watermarkSeq = Number((state.broadcast || {}).seq) || 0;
    if (buildMovedReason === "restart" || requestedSeq > watermarkSeq) rebaseEventCursor();
    // 设备登记要在手上：`updateButtons()` 里判断"实时观察会不会挡住这次 run"要用它
    // （每个目标的 device_key → 那块板的口）。
    app.devices = Array.isArray(state.devices) ? state.devices : [];
    //  / D5：嗅探结果只是**读回来画**（这一段每隔 2 s 跑一遍，而嗅探必须是
    // 用户点的 —— 这里绝不许自己去发 `/api/sniff`）。写入口在功能域里。
    devices.applySnapshot(state.sniff);
    // 需求 §12.3：进度只读服务端那份快照（本函数每 2 s 跑一遍，**不发**任何动作）。
    // ⚠️ 它同时负责把**逐口已经问完的卡片**画出来（`sniff.partial`）—— 于是不再单独
    //    调一次 `renderSniffCards()`（那会把同一批卡片每 2 s 重建两遍）。
    // 采集窗口的生效区间（）：输入框的 min/max 跟着 core 走。
    app.observeLimits = state.observe_limits || {};
    renderRunCatalog(state.web_catalog, Boolean(app.webCatalog));
    app.platformAssemblies = (state.platform && state.platform.assemblies) || [];
    renderObserve(state.observe);
    renderSniffProgress();   // 端口占用与本次快照同步，不能继承上一次嗅探的占用状态。
    // ：这一路不解码时把解码窗默认收成标签。
    // ⚠️ 放在**这里**（每次状态刷新必经，且在 catalog 更新之后）而不是 `renderDecodeWhy()` 里：
    //    那个函数只画“解码窗底那一行说明”，它在这条路径上不一定被调到 —— 我第一版放在那里，
    //    浏览器里一连串“为什么没收”就是这个原因。
    applyDecodeRailDefault(state.observe);
    app.running = Boolean(state.busy);
    /* ⚠️ 用户实测（2026-10-17）：跑完那一刻 `active_run` 变空，于是**结果行与六个阶段都不再刷新** ——
     * 屏幕上永远停在开跑前的占位（`结果 INCOMPLETE`、六步“等待”），PASS/FAIL 都没有提示。
     * 服务端 `last_run` 在跑完之后**仍然带着终态**（result/duration/assertion_summary + 六步），
     * 所以这里一并用它：只要用户没有在回看**另一次** run，就按服务端给的画。
     * 回看另一次 run 时不许被覆盖（那是他自己选的那一份）。 */
    const liveRun = state.active_run || state.last_run || null;
    const reviewingAnother = Boolean(app.viewing && liveRun && app.viewing !== liveRun.run_id);
    if (state.steps && state.steps.length) {
      app.steps = state.steps;
      if (state.busy || !reviewingAnother) renderSteps(app.steps);
    }
    if (liveRun && !reviewingAnother) {
      app.runId = liveRun.run_id;
      renderRunMeta(liveRun);
    }
    renderRunProgress(liveRun, state.steps || []);
    // 广播自述（L5）：服务端的序号水位与"因为订阅者跟不上而挤掉"的条数。
    // 落后多少条、有没有我**根本没见过**的事件，都要在状态行里说出来 ——
    // 页面自己看不见的东西，不能靠"看起来正常"蒙过去。
    const broadcast = state.broadcast || {};
    const shed = Object.assign({}, app.shed);
    const watermark = Number(broadcast.seq) || 0;
    shed.behind = watermark > app.lastSeq ? watermark - app.lastSeq : 0;
    shed.broadcastDropped = Number(broadcast.dropped) || 0;
    app.shed = shed;
    updateShedIndicator();
    /* 页脚（用户口径 2026-10-11 → 2026-10-12）：**正常态什么都不说** ——
     * 证据目录、服务在跑、锁归属这些都属“平台自己的现场”，诊断时才要看；
     * 只有**真的被挡住**时才在这里写一句直接原因（其余一个字段都不上屏）。 */
    const lock = state.server.workspace_lock;
    const blocked = lock ? `工作区被 ${lock.kind || "别的实例"} 占着` : "";
    $("footer").textContent = blocked;
    $("footer").hidden = !blocked;
    $("footer").title = "";
    updateButtons();
  } catch (error) {
    showMessage(`无法读取服务状态：${error.message}`, "fail");
  }
}

async function refreshRuns() {
  try {
    const payload = await getJson("/api/runs");
    app.runs = payload.runs || [];
    app.runsState = "ready";
    app.runsError = "";
  } catch (error) {
    /* 历史列表不是关键路径：**记下失败**并如实画出来，不抛、也不清掉上一次的行冒充成功。 */
    app.runsState = "error";
    app.runsError = error.message;
  }
  renderHistory();
}

/* “启动自动验证”现在能不能按、按不下去还差什么（）。
 *
 * 用户的现场原话是：点了“启动自动验证”**没有反应**。三个原因都真的存在过：
 *  1. 那个口正被实时观察拿着 —— 按钮本来是灰的，原因只在 tooltip 里；
 *  2. 所选固件会覆盖 Flash 而“逐次确认”没勾 —— 按钮**看着能按**，点完只往四个窗口
 *     下面的 `#runMessage` 写一行（那个位置在按钮上面一屏之外，屏幕上什么都没变）；
 *  3. 浏览器把 `confirm()` 吞掉了 —— 代码里 `if (!confirmed) return;`，一句都不说。
 *
 * 所以这里把“为什么”算成一份**可以显示**的东西：`blocked`（按钮灰掉）+ `hint`
 * （就在按钮旁边的一行话）+ `reason`（tooltip）。纯函数：宿主模型回归直接喂它组合。
 */

/* 一次被拒绝的启动：说清原因，并把“要动的那一个控件”括起来（）。
 * 只往屏幕另一头的 `#runMessage` 写一行，等于没说 —— 现场看到的就是“点了没反应”。
 * ⚠️ **不许用 `scrollIntoView`**：PW-UX-001 是用户实测踩出来的（一跳转整页跟着乱跳），
 *    那是全家禁止的。这里要指的控件（逐次确认框 / 测试用例表）本来就紧挨着按钮。
 * ⚠️ D8-R（§11.1）：低频选项收在默认折叠的「更多设置」里 ⇒ 要指的控件可能正藏着，
 *    先把它摊开，否则  好不容易做出来的“原因就在旁边”会因为折叠而失效。
 */
function refuseStart(text, anchorId) {
  showMessage(text, "fail");
  const anchor = anchorId ? $(anchorId) : null;
  if (!anchor) return;
  if (anchor.closest("#moreOptions")) moreOptionsOpen(true);
  anchor.classList.add("attn");
  setTimeout(() => anchor.classList.remove("attn"), 2400);
}

/* 「更多设置」（§11.1：低频选项默认收起）——只在同一个外框里多一行，不另起面板。 */
function moreOptionsOpen(open) {
  const host = $("moreOptions");
  const button = $("moreToggle");
  if (!host) return;
  const want = Boolean(open);
  host.hidden = !want;
  app.moreOpen = want;
  if (button) {
    button.setAttribute("aria-expanded", want ? "true" : "false");
    button.textContent = want ? "收起设置" : "更多设置";
  }
}

function updateButtons() {
  const observe = app.observe || {};
  const holding = Boolean(observe.holding);
  const live = app.mode === "live";
  const start = $("startRun");
  if (start) {
    // 三种情况下不允许启动：已经有 run、不在自动验证模式、**这次 run 要用的那个串口**被实时观察拿着。
    // ⚠️ 第三条必须按端口比（`liveRunConflict`），不能"有实时观察就拦" —— 实时观察在 COM<n> 而这次
    //    要跑板 A（COM<n>）时，它本来就该能启动（服务端的闸门也是按端口的）。
    // 服务端会再拒一次（409）—— 页面上的禁用只是让原因显出来。
    const selection = selectedRunFacts();
    const blocked = liveRunConflict(observe, runTargetPort());
    // ⚠️ ：“逐次确认没勾”**不**变成 disabled：灰按钮说不出话（点下去也没有任何
    //    反应，那正是用户报的那件事）。它变成按钮旁边一行**看得见**的提示。
    const readiness = startReadiness(selection, {
      running: app.running,
      mode: app.mode,
      portBlocked: blocked,
      ownPort: observe.port,
      confirmFlash: Boolean($("flashConfirm") && $("flashConfirm").checked),
    });
    start.disabled = readiness.blocked;
    start.title = readiness.reason;
    const hint = $("startHint");
    if (hint) {
      hint.hidden = !readiness.hint;
      hint.textContent = readiness.hint;
      hint.dataset.kind = readiness.hint ? "warn" : "";
    }
  }
  if ($("cancelRun")) $("cancelRun").disabled = !app.running || !app.runId;
  const sniffButton = $("sniffBtn");
  if (sniffButton) {
    // ⚠️ 只挡“我正在嗅”这一件事。**不许**写成“有 run 在跑就不让嗅” —— 那正是  的
    // 同一个错：闸门要按**端口**判（服务端 `_port_conflict` 就是逐口判的），
    // 一个口被 run 占着，不代表别的口不能嗅；写成全局拦会把能做的事也挡掉。
    // 真被占着的那个口会在卡片上如实写成“端口被其他 owner 占用”。
    // ⚠️ D8：禁用与文字现在由三态机（`setSniffButton`）管，这里只改 title。
    sniffButton.disabled = app.sniffBusy;
    sniffButton.title = app.sniffBusy
      ? "正在检测…"
      : "检测本机已登记的通信口：只读身份，不烧录、不复位、不清设备数据";
  }
  const connect = $("observeConnect");
  if (connect) {
    //  / D6 + 用户口径（2026-10-10）：不再有“设备”下拉 —— 连哪一台设备**只**由
    // 本次嗅探选中的那张卡片决定（口就是服务端算出来的硬件通信口）。没选卡片就不让连，
    // 宁可把按钮禁掉也不猜一个口（“不确定的事不允许用猜去补”）。
    // ⚠️ 用户口径（2026-10-13）：**连接的条件只有“这个通信口存在、可用、没被占用”**。
    //    身份未知 / 零匹配 / 多匹配一律**不再拦连接**（连上之后会话自己会去问身份，
    //    问不出来就按原始串口收字节）—— D9 那套“身份驱动观察组合”只管**装配**
    //    （哪一份固件、字典、解码能力、用例目录），不是进门的门槛。
    // “这个口能不能连”只看卡片上服务端算好的 `available`（它带着理由）。
    const combo = app.observeCombo || { available: false, note: "", firmware_id: "", usable: false };
    const card = app.selectedCard;
    const portOk = Boolean(card) && card.available !== false;
    const activePorts = new Set((observe.instances || []).filter(r => r.holding).map(r => r.port));
    const selected = app.selectedCards || [];
    const pending = selected.filter(c => !activePorts.has(c.port));
    const allConnected = selected.length > 0 && !pending.length;
    connect.textContent = selected.length > 1 && pending.length ? `连接 ${pending.length} 台` : "连接";
    connect.disabled = !live || allConnected || app.running || !card || !portOk;
    connect.title = app.running
      ? "自动验证正在占用串口：等它结束或先取消"
      : allConnected ? "所选端口已由实时观察持有，交给其他工具前请先断开"
        : !card ? "先在设备卡片里选一个通信口（没检测过就点一次「嗅探」）"
          : !portOk
            ? `${card.port} 现在不能连接：${card.available_reason || "这个口不可用"}`
            : selected.length > 1 ? `将连接：${pending.map(c => c.port).join("、")}`
            : `连到 #${card.num} ${card.port}`
              + (combo.firmware_id ? `（按实测身份：${combo.firmware_id}）` : "");
  }
  const disconnect = $("observeDisconnect");
  if (disconnect) {
    disconnect.disabled = !live || !holding;
    disconnect.title = holding ? `只断开当前设备 ${observe.device?.port || observe.port || ""}` : "当前没有连接";
  }
  const again = $("observeReconnect");
  if (again) {
    const pendingRelease = observe.state === "release_failed";
    again.disabled = !live || app.running || pendingRelease || !(observe.target || observe.device);
    again.title = pendingRelease ? "请先重试断开" : app.running
      ? "自动验证正在占用串口：等它结束"
      : "关闭并重新打开串口：不复位、不清设备数据；成功后自动查询身份";
  }
  // 连着的时候不让换设备：一次只连一个（服务端也会拒绝直接切）。
  // （“连哪一台”的入口只有一个：上面那排设备卡片 —— 见 2026-10-10 的用户口径。）
  // 换“观察哪一份固件”也是同一个规矩：正握着串口时不让换（先断开）。
  if ($("observeFirmware")) {
    $("observeFirmware").disabled = !live || holding;
    $("observeFirmware").title = holding
      ? "正在观察：要换目标（固件）请先断开（服务端也会拒绝直接切）"
      : "换一份固件观察：只换选中项，不连接、不打开串口、不发字节";
  }
  // 命令框：只有「已连接」才能发字节；HEX 模式下不追加行结束符，那个选择框就没意义。
  const canSend = live && observe.state === "connected";
  if ($("observeCmdSend")) {
    $("observeCmdSend").disabled = !canSend;
    $("observeCmdSend").title = canSend ? "把输入变成字节发出去（回车也可以）" : "只有「已连接」时才能发送字节";
  }
  if ($("observeCmdInput")) $("observeCmdInput").disabled = !canSend;
  if ($("observeCmdMode")) $("observeCmdMode").disabled = !live;
  if ($("observeLineEnding")) {
    $("observeLineEnding").disabled = !live || currentCmdMode() === "hex";
  }
  // 窗口内直敲：没连着就不把键盘给窗口（没设备可收字节）；连着时窗口自己的状态说了算。
  if (!captureConnected()) releaseCapture();
  hooks.refreshQuick();
  //  / D8：端口/身份就绪那一格要跟着“选中的卡片 / 撞不撞口”一起动。
  // 它由状态轮询、切模式、选卡片三处驱动 —— 放在 `updateButtons()` 末尾就只算一处。
  renderPortStatus();
  // “本次将执行”的摘要与选择同源（只在页面上写文字，不触发动作）。
  renderRunPreview();
}

    return Object.freeze({
      moreOptionsOpen, refreshRuns, refreshState, refuseStart, renderRunProgress, updateButtons,
    });
  }

  global.PWFeatureServerState = Object.freeze({ createServerStateFeature });
})(globalThis);
