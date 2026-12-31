/* 命令输入与窗口直输：**一个有边界的功能域**（发什么、怎么发、键盘归谁）。
 *
 * 两段必须住在一起：命令框要用“这一屏能不能发”（`captureConnected`，在直输那一段定义），
 * 直输要用“退格发哪个字节”（`currentBackspace`，在命令框那一段定义）—— 拆开就会互相引用。
 *
 * 这一域是**唯一写端口的入口**：文本/HEX 走 `/api/observe/send`，按键描述走 `/api/observe/keys`；
 * 服务端 `ObserveSession._write_tx` 仍是唯一写口，页面只发“意图”。
 * 本域状态写口只有这里：`cmdHistory` / `cmdCursor` / `cmdEndingDevice` / `cmdBackspaceDevice` /
 * `capture` / `terminal`。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createCommandInputFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createCommandInputFeature(deps) {
    const { dom, state, api, models, hooks } = deps;
    const $ = dom;
    const app = state;
    // 每个输入窗口各自串行。只等待主机写入，不等待设备回显。
    const waiting = [];
    let active = false;
    let quickView;
    function currentRoute() {
      if (!captureConnected()) return null;
      const session = app.observe.session;
      return { instance_id: instanceId(app.observe), session_id: session.session_id, opens: session.opens };
    }
    function matches(route) {
      const current = currentRoute();
      return current && current.instance_id === route.instance_id
        && current.session_id === route.session_id && current.opens === route.opens;
    }
    function cancelWaiting(reason) {
      for (const item of waiting.splice(0)) item.reject(Error(reason));
    }
    async function drain() {
      if (active) return;
      active = true;
      try {
        while (waiting.length) {
          const item = waiting.shift();
          try {
            if (!matches(item.route)) throw Error("连接已变化，已取消发送");
            const result = await api.postJson(item.url, item.body);
            if (item.body.mode === "quick" && result.sent?.source !== "quick_command") {
              throw Error("未收到有效写入记录，请核对设备");
            }
            item.resolve(result);
          } catch (error) {
            const count = matches(item.route) ? waiting.length : 0;
            if (count) cancelWaiting("前一笔发送失败，已取消后续发送");
            item.reject(count ? Error(error.message + "，已取消后续 " + count + " 条") : error);
          }
        }
      } finally { active = false; }
    }
    function postJson(url, body) {
      return new Promise((resolve, reject) => {
        const route = currentRoute();
        if (!route) return reject(Error("当前窗口未连接"));
        if (waiting.length >= 32) return reject(Error("待发已满，本次未发送"));
        waiting.push({ url, body, route, resolve, reject });
        drain();
      });
    }
    function refreshQuick() {
      if (waiting.length && !matches(waiting[0].route)) cancelWaiting("连接已变化，已取消发送");
      quickView?.refresh();
    }
    function disposeQuick() {
      cancelWaiting("窗口已关闭");
      quickView?.dispose();
    }
    const {
      CAPTURE_PANES, captureClickDecision, captureStateText, capturingId, cmdHint, cmdRequest,
      enqueueTerminalKey, historyStep, keyDescriptor, parseHexText, shouldFlushTerminal,
      takeTerminalBatch, instanceId,
    } = models;
    const { renderObserve, showMessage, updateButtons, writePref } = hooks;

/* ---------------------------------------------------------------- 命令框 */
/* 发送的是**字节**：文本模式 = 正文 + 所选行结束符；HEX 模式 = 你输入的字节，原样。
 *
 * 三条边界（都来自需求 §4.1）：
 *  - 非法十六进制**一个字节也不发**（页面先本地提示，服务端仍是权威）；
 *  - 平台不认识业务命令：没有白名单、没有命令建议；
 *  - HEX 模式不加"高级模式"开关、不截断到 256 B。
 *
 * 历史是**主机侧**的（浏览器本地，按端口隔离）：不依赖设备是否回显，也不冒充设备行为。
 * 方向键只在文本模式接管，HEX 模式下原样交给输入框。 */

