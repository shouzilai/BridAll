/* run 摘要：`report.json` + manifest 里那几行事实（结果 / 目标 / 耗时 / 起止时刻 / 身份）。
 *
 * ⚠️ 只放**渲染**这一块：`showMessage()` / `clearRunMessage()`（toast）仍是组合根里的
 * 共用入口 —— 三种模式都在用它，搬它要同时改十几处接线，留到最后的收口轮一起做。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createRunMetaFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createRunMetaFeature(deps) {
    const { dom, models } = deps;
    const $ = dom;
    const { formatDuration, recordedDeviceText } = models;

/* ------------------------------------------------------------------ run meta */
/* ===========================================  / D6：历史里的那一台设备
 *
 * 一句话：**回放只看它自己那份 manifest**。当前嗅探结果与当前台架配置一律不得
 * 参与改写 —— 否则"上一次跑的是哪一块板"就永远说不清了（需求 §7）。
 *
 * 三种情形分开写，不混成一句：
 *  · 新 run（有 `device` 块）⇒ 报**当时记下的**序号与口；
 *  · 旧 run（没有）⇒ 如实说"按旧格式回放"，并把当时记下的 `target`/`port` 摆出来
 *    （旧 run 里的"板 A / 板 B"、device key 继续兼容展示，**不迁移、不补全**）；
 *  · 两者都没有 ⇒ 说"这一趟没记下设备"，不编一个。
 */

/* 历史表那一格里的小徽标：新 run 报"#3 COM<n>"，旧 run 报"旧格式"（悬停看详情）。 */

function renderRunMeta(run) {
  const idEl = $("runId");
  const subEl = $("runSub");
  if (!run) {
    idEl.textContent = "尚未发起任何 run";
    subEl.textContent = "";
    delete subEl.dataset.result;
    return;
  }
  idEl.textContent = `run ${run.run_id}`;
  /* 用户口径（2026-10-11）：这一行只回答“**结果是什么**”。
   * 从前它把“当时怎么跑的”也铺在同一行：板 <TARGET>（**内部目标键**）、`#2`（本次嗅探的
   * 显示序号）、`复位脉冲 否`（当时的选项）、`设备：#2 COM<n>（已确认身份）`（口在设备栏上
   * 已经写着）—— 那些属于**详情**，不是“现在该看什么”。一个事实都没删：
   * 它们全在 `#runSub` 的悬停提示里逐字可查。 */
  const parts = [`结果 ${run.result || "进行中"}`];
  if (run.assertion_summary) {
    parts.push(`断言 ${run.assertion_summary.passed}/${run.assertion_summary.total}`);
  }
  parts.push(`耗时 ${formatDuration(run.duration_ms)}`);
  parts.push(`采集 ${run.observe_seconds ?? "?"} s`);
  subEl.textContent = parts.join(" · ");
  /* 结果值只给**样式用**（用户口径 2026-10-13：主状态 PASS 就说绿、FAIL 说红）：
     这句话本身一个字没变，`txt` 与悬停里的事实都照旧。 */
  if (run.result) subEl.dataset.result = String(run.result);
  else delete subEl.dataset.result;
  const detail = [
    `run ${run.run_id}`,
    `目标 ${run.target || "?"}`,
    `通信口 ${run.port || "?"}`,
    `复位脉冲 ${run.reset_pulse ? "是" : "否"}`,
  ];
  const origin = run.client ? run.client.label || run.client.id : "";
  if (origin) detail.push(`发起者 ${origin}`);
  const runOptions = run.project_options || {};
  if (Object.keys(runOptions).length) {
    detail.push(`项目参数 ${Object.entries(runOptions).map(([key, value]) => `${key}=${value}`).join(", ")}`);
  }
  //  / D6：这一趟**自己记下**的设备（旧 run 会明写"按旧格式回放"）。
  if (run.device) detail.push(recordedDeviceText(run.device));
  subEl.title = detail.join(" · ");
}


    return Object.freeze({ renderRunMeta });
  }

  global.PWFeatureRunMeta = Object.freeze({ createRunMetaFeature });
})(globalThis);
