/* 实时观察屏：状态句档位、身份详情、解码说明、证据会话与实时窗启动。
 *
 * 这一块只做**把服务端的事实摊成人话**（外加开窗），不连串口、不发请求：
 * 结论永远显示、被收起的原文挂在 `title` 上、档位只是显示偏好。
 *
 * 本域状态写口只有这里：`observeCombo` / `decodeRailFor`。
 * ⚠️ 已知的跨域写入（保持原行为）：`startLiveWindows()` 会把 `app.mode` 切成 live、
 *    并把 `app.receivingMode` 指向实时那一份 —— 这两项属于“模式切换”，等模式域迁移时一并收口。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createObserveScreenFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createObserveScreenFeature(deps) {
    const { dom, state, models, hooks, api } = deps;
    const $ = dom;
    const app = state;
    const { postJson } = api;
    const {
      SAY_DEFAULT, SAY_LEVELS, SAY_LEVEL_IDS, SAY_RAW, compactDuration, decodeReadyToShow,
      decodeWhySay, identityHoverTitle, instanceId, instanceList, observeCombination,
      observeCounters, observeIdentitySay, observeNotice, observeStats, say, sayBlock, sayTitle,
      seg, selectedSniffCard,
    } = models;
    const {
      applyRowLayout, collapsePane, evidenceRouteWorkspace, expandPane, mountRouteWorkspace,
      paneTouched, renderObserve, routeWorkspace, showMessage,
      syncRouteLines, updateLogIndicators,
    } = hooks;

/* ------------------------------------------------- 状态句的档位（用户口径 2026-10-10）
 * 用户提的：“平台有很多调试语句，加个按钮能选择性地展示”。
 *
 * 这些“调试语句”其实是**状态句**：本平台把服务端给的事实逐条摊在一行里（设备自报的每个
 * 字段、字典来源与 ELF 指纹、会话与证据路径、不能做什么以及为什么…）。调试的时候每一条
 * 都值钱；平时盯着屏幕看的时候，一行太长就只看得见开头的两个字。
 *
 * 所以这里加的是**用户自己按的档位**，而不是替谁判断“哪一条不重要”：
 *   简洁 = 只留结论            （**屏幕上现在固定用这一档**，2026-10-12 起）
 *   标准 = 结论 + 关键项
 *   详细 = 全量原文            （自报的机器元数据、字典指纹…都摊开，就是改之前的写法）
 * ⚠️ 这三档仍由模型回归直接驱动（喂快照 + 档位名），不是只有“当前那一档”能测。
 *
 * ⚠️⚠️ 铁律（**不许因为藏了字就说出另一句话**）：
 *   ① **结论永远显示**：“身份：已回应”“拒绝解码，不猜”“这一路不做解码”…在任何档位都在；
 *      档位只能收起**支撑结论的原始字段/次级细节**，不能收起“行还是不行”这件事。
 *   ② 被收起的原文一定挂在该元素的 `title` 上（`sayTitle()`），悬停就看得到全量，
 *      而且 title 里明说“当前这一档收起了几项”（屏幕上那句不会被读成“全都在这里了”）。
 *   ③ 档位是**显示**偏好，不是事实：服务端说的那些字一个都没被改写，也没被重算。
 *
 * ⚠️ 常量必须声明在 `app` 之前（ 的 TDZ 坑：模块求值时会读偏好）。 */
function loadSayLevel() {
  /* 用户口径 2026-10-12：**删掉「详情」选择栏、默认简洁** ⇒ 屏幕上固定用这一档。
   * ⚠️ 本机以前存过的别的档**不再生效**（否则用户会被永久钉在一个已经没有入口的档位上）。
   * 三档的句子机器一个字都没删：`SAY_LEVELS` / `say()` / `sayTitle()` 仍是唯一一份实现，
   * 模型回归照旧喂三档（“结论在任何档都显示、被收起的原文一定能在 title 里找回来”）。 */
  return SAY_DEFAULT;
}

/** 这一次用哪一档：句子函数都接受一个显式档位（模型回归直接喂三档，不靠本机偏好）。 */
function sayLevel(level) {
  const asked = level === undefined || level === null ? app.sayLevel : level;
  return SAY_LEVEL_IDS.includes(asked) ? asked : SAY_DEFAULT;
}

function sayLevelRow(level) {
  const id = sayLevel(level);
  return SAY_LEVELS.find((entry) => entry.id === id) || SAY_LEVELS[1];
}

/** 一个片段：`seg("文字")` = 结论（任何档位都显示）；`seg("文字", SAY_RAW)` = 只在详细档铺开。 */

/* 按档位把一段段拼成一句。同时给出**没过筛的全文**与**被收起的条数**：
 * 调用方把 `full` 挂到 `title` 上 —— 档位只决定“要不要铺开”，决定不了
 * “这句话到底说了什么”（原文一个字都没改）。 */

/** 只要文字版（调用方不关心 title 时用它）。 */

/* title：被档位收起来的东西在这里交代清楚（悬停即见全量原文）。
 * `note` 是这一格本来就在 title 里说的那句话（会话号 / 证据目录…），原样保留。
 *
 * ⚠️ 屏幕上那句永远不会被读成“全都在这里了”：只要这一档真收起了东西，title 里就先说
 *    一句“当前「简洁」档收起了 N 项细节”，再说全量原文。
 * ⚠️ 页面上**没有**档位控件（2026-10-12 用户口径：删掉「详情」选择栏、默认简洁）⇒ 这句只说
 *    “收起了几项 + 完整原文在下面”，不再叫人去选另一档。
 * ⚠️ 档位从 `said.level` 取（不从当前偏好）：模型回归可以喂任意一档，
 *    那时 title 里说的必须是被喂的那一档。 */

/** 把几句拼成一块（`text` 用当前档位，`full` 是没过筛的全文，`title` 给全量 + 收起了几项）。 */