function saveCmdHistory() {
  try {
    writePref(CMD_HISTORY_KEY, JSON.stringify(app.cmdHistory));
  } catch (error) {
    /* 存不下也不影响本次使用 */
  }
}

/* 一次发送要带的字段（纯函数：宿主回归直接驱动）。 */


/* 十六进制本地预检：与服务端同一套规则（服务端仍是权威）。
 * ⚠️ 只说"行不行 + 为什么"：绝不修正、绝不部分发送。 */

/* ↑/↓ 翻历史：`cursor=null` 表示"还没翻"，再往下翻回到空白（与 shell 一致）。 */

function commandPort() {
  const observe = app.observe || {};
  const session = observe.session || null;
  const device = observe.device || observe.target || null;
  return (session && session.port) || (device && device.port) || "unknown";
}

function rememberCommand(port, text) {
  const body = String(text ?? "").trim();
  if (!body) return;
  const list = app.cmdHistory[port] || [];
  if (list[list.length - 1] !== body) list.push(body);  // 连着重复发同一条只记一遍
  while (list.length > CMD_HISTORY_MAX) list.shift();
  app.cmdHistory[port] = list;
  app.cmdCursor = null;
  saveCmdHistory();
}

function currentCmdMode() {
  return $("observeCmdMode") ? $("observeCmdMode").value : "text";
}

function currentLineEnding() {
  return $("observeLineEnding") ? $("observeLineEnding").value : "crlf";
}

/* 退格键发哪个字节：`del` = 0x7F（现代终端），`bs` = 0x08（嵌入式 shell 常见）。
 * ⚠️ 发错的那个既不删字符、设备还会回显一个方块 —— 所以这一项要**能当场切**。
 * 设备声明过就用声明的；用户在页面上换过就记住他的选择。 */
function currentBackspace() {
  return $("observeBackspace") ? $("observeBackspace").value : "del";
}

function refreshCmdHint() {
  const hint = $("observeCmdHint");
  if (!hint) return;
  const text = $("observeCmdInput") ? $("observeCmdInput").value : "";
  const info = cmdHint(currentCmdMode(), text, currentLineEnding());
  hint.textContent = info.text;
  hint.title = info.text;
  hint.dataset.kind = info.kind;
}

/* 设备/项目配置里的默认行结束符（需求 §8）：只在**换设备**时套用，
 * 不动用户当前的选择（他可能刚手动改成 LF）。 */
function applyBackspaceDefault(observe) {
  const select = $("observeBackspace");
  if (!select || !observe || !observe.terminal) return;
  const target = observe.device || observe.target;
  const key = target ? target.key : "";
  if (!key || app.cmdBackspaceDevice === key) return;
  app.cmdBackspaceDevice = key;
  // 顺序：**用户手选过的**（`backspaceSet`）> 设备声明 > 默认 DEL。
  // ⚠️ 不能只看 `app.prefs.backspace` 有没有值 —— 解码时它总有个默认值，
  //    那样设备声明的 BS 永远轮不到（用户第一次连上仍会看到方块）。
  const picked = app.prefs && app.prefs.backspaceSet ? app.prefs.backspace : "";
  select.value = picked || observe.terminal.backspace || "del";
}

function applyLineEndingDefault(observe) {
  const select = $("observeLineEnding");
  if (!select || !observe || !observe.commands) return;
  const target = observe.device || observe.target;
  const key = target ? target.key : "";
  if (!key || app.cmdEndingDevice === key) return;
  app.cmdEndingDevice = key;
  select.value = observe.commands.line_ending_default || "crlf";
}

