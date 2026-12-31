/* 设备嗅探与卡片：**一个有边界的功能域**，不是页面的一段代码。
 *
 * 为什么单独成文件：嗅探是一条完整流程 —— 一次用户动作 → 一条请求 → 一批卡片 →
 * 一个选择 → 交给自动验证。它需要的输入（DOM、状态、请求、纯模型、宿主动作）由
 * `createDevicesFeature()` 显式接收；函数体与原组合根**逐字相同**，迁移的风险只在接线。
 *
 * 这一域的状态写口也只有这里：`sniff` / `sniffBusy` / `selectedCard` / `sniffedHere` /
 * `sniffDoneTimer` 的赋值全部发生在本文件（宿主验收的注入口 `showProgress` /
 * `clearSelection` 也在这一侧）。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createDevicesFeature(deps) {
    const { dom, state, api, models, hooks } = deps;
    const $ = dom;
    const app = state;
    const { postJson } = api;
    const {
      SNIFF_IDENTITY_LABEL, sniffCardKey, sniffCardFirmwares, sniffCardFirmwareWhy,
      sniffSkippedLine, selectedSniffCard, sniffProgressModel, escapeHtml, shortTime,
    } = models;
    const {
      refreshState, showMessage, updateButtons, renderRunCatalog, renderObserve,
      runTargetPort, liveRunConflict,
    } = hooks;

/* ====================================================  / D5：设备嗅探与卡片
 *
 * 一条规矩：**嗅探只发生在用户点“设备嗅探”的那一刻** —— 页面加载、2 s 状态轮询、
 * 换模式都不许顺手去问设备（需求 §3.1：没有用户动作就没有端口访问）。
 * 这一段只做三件事：把服务端给的结果画成卡片、记住用户选的那一张、把选择交给 run。
 *
 * ⚠️ 选中的是“**本次嗅探的序号 + 口**”，不是“哪块板”：序号只是这一次的显示编号
 *   （`scan_seq_persistent=false`），服务端在 `POST /api/run` 之前会拿它重新复核一遍
 *   （序号真有、口对得上、口可用、固件兼容），页面说了不算。
 */

/* 与 core 的 `IDENTITY_STATES` 一一对应。措辞说的是**这一次问到的结果**，
 * 不是“这块设备坏了” —— “没问到”是一类正常设备（空板/旧固件），首烧路径要从这里过。 */


/* 本次嗅探里选中的那一张卡片（2 s 轮询会把 `app.sniff` 整块换掉，所以每次都按 key 重找）。 */

/* 服务端为这张卡片算好的**逐固件兼容性结论**（`/api/state.sniff.cards[].firmwares`）。
 * ⚠️ 它是**对象列表**（`{firmware_id, allowed, reason, first_flash, target_id, project}`），
 *    **不是** id 列表：服务端把每一份固件都列出来并给出结论与理由。
 *    页面只取 `allowed === true` 的那几份 —— 不自己比名字/协议（那是服务端的唯一判断）。 */

/* 这张卡片为什么不能跑：写**服务端给的理由**（不许自己编一个）。
 * 一份都不能用时，把第一条不适合的理由摆出来 —— 那是能行动的那一句
 * （“设备自报的项目是 rtthread，这份固件属于 示例项目”），“没有兼容固件”不是。 */

