/* 受控动作：启动 / 取消一次 run，以及启动前那份“本次将执行”的页面内摘要。
 *
 * 这一域**只发用户明确要求的动作**：`startRun` 是唯一会 POST `/api/runs/start` 的地方，
 * 而且它先把选择、采集时长与覆盖确认原样交给服务端 —— 页面不替用户决定目标，也不自己烧录。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createRunActionsFeature()` 显式接收。
 * ⚠️ `CLIENT`（每个标签页的身份）在组合根里是后置的 const ⇒ 这里走 `client()` 延迟取。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createRunActionsFeature(deps) {
    const { dom, state, api, models, hooks } = deps;
    const $ = dom;
    const app = state;
    const { postJson } = api;
    const { runDeviceLine, runDeviceSelection, runPreviewLine } = models;
    const {
      client, projectOptionValues, refuseStart, selectedRunFacts, selectedTests, showMessage, updateButtons,
    } = hooks;

/* ------------------------------------------------------------------ actions */
/* 启动前先在**页面内**给出“本次将执行”的稳定摘要（不用原生确认框承担摘要）。
 * 只转述当前选择与采集时长/复位勾选，不触发任何动作；完整文字在 title 里。 */
function runPreviewText() {
  const facts = selectedRunFacts();
  if (!facts.firmware || !facts.suite) return "";
  return runPreviewLine({
    card: app.selectedCard,
    firmwareLabel: facts.firmware.label,
    suite: facts.suite,
    seconds: Number($("observeSeconds")?.value || 0),
    reset: Boolean($("resetPulse")?.checked),
  });
}

function renderRunPreview() {
  const box = $("runPreview");
  if (!box) return;
  const text = runPreviewText();
  const line = text || "本次将执行：先选好固件与套件（这里只是摘要，不会触发任何动作）";
  /* ⚠️ 只在内容真的变了才写 DOM：它带 `aria-live="polite"`，每 2 s 轮询都重写一遍
   * 会让读屏器反复播报同一句话。 */
  if (box.textContent !== line) box.textContent = line;
  if (box.title !== text) box.title = text;
  box.dataset.ready = text ? "1" : "0";
}

/* 这次 run 要动的设备，给人看的那一行（确认框与提示都用它）。
 * ⚠️ 没选卡片时**不说“未声明端口”**（那是把“没点名”说成了“设备没说”，会让人
 *    以为要去查设备声明）：而是明说这次按**本机登记**的端口走。
 * ⚠️ 用户口径 2026-10-13：屏幕上不出现“目标声明”这类内部词。 */

/* 风险确认用**页面内**的聚焦确认层（不再弹原生 `confirm`）：
 * 只写设备、固件、危险动作与后果；Esc / 「取消」⇒ 什么都没发生；
 * 默认焦点落在「取消」（危险动作不靠回车误触）。浏览器不支持 <dialog> 时退回原生确认框。 */
function confirmRisk(lines) {
  const dialog = $("riskDialog");
  const body = $("riskBody");
  const rows = lines.filter(Boolean);
  if (!dialog || !body || typeof dialog.showModal !== "function") {
    return Promise.resolve(window.confirm(rows.join("\n")));
  }
  body.textContent = "";
  for (const line of rows) {
    const p = document.createElement("p");
    p.textContent = line;
    body.appendChild(p);
  }
  dialog.returnValue = "";
  return new Promise((resolve) => {
    const onClose = () => {
      dialog.removeEventListener("close", onClose);
      resolve(dialog.returnValue === "ok");
    };
    dialog.addEventListener("close", onClose);
    dialog.showModal();
    ($("riskCancel") || dialog).focus();
  });
}

let starting = false;
async function startRun() {
  if (starting || app.mode !== "auto") return;
  starting = true;
  try {
    await requestRun();
  } catch (error) {
    showMessage(`无法启动：${error.message}`, "fail");
  } finally {
    starting = false;
    updateButtons();
  }
}