async function consoleSend() {
  if (!captureConnected()) {
    if (app.mode === "live" && app.observe?.state !== "connected") {
      showMessage("没有连接设备：先选定设备并连接，再发字节", "warn", "observe");
      refreshCmdHint();
    }
    return;
  }
  const mode = currentCmdMode();
  const text = $("observeCmdInput") ? $("observeCmdInput").value : "";
  if (!text.trim()) {
    // 空回车 = **只把行结束符发下去**（与在窗口里直接敲回车同一个效果）。
    // 以前这里直接 `return`：用户按了回车，屏幕上什么都不会发生，也没有一句说明。
    try {
      const payload = await postJson("/api/observe/keys", {
        keys: [{ key: "Enter", ctrl: false, alt: false, shift: false, meta: false }],
        backspace: currentBackspace(),
        instance_id: instanceId(app.observe), ...sendContext(),
      });
      if (payload.observe) renderObserve(payload.observe);
      const sent = payload.sent || {};
      showMessage(`已发送 ${sent.length} B：${sent.display}`, "pass", "observe");
    } catch (error) {
      showMessage(`发送失败：${error.message}`, "fail", "observe");
    }
    refreshCmdHint();
    return;
  }
  if (mode === "hex") {
    const parsed = parseHexText(text, false);
    if (!parsed.ok) {
      // 本地就知道不合法：**一个字节也不发**，只说为什么。
      showMessage(`没有发送：${parsed.error}`, "fail", "observe");
      refreshCmdHint();
      return;
    }
  }
  try {
    const payload = await postJson(
      "/api/observe/send",
      { ...cmdRequest(mode, text, currentLineEnding()), instance_id: instanceId(app.observe), ...sendContext() },
    );
    if (payload.observe) renderObserve(payload.observe);
    const sent = payload.sent || {};
    if (mode === "text") rememberCommand(commandPort(), text);
    showMessage(`已发送 ${sent.length} B：${sent.display} · ${sent.bytes_hex}`, "pass", "observe");
  } catch (error) {
    showMessage(`发送失败：${error.message}`, "fail", "observe");
  }
  refreshCmdHint();
}

function wireConsoleInput() {
  quickView = models.quickCommands?.attach({
    dock: $("cmdDock"), state: app, refreshQuick,
    send: (command) => {
      const route = currentRoute();
      if (!route) throw Error("当前窗口未连接");
      return postJson("/api/observe/send", {
        mode: "quick", command, instance_id: route.instance_id, ...sendContext(),
      });
    },
  });
  const input = $("observeCmdInput");
  if (input) {
    input.addEventListener("input", refreshCmdHint);
    input.addEventListener("keydown", (event) => {
      // 输入框是可以多行拉伸的 textarea：**回车发送**，Shift+回车换行
      // （多行命令/粘贴一段带换行的内容时不用绕路）。
      if (event.key === "Enter") {
        if (event.shiftKey) return;      // 让浏览器插入一个换行
        event.preventDefault();
        consoleSend();
        return;
      }
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      if (currentCmdMode() === "hex") return;  // HEX 模式原样输入，不抢方向键
      const step = historyStep(
        app.cmdHistory[commandPort()], app.cmdCursor, event.key === "ArrowUp" ? -1 : 1,
      );
      if (step.text === null) return;  // 没有历史：什么都不做（也不阻止默认行为）
      event.preventDefault();
      app.cmdCursor = step.cursor;
      input.value = step.text;
      refreshCmdHint();
    });
  }
  if ($("observeCmdSend")) $("observeCmdSend").addEventListener("click", consoleSend);
  if ($("observeCmdMode")) {
    $("observeCmdMode").addEventListener("change", () => {
      refreshCmdHint();
      updateButtons();
    });
  }
  if ($("observeLineEnding")) {
    $("observeLineEnding").addEventListener("change", refreshCmdHint);
  }
}

