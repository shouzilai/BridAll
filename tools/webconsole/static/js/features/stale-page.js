/* 页面是不是旧的：构建戳比对、提示条与“要不要复位事件游标”。
 *
 * 前端改动是**每次请求重读**的（刷新页面就能拿到新的），服务重启会丢掉进程内的状态；
 * 但**已经打开的页面**两件事都不知道 —— 于是会出现「你改了、我刷新了才看到」。
 * 服务在 `/api/state` 里带一个构建戳，页面把自己加载时那个戳记下来，2 秒轮询发现戳变了
 * 就在工作台顶上提示一句。**不自动刷新**：自动刷新会把正在读的阅读位置、暂停状态与未读数
 * 都弄丢。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createStalePageFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createStalePageFeature(deps) {
    const { dom, state } = deps;
    const $ = dom;
    const app = state;

/* ------------------------------------------------- 页面是不是旧的（） */
/* 前端改动是**每次请求重读**的（刷新页面就能拿到新的），服务重启会丢掉进程内的状态；
 * 但**已经打开的页面**两件事都不知道 —— 于是会出现"你改了、我刷新了才看到"，
 * 甚至"你改了但看起来没生效"（ 的两次现身）。
 *
 * 服务在 `/api/state` 里带一个构建戳，页面把自己加载时那个戳记下来，
 * 2 秒轮询发现戳变了就在工作台顶上提示一句。**不自动刷新**：
 * 自动刷新会把正在读的阅读位置、暂停状态与未读数都弄丢。 */

/* 戳变了没有（纯函数，宿主回归直接核对）。返回原因或 null。 */
function buildMoved(previous, next) {
  if (!previous || !next) return null;      // 还没拿到基线：不动
  if (previous.pid !== next.pid || previous.started_utc !== next.started_utc) return "restart";
  if (previous.static !== next.static) return "static";
  return null;
}

/* 那条提示的文案（纯函数）："服务重启了"与"前端改了"是两件事，不能合成一句含糊的话。 */
function stalePageText(previous, next, reason) {
  if (reason === "restart") {
    return "服务重启过：这个页面还连着重启前的那一份，四个窗口可能不跟着走"
      + " —— 点「刷新页面」重新拉一次（证据在磁盘上，刷新不会丢）";
  }
  if (reason === "static") {
    return "界面文件已经更新：这个页面还在跑旧的一份 —— 点「刷新页面」用新的（证据不会丢）";
  }
  return "";
}

function showStaleBanner(previous, next, reason) {
  const host = $("staleBanner");
  if (!host) return;
  host.textContent = "";
  const why = document.createElement("span");
  why.className = "stale-why";
  why.textContent = "页面是旧的";
  // 屏幕上那句话已经说清是哪一种（服务重启 / 界面文件更新）⇒ 不再挂内部读数：
  // “前端戳 6 → 6”这种只报文件数的字串看上去像变了，实际什么都没说（2026-10-12 实测）。
  const text = document.createElement("span");
  text.textContent = stalePageText(previous, next, reason);
  const reload = document.createElement("button");
  reload.type = "button";
  reload.className = "primary";
  reload.textContent = "刷新页面";
  reload.addEventListener("click", () => window.location.reload());
  const later = document.createElement("button");
  later.type = "button";
  later.textContent = "先不管";
  later.title = "只是不显示这条提示：刷新后如果还是旧的，它会再出现";
  later.addEventListener("click", () => { host.hidden = true; });
  host.append(why, text, reload, later);
  host.hidden = false;
}

/* 每次拿到 `/api/state` 都过一下它：第一次只记基线（不动）。
 * 返回换戳的原因（`"restart"` / `"static"` / `null`）—— 调用方还要用它决定
 * **要不要复位事件游标**：服务重启后总线序号从头开始，不复位就永远接不上。 */
function noteBuild(build) {
  if (!build) return null;
  const previous = app.build;
  if (!previous) {
    app.build = build;
    return null;
  }
  const reason = buildMoved(previous, build);
  if (!reason) return null;
  showStaleBanner(previous, build, reason);
  app.build = build;      // 只提示一次：再轮询到同一个新戳不该反复弹
  return reason;
}


    return Object.freeze({ buildMoved, noteBuild, showStaleBanner, stalePageText });
  }

  global.PWFeatureStalePage = Object.freeze({ createStalePageFeature });
})(globalThis);
