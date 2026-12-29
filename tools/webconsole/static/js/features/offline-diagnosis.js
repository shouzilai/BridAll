/* 离线诊断：会话回看与诊断包。
 *
 * 这一块**只读目录、不碰串口**：把已经落盘的会话装进四个窗口，并把整次会话打成一个诊断包。
 * 唯一联网的两个动作（上传 zip、按任务号查阶段）也都是它自己的事。
 *
 * 本域状态写口只在这里：`app.sessions` / `app.sessionsState` / `app.review` /
 * `app.importTask` 这一组（`applySessionDetail()` 会顺手切到离线那一屏、清掉 run 的历史视图 ——
 * 这两项属于「模式切换 / 四窗来源」，等模式域迁移时一并收口）。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createOfflineDiagnosisFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createOfflineDiagnosisFeature(deps) {
    const { dom, state, api, models, hooks } = deps;
    const $ = dom;
    const app = state;
    const { getJson, postJson, postBlob, rangeGet } = api;
    const { mountReview, unmountReview } = hooks;
    const { beijingStamp, MAX_LINES, lineBaseIndex, windowContract, tailByteRange, jointLines } = models;
    let reviewGeneration = 0;
    let jointRequest = 0;
    let sessionsRequest = 0;
    const routes = new Map();
    const {
      IMPORT_POLL_MAX, IMPORT_POLL_MS, bundleLabel, bundleScopeNote, byteText, importFailureText,
      jointTimeAxis, jointTimeSay,
      importProgressModel, importResultText, offlineSelectedId, omittedWindows, sessionOptionLabel,
      sessionReviewLine, sessionReviewText, sessionRowLine, sessionRowText, toLines,
    } = models;
    /* 四个窗口各自「装的是哪个产物」这份清单住在区间窗口那一段（**后面**才声明的 const）
     * ⇒ 组合根把它包成取值函数递进来，这里现取现用。 */
    const sessionEvidenceForPane = models.sessionEvidenceForPane;
    const {
      applyHistoricalSources, eventLine, parseEventLog, renderDecodeWhy, renderFullSearchChoices,
      renderHistory, restoreSessionStages, setMode, showMessage, updateLogIndicators,
    } = hooks;

/* ------------------------------------------------- 离线诊断：会话回看与诊断包（切片 6） */
/* 需求 §1：离线诊断**不打开串口、不编译、不烧录** —— 它只把已经落盘的会话装进四个窗口，
 * 并把整次会话打成一个诊断包。
 *
 * 两个“会话”概念必须分清（它们以前混在一起）：
 *   - 实时观察快照里的 `session` / `last`：**这次连接的**会话（可能还在写）；
 *   - `app.sessions`：本机所有的会话（清单，只读目录，新的在前）。
 *
 * 四个窗口的内容永远只有一个来源：正在看的 run、正在回看的会话、正在观察的会话。
 * 所以装载任何一边都会把另两边清掉（`app.viewing` / `app.review`）。
 */

// 派生产物（字典精确命中才存在）：缺它们不等于“会话不完整”。

/* 会话的计数口径（**纯函数**）：manifest 里的 `totals` 是**会话结束时**才写的，
 * 所以“正在写”的那一次它是空的 —— 那时候退回到文件大小（现成的、不用读内容）。
 * 两种来源必须说得出区别：它们不是同一个数，也不该被说成一个数。 */

/* 清单里的一行（纯函数：宿主回归直接驱动文案）。
 * ⚠️ 导入来的会话必须一眼就看出来：“别人给的包”与“自己在现场采的”不能长得一样。 */

/* 导入会话的核对结果（纯函数）：**核对过**与**没得核对**是两件事。 */

/* 还没装载时面板上的长说明。**缺什么就说缺什么**：不写"加载中"。 */

/* 屏幕上那一行（短）：只回答“**哪个会话 / 多少 / 有没有解码 / 结束得干不干净**”。
 * ⚠️ 完整那一行（`sessionRowText()`：含导入来源与逐条解释）挂在悬停上 ——
 * 这就是用户口径 2026-10-11 要的那种分法：**屏幕给决定，悬停给来龙去脉**。 */

/* 已经装载时屏幕上那一行（短）：同上，只留“哪个会话 / 多少 / 有没有解码 / 身份 / 结束”。 */


/* 会话内容的装载（四窗内容 = 那一次会话的证据，与 run 的历史装载同一条路径）。
 * ⚠️ 会话的「工具输出」是**派生视图**：内容是 `io_events.jsonl` 重画出来的（RX 索引不画），
 *    行号与文件行号不同源 ⇒ 连它每一行的事件号一起装（`tool_seqs`），阶段卡上的
 *    `{ source: "tool", event_seq: N }` 才能落到那一行（）。 */
function buildSessionSources(detail) {
  return {
    tool: toLines(detail && detail.tool),
    tool_seqs: Array.isArray(detail && detail.tool_seqs) ? detail.tool_seqs : null,
    raw: toLines(detail && detail.raw),
    decoded: toLines(detail && detail.decoded),
    events: parseEventLog(detail && detail.app_events).map(eventLine),
  };
}

/* 诊断包的目标（**纯函数**：给定一个会话描述 → 下载目标；没有会话就返回 null）。
 * ⚠️ 没有会话时**不给链接**，而不是给一个点不动的链接。
 * ⚠️ 它是**会话级**的：`bundleScopeNote()` 那句话就是给"人在 run 界面上点它"准备的
 *    （ —— 服务端只有 `.../sessions/<会话号>/bundle` 这一条导出路，
 *    run 的 report.json / tool.log / events.jsonl / steps.jsonl 不在包里）。 */
