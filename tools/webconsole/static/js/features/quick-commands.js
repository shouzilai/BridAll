/* 每路偏好只恢复按钮。任何写入都由所属窗口的 command-input 验证并串行派发。 */
(function (global) {
  "use strict";
  const LIBRARY = "ba.quick.v1";
  const preference = port => LIBRARY + ".pick." + port;
  const version = () => Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
  function element(tag, text, label) {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (label) el.setAttribute("aria-label", label);
    return el;
  }
  function button(name, action, label) {
    const el = element("button", name, label);
    el.type = "button";
    el.onclick = action;
    return el;
  }

  function create({ readPref, writePref, dialog, model }) {
    const views = new Set();
    function read() {
      const raw = readPref(LIBRARY, true);
      if (raw === null) return { raw, sets: [], versions: [] };
      const { library, versions } = JSON.parse(raw);
      const { sets } = model.validate(library);
      if (!Array.isArray(versions) || versions.length !== sets.length ||
          versions.some(id => typeof id !== "string" || !id) || new Set(versions).size !== sets.length) {
        throw Error("命令库版本损坏，未覆盖");
      }
      return { raw, sets, versions };
    }
    function commit(base, draft) {
      const library = model.validate({ schema: 1, sets: draft });
      const versions = library.sets.map(set => {
        const index = base.sets.findIndex(row => row.name === set.name);
        return index >= 0 && JSON.stringify(base.sets[index]) === JSON.stringify(set)
          ? base.versions[index] : version();
      });
      const update = () => {
        if (readPref(LIBRARY, true) !== base.raw) throw Error("命令库已变更，请核对草稿后重新打开");
        writePref(LIBRARY, JSON.stringify({ library, versions }), true);
        return versions;
      };
      return navigator.locks ? navigator.locks.request(LIBRARY, update) : update();
    }
    function refresh() {
      for (const view of views) view.refreshQuick();
    }
    function invalidate() {
      for (const view of views) view.reload();
    }
    global.addEventListener("storage", event => {
      if (!event.key || event.key === LIBRARY) invalidate();
    });

    function attach({ dock, state, send, refreshQuick }) {
      if (!dock) return;
      const opener = dock.querySelector(".quick-open");
      const bar = dock.querySelector(".quick-bar");
      let route, port, selected, data, expanded, issue;
      function report(message) {
        issue.textContent = message;
        issue.title = message;
        issue.hidden = !message;
      }
      function pick(id) {
        if (port) {
          try { writePref(preference(port), id, true); }
          catch (error) { draw(); report("未保存选择 · " + error.message); return; }
        }
        selected = id;
        expanded = !!id;
        draw();
      }
      function manage() {
        const origin = route;
        edit({ dialog, model, read, commit, invalidate, port, selected,
          onSaved: id => { if (id && key() === origin && state.mode === "live") pick(id); } });
      }
      function key() {
        const obs = state.observe;
        const session = obs?.session;
        if (state.mode !== "live" || obs?.state !== "connected" || !session?.session_id) return "";
        return JSON.stringify([obs.instance_id, session.session_id, session.opens, session.port]);
      }
      function draw() {
        bar.replaceChildren();
        const index = data.versions.indexOf(selected);
        const set = data.sets[index];
        const pickList = element("select", null, "本路命令集");
        pickList.add(new Option("选择命令集", ""));
        data.sets.forEach((item, i) => pickList.add(new Option(item.name, data.versions[i])));
        pickList.add(new Option("管理…", "@manage"));
        pickList.value = set ? selected : "";
        pickList.title = set?.name || "选择命令集";
        pickList.onchange = () => {
          if (pickList.value !== "@manage") return pick(pickList.value);
          pickList.value = selected;
          manage();
        };
        const strip = element("div");
        strip.className = "quick-strip";
        issue = element("span");
        issue.className = "quick-issue";
        issue.setAttribute("role", "alert");
        issue.hidden = true;
        const manageButton = button("管理", manage);
        const collapse = button("×", () => {
          expanded = false;
          draw();
        }, "收起快捷命令");
        pickList.id = dock.id + "-quick-pick";
        manageButton.id = dock.id + "-quick-manage";
        collapse.id = dock.id + "-quick-collapse";
        bar.append(pickList, strip, manageButton, collapse, issue);
        bar.hidden = state.mode !== "live" || !expanded;
        opener.hidden = state.mode !== "live" || expanded;
        if (!set) return;
        const snapshot = route, revision = selected;
        for (const cmd of set.commands) {
          const tip = [port, set.name, cmd.name, cmd.mode.toUpperCase(), cmd.content,
            cmd.line_ending.toUpperCase(), model.preview(cmd)].join(" · ");
          const btn = button(cmd.name, async () => {
            if (!btn.isConnected || bar.hidden || snapshot !== key() || selected !== revision) return;
            try {
              if (readPref(LIBRARY, true) !== data.raw) {
                reload();
                report("命令库已更新，请重新核对");
                return;
              }
              report("");
              await send({ ...cmd });
            } catch (error) {
              if (snapshot === key() && dock.isConnected) report(error.message + " · 请核对发送记录");
            }
          });
          btn.id = dock.id + "-quick-" + strip.childElementCount;
          btn.title = tip;
          btn.setAttribute("aria-description", tip);
          btn.disabled = !route || !state.observe?.commands?.quick;
          if (btn.disabled) btn.title = route ? "服务端不支持快捷发送" : "尚未连接";
          btn.onfocus = () => { if (btn.matches(":focus-visible")) report(tip); };
          btn.onblur = () => { if (issue.textContent === tip) report(""); };
          btn.onmousedown = event => event.preventDefault();
          strip.append(btn);
        }
      }
      function reload() {
        const old = selected;
        try {
          data = read();
          if (!data.versions.includes(selected)) selected = "";
          draw();
          if (old && !selected) report("命令集已变更，请重新选择");
        } catch (error) {
          data = { sets: [], versions: [] };
          selected = "";
          draw();
          report(error.message);
        }
      }
      function render() {
        const next = key();
        const visible = dock.isConnected && !dock.closest("[hidden]");
        const token = [state.mode, next, visible, !!state.observe?.commands?.quick].join("|");
        if (view.token === token) return;
        view.token = token;
        route = next;
        port = route ? state.observe.session.port : "";
        selected = "";
        try { if (port) selected = readPref(preference(port), true) || ""; }
        catch { /* 管理入口展示存储错误，不影响手输。 */ }
        expanded = !!selected;
        reload();
      }
      opener.onclick = () => {
        if (!data.sets.length) return manage();
        expanded = true;
        draw();
      };
      const view = { reload, refreshQuick, refresh: render, dispose: () => views.delete(view) };
      views.add(view);
      render();
      return view;
    }
    return { attach, refresh };
  }

  function edit({ dialog, model, read, commit, invalidate, port, selected, onSaved }) {
    const find = selector => dialog.querySelector(selector);
    const action = key => find('[data-q="' + key + '"]');
    const error = find(".quick-error");
    const list = find(".quick-tools select");
    const title = find(".quick-set input");
    const rows = find(".quick-rows");
    const file = find('[type="file"]');
    const preview = find(".quick-import");
    const save = action("save");
    const blank = () => ({ name: "", mode: "text", content: "", line_ending: "crlf" });
    const fresh = () => ({ name: "", commands: [blank()] });
    const pristine = cmd => !cmd.name && !cmd.content && cmd.mode === "text" && cmd.line_ending === "crlf";
    let base, draft, index, pending;
    error.textContent = "";
    find(".quick-port").textContent = [port, "各路共用命令库"].filter(Boolean).join(" · ");
    dialog.showModal();
    action("cancel").onclick = () => dialog.close();
    function importMode(on) {
      preview.hidden = !on;
      find(".quick-editor").hidden = on;
      for (const key of ["import", "one", "all"]) action(key).hidden = on;
      action("back").hidden = !on;
      save.textContent = on ? "确认导入" : "保存";
      error.textContent = "";
    }
    importMode(false);
    try { base = read(); }
    catch (err) {
      error.textContent = "命令库不可用，未覆盖 · " + err.message;
      find(".quick-editor").hidden = true;
      for (const key of ["import", "one", "all", "save"]) action(key).hidden = true;
      return;
    }
    save.hidden = false;
    draft = structuredClone(base.sets);
    index = Math.max(0, base.versions.indexOf(selected));
    if (!draft.length) draft.push(fresh());
    function move(items, i, offset) {
      if (i + offset < 0 || i + offset >= items.length) return;
      items.splice(i + offset, 0, items.splice(i, 1)[0]);
      render();
    }
    function render() {
      list.replaceChildren();
      draft.forEach((set, i) => list.add(new Option(set.name || "未命名", String(i))));
      list.selectedIndex = index;
      const set = draft[index];
      title.value = set?.name || "";
      find(".quick-set").hidden = !set;
      action("delete").disabled = action("one").disabled = !set;
      rows.replaceChildren();
      if (!set) return;
      set.commands.forEach((cmd, i) => {
        const row = element("div");
        row.className = "quick-row";
        const name = element("input", null, "按钮名称");
        const body = element("input", null, "命令内容");
        const mode = element("select", null, "命令格式");
        const ending = element("select", null, "命令行尾");
        const detail = element("output");
        name.placeholder = "按钮名称";
        body.placeholder = "命令内容";
        name.value = cmd.name;
        body.value = cmd.content;
        body.spellcheck = false;
        mode.add(new Option("文本", "text"));
        mode.add(new Option("HEX", "hex"));
        for (const value of ["none", "cr", "lf", "crlf"]) {
          ending.add(new Option(value === "none" ? "无行尾" : value.toUpperCase(), value));
        }
        mode.value = cmd.mode;
        ending.value = cmd.line_ending;
        function update() {
          try { detail.textContent = model.preview(cmd); }
          catch (err) { detail.textContent = err.message; }
        }
        name.oninput = () => { cmd.name = name.value; };
        body.oninput = () => { cmd.content = body.value; update(); };
        mode.onchange = () => {
          cmd.mode = mode.value;
          cmd.line_ending = ending.value = cmd.mode === "hex" ? "none" : "crlf";
          update();
        };
        ending.onchange = () => { cmd.line_ending = ending.value; update(); };
        const controls = element("span");
        controls.append(button("↑", () => move(set.commands, i, -1), "上移命令"),
          button("↓", () => move(set.commands, i, 1), "下移命令"),
          button("×", () => { set.commands.splice(i, 1); render(); }, "移除命令"));
        row.append(name, mode, body, ending, controls, detail);
        rows.append(row);
        update();
      });
    }
    list.onchange = () => { index = list.selectedIndex; render(); };
    title.oninput = () => {
      draft[index].name = title.value;
      list.options[index].text = title.value || "未命名";
    };
    // 空库会先给出一个可直接填写的草稿。新建只复用全空的默认项，保留任何已编辑的内容。
    action("new").onclick = () => {
      const empty = draft.findIndex(set => !set.name && set.commands.length === 1 && pristine(set.commands[0]));
      index = empty < 0 ? draft.push(fresh()) - 1 : empty;
      render();
      title.focus();
    };
    action("add").onclick = () => {
      const commands = draft[index].commands;
      const empty = commands.findIndex(pristine);
      const target = empty < 0 ? commands.push(blank()) - 1 : empty;
      render();
      rows.children[target].firstElementChild.focus();
    };
    action("delete").onclick = () => {
      if (draft[index].commands.length && !confirm("删除这套命令？保存后对所有窗口生效。")) return;
      draft.splice(index, 1);
      index = Math.max(0, index - 1);
      render();
    };
    function download(sets) {
      try {
        const json = JSON.stringify(model.validate({ schema: 1, sets }), null, 2);
        const link = element("a");
        link.href = URL.createObjectURL(new Blob([json], { type: "application/json" }));
        link.download = "quick-commands.json";
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      } catch (err) { error.textContent = err.message; }
    }
    action("one").onclick = () => download([draft[index]]);
    action("all").onclick = () => download(draft);
    action("import").onclick = () => { file.value = ""; file.click(); };
    action("back").onclick = () => { pending = null; importMode(false); };
    file.value = "";
    file.onchange = async () => {
      const input = file.files[0];
      if (!input) return;
      try {
        const json = new TextDecoder("utf-8", { fatal: true }).decode(await input.arrayBuffer());
        if (!dialog.open || file.files[0] !== input) return;
        const { sets } = model.validate(JSON.parse(json));
        if (!sets.length) throw Error("文件中没有命令集");
        if (JSON.stringify(draft) !== JSON.stringify(base.sets) &&
            JSON.stringify(draft) !== JSON.stringify([fresh()])) {
          throw Error("请先保存或取消当前修改，再导入");
        }
        preview.replaceChildren();
        pending = sets.map(set => {
          const conflict = base.sets.find(item => item.name === set.name);
          const name = element("input", null, "导入集名");
          name.value = set.name;
          const overwrite = element("input");
          overwrite.type = "checkbox";
          const section = element("section");
          section.append(name);
          if (conflict) {
            const label = element("label");
            label.append(overwrite, " 替换本机同名集，或改名另存");
            overwrite.onchange = () => {
              name.disabled = overwrite.checked;
              if (overwrite.checked) name.value = set.name;
            };
            section.append(label);
          }
          for (const cmd of set.commands) {
            section.append(element("div", [cmd.name, cmd.mode, cmd.content, cmd.line_ending,
              model.preview(cmd)].join(" · ")));
          }
          preview.append(section);
          return { set, name, overwrite };
        });
        importMode(true);
      } catch (err) { error.textContent = "未导入 · " + err.message; }
    };
    function merge() {
      const sets = base.sets.slice();
      for (const { set, name, overwrite } of pending) {
        const i = base.sets.findIndex(item => item.name === set.name);
        if (i !== -1 && overwrite.checked) sets[i] = set;
        else sets.push({ ...set, name: name.value });
      }
      return sets;
    }
    save.onclick = async () => {
      save.disabled = true;
      try {
        const versions = await commit(base, pending ? merge() : draft);
        invalidate();
        if (!pending && port) onSaved(versions[index]);
        dialog.close();
      } catch (err) {
        if (!pending && Number.isInteger(err.setIndex) && index !== err.setIndex) {
          index = err.setIndex;
          render();
        }
        error.textContent = "未保存 · " + err.message;
      }
      finally { save.disabled = false; }
    };
    render();
  }
  global.PWFeatureQuick = Object.freeze({ create });
})(globalThis);
