/* 原始串口逐行查看。文件的字节范围来自服务端，绝不重编码显示文本。 */
(function (global) {
  "use strict";

  const PAGE = 4096;
  const IO_WINDOW = 64 * 1024;

  async function read(rangeGet, url, headers, signal, limit) {
    const response = await rangeGet(url, headers, signal, limit);
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.header("Content-Range") || "");
    if (response.status !== 206 || !match) throw new Error("无法定位原始字节，请核对会话证据");
    const [, start, last, size] = match.map(Number);
    const length = last + 1 - start;
    if (length <= 0 || last >= size || (length <= limit && length !== response.buffer.length)) {
      throw new Error("证据区间不完整");
    }
    return { start, length, bytes: response.buffer };
  }

  // 只在点击后读取时序尾窗。没有连续覆盖时仍能核对字节，但不能假设分包。
  async function timeline(rangeGet, url, signal, start, length) {
    const block = await read(rangeGet, url, { Range: "bytes=-" + IO_WINDOW }, signal, IO_WINDOW);
    const records = new TextDecoder().decode(block.bytes).split("\n");
    if (block.start) records.shift();
    const events = [];
    for (const line of records) {
      if (!line) continue;
      const event = JSON.parse(line);
      if (event.kind === "rx" && event.raw_offset < start + length
          && event.raw_offset + event.length > start) events.push(event);
    }
    return events;
  }

  function segments(events, start, length) {
    const groups = [];
    let cursor = start, lastTime = null;
    for (const event of events) {
      const { raw_offset: offset, length: count, t_mono_us: time, host_time: stamp } = event;
      if (![offset, count, time].every(Number.isSafeInteger) || count <= 0 || offset < 0) return [];
      if (offset + count <= start) continue;
      if (offset > cursor || (lastTime !== null && (cursor !== offset || time < lastTime))) return [];
      if (lastTime === null || time - lastTime > 10000) {
        groups.push({ stamp, from: cursor - start, count: 0 });
      }
      cursor = Math.min(start + length, offset + count);
      const group = groups[groups.length - 1];
      group.count++;
      group.end = cursor - start;
      if (cursor === start + length) return groups;
      lastTime = time;
    }
    return [];
  }

  function element(parent, tag, text) {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    parent.append(el);
    return el;
  }

  // 独立文本树：行的 textContent、原日志复制、筛选和命中定位都不含展开内容。
  function draw(panel, bytes, offset, groups, total, page, change, close, clock) {
    const root = panel.shadowRoot;
    root.replaceChildren();
    const style = element(root, "style");
    style.textContent = `
      :host { display:block; white-space:normal; color:var(--log-text); font:inherit }
      header { display:flex; align-items:center; gap:7px; padding:3px 7px; flex-wrap:wrap;
        font:12px system-ui; color:var(--text); background:var(--panel-2); user-select:none }
      button { color:inherit; border:1px solid var(--line); background:transparent;
        border-radius:4px; padding:1px 5px; font:inherit; cursor:pointer }
      button:hover { border-color:var(--accent-line) }
      button:last-child { margin-left:auto }
      main { overflow:auto; max-height:min(13em,32vh); overscroll-behavior:contain; padding:3px 7px }
      article { display:flex; flex-wrap:wrap; gap:0 10px; align-items:baseline }
      article + article { border-top:1px solid var(--line) }
      small { color:var(--log-muted); user-select:none; white-space:nowrap; font:inherit }
      code,samp { font:inherit; white-space:pre-wrap; overflow-wrap:anywhere; user-select:text }
      code { flex:0 1 auto; min-width:min(34ch,100%); word-break:normal }
      samp { color:var(--accent); flex:0 1 auto }
    `;
    const bar = element(root, "header");
    element(bar, "strong", bytes ? total + " B" : total);
    if (bytes) {
      const pages = Math.ceil(total / PAGE);
      if (pages > 1) {
        if (page) element(bar, "button", "上一页").onclick = () => change(page - 1);
        element(bar, "span", (page + 1) + " / " + pages);
        if (page + 1 < pages) element(bar, "button", "下一页").onclick = () => change(page + 1);
      }
      const note = groups.length
        ? groups.length + " 段 · " + groups.reduce((n, g) => n + g.count, 0) + " 次读取"
        : "未取得完整时序";
      element(bar, "span", note).title = "本页按相邻接收间隔超过 10 ms 分段，不代表协议帧";
      element(bar, "span", "HEX + ASCII").title = "原始偏移 " + offset + " · 不可打印字节用 · 表示";
    }
    element(bar, "button", "×").onclick = close;
    bar.lastChild.setAttribute("aria-label", "收起字节");
    if (!bytes) return;
    const body = element(root, "main");
    body.addEventListener("wheel", event => {
      if (body.scrollHeight > body.clientHeight) event.stopPropagation();
    }, { passive: true });
    for (const group of groups.length ? groups : [{ from: 0, end: bytes.length }]) {
      for (let pos = group.from; pos < group.end; pos += 24) {
        const part = bytes.subarray(pos, Math.min(pos + 24, group.end));
        const row = element(body, "article");
        const label = group.stamp && pos === group.from ? clock(group.stamp) : "+" + (pos + page * PAGE);
        element(row, "small", label + "  " + part.length + " B");
        element(row, "code", Array.from(part, b => b.toString(16).toUpperCase().padStart(2, "0")).join(" "));
        element(row, "samp", Array.from(part, b => b >= 32 && b <= 126 ? String.fromCharCode(b) : "·").join(""));
      }
    }
  }

  function wireRawBytes(pane, context, rangeGet, clock) {
    if (!pane) return;
    // 每个展开项独立持有原行、请求和页码，整窗仍共享一个观察器和悬停按钮。
    const expanded = new Set();
    let over = null, eye = null;
    const observer = new MutationObserver(restore);

    function clearHover() {
      if (!over) return;
      over.classList.remove("byte-hover");
      eye.remove();
      over = null;
    }
    // 日志区的键盘直输、点击捕获和双击折叠不应收到详情里的操作。
    function isolate(node) {
      for (const type of ["mousedown", "mouseup", "keydown", "click", "dblclick"]) {
        node.addEventListener(type, event => event.stopPropagation());
      }
    }
    function escape(event) {
      if (event.key !== "Escape" || event.target.closest("input, textarea, dialog")) return;
      event.stopPropagation();
      closeAll();
    }
    function collapse(item) {
      if (!expanded.delete(item)) return;
      if (!expanded.size) {
        observer.disconnect();
        document.removeEventListener("keydown", escape, true);
      }
      item.controller.abort();
      item.row.classList.remove("byte-picked");
      item.panel.remove();
    }
    function closeAll() {
      expanded.forEach(collapse);
    }

    // 终端重画会换掉所有节点。只恢复仍属于同一会话、同一原始行的快照。
    function restore() {
      if (!expanded.size) return;
      const ctx = context();
      if (over && !pane.contains(over)) clearHover();
      for (const item of expanded) {
        const { host, panel, row, line, session, source, terminal } = item;
        if (ctx.session !== session || ctx.source !== source || terminal !== (pane.dataset.terminal === "1")) {
          collapse(item);
          continue;
        }
        if (host.contains(panel)) continue;
        const target = host.contains(row) ? row : line && host.querySelector(
          terminal ? '.term-row[data-ln="' + line + ' "]' : '.log-line[data-src="' + (line - 1) + '"]'
        );
        if (!target || !line || target.dataset.repeat || (!terminal && source.baseTrust !== "exact")) {
          collapse(item);
          continue;
        }
        item.row = target;
        target.classList.add("byte-picked");
        target.append(panel);
      }
    }

    async function open(row) {
      if (!row) return;
      for (const item of expanded) {
        if (item.row === row) return collapse(item);
      }
      const { session, source } = context();
      if (!session || !source) return;
      const terminal = row.classList.contains("term-row");
      const line = Number(row.dataset.ln);
      const panel = element(row, "div");
      panel.className = "byte-detail";
      panel.tabIndex = -1;
      isolate(panel);
      panel.attachShadow({ mode: "open" });
      row.classList.add("byte-picked");
      const controller = new AbortController();
      const signal = controller.signal;
      const host = row.closest(".term-lines, .log-lines");
      const item = { panel, row, host, session, source, terminal, line, controller };
      const close = () => collapse(item);
      if (!expanded.size) {
        document.addEventListener("keydown", escape, true);
        observer.observe(host, { childList: true, subtree: true });
        observer.observe(pane, { attributes: true, attributeFilter: ["data-terminal"] });
      }
      expanded.add(item);
      const message = text => draw(panel, null, 0, [], text, 0, null, close, clock);
      if (row.dataset.repeat) return message("请先展开重复行");
      if (!Number.isSafeInteger(line) || line < 1 || (!terminal && source.baseTrust !== "exact")) {
        return message("行号不可信，无法定位原始字节");
      }
      const base = "/api/observe/sessions/" + encodeURIComponent(session) + "/evidence/";
      const url = base + "raw.bin";
      message("读取中…");
      try {
        const first = await read(rangeGet, url, { "X-Line-Range": line + "-" + line }, signal, PAGE);
        if (signal.aborted) return;
        const events = await timeline(rangeGet, base + "io_events.jsonl", signal, first.start, first.length).catch(() => []);
        async function change(page) {
          if (signal.aborted) return;
          message("读取中…");
          const offset = first.start + page * PAGE;
          const size = Math.min(PAGE, first.length - page * PAGE);
          try {
            const part = first.bytes.length ? first : await read(rangeGet, url, {
              Range: "bytes=" + offset + "-" + (offset + size - 1),
            }, signal, PAGE);
            if (signal.aborted) return;
            if (part.start !== offset || part.bytes.length !== size) throw new Error("原始文件已变化");
            restore();
            if (signal.aborted) return;
            draw(panel, part.bytes, offset, segments(events, offset, size), first.length, page, change, close, clock);
            // 只在查看区完全落在窗口底部时，滚动本窗，保留选中行。
            const bottom = host.getBoundingClientRect().bottom;
            const bounds = panel.getBoundingClientRect();
            if (bounds.top >= bottom - 25) host.scrollTop += Math.min(bounds.height, host.clientHeight / 2);
          } catch (error) {
            if (!signal.aborted) message(error.message);
          }
        }
        await change(0);
      } catch (error) {
        if (!signal.aborted) message(error.message);
      }
    }

    // 整窗共享一枚按钮，不为每条日志建控件或注册监听。
    pane.addEventListener("pointermove", event => {
      if (event.buttons) return;
      if (event.target.closest(".byte-detail")) return clearHover();
      const row = event.target.closest(".term-row, .log-line");
      if (row === over && (!row || row.contains(eye))) return;
      clearHover();
      if (!row) return;
      const { session, source } = context();
      if (!session || !source) return;
      if (!eye) {
        eye = document.createElement("button");
        isolate(eye);
        eye.type = "button";
        eye.className = "byte-eye";
        eye.setAttribute("aria-label", "查看原始字节");
        eye.onclick = () => open(over);
      }
      // 悬停只看现有文本，替换字符与异常控制字符只是线索，不改显示模式。
      const text = source.lines[Number(row.dataset.ln) - 1 - source.baseIndex] ?? row.textContent;
      const suspect = /[\u0000-\u0008\u000b\u000c\u000e-\u001a\u001c-\u001f\u007f\ufffd]/.test(text.slice(0, PAGE));
      eye.classList.toggle("byte-suspect", suspect);
      eye.title = suspect ? "疑似二进制，查看原始字节" : "查看原始字节";
      over = row;
      row.classList.add("byte-hover");
      row.append(eye);
    });
    pane.addEventListener("pointerleave", clearHover);
    return () => { closeAll(); clearHover(); };
  }

  global.PWFeatureRawBytes = Object.freeze({ wireRawBytes });
})(globalThis);
