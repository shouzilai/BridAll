/* 工作台 DOM 层：一份 store 的正文怎么画出来（行节点、追加、裁旧、贴尾、待渲染记账）。
 *
 * ⚠️ **一份 DOM、三份模型**：只有“贴在窗口上的那一份”（`isAttached()`）允许碰 DOM；
 *    别的模式那一份连 DOM 引用都未必拿得到。
 * ⚠️ 每次写 DOM 都走“待渲染队列 + 一帧只跑一次”的路（`renderPending()`），
 *    攒的内容一条都不少，只是把零碎的写入合并成一批。
 *
 * 行正文按**终端语义**画（退格真的删字、`\r` 回行首覆盖），这份语义在
 * `js/model/log-source.js` 的 `visibleLineText()` 里，这里只负责套 DOM。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createStoreDomFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createStoreDomFeature(deps) {
    const { dom, models, hooks } = deps;
    const $ = dom;
    const {
      SOURCE_BY_ID, acceptItem, beijingClock, isWatched, lineTime, markRendered, resetView,
      trimSource, visibleItem, visibleLineText,
    } = models;
    const {
      applyStageFilter, isAttached, renderTerminalNow, terminalOn, updateLogIndicators,
    } = hooks;

/* --------------------------------------------------------- 工作台 DOM 层 */
/* 命中高亮用 mark 包住命中的片段：只改样式，不改文字。
 * ⚠️ `text` 必须是**要显示的那份文字**（已过 `visibleLineText`）：`ranges` 是它的下标。
 *    带控制字符的行换不出对应下标，调用方就不高亮 —— 点位不准的高亮比没有高亮更坑。 */
function highlighted(text, ranges) {
  const fragment = document.createDocumentFragment();
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) fragment.appendChild(document.createTextNode(text.slice(cursor, start)));
    const mark = document.createElement("mark");
    mark.className = "hit";
    mark.textContent = text.slice(start, end);
    fragment.appendChild(mark);
    cursor = end;
  }
  if (cursor < text.length) fragment.appendChild(document.createTextNode(text.slice(cursor)));
  return fragment;
}

/* 一行正文：先算出“这一行画出来是什么样”（终端语义），再决定能不能上高亮。
 * 控制字符被消化掉之后，原来那份下标（`ranges`）就对不上了 ⇒ 这一行不高亮，
 * 但**命中依旧存在**（计数、上/下一条、结果清单都还按它算）。 */
function appendLineBody(node, text, ranges) {
  const shown = visibleLineText(text);
  if (ranges && ranges.length && shown === text) node.appendChild(highlighted(text, ranges));
  else node.textContent = shown;
  return shown;
}

/* 时间列的内容（纯函数，宿主回归直接核对它）：
 * 主机时刻优先（北京时间、毫秒），没有就退回设备自报的 uptime（`+12.345s`），
 * 两样都没有返回空串 —— 那一列就不画（不发明一个时间）。 */
function lineTimeLabel(source, absolute, text) {
  const hostStamp = source.times.get(absolute);
  if (hostStamp) return beijingClock(hostStamp);
  return lineTime(text);
}

function buildLineNode(source, item) {
  const node = document.createElement("div");
  node.className = "log-line";
  // data-src / data-ln 用的是**证据里的行号**（baseIndex + 数组下标）：
  // 行号列、命中定位、裁剪都靠它，过滤不会改变它，裁剪也不会让它跳回去。
  const absolute = source.baseIndex + item.index;
  node.dataset.src = String(absolute);
  node.dataset.ln = `${absolute + 1} `;
  /* 派生视图（工具输出）的行**身份**是它来自的那条 io 事件（）：阶段卡上的
   * `{ source: "tool", event_seq: N }` 就靠这一格找到行。没有对应事件的行（标题行、
   * 只在现场存在的主机说明）不带这一格 —— 不拿别的事件号顶上。 */
  const eventSeq = source.seqs ? source.seqs[item.index] : null;
  if (eventSeq !== null && eventSeq !== undefined) node.dataset.seq = String(eventSeq);
  else delete node.dataset.seq;
  // 时间列：主机时刻优先 —— 那是"这行什么时候到的"，和电脑上的表、和证据文件里的
  // ts / host_time 是同一个时刻；没有主机时刻的行退回设备 uptime，两种样子一眼能分开。
  const time = lineTimeLabel(source, absolute, item.text);
  if (time) node.dataset.time = `${time} `;
  if (item.repeats > 1) node.dataset.repeat = String(item.repeats);
  if (item.ranges.length) appendLineBody(node, item.text, item.ranges);
  // ⚠️ 行正文按**终端语义**画（退格真的删字、回车回到行首）：设备回显的 `\x08 \x08`
  //    照字节摆出来就是“奇怪字符”，而用户要的是“敲 trial 按一次退格就显 tria”。
  //    模型与证据一个字都没改，字节仍然在 raw.bin 里。
  else appendLineBody(node, item.text, null);
  return node;
}