/* 端口/波特率/状态/时长/RX/TX/最近一次收发 —— 全是服务端数出来的数，不在这里重算。
 * ⚠️ D8（2026-10-10）：这一行**不再是屏幕上那一行**（它太长，会把控制区撑成两行）；
 *    屏幕上显示的是 `observeStatCompact()` + `#observeCounters`，而这一行的全文改挂在
 *    `#observeStat` 的 `title` 上（悬停可看全：会话号 / 证据目录 / 最近收发 / io 事件）。
 *    它仍然是**唯一**那份实现（不另写一份“详细版”），宿主回归直接喂它。 */

/* 控制区那一行**紧凑**状态（ / D8）：波特率 · 已连接 `M:SS` · 会话时长 · io 事件数。
 * 端口与状态在左边的 `#observeState` 上（“已连接 · COM<n>”），收发计数在 `#observeCounters` 上
 * （`TX 348 B | RX 12.6 KiB`）—— 三块各管一件事，谁都不会把这一行撑成两行。
 * 详细那一行（`observeStats()`）挂在 `title` 上，不占屏幕。 */
function observeStatSay(observe) {
  if (!observe) return say(undefined, [seg("—")]);
  // 端口/状态在左边的 `#observeState` 上，这里从波特率说起（“115200”单独一行太像半个句子）。
  // ⚠️ 这一行是**数字**（用户要的第三件事）⇒ 与档位无关：四各项都常驻（用户口径 2026-10-11）。
  const session = observe.session || null;
  return say(undefined, [
    seg(`波特率 ${observe.baud}`),
    session ? seg(`已连接 ${compactDuration(session.connected_ms)}`) : null,
    session && session.uptime_ms !== undefined && session.uptime_ms !== null
      && session.uptime_ms !== session.connected_ms
      ? seg(`会话 ${compactDuration(session.uptime_ms)}`) : null,
    session ? seg(`io ${session.io_events} 条`) : null,
  ]);
}

function observeStatCompact(observe) {
  return observeStatSay(observe).text;
}

/* 实时计数那一格：`TX 348 B | RX 12.6 KiB`（D8）。
 * ⚠️ 显示的是**换算过的单位**，而服务端的原始字节点数进 title（两个都要看得见）。 */

/*  / D8：换设备之后**不得沿用上一台设备的说法**。
 * 实时观察的身份/能力/计数说的都是**正握着串口的那一台**；用户刚在卡片里选了另一台时，
 * 界面必须把这件事说出来（否则那些字会被读成“我刚选的这台已经连上了”）。
 * 连着的那一台与选中的那一台一致 ⇒ 不说（正常情况不必赘言）。 */

/* 身份：**设备自报**与**主机匹配**必须分开说（需求 §6.2）。
 * 没回应的字段写"未提供"，绝不为了好看编一个值。
 *
 * 档位（用户口径 2026-10-10）：
 *   - 结论（“身份：已回应” / “拒绝解码，不猜” / “实时解码 N 行”）在任何档都显示；
 *   - 设备自报的字段属于“关键项”（标准及以上）——那是这一路最直接的证据；
 *   - `schema` / `protocols` 与字典的 ELF 指纹属于**机器对机器**的字段，只在详细档铺开。 */

/* 身份**结论**（屏幕上那几枚 chip 的文字）—— 用户口径 2026-10-11 验收 P1：
 * 「主界面仅保留身份结论，例如“身份已确认 / 字典不匹配”；完整原因和字典清单移入悬停或详情入口」。
 *
 * 所以这个函数**只允许**返回短结论：它不能带 build 号、不能带字典路径、不能带可用字典清单。
 * （判据里就把这条钉死了：`JSON.stringify(summary)` 里不许出现那些东西。）
 *
 * 三件事分开说，因为它们是三个不同的事实（与 `observeIdentitySay` 同一套口径）：
 *   ① 设备自报身份查到没有（服务端的状态词，页面不推断）；
 *   ② **主机**能不能拿这个 build 找到字典（命中 / 不匹配 / 连可查的号都没有）；
 *   ③ 这一刻在不在解码。
 * ⚠️ ②是“主机匹配”的结论，不是设备的能力：写“设备不支持字典”会把责任安错人。 */

/* 「详情」里那一整段（也是 `#identChip` 悬停里那一份）：自报字段 + 主机匹配 + 能力提示。
 * 档位只管**这里**铺开多少（屏幕上的 chip 永远只有结论）。返回 `sayBlock()` 的形状：
 * `text` = 当前档位下展开的那一段，`title` = 全量原文 + “这一档收起了几项”。 */

/* 悬停里那一份：**永远**给全量原文（结论 chip 很小，悬停是它的详情入口之一；
 * 另一个是「详情」按钮 —— 两个入口给的是**同一句话**，逐字一致）。 */

/* 「详情」那一行：**只有用户点了才进 DOM**（不点就一点都不占高度 —— P1 说的
 * “控制区高度膨胀”就死在这一行 hidden 上）。 */
function renderIdentDetail() {
  const host = $("identDetail");
  const button = $("identDetailBtn");
  if (!host || !button) return;
  const said = app.identDetailSay;
  const hasDetail = Boolean(said);
  const open = Boolean(app.identDetailOpen && hasDetail);
  button.hidden = !hasDetail;
  button.setAttribute("aria-expanded", open ? "true" : "false");
  button.textContent = "详情";
  host.hidden = !open;
  const skipped = app.replaySkip?.session;
  if (open && skipped) app.replaySkip.reported = true;
  $("identityExplanation").textContent = open
    ? [said.full, skipped && `本页已隔离旧会话 ${skipped} 的回放，可在离线诊断查看。`]
      .filter(Boolean).join(" · ")
    : "";
}

