/* 自动验证 / 运行：**一个有边界的功能域**（选什么、能不能跑、跑到哪、结果是什么）。
 *
 * 这一域只做**读**：固件/套件/用例目录怎么画、这次 run 点哪个口、启动按钮能不能按、
 * 结果与断言怎么摆。发起与取消仍在动作段（那是另一域的写口）。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createRunsFeature()` 显式接收 —— 迁移的风险只在接线。
 * 本域状态写口只有这里：`webCatalog`（服务端算好的兼容性结论，页面只缓存）。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createRunsFeature(deps) {
    const { dom, state, models, hooks } = deps;
    const $ = dom;
    const app = state;
    const {
      observeCombination, observeLimits, selectedSniffCard, sniffCardFirmwares, startReadiness,
    } = models;
    const { renderObserveTargets, updateButtons } = hooks;

/* ---------------------------------------------------------- 自动验证目录 */
function optionRows(select, rows, selected) {
  if (!select) return;
  select.textContent = "";
  for (const row of rows) {
    const option = document.createElement("option");
    option.value = row.value;
    option.textContent = row.label;
    option.disabled = Boolean(row.disabled);
    option.selected = row.value === selected;
    select.appendChild(option);
  }
}

function selectedRunFacts() {
  const catalog = app.webCatalog || {};
  const targetId = $("runTarget")?.value || "";
  const firmwareId = $("runFirmware")?.value || "";
  const suite = $("runSuite")?.value || "";
  const target = (catalog.targets || []).find((row) => row.target_id === targetId) || null;
  const firmware = (catalog.firmwares || []).find((row) => row.firmware_id === firmwareId) || null;
  const project = firmware ? (catalog.projects || {})[firmware.project] || null : null;
  const skipFlash = project?.suite_run_defaults?.[suite]?.skip_flash ?? project?.run_defaults?.skip_flash;
  const requiresFlash = Boolean(firmware?.requires_flash_confirmation) && skipFlash !== true;
  const consentKey = JSON.stringify([targetId, firmwareId, suite, requiresFlash,
    app.selectedCard?.scan_seq, app.selectedCard?.port || target?.transport?.port]);
  return { targetId, firmwareId, suite, target, firmware, project, requiresFlash, consentKey };
}

/* 这次 run 会用哪个串口：**优先本次嗅探里选中的那张卡片**（ / D5：
 * “通信口是运行时选出来的”，不是从静态的“板 A/板 B”推出来的）；
 * 没选卡片时才退到老的设备登记（每个目标的 device_key → 那块板的口）。
 * 取不到就返回空串 —— 调用方**不许**拿它当"没有冲突"，服务端还会再拒一次。 */
function runTargetPort() {
  const card = app.selectedCard;
  if (card && card.port) return String(card.port);
  const facts = selectedRunFacts();
  const key = (facts.target && facts.target.device_key) || "";
  if (!key) return "";
  const row = (app.devices || []).find((device) => device.key === key);
  return row ? String(row.port || "") : "";
}

/* 纯函数：实时观察会不会挡住这次 run —— **只比端口**，与服务端 `ObserveSession.port_conflict`
 * 同一条判据（逐字符比 `.upper()`；同一个串口不能有两个 owner）。
 *
 * ⚠️ 别写成"有实时观察就拦"：实时观察在 COM<n>（STM32）时，板 A（COM<n>）的自动验证完全能跑，
 *    而曾经写成那样 ⇒ 用户连上 COM<n> 之后"启动自动验证"一直是灰的、没法开发
 *    （2026-10-06 实测：按钮灰着、提示"被 COM<n> 占用"，可他要跑的是 COM<n>）。
 * 说不清（缺端口）时返回 false：宁可让服务端 409 拒一次，也不许凭空拦住一个能跑的 run。 */
function liveRunConflict(live, targetPort) {
  const held = (live && live.holding) ? String(live.port || "").trim().toUpperCase() : "";
  const mine = String(targetPort || "").trim().toUpperCase();
  return Boolean(held) && Boolean(mine) && held === mine;
}