function bundleHref(session) {
  if (!session || !session.session_id) return null;
  const name = encodeURIComponent(session.session_id);
  const live = Boolean(
    app.observe && app.observe.session && session.session_id === app.observe.session.session_id
  );
  return {
    href: `/api/observe/sessions/${name}/bundle?download=1`,
    sessionId: session.session_id,
    title: `把会话 ${session.session_id} 整个打成一个 zip：原样的 manifest.json / raw.bin / io_events.jsonl`
      + "（有的话还有 decoded.log / app_events.jsonl），再加 README.txt 与 session.json（带每份文件的 sha256）。"
      + (live ? "会话进行中也能下：包里是**生成那一刻**的快照。" : "")
      // ⚠️ 不传 `app.viewing`：这个入口现在只在离线诊断里（那里四个窗口显示的是**会话**，
      //    拿一个上一屏留下的 run 号来写“现在打开的是 run …”只会误导。
      + " " + bundleScopeNote(session, ""),
  };
}

/* 按钮上写清"导的是谁的包"：只写「导出诊断包」时，看的人分不清它指的是不是屏幕上这一份。
 * 文案在  收口时定为 `导出诊断包 · <会话号>`（RUNTIME_MODES §9.4）。 */

/* 一句话说清这个包**是什么范围**，也顺带说清它**不含什么**。 */

/* 诊断包指向（ 收口 / RUNTIME_MODES §9.4）：**只在离线诊断**里，指这一屏正在说的
 * 那个会话（已装载的那一份优先 —— 它与四个窗口显示的内容必然一致；其次才是下拉框选中的）。
 * 实时观察负责采集并自动落盘、自动验证负责 run 证据，两个屏都**不显示**这个入口；
 * 本次也不新增 run 级打包（会话包必含 `io_events.jsonl`，而 run 目录没有这个文件）。 */
function bundleTarget() {
  if (app.mode !== "offline" || app.jointDetail) return null;
  const select = $("sessionPick");
  const id = offlineSelectedId(app.review, select ? select.value : "");
  return id ? bundleHref({ session_id: id }) : null;
}

/* 画那个入口：有目标就写 `导出诊断包 · <会话号>`，没目标就**藏起来**（不给死人链接）。 */
function renderBundleEntry() {
  const link = $("sessionBundle");
  if (!link) return;
  const target = bundleTarget();
  if (!target) {
    link.hidden = true;
    link.removeAttribute("href");
    link.setAttribute("aria-disabled", "true");
    return;
  }
  link.hidden = false;
  link.href = target.href;
  link.textContent = bundleLabel(target);
  link.title = target.title;
  link.removeAttribute("aria-disabled");
}

function renderSessionOptions() {
  const select = $("sessionPick");
  if (!select) return;
  const signature = app.sessions
    .map((row) => `${row.session_id}:${row.complete}:${row.live}:${row.origin}`)
    .join("|");
  if (select.dataset.signature !== signature) {
    select.textContent = "";
    if (!app.sessions.length) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "（本机还没有会话：先做一次实时观察，或导入一个诊断包）";
      select.appendChild(option);
    }
    for (const row of app.sessions) {
      const option = document.createElement("option");
      option.value = row.session_id;
      option.textContent = sessionOptionLabel(row);
      if (row.broken) option.disabled = true;
      select.appendChild(option);
    }
    select.dataset.signature = signature;
  }
  // 默认选“刚结束/正在跑”的那一次（用户最可能要看的就是它）；不自动装载。
  const wanted = app.review?.session_id || "";
  if (wanted && app.sessions.some((row) => row.session_id === wanted)) select.value = wanted;
  if (select.value && select.selectedOptions[0] && select.selectedOptions[0].disabled) select.value = "";
  if ($("sessionLoad")) $("sessionLoad").disabled = !select.value;
  if ($("sessionCount")) {
    const local = app.sessions.filter((row) => row.origin !== "import").length;
    const imported = app.sessions.length - local;
    $("sessionCount").textContent = app.sessions.length
      ? `本机 ${local} 次会话${imported ? ` · 导入 ${imported} 个包` : ""}`
      : "本机还没有会话";
  }
}

/* ---------------------------------------------- 联合观察回看（MULTIOBS-001 / M5）
 * 一次联合观察 = 两路以上同时在看的那一段（`<会话根>/joints.jsonl`，只追加）。
 *
 * 页面**不猜**“这次算不算中断”：那句话由服务端按“本进程还在写哪一路 + 会话有没有封口”
 * 算出来（`interruption_kind`），这里只把四种结论翻成人话，一个字都不自己判断。
 * ⚠️ 一次都没有时整块隐藏 —— 单设备用户不该看见一个空面板。
 */

/* 四种结论的人话（服务端给的 `interruption_kind` 只有这四个值）。 */
const JOINT_KIND_SAY = {
  none: "已收口",
  running: "还在进行",
  crashed_after_seal: "每路都收尾了，联合没写收口（收尾前退出）",
  crashed: "有成员没有收尾（被强杀 / 还在写）",
};

/** 联合清单里那一行怎么念（时段 · 几路 · 收口与否）。**不用** `interrupted` 当结论。 */
function jointOptionLabel(row) {
  const opened = String(row.opened_utc || "");
  const closed = String(row.closed_utc || "");
  const members = Array.isArray(row.members) ? row.members.length : 0;
  const state = closed ? "已结束" : "无结束记录";
  const span = opened && closed ? `${shortStamp(opened)} → ${shortStamp(closed)}` : shortStamp(opened);
  return `${row.origin === "import" ? "导入 · " : ""}${span || String(row.joint_id || "")} · ${members} 路 · ${state}`;
}

/* `2026-11-15T14:30:12Z` 这类时刻只留「11-15 14:30」：清单里一行要读完。 */
function shortStamp(value) {
  return beijingStamp(value).slice(5, 16);
}