/* ：**这一屏**看的对象声明了“能不能解码”吗？
 *
 * 三屏看的不是同一个对象，所以判据要跟着屏幕走：
 *   ① 实时观察 —— 设备会话的能力（`observe.capabilities`，会话口径四项）；
 *   ② 离线诊断 —— 正在回看的那个会话（`manifest.capabilities`，同样是会话口径）；
 *   ③ 自动验证 —— **这一次 run** 自己声明的（`manifest.capabilities` 九项，需求 §2 的
 *      “历史 run 按其 manifest 中的能力回放”）；还没跑过时，退回“选中的固件所属装配”声明的。
 *
 * 返回值三态：`true` 支持 / `false` 明确不支持 / `null` **对方没声明**（页面不猜）。
 * ⚠️ 这里只回答能力，不回答原因 —— 原因由服务端对**那个对象**说的话（`decode.reason`）负责。 */
function screenDecodeCapability(observe) {
  const decide = (value) => (value === undefined || value === null ? null : value === true);
  if (app.mode === "offline") {
    const caps = ((app.review || {}).manifest || {}).capabilities || {};
    return decide(caps.decode);
  }
  if (app.mode === "live") {
    return decide(((observe || {}).capabilities || {}).decode);
  }
  const view = app.views.auto;
  if (view.viewing && view.capabilities) {
    const mine = decide(view.capabilities.decode);
    if (mine !== null) return mine;
  }
  const row = assemblyForFirmware(currentRunFirmware());
  return row ? decide((row.capabilities || {}).decode) : null;
}

/* 选中的固件 → 装配自述（`/api/state.platform.assemblies[]`，与设备卡同一个来源）。 */
function assemblyForFirmware(firmwareId) {
  if (!firmwareId) return null;
  return (app.platformAssemblies || []).find((row) => row.firmware_id === firmwareId) || null;
}

/* 解码窗口为什么空着：**把前置条件说出来**，而不是留一个空窗口让人猜。
 *
 * 用户问过："原始串口在输出，解码日志完全没动静，是应该有前置条件吗？"
 * 是有的，而且服务端把它们逐条写在 `decode.reason` 里：
 * 平台要声明 decode=supported、项目要有 token_domain、装配处要交进字典库与解码器，
 * 最后还要**精确命中字典**（知道设备是哪个 build：`INFO JSON` / `@PWINFO` 或明文横幅）。
 * 这里只转述服务端说的原因（+当前能不能触发），不自己编一套说法。 */

/* 屏幕上的两个**状态词**（用户口径 2026-10-12：“将长篇前置条件压缩为「未就绪」或「不适用」；
 * 详细原因进入详情或后台证据”）。
 * ⚠️ 「不适用」与「未就绪」不能混：前者是**这条路本来就不做**，后者是**还没到位** ——
 *    混了就会把“不做”读成“等等就好”（这是  那一族错的老毛病）。 */

/* 解码窗底那一句的**两个版本**：屏幕上按当前档位，title 里给全量。
 * ⚠️ 两个版本走**同一个实现**（只是档位不同），不另写一份“详细版”文案。 */

/* ：**当前这一屏看的固件**有没有解码能力（判据只有服务端的能力声明一条）。
 *
 * 两个来源，因为三屏看的不是同一份固件：
 *   ① 实时观察屏：会话快照的 `observe.capabilities`（观察目标自己声明的那一份）；
 *   ② 自动验证 / 离线屏：`#runFirmware` 选中的那一份 ⇒ 去 catalog 里查它所属目标的能力声明。
 * ⚠️ 页面**不推断原因**（是没装字典、还是固件根本没编 Token 日志）：那是服务端能力声明的
 *    职责，页面只转述。
 * ⚠️ catalog 里的能力形态兼容两种（`{capabilities:{decode}}` 与包一层 `declared`）：
 *    证据格式将来加了包装层也不该让这一句静默失效。 */
function currentRunFirmware() {
  return ($("runFirmware") || {}).value || "";
}

/* （口径：用户 2026-10-08 定）：解码窗**默认收成标签**，
 * 只有拿到"这一路支持解码 + 本地确实有字典"之后才自动展开。
 *
 * ⚠️ 为什么反过来做（默认收）比"默认展开、发现不支持再收"好：
 *    ① 默认值就是**初始状态**，第一次画屏幕时它已经是"收起" ⇒ 一定画得对；
 *       反过来那条路要等"状态发生变化"才重画，实测踩到"状态早已是 true、屏幕还是展开"
 *       （`localStorage` 里记着 true，而 `data-collapsed` 是 `"0"`）；
 *    ② 不需要纠结"什么时候表态" —— "没就绪就收着"本身就是一个稳定状态。
 * ⚠️ 判据只有服务端说的两件事：`capabilities.decode`（支持吗）与 `decode.ready`
 *    （字典到位、正在解码）。页面**不自己推断**有没有字典。
 * ⚠️ 只在**翻转**时动手（`app.decodeRailFor` 记住上次那个布尔）：同一个状态下每轮轮询
 *    都施加的话，用户手动展开的窗会被反复收回去。 */

function applyDecodeRailDefault(observe) {
  const ready = decodeReadyToShow(observe);
  /* 需求 §4（MULTIOBS-001，2026-11-15 冻结）：**解码日志默认折叠** ——
   * 有解码内容也不再自动拨开（旧口径是“能解码就展开”）。用户自己展开过（`layoutTouched`
   * 记了它）就不再插手；他自己收回去也照旧不插手。 */
  const touched = Boolean(paneTouched("decoded"));
  const target = ready && touched;
  if (app.decodeRailFor === target) return;
  app.decodeRailFor = target;
  if (target) expandPane(attachedLog, "decoded");
  else collapsePane(attachedLog, "decoded");
  // ⚠️ 补一下强制重画：`collapsePane` / `expandPane` 只写状态，若屏幕与状态的脱节
  //    已经存在（例如从 prefs 读回来、而初始化那一刻没画），这一下能把屏幕拉正。
  // ⚠️ 它**不是**“值没变就不重画”的补救（那句推测已被推翻）：这一行的用处是
  //    拉正“已有脱节”，而不是制造变化。
  applyRowLayout(attachedLog);
}