function renderSniffCards() {
  const host = $("sniffCards");
  if (!host) return;
  const last = (app.sniff && app.sniff.last) || null;
  const partial = (app.sniff && app.sniff.partial) || null;
  // 嗅探期间只显示本轮释放的口；不能用上一轮的位置去连接尚未问完的设备。
  const running = Boolean(app.sniffBusy)
    || String((((app.sniff || {}).progress || {}).state) || "") === "running";
  const partialCards = running && partial && Array.isArray(partial.cards) ? partial.cards : [];
  const pending = running && partial && Array.isArray(partial.pending) ? partial.pending : [];
  const liveKnown = running && (partialCards.length > 0 || pending.length > 0);
  const cards = (running ? partialCards : (last?.cards || [])).slice().sort((a, b) => {
      const rank = c => c.identity_state === "confirmed" && c.available ? 0 : c.available ? 1 : 2;
      return rank(a) - rank(b);
    });
  // 重新嗅探（或换了候选口）⇒ 旧选择作废。序号是"这一次的"编号，跨轮复用没有意义。
  // ⚠️ 本轮还在跑时不动选择：这一轮的序号还没定型（部分卡片可能只是一半）。
  if (!running && app.selectedCard
      && !cards.some((card) => sniffCardKey(card) === app.selectedCard.key)) {
    app.selectedCard = null;
  }
  host.textContent = "";
  host.hidden = cards.length === 0 && pending.length === 0;
  const sniffedAt = last && last.ended_utc ? last.ended_utc : "";
  host.dataset.sniffId = last ? String(last.started_utc || "") : "";
  /* 悬停里给“这些卡片是哪一次检测的、为什么少几个口、怎么翻”（用户口径 2026-10-12：
   * 屏幕上不再摆“上一次的结果 / 不是刚问的”这类解释，但它们仍然是事实，进悬停）。 */
  host.title = running
    ? [`这一轮正在问：${pending.length ? pending.join("、") : "（等回答）"}`].join("\n")
    : (cards.length
      ? [
        `最近一次检测：${sniffedAt ? shortTime(sniffedAt) : "刚刚"}`,
        sniffSkippedLine(last),
        "滚轮横向浏览更多端口",
      ].filter(Boolean).join("\n")
      : "");
  /* 选中集合：多选（用户口径 2026-11-18）。旧路径只看 `app.selectedCard`（最后一个选的）。 */
  const selectedKeys = new Set(
    (Array.isArray(app.selectedCards) && app.selectedCards.length
      ? app.selectedCards
      : (app.selectedCard ? [app.selectedCard] : []))
      .map((one) => String((one && one.key) || "")),
  );
  const live = app.mode === "live";
  for (const card of cards) {
    const key = sniffCardKey(card);
    const selected = selectedKeys.has(key);
    const unusable = !card.available;
    const state = card.identity_state || "unknown";
    // 单路状态事件先于完整清单抵达。当前实例以新状态为准，其他路仍按清单。
    const current = app.observe;
    const owner = current?.holding && current.port === card.port ? current
      : (current?.instances || []).find(r => r.instance_id !== current.instance_id
        && r.holding && r.port === card.port);
    const reused = card.observation?.held_by_observe;
    const stateLabel = reused ? (state === "confirmed" ? "嗅探时复用会话身份" : "嗅探时未重复查询")
      : live && state === "confirmed"
      ? "嗅探已回应"
      : SNIFF_IDENTITY_LABEL[state] || "身份未知";
    // 两种模式都只常驻端口、自报名称和异常，完整结果放在悬停与读屏信息中。
    const fields = (card.observation && card.observation.identity_fields) || {};
    const name = [fields.mcu, fields.project].filter(Boolean).join(" · ");
    let compact = "?";
    if (state === "confirmed") compact = name ? "" : "已回应";
    if (state === "unqueryable") compact = "不可查";
    if (owner) compact = owner.state === "connected" ? "在用" : owner.state_label;
    if (unusable) compact = "不可用";
    if (state === "conflict") compact = unusable ? "冲突 · 不可用" : "冲突";
    const activity = card.last_activity_utc
      ? `最近活动 ${shortTime(card.last_activity_utc)}${card.last_activity_note ? " · " + card.last_activity_note : ""}`
      : "最近活动：没有记录";
    const why = unusable
      ? (card.available_reason || "这个口现在不能用")
      : sniffCardFirmwareWhy(card);
    const label = document.createElement("label");
    /* ⚠️ **可选性只看“这个口现在能不能用”**，不看“有没有匹配的固件”：
     * “身份未知 / 没有对应固件”是**实时观察**里一条正当的路（原始串口模式，连上再问身份），
     * 而“没有可用固件”只影响自动验证那一栏。以前把两者捆在一起，于是本仓库这种
     * “只观察、不发运构建链”的目标永远选不中卡片（实测踩到）。
     * 没有匹配固件这件事**没删**：它仍然写在卡片悬停的 `why` 里。 */
    label.className = `sniff-card${selected ? " selected" : ""}${unusable ? " unusable" : ""}`;
    label.dataset.state = state;
    label.dataset.key = key;
    label.title = [
      `#${Number(card.num) || 0} ${String(card.port || "")}`.trim(),
      [name, stateLabel].filter(Boolean).join(" · "),
      owner ? (owner.state === "connected" ? "实时观察占用，交给其他工具前请先断开" : owner.detail) : "",
      card.hardware_version ? `硬件 ${card.hardware_version}` : "",
      card.software_version ? `版本 ${card.software_version}` : "",
      activity,
      why,
    ].filter(Boolean).join("\n");
    // 原生 checkbox：单击选中 / 再单击取消（可多选），高亮与读屏器都用浏览器自带的。
    label.innerHTML = `
      <input type="checkbox" name="sniffDevice" value="${escapeHtml(key)}"${
        selected ? " checked" : ""}${unusable ? " disabled" : ""}>
      <span class="sniff-head">
        <span class="sniff-num">#${Number(card.num) || 0}</span>
        <span class="sniff-port">${escapeHtml(String(card.port || ""))}</span>
        <span class="sniff-name">${escapeHtml(name)}</span>
      </span>
      <span class="sniff-state">${escapeHtml(compact)}</span>`;
    label.querySelector("input").setAttribute("aria-label",
      [card.port, name, stateLabel, owner?.state_label, card.software_version, unusable ? why : ""].filter(Boolean).join(" · "));
    host.appendChild(label);
  }
  /* 还没轮到的口：占位卡（不可选、不进选择）。正在问的那一个写“正在问…”，
   * 其余的写“等待中” —— 用户一眼能看出这一轮还剩几个、卡在谁身上。 */
  if (liveKnown) {
    const current = String((((app.sniff || {}).progress || {}).current_port) || "");
    pending.forEach((port, index) => {
      const name = String(port || "");
      const now = partial?.active ? partial.active.includes(name) : name === current;
      const ghost = document.createElement("div");
      ghost.className = "sniff-card pending";
      ghost.dataset.port = name;
      ghost.setAttribute("aria-busy", "true");
      ghost.innerHTML = `
        <span class="sniff-head">
          <span class="sniff-num">#${cards.length + index + 1}</span>
          <span class="sniff-port">${escapeHtml(name)}</span>
          <span class="sniff-name">${now ? "正在问…" : "等待中"}</span>
        </span>`;
      host.appendChild(ghost);
    });
  }
  renderSniffHint();
}