/* 联合整包的导入（MULTIOBS-001 / M5）：挑一个 zip ⇒ 交给服务端拆包并回放清单。
 * 只绑一次（这个块每 2 s 会重画）。 */
function wireJointImport() {
  const button = $("jointImport");
  const input = $("jointImportFile");
  if (!button || !input || button.dataset.wired === "1") return;
  button.dataset.wired = "1";
  button.addEventListener("click", () => input.click());
  input.addEventListener("change", async () => {
    const file = input.files && input.files[0];
    input.value = "";
    if (!file) return;
    try {
      const result = await postBlob("/api/observe/joints/import", file);
      app.jointsLoaded = false;
      await refreshJoints(true);
      showMessage(
        result && result.imported === false
          ? "这个包已经导入过（整包跳过，没有重复记账）"
          : `已导入联合整包（${Number((result || {}).members || 0)} 路）`,
        "ok", "offline",
      );
    } catch (error) {
      showMessage(`导入联合整包失败：${(error && error.message) || error}`, "fail", "offline");
    }
  });
}

function renderJoints() {
  const line = $("jointLine");
  if (!line) return;
  wireJointImport();
  const rows = Array.isArray(app.joints) ? app.joints : [];
  if (!rows.length) {
    line.hidden = true;
    return;
  }
  line.hidden = false;
  const select = $("jointPick");
  if (select) {
    const signature = rows.map(jointOptionLabel).join("|") + rows.map(row => row.joint_id).join("|");
    if (select.dataset.signature !== signature) {
      const keep = app.jointDetail?.joint_id;
      select.textContent = "";
      for (const row of rows) {
        const option = document.createElement("option");
        option.value = String(row.joint_id || "");
        option.textContent = jointOptionLabel(row);
        select.appendChild(option);
      }
      if (keep && rows.some((row) => String(row.joint_id || "") === keep)) select.value = keep;
      select.dataset.signature = signature;
    }
    if ($("jointLoad")) $("jointLoad").disabled = !select.value;
  }
  if ($("jointCount")) {
    const interrupted = rows.filter((row) => !row.closed_utc).length;
    $("jointCount").textContent = `共 ${rows.length} 次联合观察${interrupted ? ` · ${interrupted} 次没有收口记录` : ""}`;
  }
}

// 同一个阅读位按钮随当前工作台移动，保留原有快捷提示和点击处理。
function placeReadingButton(head) {
  const button = $("alignWorkspace");
  if (!button) return;
  if (head) {
    if (button.parentElement !== head) head.prepend(button);
  } else if ($("jointDetail")?.contains(button)) {
    $("foldAll").before(button);
  }
}

