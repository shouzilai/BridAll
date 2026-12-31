/* 历史列表与 run 装载：三种模式共用一套列表组件，点一行走哪条装载链由模式决定。
 *
 * 三种模式共用**同一套**列表组件（标题 + 列定义 + 行 + 点击动作），但数据源、字段与
 * 证据语义必须分开：
 *   自动验证 → **历史运行**：`/api/runs`（`runs/`），列是 run/结果/目标/发起者/耗时/开始/证据；
 *   实时观察 → **历史观察**：现有观察会话清单（只读目录），列含状态/设备/时长/TX·RX/结束原因；
 *   离线诊断 → **诊断会话**：同一份会话清单（含导入的诊断包），点一行走**现有**离线装载链。
 *
 * `loadRun()` 会把模式切成 auto（用户点了一个 run 就是想看它），并先把四份证据各自装进
 * 自己那一路 —— 一次整体装载，绝不把 A 的文本带进 B。
 *
 * 依赖由 `createRunHistoryFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createRunHistoryFeature(deps) {
    const { dom, state, api, models, hooks } = deps;
    const $ = dom;
    const app = state;
    const { getJson, rangeGet, textGet } = api;
    const {
      MODE_IDS, SOURCES, appendMany, escapeHtml, historyModel, lineBaseIndex, mergeByteRanges,
      olderMergePlan, omittedWindows, parseContentRangeTotal, previousByteRange, setSourceLines,
      tailByteRange, toLines, windowContract,
    } = models;
    const {
      applyTestRefs, applyTestStep, buildRunSources, loadSession, parseEventLog, rebuildSource,
      refreshModuleOptions, renderAssertions, renderDecodeWhy, renderFullSearchChoices,
      renderMetrics, renderPanic, renderRunMeta, renderStepCards, renderSteps, renderTestResults,
      resetTestSteps, attachedView, clearRunMessage, setMode, showMessage, stageBag, storeFor,
      updateLogIndicators,
    } = hooks;

    const prefKey = "ba.history.marks.v1";
    let marks = {}, marksError = "";
    let catalog = null, catalogLoading = false, catalogError = "";
    let currentPage = 1, pageRequest = 0, pageKey = "", pageRows = [], pageError = "";
    let editing = "", historyMode = "", initialized = false;
    let result, lastSessions, lastJoints;
    const tools = $("historyTools");

function readMarks() {
  try {
    const value = JSON.parse(deps.readPref(prefKey, true) || "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)
        || !Object.entries(value).every(([key, m]) => /^(session|joint):.+/.test(key)
          && typeof m?.name === "string" && typeof m.star === "boolean")) throw Error("记录格式无效");
    marks = value;
    marksError = "";
    return true;
  } catch (error) {
    marksError = "读取历史标记失败 · " + error.message;
    return false;
  }
}

function saveMark(key, change) {
  if (!readMarks()) return renderHistory();
  const mark = { name: "", star: false, ...marks[key], ...change };
  const next = { ...marks, [key]: mark };
  if (!mark.name && !mark.star) delete next[key];
  try {
    deps.writePref(prefKey, JSON.stringify(next), true);
    marks = next;
    marksError = "";
    editing = "";
    result = null;
  } catch (error) {
    marksError = "历史标记未保存 · " + error.message;
  }
  renderHistory();
}

async function fetchCatalog() {
  if (catalogLoading) return;
  catalogLoading = true;
  catalogError = "";
  $("historyRefresh").disabled = true;
  try {
    const payload = await getJson("/api/observe/sessions?catalog=1");
    if (!Array.isArray(payload.catalog)) throw Error("缺少目录");
    catalog = payload.catalog;
    pageKey = "";
    result = null;
  } catch (error) {
    catalogError = "完整历史读取失败 · " + error.message;
  } finally {
    catalogLoading = false;
    $("historyRefresh").disabled = false;
    renderHistory();
  }
}

function setupHistory() {
  initialized = true;
  readMarks();
  function changePage(number) {
    editing = "";
    result = null;
    currentPage = number;
    $("runsScroll").scrollTop = 0;
    renderHistory();
  }
  const stars = $("historyStars");
  $("historyNext").onclick = () => changePage(currentPage + 1);
  $("historyPrev").onclick = () => changePage(currentPage - 1);
  $("historySearch").oninput = $("historyDate").onchange = () => changePage(1);
  stars.onclick = () => {
    stars.setAttribute("aria-pressed", String(stars.getAttribute("aria-pressed") !== "true"));
    changePage(1);
  };
  $("historyReset").onclick = () => {
    $("historySearch").value = $("historyDate").value = "";
    stars.setAttribute("aria-pressed", "false");
    changePage(1);
  };
  $("historyRefresh").onclick = () => {
    readMarks();
    deps.refreshSessions();
    if (app.mode === "offline") deps.refreshJoints();
    fetchCatalog();
  };
  // 日志工作台在上方时无需读全部历史。进入历史区域才取一次轻量目录。
  const observer = new IntersectionObserver(entries => {
    if (!entries.some(entry => entry.isIntersecting)) return;
    observer.disconnect();
    fetchCatalog();
  });
  observer.observe(tools);
}

async function fetchPage(ids) {
  const request = ++pageRequest;
  pageRows = null;
  pageError = "";
  try {
    const query = new URLSearchParams(ids.map(id => ["id", id]));
    const data = await getJson("/api/observe/sessions?" + query);
    if (request !== pageRequest) return;
    if (data.sessions?.length !== ids.length) throw Error("目录已变化，请刷新");
    pageRows = data.sessions;
  } catch (error) {
    if (request !== pageRequest) return;
    pageError = error.message;
    pageRows = [];
  }
  renderHistory();
}

function observationPage(view) {
  if (!initialized) setupHistory();
  if (!result || lastSessions !== app.sessions || lastJoints !== app.joints) {
    if (lastSessions !== app.sessions) pageKey = "";
    lastSessions = app.sessions;
    lastJoints = app.joints;
    const rows = new Map((catalog || []).map(row => [row.session_id, row]));
    for (const row of app.sessions || []) {
      if (!rows.has(row.session_id)) rows.set(row.session_id, row);
    }
    result = models.historyPage([...rows.values()], app.mode === "offline" ? app.joints || [] : [], marks, {
      query: $("historySearch").value, date: $("historyDate").value,
      starred: $("historyStars").getAttribute("aria-pressed") === "true", page: currentPage,
    });
    currentPage = result.number;
    const key = JSON.stringify(result.ids);
    if (key !== pageKey) {
      pageKey = key;
      const recent = new Set((app.sessions || []).map(row => row.session_id));
      if (result.ids.some(id => !recent.has(id))) fetchPage(result.ids);
      else { ++pageRequest; pageRows = []; pageError = ""; }
    }
  }
  $("historyPrev").disabled = currentPage <= 1;
  $("historyNext").disabled = currentPage >= result.pages;
  $("historyCount").textContent = catalog
    ? result.count + " 条 · " + currentPage + "/" + result.pages
    : catalogError ? "仅近期" : "读取目录…";
  $("historyError").textContent = marksError || catalogError;
  const byId = new Map([...(pageRows || []), ...(app.sessions || [])].map(row => [row.session_id, row]));
  view.sessions = result.ids.map(id => byId.get(id)).filter(Boolean);
  view.joints = result.joints;
  if (pageRows === null) view.state = "loading";
  if (pageError) { view.state = "error"; view.error = pageError; }
}

function addMarkControls(cell, action) {
  const key = action.kind + ":" + action.id;
  const mark = marks[key] || { name: "", star: false };
  const box = document.createElement("div");
  box.className = "history-name";
  box.onclick = event => event.stopPropagation();
  const button = (label, handler) => {
    const b = document.createElement("button");
    b.textContent = label;
    b.type = "button";
    b.onclick = handler;
    box.append(b);
    return b;
  };
  const fav = button(mark.star ? "★" : "☆", () => {
    if (editing) return $("runsBody").querySelector("input")?.focus();
    saveMark(key, { star: !mark.star });
  });
  fav.setAttribute("aria-pressed", String(mark.star));
  fav.setAttribute("aria-label", mark.star ? "取消收藏" : "收藏");
  if (mark.name) {
    const label = document.createElement("strong");
    label.textContent = mark.name;
    box.append(label);
  }
  button(mark.name ? "改名" : "命名", () => {
    if (editing) {
      $("runsBody").querySelector("input")?.focus();
      return;
    }
    editing = key;
    const input = document.createElement("input");
    input.maxLength = 64;
    input.placeholder = "留空恢复原名";
    input.setAttribute("aria-label", "历史名称");
    input.value = mark.name;
    box.replaceChildren(input);
    const save = () => saveMark(key, { name: input.value.trim() });
    const cancel = () => { editing = ""; renderHistory(); };
    button("保存", save);
    button("取消", cancel);
    input.onkeydown = e => {
      if (e.isComposing) return;
      if (e.key === "Enter") save();
      if (e.key === "Escape") cancel();
    };
    input.focus();
    input.select();
  });
  cell.prepend(box);
}

function renderHistory() {
  const head = $("runsHead");
  const body = $("runsBody");
  if (!head || !body) return;
  const mode = MODE_IDS.includes(app.mode) ? app.mode : "auto";
  const view = mode === "auto"
    ? { runs: app.runs, state: app.runsState, error: app.runsError, now: Date.now() }
    : { sessions: app.sessions, joints: app.joints, state: app.sessionsState, error: app.sessionsError, now: Date.now() };
  if (tools) {
    tools.hidden = mode === "auto";
    if (historyMode !== mode) {
      historyMode = mode;
      editing = "";
      currentPage = 1;
      result = null;
    }
    if (!tools.hidden) observationPage(view);
    if (editing) return;  // 状态轮询不打断行内编辑
  }
  const model = historyModel(mode, view);
  if (tools && !tools.hidden && !model.rows.length && view.state === "ready"
      && ($("historySearch").value || $("historyDate").value
          || $("historyStars").getAttribute("aria-pressed") === "true")) {
    model.note = "没有匹配的记录";
  }
  const titleEl = $("historyTitle");
  const hintEl = $("historyHint");
  if (titleEl && titleEl.textContent !== model.title) titleEl.textContent = model.title;
  if (hintEl && hintEl.textContent !== model.hint) hintEl.textContent = model.hint;
  const signature = model.columns.join("|");
  if (head.dataset.signature !== signature) {
    head.innerHTML = `<tr>${model.columns.map((label) => `<th>${escapeHtml(label)}</th>`).join("")}</tr>`;
    head.dataset.signature = signature;
  }
  body.textContent = "";
  if (model.note) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = model.columns.length;
    td.className = model.state === "error" ? "bad" : "muted";
    td.textContent = model.note;
    tr.appendChild(td);
    body.appendChild(tr);
    return;
  }
  for (const row of model.rows) {
    const tr = document.createElement("tr");
    tr.className = "history-row";
    tr.dataset.historyAction = row.action.kind;
    tr.dataset.historyId = row.action.id;
    tr.title = row.action.kind === "joint" ? "回看这几路" : row.action.kind === "session"
      ? "点这一行回看这次会话"
      : "点这一行回看这次 run 的证据";
    tr.innerHTML = row.cells.map((cell) => `<td>${cell}</td>`).join("");
    if (tools && mode !== "auto") addMarkControls(tr.firstElementChild, row.action);
    body.appendChild(tr);
  }
}

/* 一次历史列表点击：打开 run 证据，或回看单路、联合观察。
 * 证据下载链接（`<a>`）照旧走链接本身 —— 行点击不许把它的默认行为吃掉。 */