/* 嗅探那句话 —— **只写这一处**：进度、结果、完成时刻、失败原因全在按钮旁那一行
 * （`#sniffHint`）。
 * ⚠️ 用户口径（2026-11-08）：单独那条进度行去掉，**时间戳留着** —— 于是模型
 *    （`sniffProgressModel`，纯函数）一个字没改，只把它的输出画到了这里。
 * ⚠️ 空闲时只说**当前状态**（选了谁 / 还没选）：不摆解释 —— “这些卡片是哪一次检测的、
 *    为什么少几个口”在卡片那一格的悬停里（`#sniffCards.title`）。 */
function renderSniffHint() {
  const hint = $("sniffHint");
  if (!hint) return;
  const model = sniffProgressModel(app.sniff, app.sniffBusy);
  if (model.visible) {
    hint.textContent = model.text;
    hint.dataset.kind = model.kind || "";
    hint.hidden = false;
    return;
  }
  const picked = selectedSniffCard();
  const cards = (app.sniff && app.sniff.last && Array.isArray(app.sniff.last.cards))
    ? app.sniff.last.cards
    : [];
  const chosen = Array.isArray(app.selectedCards) && app.selectedCards.length
    ? app.selectedCards.map((one) => String(one.port || "")).filter(Boolean)
    : [];
  /* 多选（用户口径 2026-11-18）：一句话说清“选了几台、分别是哪几个口”。 */
  const base = chosen.length > 1
    ? `已选 ${chosen.length} 台 · ${chosen.join("、")}`.trim()
    : picked
      ? `已选 ${String(picked.port || "")}`.trim()
      : (cards.length ? "还没选设备" : "");
  hint.dataset.kind = "";
  hint.textContent = base;
  hint.hidden = !base;
}

