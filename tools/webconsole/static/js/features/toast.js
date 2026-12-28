/* 提示条：一句话写进哪一栏、以及“收走自己那一行”。
 *
 * ⚠️ 消息一行两处：自动验证那一栏一个（窗口里），实时观察那一栏一个。
 * 自动验证的消息**只**进它自己那一栏：否则切到实时观察时会看到一条属于上一轮 run 的旧消息
 *（实测就是“失败于 用户取消”排在“未连接”下面，看着像实时观察失败了）。
 * ⚠️ 实时观察的消息也**只**进它自己那一栏（用户口径 2026-10-12）：这两个元素住在同一个
 * 控制面板里、且**同时可见** ⇒ 两个都写就是同一句话在屏幕上一字不差地说两遍。
 * ⚠️ 记住**这一行是谁写的**（`dataset.channel`）：装载一次 run 时要收走自己上一轮留下的那一行，
 * 但不能连实时观察的那一行一起擦掉。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createToastFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createToastFeature(deps) {
    const { dom } = deps;
    const $ = dom;

/* 消息一行两处：自动验证那一栏一个（窗口里），实时观察那一栏一个。
 * ⚠️ 自动验证的消息**只**进它自己那一栏：否则切到实时观察时会看到一条属于上一轮 run
 * 的旧消息（实测就是“失败于 用户取消”排在“未连接”下面，看着像实时观察失败了）。
 * ⚠️ 实时观察的消息也**只**进它自己那一栏（用户口径 2026-10-12）：这两个元素住在同一个
 * 控制面板里、且**同时可见** ⇒ 两个都写就是同一句话在屏幕上一字不差地说两遍
 * （用户看到的就是这个）。它们都是同一个面板的子节点，自动验证那一屏也看得见
 * `#observeMessage`，所以最初“要写两份”的理由已经不成立。 */
function showMessage(text, kind, channel) {
  const hosts = channel === "observe" ? ["observeMessage"]
    : channel === "offline" ? ["offlineMessage"]
    : ["runMessage"];
  for (const id of hosts) {
    const el = $(id);
    if (!el) continue;
    /* 记住**这一行是谁写的**：自动验证装载一次 run 时要收走自己上一轮留下的那一行，
     * 但实时观察的话就挂在这个同一个元素上（上面那条 hosts 规则）—— 不能连它一起擦掉。 */
    el.dataset.channel = channel || "run";
    if (channel === "observe") {
      // 正常收发已有实时计数和日志，保留完整回执供用户主动查看。
      const detail = $("liveFeedbackDetail");
      if (detail) detail.textContent = text || "";
      el.title = text || "";
      if (kind === "pass") text = "";
    }
    if (!text) {
      el.hidden = true;
      el.textContent = "";
      continue;
    }
    el.hidden = false;
    if (id === "runMessage") {
      el.title = text;
      if (el.textContent !== text) el.scrollTop = 0;
    }
    el.textContent = text;
    el.dataset.kind = kind || "";
  }
}

/* 自动验证这一屏没有话要说时（PASS / 占位报告）把**自己**留下的那一行收掉。
 * ⚠️ 只收 `channel === "run"` 的那一行：实时观察的消息写在同一元素上，别把别人的话擦掉。 */
function clearRunMessage() {
  const el = $("runMessage");
  if (!el || (el.dataset.channel || "run") !== "run") return;
  el.hidden = true;
  el.textContent = "";
  el.dataset.kind = "";
}

    return Object.freeze({ clearRunMessage, showMessage });
  }

  global.PWFeatureToast = Object.freeze({ createToastFeature });
})(globalThis);