function historyRowClick(event) {
  const trigger = event.target.closest("[data-history-action]");
  if (!trigger) return;
  const link = event.target.closest("a");
  if (link && !link.hasAttribute("data-history-action")) return;
  const id = trigger.dataset.historyId || "";
  if (!id) return;
  if (link) event.preventDefault();
  if (trigger.dataset.historyAction === "joint") hooks.loadJoint(id);
  else if (trigger.dataset.historyAction === "session") openHistorySession(id);
  else openHistoryRun(id);
}

/* 打开一次历史观察：严格**复用现有离线诊断装载链**（`loadSession` → `applySessionDetail`
 * 会切到离线诊断那一屏）。它只发只读 GET（会话详情），不连接设备、不建会话、不改证据。 */
async function openHistorySession(sessionId) {
  await loadSession(sessionId);
}

/* 打开一次历史 run：与那一行里的“回看”链接同一条路（`#run=` → `loadRunOrReport`）。 */
function openHistoryRun(runId) {
  window.location.hash = `run=${encodeURIComponent(runId)}`;
}

/* 装载一次 run 到**自动验证那一屏**。
 *
 * `focus`（默认 true）= 这是一次**用户动作**（点历史里那一条 / URL 带 `#run=`）⇒
 * 切到那一屏给人看。**自动装载**（run 刚结束、页面初始装最新那次）必须传 `focus: false`：
 * 那两个场合下用户可能正看着离线包或实时那一屏 —— 真机验收量到的：run 一结束，
 * 页面把离线那一屏换成了 run，正在读的包当场消失（“自动装载不该拖走人“）。 */