/* ------------------------------------------------------ 窗口内直接敲键（W6-4） */
/* 需求 §4.2 + W6-4：点日志窗口正文的空白处 ⇒ **这个窗口拿到键盘**，按键直接变成字节发给设备。
 *
 * 三条边界（都有测试守着）：
 *  1. **按键 → 字节只有服务端一份实现**：页面把按键描述（`{key, ctrl, alt, shift, meta}`）
 *     发过去，字节由 `console_input.build_keys_payload()` 算。两份映射一定会漂（）。
 *  2. **严格串行**：同一时刻只允许一个请求在飞，攒着的按键等它回来再发。
 *     串口是一个字节流，并发请求会让字节乱序到达 —— 终端最不能容忍的就是乱序。
 *  3. **不抢页面快捷键**：只有“已连接 + 这个窗口正拿着键盘”才吞按键，其它时候一个键都不拦。
 *     拖选（拖出选区）不捕获；正在捕获时拖选会先放开；`Esc` 放开键盘，放开后快捷键原样恢复。
 *
 * ⚠️ 平台**不识别固件能力**，所以这里不判断“这个设备支持不支持终端”，也不给
 * "本窗口支持/不支持终端"的提示：字节发出去之后由设备自己回答（服务端会拒绝不认识的按键）。
 * 换来的是：输入与输出在**同一屏**里（命令输入行就长在解码窗底部）。
 *
 * 你发出去的字节在「工具输出」窗口各占一行（TX），**不进 raw.bin**：那里只有设备说的话。 */


/* 现在这一批该不该发：只有“没有在飞的请求”且“队列里有东西”时才发。
 * ⚠️ 少写一个 `!inFlight` 就会出现两个请求同时在飞 —— 那正是乱序的来源。 */


/* 取走整批（一批 = 一次 write = 一个 tx 事件）。 */

/* 一次鼠标操作该不该让这个窗口拿到键盘（纯函数：宿主回归直接核对它）。
 *
 * “点空白处”与“拖选”必须分得开：拿这个区别来决定要不要把键盘交给设备，
 * 否则想复制一段日志的人会发现自己的拖拽变成了往设备敲键。 */

/* 捕获中的那一小条状态（纯函数）。它说的是“**此刻**键盘在往设备发”，
 * 不是“这个窗口支持终端” —— 平台不识别固件能力，也就不作任何支持性承诺。 */

function terminalState() {
  if (!app.terminal) {
    app.terminal = { queue: [], inFlight: false, batches: 0, keys: 0, bytes: 0, dropped: 0 };
  }
  return app.terminal;
}

/* 一次真实发送的读法：字节是证据，按键名是说明书。 */

/* 现在哪个窗口拿着键盘（一次只允许一个；不是两个直敲窗口的号就是空）。 */

function captureConnected() {
  const grid = $("logGrid");
  return app.mode === "live" && app.observe?.state === "connected"
    && Boolean(app.observe.session?.session_id && instanceId(app.observe))
    && Boolean(grid?.isConnected && !grid.hidden && !grid.closest("[hidden]"));
}

function sendContext() {
  return {
    view_mode: app.mode,
    session_id: app.observe.session.session_id,
    opens: app.observe.session.opens,
  };
}

/* 把一个窗口的捕获状态画出来（窗口属性 + 正文边框 + 那一小条状态）。 */
function renderCapture() {
  const id = capturingId();
  for (const paneId of CAPTURE_PANES) {
    const on = paneId === id;
    const pane = $(`pane-${paneId}`);
    const body = $(`lines-${paneId}`);
    const chip = $(`cap-${paneId}`);
    if (pane) pane.dataset.capture = on ? "1" : "0";
    if (body) body.dataset.capture = on ? "1" : "0";
    if (chip) {
      // 窗口头只留一个绿色实心圆点（CSS 画），含义放进 title 与 aria-label。
  chip.textContent = "";
  chip.title = on
    ? "点这个圆点放开键盘：放开之后页面快捷键恢复，按键不再发给设备"
    : captureStateText(paneId);
      chip.title = "点这里放开键盘（也可以按 Esc）：放开之后页面快捷键恢复，按键不再发给设备";
    }
  }
}

/* 把键盘交给这个窗口。焦点一起放过去：按键事件得有个落点。 */
function setCapture(id) {
  if (!CAPTURE_PANES.includes(id)) return "";
  app.capture = id;
  // 终端视图下 `lines-raw` 是隐藏的（点不到、也 focus 不了）：焦点落到终端正文上，
  // 否则按键没有落点 —— “在原始串口里输入”就只能发生在行视图，退格那种控制字符
  // 永远显示不出来。
  const body = $(`lines-${id}`);
  const term = id === "raw" ? $("termLines") : null;
  const target = body && body.offsetParent !== null ? body : (term || body);
  if (target && target.focus) target.focus({ preventScroll: true });
  renderCapture();
  return id;
}

