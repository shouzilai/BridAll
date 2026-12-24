/* 定位与滚动：点阶段卡上的“定位”以后，四类证据窗各自滚到该阶段的行区间并高亮。
 *
 * ⚠️ 只动滚动、高亮与“当前定位目标”这一件事：**不暂停采集、不修改证据、不改 PASS/FAIL**。
 * ⚠️ 某一类定位不到就显式说一句（**含原因**），但不拖累别的窗格（需求 §8.4：不整块失效）。
 * ⚠️ 行号能不能信**按窗**判 —— 一个窗不可信不影响另外三个，也绝不拿它的行号去跳。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createLocateScrollFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createLocateScrollFeature(deps) {
    const { dom, state, models, hooks } = deps;
    const $ = dom;
    const app = state;
    /* `PANE_FOR_EVIDENCE_REF` 是本段自己声明的常量，随实现一起搬进来了。 */
    const { SOURCE_BY_ID, locatePlan, paneFrameIssue, seqRowIndex, setSourceLines } = models;
    const { loadWindowRange, renderStepCards, showMessage, stageBag } = hooks;

/* 把某一行在**它自己那一窗里**居中。
 *
 * ⚠️ 不用 `element.scrollIntoView()`：它会把**所有**能滚的祖先一起滚 —— 页面也跟着跑，
 *    于是“点一条结果”看起来像整页乱跳（用户报的“阅读位异常”就是这一路）。
 *    要动页面就**显式**动（见 `alignReadingPosition`）。返回是否真的动了。
 */
/*: 证据引用里的来源 → 窗口 id。⚠️ 第四类名字不一样：`app_events` 对应 `events` 窗。 */
const PANE_FOR_EVIDENCE_REF = { tool: "tool", raw: "raw", decoded: "decoded", app_events: "events" };

/* 1 基证据行号 → 0 基 DOM 下标（`data-src` = “文件里第几行 − 1”，
 * `baseIndex` = 已装载那一段的**第一行**在文件里的 0 基行号）。
 *
 * ⚠️ **两个都要减**：证据行号是 1 基的，而 `baseIndex` 是 0 基的。
 *    下标 = line - 1 - baseIndex（用户口径 2026-10-13）。少减那个 1 就整体**差一行**：
 *    要定位第 1～13 行，实际圈的是第 2～14 行 —— 看起来就是“点定位停在启动日志首行”。
 * 下标 < 0 = 这一行还没装载 / 不在这一段里（调用方跳过它，不假装标上了）。 */

/* 事件号 → 行下标（纯函数，宿主回归直接驱它）。
 *
 * 派生视图（工具输出）的行**身份**就是它来自的那条 io 事件（）：`seqs` 与
 * `lines` 逐行对齐。找不到返回 **-1**（不返回 0 —— 那会假装第一条就是它）。 */

/* 一条证据引用 → 定位计划（纯函数，宿主回归直接驱动它）：要轻微高亮的**区间**
 * 与要滚到窗口中间的**中心锚点**，两串都是 0 基下标。
 *
 * 锚点优先级（用户口径 2026-10-13）：
 *   ① 后端给的 `anchor_line`（决定性证据行，如 `@TASKS`）—— 但它必须**落在区间内**；
 *   ② 区间**末行** —— 旧记录没有 `anchor_line` 时的诚实回退（也是后端的默认值）；
 *   ③ 区间只有一行时 ② 就是那一行。
 * 坐标无效（行号不是数字 / 小于 1 / 末行在首行之前）返回 `null`：**什么也不做** ——
 * 不得把用户带到与这一段证据无关的位置。 */

/** 点阶段卡上的“定位”：四类证据窗各自滚到该阶段的行区间并高亮（T6 / 需求 §8.2、§8.3）。
 *
 * ⚠️ 只动滚动、高亮与“当前定位目标”这一件事：**不暂停采集、不修改证据、不改 PASS/FAIL**。
 * ⚠️ 某一类定位不到就显式说一句（**含原因**），但不拖累别的窗格（需求 §8.4：不整块失效）。
 * ⚠️ ：行号能不能信**按窗**判 —— 一个窗不可信不影响另外三个，也绝不拿它的行号去跳。
 */
