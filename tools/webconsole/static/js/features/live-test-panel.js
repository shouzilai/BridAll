/* 受控测试面板与串口参数行（实时观察那一屏的两块控制面）。
 *
 * 受控用例**能不能跑**只由服务端说（目录 = 范围 + 生命周期 + 能力要求），页面照抄理由；
 * 启动/取消是显式动作，各走一条路由。串口参数行只发“设置”意图，真正打开仍由服务端做。
 *
 * 本域状态写口只有这里：`identDetailFor` / `identDetailOpen` / `identDetailSay` / `liveTestPicked`。
 * ⚠️ 已知的跨域写入（保持原行为）：`renderObserve()` 会写 `app.observe` / `app.observeSeen`，
 *    `observeAction()` 会切 `app.mode` —— 这些属于“观察状态 / 模式切换”，等对应域迁移时再收口。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createLiveTestPanelFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createLiveTestPanelFeature(deps) {
    const { dom, state, models, hooks } = deps;
    const $ = dom;
    const app = state;
    const {
      identityDetailSay, identityHoverTitle, identitySummary, liveTestCaseMeta, liveTestStatusSay,
      observeCounters, observeSelectionNote, observeStats, say, sayTitle, instanceId, shortTime,
    } = models;
    const {
      applyStagePaneDefault, flushHeldReplayLines, refreshSessions, refreshState, renderStepCards,
      restoreLiveStagesFromState, syncLiveStageConclusion, updateButtons, updateLogIndicators,
      useLiveStageBatch,
    } = hooks;
    /* 这七样住在观察屏域里（**const** 别名）⇒ 只能**延迟取**：解构会立即求值，那就撞 TDZ 了。 */
    const evidenceSession = (...args) => observeScreen.evidenceSession(...args);
    const notifyObserve = (...args) => observeScreen.notifyObserve(...args);
    const observeStatSay = (...args) => observeScreen.observeStatSay(...args);
    const renderDecodeWhy = (...args) => observeScreen.renderDecodeWhy(...args);
    const renderIdentDetail = (...args) => observeScreen.renderIdentDetail(...args);
    const renderObserveTargets = (...args) => observeScreen.renderObserveTargets(...args);
    const renderInstanceList = (...args) => observeScreen.renderInstanceList(...args);
    const renderDiskLine = (...args) => observeScreen.renderDiskLine(...args);
    const startLiveWindows = (...args) => observeScreen.startLiveWindows(...args);

/* ---------------------------------------------- 受控测试（ / L4b）
 * 页面在这条路上只做三件事：把**服务端给的目录**画出来、把选中的用例交上去、显示
 * 这一批跑到哪了。能不能跑、为什么不能，全在服务端（`live_test_catalog` 的逐条
 * `reason`）—— 页面照抄那句话，不自己判兼容性、不自己拼命令、也不自己估耗时
 * （需求 §8）。刷新不重复执行：页面**从不**自动启动，状态全部来自 `/api/state`。 */
function liveTestRows() {
  const block = (app.observe && app.observe.live_test_catalog) || null;
  return block && Array.isArray(block.cases) ? block.cases : [];
}


/* 这一批跑到哪了（纯函数：模型回归直接喂它）。
 *
 * 用户口径（2026-10-12 晚）：屏幕上**只留“跑着：…”**那一句（那件事需要人立刻知道）；
 * 收口之后不再在屏幕上写一条「已收口：PASS（PASS 2）」—— 它是**总结**，
 * 而“结果”已经在每张阶段卡上（PASS/FAIL + 耗时），那句总结挂到悬停里（`full`）。
 * ⚠️ 所以 `text` 是“屏幕上那一句”，`full` 是“完整那一句”（含收口总结）——
 * 调用方不能拿 `full` 当屏幕文案（那正是用户要去掉的那一类句子）。 */

/** 完整那一句（给悬停与证据口径用；**不再上屏幕**）。 */

