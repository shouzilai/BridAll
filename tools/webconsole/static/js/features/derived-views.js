/* 派生视图：来源的恢复、事件行与历史 run 的装载组装。
 *
 * 这一层只做“把服务端给的事实变成窗口能直接喂进去的东西”：
 *   `resumeSource()`      —— 恢复某个窗口的滚动/跟随（不重建内容）
 *   `eventLine()`         —— 一条结构化事件 → 一行可读文本
 *   `parseEventLog()`     —— 证据里的 `app_events.jsonl` → 事件数组
 *   `buildRunSources()`   —— run 详情 + 原始证据 → 四窗来源
 *
 * 实现与原组合根**逐字相同**，依赖由 `createDerivedViewsFeature()` 显式接收。
 *
 * 装载顺序：sources → … → transport → 本文件 → app
 */
(function (global) {
  "use strict";

  function createDerivedViewsFeature(deps) {
    const { state, models, hooks } = deps;
    const app = state;
    const { toLines } = models;
    const { renderView } = hooks;

/* --------------------------------------------- 派生视图：搜索、过滤、折叠 */
/* 这一层的铁律：**只读模型**。搜索、过滤、折叠、高亮都只是“怎么显示”，
 * 不会改写 source.lines，更不会碰 runs/ 里的证据文件；源行号也不随过滤变化。
 *
 * 每个窗口一份视图状态：没有“全局搜索”，一个窗口的查询不会影响另三个。 */


/* 查询 → 正则。无效正则**当场**给出说明，而不是抛掉或悄悄当普通文本用：
 * 悄悄降级会让人以为“确实没有命中”。 */

/* 一行里的命中区间。每行设上限：一行里几千个命中只说明查询没意义，
 * 画出来只会把浏览器拖死（性能要求写在不卡死，而不是“能画出来”）。 */

/* 排除条件 → 正则。规则与搜索**完全一致**（无效正则当场说明，不悄悄降级）：
 * 悄悄把正则当普通文本用，会让人以为“确实没有命中”。
 * 单独一个缓存槽：搜索与排除各改各的，不能互相把对方的编译结果顶掉。 */

/* 排除是否在生效：填了条件、没有一键停用、而且条件本身是有效的。
 * ⚠️ 正则无效时**不生效**（既不是“全部隐藏”，也不是“偷偷当普通文本”）：
 * 那两种都会让人以为“确实没有匹配”，而真正的原因是一个写错的正则。 */

/* 这一行是不是被排除掉了（关键词或正则，规则与搜索一致）。 */

/* 这一行为什么看不见：null = 显示；"filter" = 级别/模块/错误过滤；"exclude" = 文本排除。
 * 两种“看不见”**必须分开**：被排除的行要计数并说清楚（需求 §7），被过滤掉的行不用。 */

/* 被排除掉的行数（显示用）。它是**算出来**的，不是一个只增不减的计数器：
 * 增量追加只扫新来的行，条件变了或线被裁剪过（baseIndex 变了）才重扫。
 * 一个累加计数器在裁剪之后会永远偏高 —— 而这个数是要给人看的。 */


/* 下一个可见项 —— 增量追加与整体重建**共用这一条规则**，所以两条路径不可能走散。
 * 返回 null = 这一行被过滤掉；merged = 并进了上一条折叠组（重复内容不再画）。
 *
 * 展开状态要**沿整组传递**：只把组首标成“摊开”不够，否则组的第 2 行会重新把
 * 第 3 行并进去 —— 看起来就像“只展开了第一行”。 */

/* 整份派生视图（可见项清单）。复制与宿主回归都拿它当“视图应该长什么样”的参照。 */

/* 复制/导出用的文本 = **看得见的那些行**：没有 UI 标记，也没有隐藏行。
 * 折叠组只留代表行（重复的那些行确实没显示出来）。 */


/* 扁平的第 n 处命中 → 哪一行、这一行的第几个。 */

/* 整体装载（历史 run、切换 run、清空）：视图被权威证据替换，
 * 所以这一路不再处于“冻结”状态 —— “暂停着但显示最新”是自相矛盾的。 */


/* 恢复某一个窗口：只清**这一个窗口**的未读。
 * 其他三个窗口里的新行是它们自己的事 —— 它们没被看过，计数就该留着。
 * 如果这个窗口本来就没停在末尾（用户翻在上面读），连它也留着。 */
function resumeSource(store, id) {
  const source = store.sources[id];
  if (!source) return;
  source.paused = false;
  if (source.needsRebuild) {
    source.needsRebuild = false;
    renderView(store, id);
  }
  if (source.followTail) source.pending = 0;
}

/* 视图落后模型多少行（暂停期间才会 > 0）。 */

/* 视图追上模型：`rendered` 是“已画进 DOM 的行数”，只有 DOM 层会推进它。
 * 暂停时它原地不动 —— 差距就是待显示的行数。 */

/* 有界缓冲：丢掉最旧的行并记账。DOM 里装的永远是模型的**前缀**，
 * 所以“丢最旧的行”= 同时删掉容器最前面的同数节点。 */

/* 结构化事件 → 一行文本。seq 与 offset 都留着：前者是事件流里的身份，
 * 后者本身就是一个“能回到 decoded.log 那一字节”的定位器。 */
function eventLine(event) {
  const fields = Object.entries(event.fields || {})
    .map(([key, value]) => `${key}=${value}`)
    .join(" ");
  const body = event.raw ? String(event.raw) : (fields || "(无字段)");
  return `#${event.seq} ${event.kind} ${body} · offset ${event.offset}`;
}

function parseEventLog(text) {
  return String(text || "")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch (error) {
        return null;
      }
    })
    .filter(Boolean);
}

/* 历史 run 的四来源装载：每份证据只进它自己那一路。 */
function buildRunSources(detail, rawText) {
  const stream = parseEventLog(detail && detail.event_stream);
  const gaps = (detail && detail.report && detail.report.evidence_gaps) || {};
  const streamed = (kind, fallback) => {
    const rows = [];
    for (const event of stream.filter((item) => item.kind === kind && item.line !== undefined)) {
      if (event.continuation && rows.length) rows[rows.length - 1].text += String(event.line);
      else rows.push({ text: String(event.line), ts: event.ts });
    }
    return rows.length ? rows : toLines(fallback);
  };
  const structured = [];
  const seen = new Set();
  for (const envelope of stream.filter((event) => event.kind === "app_events")) {
    for (const event of envelope.events || []) {
      const key = `${event.seq ?? "?"}:${event.offset ?? "?"}:${event.kind ?? "?"}`;
      if (seen.has(key)) continue;
      seen.add(key);
      structured.push({ text: eventLine(event), ts: event.ts ?? envelope.ts });
    }
  }
  const generic = stream
    .filter((event) => !["tool", "raw", "decoded", "app_events"].includes(event.kind))
    .map((event) => ({ text: JSON.stringify(event), ts: event.ts }));
  const withGap = (rows, key) => rows.length
    ? rows
    : (gaps[key] ? [{ text: `[无回放数据] ${gaps[key]}` }] : []);
  return {
    tool: withGap(streamed("tool", detail && detail.tool_log), "tool"),
    raw: withGap(streamed("raw", rawText), "raw"),
    decoded: withGap(streamed("decoded", detail && detail.decoded_log), "decoded"),
    events: structured.length
      ? structured
      : (generic.length ? generic : parseEventLog(detail && detail.app_events).map(eventLine)),
  };
}


    return Object.freeze({ buildRunSources, eventLine, parseEventLog, resumeSource });
  }

  global.PWFeatureDerivedViews = Object.freeze({ createDerivedViewsFeature });
})(globalThis);