/* 同一条信息也画在解码窗口里（观察条上那一行在屏幕很上面，正在看这个窗口的人看不见）。 */
function renderDecodeWhy(observe) {
  const host = $("why-decoded");
  if (!host) return;
  const said = decodeWhySay(observe);
  const text = said.text;
  host.textContent = text;
  host.hidden = !text;
  // 档位收起来的那半句挂在 title 上（悬停即见全量）。
  host.title = sayTitle(said);
  // 这一条是高矮会变的（开始解码后它就消失）：重算一次底部占用，正文才能把高度拿回来。
  if (typeof applyDock === "function") applyDock();
}

/* 这一步还**没有**的能力，直接由服务端的能力声明派生（不是这里硬编码的承诺）。 */


/* 当前（或最近一次）会话：下载链接与窗口内容都靠它。
 * 会话结束后回退到 `last`：刚采到的证据不应该因为点了“断开”就下载不了。 */
function evidenceSession(observe) {
  const snapshot = observe || app.observe;
  if (!snapshot) return null;
  if (snapshot.session && snapshot.session.session_id) return snapshot.session;
  return snapshot.last && snapshot.last.session_id ? snapshot.last : null;
}

/* 会话里四个窗口各自对应哪个文件（tool / decoded 不是会话文件，见注释）。
 * ⚠️ 会话目录里没有 `tool.log`（主机侧说明不落盘），`decoded.log` 要等实时解码；
 * 所以这两个窗口指向最能解释自己的那一份，而不是留一个点不动的链接。 */

/* 会话证据的下载目标（纯函数）。
 *
 * ⚠️ 判据是"**这个会话里到底有没有那个文件**"，不是"此刻在不在解码"：
 * 会话结束后解码已经停了（`decode.ready=false`），但文件就在那里 —— 拿运行状态去决定
 * 链接，会让刚采到的证据在断开那一刻变成"点不动"（真机验收当场遇到）。
 * 所以：正在观察时看 `decode.ready`，看历史会话时看会话自己的计数（`decoded_lines`）。
 *
 * 没解码时也不要指向一个不存在的文件：
 *  - `decoded.log` 不存在 ⇒ 不给下载，标题里说清原因（字典没命中 / 还没查身份）；
 *  - `app_events.jsonl` 不存在 ⇒ 「结构化事件」窗口改指 `io_events.jsonl`（那一定存在）。
 */

/* 实时观察开始：四个窗口清空成“这一次会话”的内容。
 * ⚠️ 必须清空：否则窗口里会留着上一次 run 的历史行，而新来的行是这次会话的 ——
 * 两种证据混在同一个窗口里，看的人分不清哪一行属于哪一次。
 * ⚠️ 这里**不**写“会话开始”那行字：服务端已经在事件流里说过一次（`observe._say`），
 * 两边都写会让工具窗口里出现两条几乎一样的话（真机验收时看到的）。
 * 清除发生在本帧，服务端那行随后到达 —— 顺序正好是先清后写。 */
function startLiveWindows() {
  /* 这一次会话的行归**实时观察**那一份（）：
   * 就算用户此刻在看离线包/自动验证，这些行也只进实时那一份的模型 ——
   * “一边把实时观察存下来、一边分析离线包”就是这一条。 */
  app.receivingMode = "live";
  const view = app.views.live;
  resetTerminal();      // 按键队列与“哪个窗口拿着键盘”都属于“这一次会话”，不混上一轮
  view.viewing = null;  // 下载链接改指向会话证据（见 updateLogIndicators）
  view.review = null;   // 这一屏是**这次会话**的，不再是在回看某一次历史会话
  /* ⚠️ 断言/指标/恐慌那几个**面板**不再在这里清空（）：它们是“最近一次 run 的”，
   * 属于自动验证那一屏 —— 开始一次实时观察不该把上一轮 run 的结果抹掉（反过来也一样）。 */
}

/* 实时观察的「目标」= **服务端算好的身份匹配结论**（ / D9，需求 §9.1）。
 *
 * 用户只选通信口：固件由服务端按这张卡片的**实测身份**唯一匹配 firmware profile，
 * 唯一命中就自动采用；零匹配 / 多匹配必须阻塞并说明原因。所以页面**不挑固件**：
 * 这里只把服务端的结论（`/api/state.sniff.last.cards[].match`）读出来，再去
 * `observe.targets` 里取那一份的标签 —— 一个字符串都不自己比。
 *
 * ⚠️ 卡片上的「可用固件 N 份」（`compatible_firmwares`）回答的是**另一个**问题：
 * “这一份能不能用在它上面”（含“覆盖同板另一份固件”这种**烧录**路径）。
 * 同一块板上跑着 RT-Thread 时，裸机那份也 `allowed=true`（一烧就把它换掉），
 * 但它**不是**“设备此刻跑的那一份” —— 观察组合、解码能力与受控用例目录都只能按
 * 真命中的那一份装配（ 就是拿错了这一份）。
 */

/* 实时观察的“选哪一份固件”（W5）：一个 firmware 一条链 —— 换了它，设备登记、字典、
 * 解码器、身份规则与能力表一起换（服务端按 firmware 分派会话）。
 * ⚠️ 这里**只换选中项**：不连接、不打开串口、不发字节。
 * ⚠️ 能力是**逐路**声明的：不做“拿参考目标的能力套所有板子”那种事 ——
 * 所以选项上直接写清这一路有没有解码 / 身份，而不是等用户点了才发现不支持。 */
/* 磁盘保护线（需求 §8 D2）：**这一屏要说的事实只有两件** —— 本次联合会话的证据占多少、
   采集卷还剩多少；到线了再说一句“会提醒 / 已经不收”。读不到剩余空间就如实写“读不到”
   （**不知道不等于充足**，这与服务端的 `unknown` 是一句话）。 */
function diskSay(disk) {
  if (!disk || typeof disk !== "object") return "";
  const gib = Number(disk.gib) || 1024 ** 3;
  const size = (bytes) => {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value < 0) return "";
    if (value >= gib) return `${(value / gib).toFixed(2)} GiB`;
    if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
    if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
    return `${value} B`;
  };
  const used = size(disk.used_bytes);
  const free = disk.free_bytes === null || disk.free_bytes === undefined
    ? "读不到"
    : (size(disk.free_bytes) || "读不到");
  const level = String(disk.level || "");
  const tail = level === "stop"
    ? " · 已停止采集（低于 1 GiB）"
    : level === "warn" ? " · 低于 2 GiB" : "";
  return `证据占用 ${used || "0 B"} · 卷剩余 ${free}${tail}`;
}

