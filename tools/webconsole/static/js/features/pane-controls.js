/* 工作台控件：每个窗口自己那一套控件（未读药丸、暂停、跳尾、下载、统计、筛选行状态）。
 *
 * ⚠️ 这里**不做任何跨窗口的读写**：一个窗口的状态变化不允许影响另外三个。
 *    “不在眼前的那一份”连 DOM 引用都未必拿得到（一份 DOM、三份模型）⇒ 先问 `isAttached()`。
 * ⚠️ 统计行给**结论**（短句），完整那一行挂 `title`；两者都由 `statParts()` 算出来。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createPaneControlsFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createPaneControlsFeature(deps) {
    const { dom, state, models, hooks } = deps;
    const $ = dom;
    const app = state;
    const {
      SOURCE_BY_ID, SOURCE_IDS, SOURCE_LABEL, SPLIT_MAX, SPLIT_MIN, byteText, compileExclude,
      compileQuery, excludeActive, excludedCount, sessionEvidenceLink, totalHits, windowNote,
    } = models;
    const {
      evidenceSession, foldGain, isAttached, renderBundleEntry, stageIndicators, statParts, terminalOn,
    } = hooks;

/* ------------------------------------------------------------ 工作台控件 */
/* 每个窗口自己一套控件：未读药丸、暂停、跳尾、下载、统计。
 * 这里**不做任何跨窗口的读写** —— 一个窗口的状态变化不允许影响另外三个。 */