function renderJointDetail(results) {
  const host = $("jointDetail");
  if (!host) return;
  for (const key of routes.keys()) unmountReview(key);
  routes.clear();
  const detail = app.jointDetail;
  if (!detail) {
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  host.hidden = false;
  const kind = String(detail.interruption_kind || "");
  const say = JOINT_KIND_SAY[kind] || (kind ? kind : "未知");
  const head = document.createElement("div");
  head.className = "joint-head";
  head.textContent = [
    detail.origin === "import" ? "导入" : "",
    String(detail.joint_id || ""),
    shortStamp(detail.opened_utc) + (detail.closed_utc ? ` → ${shortStamp(detail.closed_utc)}` : ""),
    say,
  ].filter(Boolean).join(" · ");
  head.dataset.kind = kind;
  /* 整包导出（需求 §5）：清单 + 逐路证据，一目录一路（不合并字节）。
     ⚠️ 链接只在这里出现：它属于**选中的那次联合观察**，不是全局按钮。 */
  const bundleLink = document.createElement("a");
  bundleLink.className = "joint-bundle";
  bundleLink.href = `/api/observe/joints/${encodeURIComponent(String(detail.joint_id || ""))}/bundle`;
  bundleLink.setAttribute("download", "");
  bundleLink.dataset.jointId = String(detail.joint_id || "");
  bundleLink.textContent = "导出整包";
  bundleLink.title = "把这几次设备的证据一起导出：清单（成员、起止、中断结论）+ 每一路自己的会话目录";
  head.appendChild(document.createTextNode(" · "));
  head.appendChild(bundleLink);
  const list = document.createElement("ul");
  /* 与实时观察**同一套设备容器结构**（需求 §4/§7.4「离线同结构回看」）：
     外面一层 `.device-stages`、每一路一块 `.device-stage`（共享同一份样式）。 */
  list.className = "joint-members device-stages";
  const axis = jointTimeAxis(detail);
  const status = document.createElement("span");
  status.className = "joint-position";
  status.setAttribute("role", "status");
  head.appendChild(status);
  for (const member of detail.members) {
    const item = document.createElement("li");
    item.className = "joint-member device-stage";
    item.dataset.instanceId = String(member.instance_id || "");
    /* 每一路只写这一路的**事实**：谁、哪个口、哪次会话、证据收没收口。
       ⚠️ “还在写”来自本进程（`live`）；“有收口”来自会话 manifest（`session_closed`）。 */
    const state = member.live
      ? "还在写"
      : member.session_closed ? "已收口" : "没有收口记录";
    const header = document.createElement("div");
    header.className = "device-stage-head";
    const label = member.port || member.label || member.device_key || member.instance_id;
    header.textContent = [label, state].join(" · ");
    header.title = [
      member.session_id,
      `实例 ${member.instance_id || ""}`,
      `固件 ${member.firmware_id || ""}`,
      member.end_reason ? `收口原因 ${member.end_reason}` : "",
    ].filter((part) => String(part || "").trim()).join(" · ");
    item.appendChild(header);
    list.appendChild(item);
    /* 单路导出（需求 §5）：联合会话里**每一路**各给一个自己的下载口，
       指向那一路的会话证据（`raw.bin`），归属靠会话号写死在链接里 —— 不合并成一个文件。 */
    if (member.session_id) {
      const link = document.createElement("a");
      link.className = "joint-member-download";
      link.href = `/api/observe/sessions/${encodeURIComponent(String(member.session_id))}`
        + "/evidence/raw.bin?download=1";
      link.setAttribute("download", "");
      link.dataset.sessionId = String(member.session_id);
      link.textContent = "原始文件";
      header.append(" · ", link);
      const single = document.createElement("button");
      single.textContent = "单路查看";
      single.addEventListener("click", () => loadSession(member.session_id));
      header.appendChild(single);
    }
    const time = document.createElement("span");
    time.className = "joint-time";
    const row = axis.rows.find(row => row.instance_id === String(member.instance_id || ""));
    time.textContent = row ? jointTimeSay(row) : "时间未知";
    header.appendChild(time);
  }
  placeReadingButton(head);
  host.replaceChildren(head, list);
  // 子窗通过有作用域的 id 绑定，必须先挂进文档再创建。
  results.forEach((result, index) => renderMember(list.children[index], result, index));
}

/** 读一次联合清单（`force` = 不论读过没有都再读一次）。失败就把服务端那句话说出来。 */
async function refreshJoints(force) {
  if (!force && app.jointsLoaded) return;
  const request = ++jointRequest;
  try {
    const payload = await getJson("/api/observe/joints");
    if (request !== jointRequest) return;
    app.joints = Array.isArray(payload.joints) ? payload.joints.slice().reverse() : [];
    app.jointsLoaded = true;
  } catch (error) {
    if (request !== jointRequest) return;
    app.joints = Array.isArray(app.joints) ? app.joints : [];
    app.jointsLoaded = true;  // 不因为读失败就每 2 s 重试打服务端
    showMessage(`读联合观察清单失败：${(error && error.message) || error}`, "warn", "offline");
  }
  renderJoints();
  if (app.mode === "offline") renderHistory();
}

// 联合窗口只读证据尾段，单路查看仍可向前加载及搜索整份文件。
async function readTail(detail, name) {
  const meta = detail.artifacts_meta.find(file => file.name === name);
  if (!meta) return null;
  const { tailBytes, contract } = windowContract(detail);
  const timeline = name === "io_events.jsonl";
  const width = timeline ? contract?.max_tail_window_bytes || tailBytes : tailBytes;
  const range = tailByteRange(meta.bytes, width);
  if (!range) return { bytes: new Uint8Array(), offset: 0, base: 0 };
  const headers = { Range: `bytes=${range[0]}-${range[1]}` };
  if (!timeline) headers["X-Line-Base"] = "1";
  const response = await rangeGet(meta.url, headers);
  if (!response.ok) throw new Error(`${name} HTTP ${response.status}`);
  let bytes = new Uint8Array(response.buffer);
  let offset = range[0];
  let base = lineBaseIndex(response.header("X-Line-Base"));
  if (offset) {
    if (!timeline && base === null) throw new Error("缺少证据行号，请单路查看");
    // 尾段开头可能落在半行，只保留有完整行首的部分。
    const cut = bytes.indexOf(10) + 1;
    if (!cut) throw new Error("尾段没有完整行，请单路查看");
    offset += cut;
    base++;
    bytes = bytes.subarray(cut);
  }
  return { bytes, offset, base: base || 0 };
}

async function readMember(member) {
  if (!member.session_id) throw new Error("缺少会话号");
  const id = encodeURIComponent(member.session_id);
  const detail = await getJson(`/api/observe/sessions/${id}?content=none`);
  if (detail.session_id !== member.session_id) throw new Error("会话号不匹配");
  const [raw, decoded, io] = await Promise.allSettled(
    ["raw.bin", "decoded.log", "io_events.jsonl"].map(name => readTail(detail, name))
  );
  const notes = [raw, decoded, io].filter(r => r.status === "rejected").map(r => r.reason.message);
  if (raw.status === "fulfilled" && !raw.value) notes.push("缺少原始文件");
  const lines = jointLines(raw.value, io.value, MAX_LINES, toLines);
  if (raw.value && !lines.length) notes.push("无接收数据");
  if (lines.length && !lines.some(line => line.ts)) notes.push("无接收时间");
  if (raw.value?.offset || decoded.value?.offset || lines[0]?.lineNo > 1) notes.push("仅显示尾部");
  return { detail, notes, raw: lines, decoded: jointLines(decoded.value, null, MAX_LINES, toLines) };
}

function renderMember(item, result, index) {
  const header = item.firstElementChild;
  if (result.status === "rejected") {
    header.append(` · 读取失败，${result.reason.message}`);
    return;
  }
  const { detail, notes, raw, decoded } = result.value;
  const body = document.createElement("div");
  body.className = "device-stage-body";
  item.appendChild(body);
  const key = `joint-${index}`;
  if (notes.length) header.append(" · " + notes.join(" · "));
  const align = document.createElement("button");
  align.className = "joint-align";
  align.textContent = "按此路对齐";
  align.title = "以本窗首条可见原始行的接收时间定位其他路";
  align.disabled = !raw.some(line => line.ts);
  header.appendChild(align);
  const source = mountReview($("logGrid"), key, body, detail.session_id, raw, decoded);
  routes.set(key, source);
  align.addEventListener("click", () => alignMembers(source));
}

function alignMembers(source) {
  const status = $("jointDetail").querySelector(".joint-position");
  const top = source.el.getBoundingClientRect().top;
  const first = Array.from(source.el.querySelectorAll(".log-line"))
    .find(node => node.getBoundingClientRect().bottom > top);
  const stamp = source.times.get(Number(first?.dataset.src));
  if (!stamp || !source.el.clientHeight) {
    status.textContent = "首条可见原始行缺少接收时间，无法对齐";
    return;
  }
  const target = Date.parse(stamp);
  let aligned = 0;
  let outside = 0;
  let maxDelta = 0;
  for (const other of routes.values()) {
    if (other === source) continue;
    if (!other.el.clientHeight) continue;
    let best = null;
    let distance = Infinity;
    let min = Infinity, max = -Infinity;
    for (const node of other.el.querySelectorAll(".log-line")) {
      const time = Date.parse(other.times.get(Number(node.dataset.src)));
      if (!Number.isFinite(time)) continue;
      min = Math.min(min, time);
      max = Math.max(max, time);
      const diff = Math.abs(time - target);
      if (diff < distance) { best = node; distance = diff; }
    }
    if (!best) continue;
    if (target < min || target > max) { outside++; continue; }
    maxDelta = Math.max(maxDelta, distance);
    other.el.scrollTop += best.getBoundingClientRect().top - other.el.getBoundingClientRect().top;
    aligned++;
  }
  const skipped = app.jointDetail.members.length - 1 - aligned - outside;
  status.textContent = `${beijingStamp(stamp)} · 已定位 ${aligned} 路`
    + (maxDelta ? ' · 最大偏差 ' + maxDelta + ' ms' : "")
    + (outside ? ' · ' + outside + ' 路超出时间范围，位置未变' : "")
    + (skipped ? ` · ${skipped} 路无可见的带时间原始行` : "");
}

function cancelReview() {
  reviewGeneration++;
  placeReadingButton(null);
}

async function loadJoint(jointId) {
  const wanted = String(jointId || ($("jointPick") && $("jointPick").value) || "");
  if (!wanted) return;
  const generation = ++reviewGeneration;
  try {
    const payload = await getJson(`/api/observe/joints/${encodeURIComponent(wanted)}`);
    if (generation !== reviewGeneration) return;
    const detail = payload.joint;
    if (detail?.joint_id !== wanted || !detail.members?.length) throw new Error("没有成员记录");
    const results = await Promise.allSettled(detail.members.map(readMember));
    if (generation !== reviewGeneration) return;
    app.jointDetail = detail;
    $("jointPick").value = wanted;
    renderJointDetail(results);
    renderOffline();
    showMessage("", "info", "offline");
    if (jointId) $("jointDetail").scrollIntoView({ block: "nearest" });
  } catch (error) {
    if (generation !== reviewGeneration) return;
    $("jointPick").value = app.jointDetail?.joint_id || wanted;
    showMessage(`读这次联合观察失败：${(error && error.message) || error}`, "warn", "offline");
  }
}

function renderOffline() {
  if (!$("offlinePanel")) return;
  if (app.mode === "offline" && app.jointDetail) placeReadingButton($("jointDetail").querySelector(".joint-head"));
  if (!app.jointsLoaded) refreshJoints(false);
  renderJoints();
  const select = $("sessionPick");
  const sessionId = offlineSelectedId(app.review, select ? select.value : "");
  const row = (app.sessions || []).find((item) => item.session_id === sessionId) || null;
  const loaded = app.review && app.review.session_id === sessionId ? app.review : null;
  if ($("offlineState")) {
    $("offlineState").toggleAttribute("data-joint", Boolean(app.jointDetail));
    $("offlineState").textContent = app.jointDetail ? `联合回看 · ${app.jointDetail.members.length} 路`
      : loaded ? `正在回看 ${sessionId}` : "离线诊断";
    $("offlineState").dataset.state = loaded || app.jointDetail ? "loaded" : "idle";
  }
  if ($("offlineDetail")) {
    // 用户口径（2026-10-11）：一行内说清“这四个窗口看的是什么”就够（原来还带了
    // “下载链接也指向它”这种教学语）。
    $("offlineDetail").textContent = "";
  }
  if ($("sessionStat")) {
    // 页脚那一行要说的“证据在哪”跟着这一屏：离线屏说的是**这个会话**的目录。
    if (loaded && loaded.session_dir) app.sessionDir = loaded.session_dir;
    // 屏幕上只留结论（`…Line()`）；完整那一行（含导入来源与逐条解释）进悬停。
    $("sessionStat").textContent = loaded ? sessionReviewLine(loaded) : sessionRowLine(row);
    $("sessionStat").title = loaded ? sessionReviewText(loaded) : sessionRowText(row);
  }
  if ($("sessionLoad")) {
    const label = loaded && !app.jointDetail ? "重新装载" : "回看单路";
    if ($("sessionLoad").textContent !== label) $("sessionLoad").textContent = label;
  }
  if ($("sessionNote")) {
    // 用户口径（2026-10-11 → 2026-10-12）：屏幕上只留一句**结论**（导入的包不是本机采集的）；
    // 目录路径与“包在哪导”这类现场不再上屏（也不进悬停）。
    const importedNow = String((row && row.origin) || (loaded && loaded.origin) || "") === "import";
    $("sessionNote").textContent = importedNow ? "这是别人给的诊断包（不是本机采集的）" : "";
    $("sessionNote").hidden = !importedNow;
    $("sessionNote").removeAttribute("title");
  }
  // 选中项一变，诊断包链接跟着变（不用先装载也能下那一次会话的包）。
  updateLogIndicators(app.log);
}

/* 纯函数：离线面板此刻指的是**哪一个**会话。
 *
 * ⚠️ **已经装进四个窗口的那个**优先于下拉框的值：装好了就是装好了，
 * 下拉框只是"挑一个"的入口，它可能装不下那一条（清单默认只列最近 20 条，
 * 一个 9 月的包夹在一堆 10 月的会话里就会被截掉）。真浏览器上撞到过：
 * 四个窗口明明是导入的那次会话，面板却说"还没有选择会话"。
 */

/* 读一次会话清单。**只读目录**：不打开串口、不碰设备。失败时**不动**已有清单
 *（把清单清空会让人以为“会话都不见了”）。
 *
 * `include`：这一条一定要在回来的清单里（导入刚发布的那个会话号用它：号可能比
 * 默认条数老，不钉一下就会被截断，于是“自动打开了却再也找不回来”）。 */
async function refreshSessions(include) {
  const request = ++sessionsRequest;
  const query = include ? `?include=${encodeURIComponent(include)}` : "";
  try {
    const payload = await getJson(`/api/observe/sessions${query}`);
    if (request !== sessionsRequest) return;
    app.sessions = payload.sessions || [];
    app.sessionsDir = payload.sessions_dir || "";
    app.importsDir = payload.imports_dir || "";
    app.sessionsState = "ready";
    app.sessionsError = "";
  } catch (error) {
    if (request !== sessionsRequest) return;
    // 失败**不动**已有清单（清空会让人以为“会话都不见了”），但历史列表那一段要说“读不到”
    // （§12.1 第 4 条：接口失败必须与“空目录”分得开）。
    app.sessionsState = "error";
    app.sessionsError = error.message;
    showMessage(`读不到会话清单：${error.message}`, "warn", "offline");
    renderHistory();
    return;
  }
  renderSessionOptions();
  renderOffline();
  renderHistory();
}

/* 导入一个诊断包（切片 8 / P4）：把 zip **原样**传上去，校验与解压都在服务端做。
 *
 * ⚠️ 它不碰串口、不编译、不烧录；服务端会先验包再落盘，拒绝时把原因说清楚
 *（不是 zip / 少了 manifest / 多出陌生条目 / 包内声明的 sha256 对不上……）。
 * 成功后直接装载它：用户点“导入”就是想看这个包。
 *
 * ⚠️ 三件 P4 才补齐的事（PACK-UI-01/02）：
 *   ① **不带整份文件进内存**：以前 `await file.arrayBuffer()` 会把 400 MiB 的包整个读进
 *      页面内存；现在直接把 `File` 交给 `XMLHttpRequest` 发（浏览器流式读盘）。
 *   ② **有进度、可取消**：任务号由页面**先给**（`X-Import-Task`），所以上传还没结束时
 *      就能一边查阶段一边取消 —— 取消是个显式动作，不是“页面卡住”。
 *   ③ **不知道总量就不画百分比**：`importProgressModel()` 在总量未知时返回 `null`，
 *      页面显示一段转圈的文字而不是一个假的 0%。 */
function importBundle() {
  const field = $("importFile");
  const file = field && field.files && field.files[0];
  if (!file) {
    showMessage("先选一个诊断包（zip）", "warn", "offline");
    return;
  }
  const taskId = importTaskId();
  app.importTask = {
    id: taskId, file: file.name, size: file.size, sent: 0, uploaded: false,
    cancelRequested: false, task: null,
  };
  renderImportState();
  return sendImport(taskId, file)
    .then((payload) => finishImport(payload))
    .catch((error) => {
      const said = importFailureText(error);
      showMessage(said.text, said.kind, "offline");
    })
    .finally(() => {
      app.importTask = null;
      if (field) field.value = "";
      renderImportState();
    });
}

/* 纯函数：导入失败/取消 → 一句话 + 该用哪种颜色。
 *
 * ⚠️ “用户取消了”与“服务端拒了”是两件事：前者是**用户意图的完成**（warn，并且
 * 要说清半包已删），后者才是 fail。取消**不是**错误。 */

/* 把一个 `File` 按块发给服务端，并**边传边报**。
 *
 * ⚠️ 用 `XMLHttpRequest` 而不是 `fetch`：`fetch` 拿不到**上传**进度
 *（`ReadableStream` 请求体在浏览器里还没有可靠进度事件）。 */
function sendImport(taskId, file) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", "/api/observe/import");
    request.setRequestHeader("Content-Type", "application/zip");
    request.setRequestHeader("X-Bundle-Filename", file.name);
    request.setRequestHeader("X-Import-Task", taskId);
    request.upload.onprogress = (event) => {
      if (!app.importTask || app.importTask.id !== taskId) return;
      app.importTask.sent = event.loaded;
      if (event.lengthComputable) app.importTask.size = event.total;
      renderImportState();
    };
    // ⚠️ “请求体交完了”与“请求结束了”是两件事：服务端接手（校验/解压/发布）
    // 都在**这条请求还在飞**的时候发生，所以必须单独记下来。
    request.upload.onload = () => {
      if (!app.importTask || app.importTask.id !== taskId) return;
      app.importTask.uploaded = true;
      app.importTask.sent = app.importTask.size;
      renderImportState();
    };
    request.onload = () => {
      let payload = {};
      try {
        payload = JSON.parse(request.responseText || "{}");
      } catch (error) {
        payload = {};
      }
      if (request.status >= 200 && request.status < 300) {
        resolve(payload);
        return;
      }
      const failure = new Error(payload.error || `HTTP ${request.status}`);
      failure.code = payload.code || "";
      reject(failure);
    };
    // ⚠️ 取消时**服务端会就地关连接**（它拒半包时就是这样做的），所以浏览器这边
    //    看到的是一次“网络中断”而不是 409 `import_cancelled`。这两种中断必须分开：
    //    用户点过取消 → 那是取消（warn）；没点过 → 才是真的断线（fail）。
    request.onerror = () => reject(importInterruption(Boolean(
      app.importTask && app.importTask.cancelRequested
    )));
    request.onabort = () => {
      const stopped = new Error("上传被中断");
      stopped.cancelled = true;
      reject(stopped);
    };
    request.send(file);
    app.importRequest = request;
    // 上传还在跑的时候就开始按任务号查阶段（PACK-UI-01：进度要看得见）。
    watchImportTask(taskId);
  });
}

