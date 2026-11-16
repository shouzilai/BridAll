/* 全文件搜索（运行时）：起任务、按 task_id 轮询、把一条命中点成“跳到那个字节附近的窗口”。
 *
 * ⚠️ 与每一窗自己的搜索框**不是同一件事**：那一栏只搜索**已经加载到页面上的**内容
 *（窗口模式下就是那一段字节），这一栏搜索**整个文件**。两者谁也不冒充谁。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createFullSearchFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createFullSearchFeature(deps) {
    const { dom, state, api, models, hooks } = deps;
    const $ = dom;
    const app = state;
    const { getJson, postJson } = api;
    const {
      SEARCH_JUMP_PAD_BYTES, byteText, findLineIndex, largestSearchEvidenceIn, searchDoneText,
      searchEvidenceChoicesIn, searchHitLabel, searchJumpRange, searchPaneIn, searchRunningText,
      setSourceLines,
    } = models;
    const {
      alignReadingPosition, clearReadingHeight, loadWindowRange, refreshView, scrollLineIntoView,
      syncPaneViewportBudget,
    } = hooks;

/* ------------------------------------------------- 全文件搜索（L4：运行时） */
/* 服务端分块扫（有进度、能取消、有结果上限），这里只做三件事：
 * 起任务、按 task_id 轮询、把一条命中点成"跳到那个字节附近的窗口"。
 *
 * ⚠️ 与每一窗自己的搜索框**不是同一件事**：那一栏只搜索**已经加载到页面上的**
 * 内容（窗口模式下就是那一段字节），这一栏搜索**整个文件**。两者谁也不冒充谁 ——
 * 窗口模式的搜索框会自己写明"只搜索已加载区间"。 */

const SEARCH_POLL_MS = 400;

function searchEvidenceMap() {
  return app.mode === "offline"
    ? rangeWindow.SESSION_EVIDENCE_FOR_PANE
    : rangeWindow.RUN_EVIDENCE_FOR_PANE;
}

/* 三个**薄包装**：只把“现在在看 run 还是会话”这件事补成参数，判定逻辑一行都不留在这里
 * （留第二份就是两处会漂的实现 —— 实现在 `static/js/model/search.js`）。 */
function searchPaneFor(evidence) {
  return searchPaneIn(evidence, searchEvidenceMap());
}

function searchEvidenceChoices(rows) {
  return searchEvidenceChoicesIn(rows, Object.values(searchEvidenceMap()));
}

function largestSearchEvidence(rows) {
  return largestSearchEvidenceIn(rows, Object.values(searchEvidenceMap()));
}


/* 这次全文搜索针对哪一份实体：run 还是会话 —— 由"现在在看什么"决定。 */
function searchEntity() {
  if (app.viewing) return { run_id: app.viewing };
  const review = app.review;
  if (review && review.session_id) return { session_id: review.session_id };
  return null;
}

/* 结果里的证据名 → 下拉框里能选的那些（详情给过的产物，含只装了尾部一段的）。
 *
 * ⚠️ 入参就是证据元数据本身（纯函数）：宿主回归直接喂它，不靠真页面。
 * 会话详情以前**不带** `artifacts_meta`（只有 run 详情带），于是回看一个会话时
 * 那些可搜的证据一个都列不出来 —— 真浏览器上就是这样露的馅，已从服务端修掉。
 */
/* 默认搜哪一份：**最大**的那份（会话里通常就是 raw.bin）。
 * ⚠️ 这只是兑底；真正的“默认值”在下面 `preferredSearchEvidence()`（它优先选正在滚动的那一份）。
 */
function cancelSearchPoll() {
  if (app.fullSearchTimer) {
    clearTimeout(app.fullSearchTimer);
    app.fullSearchTimer = null;
  }
}

function renderFullSearchStatus(text, state) {
  const row = $("fullSearchStatus");
  if (!row) return;
  row.textContent = text;
  if (state) row.dataset.state = state;
  else delete row.dataset.state;
}

async function startFullSearch() {
  const entity = searchEntity();
  const evidence = $("fullSearchEvidence") ? $("fullSearchEvidence").value : "";
  const query = $("fullSearchQuery") ? $("fullSearchQuery").value.trim() : "";
  if (!entity) {
    renderFullSearchStatus("先打开一个 run 或一次会话，才能全文搜索", "warn");
    return;
  }
  if (!evidence) {
    renderFullSearchStatus("没有可搜的证据（这一份详情里没有列出产物）", "warn");
    return;
  }
  if (!query) {
    renderFullSearchStatus("关键词是空的：空查询会被服务端按 400 拒掉", "warn");
    return;
  }
  cancelSearchPoll();
  const started = await postJson("/api/search", {
    ...entity,
    evidence,
    mode: $("fullSearchMode") ? $("fullSearchMode").value : "text",
    query,
  }).catch((error) => {
    renderFullSearchStatus(`没起得来：${error.message}`, "fail");
    return null;
  });
  if (!started || !started.task) return;
  const mode = $("fullSearchMode") ? $("fullSearchMode").value : "text";
  app.fullSearch = { taskId: started.task.task_id, evidence, query, mode };
  if ($("fullSearchCancel")) $("fullSearchCancel").hidden = false;
  renderFullSearchStatus(searchRunningText(started), "running");
  renderFullSearchResults([]);
  pollFullSearch();
}