async function loadRun(runId, { focus = true } = {}) {
  if (focus && app.mode !== "auto") setMode("auto");
  const view = app.views.auto;
  const store = storeFor(view);
  view.viewing = runId;
  view.review = null;    // 一屏里只有一个来源：装载 run 就不再是在回看会话
  const detail = await getJson(`/api/runs/${encodeURIComponent(runId)}`);
  // ：这一次 run 自己声明的能力（旧 run 没这个键 ⇒ `null` = 未声明，不猜）。
  view.capabilities = (detail.manifest && detail.manifest.capabilities) || null;
  const report = detail.report;
  renderAssertions(report ? report.assertions : null);
  renderTestResults(report?.tests, report?.test_summary);
  const steps = detail.live && detail.steps ? detail.steps : (report ? report.steps : []);
  renderSteps(steps);
  //  T3：阶段卡片。回放与实时**共用** `applyTestStep` 这一条路径，
  // 于是“刷新后看到的”与“跑的时候看到的”是同一套判断（含“终态不可回退”）。
  // ⚠️ 这里会把事件流再解析一次（`buildRunSources` 也要用）：首屏只做一次，
  //    且只发生在 run 详情这一条路径上，换来的是两条路径不必共享中间状态。
  resetTestSteps(view);
  for (const event of parseEventLog(detail.event_stream)) {
    if (event.kind === "test_step") applyTestStep(event, view);
    // ⚠️ 回放也必须合并补写：否则实时跑着看得到四窗坐标，刷新一下反而变少了。
    if (event.kind === "test_step_refs") applyTestRefs(event, view);
  }
  stageBag(view).note = stageBag(view).seen ? "" : "这一轮没有阶段记录（旧 run 只有最终结果）";
  // 不在眼前那一屏（后台装载）就不重画：`renderStepCards()` 画的是贴在工作台上的那一份。
  if (attachedView() === view) renderStepCards();
  if (detail.live) {
    app.steps = steps || [];
  }
  renderRunMeta(
    report
      ? {
          run_id: runId,
          target: report.target,
          port: report.port,
          result: report.result,
          duration_ms: report.duration_ms,
          observe_seconds: report.observe_seconds,
          reset_pulse: report.reset_pulse,
          assertion_summary: report.assertion_summary,
          //  / D6：**这一趟自己记下的设备**（由服务端按这一份 manifest 读出）。
          device: detail.device || null,
        }
      : { run_id: runId, result: "running", observe_seconds: "?", device: detail.device || null }
  );
  // 四份证据各自装进自己那一路：一次整体装载，绝不把 A 的文本带进 B。
  // ⚠️ L3：raw.bin 超阈值时**不再整份取回**（那正是要消灭的全量读取）——
  //    改成区间窗口，只取尾部一段。
  const windows = omittedWindows(detail, rangeWindow.RUN_EVIDENCE_FOR_PANE);
  loadRunSources(view, store, detail, windows.raw ? "" : await fetchRawEvidence(runId), windows);
  renderMetrics(detail.metrics ?? { unavailable: detail.metrics_note }, "auto");
  renderPanic(report ? report.panic : null, report ? report.fault_evidence : null);
  /* 用户口径（2026-10-11）：页脚那一行现在由**唯一一个写口**（2 s 轮询的 `refreshState`）
   * 维护（两个写入方抢同一行，屏幕上就会每 2 秒跳一次）。这里只把“这一趟的证据在哪”
   * 记下来，让它出现在那一行里；绝对路径进 title（`refreshState` 里写）。 */
  app.runDir = detail.run_dir || "";
  /* ⚠️ 用户口径（2026-10-12）：**占位报告不是失败**。`report.json` 在 run 开工时先写一份
   *    `result = "INCOMPLETE"` 的占位（`runstore.create()`），跑完才被真判决覆盖 ——
   *    于是「刷新页面就看到的那句『失败于 运行尚未结束（此文件是创建时的占位报告）』」
   *    是拿占位当判决，它对使用没有任何影响（用户口径：删掉）。
   *    真正的失败原因照旧写出来；这一屏没话要说时把上一轮那一行收掉（PASS 不留横幅）。 */
  const placeholder = String((report && report.result) || "") === "INCOMPLETE";
  if (report && report.failure_reason && !placeholder) {
    showMessage(`失败于 ${report.failure_reason}`, "fail");
  } else if (report && report.result !== "PASS" && !placeholder) {
    showMessage(
      `run ${runId} 结果 ${report.result}` +
        (report.assertion_summary
          ? ` · 断言 ${report.assertion_summary.passed}/${report.assertion_summary.total}`
          : ""),
      "fail"
    );
  } else {
    // 结果 PASS（或这份报告还是占位）：**不留横幅**；上一轮留下的那一行也在这里收掉，
    // 否则它会一直挂在屏幕上（用户口径 2026-10-12：那种常驻标识不要）。
    clearRunMessage();
  }
  // ⚠️ **PASS 不再写常驻横幅**：结果就写在标题位上（`#runId` + `#runSub` 的“结果 PASS ·
  //    断言 9/9”），再在下面重说一遍就是同一句话的第二、第三遍（用户口径 2026-10-11）。
  //    失败/取消照旧写：那是“为什么是这样”的答案，屏幕上必须有。
  // 解码窗底那一行说明跟着**这一屏看的对象**走 ⇒ 换 run 就重画一次
  // （不然要等下一次 2 s 轮询，中间那一段说的还是上一个对象的事）。
  renderDecodeWhy(app.observe);
}