function renderRunCatalog(catalog, preserve = false) {
  app.webCatalog = catalog || { targets: [], firmwares: [], projects: {}, defaults: {} };
  const defaults = app.webCatalog.defaults || {};
  const oldTarget = preserve ? $("runTarget")?.value : "";
  const targetId = oldTarget || defaults.target_id || "";
  optionRows($("runTarget"), (app.webCatalog.targets || []).map((row) => ({
    value: row.target_id,
    label: `${row.label}${row.pipeline_allowed ? "" : "（只读）"}`,
    disabled: !row.pipeline_allowed,
  })), targetId);
  /* 首次渲染的**默认固件**也由服务端定（ / D9，需求 §9.1：“自动验证和实时观察
   * 必须读取同一匹配结果”）：卡片上有唯一匹配就用它，否则退到目录声明的默认值。
   * ⚠️ 只在 `preserve=false`（首次渲染）时给 —— 用户在自动验证屏上显式选的固件不能被
   * 每 2 秒的重画改掉（那也是跨固件烧录那条路要用的选择）。 */
  const matched = observeCombination(selectedSniffCard(), (app.observe && app.observe.targets) || []);
  renderRunFirmwares(
    preserve ? $("runFirmware")?.value : (matched.firmware_id || defaults.firmware_id)
  );
}

function renderRunFirmwares(preferred = "") {
  const all = app.webCatalog?.firmwares || [];
  const card = selectedSniffCard();
  // ⚠️ 两张表共存，但**只有一份判据**：
  //  · 选了设备卡片 ⇒ 用**服务端算好的**兼容固件（`/api/state.sniff.cards[].firmwares`），
  //    页面不自己去比名字/协议（那是服务端的唯一判断）；
  //  · 没选卡片 ⇒ 老路径：按目标挑它自己的固件（未嗅探时也能干活）。
  const allowed = new Set(sniffCardFirmwares(card));
  const rows = card
    ? all.filter((row) => allowed.has(row.firmware_id))
    : all.filter((row) => row.target_id === ($("runTarget")?.value || ""));
  /* 用户口径（2026-10-13）：身份未知 / 零匹配 / 多匹配，而这张卡片上**可能烧录两份以上**固件时，
   * 平台**不替使用者挑**（挑了就可能把另一份固件烧进去）⇒ 这一栏留空，让他在「固件」里自己选；
   * 屏幕上那句话由 `startReadiness()` 给（「请选择要烧录的固件」）。
   * ⚠️ 只有一块候选时照旧自动选上（那没有歧义）；身份唯一匹配时服务端已经定了那一份。 */
  const combo = observeCombination(card, (app.observe && app.observe.targets) || []);
  const askUser = Boolean(card) && !combo.usable && rows.length > 1;
  const firmwareId = askUser
    ? ""
    : (rows.some((row) => row.firmware_id === preferred) ? preferred : (rows[0]?.firmware_id || ""));
  optionRows($("runFirmware"), rows.map((row) => ({ value: row.firmware_id, label: row.label })), firmwareId);
  syncRunTargetFromFirmware();
  renderRunSuites();
}

/* 目标不再由人选：它由**所选固件**推导（固件属于哪个目标适配器是那份固件的事实）。
 * 这个 select 只是把推导结果写出来，让 `selectedRunFacts()` / `runTargetPort()` 照旧工作 ——
 * 页面少一个人选的维度，就少一处“选的目标与选的固件对不上”的错。 */
function syncRunTargetFromFirmware() {
  const box = $("runTarget");
  if (!box) return;
  const firmwareId = $("runFirmware")?.value || "";
  const row = (app.webCatalog?.firmwares || []).find((item) => item.firmware_id === firmwareId);
  if (row && row.target_id) box.value = row.target_id;
}