async function requestRun() {
  const selection = selectedRunFacts();
  if (!selection.target || !selection.firmware || !selection.suite) {
    showMessage("没有可运行的目标 / 固件 / 套件组合", "fail");
    return;
  }
  const seconds = Number($("observeSeconds").value || 40);
  const reset = $("resetPulse").checked;
  const device = runDeviceSelection();
  const unchanged = () => app.mode === "auto" && selectedRunFacts().consentKey === selection.consentKey;
  const changed = "设备、固件或套件已改变，本次未启动，请重新确认";
  const projectOptions = projectOptionValues();
  const tests = await selectedTests();
  const missingTestConfirmation = tests.find((row) => {
    const testCase = (selection.project?.test_catalog?.cases || []).find(
      (item) => item.id === row.case_id && item.version === row.version
    );
    return testCase?.destructive && !row.confirm_destructive;
  });
  if (missingTestConfirmation) {
    refuseStart(
      `破坏性用例 ${missingTestConfirmation.case_id} 需要本轮单独确认测试区域覆盖`,
      "autotestPicker"
    );
    return;
  }
  if (!unchanged()) return showMessage(changed, "warn");
  const checkbox = $("flashConfirm");
  const allowOverwrite = selection.requiresFlash && checkbox?.checked === true
    && checkbox.dataset.selection === selection.consentKey;
  if (selection.requiresFlash && !allowOverwrite) {
    // ：原因必须写得离按钮近（那句提示就在按钮旁边），并把勾选框括起来 ——
    // 否则用户看到的就是“点了没反应”。
    refuseStart("所选固件会覆盖设备 Flash：请先勾选“我确认覆盖设备 Flash”", "flashConfirmField");
    return;
  }
  /* 普通 run **不再**弹确认框 —— “本次将执行”已经在页面上稳定摘要（`#runPreview`）。
   * 只有涉及覆盖 Flash / 复位（危险动作）时才确认；确认内容只说设备、固件、危险动作与
   * 后果，不列项目包、探针命令、套件参数这些实现细节。 */
  const dangers = [];
  let confirmFlash = false;
  if (allowOverwrite) {
    checkbox.checked = false;
    dangers.push("烧录固件并覆盖设备 Flash");
  }
  if (reset) dangers.push("显式复位设备");
  if (dangers.length) {
    const consequence = [
      reset ? "设备会被复位" : "",
      allowOverwrite ? "设备原有 Flash 内容会被覆盖" : "",
    ].filter(Boolean).join("；");
    const confirmed = await confirmRisk([
      runDeviceLine(),
      `固件：${selection.firmware.label}`,
      `危险动作：${dangers.join("、")}`,
      consequence ? `后果：${consequence}` : "",
    ]);
    // 取消也要出声：一句不说，在用户看来就是“点了没反应”。
    if (!confirmed) {
      showMessage("已取消启动（没有在确认框里点“确定”）", "warn");
      return;
    }
    if (!unchanged()) return showMessage(changed, "warn");
    confirmFlash = selection.requiresFlash && confirmed;
  }
  const result = await postJson("/api/run", {
    target_id: selection.targetId,
    firmware_id: selection.firmwareId,
    suite: selection.suite,
    observe_seconds: seconds,
    reset,
    confirm_flash: confirmFlash,
    allow_overwrite: allowOverwrite,
    project_options: projectOptions,
    tests,
    // 提交确认时的设备，仍由服务端复核本轮嗅探序号、端口和兼容性。
    device,
    client: { id: client().id, label: client().label },
  });
  app.runId = result.run_id;
  showMessage(`已发起 run ${result.run_id}（发起者 ${client().label}），等待编排服务执行`, "");
}

async function cancelRun() {
  if (!app.runId) return;
  try {
    await postJson(`/api/runs/${encodeURIComponent(app.runId)}/cancel`, {});
    showMessage("已请求取消当前 run", "");
  } catch (error) {
    showMessage(`取消失败：${error.message}`, "fail");
  }
}

    return Object.freeze({ cancelRun, confirmRisk, renderRunPreview, runPreviewText, startRun });
  }

  global.PWFeatureRunActions = Object.freeze({ createRunActionsFeature });
})(globalThis);