/* 视图状态的记账：**两种渲染路径共用**（有 DOM 的与只推模型的宿主回归），
 * 所以“可见计数”“折叠组”“命中清单”不可能在两条路径里算出两个结果。 */

/* 只推模型、不建 DOM：宿主回归用它驱动与浏览器完全相同的判定。 */

// 尾块保持挂载以接收续行。只在换行且一条源行对应一个节点时回收整块。
const BLOCK_ROWS = 96;
let rawWindow = null;

function createRawWindow(source) {
  const host = source.el;
  const gaps = new Map();
  let selecting = false;

  // 占位只保存绝对行号和高度。裁剪会移动 baseIndex，恢复时必须重新换算下标。
  function restore(block) {
    const gap = gaps.get(block);
    if (!gap) return;
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < gap.heights.length; i += 1) {
      const index = gap.start + i - source.baseIndex;
      const item = visibleItem(source, index, null);
      fragment.appendChild(buildLineNode(source, item));
    }
    block.appendChild(fragment);
    block.style.height = "";
    gaps.delete(block);
  }

  function park(block) {
    if (!block.firstElementChild || block === host.lastElementChild || !block.offsetHeight) return;
    // 定位标记随行保留，下一次定位会先清掉旧标记并重新观察。
    if (block.querySelector('[data-hit="1"], .byte-detail')) return;
    const start = Number(block.firstElementChild.dataset.src);
    const heights = Array.from(block.children, row => row.offsetHeight);
    gaps.set(block, { start, heights });
    block.style.height = block.offsetHeight + "px";
    block.replaceChildren();
  }

  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (target.parentElement !== host) continue;
      if (isIntersecting || selecting) restore(target);
      else park(target);
    }
  }, { root: host, rootMargin: "1000px 0px" });

  function showAll() {
    for (const block of gaps.keys()) restore(block);
  }

  function observeBlocks() {
    observer.disconnect();
    for (const block of host.children) {
      if (block !== host.lastElementChild) observer.observe(block);
    }
  }

  // 原生拖选和“全选本窗口”都需要跨块的真实文本。保留现有选区端点所在的节点。
  function selectionChanged() {
    const selection = document.getSelection();
    const active = Boolean(selection && !selection.isCollapsed && selection.containsNode(host, true));
    if (active === selecting) return;
    selecting = active;
    if (active) showAll();
    else observeBlocks();
  }
  document.addEventListener("selectionchange", selectionChanged);
  selectionChanged(); // 第一块写满之前，用户可能已经开始拖选。

  function trimGap(block) {
    const gap = gaps.get(block);
    if (!gap) return null;
    const count = Math.min(source.baseIndex - gap.start, gap.heights.length);
    if (count <= 0) return 0;
    gap.start += count;
    gap.heights.splice(0, count);
    if (gap.heights.length) {
      block.style.height = gap.heights.reduce((sum, h) => sum + h, 0) + "px";
    } else {
      observer.unobserve(block);
      gaps.delete(block);
      block.remove();
    }
    return count;
  }
  return {
    observer, trimGap, showAll,
    prepareRows(el) {
      if (el !== host) return;
      showAll();
      observeBlocks();
    },
    dispose() {
      document.removeEventListener("selectionchange", selectionChanged);
      observer.disconnect();
      gaps.clear();
    },
  };
}

function disposeRawWindow() {
  rawWindow?.dispose();
  rawWindow = null;
}

function plainView(view) {
  return !view.query && !view.dedupe && !view.exclude && !view.errorsOnly
    && view.level === "all" && view.module === "all";
}

/* 只追加：既有节点（连同其中的选区）一个都不碰。
 * 过滤与折叠也走这条路 —— 被过滤掉的行根本不生成节点。 */