function renderDiskLine(observe) {
  const host = $("diskLine");
  if (!host) return;
  /* ⚠️ 只有状态轮询那份载荷带 `disk`（SSE 的观察帧不带）。记忆最近一次拿到的读数，
     否则下一轮 SSE 重绘就会把这一行抹成“隐藏”——那是“看不见”，不是“没有”。 */
  if (observe && observe.disk) app.disk = observe.disk;
  const disk = (observe && observe.disk) || app.disk || null;
  const text = diskSay(disk);
  const warning = $("diskWarning");
  const diskAlert = { warn: "磁盘空间不足", stop: "磁盘已达停采阈值", unknown: "磁盘余量未知" }[disk?.level];
  warning.hidden = !diskAlert;
  warning.textContent = diskAlert || "";
  warning.title = text || "";
  warning.dataset.kind = disk?.level === "stop" ? "fail" : "warn";
  if (!text) {
    host.hidden = true;
    host.textContent = "";
    host.removeAttribute("data-level");
    host.removeAttribute("title");
    return;
  }
  host.hidden = false;
  host.textContent = text;
  const level = String((disk && disk.level) || "");
  if (level) host.dataset.level = level;
  else host.removeAttribute("data-level");
  host.title = [
    "本次联合会话全部成员证据的占用（只统计正在跑的那几路）",
    "卷剩余低于 2 GiB 提醒；低于 1 GiB 停止全部实时观察采集并收尾（证据保留）",
    (disk && disk.stop_reason) || "",
  ].filter(Boolean).join("\n");
  renderSegmentLine(observe);
}

/* 连接段（需求 §8 D1 v1）：这一路**最近几次打开串口**的结果，含被拒绝的那几次。
 *
 * ⚠️ 只报“几次成功 / 几次没连上 + 最后一次为什么”，逐条的细节进悬停：
 * 屏幕上多铺几行会把真正要看的状态挤走，而“为什么没连上”恰恰在悬停里最好查。
 * 一段都没有（还没连过）时整行隐藏 —— 单设备首次打开的界面与以前逐像素相同。
 */
function segmentSay(rows) {
  const list = Array.isArray(rows) ? rows.filter((row) => row && typeof row === "object") : [];
  if (!list.length) return "";
  const ok = list.filter((row) => row.ok === true).length;
  const bad = list.length - ok;
  const last = list[list.length - 1];
  if (last.ok === true) {
    const how = String(last.how || "") === "reconnect" ? "重连" : "连接";
    return `连接段：最近 ${list.length} 次 · 成功 ${ok} 次${bad ? `、没连上 ${bad} 次` : ""} · 最近一次${how}成功`;
  }
  return `连接段：最近 ${list.length} 次 · 成功 ${ok} 次、没连上 ${bad} 次 · 最近一次没连上`;
}

function renderSegmentLine(observe) {
  const host = $("segmentLine");
  if (!host) return;
  const rows = observe && observe.segments;
  if (Array.isArray(rows)) app.segments = rows;
  const list = Array.isArray(rows) ? rows : (Array.isArray(app.segments) ? app.segments : []);
  const text = segmentSay(list);
  if (!text) {
    host.hidden = true;
    host.textContent = "";
    host.removeAttribute("data-last");
    host.removeAttribute("title");
    return;
  }
  host.hidden = false;
  host.textContent = text;
  const last = list[list.length - 1] || {};
  if (last.ok === true) host.dataset.last = "ok";
  else host.dataset.last = "failed";
  host.title = list.slice(-6).reverse().map((row) => {
    const when = String(row.at || "");
    const port = String(row.port || "") || "（未打开）";
    if (row.ok === true) return `${when} ${port} ${row.baud || ""} 打开成功`;
    return `${when} ${port} 没连上：${String(row.reason || "")}`;
  }).join("\n");
}

/* 逐设备清单（MULTIOBS-001 / M4）：**看得见 + 能切看**，但不做连接控制。
 *
 * 少于两路（含“一台都没在跑”）时整块隐藏 —— 单设备的界面与以前逐像素相同。
 * 行里只放“这一路是谁、什么状态”；收发字节与实例号进悬停（屏幕不铺开）。
 * 每行是一个 **tab**（`role=tab` + `aria-selected`，方向键切换、Home/End 到两头）：
 * 点一下（或按方向键）= 让**页面改看那一路**（只换指向：不连、不断、不碰串口）；
 * 行尾那枚 ✕ = **只断开这一路**（不连坐其它路），它不是 tab 的一部分。
 *
 * ⚠️ 重画会换掉这些节点，所以重画前记下“焦点本来在哪个 tab 上”，画完再放回去 ——
 * 否则用键盘切一次就把焦点丢了（读屏器会从头开始念）。
 */
