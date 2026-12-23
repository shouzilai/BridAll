/* 流式行的**行号基准**：一条行事件该记到第几行，以及“这一份 store 现在有多少行/多少命中”。
 *
 * 采集是**流式**的：设备先发请求头（里面带行号基准），正文才一条条到。行号基准就是
 * “第 0 行对应证据文件的哪一行”，窗口模式下还要再叠上这一段的 `baseIndex`。
 * ⚠️ 差一个 1 就会整体差一行（真机上看到过），所以基准只在这里算一次。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createLineBaseFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createLineBaseFeature(deps) {
    const { state, models, hooks } = deps;
    const app = state;
    const {
      SOURCE_IDS, appendMany, applyStreamFrame, compileExclude, excludeActive, excludedCount,
      setSourceLines, streamLineFrame, toLines, windowNote,
    } = models;
    const { cancelWindow, eventLine, rebuildSource, renderView, settle, updateLogIndicators } = hooks;

/* ------------------------------------------- 流式行的**行号基准**（）
 *
 * 为什么要有这一段：实时那一屏的窗口内容是从 SSE **接**出来的，而阶段坐标是按
 * **证据文件的行号**记的（`start_line` / `anchor_line`，1 基）。刷新页面时服务端只重放
 * **有界的一段**（），于是"窗口第一行 = 文件第一行"就不再成立；订阅者跟不上时
 * 服务端还会**挤掉**事件（同样的道理，中间会少行）。那两种情况下左边的行号列与"定位"
 * 都会指着别的行 —— 而屏幕上看起来一切正常（那正是最坏的一种错）。
 *
 * 所以每一类证据行事件都带上 `line_no`（它在自己那份证据里的行号，1 基；
 * 与受控测试阶段坐标**同一份账**）。有了它就只剩两件事：**落基准**与**验连续性**：
 * 连续就对得上，对不上就是缺口 —— 后者说出来，而不是照旧往下数。 */

/* 一条带行号的流式行到了：这一窗的基准还信不信得过？（纯函数，宿主回归直接驱动它）
 *
 * `lineNo` = 这一行在证据文件里的行号（1 基）；`rowsBefore` = 收下它之前这一窗有几行；
 * `continuation` = 这条只是把最后一行**接完**（不新增行）。
 * 返回 `{ base, issue }`：
 *   · `base` 非 null ⇒ 用这个数当新的 `baseIndex`（这一窗从这一行开始）；
 *   · `issue` 非空 ⇒ 这一窗的行号**不可信**（含人话原因）；
 *   · 两者都没有 ⇒ 对得上，什么都不用改。
 * 没有行号（`lineNo` 不是正整数）时不改结论 —— 老服务/旧录音就是这一路。 */

/* 缺口那句话（纯函数）：说清"从哪里跳到了哪里"，不说"可能丢了几条"这种估算。 */

/* 把一条判定落到这一窗上：基准/可信度就位，缺口则记账（**只说一次原因**）。
 *
 * ⚠️ 升级到 `exact` 的条件是**刚刚钉上了一个由行号算出来的基准**（`frame.base` 非空）。
 *    "这一行没带行号"（老服务 / 旧录音那条路）与"续行落在末尾那一行"都**什么都没验证**：
 *    它们的不改结论 ≠ 核实过。真机上撞到过这条被架空 —— 老录音的窗被一路升级成 `exact`，
 *    于是"重放被截断时不拿这一窗去定位"这条护栏根本不触发（而且半行接完那条路也走不到了）。
 *    宁可不说错：没验证过的窗就停在"假定"上，截断时如实拒绝定位。 */

/* 这一窗现在能不能按**文件行号**定位（纯函数：给现场，回答"不能的话为什么"）。
 *
 * ① `broken`：流里出现过缺口 ⇒ 从缺口之后，这一窗的行号不再指向文件行；
 * ② `assumed` + 重放被截断：这一窗的行是从 SSE 接上来的，刷新时服务端只重放了**有界的一段**
 *    ⇒ "窗口第一行 = 文件第一行"这个前提已经不成立。
 * `exact` 的两条路（事件带行号 / 证据装载带 `X-Line-Base`）都不受这两条影响 ——
 * 自动验证与离线回放的窗口本来就是**按区间装载**的，行号基准随响应头回来。
 * ⚠️ 派生视图（工具输出）：上面两条都是拿**行号**说事，而它根本不用行号定位
 *    （它的行身份是事件号）⇒ 重放被截断不影响它按事件号定位（那条路在
 *    `locatePaneLines` 里另算）。但**按行号**给它的坐标会被如实拒掉 —— 宁可说清楚。
 * ⚠️ 四条规则与"宁可不定位、不瞎跳"是同一条（需求 §8）：宁可明说定位不了。 */