function releaseCapture() {
  if (!app.capture) return;
  app.capture = "";
  renderCapture();
}

/* 这个事件该不该被拿到键盘的那个窗口接管（全局快捷键让位用；纯函数，正文可注入以便宿主回归）。 */
function paneCaptureOwns(event, captureId, body = $(`lines-${captureId}`)) {
  if (!captureId || !event) return false;
  const target = event.target;
  if (!target) return false;
  // 终端视图下正文是 `#termLines`：它也得算“这个窗口拿着键盘”。
  const hosts = [body, captureId === "raw" ? $("termLines") : null].filter(Boolean);
  return hosts.some((host) => target === host || Boolean(host.contains(target)));
}

/* 这次按键值不值得发出去（修饰键自己不发，由服务端给的名单决定）。 */
function terminalKeyIsSendable(descriptor) {
  const terminal = (app.observe || {}).terminal || null;
  const modifiers = terminal ? terminal.modifier_keys : [];
  return !isModifierKeyOnly(descriptor && descriptor.key, modifiers);
}

/* 只按下修饰键（Ctrl / Shift / Alt / Meta）不产生字节：**名单由服务端给**
 * （`observe.terminal.modifier_keys`）。硬写一份名单就是第二次维护映射，
 * 而且漏掉它会让页面把"单按 Ctrl"当一批按键发上去 —— 服务端只能 400，
 * 用户看到的就是一条莫名其妙的"发送失败"（真机验收当场遇到的）。 */
function isModifierKeyOnly(key, modifiers) {
  const name = String(key || "");
  return name === "" || (Array.isArray(modifiers) && modifiers.includes(name));
}

/* 换了一次会话：队列与计数清干净（上一轮的按键不该混进这一轮）。
 * 显示层已经不在页面上了（键盘直接敲在两个窗口里），所以这里只动状态。 */
function resetTerminal() {
  const state = terminalState();
  state.queue.length = 0;
  state.inFlight = false;
  state.batches = 0;
  state.keys = 0;
  state.bytes = 0;
  state.dropped = 0;
  releaseCapture();
}

async function flushTerminal() {
  const state = terminalState();
  if (!captureConnected() || !state.route || !matches(state.route)) {
    state.dropped += state.queue.length;
    state.queue.length = 0;
    return;
  }
  if (!shouldFlushTerminal(state)) return;
  const batch = takeTerminalBatch(state);
  state.inFlight = true;
  try {
      const payload = await postJson("/api/observe/keys", {
        keys: batch,
        backspace: currentBackspace(),
        instance_id: instanceId(app.observe), ...sendContext(),
      });
    if (payload.observe) renderObserve(payload.observe);
    const sent = payload.sent || {};
    state.bytes += sent.length || 0;
    state.keys += (sent.keys || []).length;
    // ⚠️ 成功后**不在窗口里画任何东西**（真机验收提出）：那行“已发送 … B · display · HEX”
    // 会飘在最新几行上、每个键覆写一次 —— 而人正盯着那里看设备输出，被它挡得看不清。
    // 字节本身的去处不变：
    //   · 「工具输出」窗口里一行 TX（服务端发的，与证据同源）；
    //   · 证据在会话目录的 `io_events.jsonl`（`tx` 事件，带 bytes_hex 与按键名）。
    state.last = sent;
  } catch (error) {
    state.dropped += batch.length;
    // ⚠️ **不重发**：请求失败时我们无法判断字节是否已经写进串口，重发可能变成重复发送。
    showMessage(
      `按键发送失败：${error.message}（这批按键不重发：重发有重复发送的风险，请自己确认设备收到了什么）`,
      "fail", "observe",
    );
  } finally {
    state.inFlight = false;
    if (shouldFlushTerminal(state)) flushTerminal();  // 攒在后面的接着按顺序走
  }
}