/* 按任务号轮询阶段与当前成员。**有限次**：拿不到就算了（服务端还在跑，
 * 请求本身结束时会给出结论），不许把页面变成无限轮询。 */
function watchImportTask(taskId, attempt = 0) {
  if (!app.importTask || app.importTask.id !== taskId) return;
  if (attempt >= IMPORT_POLL_MAX) return;
  setTimeout(() => {
    if (!app.importTask || app.importTask.id !== taskId) return;
    getJson(`/api/observe/import/${encodeURIComponent(taskId)}`)
      .then((task) => {
        if (!app.importTask || app.importTask.id !== taskId) return;
        app.importTask.task = task;
        renderImportState();
      })
      .catch(() => {})
      .finally(() => watchImportTask(taskId, attempt + 1));
  }, IMPORT_POLL_MS);
}

/* 纯函数：上传被**本地**弄断时的错 —— 是取消还是真断线。
 *
 * 用户点了取消（旗子早于 POST 就置好了），服务端会立刻关连接拒掉半包，
 * 浏览器于是看到 onerror 而不是 409 —— 这不改变事实：那是用户把事停下的。 */
function importInterruption(cancelRequested) {
  const failure = new Error(cancelRequested
    ? "上传已按你的要求停下"
    : "连接中断（导入未完成）");
  failure.cancelled = Boolean(cancelRequested);
  return failure;
}