/* 用户在卡片里点了一个设备：**切换**它是否被选中（可多选），并让固件列表跟着服务端的结论重算。 */
function toggleSniffCard(value, checked) {
  const block = app.sniff;
  const cards = (block?.progress?.state === "running" ? block.partial : block?.last)?.cards || [];
  const card = cards.find((row) => sniffCardKey(row) === String(value)) || null;
  const key = card ? sniffCardKey(card) : "";
  const entry = card
    ? {
        key,
        num: Number(card.num) || 0,
        port: String(card.port || ""),
        scan_seq: Number(card.scan_seq) || 0,
        state: String(card.identity_state || ""),
      }
    : null;
  const list = Array.isArray(app.selectedCards) ? app.selectedCards.slice() : [];
  const index = list.findIndex((one) => String((one && one.key) || "") === key);
  /* 没传 `checked` 时按当前状态取反（真正的“单击切换”）。 */
  const want = typeof checked === "boolean" ? checked : index < 0;
  if (entry && want && index < 0) list.push(entry);
  if (!want && index >= 0) list.splice(index, 1);
  app.selectedCards = list;
  /* 旧路径（重连、run 目标）只看一个：取**最后选的**那一台。 */
  app.selectedCard = list.length ? list[list.length - 1] : null;
  renderSniffCards();
  // 目标与固件都跟着这次选择重算（`renderRunFirmwares` 会按卡片重填固件并同步目标）。
  renderRunCatalog(app.webCatalog || {}, true);
  // D8：换了设备，这一屏的“端口/身份就绲绪”与按钮状态要立刻跟上；实时观察那一屏还要多一句
  // “连着的是哪个口”（见 `observeSelectionNote`）。
  updateButtons();
  renderObserve(app.observe);
}

function selectSniffCard(value) {
  const block = app.sniff;
  const cards = (block?.progress?.state === "running" ? block.partial : block?.last)?.cards || [];
  const card = cards.find((row) => sniffCardKey(row) === String(value)) || null;
  app.selectedCard = card
    ? {
        key: sniffCardKey(card),
        num: Number(card.num) || 0,
        port: String(card.port || ""),
        scan_seq: Number(card.scan_seq) || 0,
        state: String(card.identity_state || ""),
      }
    : null;
  app.selectedCards = app.selectedCard ? [app.selectedCard] : [];
  renderSniffCards();
  // 目标与固件都跟着这次选择重算（`renderRunFirmwares` 会按卡片重填固件并同步目标）。
  renderRunCatalog(app.webCatalog || {}, true);
  // D8：换了设备，这一屏的“端口/身份就绪”与按钮状态要立刻跟上；实时观察那一屏还要多一句
  // “连着的是哪个口”（见 `observeSelectionNote`）—— 换了选择不许还挂着上一台设备的说法。
  updateButtons();
  renderObserve(app.observe);
}

/* 这次 run 点名的设备（`{scan_seq, port}`）—— 没选就返回 null（走老路径：按目标声明的口）。 */

/*  / D8：嗅探按钮的三态 —— 嗅探 / 正在嗅探 / 嗅探完成。
 * ⚠️ 三态**尺寸必须一样**（尺寸由 CSS 定死 min-width/height，不由文字长度决定）：
 *    尺寸一变，它所在的那条横向区域会跟着跳，用户正在看的那排卡片会被推走。
 * ⚠️ 旋转图标只管“正在”，并遵守 `prefers-reduced-motion`（在 CSS 里）。
 * ⚠️ “完成”是一次提示，不是常驻状态：过几秒退回“嗅探”（用户要再嗅就再点）。 */
const SNIFF_STATE_TEXT = { idle: "嗅探", busy: "正在嗅探", done: "嗅探完成" };
const SNIFF_DONE_MS = 6000;