function renderRunSuites() {
  let facts = selectedRunFacts();
  const targetSuites = new Set(facts.target?.suites || []);
  const suites = (facts.project?.suites || []).filter((name) => targetSuites.has(name));
  const preferred = $("runSuite")?.value || app.webCatalog?.defaults?.suite || "";
  const suite = suites.includes(preferred) ? preferred : (suites[0] || "");
  optionRows($("runSuite"), suites.map((name) => ({ value: name, label: name })), suite);
  facts = selectedRunFacts();
  const observe = facts.project?.observe || {};
  const seconds = observe.by_suite?.[suite] || observe.default_seconds;
  // 采集窗口的**生效区间由 core 下发**（）：HTML 里那个 `max` 只是一个
  // 无 JS 时的兑底值。写死一个比 core 小的上限，用户输入 240 会被浏览器自己挡回去，
  // 而确认框还会把他输的值拄一遍——看起来像是“要到了”。
  const windowBox = $("observeSeconds");
  if (windowBox) {
    const limits = app.observeLimits || {};
    if (limits.min_seconds) windowBox.min = String(limits.min_seconds);
    if (limits.max_seconds) windowBox.max = String(limits.max_seconds);
    // ⚠️ 默认值**只在选择真的变了的那一刻**写一次（ 的同一个坑）：
    // 这个函数每 2 秒（`/api/state` 轮询）都会再跑一遍，无条件写会把你刚输的秒数
    // 悄悄清回项目包默认值 —— 这正是"240 输不进去"的真凶（浏览器实测：输完 5 s 内被打回）。
    const windowSignature = `${facts.targetId}|${facts.firmwareId}|${facts.suite}`;
    if (seconds && windowBox.dataset.selection !== windowSignature) {
      windowBox.value = String(seconds);
      windowBox.dataset.selection = windowSignature;
    }
  }
  const flashField = $("flashConfirmField");
  const flashInput = $("flashConfirm");
  const resetBox = $("resetPulse");
  if (flashField) flashField.hidden = !facts.requiresFlash;
  // ⚠️⚠️ 这个函数每 2 秒（`/api/state` 轮询）都会被再跑一遍，所以"把两个勾选框恢复成默认值"
  // 只能发生在**选择真的变了**的那一刻（）：无条件 `checked = false` 会把用户刚勾的
  // 那一下悄悄清掉 —— 他点"启动自动验证"时被拒（"请先勾选逐次确认"），而屏幕上那个框看起来
  // 是空的、他根本不知道自己什么时候被清的。判据用 `target|firmware|suite` 的签名，
  // 与 `renderObserveTargets` 的 `dataset.signature` 同一个做法。
  const signature = facts.consentKey;
  const host = flashInput || flashField;
  const changed = Boolean(host) && host.dataset.selection !== signature;
  if (host) host.dataset.selection = signature;
  // 覆盖 Flash 的逐次授权：只在选择变化时清空（"每次换固件都要重新确认"）。
  if (flashInput) {
    if (changed) flashInput.checked = false;
    if (!facts.requiresFlash) flashInput.checked = false;
  }
  // 复位默认值来自**这个目标自己的声明**（`reset.default_request`）：串口调制线的复位
  // 默认开（A1 要完整启动横幅），走 SWD 探针的复位默认关（会占住探针，）。
  // ⚠️ 页面只把这个值**画出来**：真正的默认值在服务端（调用方没明说时按目标的声明走），
  // 所以拿 curl 直接 POST 也得不到"平台替用户决定的复位"。
  // ⚠️ "默认关" ≠ "禁止"：选择变化之后用户显式勾上的复位不会被轮询清掉
  //（要 SWD 复位就得自己承担探针风险， 说得很清楚）。
  if (resetBox) {
    if (changed) {
      resetBox.checked = Boolean(facts.target?.reset?.default_request);
      // 覆盖 Flash 的固件**默认**不复位（附加复位与烧录共用 ST-LINK）。
      if (facts.firmware?.requires_flash_confirmation) resetBox.checked = false;
    }
    resetBox.title = facts.target?.reset
      ? `复位计划：走 ${facts.target.reset.adapter || "（未声明）"}；`
        + `默认${facts.target.reset.default_request ? "复位" : "不复位"}.`
        + (facts.target.reset.note ? ` ${facts.target.reset.note}` : "")
      : "当前目标没有复位声明：默认不复位";
  }
  renderProjectOptions(facts.project?.run_options || []);
  renderTestCases(facts);
  updateButtons();
}

function renderProjectOptions(options) {
  const host = $("runOptions");
  if (!host) return;
  const previous = projectOptionValues();
  host.textContent = "";
  for (const option of options) {
    if (option.kind !== "boolean") continue;
    const label = document.createElement("label");
    label.className = "field check";
    label.title = option.help || "项目包声明的运行参数";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.dataset.projectOption = option.key;
    input.checked = Object.hasOwn(previous, option.key) ? Boolean(previous[option.key]) : Boolean(option.default);
    label.append(input, document.createTextNode(` ${option.label}`));
    host.appendChild(label);
  }
}