function renderLiveTests() {
  const list = $("liveTestCases");
  if (!list) return;
  const block = (app.observe && app.observe.live_test_catalog) || null;
  const snapshot = (app.observe && app.observe.live_tests) || null;
  const fullReason = block ? String(block.reason || "") : "还没有实时观察的会话事实";
  /* `applicable === false` = 这个间题在**这一条会话上不成立**（身份未识别、按原始串口工作，
   * 用户口径 2026-10-13）：屏幕上只说「不适用」，完整那句（服务端给的）在悬停里。 */
  const applicable = !(block && block.applicable === false);
  /* 用户口径（2026-10-12 晚）：“还没连接设备 ⇒ 连接之后才能跑受控测试”这种**当然的事**
   * 不在屏幕上说：那时候面板本来就是空的、两个按钮本来就是灰的。
   * ⚠️ 理由本身没删：它挂在面板的悬停上（`#liveTestPanel.title`）。
   * 连着的时候那些理由照旧显示（“项目包没声明协议”/“这一条能力不满足”都得看得见）。 */
  const connected = String((app.observe && app.observe.state) || "") === "connected";
  const screen = !connected ? "" : (applicable ? fullReason : (fullReason ? "不适用" : ""));
  if ($("liveTestReason")) {
    $("liveTestReason").textContent = screen;
    $("liveTestReason").hidden = !screen;
  }
  if ($("liveTestPanel")) $("liveTestPanel").title = screen === fullReason ? "" : fullReason;
  const pickedBefore = app.liveTestPicked instanceof Set ? app.liveTestPicked : new Set();
  const picked = new Set();
  list.textContent = "";
  for (const row of liveTestRows()) {
    const item = document.createElement("li");
    item.className = "live-test-case";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.id = `liveCase-${row.id}`;
    box.disabled = !row.selectable;
    box.checked = Boolean(row.selectable) && pickedBefore.has(row.id);
    if (!row.selectable) box.title = row.screen_reason || "这一条现在不能选";
    box.addEventListener("change", () => {
      if (box.checked) picked.add(row.id);
      else picked.delete(row.id);
      app.liveTestPicked = picked;
      updateLiveTestButtons();
    });
    if (box.checked) picked.add(row.id);
    const name = document.createElement("label");
    name.htmlFor = box.id;
    name.textContent = row.label;
    const meta = document.createElement("span");
    meta.className = "hint";
    meta.textContent = liveTestCaseMeta(row);
    item.append(box, name, meta);
    list.append(item);
  }
  app.liveTestPicked = picked;
  if ($("liveTestStatus")) {
    // 屏幕上只留“跑着：…”；收口总结进悬停（用户口径 2026-10-12 晚）。
    const say = liveTestStatusSay(snapshot);
    $("liveTestStatus").textContent = say.text;
    $("liveTestStatus").hidden = !say.text;
    $("liveTestStatus").title = say.full;
  }
  updateLiveTestButtons();
}

/** 两个按钮的可用性：能不能开始只看“选了一条可选用例且没有在跑的批次”。 */
function updateLiveTestButtons() {
  const running = liveTestRunningBatch();
  const picked = app.liveTestPicked instanceof Set ? app.liveTestPicked : new Set();
  const selectable = liveTestRows().filter((row) => row.selectable && picked.has(row.id));
  if ($("startLiveTests")) $("startLiveTests").disabled = Boolean(running) || !selectable.length;
  if ($("cancelLiveTests")) $("cancelLiveTests").disabled = !running;
}

function liveTestRunningBatch() {
  const snapshot = (app.observe && app.observe.live_tests) || null;
  const batch = snapshot && snapshot.batch;
  return batch && String(batch.status) === "RUNNING" ? batch : null;
}