function setSniffButton(state) {
  const button = $("sniffBtn");
  if (!button) return;
  const wanted = SNIFF_STATE_TEXT[state] ? state : "idle";
  button.dataset.state = wanted;
  const label = $("sniffLabel");
  if (label) label.textContent = SNIFF_STATE_TEXT[wanted];
  else button.textContent = SNIFF_STATE_TEXT[wanted];   // 旧页面（没有 label 节点）也还能用
  button.disabled = wanted === "busy";                  // 重复点击不并发（再叠一道 app.sniffBusy）
  if (app.sniffDoneTimer) {
    clearTimeout(app.sniffDoneTimer);
    app.sniffDoneTimer = 0;
  }
  if (wanted === "done") {
    app.sniffDoneTimer = setTimeout(() => setSniffButton("idle"), SNIFF_DONE_MS);
  }
}

/* 需求 §12.3：进度快照 → 页面上那一行。
 *
 * ⚠️ 四个状态与核心的 `SNIFF_STATES` 一一对应（idle / running / completed / failed）；
 *    `percent` 用**服务端派生的那个值**（唯一算法在服务端 `derived_percent()`），
 *    页面不另算一份当事实 —— 这里只把 `percentDerived` 一并给出来，供宿主判据
 *    钉住"两边算的是同一个数"。
 * ⚠️ 它只读进度快照，**不读 `last`**：上一轮的完整结果与"本轮走到哪"是两类事实。
 * ⚠️ 纯函数：喂它一个 `sniff` 块就行（模型回归与浏览器 E2E 都直接驱动它）。 */


/* 这一轮的进度只影响两处：按钮旁那句话（`renderSniffHint`）与逐口出现的卡片
 * （`renderSniffCards`）。用户口径（2026-11-08）：单独那条 `<progress>` 行去掉。
 * ⚠️ 文案仍旧来自**模型**（`sniffProgressModel`，纯函数，与另一仓共用的夹具照着它钉）
 *    —— 这里只是换了个落点，没有第二份进度逻辑。
 * ⚠️ 保留这个函数名：状态刷新与浏览器验收的注入口都调它。 */
function renderSniffProgress() {
  renderSniffCards();
}

/* 这一轮有没有“声明了但当前不存在”的口被跳过（用户口径 2026-10-10：不展示）。
 * 用服务端给的**结构化**字段（`last.skipped`）拼一句短话；完整那句话在证据与 `notes` 里。
 * ⚠️ 不靠解析 prose：那句长说明里有个括号与逗号，从里面抠端口号就是在自找麻烦。 */