/* 取消 = **只置旗子**（服务端会在下一个数据块处停下并把半包删掉）。
 * ⚠️ 必须真走 POST：`getJson()` 只发 GET，用错它的话这个按钮会在 405 上默默失败。 */
function cancelImport() {
  const current = app.importTask;
  if (!current) return Promise.resolve(false);
  // 旗子**先于**请求置好：上传被本地/服务端弄断时，靠它区分“取消”与“断线”。
  current.cancelRequested = true;
  return postJson(`/api/observe/import/${encodeURIComponent(current.id)}/cancel`, {})
    .then(() => {
      showMessage("已请求取消：上传会立刻停下，服务端不会留下半个包", "warn", "offline");
      return true;
    })
    .catch((error) => {
      showMessage(`取消失败：${error.message}`, "warn", "offline");
      return false;
    });
}

/* 导入成功之后：刷新清单 → 选中它 → 装载它（PACK-UI-02：成功即打开离线诊断）。
 *
 * ⚠️ 刷新清单时把**它自己**钉进去（`include`）：导入的包常常是个很老的会话，
 * 而清单默认只列最近 20 条 —— 不钉就会被截掉，于是"自动打开了、列表里却找不到"。 */
async function finishImport(payload) {
  const imported = payload.imported || {};
  await refreshSessions(imported.session_id);
  const select = $("sessionPick");
  if (select && imported.session_id) select.value = imported.session_id;
  renderOffline();
  await loadSession(imported.session_id);
  // ⚠️ 那行“导入了什么、核对过什么”要在 loadSession **之后**写：
  //    装载自己也会往同一行写一句话（已装载会话 …）—— 写在前面的话它一瞬就被盖掉了，
  //    而“包内声明的 sha256 核没核对过”只在这一行里（工具窗口的回看行也有，但那是日志内容）。
  showMessage(importResultText(imported), imported.verified ? "pass" : "warn", "offline");
}

