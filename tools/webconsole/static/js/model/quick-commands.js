/* 快捷库和导入共用一次全量校验。预览只用于核对，写入字节仍由服务端生成。 */
(function (global) {
  "use strict";
  const endings = { none: "", cr: "0D", lf: "0A", crlf: "0D 0A" };
  const validString = value => typeof value === "string" && !/[\uD800-\uDFFF]/u.test(value);
  const nameOK = value => validString(value) && value.trim() && !/[\r\n]/.test(value);
  const object = value => value && typeof value === "object" && !Array.isArray(value);

  function preview(command) {
    const { mode, content, line_ending: ending } = command;
    if (!validString(content) || !content.trim()) throw Error("请输入有效正文");
    let hex;
    if (mode === "hex") {
      const parsed = global.PWModelCommand.parseHexText(content);
      if (!parsed.ok) throw Error(parsed.error);
      hex = parsed.hex;
    } else if (mode === "text") {
      if (/[\r\n]/.test(content)) throw Error("文本仅支持单行");
      hex = Array.from(new TextEncoder().encode(content),
        b => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");
    } else throw Error("未知格式");
    if (typeof ending !== "string" || !Object.hasOwn(endings, ending)) throw Error("未知行尾");
    const tail = endings[ending];
    const bytes = (hex.length + 1) / 3 + (tail ? (tail.length + 1) / 3 : 0);
    return bytes + " B · " + hex + (tail ? " + " + tail : "");
  }

  function validate(input) {
    const errors = [];
    function checkFields(row, keys, at) {
      if (!object(row)) { errors.push(at + "应为对象"); return false; }
      for (const key of Object.keys(row)) if (!keys.includes(key)) errors.push(at + "未知字段 " + key);
      return true;
    }
    function named(row, names, at) {
      if (!nameOK(row.name)) { errors.push(at + "名称无效"); return ""; }
      const name = row.name.trim();
      if (names.has(name)) errors.push(at + "名称重复 " + name);
      names.add(name);
      return name;
    }
    if (!checkFields(input, ["schema", "sets"], "文件 · ")) throw Error(errors.join("\n"));
    if (input.schema !== 1) errors.push("需要 schema 1");
    if (!Array.isArray(input.sets)) errors.push("sets 应为数组");
    const names = new Set(), sets = [];
    let firstInvalid;
    if (Array.isArray(input.sets)) input.sets.forEach((row, i) => {
      const at = "第 " + (i + 1) + " 套 · ";
      // 进入下一套时若已有错误，保留首次出错的下标。界面不解析报错文案。
      if (!errors.length) firstInvalid = i;
      if (!checkFields(row, ["name", "commands"], at)) return;
      const set = { name: named(row, names, at), commands: [] };
      if (!Array.isArray(row.commands)) { errors.push(at + "commands 应为数组"); return; }
      const buttons = new Set();
      row.commands.forEach((cmd, j) => {
        const path = at + "命令 " + (j + 1) + " · ";
        if (!checkFields(cmd, ["name", "mode", "line_ending", "content"], path)) return;
        const name = named(cmd, buttons, path);
        try { preview(cmd); } catch (error) { errors.push(path + error.message); }
        set.commands.push({ name, mode: cmd.mode, content: cmd.content, line_ending: cmd.line_ending });
      });
      sets.push(set);
    });
    if (errors.length) {
      const error = Error(errors.join("\n"));
      error.setIndex = firstInvalid;
      throw error;
    }
    return { schema: 1, sets };
  }

  global.PWModelQuick = Object.freeze({
    preview, validate,
  });
})(globalThis);