async function locateStage(stageId) {
  const row = stageBag().rows.get(String(stageId));
  if (!row) return;
  app.locatedStage = String(stageId); // 只有一个当前目标（卡片与按钮同源）
  renderStepCards();
  const moved = [];
  const missed = [];
  const refs = row.evidence_refs || [];
  for (const item of refs) {
    const paneId = PANE_FOR_EVIDENCE_REF[item.source];
    const why = paneId ? await locatePaneLines(paneId, item) : "没有对应的窗口";
    if (why) missed.push(`${item.source}：${why}`);
    else moved.push(item.source);
  }
  /* 另有一类“没动”，与上面那类完全不是一回事：**这一阶段根本没给那一类坐标**
   *（那几份证据在这一步没有新增行 —— 比如「发起身份查询」那一步，设备还没回话，
   * 三个会话证据窗里一行都没写）⇒ 那几窗保持原位是**对的**，但必须说出来，
   * 否则用户看到“只动了一个窗口”会以为定位坏了（2026-10-13 用户报的就是这个）。 */
  const given = new Set(refs.map((item) => String(item && item.source)));
  const absent = Object.keys(PANE_FOR_EVIDENCE_REF).filter((source) => !given.has(source));
  if (!moved.length) {
    // 一个窗都没动就**不能说自己在定位**（那个记号会让卡片看起来已经跳过去了）。
    app.locatedStage = "";
    renderStepCards();
    const why = missed.length ? missed.join("；") : "这一阶段没有任何一类坐标";
    showMessage(`定位：这一次没能定位 —— ${why}`, "warn", "observe");
  } else if (missed.length) {
    showMessage(`定位：${moved.length} 类已就位；${missed.join("；")}`, "warn", "observe");
  } else if (absent.length) {
    const names = absent.map((source) => {
      const meta = SOURCE_BY_ID[PANE_FOR_EVIDENCE_REF[source]];
      return meta ? meta.label : source;
    });
    showMessage(
      `定位：${moved.length} 类已就位；${names.join(" / ")}在这一阶段没有新增行（那几窗保持原位）`,
      "", "observe",
    );
  }
}

/** 让一个窗滚到这条引用指的区间并高亮，中心锚点居中。
 * 返回**空串** = 真的动了；非空 = 没动的原因（宿主回归直接核对它）。
 *
 * 四类证据窗**各用各自那条引用**（`ref.source` 决定哪个窗）：raw 的行号绝不拿去套 decoded。
 */
async function locatePaneLines(paneId, ref) {
  const source = app.log.sources[paneId];
  if (!source) return "没有这个窗口";
  // 先问行号可不可信：不可信就明说（带上原因），**不去猜一个位置**。
  const issue = paneFrameIssue(source, app.replayTruncated);
  if (issue) return issue;
  /* 派生视图（工具输出）：它的行没有与文件对齐的行号 ⇒ 坐标只有一种写法 ——
   * 那条 io 事件的**事件号**（`{ source: "tool", event_seq: N }`，）。
   * 按**行号**给它坐标就如实拒掉（不拿一个差不多的行号跳过去）。 */
  const hasSeqRef = ref && ref.event_seq !== undefined && ref.event_seq !== null;
  if (hasSeqRef) return markEventSeqRow(source, ref.event_seq);
  if (source.derived) {
    return "这一窗是派生视图（内容由 io_events.jsonl 画出来，行号不等于文件行号）——只能按事件号定位";
  }
  const first = Number(ref && ref.start_line);
  const end = Number(ref && ref.end_line);
  const last = Number.isFinite(end) ? end : first;
  if (!Number.isFinite(first) || first < 1) return "坐标无效";
  const win = source.window;
  if (win) {
    // 大文件：目标区间还没装载就先取回来（需求 §8.3）。
    // ⚠️ 要连**上下留白**一起取：只装载证据区间本身的话，锚点贴着装载段的一端，
    //    滚动条没有余量 ⇒ “居中”做不到（旧行为：1～13 行装进来，第 13 行永远贴底）。
    const pad = locateContextLines(paneId);
    setSourceLines(app.log, paneId, []);
    const ok = await loadWindowRange(paneId, null, {
      replace: true,
      lines: [Math.max(1, first - pad), last + pad],
    });
    if (!ok) return "这一段没装载上来";
  }
  const plan = locatePlan(ref, source.baseIndex);
  if (!plan) return `第 ${first}–${last} 行不在这一窗里`;
  return markLineRange(source, plan) ? "" : "那几行被过滤或裁掉了";
}

/* 定位时装载的**上下留白**（行数）：取可见行数的一半 —— 锚点能真的落在视区中部。 */
function locateContextLines(paneId) {
  const host = $(`lines-${paneId}`);
  const lineHeight = parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue("--log-line-h")
  ) || 17;
  const height = host ? Number(host.clientHeight) || 0 : 0;
  return Math.max(0, Math.floor(height / 2 / lineHeight));
}

/** 派生视图（工具输出）的一行按**事件号**定位（）。
 * 返回**空串** = 真的动了；非空 = 没动的原因（与 `locatePaneLines` 同一条契约）。
 *
 * ⚠️ 它不走 `locatePlan`：那一路的输入是**文件行号**，而这一窗的行号不与文件对齐。
 *    下标算出来之后仍复用 `markLineRange` —— 高亮与居中的那套只认下标。
 */