/* 两个能直敲的窗口：鼠标点空白处就拿到键盘，Esc 放开。
 * `mousedown` 只记起点，`mouseup` 才算位移 —— 拖选（选字）与点击分得开。 */
function wirePaneCapture() {
  for (const paneId of CAPTURE_PANES) {
    const body = $(`lines-${paneId}`);
    const chip = $(`cap-${paneId}`);
    if (chip) chip.addEventListener("click", () => releaseCapture());
    if (!body) continue;
    // 终端视图下正文是 `#termLines`（行视图被 CSS 藏起来）⇒ 两个容器都要能拿键盘。
    const hosts = paneId === "raw" ? [body, $("termLines")].filter(Boolean) : [body];
    let down = null;
    for (const host of hosts) {
    host.addEventListener("mousedown", (event) => {
      down = event.button === 0 ? { x: event.clientX, y: event.clientY } : null;
    });
    host.addEventListener("mouseup", (event) => {
      if (!down) return;
      const moved = Math.abs(event.clientX - down.x) + Math.abs(event.clientY - down.y);
      down = null;
      const selection = window.getSelection ? window.getSelection() : null;
      const hasSelection = Boolean(selection && !selection.isCollapsed);
      const decision = captureClickDecision({
        movedPx: moved, hasSelection, connected: captureConnected(),
      });
      if (decision.capture) {
        setCapture(paneId);
        return;
      }
      // 没捕获：只把“正拿着键盘的窗口被拖选了”这件事处理掉（那一下是要选字，不是要敲键）。
      if (hasSelection && capturingId() === paneId) releaseCapture();
    });
    host.addEventListener("keydown", (event) => {
      if (capturingId() !== paneId || !captureConnected()) return;
      if (event.key === "Escape") {
        // Esc = 放开键盘：Tab / 方向键都是要发给设备的字节，页面里需要一个不产生字节的"离开"入口。
        // （要往设备发 0x1B 的话用命令输入行的 HEX 格式，那是另一个入口。）
        event.preventDefault();
        event.stopPropagation();
        releaseCapture();
        return;
      }
      if (event.isComposing) return;      // 输入法组合中：不抢（本版不做 IME 直输）
      const descriptor = keyDescriptor(event);
      // 只按下修饰键：这次按**没有字节**，但也**不算错误** —— 吞掉它，不发请求。
      // （方向键/字母这类按键仍然要 preventDefault，否则页面会拿它去滚页/换焦点。）
      event.preventDefault();
      event.stopPropagation();
      if (!terminalKeyIsSendable(descriptor)) return;
      const state = terminalState();
      if (state.queue.length && !matches(state.route)) {
        state.dropped += state.queue.length;
        state.queue.length = 0;
      }
      if (!state.queue.length) state.route = currentRoute();
      enqueueTerminalKey(state, descriptor);
      flushTerminal();
    });
    }
  }
  // 焦点跑到这两个窗口外面（比如点进了命令输入框、点了别的面板）就放开键盘：
  // 否则“键盘归谁”会与实际情况不符，而那个不符很难被看出来。
  document.addEventListener("focusin", (event) => {
    const id = capturingId();
    if (!id) return;
    const body = $(`lines-${id}`);
    const term = id === "raw" ? $("termLines") : null;
    const target = event.target instanceof Element ? event.target : null;
    const owns = (host) => Boolean(host && target && (target === host || host.contains(target)));
    if (owns(body) || owns(term)) return;
    releaseCapture();
  });
}

    return Object.freeze({
      applyBackspaceDefault, applyLineEndingDefault, currentBackspace, currentCmdMode,
      refreshQuick, disposeQuick, refreshCmdHint, wireConsoleInput, captureConnected, isModifierKeyOnly, paneCaptureOwns,
      releaseCapture, renderCapture, resetTerminal, setCapture, terminalKeyIsSendable,
      wirePaneCapture,
    });
  }

  global.PWFeatureCommandInput = Object.freeze({ createCommandInputFeature });
})(globalThis);