async function sniffDevices() {
  const button = $("sniffBtn");
  if (app.sniffBusy) return;
  app.sniffBusy = true;
  const previous = app.selectedCards || [];
  app.selectedCards = [];
  app.selectedCard = null;
  let edited = false;
  const changed = () => { edited = true; };
  const host = $("sniffCards");
  host?.addEventListener("change", changed);
  let refreshing = false;
  const timer = setInterval(async () => {
    if (refreshing) return;
    refreshing = true;
    try { await refreshState(); } finally { refreshing = false; }
  }, 400);
  updateButtons();
  setSniffButton("busy");
  renderSniffProgress();          // 点下去先把“正在嗅探…”摆上（不等 2 s 轮询）
  try {
    await postJson("/api/sniff", {});
    app.sniffedHere = true;
    // ⚠️ 画之前**先读一次状态**：`POST /api/sniff` 的返回是"这一次的结果"，
    //    而卡片上那句"哪些固件能用"是 `/api/state` 里由服务端加上去的（`compatible_firmwares`
    //    —— 全平台唯一的兼容性判断）。直接拿 POST 的返回画，卡片会有一瞬间变成
    //    "没有可用的固件"（甚至一张卡片都没有）—— 那是假的，只是数据还没到。
    await refreshState();
    const cards =
      (app.sniff && app.sniff.last && app.sniff.last.cards) || [];
    // 显示序号每轮都会重排，不能沿用旧序号；通信口是本机台架内的稳定选择键。
    // 同一口仍在且可用时，把选择迁移到本轮的新卡片；真的消失/不可用才清掉。
    const chosen = edited ? app.selectedCards : previous;
    app.selectedCards = (chosen || []).flatMap(old => {
      const card = cards.find(c => c.port === old.port && c.available);
      return card ? [{ ...card, key: sniffCardKey(card), state: card.identity_state }] : [];
    });
    app.selectedCard = app.selectedCards.at(-1) || null;
    const usable = cards.filter((card) => card.available).length;
    /* ⚠️ 「看到几台 / 几台能用」不再另写一句：卡片就摆在这一排，数得出来；
     *    按钮旁那句话由模型给（`嗅探完成 · 3/3 · 20:08:19`，时间戳保留）。
     *    用户口径（2026-11-08）：同一件事以前在屏幕上说了三遍（进度行 + 提示 + toast）。 */
    void usable;
    /* ⚠️ **一个候选项都没有**时要说清下一步怎么做，而不是留一句“0 台设备”让人自己猜。
     * 候选口 = 系统串口枚举 ∪ 本机台架点名的口；两者都空才到这里，
     * 而最常见的原因是“本机枚举不出来”（没装 pyserial）—— 所以先把这两条路都说出来。 */
    if (cards.length === 0) {
      showMessage(
        "没有候选通信口：本机没枚举到串口（装了 pyserial 才能枚举：pip install pyserial），"
        + "本机台架里也没点名任何口。要把某个口固定下来，把 bench.example.json 抄一份成 bench.local.json，"
        + "填上 devices.<设备键>.port（也可以填 pyserial 的 URL，例如 loop:// 或 socket://主机:端口），"
        + "再重启服务；平台不会按枚举顺序替你猜设备。",
        "warn",
      );
      setSniffButton("done");
      return;
    }
    // 跑完了：按钮旁那句话由模型自动收成 `嗅探完成 · <数> · <时刻>`，不再另发一条 toast。
    setSniffButton("done");
  } catch (error) {
    const hint = $("sniffHint");
    if (hint) {
      hint.textContent = `嗅探失败：${error.message}`;
      hint.dataset.kind = "fail";
      hint.hidden = false;
    }
    showMessage(`设备嗅探失败：${error.message}`, "fail");
    setSniffButton("idle");
  } finally {
    clearInterval(timer);
    host?.removeEventListener("change", changed);
    app.sniffBusy = false;
    renderSniffProgress();
    updateButtons();
  }
}

/*  / D8：卡片区的“逐卡滚动”。
 * 端口放不下时靠滚轮逐个移动，到位后自动吸附；
 * 滚轮在这一格里不再带动页面（鼠标停在这里就是想看下一张卡）。
 * ⚠️ 只有在**真的滚得动**（卡片多于能完整展示的张数）时才接手：否则用户会被困在这一格
 *    （页面滚不动、里面也没得滚）。
 * ⚠️ 不提供左右移动按钮：用户明确说不要。 */
function wireSniffCardsWheel() {
  const host = $("sniffCards");
  if (!host) return;
  host.addEventListener("wheel", (event) => {
    if (event.ctrlKey) return;
    const max = host.scrollWidth - host.clientWidth;
    if (max <= 1) return;                       // 装得下：滚轮照旧滚页面
    const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
    if (!delta) return;
    // 端口选项随名称变宽，按实际起点走一个端口，不能再用第一张的宽度估算。
    const left = host.getBoundingClientRect().left;
    const starts = Array.from(host.children, el => el.getBoundingClientRect().left - left);
    const step = delta > 0 ? starts.find(x => x > 1) : starts.reverse().find(x => x < -1);
    event.preventDefault();                      // 页面本身不跟着滚
    const next = step === undefined ? (delta > 0 ? max : 0) : host.scrollLeft + step;
    host.scrollTo({ left: Math.max(0, Math.min(max, next)), behavior: "smooth" });
  }, { passive: false });
}

/* 自动验证屏的“端口 + 身份就绪”状态（ / D8）：
 * 与设备卡片同一条横向区域，只说事实、**不放连接按钮**（连接/重连/断开是实时观察的事，
 * 在控制面板里（左选口/卡片，右状态与动作，底部紧凑行）。内容全部来自服务端与本次嗅探：选中的卡片、兼容性结论、
 * 这次 run 会用哪个口、以及被别的会话占着时的那句拒绝原话。 */
