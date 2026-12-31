/* 运行模式：三种模式共用一个调试台（自动验证 / 实时观察 / 离线诊断）。
 *
 * 切换模式**不触发任何动作**：不编译、不烧录、不复位、不操作 DTR/RTS、不清理设备数据（需求 §1）。
 * “谁拿着串口”由服务端的串口所有权状态机保证，页面只负责把它画出来，并在按钮上说清现在能不能点、
 * 为什么不能点。这是**纯粹的显示动作**：最多再读一次 `/api/state` 把当前所有权画准。
 *
 * ⚠️ 模式与本机偏好一样要记住：刷新后如果悄悄回到「自动验证」，用户会以为实时观察已经断了
 *    去点启动 —— 服务端会正确地拒绝他，但这是一场可以避免的困惑。
 * ⚠️ 阶段卡只属于产生它的那一路（run ⇒ 自动验证、实时观察会话 ⇒ 实时那一屏）；2026-10-10 起
 *    每屏各存一份（`stageBag()`），所以换屏只需重画这一屏的那一份。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createModeSwitchFeature()` 显式接收；
 * 三个常量（`MODE_IDS` / `MODE_KEY` / `CMD_HISTORY_*`）仍在组合根（发布契约与其它域都要用）。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createModeSwitchFeature(deps) {
    const { dom, state, models, hooks } = deps;
    const $ = dom;
    /* `app` 字面量里就要 `loadMode()` ⇒ 本域在 `app` 之前装配，对它的读走 `state()`。 */
    const st = state;
    const {
      CMD_HISTORY_KEY, METRIC_PANE_COUNT, MODE_IDS, MODE_KEY, loadPrefs, readPref,
    } = models;
    const {
      attachView, clearReadingHeight, refreshSessions, refreshState, renderHistory, renderMetrics,
      renderObserve, renderOffline, renderSessionOptions, renderStepCards, updateButtons, writePref,
    } = hooks;