/* `defer`：只进模型，**先不落 DOM**（批量写的那条路用它 —— 一批的事件攒够了
 * 再一次性 renderPending，而不是每条事件都走一遍 DOM + 四个窗口的状态行）。
 * 返回值两种情况下都是"新增了几行"。
 * `lineNo`（可选）= 这一行在它那份证据里的**行号**（1 基，服务端给）：
 * 一窗的**第一行**用它落基准，后续每行用它验连续性（见 `streamLineFrame`）。
 * `seq`（可选）= 这一行来自的那条 io 事件的事件号：只有派生视图（工具输出）用得上，
 * 它那一行的身份就是这个事件号（）。
 * ⚠️ 参数名与事件字段都是 `event_seq`：`seq` 是**平台事件流自己**的序号（SSE 续传游标）。 */
function feed(
  store, id, text, ts,
  { defer = false, lineNo = null, continuation = false, event_seq = null } = {}
) {
  const source = store.sources[id];
  if (source && event_seq !== null && event_seq !== undefined) {
    // 这一窗的内容确实是画出来的（带着事件号到达）⇒ 按事件号定位就是它唯一可信的路。
    source.derived = true;
  }
  let rowsBefore = source ? source.lines.length : 0;
  const rows = toLines(text);
  const numbered = Number.isFinite(Number(lineNo)) && Number(lineNo) >= 1;
  if (source && numbered && !continuation && rowsBefore > 0
    && Number(lineNo) < (Number(source.baseIndex) || 0) + rowsBefore) {
    /* ⚠️ 行号**往回走**了：这不是“有缺口”，而是编号从头开始（新会话 / 重放从头来）。
     *    硬接着写下去，这一窗的行号与证据就对不上，从此被判“行号不可信”（连定位一起废）。
     *    所以照实从头跟：这一窗清空、基准落在服务端说的那一行前面，后面的行继续往下数。
     *    屏幕上因此只留**这次编号**的内容 —— 更早的那一段在证据文件里，不在这一窗里冒充。 */
    setSourceLines(store, id, []);
    source.baseIndex = Math.max(0, Math.floor(Number(lineNo)) - 1);
    source.baseTrust = "exact";
    source.baseIssue = "";
    source.streamed = true;
    rebuildSource(store, id);
    rowsBefore = 0;
  }
  /* ⚠️ **一行就是一行**：服务端给了行号（`lineNo`）= 这一行在证据文件里**真实存在** ⇒
   * 哪怕它洗完是空串（裸 CR / 空行 —— STM32 裸机复位时真打过一个 `\r`）也必须占一行。
   * 不然这一窗的行号与文件的行号从此差 1，连续性检查会把它记成“缺口” ⇒ 那一窗
   * **永久拒绍定位**（2026-10-13 真机撞到：raw 与 decoded 两窗同时被判 broken，
   * 阶段卡上四窗只动一个）。
   * 没给行号的流（老服务 / 旧录音）保持老行为：空行不占位。 */
  if (!rows.length && numbered) rows.push("");
  if (rows.length && source) {
    applyStreamFrame(source, streamLineFrame(source, lineNo, rowsBefore, continuation));
  }
  const added = appendMany(store, id, rows, ts, event_seq);
  return defer ? added : settle(store, id, added);
}

/* SSE 每次送**累计**的事件数组，所以只追加没见过的那些：重连重发同一批时，
 * 重复出现的行会让人以为“事件真的发生了两次”。
 * `lineNo`（可选）= 这一批里**第一行**在证据文件里的行号（服务端给，见 `streamLineFrame`）。 */
function appendEvents(store, events, ts, { defer = false, lineNo = null } = {}) {
  const source = store.sources.events;
  const fresh = [];
  for (const event of events || []) {
    const key = `${event.seq ?? "?"}:${event.offset ?? "?"}:${event.kind ?? "?"}`;
    if (source.seen.has(key)) continue;
    source.seen.add(key);
    // 行自己带时刻就用它，否则用这一批到达的时刻（批量结构事件是同一秒到的）。
    fresh.push({ text: eventLine(event), ts: event.ts ?? ts });
  }
  const rowsBefore = source.lines.length;
  const added = appendMany(store, "events", fresh);
  // 一行都没新增（重连重发的那一批）时**不动**基准：没有新行就没有可验的边界。
  if (added > 0) applyStreamFrame(source, streamLineFrame(source, lineNo, rowsBefore, false));
  return defer ? added : settle(store, "events", added);
}

function resetSources(store) {
  for (const id of SOURCE_IDS) {
    setSourceLines(store, id, []);
    // L3：换来源时把区间窗口也清掉，并且**取消在飞的请求** ——
    // 否则上一份证据的字节会填进新的一次装载。
    cancelWindow(store, id);
    store.sources[id].window = null;
    store.sources[id].partialHead = false;
    rebuildSource(store, id);
  }
  updateLogIndicators(store);
}

/* 统计行文字：短版给窗口头（超出用省略号），长版放 title。
 * 纯函数：宿主回归直接拿它核对“哪些条件会出现在统计行里”。 */