function renderInstanceList(observe) {
  const host = $("observeInstances");
  if (!host) return;
  const rows = instanceList(observe);
  const focused = instanceId(observe);
  // 标签和正文都要处理 2→1→0。即使隐藏标签也不能跳过工作区切换。
  renderDeviceStages(rows, focused);
  if (rows.length < 2) {
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  host.hidden = false;
  const active = document.activeElement;
  const keepTab = active && active.closest && active.closest(".observe-instance")
    ? String(active.dataset.instanceId || "")
    : "";
  const fragment = document.createDocumentFragment();
  for (const row of rows) {
    const item = document.createElement("span");
    item.className = "observe-instance-row";
    item.dataset.instanceId = row.id;
    const line = document.createElement("button");
    line.type = "button";
    line.className = "observe-instance";
    line.dataset.instanceId = row.id;
    line.dataset.holding = row.holding ? "1" : "0";
    line.setAttribute("role", "tab");
    const current = Boolean(focused) && row.id === focused;
    line.dataset.focused = current ? "1" : "0";
    line.setAttribute("aria-selected", current ? "true" : "false");
    // roving tabindex：Tab 键只停在“正在看的那一路”上，其余靠方向键（浏览器与读屏器的惯例）。
    line.tabIndex = current ? 0 : -1;
    // 只知道页面保留的最近一段，不能把缓存长度说成整个会话的总行数。
    const mine = (app.instanceLines && app.instanceLines[row.id]) || [];
    line.textContent = row.stateCode === "release_failed" ? row.label + " · " + row.state : row.label;
    if (mine.length) {
      const count = document.createElement("span");
      count.className = "observe-instance-count";
      count.textContent = ` · 近 ${mine.length} 行`;
      line.appendChild(count);
    }
    line.setAttribute("aria-label", `${line.textContent} · ${row.state || "未知"}`);
    line.title = [
      row.label,
      row.state,
      mine.length ? `页面缓存 ${mine.length} 行` : "",
      `RX ${row.rx} B / TX ${row.tx} B`,
    ]
      .filter((part) => String(part || "").trim())
      .join(" · ");
    item.appendChild(line);
    const stop = document.createElement("button");
    stop.type = "button";
    stop.className = "observe-instance-stop";
    stop.dataset.instanceId = row.id;
    stop.textContent = "✕";
    stop.title = `断开 ${row.label}`;
    stop.setAttribute("aria-label", stop.title);
    item.appendChild(stop);
    fragment.appendChild(item);
  }
  host.replaceChildren(fragment);
  if (keepTab) {
    const again = host.querySelector(`.observe-instance[data-instance-id="${keepTab}"]`);
    if (again) again.focus({ preventScroll: true });
  }
  wireInstanceList(host);
}

/* 设备容器的列数：每台至少 `STAGE_MIN_W` 宽才放得下一个能读的三窗容器。
 * ⚠️ 先定“最多能塞几列”，再从**行数**反推列数 —— 4 台在 866 px 下能塞 3 列，
 *    但 3+1 会让第 4 台孤零零占一整行（同一页里宽度差三倍）；反推成 2×2 才是稳的。 */
const STAGE_MIN_W = 320;
const STAGE_GAP = 8;
function stageColumnCount(host, count) {
  const width = (host && host.clientWidth) || (host && host.parentElement && host.parentElement.clientWidth) || 0;
  const fit = Math.max(1, Math.floor((width + STAGE_GAP) / (STAGE_MIN_W + STAGE_GAP)));
  const maxCols = Math.max(1, Math.min(count, fit));
  const rows = Math.max(1, Math.ceil(count / maxCols));
  return Math.max(1, Math.ceil(count / rows));
}

/* 每设备一个容器（MULTIOBS-001 / M3b-14，新 §4 契约）。
 *
 * **每台设备一份常驻工作区**：不管聚焦哪一台，容器与它里面的窗口都不搬家
 *（需求 §4：聚焦只改变布局与可见范围，不能搬运唯一一套全局窗口来冒充各设备工作区）。
 * 单设备时用页面原本那一份工作区（`#logGrid`，与基线一致）；两路以上时把它**收起来但不搬动**，
 * 每一路都用**同一套代码**建起自己那份（另一份 DOM + 另一个 store）。 */
function renderDeviceStages(rows, focused) {
  const host = $("deviceStages");
  const grid = $("logGrid");
  if (!host || !grid) return;
  // 轮询与模式切换共用这条路径。后台保留各路日志和草稿，主窗口展示当前历史证据。
  const parallel = app.mode === "live" && rows.length >= 2;
  if (grid.hidden !== parallel) app.readingEngaged = false;
  if (!parallel) host.style.removeProperty("--stage-reading-offset");
  host.hidden = !parallel;
  grid.hidden = parallel;
  if (rows.length < 2) {
    host.replaceChildren();
    host.removeAttribute("data-signature");
    if (grid.parentElement !== host.parentElement) host.insertAdjacentElement("afterend", grid);
    return;
  }
  if (!parallel) return;
  /* 等宽铺网格（用户 2026-11-18：「第 4 台比谁都宽」）：列数由“每台至少能读多窄”算，
     且**不留横单**—— 4 台排 2×2 而不是 3+1。窗口宽度变了下一轮刷新（2 s）就会跟上。 */
  host.style.setProperty("--stage-cols", String(stageColumnCount(host, rows.length)));
  /* ⚠️ 多设备时主工作区只是**收起来**：DOM 父子关系保持不变（判据就盯这一条）。 */
  const signature = rows.map((row) => `${row.id}:${row.label}:${row.state}`).join("|");
  if (host.dataset.signature !== signature) {
    host.textContent = "";
    for (const row of rows) {
      const stage = document.createElement("section");
      stage.className = "device-stage";
      stage.dataset.instanceId = row.id;
      const head = document.createElement("div");
      head.className = "device-stage-head";
      head.textContent = `${row.label} · ${row.state || "未知"}`;
      const body = document.createElement("div");
      body.className = "device-stage-body";
      stage.appendChild(head);
      stage.appendChild(body);
      host.appendChild(stage);
    }
    host.dataset.signature = signature;
  }
  for (const stage of host.querySelectorAll(".device-stage")) {
    const mine = Boolean(focused) && stage.dataset.instanceId === focused;
    stage.dataset.focused = mine ? "1" : "0";
    /* 并排时其他设备也看得见（需求 §4：双设备并排时两套三子窗同时可见）——
       聚焦只做标记，不再把其他容器 `aria-hidden` 掉。 */
    stage.setAttribute("aria-hidden", "false");
    const body = stage.querySelector(".device-stage-body");
    if (!body) continue;
    /* ⚠️ 这里**什么都不清**：每 2 s 一次的无条件 `replaceChildren()` 会把整份工作区连根摘掉
       再挂回去 —— 焦点（命令输入框正在打字）、`scrollTop`、选区全丢，用户表现为
       “回显很慢/敲了没反应”（2026-11-22 实测：焦点在输入框里按 Enter，第一下发出去了，
       第二、三下落在 BODY 上，`tx` 只涨 1）。要不要清由下面那条**有守卫**的分支决定。 */
    /* 并排（需求 §4）：非聚焦的那一路也**看得见它自己的行**——把同一套窗口克隆进它自己的
       容器（另一份 DOM + 另一份 store，行仍走同一个渲染器）。表单类控件在克隆时已经被剥掉，
       所以不会跟主工作区的输入框/菜单打打。 */
    const routeId = String(stage.dataset.instanceId || "");
    const row = rows.find((one) => one.id === routeId) || null;
    const buffer = (app.instanceLines && app.instanceLines[routeId]) || [];
    try {
      /* ⚠️ 容器每 2 s 重画：**已经把这一份工作区放在里面时不要再 `replaceChildren`** ——
         把根节点摘下来再挂回去，`.log-lines` 的 `scrollTop` 会归零，
         于是“用户每滚到下面就被拽回最上面”（2026-11-18 实测：手动滚到 6940，1.2 s 后又是 0）。
         行由**事件**逐条喂进来（`pushInstanceLine`），不再靠这里的快照重推。 */
      if (!body.querySelector(`[data-workspace="inst-${routeId}"]`)) body.replaceChildren();
      mountRouteWorkspace(grid, `inst-${routeId}`, body);
      /* 只给**刚立起来**的那一份做一次回填（`app.instanceLines` 只留了最近 400 行）。
         之后新到的行走 SSE 事件那一路径 —— 与主工作区同一套 `settle`/贴尾规则。 */
      if (body.dataset.backfilled !== "1") {
        syncRouteLines(`inst-${routeId}`, "raw", buffer);
        body.dataset.backfilled = "1";
      }
      /* 证据归属（需求 §4）：这一份工作区的下载链接要指向**这一路自己**的会话；
         同时告诉它这一路的口与连没连上（键盘接管与发送靠这两项）。 */
      evidenceRouteWorkspace(
        `inst-${routeId}`,
        row && row.session ? { session_id: String(row.session) } : null,
      );
      routeWorkspace(`inst-${routeId}`, {
        instance_id: routeId,
        session: row && row.session ? { session_id: row.session, port: row.port, opens: row.opens } : null,
        state: row ? String(row.stateCode || "") : "",
        port: row ? String(row.port || "") : "",
      });
    } catch (error) {
      const hint = document.createElement("div");
      hint.className = "device-stage-hint";
      hint.textContent = `这一路的窗口没立起来：${(error && error.message) || error}`;
      body.replaceChildren(hint);
    }
  }
}

/* 清单只绑一次委托：每 2 s 都会重画，逐行绑监听会越积越多。 */
function wireInstanceList(host) {
  if (host.dataset.wired === "1") return;
  host.dataset.wired = "1";
  host.addEventListener("click", (event) => {
    const target = event.target;
    if (!target || !target.closest) return;
    const stop = target.closest(".observe-instance-stop");
    if (stop && host.contains(stop)) {
      const stopId = String(stop.dataset.instanceId || "");
      if (stopId) stopInstance(stopId);
      return;
    }
    const line = target.closest(".observe-instance");
    if (!line || !host.contains(line)) return;
    const wanted = String(line.dataset.instanceId || "");
    if (!wanted || wanted === instanceId(app.observe)) return;
    focusInstance(wanted);
  });
  /* 方向键 / Home / End：走到哪个 tab 就切看哪一路（tablist 的“自动激活”惯例）。
   * 这里只认位置变更那几个键，其余键一个字都不拦（Tab、Esc、输入都照旧）。 */
  host.addEventListener("keydown", (event) => {
    const moved = ["ArrowLeft", "ArrowRight", "Home", "End"];
    if (!moved.includes(event.key)) return;
    const tabs = Array.from(host.querySelectorAll(".observe-instance"));
    const index = tabs.indexOf(event.target);
    if (index < 0 || tabs.length < 2) return;
    event.preventDefault();
    let next = index;
    if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "Home") next = 0;
    else next = tabs.length - 1;
    const target = tabs[next];
    if (!target) return;
    target.focus({ preventScroll: true });
    const wanted = String(target.dataset.instanceId || "");
    if (wanted && wanted !== instanceId(app.observe)) focusInstance(wanted);
  });
}