function loadCmdHistory() {
  try {
    const raw = readPref(CMD_HISTORY_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (error) {
    return {};
  }
}

function loadMode() {
  try {
    const stored = readPref(MODE_KEY);
    if (MODE_IDS.includes(stored)) return stored;
  } catch (error) {
    /* 本机读不到就用默认模式，不影响使用 */
  }
  return "auto";
}

/* 页面状态。`log` 在这里初始化（不能写在文件开头：它依赖上面的 SOURCE_IDS）。 */
/* 实时降载（L5）的**阈值**：`createShedState()` 在 `app` 字面量里就被调用了，
 * 所以这几个数必须比它先初始化（`const` 不是 `function`：写在后面会掉进 TDZ）。 */

/** 读回两个窗格的时间窗 / 刻度选择（认不出的 key ⇒ 默认值；旧版本没这两个字段也一样）。 */
function loadPaneChoice(saved, choices, fallback) {
  const rows = Array.isArray(saved) ? saved : [];
  return Array.from({ length: METRIC_PANE_COUNT }, (_, index) =>
    choices.some((row) => row.key === rows[index]) ? rows[index] : fallback
  );
}

/* 切换模式 = 换一组控件。这是**纯粹的显示动作**：没有任何 build / upload / reset /
 * 串口操作，最多再读一次 /api/state 把当前所有权画准。 */
/** 这条阶段事件属不属于当前模式（T7 / 需求 §8.4）。
 *
 * - 自动验证：只认编排发的那一路（`origin === "run"`）；
 * - 实时观察：只认观察会话自己发的（`origin === "live"`）—— 普通串口观察不伪造阶段；
 * - 离线诊断：回放不走 SSE（直接按事件流喂 `applyTestStep`），这里不参与。
 */

function applyMode() {
  const mode = st().mode;
  if (mode !== "offline") hooks.leaveOffline?.();
  // 只在切换模式时移动原节点，保留草稿与绑定，不复制输入框。
  const foot = $(mode === "live" ? "paneFootRaw" : "paneFootDecoded");
  const dock = $("cmdDock");
  if (dock && foot && dock.parentElement !== foot) foot.appendChild(dock);
  // 先把四个窗口接到**这个模式那一份**上（换一屏内容；别的模式那一份留在内存里）。
  attachView(mode);
  for (const button of document.querySelectorAll(".mode-btn")) {
    button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
  }
  const show = (id, visible) => {
    const el = $(id);
    if (el) el.hidden = !visible;
  };
  show("autoPanel", mode === "auto");
  //  / D8-R（§11.1）：设备控制面板（嗅探 + 卡片 + 本屏状态/动作 + 底部紧凑行）
  // 是**共享**的 —— 自动验证与实时观察问的是同一个问题“哪一台设备”。
  // 离线诊断不显示它：那一路不碰串口，也就不需要选设备。
  show("deviceBar", mode === "auto" || mode === "live");
  // 两屏在**同一个外框**里换内容：
  //   右列：自动验证看 `#portStatus`（端口/身份就绪结论），实时观察看 `#liveStatus`
  //         （连接状态 + 连接/重连/断开）；
  //   底行：自动验证看 `#runControls`（固件/套件/采集/启动 + 更多设置），实时看 `#liveRow`
  //         （TX/RX 持续 身份 解码）。
  show("liveStatus", mode === "live");
  show("liveRow", mode === "live");
  // 实时收发计数（用户口径 2026-10-12）：住在工作台那一栏（“分栏 N 栏”旁边），
  // **只在实时观察那一屏显示** —— 另外两屏没有会话在收数。
  // 它只由 `renderObserve()` 写文字，宽度在 CSS 里定死 ⇒ 2 s 刷新不推动任何控件。
  show("observeCounters", mode === "live");
  //  / L4b：受控用例面板**只属于实时观察那一屏**
  // （离线诊断是回看，不显示启动/取消；需求 §8 末条：历史用例不能再次启动）。
  show("liveTestPanel", mode === "live");
  show("runControls", mode === "auto");
  show("offlinePanel", mode === "offline");
  // 用户口径（2026-10-10）：设备栏在两屏都占整行（嗅探 + 状态 + 卡片），本屏控制栏在下一行。
  // 排布全在 CSS 里（`#workbar[data-mode=…]`）—— 排布不属于"状态"，不该由 JS 自己算。
  if ($("workbar")) $("workbar").dataset.mode = mode;
  // T7：阶段卡**只属于产生它的那一路**（run ⇒ 自动验证、实时观察会话 ⇒ 实时那一屏）。
  // 2026-10-10 起每屏各存一份（`stageBag()`）：所以换屏只需**重画这一屏的那一份**；
  // 不再把别人的卡挂到这一屏上，也不再因为“切了一下屏”把内容弄丢（别的窗口就是这个手感）。
  renderStepCards();
  renderObserve(st().observe);
  renderMetrics(st().metricsViews[mode] || null, mode);
  // 进离线诊断时读一次会话清单（只读目录）：刚结束的会话应该立刻能回看。
  if (mode === "offline") {
    renderSessionOptions();
    renderOffline();
    refreshSessions();
  }
  // 实时观察那一屏也要看观察会话（RUNTIME_MODES §12“历史观察”）：同样只读目录。
  if (mode === "live") refreshSessions();
  // 历史区跟着模式换标题 / 列 / 数据源（三种模式共用这一套组件）。
  renderHistory();
  updateButtons();
  // 换屏 = 换一组窗格（谁算“当前窗格”也变了）⇒ 阅读位那次的高度作废。
  clearReadingHeight();
}

function setMode(mode) {
  st().mode = MODE_IDS.includes(mode) ? mode : "auto";
  try {
    writePref(MODE_KEY, st().mode);
  } catch (error) {
    /* 本机存不下也不影响使用 */
  }
  applyMode();
  refreshState();
}

    return Object.freeze({ applyMode, loadCmdHistory, loadMode, loadPaneChoice, setMode });
  }

  global.PWFeatureModeSwitch = Object.freeze({ createModeSwitchFeature });
})(globalThis);