async function startLiveTests() {
  const picked = app.liveTestPicked instanceof Set ? app.liveTestPicked : new Set();
  const cases = liveTestRows()
    .filter((row) => row.selectable && picked.has(row.id))
    .map((row) => ({ case_id: row.id, version: row.version, parameters: {} }));
  if (!cases.length) {
    showMessage("先选一条可执行的用例", "warn", "observe");
    return;
  }
  if ($("startLiveTests")) $("startLiveTests").disabled = true;
  try {
    // MULTIOBS-001 / M3：受控用例也要指名**哪一路**（两台同型号时各跑各的批次）。
    await postJson("/api/observe/tests/start", { cases, instance_id: instanceId(app.observe) });
  } catch (error) {
    showMessage(`受控测试没能启动：${error.message}`, "fail", "observe");
  }
  await refreshState();
}

async function cancelLiveTests() {
  if ($("cancelLiveTests")) $("cancelLiveTests").disabled = true;
  try {
    await postJson("/api/observe/tests/cancel", {
      reason: `使用者在页面上取消了这一批（${CLIENT.label}）`,
      instance_id: instanceId(app.observe),
    });
  } catch (error) {
    showMessage(`取消失败：${error.message}`, "fail", "observe");
  }
  await refreshState();
}

/* 需求 §6.10：基础串口参数（波特率 / 数据位 / 校验位 / 停止位）。
 * ⚠️ 选项与现值都**来自服务端**（`observe.serial`）：页面不自己维护第二份默认值 ——
 *    否则“页面显示 115200、服务端其实用 9600”这类错会静默存在。
 * ⚠️ 选项只在第一次填（`dataset.filled`）：每 2 秒一次的重画不能把用户刚选的项冲掉。 */
const SERIAL_LABELS = { baud: "波特率", bytesize: "数据位", parity: "校验位", stopbits: "停止位" };

function serialFields() {
  return {
    baud: $("serialBaud"),
    bytesize: $("serialBytesize"),
    parity: $("serialParity"),
    stopbits: $("serialStopbits"),
  };
}

function renderSerial(serial) {
  const fields = serialFields();
  if (!serial || !fields.baud) return;
  const choices = serial.choices || {};
  const cards = app.selectedCards || [];
  const picker = $("serialDevice");
  const multi = cards.length > 1;
  const ports = cards.map(card => String(card.port));
  const drafts = app.serialDrafts || (app.serialDrafts = Object.create(null));
  if (picker) {
    $("serialDeviceField").hidden = !multi;
    if (picker.dataset.ports !== JSON.stringify(ports)) {
      const old = picker.value;
      picker.replaceChildren(...ports.map(port => new Option(port, port)));
      if (ports.includes(old)) picker.value = old;
      picker.dataset.ports = JSON.stringify(ports);
    }
    picker.onchange = () => renderSerial(serial);
  }
  const editing = multi && picker ? picker.value : "";
  const effective = editing ? drafts[editing] || {} : serial.effective || {};
  for (const [name, node] of Object.entries(fields)) {
    if (!node) continue;
    if (!node.dataset.filled) {
      node.textContent = "";
      for (const value of Array.isArray(choices[name]) ? choices[name] : []) {
        const option = document.createElement("option");
        option.value = String(value);
        option.textContent = String(value);
        node.appendChild(option);
      }
      node.dataset.filled = "1";
    }
    if (editing) {
      if (!node.querySelector('option[value=""]')) node.prepend(new Option("设备默认", ""));
      node.value = effective[name] || "";
      node.onchange = () => {
        const draft = drafts[editing] || (drafts[editing] = {});
        if (node.value) draft[name] = node.value; else delete draft[name];
      };
      continue;
    }
    node.querySelector('option[value=""]')?.remove();
    node.onchange = null;
    // 用户正在改这一格时不要动它（轮询会把光标下的选择冲回去）。
    if (document.activeElement !== node && name in effective) node.value = String(effective[name]);
  }
  const row = $("serialRow");
  if (!row) return;
  const refused = serial.refused || {};
  const names = Object.keys(refused);
  row.dataset.state = names.length ? "partial" : "ok";
  row.title = names.length
    ? "上一次打开时没设上的项："
      + names.map((name) => `${SERIAL_LABELS[name] || name}（${refused[name]}）`).join("；")
    : "串口参数：连接与重连时生效（在打开口**之前**设上去）";
}