function updateLogIndicators(store) {
  // 不在眼前的那一份不许碰 DOM（它连 DOM 引用都未必拿得到 —— 一份 DOM、三份模型）。
  if (!isAttached(store)) return;
  // 收起一个窗口的筛选行 = 给**所有**窗口的日志区多留一截高度（它们等高，所以是一起变高）。
  const foldedCount = SOURCE_IDS.filter((id) => store.sources[id].view.folded).length;
  const gain = `${Math.round(foldedCount * app.foldStep)}px`;
  /* ⚠️ 这个 CSS 变量是**主工作区**的布局输入。多设备并排时每份工作区都有自己的 store，
     所以要“写页面根”这件事抽成 hook：默认实现写页面根，额外工作区传空实现
     （它们的折叠只作用于自己那份 DOM，不能拨动主工作区的高度）。 */
  foldGain(gain, foldedCount);
    // 工作区那一栏的“收起/展开筛选行”：四个都收起时才换成“展开”。
  const foldAllBtn = $("foldAll");
  if (foldAllBtn) {
    const allFolded = foldedCount === SOURCE_IDS.length;
    foldAllBtn.textContent = allFolded ? "展开筛选行" : "收起筛选行";
    foldAllBtn.setAttribute("aria-pressed", foldedCount ? "true" : "false");
    foldAllBtn.title = allFolded
      ? "把五个窗口的搜索/筛选行都展开（也可以逐窗点文件名旁的 ▸，或按 Alt+F）"
      : `把五个窗口的搜索/筛选行都收起：条件仍然生效，省下的高度分给五份日志（当前已收起 ${foldedCount} 个）。`
        + "也可以逐窗点文件名旁的 ▾，或按 Alt+F 只收当前窗口";
  }
  // 标签条：能点、能 Tab 到、按 Enter 展开；标题里说清楚单击/双击各做什么。
  // ⚠️ 用户口径（2026-10-17）：「分栏」按钮与它的菜单已删 —— 展开几个只靠双击工具条收/展、
  //    拖分隔条改宽度（拖到最窄收成标签）、双击标签全部展开。这里不再回写任何分栏徽标。
  for (const id of SOURCE_IDS) {
    const source = store.sources[id];
    if (!source || !source.pane) continue;
    const pane = source.pane;
    const rail = pane.dataset.collapsed === "1";
    pane.setAttribute("aria-expanded", rail ? "false" : "true");
    const titleEl = pane.querySelector(".pane-title");
    if (titleEl) {
      titleEl.title = `${SOURCE_BY_ID[id] ? SOURCE_BY_ID[id].hint : ""} · 双击这一行可把这一窗收成标签`;
    }
    if (rail) {
      pane.setAttribute("role", "button");
      pane.setAttribute("tabindex", "0");
      pane.setAttribute("aria-label", `${SOURCE_LABEL[id]}：已收成标签，按 Enter 展开`);
      pane.title = `${SOURCE_LABEL[id]} 已收成标签：单击展开，双击把五个窗口恢复成等宽`;
    } else {
      pane.removeAttribute("role");
      pane.removeAttribute("tabindex");
      pane.removeAttribute("aria-label");
      pane.title = "";
    }
  }
  document.querySelectorAll(".split-bar").forEach((bar) => {
    bar.setAttribute("aria-valuemin", String(Math.round(SPLIT_MIN * 100)));
    bar.setAttribute("aria-valuemax", String(Math.round(SPLIT_MAX * 100)));
  });
  for (const id of SOURCE_IDS) {
    const source = store.sources[id];
    // 这一窗是**卡片**（不是行流）：行级指示器（“N 行”/命中计数）由卡片自己数，
    // 这里只更新它与别的窗口共有的那几个（暂停/药丸/折叠/全屏）。
    const cardsPane = Boolean(SOURCE_BY_ID[id].cards);
    if (source.pane) source.pane.dataset.paused = source.paused ? "1" : "0";
    // “当前窗口”只是一层视觉标记（哪个窗口在看）：不影响任何行为，也不影响证据。
    if (source.pane) {
      const active = app.lastPane === id ? "1" : "0";
      if (source.pane.dataset.active !== active) source.pane.dataset.active = active;
      source.pane.setAttribute("aria-current", active === "1" ? "true" : "false");
    }

    if (source.pauseBtn) {
      source.pauseBtn.setAttribute("aria-pressed", source.paused ? "true" : "false");
      source.pauseBtn.textContent = source.paused ? "继续" : "暂停";
      source.pauseBtn.title = cardsPane
        ? (source.paused
            ? "这一窗已冻结：阶段事件照旧在收（一个都不丢）。点“继续”补上冻结期间到达的阶段"
            : "只冻结这一窗的画面：阶段事件照旧在收。冻结期间到达的阶段记在右下角的药丸上，恢复时补齐")
        : (source.paused
            ? "这个窗口已冻结：SSE、串口采集与证据落盘仍在继续。点击后补齐新内容并回到最新"
            : "只冻结这个窗口：采集与证据落盘继续。暂停期间到达的行一行都不会丢，恢复时按原顺序补齐");
    }

    // 【向前加载】（L3）：只有"窗口模式且前面还有没加载的字节"时才能点。
    // 已经到头就置灰并说清"已经到开头了" —— 而不是一个点了没反应的按钮。
    if (source.olderBtn) {
      const note = source.window ? windowNote(source.window) : null;
      const loading = Boolean(source.window && source.window.loading);
      source.olderBtn.hidden = !note;
      source.olderBtn.disabled = !note || loading || note.omittedBefore <= 0;
      source.olderBtn.textContent = loading ? "加载中…" : "向前加载";
      // 顶上那一行不完整时，在正文区上沿画一条虚线提示（行本身不伪造、不改）——
      // 光写进统计行还不够：用户一眼应该看得出"顶上这不是一整行"。
      if (source.el) source.el.dataset.partialHead = source.partialHead ? "1" : "0";
      source.olderBtn.title = note
        ? (note.omittedBefore > 0
            ? `${source.window.evidence} 共 ${byteText(source.window.totalBytes)}，`
              + `前面还有 ${byteText(note.omittedBefore)} 没加载；点一下取相邻的更早一段`
            : `${source.window.evidence} 已经加载到开头了`)
        : "";
    }

    // 【区间窗口的诚实标注】（L3/L4）：这一窗只装了**一段字节**时，它自己的搜索框
    // 只能搜这一段 —— 必须写明，否则"局部无命中"看起来就像"全文无命中"。
    if (source.searchInput && source.window) {
      source.searchInput.title =
        "这一窗只装了一段内容：这里的搜索只在已加载的这部分里找。"
        + "要搜整个文件，用工作区上方的「搜索整个文件」";
      if (source.searchInput.placeholder === "搜索…") source.searchInput.placeholder = "搜索已加载区间…";
    } else if (source.searchInput) {
      source.searchInput.title = "";
      if (source.searchInput.placeholder === "搜索已加载区间…") source.searchInput.placeholder = "搜索…";
    }

    if (source.pill) {
      if (source.pillCount) source.pillCount.textContent = String(source.pending);
      source.pill.hidden = source.pending === 0;
      source.pill.title = [
        `${SOURCE_BY_ID[id].label}：${source.pending} ${cardsPane ? "个阶段" : "行"}还没显示`,
        "点击补齐并跳到最新（只作用于这个窗口）",
      ].join("\n");
    }

    const view = source.view;
    if (source.el && !cardsPane) {
      // 行号/时间戳的前缀组合、折叠徽标、换行都靠容器属性切换（伪元素画出来，
      // 不进 textContent，所以复制内容里不会多出界面字符）。
      source.el.dataset.wrap = view.wrap ? "1" : "0";
      source.el.dataset.dedupe = view.dedupe ? "1" : "0";
      source.el.dataset.prefix = view.lineNumbers && view.timestamps ? "both"
        : view.lineNumbers ? "ln"
        : view.timestamps ? "time" : "none";
    }

    // 搜索/筛选行收起：省下的高度让日志区变高（四个窗口等高，所以是一起变高）。
    if (source.findRow) source.findRow.hidden = !!view.folded;
    if (source.foldBtn) {
      source.foldBtn.setAttribute("aria-expanded", view.folded ? "false" : "true");
      source.foldBtn.textContent = view.folded ? "▸" : "▾";
      source.foldBtn.title = view.folded
        ? "展开这一窗的搜索与筛选行（Alt+F；当前收起，搜索条件仍然生效）"
        : "收起这一窗的搜索与筛选行（Alt+F）：搜索条件仍然生效，省下的高度会分给日志区（各窗等高，所以是一起变高）";
    }
    // 单窗全屏：按钮文字就是“当前状态 + 怎么退出”。
    if (source.fullBtn) {
      const focused = app.layout.mode === "focus" && app.layout.focus === id;
      source.fullBtn.setAttribute("aria-pressed", focused ? "true" : "false");
      source.fullBtn.textContent = focused ? "退出全屏" : "全屏";
      source.fullBtn.title = focused
        ? "回到五个窗口（Esc 也可以）：其他窗口的阅读位置会被放回原处"
        : "只看这一个窗口（全屏）：Esc 退出，其他窗口的阅读位置会记住";
    }

    const compiled = compileQuery(view);
    const total = totalHits(source);
    if (source.searchInput) {
      // ⚠️ 用户正在这个框里打字时**不要**把模型的值回写进去：搜索是防抖 120 ms 的，
      //    而那 120 ms 里只要有一拍 `updateLogIndicators`（页面每 2 s 轮询一次、滚一下也会），
      //    就会把用户刚敲的字符抹回旧值，紧接着防抖回调读到空串 ⇒ 筛选永远不生效、
      //    输入框自己变空（真浏览器上撞到过：同一串关键词第一次被抹掉、第二次才行）。
      if (document.activeElement !== source.searchInput
        && source.searchInput.value !== view.query) {
        source.searchInput.value = view.query;
      }
      source.searchInput.dataset.error = compiled.error ? "1" : "";
    }
    if (source.regexBtn) source.regexBtn.setAttribute("aria-pressed", view.regex ? "true" : "false");
    if (source.errorsBtn) source.errorsBtn.setAttribute("aria-pressed", view.errorsOnly ? "true" : "false");
    // 文本排除（需求 §7）：按钮上的徽标就是**已隐藏行数**，按一下停用/恢复。
    const excludeError = view.exclude ? compileExclude(view).error : "";
    const excludeOn = excludeActive(view);
    const hidden = view.exclude && excludeOn ? excludedCount(source) : 0;
    if (source.excludeBtn) {
      source.excludeBtn.setAttribute("aria-pressed", excludeOn ? "true" : "false");
      source.excludeBtn.dataset.state = excludeError ? "error" : (view.exclude && !excludeOn ? "off" : "");
      source.excludeBtn.title = !view.exclude
        ? "文本排除：在「选项」里填要隐藏的行（也可以用 .* 当正则）。只改这一窗的显示：证据文件与下载始终是完整的"
        : excludeError
          ? `排除未生效：${excludeError}（点一下打开「选项」改条件）`
          : excludeOn
            ? `已隐藏 ${hidden} 行（条件：“${view.exclude}”）。点一下 = 停用（条件留着），再点一下 = 恢复`
            : `排除已停用（条件：“${view.exclude}”）。点一下 = 重新生效`;
    }
    if (source.excludeCount) {
      const label = !view.exclude ? "0" : (excludeError ? "!" : (excludeOn ? String(hidden) : "停用"));
      if (source.excludeCount.textContent !== label) source.excludeCount.textContent = label;
    }
    if (source.excludeInput) {
      /* ⚠️ 用户正在这个框里打字时**不要**把模型的值回写进去 —— 与搜索框同一条规矩：
         排除是防抖 120 ms 的，而页面每 2 s 都会走到这里，中间那一拍会把刚敲的字抹回旧值，
         紧接着防抖回调读到空串 ⇒ 排除永远不生效、输入框自己变空（真浏览器上撞到过）。 */
      if (document.activeElement !== source.excludeInput
        && source.excludeInput.value !== view.exclude) {
        source.excludeInput.value = view.exclude;
      }
      source.excludeInput.dataset.error = excludeError ? "1" : "";
    }
    if (source.excludeRegexBtn) {
      source.excludeRegexBtn.setAttribute("aria-pressed", view.excludeRegex ? "true" : "false");
    }
    if (source.excludeHint) {
      /* 用户口径（2026-10-11）：这一行屏幕上的本职是**说结果**（隐藏了多少 / 为什么没生效 /
       * 停用了）；“只影响这一窗的显示 / 复制只含可见行 / 下载始终是完整文件”属于
       * **教学语**（看一次就够）⇒ 退到 title，一个事实都没删。 */
      source.excludeHint.title =
        "排除条件只影响这一窗的显示：行还在证据文件里，复制本窗口只含可见行，下载始终是完整文件";
      source.excludeHint.textContent = !view.exclude
        ? "没有排除条件"
        : excludeError
          ? `不生效：${excludeError}`
          : excludeOn
            ? `已隐藏 ${hidden} 行`
            : `已停用（条件：“${view.exclude}”）`;
      source.excludeHint.dataset.kind = excludeError ? "fail" : (excludeOn ? "on" : "");
    }
    for (const [level, button] of source.levelButtons || []) {
      button.setAttribute("aria-pressed", view.level === level ? "true" : "false");
    }
    for (const [key, button] of Object.entries(source.toggles || {})) {
      button.setAttribute("aria-pressed", view[key] ? "true" : "false");
    }
    if (source.hitsLabel && !cardsPane) {
      // 原始串口开着终端视图时，这一格由终端自己写：终端把 `\r` 覆盖与折叠也算进正文，
      // 行视图那份计数与屏幕上看到的不是一回事（两边都写就成了“闪一下又变回去”）。
      // ⚠️ 不按 id 判断：多设备并排时每份工作区的 raw 窗 id 带命名空间后缀。
      const terminalOwns = Boolean(id === "raw" && terminalOn());
      if (!terminalOwns) {
        // 计数栏宽度固定（5ch），否则“0/0”与“0/62”会把工具条折在不同的地方，
        // 四个窗口的日志区就不在同一条水平线上了。错误用 “!” 表示，详情写在 title 里。
        source.hitsLabel.textContent = compiled.error ? "!" : `${total ? view.hitCursor + 1 : 0}/${total}`;
        source.hitsLabel.dataset.state = compiled.error ? "error" : (view.query && !total ? "none" : "");
        source.hitsLabel.title = compiled.error
          ? `${compiled.error} —— 搜索暂不生效，视图仍是全部行`
          : view.query
            ? `命中 ${total} 处（在当前过滤条件下）`
            : "输入关键字后回车找下一个；.* 表示按正则匹配";
      }
    }
    if (source.menuBtn) source.menuBtn.setAttribute("aria-expanded", source.menuOpen ? "true" : "false");
    if (source.menu) source.menu.hidden = !source.menuOpen;

    if (source.stat && !cardsPane) {
      const parts = statParts(source);
      source.stat.textContent = parts.short;
      // 完整文字进 title：窗口头不换行，超出部分用省略号，但内容不丢。
      source.stat.title = parts.long;
    }
    // 卡片窗的两个数由卡片自己数（几个阶段 / 命中几个）。
    if (cardsPane) stageIndicators(source);

    if (source.notice) {
      source.notice.textContent = view.notice || "";
      source.notice.hidden = !view.notice;
    }

    if (source.link) {
      const meta = SOURCE_BY_ID[id];
      // 四窗的内容只有一个来源：正在看的 run / 正在回看的会话 / 实时观察（含刚结束的）。
      const session = app.viewing ? null : (app.review || evidenceSession());
      const target = session ? sessionEvidenceLink(meta.id, app.observe, session) : null;
      if (session) {
        if (target.file) {
          source.link.href = `/api/observe/sessions/${encodeURIComponent(session.session_id)}`
            + `/evidence/${target.file}?download=1`;
        } else {
          source.link.removeAttribute("href");
        }
        source.link.title = target.title;
      } else if (app.viewing) {
        source.link.href = `/api/runs/${encodeURIComponent(app.viewing)}/evidence/${meta.file}?download=1`;
        source.link.title = `下载本次运行的 ${meta.file}（原始证据：不受视图截断、暂停或去重影响）`;
      } else {
        source.link.removeAttribute("href");
        source.link.title = "先加载一个 run（或发起实时观察会话）才能下载证据";
      }
    }
  }

  // 诊断包入口（ 收口 / RUNTIME_MODES §9.4）：它只属于**离线诊断**那一屏，
  // 所以不再写工作台那一栏的全局按钮，改由 `renderBundleEntry()` 按离线屏的选中项写。
  renderBundleEntry();
}


    return Object.freeze({ updateLogIndicators });
  }

  global.PWFeaturePaneControls = Object.freeze({ createPaneControlsFeature });
})(globalThis);