function projectOptionValues() {
  const values = {};
  for (const input of document.querySelectorAll("[data-project-option]")) {
    values[input.dataset.projectOption] = Boolean(input.checked);
  }
  return values;
}

/* 这条用例能不能在**自动验证**里启动（纯函数：模型回归与 E2E 直接驱动它）。
 *
 * ⚠️ 用户口径（2026-10-17）：自动验证里**不列**那些只能在实时观察跑的用例。
 * 判据是「宿主用例（`host_scenario`）却没有恰好一个文件参数」：自动验证那一路只实现了
 * 主机协同的**镜像往返**（要上传一份镜像）；而 `system.identity_verify` 这类零参数、
 * 复用当前观察连接的用例只能在实时观察屏启动。以前它照样可勾，勾了要等**烧录之后**才在
 * observe 步报「主机场景必须声明且只声明一个文件参数」。
 * ⚠️ 与服务端 `web_catalog.autotest_can_run_here()` **同一条判据**（两处都要有：
 * 绕过页面的调用方也得被拒，而且要在烧录之前就拒）。 */
function autotestCaseRunsHere(testCase) {
  const row = testCase || {};
  if (String(row.kind || "") !== "host_scenario") return true;
  const specs = Object.values(row.parameters || {});
  return specs.filter((spec) => spec && String(spec.type || "") === "file").length === 1;
}

function renderTestCases(facts) {
  const host = $("autotestPicker");
  const body = $("autotestCaseRows");
  if (!host || !body) return;
  const signature = `${facts.targetId}|${facts.firmwareId}|${facts.suite}`;
  if (body.dataset.selection === signature) return;
  body.dataset.selection = signature;
  body.textContent = "";
  const catalog = facts.project?.test_catalog || {};
  // ⚠️ 只在自动验证里能跑的用例（去掉「硬件身份验证」这种只能在实时观察屏启动的）。
  const cases = (catalog.cases || [])
    .filter((row) => row.suite === facts.suite)
    .filter((row) => autotestCaseRunsHere(row));
  const policies = Object.fromEntries((catalog.safety_policies || []).map((row) => [row.id, row]));
  host.hidden = cases.length === 0;
  for (const testCase of cases) {
    const tr = document.createElement("tr");
    /*  §2：能不能执行由**服务端**说的 `lifecycle` 决定（四态 + 旧定义的 disabled）。
     * ⚠️ 旧载荷没这个键时才退回旧布尔 —— 页面不自已维护一套状态规则
     *    （否则 `status="draft"` 的用例会在页面上看着可选、一问服务端就被拒）。 */
    const selectable = testCase.lifecycle
      ? testCase.lifecycle === "active"
      : Boolean(testCase.enabled) && !testCase.deprecated;
    const why = String(testCase.not_selectable_reason || "");
    const choose = document.createElement("input");
    choose.type = "checkbox";
    choose.dataset.testCase = testCase.id;
    choose.dataset.version = String(testCase.version);
    choose.disabled = !selectable;
    choose.checked = selectable && Boolean(testCase.default_enabled);
    const choiceCell = document.createElement("td");
    choiceCell.appendChild(choose);
    const nameCell = document.createElement("td");
    const label = document.createElement("div");
    label.textContent = testCase.label;
    const identity = document.createElement("code");
    /* 不可选时**照抄服务端的状态名**（`draft`/`deprecated`/`retired`/`disabled`），
     * 不写死「已禁用」—— 那句话对 draft/retired 都是页面自己编的；详细理由在 hover 的 title 里。 */
    identity.textContent = `${testCase.id}@${testCase.version}`
      + (selectable ? "" : ` · ${testCase.lifecycle || "disabled"}`);
    if (!selectable && why) identity.title = why;
    nameCell.append(label, identity);
    const typeCell = document.createElement("td");
    typeCell.textContent = `${testCase.kind} · ${testCase.timeout_s}s${testCase.destructive ? " · 破坏性" : ""}`;
    const controls = document.createElement("td");
    controls.className = "test-params";
    for (const [key, spec] of Object.entries(testCase.parameters || {})) {
      const field = document.createElement("label");
      field.append(document.createTextNode(`${key} `));
      let input;
      if (spec.type === "enum") {
        input = document.createElement("select");
        for (const value of spec.choices || []) {
          const option = document.createElement("option"); option.value = value; option.textContent = value;
          input.appendChild(option);
        }
      } else {
        input = document.createElement("input");
        input.type = spec.type === "boolean" ? "checkbox" : spec.type === "file" ? "file" : "number";
        if (spec.minimum !== undefined) input.min = String(spec.minimum);
        if (spec.maximum !== undefined) input.max = String(spec.maximum);
      }
      input.dataset.testParameter = key;
      input.dataset.parameterType = spec.type;
      if (spec.default !== undefined && spec.type === "boolean") input.checked = Boolean(spec.default);
      else if (spec.default !== undefined) input.value = String(spec.default);
      field.appendChild(input); controls.appendChild(field);
    }
    if (testCase.destructive) {
      const policy = policies[testCase.safety_policy] || {};
      const region = policy.region || {};
      const confirm = document.createElement("label");
      confirm.className = "test-region";
      const input = document.createElement("input");
      input.type = "checkbox"; input.dataset.destructiveConfirm = testCase.id;
      confirm.append(input, document.createTextNode(
        ` 确认覆盖 ${region.id || "未声明区域"} [0x${Number(region.start || 0).toString(16)}, +0x${Number(region.length || 0).toString(16)}]`
      ));
      controls.appendChild(confirm);
    }
    tr.append(choiceCell, nameCell, typeCell, controls);
    body.appendChild(tr);
  }
}