/* 切看那一路：服务端只换默认指向（不碰串口），页面拿返回的快照重画。
 * 失败就把服务端那句话原样说出来 —— 不自己编“切看成功了”。 */
async function focusInstance(wanted) {
  try {
    const payload = await postJson("/api/observe/focus", { instance_id: wanted });
    const next = (payload && payload.observe) || null;
    if (next) renderObserve(next);
  } catch (error) {
    showMessage(`切看这一路失败：${(error && error.message) || error}`, "fail", "observe");
  }
}

/* 只断开清单里的这一路（多设备时的“单路收口”）。不论断开的是不是页面正在看的那一路，
 * 都拿服务端返回的快照重画 —— 默认指向由服务端补回，页面不自己挑。 */
async function stopInstance(wanted) {
  try {
    const payload = await postJson("/api/observe/disconnect", {
      instance_id: wanted,
      reason: "页面上断开这一路",
    });
    const next = (payload && payload.observe) || null;
    if (next) renderObserve(next);
  } catch (error) {
    showMessage(`断开这一路失败：${(error && error.message) || error}`, "fail", "observe");
  }
}

function renderObserveTargets(observe) {
  const select = $("observeFirmware");
  if (!select) return;
  const all = (observe && observe.targets) || [];
  const card = selectedSniffCard();
  const combo = observeCombination(card, all);
  app.observeCombo = combo;
  const rows = combo.rows;
  const field = $("observeTargetField");
  const note = $("observeTargetNote");
  /* 用户口径（2026-10-12）：**「目标」这一项不再显示**（`field.hidden = true`）。
   *  · 没选设备时同样不问：连都连不了，列一堆本机登记的固件只是噪音；
   *  · 选了设备时它由服务端按身份匹配出来（D9），唯一命中就什么都不说。
   * 这个 select 留在 DOM 里只为把**服务端的结论**写出来：`chain`（连接按钮判「这一路有没有
   * 观察链」）与标题都从它取值。 */
  if (field) field.hidden = true;
  // ⚠️ 说明那一格**不删**：零匹配 / 多匹配时它是「为什么连接按钮是灰的」的答案
  //    （唯一命中时不说话 —— 那是用户口径里被删掉的那类句子）。
  if (note) {
    note.hidden = !combo.note;
    note.textContent = combo.note || "";
    note.title = note.textContent;
    note.dataset.kind = combo.note ? "fail" : "";
  }
  const signature = `${combo.state}|${rows.map((row) => `${row.firmware_id}:${row.label}`).join("|")}`;
  if (select.dataset.signature !== signature) {
    select.textContent = "";
    for (const row of rows) {
      const caps = row.capabilities || {};
      const missing = [];
      if (caps.decode === false) missing.push("无解码");
      if (caps.identity === false) missing.push("无身份握手");
      const node = document.createElement("option");
      node.value = row.firmware_id;
      node.dataset.firmwareId = row.firmware_id;
      node.textContent = `${row.label}${missing.length ? `（${missing.join("、")}）` : ""}`;
      node.title = [
        `${row.label}`,
        `目标 ${row.target_id || "?"} · 设备 ${row.device_key || "?"}`,
        `平台 ${row.platform || "?"} · 项目包 ${row.project || "?"}`,
        `能力：${["send", "identity", "decode", "evidence"]
          .map((name) => `${name}=${caps[name] === undefined ? "未声明" : caps[name] ? "支持" : "不支持"}`)
          .join(" ")}`,
        row.note || "",
      ].filter(Boolean).join("\n");
      select.appendChild(node);
    }
    select.dataset.signature = signature;
  }
  /* 写进去的**只有**服务端匹配到的那一份（唯一命中才有值；零/多匹配时是空 ⇒
   * `chain` 为空 ⇒ 连接按钮禁用，理由在说明那一格与按钮 `title` 上）。
   * ⚠️ 不再退到“上一次选的那份”或“列表第一份” —— 那正是 §9.1 要拆掉的“页面自己猜”。 */
  select.value = combo.firmware_id;
}