function statParts(source) {
  const view = source.view;
  const total = source.lines.length;
  const short = [`${total} 行`];
  const long = [`${total} 行`];
  if (view.visible !== total) {
    short[0] = `${view.visible}/${total} 行`;
    long[0] = `${view.visible}/${total} 行`;
  }
  if (view.level !== "all") { short.push(`级别${view.level}`); long.push(`级别 ${view.level}`); }
  if (view.module !== "all") { short.push(`模${view.module}`); long.push(`模块 ${view.module}`); }
  if (view.errorsOnly) { short.push("错误"); long.push("只看错误"); }
  // 文本排除（需求 §7）：**隐藏了多少行必须看得见**，而且一键就能停用。
  if (view.exclude) {
    const what = `${view.excludeRegex ? "正则 " : ""}“${view.exclude}”`;
    const excludeError = compileExclude(view).error;
    if (excludeError) {
      short.push("排除失效");
      long.push(`排除未生效：${excludeError}`);
    } else if (!excludeActive(view)) {
      short.push("排除停用");
      long.push(`排除 ${what} 已停用（点「排除」按钮恢复）`);
    } else {
      const hidden = excludedCount(source);
      short.push(`隐藏${hidden}`);
      long.push(`已按 ${what} 隐藏 ${hidden} 行（下载仍是完整文件）`);
    }
  }
  if (view.dedupe) { short.push("折叠"); long.push("折叠重复"); }
  if (view.folded && view.query) {
    short.push(`搜“${view.query}”`);
    long.push(`搜索 “${view.query}”（筛选行已收起，条件仍然生效）`);
  } else if (view.folded && (view.level !== "all" || view.module !== "all" || view.errorsOnly)) {
    long.push("筛选行已收起（过滤条件仍然生效）");
  }
  if (view.error) { short.push("搜索失效"); long.push("搜索未生效（正则无效或查询过长）"); }
  if (source.pending) { short.push(`待${source.pending}`); long.push(`待显示 ${source.pending} 行`); }
  if (source.dropped) { short.push(`丢${source.dropped}`); long.push(`已丢最旧 ${source.dropped} 行（完整内容见下载）`); }
  // 行号基准不可信（）：这件事**不能只在点“定位”时才说** —— 左边那列数字
  // 与阶段坐标对不上，看一眼就知道；宁可先说清。
  if (source.baseTrust === "broken") {
    short.push("行号不可信");
    long.push(`${source.baseIssue || "这一窗的实时行有缺口"} ⇒ 这一窗的行号不再指向证据文件里`
      + `的行（阶段定位不在这一窗做；完整内容在证据文件里）`);
  }
  // 区间窗口（L3）：总大小 / 已加载字节 / 省略方向 —— 只说事实，不说"完整"。
  const note = source.window ? windowNote(source.window) : null;
  if (note) {
    short.push(note.whole ? note.short : `区间 ${note.short}`);
    long.push(note.long);
  }
  if (source.window && source.window.loading) { short.push("加载中…"); long.push("正在取这一段字节"); }
  return { short: short.join(" · "), long: long.join(" · ") };
}


function continueLine(store, id, text, ts, { lineNo = null } = {}) {
  const source = store.sources[id];
  if (!source || !source.lines.length) {
    // 半行成了这一窗的第一行（刷新正好落在半行中间）：它自己就把基准说清了。
    return feed(store, id, text, ts, { lineNo, continuation: true });
  }
  const frame = streamLineFrame(source, lineNo, source.lines.length, true);
  if (frame.issue) {
    /* ⚠️ 行号对不上：**照样接在最后一行**，只把“行号不可信”这件事记下来。
     *    以前这里“照实另起一行”—— 于是一次未成形的退格/回显就把后半段变成独立的一行，
     *    接着每一截都判不中、每一截再各起一行，屏幕上就是一字符一行（真机实测）。
     *    续行事件的含义是服务端给的：它是**这一行已经显示过的那截之后的尾巴**，
     *    接在最后一行在语义上永远成立；行号只是标注，它不准就标注不准。 */
    applyStreamFrame(source, frame);
  } else if (frame.base !== null) {
    applyStreamFrame(source, frame);
  }
  const last = source.lines.length - 1;
  source.lines[last] += String(text ?? "");
  const absolute = source.baseIndex + last;
  if (!source.times.has(absolute) && ts) source.times.set(absolute, ts);
  if (source.paused) {
    source.needsRebuild = true;
  } else {
    const scrollTop = source.el ? source.el.scrollTop : 0;
    renderView(store, id);
    if (source.el && !source.followTail) source.el.scrollTop = scrollTop;
  }
  updateLogIndicators(store);
  return 0;
}

    return Object.freeze({
      appendEvents, continueLine, feed, resetSources, statParts,
    });
  }

  global.PWFeatureLineBase = Object.freeze({ createLineBaseFeature });
})(globalThis);