function renderPortStatus() {
  const host = $("portStatus");
  if (!host) return;
  if (app.mode !== "auto") {
    // 实时观察屏由 `#observeState` 说连接状态 —— 这一格不重复说一遍。
    host.hidden = true;
    host.textContent = "";
    return;
  }
  host.hidden = false;
  host.textContent = "";
  const add = (text, kind, extra) => {
    const span = document.createElement("span");
    span.className = `port-item ${extra || ""}`.trim();
    if (kind) span.dataset.kind = kind;
    span.textContent = text;
    host.appendChild(span);
    return span;
  };
  const block = app.sniff;
  const cards = (block?.progress?.state === "running" ? block.partial : block?.last)?.cards || [];
  const card = selectedSniffCard() || app.selectedCard;
  const targetPort = runTargetPort();
  /* 用户口径（2026-10-11）：「还是很多调试语句」——这一格的铁律现在是：
   * 屏幕上只回答三个问题（**能不能做 / 结果是什么 / 此刻的数字**），其余不进常驻屏幕：
   *   ① **怎么做**（教学语）：按钮自己写着“嗅探”，它的 title 里也说了“只读…不烧录”；
   *      “点左边的嗅探让平台去问一遍”属于看一次就够的话；
   *   ② **同一句话的第二遍**：这一格与嗅探按钮旁那行提示说的是同一件事（见 `sniffHint`）；
   *   ③ **下一步会怎样**：那正是下面“本次 run 的通信口 …”这一行要说的事。 */
  if (!cards.length) {
    add("还没做设备嗅探", "warn");
  } else if (!card) {
    add("还没选设备", "warn");
  } else {
    const port = add((card.port === targetPort ? "验证端口 " : "已选 ") + String(card.port || ""), "", "port-port");
    port.title = `#${Number(card.num) || 0} ${String(card.port || "")}`.trim();
    const state = SNIFF_IDENTITY_LABEL[card.identity_state] || String(card.identity_state || "未报告");
    if (card.identity_state !== "confirmed") add(state, card.identity_state === "conflict" ? "fail" : "warn");
    if (!card.available) {
      add(card.available_reason || "这个口现在不能用", "fail", "port-why");
    } else {
      const firmwares = sniffCardFirmwares(card);
      add(firmwares.length ? `可用固件 ${firmwares.length} 份` : "没有可用的固件",
        firmwares.length ? "ok" : "fail");
    }
  }
  // 这次 run 会用哪个口（选卡片就点名卡片，没选就按本机登记的端口）+ 它是不是被占着。
  if (!card || card.port !== targetPort) add(`验证端口 ${targetPort || "未声明"}`);
  const conflict = liveRunConflict(app.observe || {}, targetPort);
  if (conflict) add(conflict, "warn", "port-why");
}

    /* 宿主验收的注入口（原样挂在 Hook 上）：摆一份仿真快照、清掉这一次的选择。
     * 两者都只动本域的状态，然后按正常路径重画。 */
    function showProgress(block, busy) {
      app.sniff = block || null;
      app.sniffBusy = Boolean(busy);
      renderSniffProgress();
    }

    /* 2 s 状态轮询读回来的那一块（只读快照，绝不在这里发 `/api/sniff`）。
     * ⚠️ 放在这里而不是组合根：设备域的状态只有一个写口。 */
    function applySnapshot(block) {
      app.sniff = block || null;
    }

    function clearSelection() {
      app.selectedCard = null;
      renderSniffCards();
      renderRunCatalog(app.webCatalog || {}, true);
    }

    return Object.freeze({
      renderCards: renderSniffCards,
      renderHint: renderSniffHint,
      setButton: setSniffButton,
      renderProgress: renderSniffProgress,
      renderPortStatus,
      select: selectSniffCard,
      toggle: toggleSniffCard,
      sniff: sniffDevices,
      wireWheel: wireSniffCardsWheel,
      showProgress,
      applySnapshot,
      clearSelection,
    });
  }

  global.PWFeatureDevices = Object.freeze({ createDevicesFeature });
})(globalThis);