/* 任务号：页面**先给**号（这样上传途中就能查/能取消）。
 * 只允许字母数字与 `-`/`_` —— 服务端会拿它当文件名，非法字符在那里就会被拒。 */
function importTaskId(hex) {
  const raw = String(hex === undefined ? Math.random().toString(16).slice(2, 10) : hex);
  const clean = raw.replace(/[^0-9a-f]/gi, "").slice(0, 12);
  return `import-${clean || "0"}`;
}

/* 纯函数：进度模型（宿主回归直接测）。
 *
 * 两个来源、一个先后：**本地上传**那段用浏览器报的已发/总量；请求体交出去之后
 * 换成**服务端**的阶段（抄它的 `stage_label`）与它记的进度。
 *
 * ⚠️ 为什么不是"只要有服务端任务就用它的数"：上传还在飞的时候，服务端的
 * `received_bytes` 一定落后于浏览器（它就是那些还没到的字节），拿它当进度会让
 * 进度条**往回退**。所以只有"请求体交完了 / 阶段已经越过 upload / 任务已终态"
 * 三种情况才让服务端接手。
 *
 * `percent`：**总量未知就是 null**（不许画一个假的百分比）。 */

/* 纯函数：服务端任务自述 → 一句人话（阶段名 + 结果）。
 * ⚠️ 用户口径 2026-10-12：“上传、校验、解压、发布四段”这类内部流程不常驻 —— 屏幕上只留
 *    阶段名、进度与结果（成员计数也不上屏）。 */

/* 纯函数：导入成功那句总结（含“有没有核对过 sha256”这件事）。 */

/* 选好文件之前那颗按钮没意义；选好之后要说清“要传的是什么、多大”。
 *
 * 导入进行中：进度条 + 一句阶段话 + “取消导入”按钮（PACK-UI-01）；
 * 结束后把进度行收起来。⚠️ 总量未知时 `importProgressModel()` 给 `percent: null`，
 * 这里就不设 `value`（进度条转圈），不画一个假的 0%。 */
