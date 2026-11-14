/* 恐慌面板与断言面板：run 的“出事了没有”“哪几条判据没通过”。
 *
 * 两个面板都只读 run 的产物（`report.json` 里的 `panic` / `assertions`），
 * 不碰串口、不碰证据文件。文案与分桶在 `js/model/*` 的纯函数里。
 *
 * 实现与原组合根**逐字相同**，依赖由 `createRunPanelsFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createRunPanelsFeature(deps) {
    const { dom, models } = deps;
    const $ = dom;
    const {
      escapeHtml, shortSha,
    } = models;

/* -------------------------------------------------------------------- panic */
/* A crash is the one result a screenshot of numbers cannot convey, so it gets its
   own card above the structured events: the frames, and the exact command that
   reproduces the decoding. `summary` is the compact view, `evidence` holds the
   frames and the addr2line invocation (live: finding.backtrace, history:
   report.fault_evidence). */
function renderPanic(summary, evidence) {
  const host = $("panicCard");
  if (!host) return;
  host.textContent = "";
  if (!summary) return;

  const card = document.createElement("div");
  card.className = "assert panic";
  card.dataset.status = summary.verdict === "fault" ? "fail" : "pass";

  if (summary.verdict !== "fault") {
    card.innerHTML = '<div class="id">崩溃扫描：未发现 panic / 看门狗 / 断言 / 掉电</div>';
    host.appendChild(card);
    return;
  }

  const frames = (evidence && evidence.frames) || [];
  const unresolved = (evidence && evidence.unresolved) || [];
  const command =
    (evidence && (evidence.command || evidence.addr2line_command)) || [];
  const lines = frames.length
    ? frames
        .map((frame) => {
          if (frame.resolved) {
            const inlined = (frame.inlined || [])
              .map((entry) => `\n         (inlined) ${escapeHtml(entry)}`)
              .join("");
            return `${escapeHtml(frame.address)}  ${escapeHtml(frame.symbol)} @ ${escapeHtml(frame.location)}${inlined}`;
          }
          return `${escapeHtml(frame.address)}  ?? 未解析`;
        })
        .join("\n")
    : "（没有可解码的地址）";

  const mismatch =
    evidence && evidence.elf_matches_firmware === false
      ? '<div class="kv">⚠ 所解码的 ELF 与本次烧录固件哈希不一致，下面的帧不可信</div>'
      : "";

  card.innerHTML = `
    <div class="id">崩溃 ${escapeHtml((summary.kinds || []).join("/"))} · 地址 ${summary.addresses} · 已解析 ${summary.resolved} · 未解析 ${unresolved.length}</div>
    <div class="frames">${lines}</div>
    ${mismatch}
    ${summary.error ? `<div class="kv">${escapeHtml(summary.error)}</div>` : ""}
    ${command.length ? `<div class="cmd">复现：${escapeHtml(command.join(" "))}</div>` : ""}`;
  host.appendChild(card);
}

/* 结论域：一次 run 的结论里混着两件不同的事时就分开念 ——
 * "证据与日志健康"（采到了吗/解码了吗/完整性）与"业务结论"（被测对象的判据）。
 * ⚠️ 分开**只影响怎么念**：失败的行照旧逐条列出、照旧计入总数，绝不被折叠掉。
 * 域由判据自己声明（`domain`），页面**不替谁猜**；一条都没声明就退回只报总数。 */
const DOMAIN_TEXT = { evidence: "证据与日志健康", business: "业务结论" };


function renderAssertions(assertions) {
  app.assertionRows = Array.isArray(assertions) ? assertions.slice() : [];
  // 证据入口：report.json 就在这次 run 的证据目录里，就在这一栏直接给链接。
  // 服务端 `/api/runs/<id>/evidence/<name>?download=1` 一直支持，缺的只是这个入口 ——
  // 没有它，想核对一条断言只能自己去翻目录，或者绕到指标那一栏去。
  const links = $("assertLinks");
  if (links) {
    links.textContent = "";
    if (app.viewing) {
      const a = document.createElement("a");
      a.href = `/api/runs/${encodeURIComponent(app.viewing)}/evidence/report.json?download=1`;
      a.textContent = "report.json";
      a.title = "下载本轮 run 的 report.json（完整判据与实测值）";
      links.appendChild(a);
    }
  }
  const host = $("paneAssert");
  host.textContent = "";
  if (!app.assertionRows.length) {
    host.innerHTML = '<p class="muted">尚未运行</p>';
    return;
  }
  const domains = summarizeDomains(app.assertionRows);
  // 只有真的分得开（>1 个域）才分开展示：一个域的时候再加一行就是噪音。
  if (domains.length > 1) {
    const head = document.createElement("div");
    head.className = "assert-domains";
    for (const bucket of domains) {
      const line = document.createElement("div");
      line.className = "assert-domain";
      line.dataset.status = bucket.failed.length ? "fail" : "pass";
      const name = DOMAIN_TEXT[bucket.domain] || bucket.domain;
      // ⚠️ 分开念**不等于**把红藏起来：不合规的 id 照样逐条写在结论行上，
      //    下面那排卡片也照样把它们列出来。
      line.textContent = bucket.failed.length
        ? `${name}：${bucket.passed}/${bucket.total} · 不合规 ${bucket.failed.join("、")}`
        : `${name}：${bucket.total}/${bucket.total} · 全部通过`;
      head.appendChild(line);
    }
    host.appendChild(head);
  }
  for (const row of app.assertionRows) {
    const card = document.createElement("div");
    card.className = "assert";
    card.dataset.status = row.status;
    card.innerHTML = `
      <div class="id">${row.status === "pass" ? "✔" : "✖"} ${escapeHtml(row.id)} · ${escapeHtml(row.evidence)}</div>
      <div class="desc">${escapeHtml(row.description)}</div>
      <div class="kv">要求 ${escapeHtml(row.expected)}</div>
      <div class="kv">实测 ${escapeHtml(row.observed)}</div>`;
    host.appendChild(card);
  }
}


    return Object.freeze({ DOMAIN_TEXT, renderAssertions, renderPanic });
  }

  global.PWFeatureRunPanels = Object.freeze({ createRunPanelsFeature });
})(globalThis);