function renderPending(store, id) {
  const source = store.sources[id];
  const host = source ? source.el : null;
  if (!host || source.rendered >= source.lines.length) return 0;
  const view = source.view;
  const fragment = document.createDocumentFragment();
  const grouped = id === "raw" && deps.groupRaw?.(store) && view.wrap && plainView(view)
    && typeof IntersectionObserver === "function";
  let block = grouped ? host.lastElementChild : null;
  let appended = 0;
  for (let index = source.rendered; index < source.lines.length; index += 1) {
    const item = visibleItem(source, index, view.tail);
    if (!item) continue;
    if (item.merged) {
      acceptItem(view, item);
      if (view.tail.node) view.tail.node.dataset.repeat = String(view.tail.repeats);
      continue;
    }
    item.node = buildLineNode(source, item);
    if (grouped && (!block || !block.classList.contains("log-block") || block.childElementCount >= BLOCK_ROWS)) {
      if (block) {
        if (!rawWindow) rawWindow = createRawWindow(source);
        rawWindow.observer.observe(block);
      }
      block = document.createElement("div");
      block.className = "log-block";
      fragment.appendChild(block);
    }
    (block || fragment).appendChild(item.node);
    if (acceptItem(view, item, source.baseIndex + index)) appended += 1;
  }
  host.appendChild(fragment);
  markRendered(store, id, source.lines.length);
  return appended;
}

/* 视图回到“什么都没画”的状态（重建或整体装载的第一步）。 */

/* 裁剪后把视图状态也对齐：丢掉的命中不能再被“上一个/下一个”找到。
 * 可见计数按**真正删掉的节点数**减少 —— 被过滤掉的行本来就没节点，不能一条抵一个。 */
function pruneViewState(source, removedNodes = 0) {
  const view = source.view;
  view.visible = Math.max(0, view.visible - removedNodes);
  if (view.hits.length) view.hits = view.hits.filter((hit) => hit.index >= source.baseIndex);
  // 折叠组的代表行可能已经被删掉：那就当这一组结束了，下一次追加另起一行。
  const tailNode = view.tail && view.tail.node;
  if (tailNode && tailNode.isConnected === false) view.tail = null;
}

/* 整体重建派生视图（条件变了才走这条路）。它就是增量路径从 0 跑一遍，
 * 所以两条路径用的是同一条规则。重建会清掉选区 —— 调用方负责说出来。 */
function renderView(store, id) {
  // 不在眼前的那一份**只改模型、不碰 DOM**（切回去时才画）。
  if (!isAttached(store)) return 0;
  const source = store.sources[id];
  if (!source) return 0;
  // 【卡片窗】的正文不是行，行机制整个跳过它（内容由 `renderStepCards()` 自己画）：
  // 否则随便一次行重建都会把这一窗清成一片空白 —— 而“空白”看起来就像“测试没跑”。
  if (SOURCE_BY_ID[id] && SOURCE_BY_ID[id].cards) return 0;
  if (id === "raw") disposeRawWindow();
  if (source.el) source.el.textContent = "";
  resetView(store, id);
  const appended = renderPending(store, id);
  if (source.el && source.followTail) source.el.scrollTop = source.el.scrollHeight;
  // 条件（排除/只看错误/级别/模块/折叠重复/搜索/行号/时间戳）变了就一起重画终端：
  // 两套画法共用同一份视图状态，不能一边变了另一边停在旧画面上。
  if (id === "raw" && terminalOn()) renderTerminalNow();
  return appended;
}

// 续写可能包含退格或回车，按整行重算显示文本。普通视图无需触碰其他行的选区。
function renderContinuation(store, id) {
  if (!isAttached(store)) return;
  const source = store.sources[id];
  const { el, view } = source;
  if (!el) return;
  const index = source.lines.length - 1;
  const absolute = source.baseIndex + index;
  const node = view.tail?.node;
  if (plainView(view) && node?.dataset.src === String(absolute) && el.contains(node)) {
    view.tail.text = source.lines[index];
    appendLineBody(node, view.tail.text, null);
    const time = lineTimeLabel(source, absolute, view.tail.text);
    if (time) node.dataset.time = time + " ";
    else delete node.dataset.time;
    if (source.followTail) el.scrollTop = el.scrollHeight;
    if (id === "raw" && terminalOn()) renderTerminalNow();
    return;
  }
  // 过滤、命中和折叠结果可能改变，沿用整窗重算。
  const top = el.scrollTop;
  renderView(store, id);
  if (!source.followTail) el.scrollTop = top;
}