function renderImportState() {
  const field = $("importFile");
  const button = $("importRun");
  const hint = $("importHint");
  const file = field && field.files ? field.files[0] : null;
  const busy = Boolean(app.importTask);
  if (button) button.disabled = busy || !file;
  if (field) field.disabled = busy;   // 传着的时候不许换文件（任务号与文件是配对的）
  if (hint) {
    hint.textContent = busy
      ? `${app.importTask.file} · ${byteText(app.importTask.size)}（正在导入）`
      : file
        ? `${file.name} · ${byteText(file.size)}`
        : "选择一个诊断包（.zip）";
  }
  const row = $("importProgress");
  if (!row) return;
  row.hidden = !busy;
  if (!busy) return;
  const model = importProgressModel(app.importTask);
  if ($("importBar")) {
    if (model.percent === null) $("importBar").removeAttribute("value");
    else $("importBar").value = Math.round(model.percent * 100);
  }
  if ($("importStep")) $("importStep").textContent = model.text;
  if ($("importCancel")) $("importCancel").hidden = !model.canCancel;
}

/* 装载一个会话到**离线诊断那一屏**。**不会**打开串口。
 *
 * ⚠️ 以前这里有一道护栏："正在实时观察就拒绝装载，先断开再回看" —— 那是**单份模型**
 * 时代的必要条件（装载会把四窗换成会话、而实时还在往同一份里写）。
 * 现在每模式一屏（）：离线那一屏与实时那一屏互不影响，这道护栏只会
 * 挡住用户真正要做的事（"一边实时观察、一边分析离线包"）—— 所以去掉。
 * 真机验收量出来的（连着 COM<n> 时点"回看"，界面上只说了一句"先断开再回看"）。 */
async function loadSession(sessionId) {
  const select = $("sessionPick");
  const id = sessionId || (select ? select.value : "");
  if (!id) {
    showMessage("先选一个会话；本机还没有会话的话，先去实时观察里连一次设备", "warn", "offline");
    return;
  }
  const generation = ++reviewGeneration;
  let detail;
  try {
    detail = await getJson(`/api/observe/sessions/${encodeURIComponent(id)}`);
    if (generation !== reviewGeneration) return;
    if (detail.session_id !== id) throw new Error("会话号不匹配");
  } catch (error) {
    if (generation !== reviewGeneration) return;
    if (app.review && select) select.value = app.review.session_id;
    showMessage(`回看失败：${error.message}`, "fail", "offline");
    return;
  }
  applySessionDetail(detail);
}

function applySessionDetail(detail) {
  cancelReview();
  app.jointDetail = null;
  renderJointDetail();
  const counts = detail.counts || {};
  const missing = detail.missing || [];
  // 回看一个会话 = 离线诊断那一屏的事：先切过去，再装进**那一份**（）。
  if (app.mode !== "offline") setMode("offline");
  // 全文搜索的候选证据就来自这里（详情列了哪些产物）。
  app.artifactsMeta = detail.artifacts_meta || [];
  app.viewing = null;            // 四窗内容只有一个来源：先清掉 run 的历史视图
  app.review = {
    session_id: detail.session_id,
    counts,
    manifest: detail.manifest || {},
    manifest_totals: detail.manifest_totals || {},
    files: detail.files || [],
    // 来源：本机采集的，还是导入的包（导入时带上“怎么来的、核对过什么”）。
    origin: detail.origin || "local",
    import: detail.import || null,
    // 链接判定用的是**这个会话里到底有没有那个文件** → 带会话口径的计数（）。
    decoded_lines: counts.decoded_lines || 0,
    app_events: counts.app_events || 0,
  };
  applyHistoricalSources(
    app.log, app.views.offline, buildSessionSources(detail), detail,
    omittedWindows(detail, sessionEvidenceForPane())
  );
  renderFullSearchChoices();
  // 完整回看的起点由会话原始文件确定。分段装载由 Range 响应确定。
  const raw = app.log.sources.raw;
  if (raw && !raw.window && typeof detail.raw === "string") raw.baseTrust = "exact";
  //  / L3（）：把这次会话**冻结**的受控测试阶段还原进离线诊断那一屏的
  // 阶段窗。走的还是 `applyTestStep` 那一条路 —— 不另写回放器，也不另写卡片渲染。
  restoreSessionStages(detail.live_tests, app.views.offline);
  /* ⚠️ 不再清空断言/指标/恐慌面板（）：那几个面板是“最近一次 run 的”，
   * 属于自动验证那一屏 —— 分析一个离线包不该把 run 的结果抹掉。 */
  // ⚠️ 不往页脚写会话目录：页脚是**服务状态行**，每 2 s 的状态刷新会把它盖掉 ——
  //    一条出现两秒就消失的说明只会让人以为"刚才那行是错的"。目录写在离线诊断面板里。
  renderSessionOptions();
  if (!$("sessionPick")?.value || $("sessionPick").value !== detail.session_id) {
    if ($("sessionPick")) $("sessionPick").value = "";
    refreshSessions(detail.session_id);
  }
  renderOffline();
  const noDecode = !counts.decoded_lines;
  showMessage(
    `已装载会话 ${detail.session_id}`
    + (missing.length ? `（目录里缺 ${missing.join("、")}）` : "")
    + (noDecode ? "；这次会话没有解码（没有 decoded.log）" : ""),
    missing.length ? "warn" : "pass",
    "offline",
  );
  // 解码窗底的说明跟着“正在回看的这个会话”走（）。
  renderDecodeWhy(app.observe);
}

    return Object.freeze({
      buildSessionSources, bundleHref, bundleTarget, renderBundleEntry, renderSessionOptions,
      renderOffline, refreshSessions, importBundle, cancelImport, importInterruption, importTaskId,
      renderImportState, loadSession, applySessionDetail,
      renderJoints, refreshJoints, loadJoint, jointOptionLabel, cancelReview,
    });
  }

  global.PWFeatureOfflineDiagnosis = Object.freeze({ createOfflineDiagnosisFeature });
})(globalThis);