function markEventSeqRow(source, eventSeq) {
  const index = seqRowIndex(source.seqs, eventSeq);
  if (index < 0) {
    return source.derived
      ? `这条事件（#${Math.floor(Number(eventSeq))}）不在这一窗里（被裁掉、被过滤，或者它本来就不画）`
      : "这一窗不是按事件号画的（它有自己的文件行号），事件号在这里找不到行";
  }
  return markLineRange(source, { first: index, last: index, anchor: index })
    ? "" : "那一条被过滤或裁掉了";
}

/** 按定位计划标出区间并把**中心锚点**滚到窗口中间；一个都没标上就返回 false。
 *
 * ⚠️ 锚点优先用计划里的那一行（决定性证据行）；它不在 DOM 里（被过滤/被裁剪）时才
 *    退到区间里最后一个标上的行 —— 仍在区间内，不把用户带到无关位置。
 */
function markLineRange(source, plan) {
  if (!source.el || !plan) return false;
  hooks.prepareRows?.(source.el);
  // 上一次定位的记号一次清完：`data-hit` = 被定位的证据**区间**，`data-center` = 区间里
  // 滚到窗口中间的**中心行**（两个都只给样式用，见 style.css 的 `--loc*`）。
  for (const node of source.el.querySelectorAll(".log-line[data-hit='1'], .log-line[data-center='1']")) {
    node.removeAttribute("data-hit");
    node.removeAttribute("data-center");
  }
  const base = Number(source.baseIndex) || 0;
  // `data-src` = 文件里的 0 基行号 = baseIndex + 下标。
  const nodeAt = (index) => source.el.querySelector(`.log-line[data-src="${base + index}"]`);
  let anchorNode = null;
  for (let index = plan.first; index <= plan.last; index += 1) {
    const node = nodeAt(index);
    if (!node) continue; // 被裁剪或被过滤掉的行：跳过，不假装标上了
    node.dataset.hit = "1";
    anchorNode = node;
  }
  if (!anchorNode) return false;
  /* 中心行：优先锚点那一行，其次刚才最后一个标上的行（仍在区间内）。 */
  const center = nodeAt(plan.anchor) || anchorNode;
  center.dataset.center = "1";
  source.followTail = false; // 用户在看某一处，不是尾巴
  /* 居中用**矩形差**算（与 `centerLineInPane` 同一套）。
   * ⚠️ 不能用 `offsetTop`：它是相对 `offsetParent`（窗口那一层）量的，窗口头 + 筛选行的高度
   *    也算了进去 ⇒ 目标行停在“正中偏上”（实测差 52 px，而窗口头正好 53 px）。
   *    偏上看起来就像“没居中”，用户报的就是这件事。 */
  const hostRect = source.el.getBoundingClientRect();
  const rowRect = center.getBoundingClientRect();
  const delta = (rowRect.top - hostRect.top) - (source.el.clientHeight - rowRect.height) / 2;
  source.el.scrollTop = Math.max(0, source.el.scrollTop + delta);
  return true;
}

function centerLineInPane(paneId, index) {
  const source = app.log.sources[paneId];
  const host = $(`lines-${paneId}`);
  hooks.prepareRows?.(host);
  const rows = host ? host.querySelectorAll(".log-line") : [];
  const row = rows[index];
  if (!source || !source.el || !row) return false;
  const hostRect = source.el.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  const delta = (rowRect.top - hostRect.top) - (source.el.clientHeight - rowRect.height) / 2;
  source.el.scrollTop += delta;
  return true;
}

function scrollLineIntoView(paneId, index) {
  const host = $(`lines-${paneId}`);
  if (!host || index < 0) return;
  hooks.prepareRows?.(host);
  const rows = host.querySelectorAll(".log-line");
  const target = rows[index];
  if (!target) return;
  // 一次只留一个“刚才跳到这里”的记号：否则满屏黄条，反而看不出刚跳的是哪一行。
  for (const other of host.querySelectorAll(".log-line[data-hit='1'], .log-line[data-center='1']")) {
    delete other.dataset.hit;
    delete other.dataset.center;
  }
  target.dataset.hit = "1";
  target.dataset.center = "1";
  centerLineInPane(paneId, index);
}


    return Object.freeze({
      centerLineInPane, locateContextLines, locatePaneLines, locateStage, markEventSeqRow,
      markLineRange, scrollLineIntoView,
    });
  }

  global.PWFeatureLocateScroll = Object.freeze({ createLocateScrollFeature });
})(globalThis);