async function selectedTests() {
  const rows = [];
  for (const choose of document.querySelectorAll("[data-test-case]:checked")) {
    const tr = choose.closest("tr");
    const parameters = {};
    for (const input of tr.querySelectorAll("[data-test-parameter]")) {
      const kind = input.dataset.parameterType;
      if (kind === "boolean") parameters[input.dataset.testParameter] = Boolean(input.checked);
      else if (kind === "integer" && input.value !== "") parameters[input.dataset.testParameter] = Number(input.value);
      else if (kind === "enum") parameters[input.dataset.testParameter] = input.value;
      else if (kind === "file" && input.files?.length) {
        const file = input.files[0];
        const bytes = new Uint8Array(await file.arrayBuffer());
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        let binary = "";
        for (const value of bytes) binary += String.fromCharCode(value);
        parameters[input.dataset.testParameter] = {
          name: file.name, size: file.size,
          sha256: Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join(""),
          content_base64: btoa(binary),
        };
      }
    }
    rows.push({
      case_id: choose.dataset.testCase,
      version: Number(choose.dataset.version),
      parameters,
      confirm_destructive: Boolean(tr.querySelector("[data-destructive-confirm]")?.checked),
    });
  }
  return rows;
}

function renderTestResults(tests, summary) {
  const panel = $("testResultsPanel");
  const body = $("testResultRows");
  if (!panel || !body) return;
  body.textContent = "";
  panel.hidden = !Array.isArray(tests);
  if (!Array.isArray(tests)) return;
  $("testSummary").textContent = summary
    ? `${summary.passed || 0}/${summary.total || tests.length} PASS · ${summary.result || ""}` : "report.json";
  for (const row of tests) {
    const tr = document.createElement("tr");
    for (const value of [`${row.case_id}@${row.version}`, row.status, `${row.duration_ms} ms`, row.reason || "—"]) {
      const td = document.createElement("td"); td.textContent = value; tr.appendChild(td);
    }
    tr.children[1].dataset.status = row.status;
    body.appendChild(tr);
  }
}

    return Object.freeze({
      optionRows,
      selectedFacts: selectedRunFacts,
      targetPort: runTargetPort,
      runConflict: liveRunConflict,
      catalog: renderRunCatalog,
      firmwares: renderRunFirmwares,
      syncTarget: syncRunTargetFromFirmware,
      suites: renderRunSuites,
      projectOptions: renderProjectOptions,
      projectValues: projectOptionValues,
      caseRunsHere: autotestCaseRunsHere,
      testCases: renderTestCases,
      selectedTests,
      testResults: renderTestResults,
    });
  }

  global.PWFeatureRuns = Object.freeze({ createRunsFeature });
})(globalThis);