/* 状态一变就说一次（SSE 与 2 s 轮询都会走到这里，所以两边只会各说一次）。 */
/* 「要不要为此说一句」是个**纯判断**（用户口径 2026-10-12）：**只在出问题时说**。
 *
 * - 连上了不必通报 —— 状态行已经写着「已连接 · COM<n>」，右边那行还有波特率/时长/io 计数；
 * - 正常断开也不必通报（用户口径 2026-10-12 晚）—— 状态行就是「未连接」，
 *   会话那几个数（RX/TX/证据目录）在悬停与「历史观察」里都能查；
 * - 只有**故障**才弹那一行：打不开 / 串口不在了 / 被别的模式占着 —— 那是“现在不能用了”。
 *
 * ⚠️ 一个事实都没删：服务端那句 `observe.detail`（含“打开时未写 dtr/rts，设备没有被复位”、
 * 断开时的会话小结）现在挂在状态行的悬停上（`#observeState.title`，见 `renderObserve`）。 */

/**
 * 「身份未识别，已进入原始串口模式」（用户口径 2026-10-13）。
 *
 * ⚠️ 这句话是**服务端**给的（`observe.transparent_reason`，就一个常量），页面只负责
 *    在有需要时说一遍 —— 服务端那边它也是受控用例“不适用”的理由，两处同一个来源。
 * ⚠️ 它说的是**眼前这件事**（连上了、按原始串口工作），不是“故障”，所以走 warn。
 * ⚠️ 位置只此一处：受控用例那一格屏幕上只说「不适用」（完整那句在它的悬停里）。
 */

/* 写出那一句：**每次状态变化都写**（包括空串）—— 连接/断开都把上一轮留下的
 * “打开失败…”收掉，否则屏幕上会挂着一条已经不成立的话。 */
function notifyObserve(observe) {
  const notice = observeNotice(observe);
  showMessage(notice.text, notice.kind, "observe");
}


/* 模型回归要能摆出“现在跑的是哪一次会话”（那道闸的依据）：只动这两个字段，
 * 不跑 `renderObserve` 那一堆 DOM 工作 —— 判据要的是路由，不是重画。 */
function markObserveSession(sessionId) {
  app.observe = sessionId ? { session: { session_id: sessionId } } : null;
  app.observeSeen = true;
}

function clearObserveSession() {
  app.observe = null;
  app.observeSeen = false;
}

/* 状态句的档位（页面上没有控件）：`seedSayLevel` 只落值（`boot()` 用，不重画），
 * `setSayLevel` 落值并按需重画那几句状态句。两条路都只改内存，不取数、不碰证据。 */
function seedSayLevel(id) {
  app.sayLevel = id;
}

function setSayLevel(id) {
  if (!SAY_LEVEL_IDS.includes(id)) return sayLevel();
  app.sayLevel = id;
  if (app.observe) renderObserve(app.observe);
  renderDecodeWhy(app.observe);
  return id;
}

    return Object.freeze({
      loadSayLevel, sayLevel, sayLevelRow, observeStatSay, observeStatCompact, renderIdentDetail,
      screenDecodeCapability, assemblyForFirmware, currentRunFirmware, applyDecodeRailDefault,
      renderDecodeWhy, evidenceSession, startLiveWindows, renderObserveTargets, notifyObserve,
      renderInstanceList, renderDeviceStages, renderDiskLine, diskSay, renderSegmentLine, segmentSay,
      markObserveSession, clearObserveSession, seedSayLevel, setSayLevel,
    });
  }

  global.PWFeatureObserveScreen = Object.freeze({ createObserveScreenFeature });
})(globalThis);