/* 连接 / 重连请求里的串口参数（就那几个 select 的现值）。 */
function serialRequest() {
  const rows = {};
  for (const [name, node] of Object.entries(serialFields())) {
    if (node && node.value) rows[name] = node.value;
  }
  return rows;
}

function renderObserve(observe) {
  if (!observe) return;
  renderSerial(observe.serial);
  const first = app.observe === null;
  const previous = app.observe;
  const previousState = previous ? previous.state : null;
  app.observe = observe;
  app.observeSeen = true;
  if (previousState !== observe.state || previous?.instance_id !== observe.instance_id) {
    hooks.renderSniffCards();
  }
  hooks.syncLiveStores(observe);
  // 状态一到就把"存着的那批实时行"按会话号判一遍（）。
  flushHeldReplayLines();
  if ($("observeState")) {
    const port = observe.device?.port || (observe.state !== "idle" && observe.port);
    const where = port ? ` · ${port}` : "";
    $("observeState").textContent = `${observe.state_label}${where}`;
    $("observeState").dataset.state = observe.state;
    // 屏幕上只留结论；服务端那句“已打开 COM<n> @ 115200；打开时未写 dtr/rts，设备没有被复位”
    // （`observe.detail`）挂在悬停上 —— 它原本是连接成功时那条消息的正文（用户口径 2026-10-12
    // 不再常驻），但事实本身没删：没复位、没写调制线，想核的时候 hover 就能看到。
    const activity = observe.state === "connected" && observe.session
      ? ["本次打开后", "最近发送 " + shortTime(observe.session.last_tx_utc),
         "最近接收 " + shortTime(observe.session.last_rx_utc)].join(" · ") : "";
    $("observeState").title = [`${observe.state_label}${where}`, observe.detail, activity]
      .filter(Boolean).join("\n");
  }
  // D8：控制区**紧凑** —— 状态行只留波特率/时长/io 事件（端口与状态在左边那一行），
  // 收发计数单独一格（`TX 348 B | RX 12.6 KiB`），详细的那一行挂 title 上。
  if ($("observeStat")) {
    const stat = observeStatSay(observe);
    $("observeStat").textContent = stat.text;
    // 详细那一行（有会话号 / 证据目录 / 收发数）挂在 title 上；档位收起了什么也在这里说。
    $("observeStat").title = sayTitle(stat, observeStats(observe));
  }
  const counts = observeCounters(observe);
  if ($("observeTx")) $("observeTx").textContent = counts.tx;
  if ($("observeRx")) $("observeRx").textContent = counts.rx;
  if ($("observeCounters")) $("observeCounters").title = counts.title;
  // 刷新页面后把**这一批**的阶段从状态快照里重建（阶段卡不该因为按了一下 F5 就没了）。
  // 顺序要紧：先确认“现在说的是哪一批”（换了批就清掉上一批的卡），再去重建内容。
  const batch = ((app.observe && app.observe.live_tests) || {}).batch;
  useLiveStageBatch(batch && batch.batch_id);
  restoreLiveStagesFromState();
  if (syncLiveStageConclusion(batch) && app.mode === "live") renderStepCards();
  // 阶段窗的默认值（没有阶段就收成竖排标签）必须在这之后判：这一屏到底有没有卡，
  // 要看状态快照。实测踩过：抢在状态前面就收，会把“刚刷新、这一批已经跑完”的那一窗
  // 收起来——卡还在里面，屏幕上却只剩一个竖排标签。
  applyStagePaneDefault(app.mode);
  if ($("observeIdent")) {
    /* 用户口径（2026-10-11 验收 P1）：「主界面仅保留身份结论，例如“身份已确认 / 字典不匹配”；
     * 完整原因和字典清单移入悬停或详情入口」。
     * ⇒ 这一格屏幕上只有几枚**结论 chip**；自报字段、字典来源与条数、拒绝解码的原因与
     *    可用字典清单、平台还不能做什么，全在「详情」与悬停里（`identityDetailSay()`）。 */
    const summary = identitySummary(observe);
    const chips = [
      ["identSwitch", observeSelectionNote(observe), "warn"],
      ["identChip", summary.label, summary.kind],
      ["identDict", summary.dictLabel, summary.dictKind],
      ["identDecode", summary.decodeLabel, summary.decodeKind],
    ];
    for (const [id, text, kind] of chips) {
      const el = $(id);
      if (!el) continue;
      el.textContent = text || "";
      el.hidden = !text;
      if (kind) el.dataset.kind = kind;
      else el.removeAttribute("data-kind");
    }
    // 依据（长句）**不进 DOM**，只留着给「详情」与 title：不点就一点都不占高度。
    const detail = identityDetailSay(observe);
    const where = (observe.device && observe.device.port) || observe.port || "";
    if (app.identDetailFor !== where) {
      // 换了设备就不沿用上一台展开的详情（ 的同一条口径）。
      app.identDetailFor = where;
      app.identDetailOpen = false;
    }
    app.identDetailSay = detail;
    if ($("identChip")) $("identChip").title = summary.label;
    renderIdentDetail();
  }
  renderObserveTargets(observe);
  renderInstanceList(observe);
  renderDiskLine(observe);
  renderLiveTests();
  applyLineEndingDefault(observe);
  applyBackspaceDefault(observe);
  applyTerminalProjection(observe);
  // 捕获状态跟“连没连上”有关：没连着就不把键盘给窗口（没设备可发字节）。
  // 平台不识别固件能力，所以这里不判断“支持不支持终端”。
  if (!captureConnected()) releaseCapture();
  else renderCapture();
  // 解码窗口里那条"为什么现在没有内容"的常驻说明：来源是服务端自己写的 decode.reason。
  renderDecodeWhy(observe);
  // 四窗已在重放之前按会话切换，这里只重置本次交互状态。
  // 会话结束时不需要做什么：服务端会在事件流里报“会话 … 结束”，工具窗口自己会说。
  const session = evidenceSession(observe);
  const previousSession = evidenceSession(previous);
  if (session && session.session_id !== (previousSession && previousSession.session_id)
    && (observe.session || first)) {
    startLiveWindows();
  }
  updateButtons();
  if (!first && previousState !== observe.state) notifyObserve(observe);
  // 串口所有权一变（接上/断开）就把会话清单刷新一遍：刚结束的那次应该马上能回看
  // （需求 §9.1-10）。刷新只读目录，不碰串口。
  if (first || Boolean(previous && previous.holding) !== Boolean(observe.holding)) refreshSessions();
  refreshCmdHint();
  // ⚠️ 下载链接的说明跟着**解码状态**走（没解码时不给 decoded.log、结构化事件改指
  //    io_events.jsonl）。不在这里刷一下的话，标题会停在"身份确定之前"的那个快照上 ——
  //    页面上的身份已经更新、链接却还在说"还没查身份"（真机验收看到的）。
  updateLogIndicators(app.log);
}

async function observeAction(path, body) {
  try {
    const payload = await postJson(path, body || {});
    if (payload.observe) renderObserve(payload.observe);
  } catch (error) {
    showMessage(`实时观察请求被拒绝：${error.message}`, "fail", "observe");
  }
  refreshState();
}

    /* 「详情」入口（P1）：只改本屏的显示（把已经算好的那段原文摊开/收起），不发任何请求。
     * 组合根只调这一个动作 —— 状态写口留在这里。 */
    function toggleDetail() {
      app.identDetailOpen = !app.identDetailOpen;
      if (app.identDetailOpen) $("liveTestsMenu").open = false;
      renderIdentDetail();
    }

    return Object.freeze({
      renderObserve, renderLiveTests, updateLiveTestButtons, liveTestRows, liveTestRunningBatch,
      startLiveTests, cancelLiveTests, observeAction, renderSerial, serialFields, serialRequest,
      toggleDetail,
    });
  }

  global.PWFeatureLiveTestPanel = Object.freeze({ createLiveTestPanelFeature });
})(globalThis);