/* raw.bin 是字节流（可能不是合法 UTF-8），所以它只能当二进制取回来再当文本看，
 * 下载入口仍然直接给原始字节。取不到时如实给空视图，不编造内容。 */
function fetchRawEvidence(runId) {
  return textGet(`/api/runs/${encodeURIComponent(runId)}/evidence/raw.bin`);
}

function loadRunSources(view, store, detail, rawText, windows) {
  applyHistoricalSources(store, view, buildRunSources(detail, rawText), detail, windows || {});
  // 详情里的产物元数据决定"全文搜索能选哪几份证据"（不另编一份清单）。
  view.artifactsMeta = detail.artifacts_meta || [];
  // 后台装载（不在眼前那一份）不去碰搜索栏 —— 否则会把用户当前那一屏的候选换掉。
  if (store === attachedLog) renderFullSearchChoices();
}

/* 四窗内容只有这一条装载路径（run 的历史视图与离线回看共用）：
 * 一次整体装载，绝不把 A 的来源带进 B。 */
function applySources(store, payload) {
  for (const meta of SOURCES) {
    /* 派生视图的**行身份**列（事件号）与内容一起来：有它 ⇒ 这一窗按事件号定位；
     * 没它 ⇒ 它按真行号定位（run 的 tool.log、原始串口…，）。 */
    setSourceLines(store, meta.id, payload[meta.id] || [], payload[`${meta.id}_seqs`] || null);
    rebuildSource(store, meta.id);
    refreshModuleOptions(store.sources[meta.id]);   // 换来源后模块候选项跟着换
  }
  updateLogIndicators(store);
}


    return Object.freeze({
      applySources, fetchRawEvidence, historyRowClick, loadRun, loadRunSources, openHistoryRun,
      openHistorySession, renderHistory,
    });
  }

  global.PWFeatureRunHistory = Object.freeze({ createRunHistoryFeature });
})(globalThis);