/* 整体装载（历史 run、切换 run、清空）时才允许清空重建。 */
function rebuildSource(store, id) {
  const source = store.sources[id];
  if (!source) return;
  trimSource(store, id);   // 历史 run 也守同一个行数上限，并如实记账
  // 换了一个 run，就不该把上一个 run 的模块名继续当过滤条件（那会把窗口清空，
  // 而“空窗口”看起来和“日志丢了”一样）；搜索词与文本排除也一并清掉。
  source.view.query = "";
  source.view.module = "all";
  source.view.error = "";
  source.view.cache = { key: "", re: null, error: "" };
  // 排除条件同样不跟着新来源走：一个针对上一次会话写的条件，用在另一份内容上
  // 很可能一下把窗口清空 —— 而“什么都不剩”与“本来就没内容”长得一模一样。
  source.view.exclude = "";
  source.view.excludeRegex = false;
  source.view.excludeOff = false;
  source.view.excludeStat = null;
  source.view.expanded.clear();
  /* 【卡片窗】没有行可重建，但“换来源就把条件清掉”这条规矩对它同样成立 ——
   * 而且清掉之后必须**立刻重新过滤一次**：卡片是被上一次筛选逐张打上 `hidden` 的，
   * 条件清了却不重滤，画面就停在“整窗空白”，而筛选框里已经空了
   *（用户没有任何条件可以清、也没有任何东西可以点 —— 真浏览器上就是这么撞出来的）。 */
  if (SOURCE_BY_ID[id] && SOURCE_BY_ID[id].cards) {
    source.view.hitCursor = 0;
    if (isAttached(store)) applyStageFilter(store);
    return;
  }
  renderView(store, id);
}

/* 裁剪后删掉容器里对应“已丢弃的源行号”的节点。
 * 按 data-src 删而不是数前 N 个：过滤/折叠之后，源行与节点的对应本来就不是 1:1。 */
function dropOldestNodes(source) {
  const host = source.el;
  if (!host) return 0;
  let removed = 0;
  while (host.firstChild) {
    const first = host.firstChild;
    const trimmed = rawWindow?.trimGap(first);
    if (trimmed != null) {
      if (!trimmed) break;
      removed += trimmed;
      continue;
    }
    const parent = first.classList?.contains("log-block") ? first : host;
    const index = Number(parent.firstChild.dataset.src);
    if (!Number.isFinite(index) || index >= source.baseIndex) break;
    parent.removeChild(parent.firstChild);
    if (parent !== host && !parent.firstChild) {
      rawWindow?.observer.unobserve(parent);
      parent.remove();
    }
    removed += 1;
  }
  return removed;
}

/* 空态说明（**不是行节点**）：一窗什么都没有时，写一句“为什么空”。
 * 造 DOM 的代码统一留在这一层 —— 组合根与每设备容器都不自己 `createElement`，
 * 否则“第二份工作区复用同一套行渲染”这条边界就守不住了。 */
function showEmptyHint(host, text) {
  if (!host) return null;
  const old = host.querySelector(":scope > .pane-empty");
  if (old) old.remove();
  const node = document.createElement("div");
  node.className = "pane-empty";
  node.textContent = String(text || "");
  host.appendChild(node);
  return node;
}

function settle(store, id, added) {
  const source = store.sources[id];
  // 正在收数据的那一份可能**不在眼前**（比如在看离线包时实时还在跑）：
  // 那就只进模型 —— 这就是“一边把实时观察存下来、一边分析离线包”。
  const visible = isAttached(store);
  // 暂停时这个窗口的视图不动，模型照收 —— 这正是“后台继续采集”。
  if (!source.paused && visible) renderPending(store, id);
  const dropped = trimSource(store, id);
  if (dropped && visible) {
    // 视图里已经没有的行，不能还留在“可见计数”和命中清单里。
    pruneViewState(source, dropOldestNodes(source));
  }
  // 只有“正看着自己尾巴”的窗口才跟着滚；翻上去读的窗口不该被抽走那一页。
  if (added && visible && isWatched(store, id) && source.el) {
    source.el.scrollTop = source.el.scrollHeight;
  }
  if (visible) updateLogIndicators(store);
  return added;
}

/* `ts` = 这条事件在**主机侧发生的那一刻**（服务端 `EventBus.publish` 给每条事件盖的章，
 * 毫秒精度的 UTC）。四窗的每行时间列就用它 —— 于是页面上的时间和证据文件
 * （run 的 `events.jsonl`、会话的 `io_events.jsonl`）里能查到的时刻是同一个。 */

    return Object.freeze({
      appendLineBody, buildLineNode, dropOldestNodes, highlighted, lineTimeLabel, pruneViewState,
      rebuildSource, renderContinuation, renderPending, renderView, settle, showEmptyHint, disposeRawWindow,
      prepareSelection: id => { if (id === "raw") rawWindow?.showAll(); },
      prepareRows: el => rawWindow?.prepareRows(el),
    });
  }

  global.PWFeatureStoreDom = Object.freeze({ createStoreDomFeature });
})(globalThis);
