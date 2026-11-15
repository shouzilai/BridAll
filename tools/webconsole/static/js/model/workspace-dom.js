/* 工作区 DOM 的**命名空间**（MULTIOBS-001 / 并排与每设备三窗的地基）。
 *
 * 需求 §4 要求“复用现有窗口实现，不另写简化版”。窗口是按 id 约定绑定 DOM 的
 * （`lines-<来源>` / `pause-<来源>` / `find-<来源>` …，见 `workspace-wiring.js`），
 * 所以“每台设备各有一套窗口”不能靠第二套代码，只能靠**同一套代码 + 多份 DOM**。
 * 多份 DOM 的前提是 id 不能重复 —— 这一份就是那条约定的全部算术：
 *
 * - 默认工作区 key 是空串：`scopedId(id, "")` **原样返回 id**（单设备界面与以前逐字相同）；
 * - 额外工作区 key 非空：id 变成 `<id>--<key>`，根元素带 `data-workspace="<key>"`；
 * - 引用别的元素的属性（`aria-controls` / `aria-labelledby` / `for` …）要跟着改，
 *   否则读屏器会把两套窗口的按钮指到同一处 —— 那种错在屏幕上看不出来。
 *
 * ⚠️ 纯模型：不碰 DOM、不发请求、不读写存储（宿主判据按此检查）。
 */

(function (global) {
  "use strict";

  /** id 与 key 之间的分隔符。用两个连字符：`lines-raw--inst-1` 一眼能拆回两段。 */
  const WORKSPACE_SEP = "--";

  /** 根元素上标工作区的那一格。 */
  const WORKSPACE_ATTR = "data-workspace";

  /** 值为“一个或多个 id”的属性：克隆时必须一起改写（空格分隔的列表逐个改）。 */
  const ID_REF_ATTRS = ["aria-controls", "aria-labelledby", "aria-describedby", "aria-owns", "for", "list", "headers"];

  /** 这个 key 是不是“默认工作区”（空 = 默认；非字符串一律当默认）。 */
  function isDefaultWorkspace(key) {
    return String(key || "").trim() === "";
  }

  /** 默认工作区原样返回；额外工作区加后缀。 */
  function scopedId(id, key) {
    const name = String(id == null ? "" : id).trim();
    if (!name) return "";
    return isDefaultWorkspace(key) ? name : `${name}${WORKSPACE_SEP}${String(key).trim()}`;
  }

  /** 反解：这个 id 属于哪个工作区（默认返回空串；不是本约定的 id 原样当默认）。 */
  function workspaceKeyOf(id) {
    const name = String(id == null ? "" : id).trim();
    const at = name.lastIndexOf(WORKSPACE_SEP);
    return at > 0 ? name.slice(at + WORKSPACE_SEP.length) : "";
  }

  /** 只改 id 本身（去掉后缀），是 `scopedId` 的逆运算 —— 给“从节点找回它是哪一窗”用。 */
  function baseIdOf(id) {
    const name = String(id == null ? "" : id).trim();
    const at = name.lastIndexOf(WORKSPACE_SEP);
    return at > 0 ? name.slice(0, at) : name;
  }

  /** 属性表里那些“值是 id 引用”的项，逐个改写；其余属性一个字节都不动。 */
  function rewriteIdAttributes(attrs, key) {
    const out = {};
    const source = attrs || {};
    for (const name of Object.keys(source)) {
      const value = source[name];
      if (!ID_REF_ATTRS.includes(name) || typeof value !== "string") {
        out[name] = value;
        continue;
      }
      out[name] = value
        .split(/\s+/)
        .filter(Boolean)
        .map((one) => scopedId(one, key))
        .join(" ");
    }
    return out;
  }

  /** 找元素用的选择器（默认工作区就是 `#id`，额外工作区是 `#id--key`）。 */
  function scopedSelector(id, key) {
    const name = scopedId(id, key);
    return name ? `#${name}` : "";
  }

  global.PWModelWorkspace = Object.freeze({
    WORKSPACE_SEP, WORKSPACE_ATTR, ID_REF_ATTRS,
    isDefaultWorkspace, scopedId, workspaceKeyOf, baseIdOf, rewriteIdAttributes, scopedSelector,
  });
})(typeof globalThis !== "undefined" ? globalThis : this);