/* 全文搜索的接线：按钮、下拉框、回车提交。都是显式动作，没有一个是隐式的。 */
function wireFullSearch() {
  const startBtn = $("fullSearchStart");
  const cancelBtn = $("fullSearchCancel");
  const query = $("fullSearchQuery");
  const evidence = $("fullSearchEvidence");
  if (startBtn) startBtn.addEventListener("click", () => void startFullSearch());
  if (cancelBtn) cancelBtn.addEventListener("click", () => void cancelFullSearch());
  // 换一份证据不重置下拉框里的选项（产物清单由“打开了什么”决定），所以没有 change 监听。
  if (query) {
    query.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        void startFullSearch();
      }
    });
  }
}

/* 下拉框默认选哪一个：优先选**正在走窗口的那一份**（用户多半就是想搜它），
 * 否则选字节数最大的那一份。默认值也要说得出道理 —— 不能随手选列表里的第一个
 * （那份常常是几十字节的 manifest，搜完说"全文无命中"，看起来像搜了正文）。 */
function preferredSearchEvidence(rows) {
  for (const name of Object.values(searchEvidenceMap())) {
    const paneId = searchPaneFor(name);
    const source = paneId ? app.log.sources[paneId] : null;
    if (source && source.window) return name;
  }
  return largestSearchEvidence(rows);
}

/* 打开了哪一份证据就列哪一些：下拉框跟着详情走，不自己编一个清单。 */
function renderFullSearchChoices() {
  const select = $("fullSearchEvidence");
  if (!select) return;
  const keep = select.value;
  select.textContent = "";
  const rows = searchEvidenceChoices(app.artifactsMeta);
  for (const row of rows) {
    const option = document.createElement("option");
    option.value = row.name;
    option.textContent = `${row.name}（${byteText(Number(row.bytes) || 0)}）`;
    select.appendChild(option);
  }
  if (keep && rows.some((row) => row.name === keep)) {
    select.value = keep;
    return;
  }
  const preferred = preferredSearchEvidence(app.artifactsMeta);
  if (preferred && rows.some((row) => row.name === preferred)) select.value = preferred;
}

function renderFullSearchResults(hits) {
  const host = $("fullSearchResults");
  if (!host) return;
  host.textContent = "";
  clearReadingHeight(); // 结果列表变更时，上一轮“阅读位”的高度不该继续压住四窗预算。
  if (!hits.length) {
    host.hidden = true;
    syncPaneViewportBudget();   // 结果列表收起 ⇒ 四窗能把那几行要回来
    return;
  }
  host.hidden = false;
  hits.forEach((hit, index) => {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "ws-fs-hit";
    row.dataset.offset = String(hit.offset);
    row.textContent = searchHitLabel(hit, index + 1);
    row.title = "跳到这一条所在的位置";
    row.addEventListener("click", () => void gotoSearchHit(hit, row));
    host.appendChild(row);
  });
  // 结果列表一出来就占掉一块屏幕：立刻重算四窗的正文上限（不等 ResizeObserver 那一拍），
  // 这样“搜索栏 + 五条结果 + 四窗”立刻就是一屏装得下的状态。
  syncPaneViewportBudget();
}

/* 点过的那一条留个记号：不然"我点的是哪一条、跳到哪儿了"只能靠记（ 的观感问题）。
 * 结果列表每次重绘都是新建的按钮，所以重跑搜索时记号自然就没了。 */
function markChosenHit(row) {
  const host = $("fullSearchResults");
  if (!host) return;
  for (const other of host.querySelectorAll(".ws-fs-hit[data-current='1']")) {
    delete other.dataset.current;
  }
  if (row && row.isConnected) row.dataset.current = "1";
}

async function pollFullSearch() {
  const current = app.fullSearch;
  if (!current || !current.taskId) return;
  const payload = await getJson(
    `/api/search/${encodeURIComponent(current.taskId)}`
  ).catch(() => null);
  if (!payload) {
    // ⚠️ 一次读不到 ≠ 搜索结束了。以前这里直接 return，轮询就**静默断掉**，
    // 页面永久停在"扫描中"—— 看起来像服务端卡住了。现在重试几次再说。
    app.fullSearchMisses = (app.fullSearchMisses || 0) + 1;
    if (app.fullSearchMisses <= 5) {
      renderFullSearchStatus(
        `读进度失败，正在重试（第 ${app.fullSearchMisses} 次）`, "warn"
      );
      app.fullSearchTimer = setTimeout(pollFullSearch, SEARCH_POLL_MS * 3);
      return;
    }
    renderFullSearchStatus(
      "读进度连续失败：任务可能还在服务端跑；重新点「开始」会新起一个", "fail"
    );
    return;
  }
  app.fullSearchMisses = 0;
  if (!payload.finished) {
    renderFullSearchStatus(searchRunningText(payload), "running");
    app.fullSearchTimer = setTimeout(pollFullSearch, SEARCH_POLL_MS);
    return;
  }
  app.fullSearchTimer = null;
  if ($("fullSearchCancel")) $("fullSearchCancel").hidden = true;
  renderFullSearchResults(payload.hits || []);
  renderFullSearchStatus(searchDoneText(payload), payload.state === "done" ? "" : "warn");
}

async function cancelFullSearch() {
  const current = app.fullSearch;
  if (!current || !current.taskId) return;
  await postJson(`/api/search/${encodeURIComponent(current.taskId)}/cancel`, {}).catch(
    () => null
  );
  renderFullSearchStatus("已请求取消", "warn");
}

/* 把整份搜索用的那个词**搬进这一窗自己的搜索框**：那一窗里所有命中的内容就都用既有的
 * `<mark>` 高亮起来了（用户要的正是“对应窗口所属的搜索内容也同时高亮”）。
 *
 * ⚠️ 只搬**文本模式**的查询：字节/十六进制那两种写法（`\n`、`6e 64`）不是这一窗的口径，
 *    搬过去只会得到一堆假命中。
 */
function focusPaneOnQuery(paneId, text, mode) {
  const source = app.log.sources[paneId];
  if (!source || String(mode || "text") !== "text") return false;
  const needle = String(text || "");
  if (!needle) return false;
  if (source.searchInput) source.searchInput.value = needle;
  source.view.query = needle;
  refreshView(app.log, paneId);
  return true;
}

/* 点一条命中：把**那个字节附近**的一段按 Range 取回来装进对应的窗口。 */
async function gotoSearchHit(hit, row) {
  const current = app.fullSearch || {};
  const evidence = current.evidence || "";
  const paneId = searchPaneFor(evidence);
  const source = paneId ? app.log.sources[paneId] : null;
  markChosenHit(row);
  if (!source) {
    renderFullSearchStatus(
      `${evidence} 没有对应的窗口`, "warn"
    );
    return;
  }
  const win = source.window;
  if (!win) {
    // 这一路是小文件（整份都在页面上）：不重新请求，直接在有内容的行里找那一段。
    const index = findLineIndex(source.lines, hit.text);
    focusPaneOnQuery(paneId, current.query, current.mode);
    if (index >= 0) scrollLineIntoView(paneId, index);
    alignReadingPosition();
    // ⚠️ 跳成功了就**不写状态行**（用户要求：不要再挂一段“已取回字节…本窗口第 N 行…”的说明）。
    //    定位不到才说一句短的 —— 静默会让人以为“点了没反应”。
    if (index < 0) {
      renderFullSearchStatus(
        `这一条没能在窗口里定位到行`, "warn"
      );
    }
    return;
  }
  const range = searchJumpRange(hit, win.totalBytes, SEARCH_JUMP_PAD_BYTES);
  if (!range) return;
  setSourceLines(app.log, paneId, []);
  // ⚠️ `replace: true`：这一跳把模型换成了命中附近的那一段，已装载区间也跟着重置 ——
  // 不然状态行会把之前那一大段（已经不在页面上了）继续算作“已装载”。
  const loaded = await loadWindowRange(paneId, range, { replace: true });
  if (!loaded) return;
  const source2 = app.log.sources[paneId];
  // 先把这个词搬进这一窗（于是内容高亮），再找行、居中、摆页面。
  focusPaneOnQuery(paneId, current.query, current.mode);
  const index = findLineIndex(source2.lines, hit.text);
  if (index >= 0) scrollLineIntoView(paneId, index);
  // 页面也摆到能读的位置：目标那一行的居中靠上面那一步，这里管的是“整块东西在屏幕上在哪儿”。
  alignReadingPosition();
  if (index < 0) {
    renderFullSearchStatus(
      `这一条没能在窗口里定位到行`, "warn"
    );
  }
}


    return Object.freeze({
      cancelFullSearch, cancelSearchPoll, focusPaneOnQuery, gotoSearchHit, markChosenHit,
      pollFullSearch, preferredSearchEvidence, renderFullSearchChoices, renderFullSearchResults,
      largestSearchEvidence, renderFullSearchStatus, searchEntity, searchEvidenceChoices,
      searchEvidenceMap, searchPaneFor, startFullSearch, wireFullSearch,
    });
  }

  global.PWFeatureFullSearch = Object.freeze({ createFullSearchFeature });
})(globalThis);
